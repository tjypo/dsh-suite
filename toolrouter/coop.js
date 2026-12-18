// DSH 全家桶 —— 工具路由 coop 模块（与 v6.4 双插件联动，**可选增强**）
//
// 五条边界（SPEC §8.1）：
//   ① 可选   —— v6.4 不在装 / 通道不可达 / 协议不匹配 → 联动整体失效并告警，两插件各自独立运行
//   ② 单向   —— 只读拉取 + 事件单向发布，v6.4 无反向事件义务
//   ③ 一跳   —— 事件携带 hop（起始 0，再发布递增）；hop > 1 队列入口直接丢弃
//   ④ 不新增写路径 —— 联动产生的变更仍走各自单一写通道与人工确认
//   ⑤ 授权最小化 —— 只读 mem:health / mem:turns / mem:turnDetail；
//                   TR-M13 判通道不可用时降级为文件只读探测，授权范围仅 v6.4 的 metrics 与决策日志
//   数据全部本地留存不出网。

import { readdirSync } from 'node:fs'
import { readJsonlSync, appendJsonlSync, readJsonSync } from '../shared/fsx.js'
import { suitePath } from '../shared/paths.js'

export const COOP_PROTOCOL = 1

export class ToolRouterCoop {
  constructor(deps) {
    this.core = deps.core
    this.cfg = deps.cfg
    this.root = deps.root
    this.log = deps.log
    this.dataRoot = deps.dataRoot
    /** @type {(channel:string, args?:object)=>Promise<any>|null} 记忆插件通道调用器（只读） */
    this.memoryCaller = deps.memoryCaller ?? null
    this.now = deps.now ?? (() => Date.now())

    this.queue = []
    this.pullCounter = 0
    /** 滚动 100 次解析窗口（解析失败率 >20% → 联合指标不可用） */
    this.parseWindow = []
    this.protocolMismatch = false
    this.disabled = false
    this.disabledReason = null
  }

  async init() {
    const want = this.cfg.coop?.protocolVersion ?? COOP_PROTOCOL
    if (want !== COOP_PROTOCOL) {
      this.protocolMismatch = true
      this.disabled = true
      this.disabledReason = 'protocol_mismatch'
      this.log.warn?.('[dsh-suite-toolrouter] 联动协议版本不匹配，已禁用联动', want, COOP_PROTOCOL)
    }
    return this
  }

  dispose() {
    this.queue.length = 0
  }

  p(...seg) {
    return suitePath(this.root, ...seg)
  }

  get available() {
    return !this.disabled && this.cfg.coop?.enabled === true
  }

  status() {
    return {
      available: this.available,
      state_code: this.available ? null : 'E_COOP_UNAVAILABLE',
      protocol_version: COOP_PROTOCOL,
      configured_protocol: this.cfg.coop?.protocolVersion ?? COOP_PROTOCOL,
      protocol_mismatch: this.protocolMismatch,
      disabled_reason: this.disabledReason,
      pull_form: this.memoryCaller ? 'channel' : 'file_probe',
      queue: this.queue.length,
      queue_cap: this.cfg.coop?.eventQueueCap ?? 500,
      parse_fail_ratio: this.parseFailRatio(),
      joint_metrics_available: this.jointMetricsAvailable(),
      drafts: this.#drafts(),
    }
  }

  parseFailRatio() {
    if (!this.parseWindow.length) return 0
    const bad = this.parseWindow.filter((x) => x === false).length
    return Math.round((bad / this.parseWindow.length) * 1e6) / 1e6
  }

  jointMetricsAvailable() {
    const cap = this.cfg.coop?.parseFailRatioUnavailable ?? 0.2
    return this.available && this.parseFailRatio() <= cap
  }

  // ── 事件入队（hop 防环，SPEC §8 / AV-10） ────────────────────────────────
  enqueue(event) {
    const hop = Number(event?.hop ?? 0)
    if (!Number.isFinite(hop) || hop < 0) return { accepted: false, reason: 'invalid_hop' }
    if (hop > 1) {
      // hop > 1：队列入口直接丢弃，不进队列，记调试日志与计数
      this.droppedByHop = (this.droppedByHop ?? 0) + 1
      this.log.debug?.('[dsh-suite-toolrouter] coop hop>1 丢弃', hop)
      return { accepted: false, reason: 'hop_exceeded', dropped: this.droppedByHop }
    }
    const cap = this.cfg.coop?.eventQueueCap ?? 500
    if (this.queue.length >= cap) {
      // 队列上限为事后兜底：溢出丢最旧
      this.queue.shift()
      this.overflow = (this.overflow ?? 0) + 1
    }
    this.queue.push({ ...event, hop, received_at: this.now() })
    return { accepted: true, queue: this.queue.length }
  }

  /** 事件单向发布（只写自己的 coop/events_YYYY-MM.jsonl）。 */
  publish(event) {
    if (!this.available) return { published: false, reason: this.disabledReason ?? 'disabled' }
    const d = new Date(this.now())
    const ym = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
    const row = {
      ts: this.now(),
      hop: Number(event?.hop ?? 0),
      pull_form: this.memoryCaller ? 'channel' : 'file_probe',
      protocol_version: COOP_PROTOCOL,
      device_id: event?.device_id ?? null,
      payload: event?.payload ?? null,
    }
    try {
      appendJsonlSync(this.p('coop', `events_${ym}.jsonl`), row)
      return { published: true }
    } catch (e) {
      this.log.warn?.('[dsh-suite-toolrouter] coop 事件发布失败', e?.message)
      return { published: false, reason: String(e?.message ?? e) }
    }
  }

  // ── 只读拉取（每 5 轮或会话结束） ─────────────────────────────────────────
  /**
   * @returns {Promise<{pulled:boolean, form:string, rows:number, reason?:string}>}
   */
  async pull() {
    if (!this.available) {
      return { pulled: false, form: 'none', rows: 0, reason: this.disabledReason ?? 'disabled' }
    }
    this.pullCounter += 1
    const every = this.cfg.coop?.pullEveryTurns ?? 5
    if (this.pullCounter % every !== 0) {
      return { pulled: false, form: 'throttled', rows: 0 }
    }
    if (typeof this.memoryCaller === 'function') {
      try {
        const health = await this.memoryCaller('mem:health', {})
        this.#recordParse(true)
        return { pulled: true, form: 'channel', rows: 1, health }
      } catch (e) {
        this.#recordParse(false)
        this.log.warn?.('[dsh-suite-toolrouter] coop 通道拉取失败，降级为文件只读探测', e?.message)
        return this.#fileProbe()
      }
    }
    return this.#fileProbe()
  }

  /** 文件只读探测：授权范围仅 v6.4 的 metrics 与决策日志（写入严格为零）。 */
  #fileProbe() {
    const memRoot = suitePath(this.dataRoot, 'auto')
    const now = this.now()
    const d = new Date(now)
    const ym = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
    const file = `${memRoot}/metrics/decisions_${ym}.jsonl`
    try {
      const { rows, bad } = readJsonlSync(file)
      this.#recordParse(true)
      if (bad > 0) this.#recordParse(false)
      return { pulled: true, form: 'file_probe', rows: rows.length, bad, file }
    } catch (e) {
      this.#recordParse(false)
      return { pulled: false, form: 'file_probe', rows: 0, reason: String(e?.message ?? e) }
    }
  }

  #recordParse(ok) {
    this.parseWindow.push(ok === true)
    if (this.parseWindow.length > 100) this.parseWindow.shift()
  }

  /** 校准草案清单（观察态，不自动落盘）。 */
  #drafts() {
    const dir = this.p('coop', 'calib')
    const out = []
    try {
      for (const f of readdirSync(dir)) {
        if (!f.endsWith('.json')) continue
        const d = readJsonSync(`${dir}/${f}`)
        if (d) out.push({ id: f.replace(/\.json$/, ''), kind: d.kind ?? null, state: d.state ?? 'gray', items: (d.items ?? []).length })
      }
    } catch { /* 目录不存在 → 空清单 */ }
    return out
  }

  /** 周期校准（每周首次启动，本地规则算子，不消耗外部模型 token）。 */
  weeklyCalibrate() {
    if (!this.available) return { drafted: 0, reason: this.disabledReason ?? 'disabled' }
    const drafts = []
    const max = this.cfg.coop?.calib?.draftMax ?? 20
    // 六类草案里本实现只产出三类本地可计算的：描述待改、淘汰候选、快答词表调整候选
    for (const c of this.core.cards.values()) {
      if (drafts.length >= max) break
      if (c.probe_rank !== null && c.probe_rank !== undefined && Number(c.probe_rank) > (this.cfg.screen?.probeRankPass ?? 5)) {
        drafts.push({ kind: 'desc_needs_fix', items: [{ tool_id: c.tool_id, name: c.name, probe_rank: c.probe_rank }] })
      }
    }
    for (const c of this.core.cards.values()) {
      if (drafts.length >= max) break
      if (c.pinned !== true && c.use_count_30d === 0 && c.status === 'observe') {
        drafts.push({ kind: 'retire_candidate', items: [{ tool_id: c.tool_id, name: c.name }] })
      }
    }
    const dir = this.p('coop', 'calib')
    let written = 0
    for (const d of drafts) {
      const id = `${d.kind}-${this.now()}`
      try {
        appendJsonlSync(`${dir}/index.jsonl`, { id, ...d, generated_at: this.now(), ttl_days: this.cfg.coop?.calib?.ttlDays ?? 90, state: 'gray' })
        written += 1
      } catch { /* 草案写失败不阻断 */ }
    }
    return { drafted: written, kinds: [...new Set(drafts.map((d) => d.kind))] }
  }
}

export default ToolRouterCoop
