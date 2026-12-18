// DSH 全家桶 —— 工具路由 ctx 模块
//
// 职责（SPEC §1.4）：工具清单段装配、schema 序列化、粘性更新、预算截断、子智能体注入。
// **不写入持久存储**（决策日志经单一通道由 core 落盘）。
//
// 落点（DEV-GUIDE §1.2 / §1.3 / §1.4）：
//   1. 工具段文本      → ctx.systemPrompt.context({ name, order, interpolate:false, text })
//   2. 工具收窄        → agent.ctx.tools.restrict({ allow: finalSetNames })（scoped-only）
//   3. 轮次钩子        → ctx.on('agent/pre-step', handler, true)（waterfall）
//                        ctx.on('agent/turn-stopping', handler)（serial）
//                        ctx.on('agent/created', handler)（serial）
//
// 硬性纪律（DEV-GUIDE §4）：任何 hook 异常都不得阻塞主对话 —— 全部 try/catch + WARN。

import { LANE } from '../shared/fastpath.js'
import { withHighRiskConfirm, hasHighRiskConfirm, RISK_HIGH, cardHashInput } from './screen.js'
import { hashText, appendJsonlSync } from '../shared/fsx.js'
import { existsSync, writeFileSync, mkdirSync } from 'node:fs'
import { analyzeMessages, decideEffort } from './effort.js'
import { ORDER_TOOLS, ORDER_CATALOG } from '../shared/orders.js'

export { ORDER_TOOLS, ORDER_CATALOG }
export const CONTEXT_TOOLS = 'dsh-suite.toolrouter.tools'
export const CONTEXT_CATALOG = 'dsh-suite.toolrouter.catalog'

/**
 * 决策行里 question 字段的硬上限（字符）。
 * 之所以是 200 而不是按字节算：中文 3 字节，200 字 ≈ 600B，加上候选/终选/
 * 过滤等字段仍远低于 shared/fsx.js 的 MAX_LINE_BYTES=4000，不会再被整行丢弃。
 */
const QUESTION_EXCERPT_CHARS = 200

/** 按字符截断并标注是否截断；不引入省略号歧义，直接给 [..+N] 后缀。 */
function excerpt(text, max) {
  const s = String(text ?? '')
  if (s.length <= max) return s
  return `${s.slice(0, max)}…[+${s.length - max}ch]`
}

/** 字节长度（UTF-8），用于把「原本多大」留在行里做证据。 */
function byteLength(text) {
  try { return Buffer.byteLength(String(text ?? ''), 'utf8') } catch { return String(text ?? '').length }
}

/** 会话临时态：工具段文本、目录段文本、上一轮 restriction disposer。 */
export class ToolRouterCtx {
  constructor(deps) {
    this.ctx = deps.ctx
    this.log = deps.log
    this.core = deps.core
    this.cfg = deps.cfg
    this.writeAudit = deps.writeAudit ?? (() => {})
    this.frozen = deps.frozen ?? (() => false)

    /** @type {Map<string, object>} agentId → { sessionId, role } */
    this.agents = new Map()
    /**
     * @type {Map<string, object>} agentId → 宿主 agent 句柄本体。
     * 只在生命周期内持有（agent/disposed 即删），用途仅限 P1-6 的显式 force 重发现 ——
     * 发现流程要 agent-scoped 工具视图，否则内置工具全漏。
     */
    this.liveAgents = new Map()
    /** @type {Map<string, {text:string, catalogText:string, turnId:string, finalSet:string[], highRisk:string[], restrict:{mode:string, applied:string[], rejected:string[]}, dispose:null|(()=>void), pendingTurn:object|null, lane:string}>} */
    this.bySession = new Map()
    /** 已审计过 AUDIT-HR-PIN 的 `${sessionId}::${toolName}` */
    this.hrPinAudited = new Set()
  }

  async init() {
    // 工具段与目录段：order 用自定义数值（宿主白名单键名未覆盖，getContextOrder 会抛 TypeError）
    this.disposers = [
      this.ctx.systemPrompt.context({
        name: CONTEXT_TOOLS,
        order: ORDER_TOOLS,
        interpolate: false,
        required: false,
        text: (assembleCtx) => this.#toolsText(assembleCtx),
      }),
      this.ctx.systemPrompt.context({
        name: CONTEXT_CATALOG,
        order: ORDER_CATALOG,
        interpolate: false,
        required: false,
        text: (assembleCtx) => this.#catalogText(assembleCtx),
      }),
    ]
    this.log.info?.('[dsh-suite-toolrouter] ctx 已注册工具段与目录段', ORDER_TOOLS, ORDER_CATALOG)
    return this
  }

  dispose() {
    for (const d of this.disposers ?? []) { try { d() } catch { /* ignore */ } }
    this.disposers = []
    for (const st of this.bySession.values()) {
      try { st.dispose?.() } catch { /* ignore */ }
    }
    this.bySession.clear()
    this.agents.clear()
    this.liveAgents.clear()
  }

  // ── systemPrompt.context 文本 ─────────────────────────────────────────────
  #sessionOf(assembleCtx) {
    const agent = assembleCtx?.agent
    const id = agent?.id
    if (!id) return null
    const meta = this.agents.get(id)
    if (!meta) return null
    return this.bySession.get(meta.sessionId) ?? null
  }

  #toolsText(assembleCtx) {
    const st = this.#sessionOf(assembleCtx)
    if (!st) return ''
    return st.text ?? ''
  }

  #catalogText(assembleCtx) {
    const st = this.#sessionOf(assembleCtx)
    if (!st) return ''
    return st.catalogText ?? ''
  }

  // ── 钩子入口 ───────────────────────────────────────────────────────────────
  /** agent/created：登记 agent → session / 角色映射。 */
  async onAgentCreated(payload) {
    try {
      const agent = payload?.agent
      if (!agent) return
      const sessionId = String(agent.session?.id ?? agent.sessionId ?? agent.id ?? '')
      const header = agent.session?.header ?? agent.header ?? {}
      const isSub = header.origin === 'subagent' || typeof header.parentSession === 'string' && header.parentSession.length > 0 || Number(header.delegationDepth) > 0
      this.agents.set(agent.id, { sessionId, role: isSub ? 'sub' : 'main' })
      // 句柄本体留着：force 重发现要它的工具视图（P1-6）
      this.liveAgents.set(agent.id, agent)
      if (!isSub) {
        this.core.onSessionStart({ sessionId, source: payload?.source ?? 'startup' })
      }
    } catch (e) {
      this.log.warn?.('[dsh-suite-toolrouter] agent/created 处理失败', e?.message)
    }
  }

  /** agent/disposed：清理映射与 restriction。 */
  onAgentDisposed(payload) {
    try {
      const agent = payload?.agent
      if (!agent) return
      const meta = this.agents.get(agent.id)
      this.agents.delete(agent.id)
      this.liveAgents.delete(agent.id)
      if (meta) {
        const st = this.bySession.get(meta.sessionId)
        if (st) { try { st.dispose?.() } catch { /* ignore */ } st.dispose = null }
      }
    } catch (e) {
      this.log.warn?.('[dsh-suite-toolrouter] agent/disposed 处理失败', e?.message)
    }
  }

  /**
   * agent/pre-step（waterfall）：本插件**不拥有决策**，除非确实要注入工具段文本，
   * 否则必须原样返回 next() 的结果。
   */
  async onPreStep(payload, next) {
    let decision
    try {
      decision = await next()
    } catch (e) {
      this.log.warn?.('[dsh-suite-toolrouter] pre-step next() 失败', e?.message)
      throw e
    }
    // 宿主 waterfall 的每个下游插件都会直接读 `decision.kind`（见 dsh-action-cards /
    // dsh-agent-instructions）。本层一旦把 undefined 传下去，整轮就会以
    // "Cannot read properties of undefined (reading 'kind')" 崩掉 —— 实盘前 4 轮全崩就是这个。
    // 因此无论 next() 返回什么，本层都交出一个结构完整的 decision。
    if (!decision || typeof decision !== 'object') {
      decision = { kind: 'enter', messages: Array.isArray(payload?.messages) ? payload.messages : [] }
    }
    try {
      if (decision.kind !== 'enter') return decision
      const agent = payload?.agent
      if (!agent) return decision
      const meta = this.agents.get(agent.id) ?? this.#registerAgent(agent)
      // payload.messages 是宿主交给 waterfall 的同一批消息；decision.messages 可能被上游改写，
      // 两个都试，避免"拿不到用户问题"导致整轮空转。
      const question = this.#extractQuestion(decision.messages) || this.#extractQuestion(payload?.messages)
      if (!question) {
        // 实盘曾出现"每轮都拿不到问题"→ 候选恒空、永不注入；留一条形状审计以便对症
        this.#probeQuestion(decision.messages ?? payload?.messages)
        return decision
      }

      // A-01：注册表为空时，首轮从宿主工具视图自动补齐观察态卡（只执行一次，失败不阻断）
      await this.core.discoverFromAgent(agent)

      // 迟滞补写：若宿主未触发上一轮的 turn-stopping（会话被中止、宿主重启等），
      // 决策行会静默丢失。这里在覆盖会话状态前把上一轮补落盘一次。
      await this.#flushPrevTurn(meta)

      const state = await this.computeTurn({
        agent,
        sessionId: meta.sessionId,
        role: meta.role,
        question,
        turn: payload?.turn ?? 0,
        step: payload?.step ?? 0,
      })
      // 下一轮重新计算前，必须先 dispose 上一轮的限制
      this.#disposeRestriction(meta.sessionId)

      const applied = this.#applyRestriction(agent, meta.sessionId, state)
      state.restrict = applied
      // question 全文外置落盘（决策行只留 ≤200 字摘要）。
      // 这么做不是为了省盘，而是为了让决策行**活得下来**：
      // MAX_LINE_BYTES=4000 之下，一行里塞 24KB 问题会把候选/终选/过滤/复筛
      // 全部字段一起带走。外置后行体积与问题长度解耦。
      this.#externalizeQuestion(state, meta.sessionId)
      this.bySession.set(meta.sessionId, state)

      if (state.lane === LANE.CHAT || state.lane === LANE.LIGHT_TOOL) {
        this.core.sessionState(meta.sessionId).lastLane = state.lane
      } else {
        this.core.sessionState(meta.sessionId).lastLane = 'full'
      }
      // W5：思考强度判定，落盘给 provider 读（B 增强）。provider 读不到会用同一
      // 套规则从 messages 自算（A 打底），两条路结果应当一致，不一致即说明有一边
      // 的消息解析偏了，正好互相校验。
      this.#writeEffort(meta.sessionId, payload, state, decision)
      return decision
    } catch (e) {
      this.log.warn?.('[dsh-suite-toolrouter] pre-step 处理失败，本轮不注入工具段', e?.message)
      return decision
    }
  }

  /**
   * 把本轮问题全文外置到 `auto/toolrouter/metrics/questions/<turn_id>.txt`。
   *
   * 失败只计数不抛：外置是「让决策行活下来」的辅助手段，绝不能反过来阻断主对话。
   * 同时把摘要/字节数写回 state，供 #decisionRow 使用。
   */
  #externalizeQuestion(state, sessionId) {
    const question = String(state?.question ?? '')
    state.questionExcerpt = excerpt(question, QUESTION_EXCERPT_CHARS)
    if (!question) { state.questionRef = null; return }
    // 短问题不必外置：行内摘要已经是全文，多写一个文件只是垃圾。
    if (question.length <= QUESTION_EXCERPT_CHARS) { state.questionRef = null; return }
    try {
      const turnId = String(state.turnId ?? '').replace(/[^A-Za-z0-9._-]/g, '_') || `turn_${this.core.turnSeq}`
      // core.p() 已经拼在 PLUGIN_ROOTS.toolrouter（= auto/toolrouter）之下，这里不能再带前缀，
      // 否则会落到 auto/toolrouter/auto/toolrouter/metrics/questions（实测 2026-12-15 已踩）。
      const dir = this.core.p('metrics', 'questions')
      mkdirSync(dir, { recursive: true })
      const file = `${dir}/${turnId}.txt`
      writeFileSync(file, question, 'utf8')
      state.questionRef = `auto/toolrouter/metrics/questions/${turnId}.txt`
      this.core.bumpDegrade('question_externalized')
    } catch (e) {
      // 落盘失败 → 行内仍只放摘要，全文丢掉。必须计数，否则等同静默丢证。
      this.log.warn?.('[dsh-suite-toolrouter] 问题全文外置失败，决策行只留摘要', e?.message)
      this.core.bumpDegrade('question_externalize_failed')
      state.questionRef = null
    }
  }

  /** 上一轮未落盘的决策行补写（每轮 pre-step 至多一次，幂等靠 st.flushed）。 */
  async #flushPrevTurn(meta) {
    const prev = this.bySession.get(meta.sessionId)
    if (!prev || !prev.turnId || prev.flushed === true) return
    try {
      const row = this.#decisionRow(prev, meta.role)
      await this.core.flushTurnLog(meta.sessionId, prev.turnId, row)
      prev.flushed = true
      this.log.info?.('[dsh-suite-toolrouter] 上一轮决策行已补落盘', prev.turnId)
    } catch (e) {
      this.log.warn?.('[dsh-suite-toolrouter] 补写上一轮决策行失败', e?.message)
    }
  }

  #registerAgent(agent) {
    const sessionId = String(agent.session?.id ?? agent.sessionId ?? agent.id ?? '')
    const header = agent.session?.header ?? agent.header ?? {}
    const isSub = header.origin === 'subagent' || (typeof header.parentSession === 'string' && header.parentSession.length > 0) || Number(header.delegationDepth) > 0
    const meta = { sessionId, role: isSub ? 'sub' : 'main' }
    this.agents.set(agent.id, meta)
    this.liveAgents.set(agent.id, agent)
    return meta
  }

  /**
   * 取出一个「活着的、未 dispose 的」agent 句柄，供显式 force 重发现使用
   * （P1-6）。发现流程需要 agent-scoped 工具视图 —— 内置工具注册在 agent 层，
   * 只拿 ctx 会漏掉全部 builtin。
   *
   * 优先主会话（role=main），没有再退子会话；都没有则返回 null，由调用方报
   * `no_live_agent`。取不到时不伪造句柄：没有 agent 视图就没有可信的判源差集。
   *
   * @returns {object|null}
   */
  pickLiveAgent() {
    for (const [id, meta] of this.agents) {
      if (meta?.role !== 'main') continue
      const a = this.liveAgents.get(id)
      if (a) return a
    }
    for (const [, a] of this.liveAgents) {
      if (a) return a
    }
    return null
  }

  #extractQuestion(messages) {
    if (!Array.isArray(messages)) return ''
    const isUser = (r) => /^(user|human|me|client)$/i.test(String(r ?? ''))
    const textOf = (c) => {
      if (typeof c === 'string') return c
      if (Array.isArray(c)) {
        return c
          .filter((x) => x && (x.type === 'text' || x.type === 'input_text' || typeof x.text === 'string'))
          .map((x) => (typeof x.text === 'string' ? x.text : (typeof x.content === 'string' ? x.content : '')))
          .join('\n')
      }
      if (c && typeof c === 'object') return typeof c.text === 'string' ? c.text : (typeof c.content === 'string' ? c.content : '')
      return ''
    }
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const m = messages[i]
      if (!m) continue
      // 宿主的角色字段可能是 role / author.role / kind
      const role = m.role ?? m.author?.role ?? m.kind
      if (!isUser(role)) continue
      const t = String(textOf(m.content ?? m.parts ?? m.text) ?? '').trim()
      if (!t) continue
      // 跳过本插件自己注入的块
      if (t.startsWith('<system-reminder>')) continue
      return t.slice(0, 4000)
    }
    return ''
  }

  /** 取不到用户问题时落一条形状审计：只记结构与角色，不记正文。 */
  #probeQuestion(messages) {
    try {
      const file = this.core.p('registry', 'question-probe.jsonl')
      if (existsSync(file)) return
      const arr = Array.isArray(messages) ? messages : []
      const rows = arr.slice(-4).map((m) => ({
        keys: m && typeof m === 'object' ? Object.keys(m).slice(0, 12) : [typeof m],
        role: m?.role ?? m?.author?.role ?? m?.kind ?? null,
        contentType: Array.isArray(m?.content) ? 'array' : typeof m?.content,
        partTypes: Array.isArray(m?.content) ? [...new Set(m.content.map((c) => c?.type ?? typeof c))].slice(0, 8) : null,
      }))
      appendJsonlSync(file, { ts: Date.now(), total: arr.length, last: rows })
    } catch { /* 诊断失败不影响主链路 */ }
  }

  /**
   * 轻成集触发判定（P2）。
   *
   * 只对"判不出"的三类原因尝试：没有工具触发词、工具别名没匹配上、多个工具都匹配。
   * 高危（`light_tool_high_risk:*`）、多意图、超长问句一律不降档 —— 那些本来就该走全链路，
   * 降档等于拿"少注入"去赌一个确实复杂的任务。
   */
  #shouldLeanTry(judged) {
    try {
      const conf = this.cfg?.screen?.lean
      if (!conf || conf.enabled === false) return false
      const reason = String(judged?.judged?.reason ?? judged?.reason ?? '')
      if (!reason) return false
      if (reason.includes('high_risk')) return false
      const list = Array.isArray(conf.reasons) ? conf.reasons : []
      return list.some((k) => typeof k === 'string' && k.length > 0 && reason.startsWith(k))
    } catch { return false }
  }

  // ── 一轮筛选 + 装配 ────────────────────────────────────────────────────────
  /**
   * @returns {Promise<object>} 轮次状态（同时也是决策日志行的数据源）
   */
  async computeTurn({ agent, sessionId, role, question, turn = 0, step = 0, coexist = false }) {
    const core = this.core
    const ts = core.turnStateOf(sessionId)
    const turnId = core.nextTurnId()

    // ── 0. 快答判定（一切筛选之前；纯本地、零模型） ──
    const judged = await core.judge({ text: question, sessionId })
    if (judged.lane === LANE.CHAT || judged.lane === LANE.LIGHT_TOOL) {
      return this.#lightTurn({ sessionId, role, turnId, question, judged })
    }

    // ── 1. 筛选（§6.1 固定顺序，core 内部实现） ──
    // supplementRelated（P1）：把"上轮补注入"是否仍相关交给 core 判 —— 相关才阻断复用/快答，
    // 不相关（问候、换话题）放行，省掉整段工具 token。
    // lean（P2）：判不出的那三类原因先跑一级本地重筛，结果够少就按轻成集注入。
    const screened = await core.screen({
      question, sessionId, turnId, agentRole: role, coexist,
      lastTurnSupplemented: ts.lastSupplemented === true,
      supplementRelated: true,
      lean: this.#shouldLeanTry(judged),
    })

    // ── 2. 高危确认（SPEC §6.11 ③）：含高危工具时须二级确认，确认后写会话级缓存 ──
    let highRiskConfirmed = []
    if (screened.highRisk?.length) {
      const pending = screened.highRisk.filter((n) => !hasHighRiskConfirm(ts.hrConfirm, n))
      if (pending.length) {
        // 未确认的高危工具本轮不注入；确认入口走 tr:apply(high_risk_inject)
        screened.finalSet = screened.finalSet.filter((n) => !pending.includes(n))
        screened.cards = (screened.cards ?? []).filter((c) => !pending.includes(c.name))
        screened.json = JSON.stringify(screened.cards.map((c) => ({
          name: c.name,
          description: String(c.desc_full ?? c.desc_short ?? ''),
          parameters: c.parameters ?? { type: 'object', properties: {} },
        })).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)))
        screened.needsHighRiskConfirm = pending
        for (const n of pending) {
          screened.filtered.push({ tool_id: core.byName.get(n)?.tool_id ?? n, name: n, reason: 'high_risk_unconfirmed' })
        }
      }
      highRiskConfirmed = screened.highRisk.filter((n) => hasHighRiskConfirm(ts.hrConfirm, n))
    }

    // ── 3. 高危 pinned 审计（AUDIT-HR-PIN，每会话每工具首次装配时写） ──
    for (const name of screened.finalSet) {
      const card = core.byName.get(name)
      if (!card || card.risk_level < RISK_HIGH) continue
      if (screened.pinned.includes(name)) {
        const key = `${sessionId}::${name}`
        if (!this.hrPinAudited.has(key)) {
          this.hrPinAudited.add(key)
          this.writeAudit({
            event: 'AUDIT-HR-PIN',
            tool_id: card.tool_id,
            tool_name: name,
            session_id: sessionId,
            protocol_version: this.cfg.coop?.protocolVersion ?? 1,
            effective_at: card.pin_confirmed_at ?? null,
          })
        }
      }
    }

    // ── 4. 工具段文本（SPEC §7.1 第二段） + 基础工具常驻（P0 修复） ──
      // 实盘故障：某轮 finalSet 只命中 5 条 MCP 工具，restrict allow 就只放了这 5 条，
      // pwsh/read/write/edit 一并被裁掉 —— 注入段看着正常，模型却失去了读写能力。
      // 处理：基础工具不占 finalSet 名额，但进入 restrict 的 allow 名单；段内只用
      // 一行点名（schema 由宿主 ToolsService 自己序列化，不占 900 字节预算）。
      const coreTools = this.#coreToolNames()
      const restrictSet = [...new Set([...(screened.finalSet ?? []), ...coreTools])]
      const schemaStats = {}
      const text = this.#buildToolsText(screened, schemaStats) + this.#coreToolsLine(coreTools, screened.finalSet)
      return {
      sessionId,
      role,
      turnId,
      turn,
      step,
      question,
      lane: screened.lane,
      text,
      // E2：pre-step 运行时真正注入的工具 schemas 数量（哈希校验后的 keep.length）。
      schema_count: schemaStats.schema_count ?? 0,
      catalogText: '',
      finalSet: screened.finalSet,
      coreTools,
      restrictSet,
      candidates: screened.candidates,
      filtered: screened.filtered,
      pinned: screened.pinned,
      rescreen: screened.rescreen,
      sticky: screened.sticky,
      budgetUsed: screened.budgetUsed,
      budgetCap: screened.budgetCap,
      missRecovery: screened.missRecovery,
      highRisk: screened.highRisk ?? [],
      highRiskConfirmed,
      needsHighRiskConfirm: screened.needsHighRiskConfirm ?? [],
      quotaFallback: screened.quotaFallback === true,
      degrade: screened.degrade,
      notInCandidates: [],
      opIds: [],
      passThrough: screened.passThrough === true,
      // P0：本轮工具调用计数（post-execute 累加，turn-stopping 写进档位矩阵）
      toolCallsThisTurn: 0,
      restrict: { mode: 'allow', applied: [], rejected: [] },
      dispose: null,
      pendingTurn: screened,
      ms: screened.ms,
    }
  }

  /** 快答 / 轻任务命中轮（SPEC §6.10.6）。 */
  #lightTurn({ sessionId, role, turnId, question, judged }) {
    const pinned = judged.lane === LANE.LIGHT_TOOL ? this.core.effectivePinned() : []
    // core.judge() 返回 { lane, judged, reason }，工具 ID 在内层 judged.toolId；
    // 早期实现读的是外层（恒 undefined），导致轻任务轮漏掉唯一定位工具、只剩 pinned。
    const toolId = judged.judged?.toolId ?? judged.toolId ?? null
    const toolName = toolId ? this.core.byName.get(toolId)?.name ?? this.core.cards.get(toolId)?.name ?? toolId : null
    // 快答轮：工具清单段为空、pinned 一并不注入（不变式 ② 第三例外）
    // 轻任务轮：仅注入唯一定位工具与 pinned（计入上限与工具段预算）
    const finalSet = judged.lane === LANE.LIGHT_TOOL
      ? [...new Set([...(toolName ? [toolName] : []), ...pinned])].sort()
      : []
    const cards = finalSet.map((n) => this.core.byName.get(n)).filter(Boolean)
    // 轻任务轮只注入唯一定位工具与 pinned，段内不点名基础工具（省预算），但
    // restrict 的 allow 必须并入基础工具：轻任务判定失误时模型仍有读写/命令能力，
    // 而不是"看着能用、一调就被裁"。P0 收窄修复在 light 分支的对称补丁。
    const coreTools = this.#coreToolNames()
    const restrictSet = [...new Set([...finalSet, ...coreTools])]
    const schemaStats = {}
    const text = this.#buildToolsText({ finalSet, cards, highRisk: [] }, schemaStats)
    return {
      sessionId,
      role,
      turnId,
      turn: 0,
      step: 0,
      question,
      lane: judged.lane,
      text,
      // E2：轻任务轮同样留实测 schema 数（可能是 1~2，快答轮为 0）。
      schema_count: schemaStats.schema_count ?? 0,
      catalogText: '',
      finalSet,
      coreTools,
      restrictSet,
      candidates: [],
      filtered: [],
      pinned,
      rescreen: { called: false },
      sticky: { mode: 'updated', jaccard: 0 },
      budgetUsed: 0,
      budgetCap: this.cfg.budgets?.toolsSegment ?? 900,
      missRecovery: { local_rescreen: 0, neighbor: 0, catalog: false },
      highRisk: [],
      highRiskConfirmed: [],
      needsHighRiskConfirm: [],
      quotaFallback: false,
      degrade: { level: 'local', timeout_flag: false, degraded_flag: false },
      notInCandidates: [],
      opIds: [],
      passThrough: false,
      restrict: { mode: judged.lane === LANE.CHAT ? 'allow-empty' : 'allow', applied: [], rejected: [] },
      dispose: null,
      pendingTurn: null,
      toolCallsThisTurn: 0,
      light: {
        lane: judged.lane,
        category: judged.judged?.category ?? null,
        tool_id: toolId,
        rule_version: judged.judged?.ruleVersion ?? null,
        cooldown: judged.judged?.cooldown ?? false,
        reason: judged.reason,
      },
      ms: judged.judged?.elapsedMs ?? 0,
    }
  }

  /** 基础工具名单：配置里声明且注册表中确实存在的（未注册的不硬塞，避免注入未注册 schema）。 */
  #coreToolNames() {
    try {
      const want = Array.isArray(this.cfg?.screen?.coreTools) ? this.cfg.screen.coreTools : []
      if (!want.length) return []
      const byName = this.core?.byName
      return want.filter((n) => typeof n === 'string' && n && byName?.has?.(n))
    } catch { return [] }
  }

  /** 工具段末尾的基础工具点名行（极简，schema 由宿主序列化）。 */
  #coreToolsLine(coreTools, finalSet) {
    try {
      if (this.cfg?.screen?.coreToolsInSegment !== true) return ''
      const list = Array.isArray(coreTools) ? coreTools : []
      if (!list.length) return ''
      const inSet = new Set(Array.isArray(finalSet) ? finalSet : [])
      const extra = list.filter((n) => !inSet.has(n))
      if (!extra.length) return ''
      return `\n基础工具（恒可用，schema 见宿主工具注册）：${extra.join(', ')}`
    } catch { return '' }
  }

  /** 工具清单段文本：按 name 字典序、固定键序、UTF-8 无空白差异（T15）。 */
  #buildToolsText(screened, stats) {
    const cards = screened.cards ?? []
    if (!cards.length) {
      // E2：空候选集也是一个可信的实测值（0 条 schema），不能留 undefined。
      if (stats) stats.schema_count = 0
      return ''
    }
    const list = [...cards].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    // 注入前逐工具核对注册表哈希（SPEC §3.1 / §7.4）：
    // 不符即拒绝注入该工具并记 E_TOOL_UNREGISTERED（fail-safe：宁可不注入也不注入被篡改的 schema）
    const keep = []
    for (const c of list) {
      const expected = c.hash
      if (!expected) { keep.push(c); continue }
      const actual = hashText(cardHashInput(c))
      if (expected !== actual) {
        this.log.warn?.('[dsh-suite-toolrouter] 工具注册表哈希不符，拒绝注入', c.name)
        if (!Array.isArray(screened.unregistered)) screened.unregistered = []
        screened.unregistered.push(c.name)
        if (Array.isArray(screened.filtered)) {
          screened.filtered.push({ tool_id: c.tool_id ?? c.name, name: c.name, reason: 'E_TOOL_UNREGISTERED' })
        }
        continue
      }
      keep.push(c)
    }
    if (!keep.length) {
      if (stats) stats.schema_count = 0
      return ''
    }
    // E2 探针口径(a)：pre-step 运行时实际注入的工具 schemas 数量。
    // 取值点就是这里——哈希校验通过、真正 JSON.stringify 进入工具段的 keep.length，
    // 不是 finalSet 的理论长度（后者含被哈希拒绝或无 schema 的卡）。
    if (stats) stats.schema_count = keep.length
    const schemas = keep.map((c) => ({
      name: c.name,
      description: String(c.desc_full ?? c.desc_short ?? ''),
      parameters: c.parameters ?? { type: 'object', properties: {} },
    }))
    return JSON.stringify(schemas)
  }

  /**
   * 从任意 ctx 门面安全取工具服务。
   *
   * 宿主 cordis 的 context proxy 对未 inject 的普通属性访问会直接抛
   * `cannot get property "tools" without inject`（见 asar 内 cordis
   * ReflectService.handler.get）。`ctx.get(name)` 走 reflect 层、不受 inject
   * 约束，且经 getTraceable 把服务回绑到访问者 ctx —— 正是 restrict() 的
   * `scopeOf(this.ctx)` 所需要的作用域。仿 core.js discoverFromAgent 的
   * tryGet 阶梯：先 get()，再兜底 .tools（兼容 mock 与旧宿主）。
   *
   * @param {object|null|undefined} cand
   * @returns {object|null} 工具服务，取不到返回 null
   */
  #toolsOf(cand) {
    if (!cand) return null
    try { const t = cand.get?.('tools'); if (t && (typeof t === 'object' || typeof t === 'function')) return t } catch { /* 无 get 或未注册 */ }
    try { const t = cand.tools; if (t && (typeof t === 'object' || typeof t === 'function')) return t } catch { /* 未 inject，忽略 */ }
    return null
  }

  // ── 工具收窄（SPEC 不变式 ②：禁止工具全量加载） ───────────────────────────
  /**
   * 取本作用域「可被限制」的继承工具名集合。
   *
   * 宿主只有 `names(scope)` 这一条正路，且它内部走 `read()`（有 `viewing` 重入保护）。
   * 这里按「精确 → 宽松」两级降级，每一级失败都计入 `state.degraded`，
   * 让 health 能看见，而不是像旧代码那样静默落到 skip-empty。
   *
   * @returns {Set<string>|Map|string[]|null}
   */
  #readRestrictableNames(agentCtx, scope) {
    const tools = this.#toolsOf(agentCtx)
    if (!tools) return null
    const bump = (why) => {
      try { this.core.bumpDegrade(`restrict_${why}`) } catch { /* 计数失败不影响主流程 */ }
    }
    if (typeof tools.names === 'function') {
      try {
        const res = tools.names(scope)
        const set = res?.restrictable
        if (set instanceof Set) return set
        if (set instanceof Map) return set
        if (Array.isArray(set)) return set
        bump('names_empty')
      } catch (e) {
        // 重入保护（inclusionCycle）或 scope 非法：绝不能在这里重试 names()，
        // 否则会一路抛到 pre-step catch，整轮不注入工具段。
        this.log.warn?.('[dsh-suite-toolrouter] tools.names(scope) 失败，本轮跳过收窄', e?.message)
        bump('names_throw')
        return null
      }
    }
    // 再退一级：visible(scope) 至少能给出「当前可见」集合，作为可限制名单的近似。
    if (typeof tools.visible === 'function') {
      try {
        const vis = tools.visible(scope)
        if (vis && typeof vis[Symbol.iterator] === 'function') {
          bump('visible_fallback')
          return vis
        }
      } catch { bump('visible_throw') }
    }
    bump('no_names_api')
    return null
  }

  /**
   * 枚举「可能带 agent 作用域」的工具门面候选。
   *
   * 为什么必须枚举而不是取一个：宿主 `ToolsService.restrict()` 内部走
   * `scopeOf(this.ctx)`，拿到 undefined 立即抛
   * `tools.restrict() requires a scoped context`。Cordis 的 Service 会用
   * `this.ctx` 回绑「访问者所在作用域」，所以只有**从 agent 的 ctx 上访问**
   * 到的 tools 才带 scope；从插件自己的 root ctx 访问到的是全局作用域。
   * 宿主没有暴露 `isScoped()`，因此只能逐个候选试 `names(scope)`：
   * 有继承层名字（size > 0）才说明这个作用域真的能收窄。
   *
   * scope 一律用 agent 对象本身：宿主 `createScope(ctx, agent)` 把 agent 作为
   * scope key（ctx[kScope]=agent），本项目 discoverFromAgent 正是传 agent 才
   * 拿到 234 条含内置工具的注册表。**绝不能读 cand.scope** —— cand 是 cordis
   * proxy，未 inject 的 `.scope` 普通属性访问会直接抛
   * `cannot get property "scope" without inject`，冒泡到 #applyRestriction 外层
   * catch 被误判成 soft，probe 永远为空（line119 故障根因）。
   *
   * @returns {Array<{src:string, ctx:object, scope:any, n:number, err:string|null}>}
   */
  #scopedCandidates(agent) {
    const list = [
      ['agent.ctx', () => agent?.ctx],
      ['agent.context', () => agent?.context],
      ['agent.ctx.tools.ctx', () => this.#toolsOf(agent?.ctx)?.ctx],
      ['plugin.ctx', () => this.ctx],
    ]
    const out = []
    for (const [src, getCand] of list) {
      let cand = null
      try { cand = getCand() } catch { /* 取候选失败即跳过 */ }
      const tools = this.#toolsOf(cand)
      if (!tools || typeof tools.names !== 'function') {
        out.push({ src, ctx: null, svc: null, scope: undefined, n: 0, err: 'no tools.names' })
        continue
      }
      try {
        // scope 用 agent 本身（宿主 scope key），不碰 proxy 的 .scope 属性。
        const res = tools.names(agent)
        const set = res?.restrictable
        const n = set instanceof Set ? set.size : Array.isArray(set) ? set.length : 0
        out.push({ src, ctx: cand, svc: tools, scope: agent, n, err: n > 0 ? null : 'restrictable empty' })
      } catch (e) {
        out.push({ src, ctx: null, svc: null, scope: undefined, n: 0, err: String(e?.message ?? e).slice(0, 120) })
      }
    }
    return out
  }

  /**
   * @returns {{mode:string, applied:string[], rejected:string[], dispose:null|(()=>void), diag:object}}
   */
  #applyRestriction(agent, sessionId, state) {
    // diag 常驻：restrict 是本插件唯一能真正省 token 的出口，任何一次没生效
    // 都必须能从决策行直接看出「want 几个 / 可限制几个 / 哪个候选成功 / 报什么错」，
    // 否则只能像这次一样靠 final_set 与 soft 的条数矛盾去反推运行态。
    const diag = { want_n: 0, restrictable_n: 0, ctx_src: null, probe: [], errors: [] }
    const out = { mode: 'none', applied: [], rejected: [], dispose: null, diag }
    try {
      const want = state.restrictSet ?? state.finalSet ?? []
      diag.want_n = Array.isArray(want) ? want.length : 0
      const wantEmpty = want.length === 0

      // 逐个候选真试 restrict：宿主拒绝就换下一个。
      // 这样「哪个作用域能收窄」由宿主自己回答，不靠我们推断。
      const candidates = this.#scopedCandidates(agent)
      diag.probe = candidates.map(({ src, n, err }) => ({ src, n, err }))

      let dispose = null
      let usedSrc = null
      let usedRestrictable = []
      const errors = []
      for (const cand of candidates) {
        if (!cand.ctx || !cand.n) continue
        const rawNames = this.#readRestrictableNames(cand.ctx, cand.scope)
        let restrictable = []
        if (rawNames instanceof Set) restrictable = [...rawNames]
        else if (rawNames instanceof Map) restrictable = [...rawNames.keys()]
        else if (Array.isArray(rawNames)) restrictable = rawNames
        else if (rawNames && typeof rawNames === 'object') restrictable = Object.keys(rawNames)
        if (!restrictable.length) {
          errors.push(`${cand.src}: restrictable 为空`)
          continue
        }
        const applied = want.filter((n) => restrictable.includes(n))
        const rejected = want.filter((n) => !restrictable.includes(n))
        // 非快答轮却一个名字都不可限制 → 绝不能下发 allow:[]（会把工具面清空）。
        if (!wantEmpty && applied.length === 0) {
          errors.push(`${cand.src}: 0/${want.length} 名字可限制`)
          continue
        }
        try {
          dispose = cand.svc.restrict(wantEmpty ? { allow: [] } : { allow: applied })
          usedSrc = cand.src
          usedRestrictable = restrictable
          out.applied = wantEmpty ? [] : applied
          out.rejected = rejected
          out.mode = wantEmpty ? 'allow-empty' : 'allow'
          break
        } catch (e) {
          errors.push(`${cand.src} allow: ${String(e?.message ?? e).slice(0, 160)}`)
          // 退路：allow 被宿主拒绝时改下 deny 全量可限制名（宿主契约 O03）。
          // 注意这条只在宿主拒绝 allow 时使用 —— deny 全量会清空工具面，
          // 因此必须先把「本轮确实想注入的名字」记进 rejected，事后可回溯。
          try {
            dispose = cand.svc.restrict({ deny: [...restrictable] })
            usedSrc = cand.src
            usedRestrictable = restrictable
            out.applied = []
            out.rejected = [...restrictable]
            out.mode = 'deny-all'
            break
          } catch (e2) {
            errors.push(`${cand.src} deny: ${String(e2?.message ?? e2).slice(0, 160)}`)
          }
        }
      }

      if (!dispose) {
        // 所有候选都被宿主拒绝。区分两种完全不同的处境：
        //  · 有候选存在但 restrict 抛错 → 宿主能力边界（soft，可接受）
        //  · 根本没有 scoped 候选        → 我们的取法错了（unavailable，必须修）
        const anyScoped = candidates.some((c) => c.ctx && c.n)
        out.mode = anyScoped ? 'soft' : 'unavailable'
        out.soft = anyScoped ? [...want] : []
        if (!anyScoped) {
          // 必须留下可诊断的痕迹：把每个候选为什么不可用写清楚，
          // 否则 health 只能看到一个裸 unavailable，无法定位是取法错还是宿主变。
          for (const c of candidates) {
            errors.push(`${c.src}: ${c.ctx ? `restrictable=${c.n}` : (c.err ?? 'no ctx')}`)
          }
          if (!errors.length) errors.push('无任何工具门面候选')
        }
        diag.errors = errors
        this.core.bumpDegrade(anyScoped ? 'restrict_soft' : 'restrict_unavailable')
        if (!anyScoped) {
          this.log.warn?.('[dsh-suite-toolrouter] 找不到带作用域的工具门面，本轮未收窄', errors.join(' | '))
        } else {
          this.log.warn?.('[dsh-suite-toolrouter] 所有候选 restrict 均被宿主拒绝', errors.join(' | '))
        }
        return out
      }

      diag.ctx_src = usedSrc
      diag.restrictable_n = usedRestrictable.length
      out.dispose = dispose
      state.dispose = dispose
      // 记录「被模型请求但未入候选」的工具（不变式 ④）
      if (out.rejected.length) {
        this.core.noteRequestedNotInCandidates(sessionId, out.rejected, out.applied)
        state.notInCandidates = [...out.rejected]
      }
    } catch (e) {
      this.log.warn?.('[dsh-suite-toolrouter] 工具收窄失败，降级为软收窄', e?.message)
      out.mode = 'soft'
      out.soft = Array.isArray(state.finalSet) ? [...state.finalSet] : []
      diag.errors = [String(e?.message ?? e).slice(0, 200)]
    }
    return out
  }

  #disposeRestriction(sessionId) {
    const st = this.bySession.get(sessionId)
    if (!st?.dispose) return
    try { st.dispose() } catch { /* ignore */ }
    st.dispose = null
  }

  /**
   * 把本轮思考强度判定写给 provider（W5 / B 增强）。
   *
   * 为什么走文件而不是钩子：provider 是 llm adapter，拿不到 toolrouter 的内存状态，
   * 但它比任何宿主侧插件都更靠近上游 payload —— 只有它能真正改档位。文件是两边都
   * 看得见、又不引入进程间依赖的最小介质。
   *
   * 写失败只 WARN：判定是增强项，不能因为落盘失败拖垮主对话（DEV-GUIDE §4）。
   */
  #writeEffort(sessionId, payload, state, decision) {
    try {
      const facts = analyzeMessages(decision?.messages ?? payload?.messages)
      const verdict = decideEffort({
        turnStep: facts.turnStep,
        lastTool: facts.lastTool,
        lastFailed: facts.lastFailed,
        lane: state?.lane,
        // 长尾阈值同样走环境变量：默认 20 是回放里收益饱和的点（20 → -33.3%,
        // 15 → -36.4% 但"没压住率"上升），调大只会更保守。
        longtailAt: Number(process.env.DSH_EFFORT_LONGTAIL) || undefined,
      })
      const record = {
        at: Date.now(),
        sessionId,
        turn: payload?.turn ?? null,
        step: payload?.step ?? null,
        effort: verdict.effort,
        rule: verdict.rule,
        why: verdict.why,
        lane: state?.lane ?? null,
        turnStep: facts.turnStep,
        lastTool: facts.lastTool,
        lastFailed: facts.lastFailed,
      }
      const dir = this.core.p('runtime')
      mkdirSync(dir, { recursive: true })
      writeFileSync(this.core.p('runtime', 'effort.json'), JSON.stringify(record), 'utf8')
      // 观测面：留下每轮判了什么、按哪条规则判的，事后可回溯为什么这一轮降了档。
      // 开关走环境变量而不是配置项 —— 配置要过 config.schema.json 的校验，为一个
      // 调试开关去动 schema 不划算。
      if (process.env.DSH_EFFORT_TRACE === '1') {
        appendJsonlSync(this.core.p('runtime', 'effort-trace.jsonl'), {
          at: record.at, sessionId, effort: record.effort, rule: record.rule, turnStep: record.turnStep,
        })
      }
    } catch (e) {
      this.log.warn?.('[dsh-suite-toolrouter] 思考强度判定落盘失败', e?.message)
    }
  }

  /** 高危确认后写入会话级缓存（上限 16 条，LRU）。 */
  confirmHighRisk(sessionId, toolName) {
    const ts = this.core.turnStateOf(sessionId)
    const cache = withHighRiskConfirm(ts.hrConfirm, toolName, this.core.now(), {
      cap: this.cfg.highRisk?.confirmCachePerSession ?? 16,
    })
    ts.hrConfirm = cache
    return { ok: true, entries: cache.entries.length, cap: cache.cap }
  }

  // ── 轮次结束：写决策日志（占位行先行 + 补偿行） ───────────────────────────
  /** agent/turn-stopping（serial）。 */
  async onTurnStopping(payload) {
    try {
      const agent = payload?.agent
      const meta = agent ? this.agents.get(agent.id) : null
      if (!meta) return
      const st = this.bySession.get(meta.sessionId)
      if (!st) return

      // 模型请求了未注入的工具 → not_in_candidates
      const requested = this.#requestedToolNames(st)
      if (requested.length) {
        this.core.noteRequestedNotInCandidates(meta.sessionId, requested, st.finalSet)
        st.notInCandidates = [...new Set([...(st.notInCandidates ?? []), ...requested])]
      }

      const row = this.#decisionRow(st, meta.role)
      const r = await this.core.flushTurnLog(meta.sessionId, st.turnId, row)
      // 异步复筛已完成 → 追加补偿行（不改写原行）
      if (st.pendingTurn?.rescreen?.called === true) {
        await this.core.flushCompensation(st.turnId, meta.sessionId)
      }
      this.#disposeRestriction(meta.sessionId)
      this.log.info?.('[dsh-suite-toolrouter] 轮次决策日志已落盘', st.turnId, r.written, r.dropped ?? 0)
      if (r.written > 0) st.flushed = true
    } catch (e) {
      this.log.warn?.('[dsh-suite-toolrouter] turn-stopping 处理失败', e?.message)
    }
  }

  #requestedToolNames(st) {
    const out = []
    const names = st?.pendingTurn?.requestedTools ?? st?.requestedTools ?? []
    if (Array.isArray(names)) {
      for (const n of names) if (typeof n === 'string' && !st.finalSet.includes(n)) out.push(n)
    }
    return out
  }

  #decisionRow(st, role) {
    const base = {
      turn_id: st.turnId,
      agent: role === 'sub' ? 'sub' : 'main',
      session_id: st.sessionId,
      ts: this.core.now(),
      // lane：档位命中矩阵（P0）与日报的归集键。轻量行另有 fast_path.lane，这里给全链行补齐
      lane: st.lane,
      query_digest: `sha256:${hashText(st.question ?? '').slice(0, 16)}`,
      // question 只留短摘要：全文单独落盘（见 #externalizeQuestion）。
      // 旧代码写 question: st.question 全量，配合 shared/fsx.js 的
      // MAX_LINE_BYTES=4000 导致整行被丢弃 —— 实测长记忆前缀 9,623B、
      // 真实量级 24,623B，72 行决策日志里主行只剩 30 条，
      // 最近 40 条的 candidates/final_set 全空，日报因此一直在噪声上判断。
      question: st.questionExcerpt ?? excerpt(st.question, QUESTION_EXCERPT_CHARS),
      question_bytes: byteLength(st.question ?? ''),
      question_ref: st.questionRef ?? null,
      pinned: st.pinned,
      candidates: (st.candidates ?? []).map((c) => ({ tool_id: c.tool_id, score: c.score })),
      final_set: st.finalSet,
      // E2 探针口径(a)：决策行落盘 pre-step 运行时真正注入的工具 schemas 数量。
      // 与 final_set 的区别：final_set 是候选终选，schema_count 是哈希校验后实际序列化进工具段的条数。
      schema_count: Number.isFinite(st.schema_count) ? st.schema_count : 0,
      filtered: st.filtered,
      rescreen: st.rescreen,
      sticky: st.sticky,
      budget_used: st.budgetUsed,
      budget_cap: st.budgetCap,
      miss_recovery: st.missRecovery,
      // 轻成集（P2）：tried/took/n 一并落盘，便于回看"本地重筛有没有帮上忙"
      lean: st.lean ?? null,
      op_ids: st.opIds ?? [],
      // 补注入标记（P1 修正）：此前写死 false，导致 turnState.lastSupplemented 永远是 false，
      // 「上轮补注入 → 本轮降低复用」这条链其实从未生效。这里改成真实值。
      supplemented: st.supplemented === true,
      supplemented_names: (st.supplementedNames ?? []).slice(0, 8),
      // 本轮实际发生的工具调用次数（P0 档位矩阵的 withTool 判定依据）
      tool_calls: Number(st.toolCallsThisTurn ?? 0) || 0,
      not_in_candidates: st.notInCandidates ?? [],
      restrict: st.restrict,
      degrade: st.degrade,
      quota_fallback: st.quotaFallback === true,
      high_risk: st.highRisk ?? [],
      pass_through: st.passThrough === true,
    }
    if (st.lane === LANE.CHAT || st.lane === LANE.LIGHT_TOOL) {
      // 轻量标记行：不含候选、分数、粘性、miss（SPEC §3.2.3）
      return {
        turn_id: st.turnId,
        agent: role === 'sub' ? 'sub' : 'main',
        session_id: st.sessionId,
        ts: this.core.now(),
        query_digest: base.query_digest,
        fast_path: {
          lane: st.lane,
          category: st.light?.category ?? null,
          tool_id: st.light?.tool_id ?? null,
          rule_version: st.light?.rule_version ?? null,
        },
        cooldown: st.light?.cooldown ?? false,
        final_set: st.finalSet,
        // E2：轻量轮同样落盘实测 schema 数，避免决策行该字段缺失造成探针误判。
        schema_count: Number.isFinite(st.schema_count) ? st.schema_count : 0,
        rescreen: { called: false },
        // P0：轻量轮同样进档位矩阵（chat 档 withTool 应恒为 0，light 档应恰好 1 次）
        tool_calls: Number(st.toolCallsThisTurn ?? 0) || 0,
        supplemented: st.supplemented === true,
      }
    }
    return base
  }

  // ── 三级误筛兜底入口（SPEC §6.6） ─────────────────────────────────────────
  /**
   * 模型请求未注入工具时调用。
   * @param {{agent?:object, sessionId:string, question:string, requested:string[]}} p
   */
  async onMiss(p) {
    try {
      const r = await this.core.recoverMiss(p)
      const st = this.bySession.get(p.sessionId)
      if (st) {
        if (r.level === 1 || r.level === 2) {
          st.text = r.json ?? st.text
          st.finalSet = [...new Set([...(st.finalSet ?? []), ...(r.added ?? [])])].sort()
          st.supplemented = true
          // P1：记下这次补进去的工具名，下一轮做"补注入是否仍相关"的关键词兜底
          st.supplementedNames = [...new Set([...(st.supplementedNames ?? []), ...(r.added ?? [])])].slice(0, 8)
          // 逃逸 → 冷却（快答/轻任务轮按 §6.10.7）
          if (st.lane === LANE.CHAT || st.lane === LANE.LIGHT_TOOL) {
            this.core.recordEscape(p.sessionId, 'tool_escape')
          }
        } else if (r.level === 3) {
          st.catalogText = r.text ?? ''
          st.supplemented = true
        }
        st.missRecovery = {
          local_rescreen: r.level === 1 ? 1 : 0,
          neighbor: r.level === 2 ? 1 : 0,
          catalog: r.level === 3,
        }
      }
      return r
    } catch (e) {
      this.log.warn?.('[dsh-suite-toolrouter] 三级兜底失败', e?.message)
      return { level: 0, added: [], severe: false, error: String(e?.message ?? e) }
    }
  }
}

export default ToolRouterCtx
