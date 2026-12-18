// DSH 全家桶 —— 工具路由 board 模块（统一管控看板，**不自建写通道**）
//
// 职责（SPEC §1.4 / 不变式 ⑫）：
//   - 只经两插件**已登记通道**聚合呈现与受控操作，不自建写通道、不绕过确认分级。
//   - 对 v6.4 的操作能力以其既有通道权限矩阵为上限。
//   - 看板六页：总览 / 成本 / 指标 / 治理 / 诊断 / 告警。
// 由 `modules.board.enabled` 控制；初始化失败仅禁用该模块并记告警。

import { readJsonlSync } from '../shared/fsx.js'

/** 看板六页（SPEC §9.2）。 */
export const BOARD_PAGES = Object.freeze(['overview', 'cost', 'metrics', 'governance', 'diagnostics', 'alerts'])

export class ToolRouterBoard {
  constructor(deps) {
    this.core = deps.core
    this.cfg = deps.cfg
    this.root = deps.root
    this.log = deps.log
    this.api = deps.api ?? null
    this.coop = deps.coop ?? null
    this.memory = deps.memory ?? null
  }

  async init() {
    this.log.info?.('[dsh-suite-toolrouter] board 统一看板已启用（无写通道）')
    return this
  }

  dispose() {}

  p(...seg) {
    return `${this.root}/${seg.join('/')}`
  }

  /** 一页数据。未知页名 → 返回 null（由通道层转 E_SCHEMA）。 */
  page(name, opts = {}) {
    switch (name) {
      case 'overview': return this.#overview()
      case 'cost': return this.#cost()
      case 'metrics': return this.#metrics()
      case 'governance': return this.#governance()
      case 'diagnostics': return this.#diagnostics()
      case 'alerts': return this.#alerts()
      default: return null
    }
  }

  #overview() {
    const h = this.core.health()
    return {
      registry: h.registry,
      index_rows: h.indexRows,
      pinned: h.pinned,
      pass_through: h.passThrough,
      fastpath_enabled: h.fastpathEnabled,
      rule_version: h.fastpathRuleVersion,
      rescreen_frozen: h.rescreenFrozen,
      frozen: h.frozen,
      coop_available: this.cfg.coop?.enabled === true && this.coop !== null,
    }
  }

  #cost() {
    const snap = this.core.budget.snapshot()
    const rows = this.#rows().filter((r) => !r.fast_path && r.compensation !== true)
    const tail = rows.slice(-200)
    const resident = tail.length
      ? Math.round(tail.reduce((s, r) => s + (r.budget_used ?? 0), 0) / tail.length)
      : 0
    const rescreenTokens = tail.reduce(
      (s, r) => s + (r.rescreen?.tokens_in ?? 0) + (r.rescreen?.tokens_out ?? 0), 0,
    )
    return {
      rescreen: snap,
      tools_resident_token: { value: resident, watch: 900, pass: 800, samples: tail.length },
      rescreen_tokens_in_window: rescreenTokens,
      pass_through_budget: this.cfg.passThrough?.budget ?? 1500,
      three_suite_alert_factor: 1.2,
    }
  }

  #metrics() {
    const rows = this.#rows()
    const turns = rows.filter((r) => r.compensation !== true)
    const light = turns.filter((r) => r.fast_path)
    const full = turns.filter((r) => !r.fast_path)
    const withRescreen = full.filter((r) => r.rescreen?.called === true)
    const replay = full.filter((r) => Array.isArray(r.final_set))
    const catalog = full.filter((r) => r.miss_recovery?.catalog === true)
    const n = Math.max(1, full.length)
    const m = this.cfg.metrics ?? {}
    const rate = (num, den) => (den > 0 ? Math.round((num / den) * 1e6) / 1e6 : 0)
    return {
      screen_hit_rate: { value: rate(replay.length, n), watch: m.screenHitRate?.watch ?? 0.92, pass: m.screenHitRate?.pass ?? 0.96, window: n },
      miss_rate: { value: rate(catalog.length, n), watch: m.missRate?.watch ?? 0.08, pass: m.missRate?.pass ?? 0.04, window: n },
      decision_log_replay: { value: rate(replay.length, n), watch: 0.98, pass: 1.0, window: n },
      fast_path_share: { value: rate(light.length, Math.max(1, turns.length)), observe_only: true },
      rescreen_share: { value: rate(withRescreen.length, n), observe_only: true },
      catalog_fallback_rate: { value: rate(catalog.length, n), watch: 0.01, pass: 0.005, window: n },
      observe_only: this.cfg.metrics?.observeOnly ?? [],
    }
  }

  #governance() {
    const cards = [...this.core.cards.values()]
    return {
      total: cards.length,
      active: cards.filter((c) => c.status === 'active').length,
      observe: cards.filter((c) => c.status === 'observe').length,
      disabled: cards.filter((c) => c.status === 'disabled' || c.enabled === false).length,
      high_risk: cards.filter((c) => c.risk_level >= 70).map((c) => ({ name: c.name, risk_level: c.risk_level, pinned: c.pinned })),
      pinned: this.core.effectivePinned(),
      todos: this.core.todos.slice(-50),
      // 看板不持有写通道：写操作一律经 tr:apply
      write_channel: 'tr:apply',
    }
  }

  #diagnostics() {
    const rows = this.#rows()
    return {
      pending_compensations: this.core.pending.size,
      rescreen_frozen: this.core.rescreenFrozen === true,
      illegal_rescreen_streak: this.core.illegalRescreenStreak ?? 0,
      sessions: this.core.sessions.size,
      last_turns: rows.slice(-50).map((r) => ({
        turn_id: r.turn_id,
        ts: r.ts,
        compensation: r.compensation === true,
        rescreen: r.rescreen ?? null,
        degrade: r.degrade ?? null,
        restrict: r.restrict ?? null,
      })),
      coop_state: this.cfg.coop?.enabled === true ? 'enabled' : 'disabled',
    }
  }

  #alerts() {
    const out = []
    const snap = this.core.budget.snapshot()
    if (snap.rescreen && snap.rescreen.alert === true) {
      out.push({ level: 'P2', code: 'E_BUDGET_EXCEEDED', msg: '复筛月度预算已过告警线' })
    }
    if (this.core.rescreenFrozen === true) {
      out.push({ level: 'P2', code: 'E_MODEL_DEGRADED', msg: '复筛连续三轮非法输出，已冻结转本地层' })
    }
    if (this.cfg.coop?.enabled !== true || !this.coop) {
      out.push({ level: 'P3', code: 'E_COOP_UNAVAILABLE', msg: '联动不可用，两插件各自独立运行' })
    }
    for (const t of this.core.todos.slice(-20)) {
      out.push({ level: 'P3', code: t.kind, msg: t.title })
    }
    return { items: out, levels: this.cfg.alerts?.levels ?? ['P1', 'P2', 'P3'] }
  }

  #rows() {
    const now = this.core.now()
    const d = new Date(now)
    const out = []
    for (let i = 0; i < 2; i += 1) {
      const dd = new Date(d.getFullYear(), d.getMonth() - i, 1)
      const ym = `${dd.getFullYear()}-${String(dd.getMonth() + 1).padStart(2, '0')}`
      try {
        const { rows } = readJsonlSync(this.p('metrics', `decisions_${ym}.jsonl`))
        for (const r of rows) out.push(r)
      } catch { /* 文件不存在跳过 */ }
    }
    return out
  }
}

export default ToolRouterBoard
