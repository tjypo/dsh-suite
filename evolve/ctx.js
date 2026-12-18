/**
 * evolve/ctx —— 索引子块与偏好摘要子块装配 / 正文按需加载 / 预算截断 / 子智能体装配。
 *
 * 模块边界：**不写入持久存储**（决策日志经单一通道写入由 `commitLog` 委托 core 的追加日志，
 * core 自身不对外提供写接口；除追加型日志外本模块零落盘）。
 *
 * 链路（SPEC §8.1 固定顺序，不得调换）：
 *   两单同源快答判定（命中 → 整轮零动作）
 *   → 直通态判定（技能索引与活跃偏好均为空 → 零匹配零追加记直通标记）
 *   → 问题沿用快判（归一化一致或相似度 ≥ 0.85 且上轮无纠正 → 沿用上轮子块跳过打分）
 *   → 索引打分（top-4、阈值 0.40）
 *   → 候选 ≤ 2 → 直接成集（零线上成本）
 *   → 子块装配（技能索引 ≤ 200 token + 偏好摘要 ≤ 100 token）
 *   → 命中技能正文按需加载（主 1500 / 子 800 token，超限截断并声明）
 *
 * 裁定 EV-08（问题沿用快判的相似度口径）：SPEC §8.1 写「归一化一致或相似度 ≥ 0.85」，
 *   实现采用 `shared/fastpath.js` 的 `shingleSim`（3-gram Jaccard，与两单问题沿用同算法），
 *   阈值取 `skills.questionReuse.shingleSim`（默认 0.85）。
 *
 * 裁定 EV-09（子块文本格式）：索引子块每行 `- <skill_id> <name>：<trigger_desc>`，
 *   偏好摘要子块每行 `- <pref_id> [<type>] <text>`。两子块都以固定标题行开头，
 *   保证幂等去重按「标题行 + turn_id」判定，而不是按全文。
 */
import { BUDGETS, estimateTokens, truncateByBudget } from '../shared/budget.js'
import {
  LANE, DEFAULT_RULE_PACK, judgeWithTimeout, JudgeCircuitBreaker,
  newSessionState, enterCooldown, tickCooldown, normalizeText, shingleSim,
} from '../shared/fastpath.js'

const SKILL_BLOCK_TITLE = '【技能索引】'
const PREF_BLOCK_TITLE = '【偏好摘要】'
const BODY_TRUNCATE_NOTICE = '正文已截断，完整版见技能库'

export class EvolveCtx {
  /**
   * @param {object} o
   * @param {import('./core.js').EvolveCore} o.core
   * @param {object} [o.config]
   * @param {object} [o.logger]
   */
  constructor(o = {}) {
    this.core = o.core
    this.cfg = o.config ?? o.core?.cfg ?? {}
    this.log = o.logger ?? o.core?.log ?? { warn() {}, error() {}, info() {} }
    this.breaker = new JudgeCircuitBreaker({ consecutive: 3, perSession: 5 })
    /** @type {Map<string, object>} turn_id → 已装配 plan（幂等键 turn_id+block） */
    this.turnPlans = new Map()
    /** @type {Set<string>} 已落盘的 `turn_id::agent`（落盘幂等，见 commitLog） */
    this.committed = new Set()
    /** 上轮状态（问题沿用 / 粘性子块） */
    this.last = { question: null, plan: null, domainId: null, sessionId: null }
    /** 子 Agent 契约异常计数（滚动 100 次窗口） */
    this.contractEvents = []
    this.forcedTimeout = null
  }

  // ── 预算与配置 ──────────────────────────────────────────────────────────
  get skillsCfg() { return this.cfg?.skills ?? {} }
  get prefsCfg() { return this.cfg?.prefs ?? {} }
  get injectCfg() { return this.cfg?.inject ?? {} }
  get timeoutCfg() { return this.cfg?.timeouts ?? {} }
  get fpCfg() { return this.cfg?.fastpath ?? {} }

  // ── 主入口 ──────────────────────────────────────────────────────────────
  /**
   * @param {object} input
   * @param {string} input.turnId
   * @param {string} input.agent 'main' | 子智能体标识
   * @param {string} input.sessionId
   * @param {string} input.domainId
   * @param {string} input.text
   * @param {object} [input.sessionState]
   * @param {boolean} [input.hasActiveSubtask]
   * @param {boolean} [input.prevSupplement]
   * @param {boolean} [input.prevWasLight]
   * @param {string} [input.prevQuestion]
   * @param {object} [input.prevPlan]
   * @param {object[]} [input.toolIndex]
   * @param {number} [input.subBodyLoadUsed]
   * @param {boolean} [input.forceTimeout] 测试注入：强制判定器超时
   * @param {boolean} [input.offline] 测试注入：模拟断网（匹配链路本就纯本地）
   */
  async planTurn(input) {
    const turnId = String(input.turnId ?? '')
    const agent = String(input.agent ?? 'main')
    const isSub = agent !== 'main'
    const domainId = String(input.domainId ?? '')

    // 幂等：同一 (turn_id, agent) 重复规划直接返回同一 plan。
    //
    // 幂等键必须带 agent：SPEC §5.3 要求「每轮一条、主智能体与每个子智能体各一条」，
    // 且 §8.6 子侧预算/合并限额独立计。若只按 turn_id 缓存，子 Agent 派发时
    // 拿到的会是主侧那份已装配好的 plan —— 子侧预算是主侧的一半（600/800），
    // 复用主侧 plan 等于让子侧超预算，也拿不到子侧自己的决策日志行。
    // 子块幂等（幂等键 turn_id+子块名）由 place() 的 turn 戳保证，与这里无关。
    const planKey = `${turnId}::${agent}`
    const cached = this.turnPlans.get(planKey)
    if (cached) return cached

    const plan = this.#emptyPlan(turnId, agent, isSub, domainId, input)

    // ── 步骤 1：两单同源快答判定（命中 → 整轮零动作） ─────────────────────
    let sessionState = input.sessionState ?? newSessionState(String(input.sessionId ?? ''), 1, 7)
    const judge = await this.#judge(input, sessionState)
    plan.judge = judge
    if (judge.timedOut) {
      this.breaker.record(true)
      plan.timeout = true
      plan.lane = LANE.FULL
      plan.judgeReason = judge.reason
      plan.zeroAction = false
      // 判定器超时：强制不命中、当轮走全链路；按链路硬预算触顶处置则零子块追加
      return this.#finish(plan, { reason: 'judge_timeout' })
    }
    this.breaker.record(false)
    if (judge.lane === LANE.CHAT || judge.lane === LANE.LIGHT_TOOL) {
      plan.lane = judge.lane
      plan.zeroAction = true
      plan.category = judge.category
      plan.toolId = judge.toolId ?? null
      plan.ruleVersion = judge.ruleVersion
      // 整轮零动作：不追加子块、不打分、不采信号、不更新 last_reinforced、不落本单日志
      return this.#finish(plan, { reason: 'fastpath_hit' })
    }
    plan.lane = LANE.FULL

    // ── 步骤 2：直通态判定 ────────────────────────────────────────────────
    const activeSkills = this.core.listSkills().filter((s) => s.enabled && s.status === 'active')
    const activePrefs = this.core.activePrefs(domainId)
    if (activeSkills.length === 0 && activePrefs.length === 0) {
      plan.passThrough = true
      plan.scored = false
      return this.#finish(plan, { reason: 'pass_through' })
    }

    // ── 链路硬预算结构性检查（裁定 EV-01） ─────────────────────────────────
    const chainMs = Number(this.timeoutCfg.chainTotalMs ?? 800)
    const segMs = Number(this.timeoutCfg.matchHardMs ?? 200) + Number(this.timeoutCfg.assembleMs ?? 100)
    if (input.forceTimeout === true || segMs > chainMs) {
      plan.timeout = true
      plan.retried = false
      return this.#finish(plan, { reason: 'chain_budget_exceeded' })
    }

    // ── 步骤 3：问题沿用快判 ──────────────────────────────────────────────
    const prevQ = input.prevQuestion ?? this.last.question
    const prevPlan = input.prevPlan ?? this.last.plan
    const reuse = this.#questionReuse(String(input.text ?? ''), prevQ, prevPlan, input)
    if (reuse) {
      plan.questionReuse = true
      plan.scored = false
      this.#copyBlocks(plan, prevPlan)
      return this.#finish(plan, { reason: 'question_reuse' })
    }

    // ── 步骤 4：索引打分 ──────────────────────────────────────────────────
    let scored
    try {
      scored = await this.core.score(String(input.text ?? ''), { domainId })
    } catch (e) {
      this.log.warn?.('[dsh-suite-evolve] 打分失败，当轮零子块追加', e?.message)
      plan.timeout = true
      return this.#finish(plan, { reason: 'score_error' })
    }
    plan.scored = true
    plan.skills.candidates = scored.candidates
    plan.skills.filtered = scored.filtered
    plan.scanned = scored.scanned

    // ── 步骤 5：候选 ≤ 2 → 直接成集（零线上成本） ─────────────────────────
    const directAt = Number(this.skillsCfg.directSetAt ?? 2)
    if (scored.candidates.length <= directAt) plan.directSet = true
    plan.externalCalls = 0 // 匹配链路纯本地，轮内外部模型调用恒为零

    // 步骤 6：子块装配（技能索引在前、偏好摘要随后；SPEC §2.3 / §8.1 固定顺序）
    this.#assembleSkillBlock(plan, scored.candidates, isSub)
    this.#assemblePrefBlock(plan, activePrefs, isSub)
    this.#fillEmptyBlocks(plan)
    this.#orderBlocks(plan)

    // ── 步骤 7：命中技能正文按需加载 ──────────────────────────────────────
    this.#loadBodies(plan, scored.candidates, isSub, Number(input.subBodyLoadUsed ?? 0))

    // 命中注入且当轮无纠正 → 更新 last_reinforced（快答/轻任务轮不更新）
    if (!plan.zeroAction) {
      for (const id of plan.skills.injectedIndex) this.core.reinforceSkill(id)
      for (const id of plan.prefs.injected) this.core.reinforcePref(id)
    }

    return this.#finish(plan, { reason: 'matched' })
  }

  // ── 快答判定 ────────────────────────────────────────────────────────────
  async #judge(input, sessionState) {
    const fpEnabled = this.fpCfg?.enabled !== false
    if (!fpEnabled) {
      return { lane: LANE.FULL, category: null, toolId: null, ruleVersion: 1, cooldown: false, reason: 'fastpath_disabled', timedOut: false, elapsedMs: 0 }
    }
    if (input.forceTimeout === true) {
      const hard = Number(this.timeoutCfg.judgeHardTimeoutMs ?? 80)
      return { lane: LANE.FULL, category: null, toolId: null, ruleVersion: 1, cooldown: false, reason: `judge_timeout:${hard}ms`, timedOut: true, elapsedMs: hard }
    }
    const judgeInput = {
      text: String(input.text ?? ''),
      sessionId: String(input.sessionId ?? ''),
      domainId: String(input.domainId ?? ''),
      turn: Number(input.turn ?? 0),
      inCooldown: Number(sessionState?.cooldownLeft ?? 0) > 0,
      hasActiveSubtask: input.hasActiveSubtask === true,
      prevSupplement: input.prevSupplement === true,
      prevWasLight: input.prevWasLight === true,
      toolIndex: Array.isArray(input.toolIndex) ? input.toolIndex : [],
    }
    try {
      const res = await judgeWithTimeout(judgeInput, this.core.rulePack?.() ?? DEFAULT_RULE_PACK, {
        hardTimeoutMs: Number(this.timeoutCfg.judgeHardTimeoutMs ?? 80),
        breaker: this.breaker,
      })
      return res
    } catch (e) {
      this.log.warn?.('[dsh-suite-evolve] 快答判定异常，fail-safe 走全链路', e?.message)
      return { lane: LANE.FULL, category: null, toolId: null, ruleVersion: 1, cooldown: false, reason: 'judge_error', timedOut: false, elapsedMs: 0 }
    }
  }

  // ── 问题沿用 ────────────────────────────────────────────────────────────
  #questionReuse(text, prevQ, prevPlan, input) {
    if (!prevPlan || !prevQ) return false
    // 上轮发生补注入 / 上轮为轻量轮 / 上轮发生用户纠正 → 一律不沿用（SPEC §8.1、§8.4 纠正信号）
    if (input.prevSupplement === true) return false
    if (input.prevWasLight === true) return false
    if (input.prevCorrection === true) return false
    if (prevPlan.zeroAction) return false
    if (prevPlan.passThrough) return false
    if (prevPlan.timeout) return false
    const a = normalizeText(text)
    const b = normalizeText(prevQ)
    if (!a || !b) return false
    if (a === b) return true
    const sim = Number(this.skillsCfg?.questionReuse?.shingleSim ?? 0.85)
    return shingleSim(a, b) >= sim
  }

  #copyBlocks(plan, prev) {
    plan.skills.injectedIndex = [...(prev.skills?.injectedIndex ?? [])]
    plan.skills.bodyLoaded = [...(prev.skills?.bodyLoaded ?? [])]
    plan.skills.candidates = [...(prev.skills?.candidates ?? [])]
    plan.skills.filtered = [...(prev.skills?.filtered ?? [])]
    plan.prefs.injected = [...(prev.prefs?.injected ?? [])]
    plan.prefs.truncated = [...(prev.prefs?.truncated ?? [])]
    plan.prefs.truncatedReasons = { ...(prev.prefs?.truncatedReasons ?? {}) }
    plan.blocks = { ...(prev.blocks ?? {}) }
    plan.budgetUsed = { ...(prev.budgetUsed ?? {}) }
    plan.bodyTruncated = prev.bodyTruncated === true
    this.#orderBlocks(plan)
  }

  /**
   * 固定子块顺序：技能索引子块在前、偏好摘要子块随后、正文最后。
   * SPEC §2.3「技能索引在前、偏好摘要随后」与 §8.1 均要求该顺序在三种注入位形态下一致。
   *
   * 裁定 EV-10（子块为空时的占位行）：SPEC 未规定命中轮子块为空时的呈现。
   *   实现：命中轮（已通过直通态与零动作判定）即使技能索引或偏好摘要为空，也输出该子块的
   *   标题行 + 一行「（本轮无命中）」。理由：诊断面板必须能看出「子块位存在但无命中」，
   *   与「子块位未装配（直通态/快答轮）」区分开；空标题行不计入 token 预算压力（< 20 token）。
   */
  #fillEmptyBlocks(plan) {
    if (plan.blocks.skillsIndex === '') {
      plan.blocks.skillsIndex = `${SKILL_BLOCK_TITLE}\n- （本轮无命中）`
    }
    if (plan.blocks.prefs === '') {
      plan.blocks.prefs = `${PREF_BLOCK_TITLE}\n- （本轮无命中）`
    }
  }

  #orderBlocks(plan) {
    plan.blockOrder = [SKILL_BLOCK_TITLE, PREF_BLOCK_TITLE, 'BODY'].filter((k) => {
      if (k === SKILL_BLOCK_TITLE) return !!plan.blocks?.skillsIndex
      if (k === PREF_BLOCK_TITLE) return !!plan.blocks?.prefs
      return !!plan.blocks?.body
    })
  }

  // ── 子块装配 ────────────────────────────────────────────────────────────
  #assembleSkillBlock(plan, candidates, isSub) {
    const budget = isSub
      ? Math.min(Number(this.injectCfg.skillsIndexBudget ?? BUDGETS.skillsIndex), BUDGETS.subAgentToMain)
      : Number(this.injectCfg.skillsIndexBudget ?? BUDGETS.skillsIndex)
    const rows = candidates.map((c) => {
      const s = this.core.getSkill(c.skill_id)
      return {
        id: c.skill_id,
        score: c.score,
        text: `- ${c.skill_id} ${s?.name ?? ''}：${s?.trigger_desc ?? ''}`,
      }
    })
    const { kept, truncated, used } = truncateByBudget(rows, budget, (r) => estimateTokens(r.text))
    plan.skills.injectedIndex = kept.map((r) => r.id)
    for (const t of truncated) plan.skills.filtered.push({ skill_id: t.id, reason: 'budget_truncated' })
    plan.budgetUsed.skillsIndex = used
    plan.blocks.skillsIndex = kept.length
      ? `${SKILL_BLOCK_TITLE}\n${kept.map((r) => r.text).join('\n')}`
      : ''
    if (isSub) plan.budgetUsed.subBlock = used
  }

  #assemblePrefBlock(plan, prefs, isSub) {
    // 冲突仲裁（P2 修复）：同一维度上的对立偏好只保留置信度最高的一条，
    // 其余压制并留痕。此前「输出用表格」与「不写表格、用散文」会同时进摘要，
    // 模型两头挨打；进化的做法应该是选出胜者，而不是把矛盾一直累积下去。
    const GROUPS = [
      { name: 'format', a: /表格|table/i, b: /散文|大段|段落|叙述|prose/i },
      { name: 'structure', a: /结论先行|先说结论/, b: /先论证|论证过程|过程优先|铺垫/ },
      { name: 'length', a: /简洁|精简|简短/, b: /详细|详尽|完整展开/ },
      { name: 'lang', a: /中文/, b: /英文|english/i },
    ]
    const seen = new Map()
    const usable = []
    for (const p of (Array.isArray(prefs) ? prefs.slice() : []).sort((a, b) => (b.confidence ?? 0) - (a.confidence ?? 0))) {
      const t = String(p?.text ?? '')
      const g = GROUPS.find((x) => x.a.test(t) || x.b.test(t))
      if (g) {
        const cur = seen.get(g.name)
        if (cur) {
          plan.prefs.truncated.push(p.pref_id)
          plan.prefs.truncatedReasons[p.pref_id] = `conflict_suppressed_by:${cur.id}`
          continue
        }
        seen.set(g.name, { id: p.pref_id })
      }
      usable.push(p)
    }
    const budget = Number(this.prefsCfg.summaryBudget ?? BUDGETS.prefs)
    const rows = usable
      .slice()
      .sort((a, b) => b.confidence - a.confidence)
      .map((p) => ({ id: p.pref_id, confidence: p.confidence, text: `- ${p.pref_id} [${p.type}] ${p.text}` }))
    const { kept, truncated, used } = truncateByBudget(rows, budget, (r) => estimateTokens(r.text))
    plan.prefs.injected = kept.map((r) => r.id)
    plan.prefs.truncated = truncated.map((t) => t.id)
    plan.prefs.truncatedReasons = Object.fromEntries(truncated.map((t) => [t.id, t.reason]))
    plan.budgetUsed.prefs = used
    plan.blocks.prefs = kept.length
      ? `${PREF_BLOCK_TITLE}\n${kept.map((r) => r.text).join('\n')}`
      : ''
    if (isSub) plan.budgetUsed.subBlock = (plan.budgetUsed.subBlock ?? 0) + used
  }

  // ── 正文按需加载 ────────────────────────────────────────────────────────
  #loadBodies(plan, candidates, isSub, subBodyLoadUsed) {
    const budget = isSub
      ? Number(this.skillsCfg.bodyMaxSub ?? BUDGETS.bodySub)
      : Number(this.skillsCfg.bodyMaxMain ?? BUDGETS.bodyMain)
    const maxPerTurn = Number(this.skillsCfg.bodyLoadSubPerTurn ?? 2)
    let used = 0
    let loadBudgetLeft = isSub ? Math.max(0, maxPerTurn - subBodyLoadUsed) : Infinity
    const parts = []
    let truncated = false

    // 高危技能命中加载须二级确认：本轮未确认则不加载（记 filtered）
    for (const c of candidates) {
      if (!plan.skills.injectedIndex.includes(c.skill_id)) continue
      const s = this.core.getSkill(c.skill_id)
      if (!s) continue
      if (s.risk_level >= Number(this.cfg?.riskHighThreshold ?? 70) && plan.highRiskConfirmed !== true) {
        plan.skills.filtered.push({ skill_id: s.skill_id, reason: 'high_risk_need_confirm' })
        continue
      }
      if (isSub && loadBudgetLeft <= 0) {
        plan.skills.quotaFallback = true
        continue
      }
      const res = this.core.loadBody(s.skill_id)
      if (!res.ok) {
        plan.skills.filtered.push({ skill_id: s.skill_id, reason: res.reason })
        continue
      }
      let body = res.body
      let tokens = estimateTokens(body)
      if (used + tokens > budget) {
        const room = Math.max(0, budget - used)
        const chars = Math.max(0, Math.floor(room / 1) - estimateTokens(BODY_TRUNCATE_NOTICE) - 2)
        body = body.slice(0, chars)
        tokens = estimateTokens(body)
        truncated = true
      }
      used += tokens
      if (isSub) loadBudgetLeft -= 1
      plan.skills.bodyLoaded.push(s.skill_id)
      parts.push(`## ${s.skill_id} ${s.name}\n${body}${truncated ? `\n（${BODY_TRUNCATE_NOTICE}）` : ''}`)
      if (truncated) break
    }

    // pinned 正文常驻（独立预算 300）
    const pinned = this.core.listSkills().filter((s) => s.pinned && s.enabled && s.status === 'active')
    let pinnedUsed = 0
    const pinnedParts = []
    for (const s of pinned) {
      if (plan.skills.bodyLoaded.includes(s.skill_id)) continue
      const res = this.core.loadBody(s.skill_id)
      if (!res.ok) continue
      let body = res.body
      let tokens = estimateTokens(body)
      const cap = Number(this.injectCfg.pinnedBodyBudget ?? BUDGETS.pinnedBody)
      if (pinnedUsed + tokens > cap) {
        const room = Math.max(0, cap - pinnedUsed)
        body = body.slice(0, Math.max(0, room - estimateTokens(BODY_TRUNCATE_NOTICE) - 2))
        tokens = estimateTokens(body)
        truncated = true
      }
      pinnedUsed += tokens
      plan.skills.bodyLoaded.push(s.skill_id)
      pinnedParts.push(`## ${s.skill_id} ${s.name}（pinned）\n${body}${truncated ? `\n（${BODY_TRUNCATE_NOTICE}）` : ''}`)
    }

    const all = [...pinnedParts, ...parts].join('\n\n')
    plan.blocks.body = all
    plan.bodyTruncated = truncated
    plan.budgetUsed.body = used
    plan.budgetUsed.pinnedBody = pinnedUsed
    if (isSub) plan.budgetUsed.subBody = used
  }

  // ── 收尾 ────────────────────────────────────────────────────────────────
  #emptyPlan(turnId, agent, isSub, domainId, input) {
    return {
      turn_id: turnId,
      agent,
      isSub,
      domain_id: domainId,
      session_id: String(input.sessionId ?? ''),
      ts: this.core.clock.wallNow(),
      lane: LANE.FULL,
      zeroAction: false,
      passThrough: false,
      timeout: false,
      retried: false,
      scored: false,
      questionReuse: false,
      directSet: false,
      externalCalls: 0,
      bodyTruncated: false,
      highRiskConfirmed: input.highRiskConfirmed === true,
      blocks: { skillsIndex: '', prefs: '', body: '' },
      skills: { candidates: [], injectedIndex: [], bodyLoaded: [], filtered: [], quotaFallback: false },
      prefs: { injected: [], truncated: [], truncatedReasons: {} },
      budgetUsed: { body: 0, subBlock: 0, subBody: 0, pinnedBody: 0, skillsIndex: 0, prefs: 0 },
      judge: null,
      judgeReason: null,
      category: null,
      toolId: null,
      ruleVersion: 1,
      reason: null,
    }
  }

  #finish(plan, meta) {
    plan.reason = meta.reason
    // 与 planTurn 的幂等键一致：`turn_id::agent`（主与子各一份 plan）。
    this.turnPlans.set(`${plan.turn_id}::${plan.agent}`, plan)
    this.last = {
      question: plan.zeroAction ? this.last.question : null,
      plan: plan.zeroAction ? this.last.plan : plan,
      domainId: plan.domain_id,
      sessionId: plan.session_id,
    }
    if (this.last.plan === null && !plan.zeroAction) this.last.plan = plan
    if (!plan.zeroAction) this.last.question = plan._question ?? this.last.question
    return plan
  }

  /** 由宿主钩子把当轮原文交给 ctx，用于问题沿用指纹。 */
  /**
   * 命中注入且当轮无纠正 → 更新 `last_reinforced`（SPEC §9.4）。
   * 快答与轻任务命中轮（`zeroAction`）整轮零动作，**不更新**。
   * 显式纠正轮（`plan.correction`）记负反馈、不强化。
   */
  reinforce(plan) {
    if (!plan || plan.zeroAction === true) return { skills: 0, prefs: 0 }
    if (plan.correction === true) {
      for (const id of plan.skills?.injectedIndex ?? []) this.core.recordNegative(id)
      return { skills: 0, prefs: 0, negative: plan.skills?.injectedIndex?.length ?? 0 }
    }
    for (const id of plan.skills?.injectedIndex ?? []) this.core.reinforceSkill(id)
    for (const id of plan.prefs?.injected ?? []) this.core.reinforcePref(id)
    return { skills: plan.skills?.injectedIndex?.length ?? 0, prefs: plan.prefs?.injected?.length ?? 0 }
  }

  /**
   * 由宿主钩子把当轮原文交给 ctx：写进本轮 plan 的 `_question`，
   * 并更新问题沿用指纹 `last.question`。
   *
   * @param {string} turnId
   * @param {string} text
   * @param {string} [agent] 与 planTurn 的幂等键一致；缺省按 `main` 查找。
   */
  noteQuestion(turnId, text, agent = 'main') {
    const p = this.turnPlans.get(`${String(turnId)}::${String(agent)}`)
    if (p) {
      p._question = String(text ?? '')
      this.last.question = p._question
    }
  }

  // ── 注入位三形态（SPEC §8.1） ───────────────────────────────────────────
  /**
   * 把子块按配置形态拼到检索注入段。
   *
   * 幂等键 = `turn_id + 子块名`（SPEC §8.1 / `inject.idempotentKey`）：
   *   同一 `turn_id` 重复调用产出逐字节相同的文本（宿主重复追加时可按 turn 戳去重），
   *   不同 `turn_id` 产出不同文本（各自追加、互不覆盖）。
   *
   * @param {object} plan
   * @param {string} baseText 检索注入段原文（含 `【检索注入内容】` 标记时用于定位）
   * @param {string} [positionMode]
   */
  place(plan, baseText = '', positionMode = null) {
    const mode = positionMode ?? this.injectCfg.positionMode ?? 'before_retrieval'
    const base = String(baseText ?? '')
    if (mode === 'none') return base
    const block = this.#joinedBlocks(plan)
    if (!block) return base
    const turnKey = String(plan.turnId ?? plan.turn_id ?? '')
    const stamped = `<!-- dsh-suite-evolve turn=${turnKey} -->\n${block}`
    const marker = '【检索注入内容】'
    if (mode === 'after_retrieval') {
      return base ? `${base}\n${stamped}` : stamped
    }
    // before_retrieval：子块追加于检索注入内容之前
    const idx = base.indexOf(marker)
    if (idx < 0) return `${stamped}\n${base}`
    return `${base.slice(0, idx)}${stamped}\n${base.slice(idx)}`
  }

  #joinedBlocks(plan) {
    const order = Array.isArray(plan.blockOrder) && plan.blockOrder.length
      ? plan.blockOrder
      : [SKILL_BLOCK_TITLE, PREF_BLOCK_TITLE, 'BODY']
    const parts = []
    for (const k of order) {
      if (k === SKILL_BLOCK_TITLE && plan.blocks?.skillsIndex) parts.push(plan.blocks.skillsIndex)
      else if (k === PREF_BLOCK_TITLE && plan.blocks?.prefs) parts.push(plan.blocks.prefs)
      else if (k === 'BODY' && plan.blocks?.body) parts.push(plan.blocks.body)
    }
    return parts.join('\n\n')
  }

  // ── 决策日志 ────────────────────────────────────────────────────────────
  /**
   * 落决策日志。快答与轻任务命中轮不落本单日志（整轮零动作）。
   * 直通态轮仅记直通标记行（无 skills 字段）。
   */
  async commitLog(plan) {
    if (plan.zeroAction) return { written: false, reason: 'zero_action' }
    // 落盘幂等：同一 plan（同一 turn_id 的同一 agent）只追加一次。
    // 宿主在 turn-stopping 与兜底路径上可能重复调用；重复追加会让
    // 「每轮一条」的回算分母失真，也会让 §5.3 的单轮行数不可信。
    const key = `${plan.turn_id}::${plan.agent}`
    if (this.committed.has(key)) return { written: false, reason: 'already_committed' }
    this.committed.add(key)
    let row
    if (plan.passThrough) {
      row = {
        turn_id: plan.turn_id,
        agent: plan.agent,
        domain_id: plan.domain_id,
        session_id: plan.session_id,
        ts: plan.ts,
        pass_through: true,
        reason: 'pass_through',
        op_ids: [],
      }
    } else if (plan.timeout) {
      row = {
        turn_id: plan.turn_id,
        agent: plan.agent,
        domain_id: plan.domain_id,
        session_id: plan.session_id,
        ts: plan.ts,
        pass_through: false,
        timeout: true,
        reason: plan.reason ?? 'timeout',
        budget_used: {
          skills_index: Number(plan.budgetUsed?.skillsIndex ?? 0),
          prefs: Number(plan.budgetUsed?.prefs ?? 0),
          body: Number(plan.budgetUsed?.body ?? 0),
        },
        op_ids: [],
      }
    } else {
      row = {
        turn_id: plan.turn_id,
        agent: plan.agent,
        domain_id: plan.domain_id,
        session_id: plan.session_id,
        ts: plan.ts,
        pass_through: false,
        skills: {
          // 三分量逐项落盘：诊断面板须能按 §8.2 离线复算 score（AV-06）。
          candidates: plan.skills.candidates.map((c) => ({
            skill_id: c.skill_id,
            score: c.score,
            vec: c.vec,
            rule_match: c.rule_match,
            tier_bonus: c.tier_bonus,
            demoted: c.demoted === true,
          })),
          injected_index: [...plan.skills.injectedIndex],
          body_loaded: [...plan.skills.bodyLoaded],
          filtered: [...plan.skills.filtered],
        },
        prefs: { injected: [...plan.prefs.injected], truncated: [...plan.prefs.truncated] },
        // 预算三项按 SPEC §5.3 样例的 snake_case 落盘（skills_index / prefs / body），
        // 子侧与 pinned 的附加计量一并保留，供诊断面板分开呈现。
        budget_used: {
          skills_index: Number(plan.budgetUsed?.skillsIndex ?? 0),
          prefs: Number(plan.budgetUsed?.prefs ?? 0),
          body: Number(plan.budgetUsed?.body ?? 0),
          pinned_body: Number(plan.budgetUsed?.pinnedBody ?? 0),
          sub_block: Number(plan.budgetUsed?.subBlock ?? 0),
          sub_body: Number(plan.budgetUsed?.subBody ?? 0),
        },
        signals: { correction: false, repeat_choice: 0 },
        op_ids: [],
      }
      if (plan.questionReuse) row.question_reuse = true
      if (plan.directSet) row.direct_set = true
      if (plan.skills.quotaFallback) row.skills.quota_fallback = true
      if (plan.bodyTruncated) row.body_truncated = true
    }
    const res = this.core.appendDecision(row)
    return { written: true, ...res }
  }

  // ── 子 Agent 契约异常计数（AV-07） ──────────────────────────────────────
  recordContractViolation(kind, detail) {
    this.contractEvents.push({ ts: this.core.clock.now(), kind, detail: String(detail ?? '') })
    if (this.contractEvents.length > 100) this.contractEvents.splice(0, this.contractEvents.length - 100)
    const ratio = this.contractEvents.length / 100
    const limit = Number(this.cfg?.hardening?.subagentContractAlertRatio ?? 0.05)
    return { ratio, alert: ratio > limit, window: this.contractEvents.length }
  }

  contractStats() {
    const limit = Number(this.cfg?.hardening?.subagentContractAlertRatio ?? 0.05)
    const n = this.contractEvents.length
    return { window: n, ratio: n / 100, limit, alert: n / 100 > limit }
  }

  // ── 逃逸与冷却 ──────────────────────────────────────────────────────────
  escape(state, type) {
    return enterCooldown(state, type, Number(this.fpCfg?.cooldownTurns ?? 3))
  }

  tick(state) {
    return tickCooldown(state, this.core.clock.now())
  }

  /** 轮次结束时的信号采集入口由 precip 承担；此处只提供上下文快照。 */
  snapshotForSignals(plan) {
    return {
      turnId: plan.turn_id,
      domainId: plan.domain_id,
      sessionId: plan.session_id,
      injectedIndex: [...plan.skills.injectedIndex],
      prefsInjected: [...plan.prefs.injected],
      zeroAction: plan.zeroAction,
    }
  }
}

export { SKILL_BLOCK_TITLE, PREF_BLOCK_TITLE, BODY_TRUNCATE_NOTICE }
