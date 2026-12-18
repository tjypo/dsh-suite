// DSH 全家桶 —— 工具路由 trace 模块（筛选诊断面板，**只读**）
//
// 职责（SPEC §1.4）：筛选诊断面板只读呈现。**不发起任何写操作。**
// 由 `modules.trace.enabled` 控制；初始化失败仅禁用该模块并记告警。

import { readJsonlSync } from '../shared/fsx.js'

export class ToolRouterTrace {
  constructor(deps) {
    this.core = deps.core
    this.cfg = deps.cfg
    this.root = deps.root
    this.log = deps.log
  }

  async init() {
    this.log.info?.('[dsh-suite-toolrouter] trace 诊断面板已启用（只读）')
    return this
  }

  dispose() {}

  p(...seg) {
    return `${this.root}/${seg.join('/')}`
  }

  /** 面板五区块数据（SPEC §9）。全部只读。 */
  snapshot({ sessionId = null, limit = 100 } = {}) {
    const rows = this.#rows(sessionId)
    const tail = rows.slice(-limit)
    return {
      overview: {
        registry: this.core.cards.size,
        pinned: this.core.effectivePinned(),
        pass_through: this.core.passThroughState,
        fastpath_enabled: this.cfg.fastpath?.enabled === true,
        rule_version: this.core.rulePack?.ruleVersion ?? 1,
        rescreen_frozen: this.core.rescreenFrozen === true,
        todos: this.core.todos.length,
      },
      timeline: tail.map((r) => ({
        turn_id: r.turn_id,
        agent: r.agent,
        ts: r.ts,
        lane: r.fast_path ? r.fast_path.lane : (r.pass_through ? 'pass_through' : 'full'),
        final_set: r.final_set ?? [],
        budget_used: r.budget_used ?? 0,
        compensation: r.compensation === true,
      })),
      candidates: tail.filter((r) => !r.fast_path).map((r) => ({
        turn_id: r.turn_id,
        candidates: r.candidates ?? [],
        sticky: r.sticky ?? null,
        rescreen: r.rescreen ?? null,
      })),
      injection: tail.filter((r) => !r.fast_path).map((r) => ({
        turn_id: r.turn_id,
        final_set: r.final_set ?? [],
        filtered: r.filtered ?? [],
        not_in_candidates: r.not_in_candidates ?? [],
        budget_used: r.budget_used ?? 0,
        budget_cap: r.budget_cap ?? 0,
        high_risk: r.high_risk ?? [],
      })),
      todos: this.core.todos.slice(-50),
    }
  }

  #rows(sessionId) {
    const now = this.core.now()
    const d = new Date(now)
    const out = []
    for (let i = 0; i < 2; i += 1) {
      const dd = new Date(d.getFullYear(), d.getMonth() - i, 1)
      const ym = `${dd.getFullYear()}-${String(dd.getMonth() + 1).padStart(2, '0')}`
      try {
        const { rows } = readJsonlSync(this.p('metrics', `decisions_${ym}.jsonl`))
        for (const r of rows) {
          if (sessionId && r.session_id !== sessionId) continue
          out.push(r)
        }
      } catch { /* 文件不存在跳过 */ }
    }
    return out
  }
}

export default ToolRouterTrace
