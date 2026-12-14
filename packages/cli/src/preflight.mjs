import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const text = value => typeof value === 'string' && value.trim() && !/[\x00-\x1f]/.test(value)
const object = value => value && typeof value === 'object' && !Array.isArray(value)
const refusal = errors => ({ ok: false, errors, dispatch: [] })
const example = {
  acceptance: { file: 'check.mjs', sha256: sha256('export default true\n') },
  tasks: [{ id: 1, round: 1, baseline: 'b1', candidate: 'c1', target: 'app.js', context: 'context.txt' }],
}

function check(condition, message) {
  if (!condition) throw new Error(message)
}

function fields(value, allowed, label) {
  check(object(value), `${label} must be an object`)
  for (const key of Object.keys(value)) check(allowed.includes(key), `${label}: unexpected field ${key}`)
}

// 先检查各级路径，再读取普通文件，避免跟随链接或打开管道。
function inspect(file, directory) {
  const stat = fs.lstatSync(file, { bigint: true })
  check(!stat.isSymbolicLink(), `symbolic link: ${file}`)
  check(directory ? stat.isDirectory() : stat.isFile(), `expected ${directory ? 'directory' : 'file'}: ${file}`)
  check(directory || stat.nlink === 1n, `hard link: ${file}`)
  check((stat.mode & 0o444n) && (!directory || (stat.mode & 0o111n)), `unreadable: ${file}`)
  fs.accessSync(file, fs.constants.R_OK | (directory ? fs.constants.X_OK : 0))
  return `${stat.dev}:${stat.ino}`
}

function resolve(base, name, directory = false) {
  check(text(name), 'missing path')
  const absolute = path.resolve(base, name)
  let current = path.parse(absolute).root
  const ancestors = []
  for (const part of absolute.slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part)
    // macOS 的系统临时目录本身经由 /private 映射。
    if (process.platform === 'darwin' && ['/tmp', '/var', '/etc'].includes(current) && current !== absolute) continue
    ancestors.push(inspect(current, directory || current !== absolute))
  }
  check(ancestors.length, 'invalid root path')
  return { file: fs.realpathSync.native(absolute), ancestors }
}

function relative(name, label) {
  check(text(name) && !path.isAbsolute(name) && !name.includes('\\') &&
    name.split('/').every(part => part && part !== '.' && part !== '..'), `invalid ${label}`)
  return name
}

function verifyHash(bytes, digest, label) {
  check(typeof digest === 'string' && sha256(bytes) === digest.toLowerCase(), `${label}: SHA-256 mismatch`)
}

function readArm(dir, row, candidate, acceptance) {
  const { target, context, hashes = {} } = row
  const files = new Map([['task.txt', null], [target, null]])
  if (candidate && context) files.set(context, null)
  for (const file of Object.keys(hashes)) {
    if (file !== context) files.set(relative(file, 'hashes path'), null)
  }
  const folders = new Set()
  for (const name of files.keys()) {
    for (let parent = path.posix.dirname(name); parent !== '.'; parent = path.posix.dirname(parent)) folders.add(parent)
  }
  function visit(folder) {
    const location = path.join(dir, folder)
    inspect(location, true)
    for (const entry of fs.readdirSync(location)) {
      const name = path.posix.join(folder, entry)
      if (folders.has(name)) {
        visit(name)
        continue
      }
      check(files.has(name) || name === 'prior.txt', `unexpected entry ${name}`)
      const file = path.join(dir, name)
      inspect(file, false)
      const bytes = fs.readFileSync(file)
      check(!acceptance || !bytes.includes(acceptance), `${name}: acceptance content exposed`)
      if (Object.hasOwn(hashes, name) && !(candidate && row.append && name === 'task.txt')) {
        verifyHash(bytes, hashes[name], name)
      }
      files.set(name, bytes)
    }
  }
  visit('')
  for (const [name, bytes] of files) check(bytes, `missing file ${name}`)
  check(files.get('task.txt').toString().trim(), 'empty task.txt')
  return files
}

export function preflight(manifest, baseDir = process.cwd()) {
  const errors = []
  const dispatch = []
  const ids = new Set()
  const roots = new Set()
  const parents = new Set()
  function attempt(label, work) {
    try { return work() } catch (error) { errors.push(`${label}: ${error.message}`) }
  }
  attempt('manifest', () => {
    fields(manifest, ['acceptance', 'tasks'], 'manifest')
    check(Array.isArray(manifest.tasks) && manifest.tasks.length, 'tasks must be a non-empty array')
  })
  if (!Array.isArray(manifest?.tasks)) return refusal(errors)
  const acceptance = attempt('acceptance', () => {
    fields(manifest.acceptance, ['file', 'sha256'], 'acceptance')
    const { file, ancestors } = resolve(baseDir, manifest.acceptance.file)
    for (const key of ancestors) parents.add(key)
    const bytes = fs.readFileSync(file)
    check(bytes.length, 'empty acceptance file')
    verifyHash(bytes, manifest.acceptance.sha256, 'acceptance')
    return bytes
  })
  for (const [index, row] of manifest.tasks.entries()) attempt(`tasks[${index}]`, () => {
    fields(row, ['id', 'round', 'baseline', 'candidate', 'target', 'context', 'append', 'hashes'], 'task')
    const { id, round = 1, target, context, append, hashes = {} } = row
    check((Number.isSafeInteger(id) && id >= 0) || text(id), 'invalid id')
    check(Number.isSafeInteger(round) && round > 0, 'invalid round')
    const key = `${round}/${String(id).trim()}`
    check(!ids.has(key), `duplicate id ${key}`)
    ids.add(key)
    check(!['task.txt', 'prior.txt'].includes(relative(target, 'target')), 'invalid target')
    if (context !== undefined) check(!['task.txt', 'prior.txt', target].includes(relative(context, 'context')), 'invalid context')
    if (append !== undefined) check(!context && typeof append === 'string' && append.length, 'invalid append')
    check(object(hashes), 'invalid hashes')
    const arms = ['baseline', 'candidate'].map(arm => attempt(`${key} ${arm}`, () => {
      const { file: dir, ancestors } = resolve(baseDir, row[arm], true)
      const identity = ancestors.at(-1)
      check(!parents.has(identity) && !ancestors.some(item => roots.has(item)), 'directory overlap with arm or acceptance')
      roots.add(identity)
      for (const item of ancestors) parents.add(item)
      const candidate = arm === 'candidate'
      const files = readArm(dir, row, candidate, acceptance)
      dispatch.push({ id, round, arm, dir, target: path.join(dir, target), task: path.join(dir, 'task.txt'),
        prior: files.has('prior.txt') ? path.join(dir, 'prior.txt') : null,
        context: candidate && context ? path.join(dir, context) : null })
      return files
    }))
    const [baseline, candidate] = arms
    if (!baseline || !candidate) return
    for (const file of ['task.txt', 'prior.txt', target]) {
      let expected = baseline.get(file)
      if (file === 'task.txt' && append) expected = Buffer.concat([expected, Buffer.from(append)])
      const actual = candidate.get(file)
      if (expected !== actual && !(expected && actual && expected.equals(actual))) errors.push(`${key}: ${file} mismatch`)
    }
  })
  return errors.length ? refusal(errors) : { ok: true, errors, dispatch }
}

export function cmdPreflight(flags, args, cwd) {
  let result
  try {
    check(!args.length && (flags.examples ? flags.file === undefined : text(flags.file)), 'usage: nebis preflight (--file <manifest.json> | --examples) [--json]')
    if (flags.examples) result = example
    else {
      const { file } = resolve(cwd, flags.file)
      const manifest = JSON.parse(fs.readFileSync(file, 'utf8'))
      result = preflight(manifest, path.dirname(file))
    }
  } catch (error) {
    result = refusal([`manifest JSON: ${error.message}`])
  }
  if (result.ok === false) process.exitCode = 1
  process.stdout.write(JSON.stringify(result, null, 2) + '\n')
}
