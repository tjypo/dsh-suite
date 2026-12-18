// DSH 全家桶 —— 记忆插件 · trace 模块（召回诊断面板）
//
// SPEC §11.1：四个区块（轮次时间轴 / 候选与打分 / 注入结果 / 过滤项与原因），
// 全部只读、**零写入入口**（模块禁止：不发起任何写操作）。
//
// 附加要求逐条落地：
//   - 打分链路展示向量、全文、时效与加权四项分量，使任一结果可被复算 → `components`
//   - 单轮详情展示预算占用与剩余 → `budget{used,cap,remaining}`
//   - 快答/轻任务轻量轮按分支与类别（或工具标识）呈现 → `fast_path`
//   - 快答熔断状态以告警形式呈现 → `alerts[].code === 'fastpath_circuit_open'`
//   - 子 Agent 契约异常计数单列 → `sub_agent_contract`
//   - 观测类指标显式标注「仅观测，不用于验收」→ `observe_only: true` + `note`
//
// 裁定 MEM-21（trace 的读通道）
//   §11.1 只说「面板」，没给通道名。本模块不新增通道（§6.5「不得新增未登记码」同理适用于通道），
//   只做两件事：① 注册一条**只读**的 `mem:trace` 通道（它不在 §6.1 十条里，故走独立 RouteHost
//   精确路由、不进 `MemoryApi.CHANNELS`，避免污染十条通道的编号空间）；② 产出面板数据快照。
//   理由：十条通道是 SPEC 钉死的接口面，扩展读接口必须放在十条之外且仍走统一写/审计包装。

import { suitePath } from '../shared/paths.js'
import { Channel, suiteError } from '../shared/errors.js'
import { channelPath } from '../shared/web.js'
import { readJsonlSync } from '../shared/fsx.js'
import { pageSize, LIMITS, BUDGETS } from '../shared/budget.js'
import { scoreEntry } from './core.js'

/** 面板四区块（顺序即 §11.1 表格顺序）。 */
export const PANEL_SECTIONS = Object.freeze(['timeline', 'candidates', 'injected', 'filtered'])

export class MemoryTrace {
  /**
   * @param {object} deps
   * @param {object} deps.ctx
   * @param {object} deps.log
   * @param {object} deps.cfg
   * @param {import('./core.js').MemoryCore} deps.core
   * @param {import('./api.js').MemoryApi} deps.api
   */
  constructor(deps) {
    this.ctx = deps.ctx
    this.log = deps.log ?? console
    this.cfg = deps.cfg ?? {}
    this.core = deps.core
    this.api = deps.api
    /** 面板快照缓存：`sid -> { ts, snapshot }`（只读缓存，不落盘）。 */
    this._snapshots = new Map()
    this._disposers = []
  }

  async init() {
    // 面板是纯读：init 不产生任何副作用（§11.1「零写入入口」）
    this._snapshots.clear()
    return this
  }

  dispose() {
    for (const d of this._disposers.splice(0)) {
      try {
        d?.()
      } catch {
        /* ignore */
      }
    }
    this._snapshots.clear()
  }

  // ── 区块一：轮次时间轴 ───────────────────────────────────────────────────

  /**
   * 轮次时间轴（最近 N 轮）。
   * @param {{sessionId?:string, limit?:number}} [q]
   */
  timeline({ sessionId, limit = 50 } = {}) {
    const n = pageSize(limit)
    const rows = readJsonlSync(suitePath(this.core.root, 'metrics', 'turns.jsonl'), { limit: 2000 }).rows
    let list = rows
    if (sessionId) list = list.filter((r) => String(r?.session_id) === String(sessionId))
    return list.slice(-n).reverse().map((r) => ({
      turn_id: r?.turn_id ?? null,
      session_id: r?.session_id ?? null,
      ts: r?.ts ?? null,
      lane: r?.lane ?? 'full',
      category: r?.fast_path?.category ?? null,
      tool_id: r?.fast_path?.tool_id ?? null,
      injected_count: Array.isArray(r?.injected) ? r.injected.length : 0,
      budget_used: Number(r?.budget_used ?? 0),
      budget_cap: Number(r?.budget_cap ?? BUDGETS.retrieved),
      light: r?.lane === 'chat' || r?.lane === 'light_tool',
    }))
  }

  // ── 区块二：候选与打分（四分量可复算） ───────────────────────────────────

  /**
   * 单轮候选与打分。
   * @param {string} turnId
   */
  candidates(turnId) {
    const d = this.decisionOf(turnId)
    if (!d) throw suiteError('E_NOT_FOUND', { turnId })

    const out = []
    for (const id of d.injected ?? []) {
      const row = this.core.rowById(id)
      out.push(this.candidateShape(id, row, d.scores?.[id] ?? null, true, null))
    }
    for (const f of d.filtered ?? []) {
      const row = this.core.rowById(f.mem_id)
      out.push(this.candidateShape(f.mem_id, row, null, false, f.reason))
    }
    return {
      turn_id: d.turn_id,
      domain_id: d.domain_id,
      ts: d.ts,
      candidates: out.slice(0, LIMITS.pageMax),
      total: out.length,
    }
  }

  /**
   * 候选形状 —— `components` 必须能被 `scoreEntry` 复算回 `score`（面板「任一结果可被复算」）。
   */
  candidateShape(memId, row, score, injected, filterReason) {
    const ageDays = row?.updated_at ? Math.max(0, (Date.now() - Number(row.updated_at)) / 86400000) : 0
    const vec = Number(row?._vecScore ?? 0)
    const bm25 = Number(row?._bm25Score ?? 0)
    const recomputed = scoreEntry({
      vec,
      bm25,
      ageDays,
      pinned: Boolean(row?.marks?.marks?.includes('pinned')),
      successRate: Number(row?.success_rate ?? 0),
      crossDomain: row ? String(row.domain_id) !== String(this.core.domainId) : false,
    })
    return {
      mem_id: memId,
      layer: row?.layer ?? null,
      status: row?.status ?? null,
      injected: injected === true,
      filter_reason: filterReason,
      score,
      // 四项分量：向量 / 全文 / 时效 / 加权
      components: {
        vec,
        bm25,
        time_decay: recomputed.parts.timeDecay,
        weight_vec: 0.5,
        weight_bm25: 0.3,
        weight_time_decay: 0.2,
      },
      // 加权明细（#pin 0.15 / 绩效 0.10 / 跨域 ×0.7）
      bonuses: {
        pin: recomputed.parts.pin,
        perf: recomputed.parts.perf,
        cross_domain_discount: recomputed.parts.discount,
      },
      recomputed_score: recomputed.score,
      recomputable: Number.isFinite(score) ? Math.abs(recomputed.score - Number(score)) < 1e-6 : null,
      text: row?.text ?? null,
    }
  }

  // ── 区块三 / 四：注入结果与过滤项 ───────────────────────────────────────

  /**
   * 注入结果（已注入项）+ 预算占用与剩余。
   * @param {string} turnId
   */
  injected(turnId) {
    const d = this.decisionOf(turnId)
    if (!d) throw suiteError('E_NOT_FOUND', { turnId })
    const used = Number(d.budget_used ?? 0)
    const cap = Number(d.budget_cap ?? BUDGETS.retrieved)
    return {
      turn_id: d.turn_id,
      injected: d.injected ?? [],
      count: (d.injected ?? []).length,
      budget: { used, cap, remaining: Math.max(0, cap - used) },
      risk_flags: d.risk_flags ?? [],
      op_ids: d.op_ids ?? [],
      model_calls: Number(d.model_calls ?? 0),
    }
  }

  /**
   * 过滤项与原因（未注入候选必须列出并标注原因，不得隐藏）。
   * @param {string} turnId
   */
  filtered(turnId) {
    const d = this.decisionOf(turnId)
    if (!d) throw suiteError('E_NOT_FOUND', { turnId })
    const rows = (d.filtered ?? []).map((f) => ({
      mem_id: f.mem_id,
      reason: f.reason,
      row: this.core.rowById(f.mem_id),
    }))
    return { turn_id: d.turn_id, filtered: rows, count: rows.length }
  }

  // ── 轻量轮呈现 ───────────────────────────────────────────────────────────

  /** 快答/轻任务轻量轮（按分支与类别或工具标识）。 */
  lightTurns({ sessionId, limit = 50 } = {}) {
    const n = pageSize(limit)
    const rows = this.timeline({ sessionId, limit: 2000 })
      .filter((r) => r.light)
      .slice(0, n)
    return rows.map((r) => ({
      turn_id: r.turn_id,
      lane: r.lane,
      category: r.category,
      tool_id: r.tool_id,
      rule_version: this.cfg?.fastpath?.ruleVersion ?? 1,
      cooldown: false,
      injected: [],
    }))
  }

  // ── 告警 ─────────────────────────────────────────────────────────────────

  /**
   * 面板告警。P1 置红色（`level:'P1'`）。
   *  - 快答熔断状态（§10.7「熔断呈现：以告警形式呈现于诊断面板」）
   *  - 子 Agent 契约异常（§9.5 AV-07）
   */
  alerts() {
    const out = []
    const fp = this.cfg?.fastpath
    if (fp?.circuitOpen === true || fp?.enabled === false && fp?.tripped === true) {
      out.push({
        level: 'P1',
        code: 'fastpath_circuit_open',
        message: '快答判定器已熔断（连续 3 轮超时或单会话累计 5 轮超时），需人工复核后恢复',
        config_key: 'fastpath.enabled',
      })
    }
    const contract = this.contractStats()
    if (contract.alert) {
      out.push({
        level: 'P1',
        code: 'sub_agent_contract_anomaly',
        message: `子 Agent 契约异常率 ${(contract.ratio * 100).toFixed(1)}% 超过 5% 阈值`,
        window: contract.window,
      })
    }
    return out
  }

  /** 子 Agent 契约异常计数（面板单列，AV-07；只读窗口，不写入）。 */
  contractStats() {
    try {
      const win = this.core._contractWindow ?? []
      const bad = win.reduce((a, b) => a + (b ? 1 : 0), 0)
      return {
        window: win.length,
        bad,
        ratio: win.length ? bad / win.length : 0,
        alert: win.length >= 100 && bad / win.length > 0.05,
        observe_only: true,
        note: '仅观测，不用于验收',
      }
    } catch {
      return { window: 0, bad: 0, ratio: 0, alert: false, observe_only: true, note: '仅观测，不用于验收' }
    }
  }

  // ── 观测类指标 ───────────────────────────────────────────────────────────

  /** 观测类指标（显式标注「仅观测，不用于验收」）。 */
  observeMetrics() {
    const rows = this.timeline({ limit: 2000 })
    const total = rows.length || 1
    const chat = rows.filter((r) => r.lane === 'chat').length
    const light = rows.filter((r) => r.lane === 'light_tool').length
    return {
      observe_only: true,
      note: '仅观测，不用于验收（§15 AV-15）',
      metrics: {
        fastpath_ratio: chat / total,
        light_tool_ratio: light / total,
        sample_size: rows.length,
      },
    }
  }

  // ── 面板快照 ─────────────────────────────────────────────────────────────

  /**
   * 面板完整快照（四区块 + 预算 + 告警 + 观测指标）。
   * @param {{sessionId?:string, turnId?:string}} [q]
   */
  snapshot({ sessionId, turnId } = {}) {
    const tl = this.timeline({ sessionId })
    const tid = turnId ?? tl[0]?.turn_id ?? null
    const snap = {
      generated_at: Date.now(),
      sections: PANEL_SECTIONS,
      readonly: true,
      write_entry: false,
      timeline: tl,
      turn_id: tid,
      candidates: tid ? this.safe(() => this.candidates(tid)) : null,
      injected: tid ? this.safe(() => this.injected(tid)) : null,
      filtered: tid ? this.safe(() => this.filtered(tid)) : null,
      light_turns: this.lightTurns({ sessionId }),
      alerts: this.alerts(),
      sub_agent_contract: this.contractStats(),
      observe: this.observeMetrics(),
    }
    if (sessionId) this._snapshots.set(String(sessionId), { ts: snap.generated_at, snapshot: snap })
    return snap
  }

  // ── 读通道（只读，走统一包装） ───────────────────────────────────────────

  /**
   * 注册只读的 `mem:trace` 通道。**不写任何数据**。
   * @param {import('../shared/web.js').RouteHost} routes
   * @param {object} webServer
   */
  mountRoutes(routes, webServer) {
    if (!routes || !webServer) return []
    const channel = new Channel({
      auditFile: suitePath(this.core.root, 'metrics', 'console_audit.jsonl'),
      logger: this.log,
    })
    const specs = {
      'mem:trace': {
        perm: { minRole: 'viewer' },
        validate: (a) => (a && typeof a === 'object' && !Array.isArray(a) ? { ok: true } : { ok: false, error: 'args must be object' }),
        handler: async (a) => this.snapshot({ sessionId: a?.sessionId, turnId: a?.turnId }),
      },
      'mem:traceTurn': {
        perm: { minRole: 'viewer' },
        validate: (a) => (typeof a?.turnId === 'string' && a.turnId ? { ok: true } : { ok: false, error: 'turnId required' }),
        handler: async (a) => ({
          turn_id: a.turnId,
          candidates: this.candidates(a.turnId),
          injected: this.injected(a.turnId),
          filtered: this.filtered(a.turnId),
        }),
      },
    }
    const out = []
    for (const [name, spec] of Object.entries(specs)) {
      const handle = channel.route(name, spec)
      out.push(
        routes.exact(webServer, channelPath('memory', name), {
          methods: ['GET', 'POST'],
          validate: spec.validate,
          handler: async (payload, c) => {
            const r = await handle(payload, { role: c?.role })
            if (!r.ok) {
              const err = suiteError(r.error.code, r.error.details)
              err.message = r.error.msg
              throw err
            }
            return r.data
          },
        }),
      )
    }
    this._disposers.push(() => {
      for (const d of out) {
        try {
          d?.()
        } catch {
          /* ignore */
        }
      }
    })
    return out
  }

  // ── 内部 ─────────────────────────────────────────────────────────────────

  decisionOf(turnId) {
    if (!turnId) return null
    // 决策日志按月分文件（SPEC §5.5），这里取最近 3 个月的文件逐个找
    const files = this.core.decisionLogFiles?.() ?? []
    let found = null
    for (const f of files.slice(-3)) {
      const r = readJsonlSync(f, { limit: 5000 }).rows
      const hit = r.find((x) => String(x?.turn_id) === String(turnId))
      if (hit) found = hit
    }
    return found
  }

  safe(fn) {
    try {
      return fn()
    } catch (e) {
      this.log.warn?.('[dsh-suite-memory] trace 区块异常（面板降级）', e?.message)
      return null
    }
  }
}
