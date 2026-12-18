// DSH 全家桶 —— 进化引擎 · trace 模块（只读诊断面板数据聚合）
//
// SPEC §2.1 `trace` = 技能诊断面板，**只读**，**不发起任何写操作**，由 `modules.trace.enabled` 控制。
//
// SPEC §11 面板五区块：
//   ①技能库总览（条数、观察态数、直通态状态、pinned 清单）
//   ②轮次时间轴
//   ③候选与打分（三分量可按 §8.2 复算）
//   ④注入结果与预算占用（索引子块、偏好子块、正文**分开计量**）
//   ⑤偏好卡列表（含 `last_reinforced` 与复核待办）
//
// 硬性要求：
//   - 未注入候选与被截断项必须列出并标注原因，不得隐藏；
//   - 沉淀草案与复核待办确认入口走写通道与确认分级，面板不直接落盘（本模块只出数据，不提供写方法）；
//   - 观测指标必须显式标注「仅观测，不用于验收」（AV-15）；
//   - 子 Agent 契约异常计数单列呈现（AV-07）；
//   - 注入位自动降级时面板红色提示（§16.15）。
//
// 裁定 EV-21（`observe_only` 标注的落地）
//   `metrics.observe_only` 七项在每个出参里都带 `observe_only: true` 与
//   `note: '仅观测，不用于验收'`；本模块另提供 `alertable_metrics()` 返回**允许配置告警**的指标名，
//   供配置校验层拒绝给 `observe_only` 类指标配告警（SPEC §11「告警配置层禁止对 observe_only 类指标配置告警」）。
//   理由：标注必须出现在数据面而不是只写在文档里，否则导出与看板会丢标注。

import { readJsonlSync } from '../shared/fsx.js'
import { BUDGETS } from '../shared/budget.js'
import { shingleSim, normalizeText } from '../shared/fastpath.js'

/** SPEC §11 观测项七项（不计达标）。 */
export const OBSERVE_ONLY_METRICS = Object.freeze([
  'skill_net_saving',
  'pref_adopt_rate',
  'skill_reuse_rate',
  'body_load_share',
  'pref_reinforce_coverage',
  'prefs_update_freq',
  'judge_divergence',
])

/** SPEC §15.2 考核指标七项（双阈值）。 */
export const ASSESSED_METRICS = Object.freeze([
  'skills_index_token',
  'skill_hit_rate',
  'body_effective_rate',
  'precip_convert_rate',
  'decision_log_replay',
  'pref_hit_rate',
  'correction_recur_rate',
])

const OBSERVE_NOTE = '仅观测，不用于验收'

export class EvolveTrace {
  /**
   * @param {object} deps
   * @param {import('./core.js').EvolveCore} deps.core
   * @param {import('./ctx.js').EvolveCtx} [deps.ctx]
   * @param {import('./precip.js').Precip} [deps.precip]
   * @param {object} [deps.cfg]
   * @param {object} [deps.log]
   */
  constructor(deps = {}) {
    this.core = deps.core
    this.ctx = deps.ctx ?? null
    this.precip = deps.precip ?? null
    this.cfg = deps.cfg ?? {}
    this.log = deps.log ?? { warn() {}, info() {} }
  }

  // ── 区块①：技能库总览 ───────────────────────────────────────────────────

  overview() {
    const skills = this.core.listSkills()
    const gray = skills.filter((s) => s.status === 'gray')
    const active = skills.filter((s) => s.status === 'active' && s.enabled)
    const pinned = skills.filter((s) => s.pinned)
    const prefs = this.core.listPrefs()
    const activePrefs = prefs.filter((p) => p.status === 'active')
    const passThrough = active.length === 0 && activePrefs.length === 0
    return {
      skills_total: skills.length,
      skills_active: active.length,
      skills_gray: gray.length,
      skills_disabled: skills.filter((s) => s.status === 'disabled').length,
      pinned: pinned.map((s) => ({ skill_id: s.skill_id, name: s.name, risk_level: s.risk_level, body_tokens: s.body_tokens })),
      pinned_budget: BUDGETS.pinnedBody,
      prefs_total: prefs.length,
      prefs_active: activePrefs.length,
      pass_through: passThrough,
      pass_through_note: passThrough ? '直通态：技能索引与活跃偏好均为空，本轮零匹配零追加' : null,
      drafts: this.precip?.listDrafts().length ?? 0,
      todos: this.core.listTodos().length,
      index_rows: this.core.listIndexIds().length,
    }
  }

  // ── 区块②：轮次时间轴 ───────────────────────────────────────────────────

  timeline({ limit = 50, sessionId = null } = {}) {
    const file = this.core.decisionLogFile()
    let rows = readJsonlSync(file, { limit: 5000 }).rows
    if (sessionId) rows = rows.filter((r) => String(r.session_id) === String(sessionId))
    const page = rows.slice(-Math.max(1, Math.min(200, Number(limit) || 50))).reverse()
    return {
      total: rows.length,
      rows: page.map((r) => ({
        turn_id: r.turn_id,
        agent: r.agent,
        session_id: r.session_id ?? null,
        ts: r.ts ?? null,
        pass_through: r.pass_through === true,
        zero_action: r.zero_action === true,
        timeout: r.timeout === true,
        question_reuse: r.question_reuse === true,
        injected_index: r.skills?.injected_index ?? [],
        body_loaded: r.skills?.body_loaded ?? [],
        prefs_injected: r.prefs?.injected ?? [],
        lane: r.fast_path?.lane ?? null,
      })),
    }
  }

  // ── 区块③：候选与打分（三分量可复算） ───────────────────────────────────

  /**
   * @param {string} turnId
   * @returns {{turn_id:string, rows:object[], replay_error:string|null}}
   */
  candidates(turnId) {
    const file = this.core.decisionLogFile()
    const rows = readJsonlSync(file, { limit: 5000 }).rows.filter((r) => String(r.turn_id) === String(turnId))
    const out = []
    let replayError = null
    for (const r of rows) {
      for (const c of r.skills?.candidates ?? []) {
        const expect = Math.min(
          1.0,
          0.75 * Number(c.vec ?? 0) + 0.25 * Number(c.rule_match ?? 0) + Number(c.tier_bonus ?? 0),
        )
        const ok = Math.abs(expect - Number(c.score ?? 0)) < 1e-6 || c.demoted === true
        if (!ok && !replayError) {
          replayError = `候选 ${c.skill_id} 复算不一致：记录 ${c.score}，按 §8.2 应为 ${expect}`
        }
        out.push({
          agent: r.agent,
          skill_id: c.skill_id,
          score: c.score,
          vec: c.vec,
          rule_match: c.rule_match,
          tier_bonus: c.tier_bonus,
          demoted: c.demoted === true,
          recompute: expect,
          replay_ok: ok,
          injected: (r.skills?.injected_index ?? []).includes(c.skill_id),
        })
      }
      // 未注入候选与被筛掉项必须列出并标注原因（不得隐藏）
      for (const f of r.skills?.filtered ?? []) {
        out.push({
          agent: r.agent,
          skill_id: f.skill_id,
          score: null,
          injected: false,
          reason: f.reason,
          hidden: false,
        })
      }
    }
    return { turn_id: String(turnId), rows: out, replay_error: replayError }
  }

  // ── 区块④：注入结果与预算占用（三项分开计量） ───────────────────────────

  budget({ limit = 50 } = {}) {
    const file = this.core.decisionLogFile()
    const rows = readJsonlSync(file, { limit: 5000 }).rows.slice(-Math.max(1, Math.min(200, Number(limit) || 50)))
    const sum = { skills_index: 0, prefs: 0, body: 0, pinned_body: 0, sub_block: 0, sub_body: 0 }
    const n = rows.length || 1
    for (const r of rows) {
      const b = r.budget_used ?? {}
      sum.skills_index += Number(b.skills_index ?? 0)
      sum.prefs += Number(b.prefs ?? 0)
      sum.body += Number(b.body ?? 0)
      sum.pinned_body += Number(b.pinned_body ?? 0)
      sum.sub_block += Number(b.sub_block ?? 0)
      sum.sub_body += Number(b.sub_body ?? 0)
    }
    return {
      caps: {
        skills_index: BUDGETS.skillsIndex,
        prefs: BUDGETS.prefs,
        body_main: BUDGETS.bodyMain,
        body_sub: BUDGETS.bodySub,
        pinned_body: BUDGETS.pinnedBody,
        sub_block: BUDGETS.subAgentToMain,
      },
      samples: rows.length,
      mean: {
        skills_index: Math.round(sum.skills_index / n),
        prefs: Math.round(sum.prefs / n),
        body: Math.round(sum.body / n),
        pinned_body: Math.round(sum.pinned_body / n),
        sub_block: Math.round(sum.sub_block / n),
        sub_body: Math.round(sum.sub_body / n),
      },
      over_cap: {
        skills_index: sum.skills_index / n > BUDGETS.skillsIndex,
        prefs: sum.prefs / n > BUDGETS.prefs,
        body_main: sum.body / n > BUDGETS.bodyMain,
      },
    }
  }

  // ── 区块⑤：偏好卡列表（含 last_reinforced 与复核待办） ───────────────────

  prefs({ domainId = null } = {}) {
    const rows = this.core.listPrefs(domainId)
    const now = this.core.clock.now()
    const decayDays = Number(this.cfg?.prefs?.decayDays ?? 90)
    const dayMs = 24 * 3600 * 1000
    return {
      total: rows.length,
      rows: rows.map((p) => ({
        pref_id: p.pref_id,
        scope: p.scope,
        domain_id: p.domain_id,
        type: p.type,
        text: p.text,
        origin_signal: p.origin_signal,
        confidence: p.confidence,
        status: p.status,
        last_reinforced: p.last_reinforced,
        days_since_reinforced: Math.floor((now - Number(p.last_reinforced ?? now)) / dayMs),
        decayed: p.status === 'active' && now - Number(p.last_reinforced ?? now) > decayDays * dayMs,
        mem_applied: p.mem_applied === true,
      })),
      review_todos: this.core.listTodos().filter((t) => t.kind === 'pref_review'),
    }
  }

  // ── 草案与待办（只读呈现；确认入口走 ev:apply） ─────────────────────────

  drafts() {
    const list = this.precip?.listDrafts() ?? []
    return {
      total: list.length,
      rows: list.map((d) => ({
        draft_id: d.draft_id,
        kind: d.kind,
        state: d.state,
        observed: d.observed ?? 0,
        corrections: d.corrections ?? 0,
        gray_rounds: Number(this.cfg?.prefs?.grayRounds ?? 5),
        samples: d.samples ?? null,
        confidence: d.confidence ?? null,
        generated_at: d.generated_at ?? null,
        items: (d.items ?? []).map((it) => ({ id: it.skill_id ?? it.pref_id, name: it.name ?? null, text: it.text ?? null })),
        // 确认入口说明（面板不得直接落盘）
        confirm_channel: 'ev:apply',
        confirm_action: 'calib_confirm',
      })),
    }
  }

  todos() {
    return {
      total: this.core.listTodos().length,
      rows: this.core.listTodos().map((t) => ({
        ...t,
        write_channel: 'ev:apply',
      })),
    }
  }

  // ── 指标（考核 vs 观测） ────────────────────────────────────────────────

  /**
   * 指标面板数据。考核指标带双阈值；观测指标强制标注「仅观测，不用于验收」。
   */
  metrics() {
    const m = this.cfg?.metrics ?? {}
    const assessed = {}
    for (const key of ASSESSED_METRICS) {
      const row = m[key] ?? {}
      assessed[key] = {
        watch: row.watch ?? null,
        pass: row.pass ?? null,
        observe: row.observe === true,
        window: row.window ?? null,
        note: row.observe === true ? OBSERVE_NOTE : null,
      }
    }
    const observeOnly = {}
    for (const key of OBSERVE_ONLY_METRICS) {
      observeOnly[key] = { value: null, observe_only: true, note: OBSERVE_NOTE, alertable: false }
    }
    return {
      assessed,
      observe_only: observeOnly,
      observe_note: OBSERVE_NOTE,
      alertable_metrics: this.alertableMetrics(),
    }
  }

  /** 允许配置告警的指标名（`observe_only` 类一律排除；SPEC §11 配置校验层据此拒绝）。 */
  alertableMetrics() {
    const m = this.cfg?.metrics ?? {}
    return ASSESSED_METRICS.filter((k) => m[k]?.observe !== true)
  }

  /** 判断某指标是否被禁止配告警（供配置校验层调用）。 */
  isAlertForbidden(metricName) {
    return OBSERVE_ONLY_METRICS.includes(String(metricName))
      || this.cfg?.metrics?.[metricName]?.observe === true
  }

  // ── 子 Agent 契约异常（AV-07，单列呈现） ────────────────────────────────

  contract() {
    const stats = this.ctx?.contractStats?.() ?? { window: 0, ratio: 0, limit: 0.05, alert: false }
    const ratio = Number(this.cfg?.hardening?.subagentContractAlertRatio ?? 0.05)
    return {
      window: stats.window ?? 0,
      violations: stats.window ?? 0,
      ratio: Number(stats.ratio ?? 0),
      threshold: ratio,
      alerted: stats.alert === true,
      level: stats.alert === true ? 'P2' : null,
      note: stats.alert === true
        ? `契约异常占比 ${(Number(stats.ratio ?? 0) * 100).toFixed(1)}% > ${(ratio * 100).toFixed(1)}%，已触发 P2 告警（不拦截主链路）`
        : null,
    }
  }

  // ── 注入位降级提示（§16.15 面板红色提示） ──────────────────────────────

  injection() {
    const mode = this.cfg?.inject?.positionMode ?? 'before_retrieval'
    const degraded = mode !== 'before_retrieval'
    return {
      position_mode: mode,
      degraded,
      level: degraded ? 'P2' : null,
      note: mode === 'after_retrieval'
        ? '注入位降级一：子块追加于检索注入内容之后（段尾），已启用幂等去重防止重复注入'
        : mode === 'none'
          ? '注入位降级二：无可用注入位，技能退化为技能库 + 人工检索复制，偏好摘要经 mem:apply 走项目约定候选路径'
          : null,
      idempotent_key: this.cfg?.inject?.idempotentKey ?? 'turn_id+block',
    }
  }

  // ── 汇总（面板一次性拉取） ─────────────────────────────────────────────

  snapshot({ domainId = null, limit = 50 } = {}) {
    return {
      overview: this.overview(),
      timeline: this.timeline({ limit }),
      budget: this.budget({ limit }),
      prefs: this.prefs({ domainId }),
      drafts: this.drafts(),
      todos: this.todos(),
      metrics: this.metrics(),
      contract: this.contract(),
      injection: this.injection(),
      read_only: true,
    }
  }
}

/** 相似度（面板可复算用）。 */
export { shingleSim, normalizeText }
