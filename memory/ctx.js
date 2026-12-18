// DSH 全家桶 —— 记忆插件 · ctx 模块（注入装配）
//
// 职责（SPEC §9.2 七段里的第 3/4/5 段）：
//   - 稳定前缀（画像+全局规则、项目约定）由 index.js 用 `systemPrompt.context` 挂载，
//     文本由 `core.stableBlock()` 提供，本模块不重复挂载。
//   - 本模块负责**可变**的检索注入段：检索 → 打分 → 预算截断 → 生成 block → 注入 messages。
//   - `retrievedFor(actx)` 是 `systemPrompt.context` 的 text 回调：宿主每次装配都会调，
//     必须**同步、无副作用、异常返回空串**（SPEC 纪律：任何 hook 异常不得阻塞主对话）。
//
// 裁定 MEM-11：注入 block 的落点
//   SPEC §9.2 只说「检索注入（可变，预算 1500）」，没说注入到 messages 的哪个位置。
//   本包定为**追加一条 `role:'user'` 的补充上下文消息**（`[记忆补充]` 前缀），
//   放在**最后一条用户消息之后**。
//   理由：①不动已有消息结构，宿主与其它插件的引用关系不被打乱；②`agent/pre-step` 的
//   waterfall 契约只允许 spread `{...decision, messages}`，追加是最安全的改写；
//   ③把可变内容放在末尾不会破坏前缀缓存的稳定段。
//   代价：注入内容会出现在对话窗口内（与「最近三轮原文」并列），这与 SPEC 把检索注入
//   列在「对话窗口」之前是一致的。
//
// 裁定 MEM-12：`retrievedFor` 的取值时机
//   `systemPrompt.context` 的 text 回调在**每次装配**时被调用，而检索结果只在
//   `agent/pre-step` 里算一次。本包用一个 per-agent 缓存：pre-step 算完后写缓存，
//   `retrievedFor(actx)` 直接读缓存；`actx` 里拿不到 agent 标识时**返回空串**。
//   理由：装配阶段不得再触发检索（会双倍消耗 embed 与 IO，且装配可能在 pre-step 之外发生）。

import { estimateTokens, BUDGETS } from '../shared/budget.js'
import { FILTER_REASON, SCORE_THRESHOLD } from './core.js'
import { effectiveChars } from '../shared/db.js'
import { domainIdFor } from '../shared/paths.js'

/** 注入 block 的前缀标记（人可读、模型可辨）。 */
export const INJECT_PREFIX = '[记忆补充]'

/**
 * 解析模型直选输出。容忍 ```json 围栏、前后废话、数字数组等常见走形；
 * 只接受 1..maxNo 范围内的整数编号。
 */
export function safeParseIds(raw) {
  const s = String(raw ?? '')
  const m = s.match(/\{[\s\S]*\}/)
  const body = m ? m[0] : s
  let ids = []
  let confidence = null
  try {
    const j = JSON.parse(body)
    if (Array.isArray(j)) ids = j
    else {
      ids = Array.isArray(j.ids) ? j.ids : (Array.isArray(j.id) ? j.id : [])
      confidence = j.confidence
    }
  } catch {
    const arr = body.match(/-?\d+/g)
    if (!arr) return null
    ids = arr
  }
  const out = []
  for (const v of ids) {
    const n = Number(v)
    if (!Number.isInteger(n) || n <= 0) continue
    if (!out.includes(n)) out.push(n)
  }
  return { ids: out, confidence: confidence === null ? null : Number(confidence) }
}

export class MemoryCtx {
  /**
   * @param {object} deps
   * @param {object} deps.ctx
   * @param {object} deps.log
   * @param {object} deps.cfg
   * @param {import('./core.js').MemoryCore} deps.core
   * @param {object} deps.embedder
   * @param {string} deps.dataRoot
   * @param {string} deps.root
   * @param {string} deps.domainId
   */
  constructor(deps) {
    this.ctx = deps.ctx
    this.log = deps.log ?? console
    this.cfg = deps.cfg ?? {}
    this.core = deps.core
    this.embedder = deps.embedder
    this.dataRoot = deps.dataRoot
    this.root = deps.root
    this.domainId = deps.domainId

    /** per-agent 注入块缓存：`sid -> { text, turnId, rows, used }`。 */
    this._blocks = new Map()
    /** 子 Agent 精简摘要缓存：`sid -> text`（≤600 token）。 */
    this._subSummaries = new Map()
    /**
     * 检索改写 provider（可选）：`async (question) => '关键词1 关键词2 …'`。
     * 未注入时整条链路退化为纯本地召回，行为与修复前一致。
     */
    this.expandProvider = null
    /**
     * 模型直选 provider（可选）：`async (question, items) => '{"ids":[1,3],"confidence":0.8}'`。
     * 词面召回全部落空时，把库里的条目清单交给模型选——个人级记忆库（几十条）用这招最有效，
     * 因为它不需要问句与正文有任何共同字串。库超过 pickMax 条则自动关闭，避免 token 爆炸。
     */
    this.pickProvider = null
    this._disposed = false
  }

  async init() {
    this._disposed = false
    return this
  }

  dispose() {
    this._disposed = true
    this._blocks.clear()
    this._subSummaries.clear()
  }

  /** 会话开始：清掉上一轮的注入缓存。 */
  onSessionStart({ agent, sessionId } = {}) {
    try {
      this.syncDomain(agent)
      const sid = this.sidOf(agent, sessionId)
      this._blocks.delete(sid)
      this._subSummaries.delete(sid)
      return true
    } catch (e) {
      this.log.warn?.('[dsh-suite-memory] ctx.onSessionStart 异常（不阻塞）', e?.message)
      return false
    }
  }

  /**
   * 解析本会话的工作区（F7：一个工作区 = 一个项目域）。
   *
   * 宿主 `workingDirectory` 服务是 per-session 的：`get(session)` 返回该会话已提交的目录，
   * 而 `defaultDirectory` 只是"没有记录原始目录的会话"的部署兜底。此前错用兜底值，
   * 导致所有项目共用同一个域（域里混着不同项目的记忆）。
   * 这里按 会话目录 → session.header.cwd → 部署兜底 → 进程 cwd 逐级回退，任一级异常都不阻塞对话。
   */
  resolveWorkspace(agent) {
    try {
      const wd = this.ctx?.get?.('workingDirectory')
      const sess = agent?.session ?? agent
      if (wd && typeof wd.get === 'function' && sess) {
        const dir = wd.get(sess)
        if (typeof dir === 'string' && dir.trim()) return dir
      }
      const cwd = agent?.session?.header?.cwd ?? agent?.header?.cwd
      if (typeof cwd === 'string' && cwd.trim()) return cwd
      if (typeof wd?.defaultDirectory === 'string' && wd.defaultDirectory) return wd.defaultDirectory
    } catch { /* 解析异常按兜底处理，绝不阻塞 */ }
    return process.cwd()
  }

  /**
   * 只取"会话明确记录的工作目录"，拿不到返回空串。
   *
   * 与 `resolveWorkspace` 的区别：这里**不回落**部署兜底目录。理由是切域必须由
   * "这个会话确实属于某个工作区"来驱动；拿不到就沿用当前域，宁可共用也不能凭兜底路径乱切。
   */
  sessionWorkspace(agent) {
    try {
      const wd = this.ctx?.get?.('workingDirectory')
      const sess = agent?.session ?? agent
      if (wd && typeof wd.get === 'function' && sess) {
        const dir = wd.get(sess)
        if (typeof dir === 'string' && dir.trim()) return dir
      }
      const cwd = agent?.session?.header?.cwd ?? agent?.header?.cwd
      if (typeof cwd === 'string' && cwd.trim()) return cwd
    } catch { /* 拿不到就返回空串，由调用方沿用当前域 */ }
    return ''
  }

  /**
   * 把当前项目域同步到本会话的工作区。同域时是空操作（不写盘、不打日志）。
   * @param {object} agent 宿主 agent（可空）
   * @returns {{changed:boolean, domain:string, workspace?:string, from?:string, to?:string, reason?:string}}
   */
  syncDomain(agent) {
    try {
      const dir = this.sessionWorkspace(agent)
      if (!dir) return { changed: false, domain: this.core.domainId, reason: 'no_session_dir' }
      const next = domainIdFor(dir)
      if (!next || next === this.core.domainId) return { changed: false, domain: this.core.domainId, workspace: dir }
      const r = this.core.setDomain(next, { workspace: dir })
      if (r.changed) this.log.info?.('[dsh-suite-memory] 项目域已切换', r.from, '→', r.to, dir)
      return { ...r, workspace: dir }
    } catch (e) {
      this.log.warn?.('[dsh-suite-memory] 域解析失败（沿用当前域）', e?.message)
      return { changed: false, domain: this.core.domainId }
    }
  }

  /** 轻量轮（快答 / 轻任务）：不注入，清缓存。 */
  onLightTurn({ agent, lane, judged } = {}) {
    try {
      this.syncDomain(agent)
      const sid = this.sidOf(agent, undefined)
      this._blocks.delete(sid)
      return { lane, injected: false, reason: 'light_turn' }
    } catch (e) {
      this.log.warn?.('[dsh-suite-memory] ctx.onLightTurn 异常（不阻塞）', e?.message)
      return { lane, injected: false, reason: 'error' }
    }
  }

  /**
   * 检索并生成注入块。
   * @param {{payload:object, sessionId:string}} req
   * @returns {Promise<{text:string, rows:object[], filtered:object[], budget:{used:number,cap:number}, turnId:string}|null>}
   */
  async assembleRetrieved({ payload, sessionId } = {}) {
    if (this._disposed) return null
    try {
      // F7：先按本会话工作区定位项目域，再检索——否则会拿上一个项目的域去查
      this.syncDomain(payload?.agent)
      const sid = String(sessionId ?? payload?.agent?.id ?? 'unknown')
      const last = payload?.messages?.[payload.messages.length - 1]
      const query = this.core.extractUserText(last)
      if (!query.trim()) {
        this._blocks.delete(sid)
        return null
      }

      // 预热查询向量（异步；失败自动退化为纯词法）
      await this.core.warmQueryVec(query)

      const turnId = this.core.turnIdOf(payload)
      const limit = 12
      const result = this.core.retrieve({
        query,
        limit,
        includeCrossDomain: this.cfg?.domain?.defaultMode === 'open',
        turnId,
      })

      // ① 本地词面召回（hash-bow）在自然问句上只有 ~1/5 命中率；
      // ② 有模型通道时把它改写成检索词再召一次，两路按 id 取高分合并。
      // 改写失败 / 超时 / 无通道 → 静默跳过，绝不阻塞主链路。
      const merged = await this.#mergeExpanded({ query, result, limit, turnId })
      // ③ 词面 + 改写都为空时，退到「模型直选」：把条目清单交给模型挑。
      //    只在零命中时走，避免每轮都烧 token；库超上限自动放弃。
      // ③ 模型直选：库里条目不多时，直接把清单交给模型挑（不依赖任何字面重合）。
      //    独立开关 + 日配额：pick 是一次额外模型调用，用户可关掉换零延迟。
      let picked = { rows: [], filtered: [], modelCalls: 0 }
      const pickCfg = this.cfg?.retrieve?.pick ?? {}
      const pickOn = pickCfg.enabled !== false
      const pickMinChars = Number(pickCfg.minChars ?? 6)
      if (pickOn && typeof this.pickProvider === 'function' && effectiveChars(query) >= pickMinChars && this.#pickQuotaOk()) {
        picked = await this.#modelPick({ query, limit })
        this.#notePickCall()
      }
      // 直选结果是"语义相关"而非"字面相似"，排在最前；词面结果去重后跟在后面
      const seen = new Set(picked.rows.map((r) => r.id))
      const finalRows = [...picked.rows, ...merged.rows.filter((r) => !seen.has(r.id))].slice(0, limit)
      const finalFiltered = merged.rows.length ? merged.filtered : picked.filtered
      const mergedAll = {
        rows: finalRows,
        filtered: finalFiltered,
        modelCalls: (merged.modelCalls ?? 0) + (picked.modelCalls ?? 0),
      }
      if (!mergedAll.rows.length) {
        this.core.setLastRetrieval(sid, { ...mergedAll, rows: [], turnId, modelCalls: mergedAll.modelCalls })
        this._blocks.delete(sid)
        return null
      }

      const text = this.renderBlock(mergedAll.rows)
      const used = estimateTokens(text)
      const block = {
        text,
        rows: mergedAll.rows,
        filtered: mergedAll.filtered,
        budget: { used, cap: BUDGETS.retrieved },
        turnId,
      }
      this._blocks.set(sid, block)
      this.core.setLastRetrieval(sid, { ...mergedAll, turnId, modelCalls: mergedAll.modelCalls })
      return block
    } catch (e) {
      this.log.warn?.('[dsh-suite-memory] assembleRetrieved 异常（降级为无注入）', e?.message)
      return null
    }
  }

  /**
   * 模型直选：词面召回全空时，把库内条目清单交给模型挑。
   * 输出 `{"ids":[1,3],"confidence":0.8}`，编号对应清单序号；非法输出直接放弃。
   * @returns {Promise<{rows:object[], filtered:object[], modelCalls:number}>}
   */
  /** pick 日配额：0 或未设 = 不限；超限后本轮跳过直选，静默回落词面结果。 */
  #pickQuotaOk() {
    try {
      const cap = Number(this.cfg?.retrieve?.pick?.dailyCap ?? 200)
      if (!Number.isFinite(cap) || cap <= 0) return true
      const day = new Date().toISOString().slice(0, 10)
      if (this._pickDay !== day) { this._pickDay = day; this._pickCount = 0 }
      return (this._pickCount ?? 0) < cap
    } catch { return true }
  }

  #notePickCall() {
    try {
      const day = new Date().toISOString().slice(0, 10)
      if (this._pickDay !== day) { this._pickDay = day; this._pickCount = 0 }
      this._pickCount = (this._pickCount ?? 0) + 1
    } catch { /* 计数失败不影响检索 */ }
  }

  async #modelPick({ query, limit }) {
    const empty = { rows: [], filtered: [], modelCalls: 0 }
    if (typeof this.pickProvider !== 'function') return empty
    const pickMax = Number(this.cfg?.retrieve?.pick?.maxEntries ?? 80)
    let nodes = []
    try {
      nodes = this.core.listNodes({ limit: pickMax + 1, status: 'active', includeCross: true }) ?? []
    } catch { return empty }
    // 库太大时这条路（要整库塞进 prompt）不划算，交回语义向量侧车去解决
    if (!nodes.length || nodes.length > pickMax) return empty

    const items = nodes.map((n, i) => ({ no: i + 1, id: n.mem_id, text: String(n.text ?? '').slice(0, 80) }))
    let raw = ''
    try {
      raw = String(await this.pickProvider(query, items.map((x) => ({ no: x.no, text: x.text }))) ?? '')
    } catch (e) {
      this.log.warn?.('[dsh-suite-memory] 模型直选失败（降级为无注入）', e?.message)
      return { ...empty, modelCalls: 1 }
    }
    const parsed = safeParseIds(raw)
    if (!parsed || !parsed.ids.length) return { ...empty, modelCalls: 1 }
    if (Number(parsed.confidence ?? 1) < Number(this.cfg?.retrieve?.pick?.confidenceFloor ?? 0.5)) {
      return { ...empty, modelCalls: 1 }
    }
    const byNo = new Map(items.map((x) => [x.no, x]))
    const rows = []
    for (const no of parsed.ids.slice(0, limit)) {
      const hit = byNo.get(no)
      if (!hit) continue
      const row = this.core.rowById(hit.id)
      if (!row) continue
      rows.push({
        id: hit.id, score: 0, text: hit.text, row, parts: { picked: 1 },
        reason: 'model_pick',
      })
    }
    return { rows, filtered: [], modelCalls: 1 }
  }

  /**
   * 检索改写 + 两路合并。
   * 原问句的召回结果保留；若注入改写 provider 且拿到关键词，再召一次，
   * 与原始结果按 mem_id 取较高分合并、按分下滑、按预算截断。
   * @returns {Promise<{rows:object[], filtered:object[], modelCalls:number}>}
   */
  async #mergeExpanded({ query, result, limit, turnId }) {
    const baseRows = result?.rows ?? []
    const baseFiltered = result?.filtered ?? []
    // expand 独立开关：关掉即零模型、零延迟，只走本地词面/向量召回
    if (this.cfg?.retrieve?.expand?.enabled === false) {
      return { rows: baseRows, filtered: baseFiltered, modelCalls: 0 }
    }
    if (typeof this.expandProvider !== 'function') {
      return { rows: baseRows, filtered: baseFiltered, modelCalls: 0 }
    }
    let keywords = ''
    try {
      keywords = String(await this.expandProvider(query) ?? '').trim()
    } catch (e) {
      this.log.warn?.('[dsh-suite-memory] 检索改写失败（降级为本地召回）', e?.message)
      return { rows: baseRows, filtered: baseFiltered, modelCalls: 0 }
    }
    // 改写结果必须像"检索词"：去掉换行/引号，长度设上限，且不能与问句几乎相同
    keywords = keywords.replace(/[\r\n"]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120)
    if (!keywords || keywords === query) {
      return { rows: baseRows, filtered: baseFiltered, modelCalls: 1 }
    }
    try {
      await this.core.warmQueryVec(keywords)
      const again = this.core.retrieve({
        query: keywords,
        limit,
        includeCrossDomain: this.cfg?.domain?.defaultMode === 'open',
        turnId,
      })
      const byId = new Map(baseRows.map((r) => [r.id, r]))
      for (const r of again.rows ?? []) {
        const prev = byId.get(r.id)
        if (!prev || Number(r.score) > Number(prev.score)) byId.set(r.id, r)
      }
      const rows = [...byId.values()].sort((a, b) => Number(b.score) - Number(a.score)).slice(0, limit)
      const filtered = [
        ...baseFiltered.filter((f) => !byId.has(f.mem_id)),
        ...(again.filtered ?? []).filter((f) => !byId.has(f.mem_id)),
      ]
      return { rows, filtered, modelCalls: 1, expanded: keywords }
    } catch (e) {
      this.log.warn?.('[dsh-suite-memory] 改写召回失败（保留本地结果）', e?.message)
      return { rows: baseRows, filtered: baseFiltered, modelCalls: 1 }
    }
  }

  /**
   * 宿主契约备忘（本方法已废弃，仅保留说明，不再参与任何注入路径）：
   * 插件不允许自拼 UserMessage 塞进 decision.messages。
   * ① `MessageBase` 的 id / content / source 三字段全部必需；
   * ② `MessageSourceMap` 的合法 kind 全集里没有 `plugin`（只有 user / model / tool /
   *    system-prompt / action-cards / runtime-context / tool-registry 等）；
   * ③ 宿主 agent-loop 在提交首轮消息时零防御读 `message.source.kind`，缺 source 直接
   *    抛 "Cannot read properties of undefined (reading 'kind')"，整轮崩。
   * 检索结果的正确出口是 `systemPrompt.context` 的 `dsh-suite.memory.retrieved` 段
   * （见 `retrievedFor`），由宿主 runtimeContext 统一打包成合法 runtime-context 消息。
   */

  /**
   * `systemPrompt.context` 的 text 回调：同步、无副作用、异常返回空串。
   * @param {object} [actx] AssembleContext（可能含 agent / scope）
   * @returns {string}
   */
  retrievedFor(actx) {
    try {
      if (this._disposed) return ''
      const sid = this.sidOf(actx?.agent, actx?.scope?.agentId ?? actx?.sessionId)
      if (!sid) return ''
      const block = this._blocks.get(sid)
      if (!block?.text) return ''
      // 防御：注入段不得带插值语法（index.js 已设 interpolate:false）
      return block.text.replace(/\{\{[^}]*\}\}/g, '')
    } catch {
      return ''
    }
  }

  /** 子 Agent 精简摘要（≤600 token，§9.5）。 */
  subAgentSummary(agentId) {
    try {
      const sid = String(agentId ?? '')
      if (!sid) return ''
      const cached = this._subSummaries.get(sid)
      if (cached) return cached
      const block = this._blocks.get(sid)
      if (!block?.text) return ''
      const text = clip(block.text, BUDGETS.subAgentToMain)
      this._subSummaries.set(sid, text)
      return text
    } catch {
      return ''
    }
  }

  /** 取本轮注入块（测试与诊断面板用）。 */
  blockOf(sessionId) {
    return this._blocks.get(String(sessionId ?? 'unknown')) ?? null
  }

  // ── 内部 ─────────────────────────────────────────────────────────────────

  sidOf(agent, fallback) {
    const a = agent?.id ?? agent?.agentId
    if (a != null && String(a)) return String(a)
    if (fallback != null && String(fallback)) return String(fallback)
    return ''
  }

  /**
   * 渲染注入段文本。格式固定，便于诊断面板与人工核对。
   */
  renderBlock(rows) {
    const lines = []
    for (const it of rows) {
      const layer = it.row?.layer ?? ''
      const id = it.id
      const body = String(it.text ?? '').trim()
      if (!body) continue
      lines.push(`- (${layer} ${id} · ${it.score.toFixed(2)}) ${body}`)
    }
    if (!lines.length) return ''
    const header = '## 相关记忆（自动检索，仅供参考）'
    let text = `${header}\n${lines.join('\n')}\n`
    // 预算复核：超 1500 token 时按行截断
    if (estimateTokens(text) > BUDGETS.retrieved) {
      const kept = []
      let used = estimateTokens(header + '\n')
      for (const ln of lines) {
        const c = estimateTokens(ln + '\n')
        if (used + c > BUDGETS.retrieved) break
        kept.push(ln)
        used += c
      }
      text = `${header}\n${kept.join('\n')}\n`
    }
    return text
  }
}

// ---------------------------------------------------------------------------

function clip(text, budget) {
  const s = String(text ?? '')
  if (!s) return ''
  if (estimateTokens(s) <= budget) return s
  const out = []
  let used = 0
  for (const ln of s.split('\n')) {
    const c = estimateTokens(ln + '\n')
    if (used + c > budget) break
    out.push(ln)
    used += c
  }
  return out.join('\n')
}

export { FILTER_REASON, SCORE_THRESHOLD }
