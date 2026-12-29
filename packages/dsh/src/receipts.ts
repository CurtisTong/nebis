import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const now = () => new Date().toISOString()
const unknown = { status: 'unknown', at: null, reason: 'unconfirmed', id: null }

// 仅保存这个 DSH 配置首次观测到的应写轮次。宿主没有提供安装日期。
// 不把历史回执恢复为本轮状态，也不保留会话标识、提示词或命令输出。
async function loadFirst(file: any) {
  try {
    const { id, receivedAt, at, status, reason } = JSON.parse(await readFile(file, 'utf8'))
    if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id) ||
        new Date(receivedAt).toISOString() !== receivedAt || new Date(at).toISOString() !== at) return unknown
    if ((status === 'recorded' && reason === null) ||
        (status === 'unknown' && reason === 'unconfirmed') ||
        (status === 'failed' && ['start', 'exit', 'timeout'].includes(reason))) {
      return { id, receivedAt, at, status, reason }
    }
    return unknown
  } catch (err: any) {
    return err.code === 'ENOENT' ? null : unknown
  }
}

async function saveFirst(file: any, pending: any, result: any) {
  try {
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
    // 写入前独占首轮位置，避免后完成的失败被第二次成功覆盖。中断时结果未知。
    const unconfirmed = { ...pending, status: 'unknown', reason: 'unconfirmed' }
    await writeFile(file, JSON.stringify(unconfirmed), { flag: 'wx', mode: 0o600 })
    const receipt = await result
    const temp = `${file}.${pending.id}`
    await writeFile(temp, JSON.stringify(receipt), { flag: 'wx', mode: 0o600 })
    await rename(temp, file)
    return receipt
  } catch (err: any) {
    return err.code === 'EEXIST' ? loadFirst(file) : unknown
  }
}

export function createReceipts({ persist = true }: any = {}) {
  const profile = createHash('sha256').update(process.env.DSH_PROFILE_DIR || '').digest('hex')
  const file = path.join(os.homedir(), '.dsh', 'nebis', `first-${profile}.json`)
  const since = now()
  let current: any = { status: 'waiting', at: null, reason: null, id: null }
  let skipped: any = 0
  let missing: any = null
  let first: any = null
  let claimed: any = false
  const loaded = persist && loadFirst(file).then((value: any) => { first = value })

  return {
    read: () => ({ ...current, first, skipped, missing, since }),
    invalid() {
      current = { ...unknown, reason: 'session', at: now() }
    },
    start(state: any, event: any) {
      // 只有同一会话又开始一轮，才能断定上一轮缺少结束事件。轮询次数不作证据。
      if (event.type === 'turn/start') {
        missing ??= 0
        const turn = event.data?.turn
        if (state.started && (turn === undefined || turn !== state.turn)) missing++
        state.started = true
        state.turn = turn
      } else if (state.pending) return
      current = state.pending = { status: 'waiting', at: now(), reason: null, id: randomUUID() }
    },
    finish(state: any, write: any, bind: any = undefined) {
      const at = now()
      const pending = state.pending ?? { id: randomUUID() }
      const latest = !state.pending || current === pending
      state.pending = null
      state.started = false
      if (!write) {
        skipped++
        if (latest) current = { id: pending.id, at, status: 'skipped', reason: 'clean' }
        return
      }
      const receipt = { id: pending.id, receivedAt: at, at, status: 'recording', reason: null }
      if (latest) current = receipt
      const result = write(at).then((reason: any) => {
        const status = reason === null ? 'recorded' : reason === 'unconfirmed' ? 'unknown' : 'failed'
        const done = { ...receipt, at: now(), status, reason }
        if (current === receipt) {
          current = done
          // 导航失败不影响写入回执或首轮证据。旧轮异步查询不能替换当前轮。
          if (bind && status === 'recorded') void bind(done.id, at).catch(() => {})
        }
        return done
      })
      if (!loaded || claimed) return
      claimed = true
      void loaded.then(async () => {
        if (first) return
        first = receipt
        first = await saveFirst(file, receipt, result)
      })
    },
  }
}
