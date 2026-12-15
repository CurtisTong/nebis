import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { spawnSync } from 'node:child_process'
import { findProjectRoot } from './scope.mjs'

const settings = 'PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY;'
const columns = ['turn_id', 'logical_request_id', 'attempt_index', 'model_id', 'provider_id', 'variant',
  'input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens',
  'provider_total_tokens', 'computed_total_tokens', 'retry_count', 'tool_call_count']
const turnColumns = ['model_request_count', 'tool_call_count', 'tool_error_count']

// SQL 只拼接固定列名、已校验的毫秒值及十六进制数据。会话和路径不进入命令行参数中的 SQL。
const literal = (value) => value === null ? 'NULL' : `CAST(X'${Buffer.from(value).toString('hex')}' AS TEXT)`

function query(file, sql) {
  // macOS 只读连接无法给已关闭的 WAL 库新建旁文件。只在库静止且没有日志时使用不可变视图。
  checkFile(file)
  const before = fs.statSync(file, { bigint: true })
  const header = Buffer.alloc(20)
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
  try { fs.readSync(fd, header, 0, 20, 0) } finally { fs.closeSync(fd) }
  const sidecar = (name) => fs.existsSync(file + name)
  const closed = header[18] === 2 && header[19] === 2 && !['-wal', '-shm', '-journal'].some(sidecar)
  if (!closed) return execute(file, sql)
  const rows = execute(pathToFileURL(file).href + '?immutable=1', sql)
  const after = fs.statSync(file, { bigint: true })
  if (['-wal', '-shm', '-journal'].some(sidecar) || ['dev','ino','size','mtimeNs','ctimeNs'].some((k) => before[k] !== after[k])) {
    throw new Error('SQLite data changed during read')
  }
  return rows
}

function execute(file, sql) {
  const result = spawnSync('/usr/bin/sqlite3', ['-batch', '-bail', '-readonly', '-init', '/dev/null', '-json', file], {
    input: `${settings}\n${sql};\n`, encoding: 'utf8', timeout: 30000, maxBuffer: 64 * 1024 * 1024,
    env: { HOME: '/dev/null', PATH: '/usr/bin:/bin' },
  })
  if (result.error?.code === 'ENOENT') {
    const { DatabaseSync } = process.getBuiltinModule?.('node:sqlite') ?? {}
    if (!DatabaseSync) throw new Error('SQLite unavailable')
    const db = new DatabaseSync(file, { readOnly: true, allowExtension: false })
    try {
      db.exec(settings)
      return db.prepare(sql).all()
    } finally {
      db.close()
    }
  }
  if (result.error || result.status !== 0) throw new Error('SQLite query failed')
  return result.stdout.trim() ? JSON.parse(result.stdout) : []
}

function checkFile(file) {
  // 拒绝通过父目录链接绕到另一个数据库，保留 macOS 自带的临时目录别名。
  const expected = process.platform === 'darwin' && /^\/(tmp|var|etc)\//.test(file) ? '/private' + file : file
  if (!path.isAbsolute(file) || fs.realpathSync(file) !== expected) throw new Error('Unsafe SQLite path')
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    const stat = fs.lstatSync(file + suffix, { throwIfNoEntry: false })
    if (!stat && suffix) continue
    if (!stat?.isFile() || stat.nlink !== 1) throw new Error('Unsafe SQLite file')
  }
}

function schema(file) {
  const fields = { session: new Set(), model_usage: new Set(), turn_usage: new Set() }
  const info = query(file, `SELECT s.name AS tbl, p.name AS col FROM sqlite_schema AS s
    JOIN pragma_table_info(s.name) AS p WHERE s.type = 'table' AND s.rootpage > 0
    AND s.name IN ('session', 'model_usage', 'turn_usage')`)
  for (const { tbl, col } of info) fields[tbl].add(col)
  const { session, model_usage: usage } = fields
  if (!session.has('id') || !session.has('parent_id') || (!session.has('owner_project_path') && !session.has('directory')) ||
      !['id', 'session_id', 'started_at'].every((name) => usage.has(name))) throw new Error('Unsupported SQLite schema')
  return fields
}

function belongsTo(root, { owner, dir }) {
  try {
    if (owner && (!path.isAbsolute(owner) || fs.realpathSync(owner) !== root)) return false
    if (dir && (!path.isAbsolute(dir) || findProjectRoot(fs.realpathSync(dir)) !== root)) return false
    return Boolean(owner || dir)
  } catch {
    return false
  }
}

export function sqliteUsage(file, root, session, start, end) {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end) throw new Error('Invalid time window')
  const { session: sessions, model_usage: usage, turn_usage: turns } = schema(file)
  const owner = sessions.has('owner_project_path') ? 's.owner_project_path' : 'NULL'
  const dir = sessions.has('directory') ? 's.directory' : 'NULL'
  const home = `COALESCE(NULLIF(${owner}, ''), ${dir})`
  const paths = [root]
  if (process.platform === 'darwin' && root.startsWith('/private/')) paths.push(root.slice(8))
  const local = paths.map((p) => `(${home} = ${literal(p)} OR instr(${home}, ${literal(p + path.sep)}) = 1)`).join(' OR ')
  const roots = query(file, `SELECT CAST(s.id AS TEXT) AS id, ${owner} AS owner, ${dir} AS dir
    FROM session s WHERE (s.parent_id IS NULL OR s.parent_id = '') AND (${local})
    ${session === undefined ? '' : `AND CAST(s.id AS TEXT) COLLATE BINARY = ${literal(session)}`}`)
    .filter((row) => row.id?.trim() && belongsTo(root, row))
  if (session !== undefined && roots.length !== 1) return null
  if (!roots.length) return []

  // 再核对一次根的归属。UNION 按根和会话去重，即使父子链损坏也不会无限递归。
  const approved = roots.map((r) => `(${literal(r.id)},${literal(r.owner)},${literal(r.dir)})`).join(',')
  const turnKey = turns.has('turn_id') ? 'turn_id' : turns.has('id') ? 'id' : null
  const joinTurn = turnKey && turns.has('session_id') && usage.has('turn_id')
  const selected = columns.map((name) => usage.has(name) ? `m.${name}` : `NULL AS ${name}`)
  for (const name of turnColumns) selected.push(`${joinTurn && turns.has(name) ? `t.${name}` : 'NULL'} AS turn_${name}`)
  return query(file, `WITH RECURSIVE approved(id, owner, dir) AS (VALUES ${approved}),
    tree(root, sid) AS (
      SELECT a.id, s.id FROM approved a JOIN session s ON s.id COLLATE BINARY = a.id
      WHERE (s.parent_id IS NULL OR s.parent_id = '') AND ${owner} COLLATE BINARY IS a.owner AND ${dir} COLLATE BINARY IS a.dir
      UNION
      SELECT tree.root, c.id FROM tree JOIN session c ON c.parent_id COLLATE BINARY = tree.sid
    )
    SELECT tree.root, CAST(tree.sid AS TEXT) AS sid, CAST(m.id AS TEXT) AS id, m.started_at, ${selected.join(', ')}
    FROM tree JOIN model_usage m ON m.session_id COLLATE BINARY = tree.sid
    ${joinTurn ? `LEFT JOIN turn_usage t ON t.session_id COLLATE BINARY = tree.sid AND t.${turnKey} COLLATE BINARY = m.turn_id` : ''}
    WHERE typeof(m.started_at) = 'integer' AND m.started_at BETWEEN ${start} AND ${end}
    ORDER BY m.started_at, m.id`)
}
