import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const now = () => new Date().toISOString()
interface Receipt {
  id: string | null
  receivedAt?: string
  at: string | null
  status: string
  reason: string | null
  first?: Receipt | null
}

interface ReceiptState {
  started?: boolean
  turn?: unknown
  pending?: Receipt | null
  [key: string]: unknown
}

const unknown: Receipt = { status: 'unknown', at: null, reason: 'unconfirmed', id: null }

// 仅保存这个 DSH 配置首次观测到的应写轮次。宿主没有提供安装日期。
// 不把历史回执恢复为本轮状态，也不保留会话标识、提示词或命令输出。
async function loadFirst(file: string): Promise<Receipt | null> {
  try {
    const { id, receivedAt, at, status, reason } = JSON.parse(await readFile(file, 'utf8')) as Receipt
    if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id) || typeof receivedAt !== 'string' || typeof at !== 'string' ||
        new Date(receivedAt).toISOString() !== receivedAt || new Date(at).toISOString() !== at) return unknown
    if ((status === 'recorded' && reason === null) ||
        (status === 'unknown' && reason === 'unconfirmed') ||
        (status === 'failed' && typeof reason === 'string' && ['start', 'exit', 'timeout'].includes(reason))) {
      return { id, receivedAt, at, status, reason }
    }
    return unknown
  } catch (err: unknown) {
    return (err as { code?: string }).code === 'ENOENT' ? null : unknown
  }
}

async function saveFirst(file: string, pending: Receipt, result: Promise<Receipt>): Promise<Receipt | null> {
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
  } catch (err: unknown) {
    return (err as { code?: string }).code === 'EEXIST' ? loadFirst(file) : unknown
  }
}

export function createReceipts({ persist = true }: { persist?: boolean } = {}) {
  const profile = createHash('sha256').update(process.env.DSH_PROFILE_DIR || '').digest('hex')
  const file = path.join(os.homedir(), '.dsh', 'nebis', `first-${profile}.json`)
  const since = now()
  let current: Receipt = { status: 'waiting', at: null, reason: null, id: null }
  let skipped = 0
  let missing: number | null = null
  let first: Receipt | null = null
  let claimed = false
  const loaded = persist && loadFirst(file).then((value) => { first = value })

  return {
    read: () => ({ ...current, first, skipped, missing, since }),
    invalid() {
      current = { ...unknown, reason: 'session', at: now() }
    },
    start(state: ReceiptState, event: { type?: string; data?: { turn?: unknown } }) {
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
    finish(
      state: ReceiptState,
      write: ((at: string) => Promise<unknown>) | null,
      bind: ((id: string, at: string) => Promise<unknown>) | undefined = undefined,
    ) {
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
      const result = write(at).then((reason) => {
        const status = reason === null ? 'recorded' : reason === 'unconfirmed' ? 'unknown' : 'failed'
        const done: Receipt = { ...receipt, at: now(), status, reason: (reason ?? null) as string | null }
        if (current === receipt) {
          current = done
          // 导航失败不影响写入回执或首轮证据。旧轮异步查询不能替换当前轮。
          if (bind && status === 'recorded' && done.id) void bind(done.id, at).catch(() => {})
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
