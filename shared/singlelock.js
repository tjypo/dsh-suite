/**
 * 插件层单实例锁 + 心跳（记忆 SPEC §15.8 / 验收 D04 / 测绘 M07）。
 *
 * SPEC 原句（`spec/memory/SPEC.md:1821-1825`）：
 *   - 宿主单实例锁能力以**测绘项 M07** 为准；
 *   - **M07 判定不可实现时，插件层自建锁文件加心跳，心跳超时自动释放**；
 *   - **第二实例启动即自动降为只读**，写请求返回**冻结类错误**；
 *   - **同步盘场景下锁文件不可靠，与 §14.3 冻结策略联合生效**；
 *   - 不变式 3 检查项含 **`.doubao-lock` 心跳记录**。
 *
 * 裁定 SL-01（为什么必须有这个模块）：宿主没有暴露单实例锁（M07 实测结论：`ctx` 里
 *   没有 `app.requestSingleInstanceLock` 这类通道），而 D04 要求「第二实例自动降只读、
 *   写请求返回冻结类错误」。本包三个插件同装、共用同一个 `dataRoot`，若无锁，
 *   两个 DSH 进程同时写同一份 `auto/` 会互相覆盖撤销栈与备份、撕裂决策日志。
 *   因此按 SPEC 给的退路自建锁文件。
 *
 * 裁定 SL-02（锁的归属粒度是**进程**，不是插件）：三插件共用 `<dataRoot>`，
 *   同进程内第二个插件启动时若各自抢锁会互相判成「第二实例」，把自己冻结掉。
 *   故进程内按 dataRoot 绝对路径做注册表 + 引用计数：首个插件真正落锁，
 *   后续插件复用同一 lease，最后一个 release 才解锁。
 *
 * 裁定 SL-03（`.doubao-lock` 是双语义文件，判据必须看内容而不是只看存在）：
 *   `shared/init.js` 的 `SYNC_MARKERS` 把 `.doubao-lock` 当作「同步盘接管」的特征文件
 *   （SPEC 不变式 ③ 的「`.doubao-lock` 心跳记录」即指此文件）。但本模块自己也写这个文件，
 *   若仍按「存在即接管」判，插件第二次启动就会把自己判成同步盘场景并永久冻结。
 *   故 `init.probeSyncTakeover()` 改为：`.doubao-lock` 仅当**记录里的 hostname 不是本机**
 *   时才算同步盘命中（这正是 SPEC「文件句柄归属」的语义）；本机心跳记录不算接管。
 *
 * 裁定 SL-04（心跳超时的判定用「(墙钟, 序号) 双轨」，与 §15.4 时钟回拨口径一致）：
 *   仅有墙钟时，回拨会让 `now - heartbeatAt` 变小甚至为负，两个后果都危险——
 *   为负会被误判成「刚心跳过」（安全）也会让 `ageMs` 失真（不安全）。
 *   本模块规则：①`now < heartbeatAt`（回拨）→ **不释放**，走宿主告警；
 *   ②`now - heartbeatAt > ttl` → 判陈旧，可接管；③接管时把旧记录整体改名留证，
 *   不删除（`<lock>.stale-<ts>`），避免「谁抢了我的锁」无从追溯。
 *
 * 裁定 SL-05（锁文件不可靠时的降级）：写锁/写心跳失败**不抛**，返回 `{ok:true, degraded:true}`
 *   并带 `reason`。理由：SPEC 要求「第二实例降只读」是**保守**方向（不写），
 *   而锁机制自身故障时应退回「本进程照常工作」，否则一次 EACCES 就让插件完全不可用。
 *   真正的「同步盘/只读盘」仍由 `init.probeSyncTakeover` 与 `probeWritable` 负责冻结。
 */
import {
  openSync, writeSync, closeSync, readFileSync, unlinkSync, renameSync,
  statSync, existsSync, mkdirSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomBytes } from 'node:crypto'

/** SPEC 指定的锁文件名（不变式 ③ 的 `.doubao-lock` 心跳记录）。 */
export const LOCK_NAME = '.doubao-lock'
/** 心跳超时缺省值：90 s（3 × 30 s 退避上限，容纳一次长 GC/整理任务）。 */
export const DEFAULT_TTL_MS = 90_000
/** 心跳间隔缺省值：15 s（ttl 的 1/6，容忍 5 次丢心跳）。 */
export const DEFAULT_HEARTBEAT_MS = 15_000
/** 锁记录格式版本（结构变更时递增，旧版本按不可解析处理）。 */
export const LOCK_VERSION = 1

/** 本机标识。取不到 hostname 时退化为固定串，避免 undefined 参与比较。 */
const HOSTNAME = (() => {
  try {
    return String(os.hostname() ?? '').trim() || 'unknown-host'
  } catch {
    return 'unknown-host'
  }
})()

/**
 * 本进程一次性令牌。用它而不是 pid 区分「同一 pid 的不同插件」是不必要的，
 * 用它是为了：①pid 复用（旧进程死掉、新进程拿到同一 pid）不会被误认成自己；
 * ②测试里可以注入自定义 token 模拟第二个进程。
 */
const PROCESS_TOKEN = randomToken()

/** dataRoot 绝对路径 → { lease, refs }。进程内注册表（裁定 SL-02）。 */
const REGISTRY = new Map()

// ── 路径与读取 ──────────────────────────────────────────────────────────────

/** 锁文件绝对落点。 */
export function lockPath(dataRoot) {
  return path.join(String(dataRoot ?? ''), LOCK_NAME)
}

/**
 * 读锁记录。永不抛。
 * @param {string} dataRoot
 * @returns {{exists:boolean, record:object|null, raw:string, mtimeMs:number|null, error:string|null}}
 */
export function readLock(dataRoot) {
  const file = lockPath(dataRoot)
  let raw = ''
  let mtimeMs = null
  try {
    if (!existsSync(file)) return { exists: false, record: null, raw: '', mtimeMs: null, error: null }
    raw = readFileSync(file, 'utf8')
    mtimeMs = statSync(file).mtimeMs
  } catch (e) {
    return { exists: true, record: null, raw: '', mtimeMs: null, error: String(e?.code ?? e?.message ?? e) }
  }
  const record = parseRecord(raw)
  return { exists: true, record, raw, mtimeMs, error: record ? null : 'unparsable' }
}

/**
 * 严格解析：必须同时有 `pid`(number)、`hostname`(string)、`token`(string)、
 * `heartbeatAt`(number)。缺一即视为不可解析（宁可保守接管，也不信任半截记录）。
 * @param {string} raw
 * @returns {object|null}
 */
export function parseRecord(raw) {
  const text = String(raw ?? '').trim()
  if (!text) return null
  let obj
  try {
    obj = JSON.parse(text)
  } catch {
    return null
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null
  if (typeof obj.pid !== 'number' || !Number.isFinite(obj.pid)) return null
  if (typeof obj.hostname !== 'string' || !obj.hostname) return null
  if (typeof obj.token !== 'string' || !obj.token) return null
  if (typeof obj.heartbeatAt !== 'number' || !Number.isFinite(obj.heartbeatAt)) return null
  return obj
}

/** 记录是否属于本进程（同机 + 同令牌）。 */
export function isOwnRecord(record, token = PROCESS_TOKEN) {
  return !!record && record.hostname === HOSTNAME && record.token === token
}

/** 记录是否来自另一台设备（同步盘多设备在线挂载的关键判据）。 */
export function isForeignHost(record) {
  return !!record && typeof record.hostname === 'string' && record.hostname !== HOSTNAME
}

/**
 * 进程是否还活着（裁定 SL-07）。
 *
 * 背景（实盘故障）：宿主被强杀（任务管理器 / Stop-Process）后，`.doubao-lock`
 * 会停在最后一跳心跳上。新实例若在 TTL（90 s）内启动，光看心跳就是「fresh」，
 * 于是被判成第二实例并**永久降只读**——因为作出这个决定后它不会再重试，
 * 而真正持有者早已不存在。表现就是记忆工作台一直显示「已冻结」。
 *
 * 同机、且 pid 不是自己时，pid 存活是比心跳更硬的证据：进程没了就是没了。
 * 跨设备（hostname 不同）不做此判定，仍按心跳 TTL 走。
 *
 * 已知边界：pid 可能被新进程复用，从而误判「仍活着」；此时退化为原逻辑
 * （等 TTL 超时接管），不会更糟。
 *
 * @param {number} pid
 * @returns {boolean}
 */
export function pidAlive(pid) {
  const n = Number(pid)
  if (!Number.isInteger(n) || n <= 0) return false
  if (n === process.pid) return true
  try {
    process.kill(n, 0)
    return true
  } catch (e) {
    // EPERM = 进程存在但无权信号（视为存活）；ESRCH / 其他 = 不存在
    return e?.code === 'EPERM'
  }
}

/**
 * 陈旧判定（裁定 SL-04 的双轨口径；SL-07 追加「同机进程已死」快速判据）。
 * @param {object|null} record
 * @param {number} now 墙钟毫秒
 * @param {number} ttlMs
 * @param {{hostname?:string, alive?:(pid:number)=>boolean}} [opts]
 * @returns {{stale:boolean, ageMs:number|null, rollback:boolean, reason:string}}
 */
export function staleness(record, now = Date.now(), ttlMs = DEFAULT_TTL_MS, opts = {}) {
  if (!record) return { stale: true, ageMs: null, rollback: false, reason: 'unparsable_or_missing' }
  const beat = Number(record.heartbeatAt)
  if (!Number.isFinite(beat)) return { stale: true, ageMs: null, rollback: false, reason: 'no_heartbeat' }
  const ageMs = now - beat
  // 同机 + 记录的 pid 已不存在 → 立即判陈旧（不等心跳超时）。
  // 死亡是确定性证据，优先于时钟回拨与心跳新鲜度。
  const host = opts.hostname ?? HOSTNAME
  const alive = typeof opts.alive === 'function' ? opts.alive : pidAlive
  if (record.hostname === host && Number(record.pid) !== process.pid && alive(Number(record.pid)) === false) {
    return { stale: true, ageMs, rollback: false, reason: 'holder_dead' }
  }
  // 墙钟回拨：now 早于心跳时刻 → 不判陈旧（回拨不得成为「抢锁」的理由）
  if (ageMs < 0) return { stale: false, ageMs, rollback: true, reason: 'clock_rollback' }
  if (ageMs > ttlMs) return { stale: true, ageMs, rollback: false, reason: 'heartbeat_timeout' }
  return { stale: false, ageMs, rollback: false, reason: 'fresh' }
}

// ── 取得 / 释放 ─────────────────────────────────────────────────────────────

/**
 * 取得单实例锁。
 *
 * 返回约定：
 *   `{ ok: true, created, degraded, lease, record }` —— 本进程是唯一实例（或复用已有 lease）
 *   `{ ok: false, reason, holder, record }`        —— 另一实例持锁，调用方应**降只读**
 *
 * @param {string} dataRoot
 * @param {object} [opts]
 * @param {string} [opts.plugin] 触发者名字（只用于记录与告警文案）
 * @param {number} [opts.ttlMs]
 * @param {number} [opts.heartbeatMs]
 * @param {boolean} [opts.heartbeat=true] 是否起心跳定时器（测试可关掉）
 * @param {string} [opts.token] 测试注入：模拟另一个进程的令牌
 * @param {string} [opts.hostname] 测试注入：模拟另一台设备
 * @param {number} [opts.now] 测试注入：固定墙钟
 * @returns {{ok:boolean, created?:boolean, degraded?:boolean, reason?:string, lease?:object, record?:object|null, holder?:object|null, path:string}}
 */
export function acquireLock(dataRoot, opts = {}) {
  const file = lockPath(dataRoot)
  const dir = String(dataRoot ?? '')
  const ttlMs = Number(opts.ttlMs ?? DEFAULT_TTL_MS)
  const heartbeatMs = Number(opts.heartbeatMs ?? DEFAULT_HEARTBEAT_MS)
  const token = String(opts.token ?? PROCESS_TOKEN)
  const hostname = String(opts.hostname ?? HOSTNAME)
  const now = Number(opts.now ?? Date.now())

  if (!dir) return { ok: false, reason: 'no_data_root', path: file, holder: null, record: null }

  // 进程内复用（裁定 SL-02）：同一 dataRoot 已被本进程持有时直接加引用。
  const existing = REGISTRY.get(file)
  if (existing) {
    existing.refs += 1
    return { ok: true, created: false, degraded: false, lease: existing.lease, record: existing.lease.snapshot(), path: file }
  }

  try {
    mkdirSync(dir, { recursive: true })
  } catch (e) {
    // 目录建不出来 → 交给 probeWritable 判，不在这里扩大失败面（裁定 SL-05）
    return { ok: true, created: false, degraded: true, reason: `mkdir_failed:${e?.code ?? e}`, lease: makeNoopLease('mkdir_failed'), path: file }
  }

  const record = {
    lock_version: LOCK_VERSION,
    plugin: String(opts.plugin ?? ''),
    pid: process.pid,
    hostname,
    token,
    startedAt: now,
    heartbeatAt: now,
    heartbeatSeq: 1,
    ttlMs,
    heartbeatMs,
  }

  // 第一次尝试：独占创建。
  const created = tryCreate(file, record)
  if (created.ok) {
    const lease = new Lease({ file, record, heartbeatMs, enabled: opts.heartbeat !== false })
    REGISTRY.set(file, { lease, refs: 1 })
    return { ok: true, created: true, degraded: false, lease, record: lease.snapshot(), path: file }
  }
  if (created.error && created.error !== 'EEXIST') {
    // 非「已存在」的失败 = 锁机制自身不可用（EACCES/EROFS/…）→ 退化放行（裁定 SL-05）
    return { ok: true, created: false, degraded: true, reason: `lock_unavailable:${created.error}`, lease: makeNoopLease(`lock_unavailable:${created.error}`), path: file }
  }

  // 已存在：判归属。
  const cur = readLock(dataRoot)
  const holder = cur.record

  if (isOwnRecord(holder, token)) {
    // 本进程残留（上次 release 失败）→ 就地续期接管，不判第二实例。
    const takeover = overwrite(file, record)
    if (!takeover.ok) {
      return { ok: true, created: false, degraded: true, reason: `own_rewrite_failed:${takeover.error}`, lease: makeNoopLease('own_rewrite_failed'), path: file }
    }
    const lease = new Lease({ file, record, heartbeatMs, enabled: opts.heartbeat !== false })
    REGISTRY.set(file, { lease, refs: 1 })
    return { ok: true, created: true, degraded: false, lease, record: lease.snapshot(), path: file }
  }

  // 另一台设备持锁：同步盘多设备在线挂载 → SPEC 判「不支持场景」，交给 §14.3 联合冻结。
  if (isForeignHost(holder)) {
    return {
      ok: false,
      reason: 'foreign_host',
      holder: summarize(holder, now, ttlMs, { hostname, alive: opts.alive }),
      record: cur.record,
      path: file,
      raw: cur.raw,
    }
  }

  const st = staleness(holder, now, Number(holder?.ttlMs ?? ttlMs), { hostname, alive: opts.alive })
  if (st.reason === 'holder_dead') {
    // 同机持有者进程已不存在（强杀残留）→ 立即接管，不等心跳超时（裁定 SL-07）
    const archived = archiveStale(file, now)
    const takeoverDead = tryCreate(file, record)
    if (!takeoverDead.ok) {
      return {
        ok: false,
        reason: takeoverDead.error === 'EEXIST' ? 'race_lost' : `takeover_failed:${takeoverDead.error}`,
        holder: summarize(holder, now, ttlMs, { hostname, alive: opts.alive }),
        record: cur.record,
        path: file,
        archived,
      }
    }
    const lease = new Lease({ file, record, heartbeatMs, enabled: opts.heartbeat !== false })
    REGISTRY.set(file, { lease, refs: 1 })
    return {
      ok: true,
      created: true,
      degraded: false,
      lease,
      record: lease.snapshot(),
      path: file,
      reason: 'holder_dead_takeover',
      archived,
      previousHolder: summarize(holder, now, ttlMs, { hostname, alive: opts.alive }),
    }
  }
  if (st.rollback) {
    // 回拨：不抢锁，但也不放行（无法证明对方已死）
    return {
      ok: false,
      reason: 'clock_rollback',
      holder: summarize(holder, now, ttlMs, { hostname, alive: opts.alive }),
      record: cur.record,
      path: file,
    }
  }
  if (!st.stale) {
    return {
      ok: false,
      reason: 'held',
      holder: summarize(holder, now, ttlMs, { hostname, alive: opts.alive }),
      record: cur.record,
      path: file,
    }
  }

  // 陈旧（心跳超时）→ 自动释放并接管：旧记录改名留证，绝不直接删（裁定 SL-04 ③）。
  const archived = archiveStale(file, now)
  const takeover = tryCreate(file, record)
  if (!takeover.ok) {
    return {
      ok: false,
      reason: takeover.error === 'EEXIST' ? 'race_lost' : `takeover_failed:${takeover.error}`,
      holder: summarize(holder, now, ttlMs, { hostname, alive: opts.alive }),
      record: cur.record,
      path: file,
      archived,
    }
  }
  const lease = new Lease({ file, record, heartbeatMs, enabled: opts.heartbeat !== false })
  REGISTRY.set(file, { lease, refs: 1 })
  return {
    ok: true,
    created: true,
    degraded: false,
    lease,
    record: lease.snapshot(),
    path: file,
    reason: 'stale_takeover',
    archived,
    previousHolder: summarize(holder, now, ttlMs, { hostname, alive: opts.alive }),
  }
}

/**
 * 释放：引用计数归零才真正解锁（裁定 SL-02）。
 * @param {object} lease
 * @returns {{released:boolean, remained:number}}
 */
export function releaseLock(lease) {
  if (!lease || typeof lease !== 'object') return { released: false, remained: 0 }
  const entry = REGISTRY.get(lease.file)
  if (!entry || entry.lease !== lease) {
    // 不在注册表里（noop lease / 已被释放）→ 尽力清理自己的残留记录
    try { lease.stop?.() } catch { /* ignore */ }
    return { released: false, remained: 0 }
  }
  entry.refs -= 1
  if (entry.refs > 0) return { released: false, remained: entry.refs }
  REGISTRY.delete(lease.file)
  try { lease.stop() } catch { /* ignore */ }
  try {
    const cur = readLock(path.dirname(lease.file))
    if (isOwnRecord(cur.record, lease.record?.token)) unlinkSync(lease.file)
  } catch {
    /* 解锁失败不掩盖业务结果（与 fsx.withFileLock 同口径） */
  }
  return { released: true, remained: 0 }
}

/** 测试用：清空进程内注册表（不动磁盘）。 */
export function resetRegistryForTest() {
  for (const [, entry] of REGISTRY) {
    try { entry.lease?.stop?.() } catch { /* ignore */ }
  }
  REGISTRY.clear()
}

/** 本进程令牌（测试用来模拟「自己」。） */
export function processToken() {
  return PROCESS_TOKEN
}

/** 本机标识。 */
export function hostId() {
  return HOSTNAME
}

// ── 插件接线辅助 ────────────────────────────────────────────────────────────

/**
 * 三插件统一接线点（裁定 SL-06）：把「取锁 → 判冻结 → 注册释放」折叠成一次调用，
 * 避免三处 index.js 各写一遍容易分叉的样板。
 *
 * 冻结文案约定（D04 要求「写请求返回冻结类错误」）：`second_instance:<reason>`。
 * `WriteChannel` 对任何非空 `frozenReason` 都抛 `E_FROZEN`，故只读降级自动生效。
 *
 * 与同步盘/容量的**优先级**：同步盘与他机持锁都属于「不支持场景」，但要给出可区分的原因。
 * 调用方先算 sync/writable/capacity 再调本函数，本函数只在**尚未冻结**时追加锁判定
 * （`opts.alreadyFrozen === true` 则仍取锁但不改 frozenReason，保持一次冻结一次原因）。
 *
 * @param {string} dataRoot
 * @param {object} [opts]
 * @param {string} [opts.plugin]
 * @param {(msg:string, detail?:any)=>void} [opts.warn]
 * @param {boolean} [opts.alreadyFrozen]
 * @param {boolean} [opts.heartbeat]
 * @returns {{frozen:boolean, frozenReason:string, lease:object|null, ok:boolean, degraded:boolean, release:()=>void}}
 */
export function instanceGuard(dataRoot, opts = {}) {
  const already = opts.alreadyFrozen === true
  const res = acquireLock(dataRoot, { plugin: opts.plugin, heartbeat: opts.heartbeat, alive: opts.alive })
  if (!res.ok) {
    // 另一实例持锁 → 降只读（SPEC §15.8）
    opts.warn?.('实例锁：另一实例持锁，本实例降为只读', {
      reason: res.reason, holder: res.holder, path: res.path,
    })
    return {
      ok: false,
      degraded: false,
      frozen: true,
      frozenReason: already ? '' : `second_instance:${res.reason}`,
      lease: null,
      release: () => {},
    }
  }
  if (res.degraded) {
    // 锁机制自身不可用 → 不冻结（裁定 SL-05），但要告警留痕
    opts.warn?.('实例锁：锁机制不可用，已退化放行（不同步保护）', { reason: res.reason })
  }
  return {
    ok: true,
    degraded: res.degraded === true,
    frozen: already,
    frozenReason: '',
    lease: res.lease ?? null,
    release: () => {
      try { releaseLock(res.lease) } catch { /* 解锁失败不掩盖业务结果 */ }
    },
  }
}

// ── Lease ───────────────────────────────────────────────────────────────────

/**
 * 持锁凭证 + 心跳定时器。
 * 心跳写盘失败只降级不抛（裁定 SL-05）；定时器 `unref()`，不阻止进程退出。
 */
class Lease {
  constructor({ file, record, heartbeatMs, enabled }) {
    this.file = file
    this.record = { ...record }
    this.heartbeatMs = heartbeatMs
    this.enabled = enabled !== false
    this.degraded = false
    this.lastError = null
    this.beats = 0
    this._timer = null
    this.start()
  }

  start() {
    if (!this.enabled) return this
    if (this._timer) return this
    const ms = Math.max(1000, Number(this.heartbeatMs) || DEFAULT_HEARTBEAT_MS)
    this._timer = setInterval(() => this.beat(), ms)
    if (typeof this._timer.unref === 'function') this._timer.unref()
    return this
  }

  stop() {
    if (this._timer) {
      clearInterval(this._timer)
      this._timer = null
    }
    return this
  }

  /**
   * 手动心跳（测试直接调，不依赖定时器）。
   * @param {number} [now]
   */
  beat(now = Date.now()) {
    this.record.heartbeatAt = now
    this.record.heartbeatSeq = Number(this.record.heartbeatSeq ?? 0) + 1
    const res = overwrite(this.file, this.record)
    this.beats += 1
    if (!res.ok) {
      this.degraded = true
      this.lastError = res.error ?? 'unknown'
      return { ok: false, reason: `heartbeat_write_failed:${this.lastError}` }
    }
    this.degraded = false
    return { ok: true, seq: this.record.heartbeatSeq }
  }

  snapshot() {
    return { ...this.record }
  }
}

function makeNoopLease(reason) {
  return {
    file: '',
    record: null,
    degraded: true,
    reason,
    beats: 0,
    start() { return this },
    stop() { return this },
    beat() { return { ok: false, reason } },
    snapshot() { return null },
  }
}

// ── 底层文件操作 ────────────────────────────────────────────────────────────

/** 独占创建并写入。EEXIST 单独返回，便于上层区分「有人持锁」与「机制故障」。 */
function tryCreate(file, record) {
  let fd
  try {
    fd = openSync(file, 'wx')
  } catch (e) {
    return { ok: false, error: String(e?.code ?? e) }
  }
  try {
    writeSync(fd, JSON.stringify(record))
  } catch (e) {
    try { closeSync(fd) } catch { /* ignore */ }
    try { unlinkSync(file) } catch { /* ignore */ }
    return { ok: false, error: String(e?.code ?? e) }
  }
  try { closeSync(fd) } catch { /* ignore */ }
  return { ok: true }
}

/** 覆盖写（心跳与自我续期用；不独占，因为文件已存在）。 */
function overwrite(file, record) {
  let fd
  try {
    fd = openSync(file, 'w')
  } catch (e) {
    return { ok: false, error: String(e?.code ?? e) }
  }
  try {
    writeSync(fd, JSON.stringify(record))
  } catch (e) {
    try { closeSync(fd) } catch { /* ignore */ }
    return { ok: false, error: String(e?.code ?? e) }
  }
  try { closeSync(fd) } catch { /* ignore */ }
  return { ok: true }
}

/** 把陈旧锁改名留证（不删，便于追溯「谁抢了我的锁」）。 */
function archiveStale(file, now) {
  const target = `${file}.stale-${now}`
  try {
    renameSync(file, target)
    return target
  } catch {
    // 改名失败（目标已存在/只读）→ 退化为删除，否则接管一定失败
    try { unlinkSync(file); return null } catch { return null }
  }
}

function summarize(record, now, ttlMs, opts = {}) {
  if (!record) return null
  const st = staleness(record, now, Number(record.ttlMs ?? ttlMs), opts)
  return {
    pid: record.pid,
    hostname: record.hostname,
    plugin: record.plugin ?? '',
    startedAt: record.startedAt ?? null,
    heartbeatAt: record.heartbeatAt ?? null,
    heartbeatSeq: record.heartbeatSeq ?? null,
    ageMs: st.ageMs,
    stale: st.stale,
  }
}

function randomToken() {
  try {
    return randomBytes(8).toString('hex')
  } catch {
    return `${process.pid}-${Math.random().toString(16).slice(2)}`
  }
}
