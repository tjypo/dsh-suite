// DSH 全家桶 —— 工具路由 core 模块（不对外提供写接口）
//
// 职责（SPEC §1.4）：工具注册表、向量化索引、规则快筛、本地初筛、快答判定、
// 复筛调度（异步）、补注入、使用信号采集。
// **不对外提供写接口**：注册表与策略的变更一律经 api → WriteChannel。

import {
  openDb, initSchema, vecToBlob, blobToVec, normalize, metaSet, vacuum, cosine,
} from '../shared/db.js'
import { Embedder } from '../shared/embed.js'
import { existsSync, writeFileSync, readFileSync } from 'node:fs'
import { buildPrefetch, advise, classifyQuestion, hotnessOf } from './predict.js'
import { readJsonSync, writeJsonSync, appendJsonl, appendJsonlSync, verifyTail, hashText, MAX_LINE_BYTES } from '../shared/fsx.js'
import {
  newSessionState, enterCooldown,
  JudgeCircuitBreaker, judgeWithTimeout, DEFAULT_RULE_PACK, RULE_VERSION, LANE,
  verifyRulePackReload,
} from '../shared/fastpath.js'
import { BudgetLedger, budgetLedgerPaths, BUDGETS, LIMITS, estimateTokens } from '../shared/budget.js'
import { suitePath } from '../shared/paths.js'
import {
  STATUS, SOURCES, FILTER_REASON, STICKY_MODE, DEGRADE_LEVEL, RISK_HIGH,
  selectCandidates, scoreTool, questionReuse, stickyKeep, buildFinalSet,
  truncateToolSegment, serializeToolSet, localRescreen, semanticNeighbors, buildCatalog,
  catalogText, catalogShard, passThroughEnter,
  classifyRisk, pinEffective, pinRecheckDue,
  parseRescreen, suggestionApplicable, buildRescreenPrompt,
  buildRescreenPromptIndexed, parseRescreenIndexed,
  supplementScope, textSimilarity,
  toShortCard, cardHashInput, newStickyState, newMissState, newDegradeState,
  SUB_MAX, cmpName,
} from './screen.js'

// ── 宿主工具判源与定级（P0-1 / P0-3） ────────────────────────────────────────
//
// 判源（发现期）：**不再靠名字白名单**，改用宿主工具视图的「agent 层 − global 层」差集 ——
//   宿主 `tools.view(scope)` 的 visible 里，agent 层独有（global 层看不到）的就是宿主
//   内置在 agent 上的工具（pwsh/read/plugin_manager/create_goal…），全局层注册的才是
//   插件与 MCP。名字白名单漏 14 个内置工具（plugin_manager/present/workflow…）的根因就是
//   靠"猜名字"，只要宿主加新内置工具就再漏一次。
// 名字表（下面三个 Set）**只保留风险分档用途**，不参与判源。
//
// 只读组：定级上限 0（只读无风险，不该进高危闸门）。
// 可变组：已知能改状态/对外动作 → **保底 RISK_HIGH**（描述写得再无害也不降级），上限仍是
//         cfg.screen.builtinRiskCap.mutating（默认 70；显式改成 40 才降级）。
// 两组都不进的（present / ask_user_question / exit_plan_mode 这类无害但非只读）→ 不给 cap，
// 完全按关键词定级。**分错只读/可变是有代价的**：把可变错放进只读组 = 高危工具被压成 0 分，
// 所以只把确凿无副作用的放只读组，拿不准的一律交给可变组或无 cap。
export const HOST_READONLY_TOOLS = Object.freeze(new Set([
  'read', 'glob', 'grep', 'web_search', 'web_fetch', 'todo_write', 'todo_read',
  'list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource',
  'session_search', 'session_event_search', 'session_trace', 'session_event_trace',
  'session_event_read', 'working_directory', 'search_context', 'schedule_list', 'schedule_view',
  // agent 层内置只读工具（P0-1 漏网的那批里确凿无副作用的）
  'job_output', 'job_list', 'get_goal', 'list_agents', 'list_subagent_models',
  'cordis_inspect_list', 'cordis_inspect_query', 'read_image', 'plugin_market', 'skill',
]))

export const HOST_MUTATING_TOOLS = Object.freeze(new Set([
  'pwsh', 'write', 'edit', 'subagent', 'subagent_fork', 'schedule_create', 'schedule_edit',
  'compress', 'decompress', 'create_worktree',
  // agent 层内置可变工具（装卸插件、改目标、派活、对外发消息）
  'plugin_manager', 'create_goal', 'update_goal', 'workflow', 'send_message',
]))

/**
 * 旧注册表的判源迁移表（仅当卡上 `source_origin !== 'discovery_diff'` 时生效）。
 *
 * 存在的理由：改判源逻辑不会自动重写盘上 234 张旧卡，而 P1-6 的显式重发现还没做。
 * 这张表把「已知的宿主机 agent 层工具」在**加载期**纠正成 builtin，让高危闸门立刻生效；
 * 一旦卡片由新发现流程写入（带 source_origin 标记），此表即被跳过，不再充当判源依据。
 */
export const HOST_AGENT_TOOL_HINT = Object.freeze(new Set([
  'job_output', 'job_list', 'job_kill', 'present', 'plugin_manager', 'skill', 'read_image',
  'cordis_inspect_list', 'cordis_inspect_query', 'plugin_market', 'get_goal', 'create_goal',
  'update_goal', 'ask_user_question', 'workflow', 'list_agents', 'wait_agent', 'send_message',
  'exit_plan_mode', 'list_subagent_models',
]))

/** 从宿主工具视图里取不到的容器形状一律容忍：只要名字。 */
function namesOf(v) {
  const out = new Set()
  const one = (x, key) => {
    if (typeof x === 'string') { if (x) out.add(x); return }
    const n = x?.name ?? x?.definition?.name ?? x?.tool?.name ?? x?.id ?? key
    if (typeof n === 'string' && n) out.add(n)
  }
  if (!v) return out
  if (Array.isArray(v)) { for (const x of v) one(x); return out }
  if (v instanceof Map) { for (const [k, x] of v) one(x, k); return out }
  if (v instanceof Set) { for (const x of v) one(x); return out }
  if (typeof v === 'object') {
    if (v.name || v.id) { one(v); return out }
    for (const [k, x] of Object.entries(v)) one(x, k)
  }
  return out
}

export class ToolRouterCore {
  constructor(deps) {
    this.ctx = deps.ctx
    this.log = deps.log
    this.cfg = deps.cfg
    this.dataRoot = deps.dataRoot
    this.root = deps.root
    this.frozen = deps.frozen ?? (() => false)
    this.now = deps.now ?? (() => Date.now())
    this.monotonic = deps.monotonic ?? (() => Number(process.hrtime.bigint() / 1_000_000n))
    this.embedMode = deps.embedMode ?? 'hash-bow'

    this.db = null
    this.embedder = null
    this.budget = null
    /** L2-2.3 自适应候选宽度：由 #tuneCandidates() 写入，null 表示沿用配置默认值。 */
    this.adaptiveK = null

    /** @type {Map<string, object>} tool_id → 全卡 */
    this.cards = new Map()
    /** @type {Map<string, object>} name → 全卡 */
    this.byName = new Map()
    this.policy = { pins: [], disabled: [], keywords: {}, aliases: {} }
    this.rulePack = DEFAULT_RULE_PACK
    /** 磁盘上的候选规则包（尚未通过 AV-04 校验，不直接生效）。 */
    this.rulePackCandidate = null
    /** 是否已有一个通过 AV-04 校验的规则版本在生效（决定失败时能否「保留旧规则版本」）。 */
    this.rulePackVerified = false
    /** 候选规则包是否来自磁盘（false = 磁盘文件缺失，用的是随包内置包）。 */
    this.rulePackFromDisk = false
    this.breaker = new JudgeCircuitBreaker({
      consecutive: this.cfg.fastpath?.autoDisableThreshold?.consecutive ?? 3,
      perSession: this.cfg.fastpath?.autoDisableThreshold?.perSession ?? 5,
    })

    /** @type {Map<string, object>} sessionId → SessionState */
    this.sessions = new Map()
    /** @type {Map<string, object>} sessionId → { sticky, suggestion, miss, degrade, hrConfirm, lastSupplemented, prevQuestion } */
    this.turnState = new Map()
    /** @type {Map<string, object>} turnId → 待写占位行 */
    this.pending = new Map()
    /** @type {Map<string, object>} tool name → 误筛恢复计数 */
    this.usageSignals = new Map()
    this.turnSeq = 0
    this.pullCounter = 0
    this.passThroughState = { active: false, baselineTokens: 0, activeTools: 0, daysOver: 0, lastDay: null }
    /**
     * 降级单调计数器。任何「本该生效却没生效」的分支都必须在这里 +1，
     * 否则从日志上看插件永远是正常的（三条断裂就是这么藏了几个月）。
     * 只增不减，health() 原样暴露；进程重启归零。
     * @type {Record<string, number>}
     */
    this.degradeCounters = Object.create(null)
  }

  /** 降级计数 +1（永不抛错：计数绝不允许影响主流程）。 */
  bumpDegrade(key) {
    try {
      const k = String(key || 'unknown')
      this.degradeCounters[k] = (Number(this.degradeCounters[k]) || 0) + 1
    } catch { /* ignore */ }
  }

  /** 当前降级计数快照（只读副本）。 */
  degradeSnapshot() {
    try { return { ...this.degradeCounters } } catch { return {} }
  }

  // ── 路径 ───────────────────────────────────────────────────────────────────
  p(...seg) {
    return suitePath(this.root, ...seg)
  }

  /**
   * 从问题里抽可学习的词（L2-2.2）。
   *
   * 只抽英文词与中文 2–3 字 n-gram，过滤中英停用词。不做真分词：这里的用途是
   * "问题里反复和某个工具一起出现的片段"，2–3 字已够，误抽由 minHits 门槛兜住。
   */
  #extractTerms(q, c = {}) {
    const LIMIT = 12
    const STOP = new Set(('the and for with from that this you your use used using tool tools call run when which what how ' +
      'are was were has have will can not all any one two').split(/\s+/))
    const STOP_CN = new Set(['可以', '用于', '需要', '返回', '结果', '内容', '参数', '工具', '调用', '执行', '输入', '输出',
      '支持', '指定', '以及', '或者', '如果', '然后', '其中', '进行', '完成', '使用', '相关', '信息', '数据', '文件',
      '这个', '那个', '一个', '我们', '什么', '怎么', '如何', '当前', '默认', '是否', '可能', '下面', '上面'])
    const out = new Set()
    const text = String(q ?? '')
    for (const w of text.match(/[A-Za-z][A-Za-z0-9_-]{1,}/g) ?? []) {
      const lw = w.toLowerCase()
      if (lw.length >= 2 && !STOP.has(lw)) out.add(lw)
      if (out.size >= LIMIT) return [...out]
    }
    for (const seg of text.match(/[\u4e00-\u9fa5]+/g) ?? []) {
      for (let n = 2; n <= 3; n++) {
        for (let i = 0; i + n <= seg.length; i++) {
          const t = seg.slice(i, i + n)
          if (STOP_CN.has(t)) continue
          out.add(t)
          if (out.size >= LIMIT) return [...out]
        }
      }
    }
    return [...out]
  }

  /**
   * 使用即学习（L2-2.2）：某工具被真正调用后，把当轮问题里的片段记一次。
   *
   * 关键在"被调用"而不是"被注入"：注入是筛选器的判断，调用才是模型的实际选择，
   * 用后者做词表学习才不会被候选噪声带歪。
   */
  learnFromUse(name) {
    const c = this.cfg.screen?.keywordLearn ?? {}
    if (c.enabled !== true) return null
    if (!name || !this.byName.has(name)) return null
    const q = this.lastQuestion
    if (!q) return null
    const terms = this.#extractTerms(q, c)
    if (!terms.length) return null
    const file = this.p('state', 'keyword-learn.json')
    let st = {}
    try { st = readJsonSync(file) ?? {} } catch { st = {} }
    const bag = st.terms && typeof st.terms === 'object' ? st.terms : {}
    const now = this.now()
    for (const t of terms) {
      const k = `${t}::${name}`
      const rec = bag[k] ?? { term: t, name, hits: 0, firstAt: now }
      rec.hits = Number(rec.hits ?? 0) + 1
      rec.lastAt = now
      bag[k] = rec
    }
    try { writeJsonSync(file, { terms: bag, at: now }) } catch { /* 学习失败不影响路由 */ }
    return terms.length
  }

  /**
   * 词表晋升（L2-2.2）：把达到 minHits 的 (片段, 工具) 写进 `_auto` 并即时生效。
   *
   * 只写 `_auto`，永不写 `_manual`；单次最多晋升 maxTermsPerSweep 条、每工具最多
   * maxTermsPerTool 条，防止一次异常把某个工具的词表撑爆。
   */
  #sweepKeywordLearn(nowMs = this.now()) {
    const c = this.cfg.screen?.keywordLearn ?? {}
    if (c.enabled !== true) return null
    const file = this.p('state', 'keyword-learn.json')
    let st = {}
    try { st = readJsonSync(file) ?? {} } catch { return null }
    const bag = st.terms && typeof st.terms === 'object' ? st.terms : {}
    const minHits = Number(c.minHits ?? 3)
    const maxAdd = Number(c.maxTermsPerSweep ?? 5)
    const maxPerTool = Number(c.maxTermsPerTool ?? 6)
    const kwFile = this.p('registry', 'policy', 'keywords.json')
    let cur = {}
    try { cur = readJsonSync(kwFile) ?? {} } catch { cur = {} }
    const auto = { ...(cur._auto ?? {}) }
    const manual = cur._manual && typeof cur._manual === 'object' ? cur._manual : {}
    let added = 0
    const promoted = []
    for (const [k, rec] of Object.entries(bag)) {
      if (added >= maxAdd) break
      if (!rec || Number(rec.hits) < minHits) continue
      const name = rec.name
      const term = rec.term
      if (!name || !term || !this.byName.has(name)) continue
      if (Array.isArray(manual[name]) && manual[name].includes(term)) continue
      const list = new Set(Array.isArray(auto[name]) ? auto[name] : [])
      if (list.has(term)) continue
      list.add(term)
      auto[name] = [...list].slice(0, maxPerTool)
      added += 1
      promoted.push(k)
    }
    if (!added) return { added: 0, tracked: Object.keys(bag).length }
    try { writeJsonSync(kwFile, { ...cur, _auto: auto, _autoAt: nowMs }) } catch { return { added: 0, tracked: Object.keys(bag).length } }
    for (const k of promoted) bag[k] = { ...bag[k], hits: 0, promotedAt: nowMs }
    try { writeJsonSync(file, { terms: bag, at: nowMs }) } catch { /* 清零失败只会导致下次重复判 */ }
    // 即时生效：不改写 policy 其它部分，只按工具名重算关键词（人工词表仍最后覆盖）
    const next = { ...this.policy.keywords }
    for (const [name, terms] of Object.entries(auto)) {
      next[name] = [...new Set([...(cur.keywords?.[name] ?? []), ...terms, ...(manual[name] ?? [])])]
    }
    this.policy.keywords = next
    return { added, tracked: Object.keys(bag).length }
  }

  /**
   * 工具生命周期检测（L2-2.1）。
   *
   * 只看一件事：`use_count_30d` 在连续 staleDays 天里都是 0。判据不掺"最后一次使用
   * 时间"是因为表里没有该字段，而 30 天窗口滚动本身已经能表达"这段时间完全没用过"。
   * 命中后**只生成待办**，不改卡片状态 —— 自动降级要留给人确认。
   */
  #sweepLifecycle(nowMs = this.now()) {
    const c = this.cfg.lifecycle ?? {}
    if (c.enabled !== true) return null
    const staleDays = Number(c.staleDays ?? 90)
    const minActiveDays = Number(c.minActiveDays ?? 7)
    const file = this.p('state', 'lifecycle.json')
    let state = {}
    try { state = readJsonSync(file) ?? {} } catch { state = {} }
    const entries = state.entries ?? {}
    let flagged = 0
    for (const card of this.cards.values()) {
      if (card.status !== STATUS.ACTIVE) continue
      const cnt = Number(card.use_count_30d) || 0
      const prev = entries[card.name]
      if (!prev || prev.count !== cnt) {
        entries[card.name] = { count: cnt, since: nowMs }
        continue
      }
      const days = (nowMs - Number(prev.since ?? nowMs)) / 86400_000
      if (days < minActiveDays || cnt !== 0 || days < staleDays) continue
      const id = `todo-tool-stale-${card.tool_id}`
      if (this.todos.some((t) => t?.id === id)) continue
      this.todos.push({
        id,
        kind: 'tool_stale',
        title: `工具「${card.name}」连续 ${staleDays} 天零使用，建议转观察态`,
        reason: `use_count_30d=0 已持续 ${Math.round(days)} 天；确认无用后在治理页手动转观察态`,
        created_at: nowMs,
      })
      flagged += 1
    }
    try { writeJsonSync(file, { entries, at: nowMs }) } catch { /* 统计文件写失败不阻断清扫 */ }
    return { flagged, tracked: Object.keys(entries).length, staleDays }
  }

  /**
   * 生效的候选宽度（L2-2.3）。
   *
   * 配置里的 `kCandidates` 是基线；`#tuneCandidates()` 按实盘空集率算出偏移量，
   * 这里统一夹到 minK/maxK，任何一侧写坏都不会把 K 带飞。
   */
  #effectiveK() {
    const base = Number(this.cfg.screen?.kCandidates ?? 12)
    const c = this.cfg.screen?.adaptive ?? {}
    const k = Number.isFinite(this.adaptiveK) ? this.adaptiveK : base
    const min = Number(c.minK ?? 8)
    const max = Number(c.maxK ?? 16)
    return Math.min(max, Math.max(min, Math.round(k)))
  }

  /**
   * 候选宽度自适应（L2-2.3）。
   *
   * 判据只看空集率：复筛"一个都没选"的比例高，说明候选池塞了太多不相关的，
   * 收窄；几乎从不空集，说明候选给得太少、模型只能勉强选，放宽。
   * 改动幅度受限（每次 ±step、夹在 minK/maxK），避免一次异常把宽度甩到极端。
   */
  #tuneCandidates(nowMs = this.now()) {
    const c = this.cfg.screen?.adaptive ?? {}
    if (c.enabled !== true) return null
    const file = this.decisionLogFile(nowMs)
    if (!existsSync(file)) return null
    let raw = ''
    try { raw = readFileSync(file, 'utf8') } catch { return null }
    const window = Number(c.window ?? 50)
    const tail = []
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue
      let r
      try { r = JSON.parse(line) } catch { continue }
      const rs = r?.rescreen
      if (!rs || typeof rs !== 'object') continue
      const real = Number.isFinite(Number(rs.confidence))
        || typeof rs.state_code === 'string'
        || Number(rs.tokens_in) > 0
      if (!real) continue
      tail.push(rs)
      if (tail.length > window) tail.shift()
    }
    const sampleMin = Number(c.sampleMin ?? 20)
    if (tail.length < sampleMin) return null
    const empty = tail.filter((rs) => rs.empty_legal === true).length
    const emptyRate = empty / tail.length
    const base = Number(this.cfg.screen?.kCandidates ?? 12)
    const cur = Number.isFinite(this.adaptiveK) ? this.adaptiveK : base
    const step = Number(c.step ?? 2)
    let next = cur
    let reason = 'stable'
    if (emptyRate >= Number(c.emptyHigh ?? 0.5)) { next = cur - step; reason = 'empty_rate_high' }
    else if (emptyRate <= Number(c.emptyLow ?? 0.1)) { next = cur + step; reason = 'empty_rate_low' }
    next = Math.min(Number(c.maxK ?? 16), Math.max(Number(c.minK ?? 8), Math.round(next)))
    const out = { k: next, base, emptyRate: Math.round(emptyRate * 1000) / 1000, sample: tail.length, reason, at: nowMs }
    this.adaptiveK = next
    this.lastAdaptive = out
    try { writeJsonSync(this.p('state', 'adaptive.json'), out) } catch { /* 状态写失败不影响本轮回合 */ }
    return out
  }

  // ── 初始化 ─────────────────────────────────────────────────────────────────
  async init() {
    // L2-2.3 自适应状态：重启后沿用上次算出的候选宽度，避免每天从基线重新爬
    try {
      const a = readJsonSync(this.p('state', 'adaptive.json'))
      if (a && Number.isFinite(Number(a.k))) this.adaptiveK = Number(a.k)
    } catch { /* 首次运行没有该文件 */ }
    // 决策日志尾行完整性（SPEC §2.3：启动校验，不完整尾行以截断副本隔离）
    for (const rel of ['metrics/turns.jsonl', 'metrics/rescreen.jsonl']) {
      try {
        const r = await verifyTail(this.p(...rel.split('/')))
        if (!r.ok) this.log.warn?.(`[dsh-suite-toolrouter] 尾行不完整已隔离 ${rel}`, r.quarantined)
      } catch (e) { this.log.warn?.(`[dsh-suite-toolrouter] verifyTail ${rel} 失败`, e?.message) }
    }

    // 索引（派生数据可重建）
    const dbFile = this.p('index', 'toolvec.db')
    try {
      this.db = openDb(dbFile)
      initSchema(this.db, 'toolrouter')
    } catch (e) {
      this.log.warn?.('[dsh-suite-toolrouter] 索引打开失败，隔离后重建', e?.message)
      try {
        const { renameSync } = await import('node:fs')
        renameSync(dbFile, `${dbFile}.corrupt-${this.now()}`)
      } catch { /* ignore */ }
      this.db = openDb(dbFile)
      initSchema(this.db, 'toolrouter')
    }

    this.embedder = new Embedder({ mode: this.embedMode, logger: this.log })

    const bp = budgetLedgerPaths(this.root)
    this.budget = new BudgetLedger(bp.file, bp.log, { now: this.now })

    await this.loadRegistry()
    await this.loadPolicy()
    await this.loadRulePack()
    await this.reindex()
    this.recomputePassThrough()
    this.#verifyRulePackReload()
  }

  /**
   * AV-04：规则包热重载前置两步校验（SPEC §6.10.8，与记忆 §10.8、进化 §8.5 同源）。
   *
   *   ①共用用例集文件 `tests/fastpath_cases.jsonl` 的 sha256 与**磁盘 versions.lock**
   *     记录比对；不匹配 → 判定被篡改或非受控替换 → 拒绝重载、**不执行用例**、记 P1 告警。
   *   ②本地全量执行共用用例集（≥60 条），任一失败 → 拒绝重载并**保留旧规则版本**。
   *
   * 两步校验下沉在 `shared/fastpath.js` 的 `verifyRulePackReload`（三单共用唯一实现，
   * 不自建；`defaultCaseInput` 才能让 C-070…C-073 豁免变体用例真正被验证）。
   *
   * 裁定 D-24（lead 复核后修订）：「保留旧规则版本」= 保留**上一个已通过校验的版本**，
   * 不是无条件回落内置 `DEFAULT_RULE_PACK`——那样会把运维自定义词表丢掉。
   *
   *   - 冷启动（此前从未通过校验，`rulePackVerified === false`）：校验失败 → 回落内置
   *     `DEFAULT_RULE_PACK`，保证 fail-safe 且仍能启动。
   *   - 热重载（已有生效版本，`rulePackVerified === true`）：校验失败 → `this.rulePack`
   *     **保持不动**，仅记 WARN + P1，本次重载不生效（SPEC §6.10.8 原意）。
   *
   * 两种情况都**绝不阻断主链路**（SPEC 不变式 ⑦：任何异常不阻塞主对话）。
   */
  #verifyRulePackReload() {
    const casesRel = this.cfg?.fastpath?.sharedCases ?? 'tests/fastpath_cases.jsonl'
    let reload
    try {
      reload = verifyRulePackReload({
        casesRel,
        dataFallback: this.p(casesRel),
        lockFile: this.p('state', 'versions.lock'),
        rulePack: this.rulePackCandidate ?? this.rulePack,
        cfg: this.cfg,
        log: this.log,
      })
    } catch (e) {
      this.log.warn?.('[dsh-suite-toolrouter] 规则包热重载校验异常（保留旧规则版本，主链路不受影响）', e?.message)
      this.rulePackReload = { ok: false, reason: String(e?.message ?? e) }
      return this.rulePackReload
    }
    this.rulePackReload = reload
    if (reload.ok) {
      // 候选通过两步校验 → 本次重载生效
      this.rulePack = this.rulePackCandidate ?? this.rulePack
      this.rulePackVerified = true
      this.log.info?.('[dsh-suite-toolrouter] 规则包热重载校验通过', {
        sha256: reload.sha256,
        total: reload.total,
        registered: reload.registered === true,
        source: reload.source,
      })
      return reload
    }
    this.log.warn?.('[dsh-suite-toolrouter] 规则包热重载被拒绝（保留旧规则版本）', reload.reason)
    if (this.rulePackVerified) {
      // 热重载：已有生效版本 → 保持不动，本次重载不生效（不丢运维自定义词表）
      return reload
    }
    // 冷启动：此前没有已验证版本 → 回落随包交付的内置规则包，保证 fail-safe 可启动
    this.rulePack = DEFAULT_RULE_PACK
    return reload
  }

  dispose() {
    try { this.db?.close() } catch { /* ignore */ }
    try { this.embedder?.dispose?.() } catch { /* ignore */ }
  }

  // ── 注册表 ─────────────────────────────────────────────────────────────────
  async loadRegistry() {
    this.cards.clear()
    this.byName.clear()
    const file = this.p('registry', 'tools.json')
    const data = readJsonSync(file) ?? { tools: [] }
    for (const raw of data.tools ?? []) {
      const card = this.#normalizeCard(raw)
      if (!card) continue
      this.cards.set(card.tool_id, card)
      this.byName.set(card.name, card)
    }
    this.log.info?.('[dsh-suite-toolrouter] 注册表载入', this.cards.size)
  }

  /**
   * 从宿主工具视图自动发现并登记工具卡（A-01 闭环）。
   *
   * 施工单要求工具卡由「导入 + MCP 自动发现」填充，实物此前只能靠 `tr:apply` 人工建卡，
   * 而写通道默认关闭 → 注册表恒空 → 候选集恒空 → 永久直通。本方法在首轮 pre-step
   * 用 agent-scoped 工具视图补齐观察态卡（status=observe，不参与钉住、不写业务数据）。
   *
   * 只在注册表为空时执行一次；发现失败不阻断（返回 ok:false，主链路照常直通）。
   *
   * @param {object} agent agent 句柄（payload.agent）
   * @returns {Promise<{ok:boolean, count?:number, reason?:string}>}
   */
  async discoverFromAgent(agent, opts = {}) {
    // 注册表非空即视为已发现。这里绝不重写 tools.json —— 曾经为了"补一次形状探测"
    // 让非空注册表也走完整发现流程，结果把人工维护的卡（status/pinned/risk/hash）
    // 全部冲成观察态。形状探测改为只读：探测完就返回。
    //
    // P1-6：这条早退同时造成「迟到的 MCP 服务器永远进不来」——实盘 `rea` 服务器
    // 26 个工具全缺，注册表非空后既不会重扫也没有任何告警，只能靠人肉发现。
    // 修法（用户裁定 D3=A）：**只加显式 force 入口，日常不自动跑**。force 时不走早退，
    // 且写盘走合并语义（见下方 #mergeDiscoveredCards），不会冲掉人工维护的卡。
    const force = opts?.force === true
    if (this.cards.size > 0 && !force) {
      if (!existsSync(this.p('registry', 'discover-probe.jsonl'))) {
        try {
          const c0 = agent?.ctx
          const g0 = (fn, d) => { try { const v = fn(); return v ?? d } catch { return d } }
          const t0 = g0(() => c0?.tools, null) ?? g0(() => agent?.tools, null)
          if (t0) {
            const pick = (sc) => {
              try {
                const visible = typeof t0.visible === 'function' ? t0.visible(sc) : null
                const defs = typeof t0.getAll === 'function' ? t0.getAll(sc) : null
                const nm = typeof t0.names === 'function' ? t0.names(sc) : null
                return {
                  visible: visible ?? null,
                  registrations: defs ?? null,
                  restrictableNames: nm?.restrictable ?? null,
                  knownNames: nm?.known ?? null,
                }
              } catch { return null }
            }
            this.#deepProbe(t0, agent, pick(agent), pick(undefined))
          }
        } catch { /* 探测属诊断功能，失败不影响主链路 */ }
      }
      return this.#discoveryResult({ ok: true, count: 0, reason: 'already_registered' })
    }
    // 宿主 ctx 是"按 inject 白名单懒加载"的容器：读未 inject 的属性会直接抛
    // （实盘实测 `cannot get property "scope" without inject`）。
    // 因此一次失败不能永久放弃 —— 允许有限次重试（默认 3 次），成功后不再试。
    //
    // P1-6：重试上限只约束**日常**发现。force 是人手动触发的补救动作，语义是
    // "现在立刻再试一次"——若也被计数封死，那么前 3 次因宿主未就绪而失败之后，
    // 这个补录入入口就永久失效了，恰好否定了它存在的理由。故 force 不计数、不受限。
    if (!force) {
      this.discoveryAttempts = (this.discoveryAttempts ?? 0) + 1
      if (this.discoveryAttempts > (this.cfg.discover?.maxAttempts ?? 3)) {
        return this.#discoveryResult({ ok: false, reason: 'already_tried' })
      }
    }
    try {
      const ctx = agent?.ctx
      const tryGet = (fn, dflt) => { try { const v = fn(); return v ?? dflt } catch { return dflt } }
      // 逐个候选定位"工具服务"，并记录命中的来源，便于对着实盘 shape 定位
      const sources = [
        ['ctx.tools', () => ctx?.tools],
        ['agent.tools', () => agent?.tools],
        ["ctx.get('tools')", () => ctx?.get?.('tools')],
        ["ctx.get('toolService')", () => ctx?.get?.('toolService')],
        ["ctx.get('toolbox')", () => ctx?.get?.('toolbox')],
        ['ctx.layers.tools', () => ctx?.layers?.tools],
        ['agent.ctx.tools', () => agent?.ctx?.tools],
      ]
      let tools = null
      let toolsFrom = null
      for (const [label, fn] of sources) {
        const v = tryGet(fn, null)
        if (v && (typeof v === 'object' || typeof v === 'function')) { tools = v; toolsFrom = label; break }
      }
      if (!tools) {
        return this.#discoveryResult({ ok: false, reason: 'no_tools_service', shape: this.#shapeOf(agent, ctx, null) })
      }
      // scope 一律容错读取：拿不到就交给 view() 用默认，绝不因此让整次发现失败
      const scope = tryGet(() => ctx?.scope, undefined) ?? tryGet(() => agent?.scope, undefined)
      // 宿主工具视图的形状在不同版本里不一致：view() / registrations / list() 都试，
      // 取到名字与描述即可，取不到就把原因落到 registry/discover.jsonl 供排查。
      const found = new Map()
      const add = (name, desc) => {
        const n = String(name ?? '').trim()
        if (!n || found.has(n)) return
        found.set(n, String(desc ?? ''))
      }
      const probes = []
      const tryVal = (label, fn) => {
        try {
          const v = fn()
          probes.push({
            label,
            type: typeof v,
            isArr: Array.isArray(v),
            isMap: v instanceof Map,
            len: Array.isArray(v) ? v.length : (v instanceof Map ? v.size : undefined),
            keys: v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Map) ? Object.keys(v).slice(0, 10) : undefined,
          })
          return v
        } catch (e) {
          probes.push({ label, err: String(e?.message ?? e).slice(0, 80) })
          return null
        }
      }
      // 把任意容器摊平成 [name, desc]：数组 / Map / 普通对象 / 单条定义都吃得下
      const harvest = (v) => {
        const one = (x, fallbackKey) => {
          if (typeof x === 'string') { add(x, ''); return }
          const name = x?.name ?? x?.definition?.name ?? x?.tool?.name ?? x?.id ?? fallbackKey
          const desc = x?.description ?? x?.definition?.description ?? x?.tool?.description ?? x?.desc ?? x?.desc_short ?? ''
          if (name) add(name, desc)
        }
        if (!v) return
        if (Array.isArray(v)) { for (const x of v) one(x); return }
        if (v instanceof Map) { for (const [k, x] of v) one(x, k); return }
        if (typeof v === 'object') {
          if (v.name || v.id) { one(v); return }
          for (const [k, x] of Object.entries(v)) one(x, k)
        }
      }
      // 宿主实盘为 ToolsService（读 app.asar 内 @deepseek-ai/dsh-tools 源码确认）。
      // 真实存在且有用的三个读入口（19 个方法里只有它们能列出工具）：
      //   visible(scope)  → Map<name, candidate>              ← 全量可见工具
      //   getAll(scope)   → Array<definition>                 ← 同上，已 resolve 成定义
      //   names(scope)    → { restrictable:Set, known:Set }   ← 可限制名单
      // **tools.view() 不存在**（历史遗留调用，恒抛），这里改成上面三个。
      // 且 scope 必须传 agent：内置工具（pwsh/read/write/edit）注册在 agent 层，
      // 传 undefined 只拿得到 global 层（插件/MCP 工具）。此前正因只传 undefined，
      // 注册表里 199 条全是插件工具、没有内置工具，问句自然打不中。
      const viewOf = (label, sc) => {
        try {
          const visible = typeof tools.visible === 'function' ? tools.visible(sc) : null
          const defs = typeof tools.getAll === 'function' ? tools.getAll(sc) : null
          const nm = typeof tools.names === 'function' ? tools.names(sc) : null
          probes.push({
            label,
            type: 'adapt',
            visibleType: visible instanceof Map ? 'Map' : (Array.isArray(visible) ? 'Array' : typeof visible),
            visibleSize: visible instanceof Map ? visible.size : (Array.isArray(visible) ? visible.length : undefined),
            defsLen: Array.isArray(defs) ? defs.length : undefined,
            restrictable: nm?.restrictable instanceof Set ? nm.restrictable.size : undefined,
            known: nm?.known instanceof Set ? nm.known.size : undefined,
          })
          return {
            visible: visible ?? null,
            registrations: defs ?? null,
            restrictableNames: nm?.restrictable ?? null,
            knownNames: nm?.known ?? null,
          }
        } catch (e) {
          probes.push({ label, err: String(e?.message ?? e).slice(0, 80) })
          return null
        }
      }
      const vAgent = viewOf('visible/getAll/names(agent)', agent)
      const vGlobal = viewOf('visible/getAll/names(undefined)', undefined)
      const viewObj = vAgent ?? vGlobal
      // visible 是 Map<name,candidate>；getAll 是已 resolve 的定义数组；names 给两个 Set。
      // 三者都喂给 harvest，取并集即可（名称会自动去重）。
      harvest(vAgent?.visible ?? null)
      harvest(vGlobal?.visible ?? null)
      harvest(vAgent?.registrations ?? null)
      harvest(vGlobal?.registrations ?? null)
      harvest(vAgent?.restrictableNames ?? null)
      harvest(vGlobal?.restrictableNames ?? null)
      harvest(vAgent?.knownNames ?? null)
      harvest(vGlobal?.knownNames ?? null)
      if (!found.size) {
        return this.#discoveryResult({
          ok: false, reason: 'empty_view',
          probes,
          shape: this.#shapeOf(agent, ctx, tools, toolsFrom),
        })
      }

      // 深度形状探测：把每个入口的真实类型与条数落盘一次，
      // 不再靠猜入口名（实盘曾因猜错入口导致注册表缺内置工具）。
      this.#deepProbe(tools, agent, vAgent, vGlobal)

      // ── 判源（P0-1）：用「agent 层 − global 层」差集，不再靠名字白名单 ──────────
      // visible(agent) 同时含全局层与 agent 层；visible(undefined) 只有全局层。
      // 只出现在 agent 层的，就是宿主内置在 agent 上的工具（pwsh/read/plugin_manager…）。
      const quiet = (fn, dflt) => { try { const v = fn(); return v ?? dflt } catch { return dflt } }
      const defsNames = (sc) => namesOf(quiet(() => (typeof tools.getAll === 'function' ? tools.getAll(sc) : null), null))
      const agentNames = new Set([...namesOf(vAgent?.visible), ...namesOf(vAgent?.registrations), ...defsNames(agent)])
      const globalNames = new Set([...namesOf(vGlobal?.visible), ...namesOf(vGlobal?.registrations), ...defsNames(undefined)])
      // 差集只有在两层都拿到时才可信：宿主没给 global 视图时 globalNames 为空，
      // 差集会把「全部工具」判成内置 —— 此时退回 hint 表，宁可少判也不误判。
      const diffUsable = agentNames.size > 0 && globalNames.size > 0
      const sourceOf = (name) => {
        if (/^mcp__|^mcp_/.test(name)) return 'mcp'
        if (diffUsable) return agentNames.has(name) && !globalNames.has(name) ? 'builtin' : 'plugin'
        return (HOST_READONLY_TOOLS.has(name) || HOST_MUTATING_TOOLS.has(name)
          || HOST_AGENT_TOOL_HINT.has(name)) ? 'builtin' : 'plugin'
      }

      // 内置工具定级上限（配置项 screen.builtinRiskCap）：
      //   readonly 默认 0（只读无风险）；mutating 默认 70（= 按真实定级，不封顶）。
      // 上一版把可变类硬压到 40，等于绕过高危闸门换"免确认可用"——用户未认可这个安全折中。
      const caps = this.cfg?.screen?.builtinRiskCap ?? {}
      const readCap = Number.isFinite(Number(caps.readonly)) ? Number(caps.readonly) : 0
      const mutCap = Number.isFinite(Number(caps.mutating)) ? Number(caps.mutating) : 70

      const tools_ = [...found.entries()].map(([n, desc]) => {
        const source = sourceOf(n)
        const risk = classifyRisk({ name: n, desc, source }, { riskHigh: RISK_HIGH })
        // 内置工具定级上限（配置项 screen.builtinRiskCap）：
        //   readonly 默认 0（只读无风险）；mutating 默认 70（= 按真实定级，不封顶）。
        // 上一版把可变类硬压到 40，等于绕过高危闸门换"免确认可用"——用户未认可这个安全折中，
        // 这里恢复真实定级；确实想免确认时把 mutating 改成 40 即可，属显式选择而非默认降级。
        const caps = this.cfg?.screen?.builtinRiskCap ?? {}
        const readCap = Number.isFinite(Number(caps.readonly)) ? Number(caps.readonly) : 0
        const mutCap = Number.isFinite(Number(caps.mutating)) ? Number(caps.mutating) : 70
        let riskLevel = Number(risk?.riskLevel ?? 0) || 0
        if (HOST_READONLY_TOOLS.has(n)) riskLevel = Math.max(0, Math.min(riskLevel, readCap))
        else if (HOST_MUTATING_TOOLS.has(n)) {
          // 已知可变工具保底高危：描述是宿主写的散文，换个说法就可能不再命中关键词，
          // 让 plugin_manager 这种"能装卸插件"的工具靠形容词过关是脆的。
          // 保底值仍是 min(RISK_HIGH, mutCap) —— cfg 显式把 mutating 降到 40 时保底跟着降，
          // 「显式降级」这个选择依然有效，只是不再有"描述没写清就漏判"的空隙。
          const floor = Math.min(RISK_HIGH, mutCap)
          riskLevel = Math.min(mutCap, Math.max(riskLevel, floor))
        }
        return {
          tool_id: n,
          name: n,
          desc_short: String(desc ?? '').slice(0, 100),
          desc_full: String(desc ?? '').length > 100 ? String(desc).slice(0, 1000) : null,
          source,
          pinned: false,
          enabled: true,
          // classifyRisk 返回 {riskLevel, forced, reasons}，此前把整个对象当 risk_level，
          // 落盘后是 "[object Object]"，等于风险分丢失（高危闸门失效）。
          risk_level: riskLevel,
          // 内置工具的定级封顶（null 表示不封顶）。normalizeCard 的 fail-safe 升级
          // 会尊重这个上限，否则"内置只读工具恒 70"会被强制升回高危。
          risk_cap: HOST_READONLY_TOOLS.has(n) ? readCap : (HOST_MUTATING_TOOLS.has(n) ? mutCap : null),
          risk_reasons: risk?.reasons ?? [],
          status: 'observe',
          // 判源来源标记：本次新增。加载期据此判断"这张卡的 source 是不是新逻辑写的"，
          // 旧的 234 张卡没有这个字段 → 走 HOST_AGENT_TOOL_HINT 迁移（避免等 P1-6 重发现）。
          source_origin: 'discovery_diff',
        }
      })
      // 写盘语义按是否 force 分流（P1-6）：
      //   日常发现（注册表为空）→ 直接写，没有既有卡可冲。
      //   force 重扫（注册表已有卡）→ **合并**：已经在册的工具卡原样保留
      //     （status/pinned/risk_level/risk_cap/hash 都是人工或历史维护的，不能被观察态冲掉），
      //     只把宿主视图里**新出现**的工具补成 observe 卡。
      // 这正是早退注释里担心的"重发现把人工卡冲成观察态"，用合并语义解决而不是不重扫。
      let merged = tools_
      let addedCount = tools_.length
      if (force) {
        const m = this.#mergeDiscoveredCards(tools_)
        merged = m.tools
        addedCount = m.added
      }
      writeJsonSync(this.p('registry', 'tools.json'), { tools: merged })
      this.#seedKeywords(merged)
      // 词表刚写盘，必须重载策略，否则本轮仍按空词表打分（规则加成恒 0）
      await this.loadPolicy()
      await this.loadRegistry()
      this.recomputePassThrough()
      this.log.info?.('[dsh-suite-toolrouter] 已从宿主视图自动登记观察态工具卡', {
        discovered: tools_.length,
        written: merged.length,
        added: addedCount,
        force,
      })
      return this.#discoveryResult({
        ok: true,
        count: tools_.length,
        added: addedCount,
        written: merged.length,
        force,
      })
    } catch (e) {
      this.log.warn?.('[dsh-suite-toolrouter] 工具自动发现失败（不影响主链路）', e?.message)
      return this.#discoveryResult({ ok: false, reason: e?.message ?? 'exception' })
    }
  }

  /** 把发现结果落一行审计，避免"静默失败"（实盘曾出现注册表恒空却无任何痕迹）。 */
  #deepProbe(tools, agent, vAgent, vGlobal) {
    const rows = []
    const brief = (v) => {
      if (v instanceof Map) return { type: 'Map', size: v.size, keys: [...v.keys()].slice(0, 60) }
      if (v instanceof Set) return { type: 'Set', size: v.size, keys: [...v].slice(0, 60) }
      if (Array.isArray(v)) return { type: 'Array', size: v.length, keys: v.slice(0, 60).map((x) => (typeof x === 'string' ? x : x?.name ?? x?.id)) }
      if (v && typeof v === 'object') {
        const ks = Object.keys(v)
        return { type: 'Object', size: ks.length, keys: ks.slice(0, 60) }
      }
      return { type: typeof v }
    }
    const put = (label, val) => rows.push({ label, ...brief(val) })
    // 探针标签用真实 API 名，避免下次读日志的人再被 "view" 误导。
    put('visible(agent)', vAgent?.visible)
    put('getAll(agent)', vAgent?.registrations)
    put('names(agent).restrictable', vAgent?.restrictableNames)
    put('names(agent).known', vAgent?.knownNames)
    put('visible(undefined)', vGlobal?.visible)
    put('names(undefined).restrictable', vGlobal?.restrictableNames)
    const look = (label, get) => {
      try {
        put(label, get())
      } catch (e) {
        rows.push({ label, err: String(e?.message ?? e).slice(0, 160) })
      }
    }
    look('getAll(undefined)', () => (typeof tools.getAll === 'function' ? tools.getAll(undefined) : null))
    // layers 不是 ToolsService 的公开方法，只是内部字段（19 个方法里没有它）。
    // 这里仅作诊断探测，必须带存在性守卫，否则改版后会抛。
    look('layers.global', () => (typeof tools.layers === 'object' && tools.layers ? tools.layers.global : null))
    look('layers.peek(agent)', () => (typeof tools.layers?.peek === 'function' ? tools.layers.peek(agent) : null))
    // 逐行落盘：任一行序列化失败不影响其余行（一次性写整块会因单条脏值全丢）
    for (const row of rows) {
      try {
        appendJsonlSync(this.p('registry', 'discover-probe.jsonl'), { ts: this.now(), ...row }, { safe: true })
      } catch { /* ignore */ }
    }
  }

  /**
   * 把本次发现到的卡与盘上已有卡合并（P1-6，仅 force 路径使用）。
   *
   * 合并规则（刻意保守，宁可少改也不冲掉人工维护）：
   *   - 已在册的工具：**原样保留盘上那张卡**。人工改过的 status（active/gray）、pinned、
   *     risk_level、risk_cap、hash 全部不动。这是早退注释里担心的核心风险点。
   *   - 新出现的工具：补一张 observe 卡（与常规发现同形状，带 source_origin='discovery_diff'）。
   *   - 盘上有、本次视图里没有的：**保留**，不删。工具可能只是本轮不可见（scope/when 条件、
   *     MCP 服务器临时掉线），删卡等于丢人工配置。要清理由人工显式删除。
   *
   * @param {Array<object>} discovered 本次从宿主视图发现的新卡
   * @returns {{tools: Array<object>, added: number}}
   */
  #mergeDiscoveredCards(discovered) {
    const byId = new Map()
    for (const c of this.cards.values()) {
      const id = String(c?.tool_id ?? c?.name ?? '')
      if (id) byId.set(id, c)
    }
    let added = 0
    for (const c of discovered) {
      const id = String(c?.tool_id ?? c?.name ?? '')
      if (!id) continue
      if (byId.has(id)) {
        // 已在册：保留盘上卡，不覆盖人工维护的字段。
        continue
      }
      byId.set(id, c)
      added += 1
    }
    // 盘上卡是本进程内的规范化对象，写回前要还原成可序列化的行形态；
    // 直接写规范化对象也合法（字段是超集），但保持与 tools.json 既有形状一致更稳。
    const tools = [...byId.values()].map((c) => this.#toCardRow(c))
    return { tools, added }
  }

  /** 规范化卡 → 落盘行（与 tools.json 既有字段名一致）。 */
  #toCardRow(c) {
    if (!c || typeof c !== 'object') return c
    const row = {
      tool_id: c.tool_id,
      name: c.name,
      desc_short: c.desc_short ?? '',
      desc_full: c.desc_full ?? null,
      source: c.source,
      pinned: c.pinned === true,
      enabled: c.enabled !== false,
      risk_level: c.risk_level ?? 0,
      status: c.status,
      use_count_30d: c.use_count_30d ?? 0,
      hit_count_30d: c.hit_count_30d ?? 0,
      token_cost: c.token_cost ?? 0,
      hash: c.hash ?? null,
      probe_rank: c.probe_rank ?? null,
      parameters: c.parameters ?? null,
    }
    // 只在有值时写，避免给旧卡凭空加 null 字段
    if (c.risk_cap !== undefined && c.risk_cap !== null) row.risk_cap = c.risk_cap
    if (Array.isArray(c.risk_reasons) && c.risk_reasons.length) row.risk_reasons = c.risk_reasons
    if (c.source_origin) row.source_origin = c.source_origin
    if (c.pin_confirmed_at != null) row.pin_confirmed_at = c.pin_confirmed_at
    if (c.pin_last_review != null) row.pin_last_review = c.pin_last_review
    return row
  }

  /** 把发现结果落一行审计，避免"静默失败"（实盘曾出现注册表恒空却无任何痕迹）。 */
  #discoveryResult(res) {
    try {
      appendJsonlSync(this.p('registry', 'discover.jsonl'), { ts: Date.now(), ...res })
    } catch {}
    return res
  }

  /**
   * 宿主对象形状有界探测：只取键名与函数名，不碰值，不递归展开数据。
   * 用途：宿主 API 与我们假设不一致时，把真实结构落进 discover.jsonl，一次看清、一次改对。
   */
  #shapeOf(agent, ctx, tools, toolsFrom) {
    const safe = (fn, dflt) => { try { const v = fn(); return v ?? dflt } catch { return dflt } }
    const keys = (o, max = 30) => safe(() => Object.keys(o ?? {}).slice(0, max), [])
    const fns = (o, max = 40) => {
      const out = new Set()
      safe(() => {
        let p = o
        let depth = 0
        while (p && p !== Object.prototype && depth < 4) {
          for (const k of Object.getOwnPropertyNames(p)) {
            if (k === 'constructor') continue
            try { if (typeof o[k] === 'function') out.add(k) } catch { /* getter 抛错即跳过 */ }
            if (out.size >= max) break
          }
          p = Object.getPrototypeOf(p)
          depth += 1
        }
      }, null)
      return [...out].slice(0, max)
    }
    return {
      toolsFrom: toolsFrom ?? null,
      agentKeys: keys(agent),
      ctxKeys: keys(ctx),
      toolsKeys: keys(tools),
      toolsFns: fns(tools),
      layersKeys: keys(safe(() => tools?.layers, null)),
      has: {
        view: safe(() => typeof tools?.view === 'function', false),
        list: safe(() => typeof tools?.list === 'function', false),
        get: safe(() => typeof tools?.get === 'function', false),
        register: safe(() => typeof tools?.register === 'function', false),
        names: safe(() => typeof tools?.names === 'function', false),
      },
      ctor: safe(() => tools?.constructor?.name ?? null, null),
    }
  }

  /**
   * 建卡时自举关键词表：出厂 `policy/keywords.json` 是空表，本地初筛（规则加成）恒 0，
   * 只能靠"第二轮复筛"补救。这里从工具名与描述里派生一批 1–4 字词写进词表，
   * 让首轮就有规则加成。只补空缺，不覆盖人工维护的词。
   */
  #seedKeywords(tools_, opts = {}) {
    try {
      const file = this.p('registry', 'policy', 'keywords.json')
      const cur = readJsonSync(file) ?? {}
      // 词表算法升级时全量重刷：早期自举把 "a/and/return/its" 这类英文虚词也算进关键词，
      // 导致随便一句中文提问都能同时命中几十个工具（rule_match 恒真、规则加成失效）。
      const force = opts.force === true || cur._seeded !== 3
      const kw = force ? {} : { ...(cur.keywords ?? {}) }
      const STOP = new Set(('a an the and or to of in on for with by is are be its it this that you your use used using ' +
        'tool tools call calls run runs when which from as at if then than so do does not no can will all any return returns ' +
        'stdout stderr string number bool value values one two also may must should has have was were been into over out up ' +
        'down via per each other more less max min ids file files path paths text data new old get set add list thing things ' +
        'given based about after before while same such very just only own done make makes made take takes ' +
        // 通用命名段：mcp__craft__core_xxx 这类命名空间里全是 core/main/api，会把路径里的 core.js 当命中
        'core main base common util utils api app lib src bin test tests doc docs index default config client server ' +
        'item items object objects type types mode node page part parts args options params param title ' +
        'service services system env version info handle handler').split(/\s+/))
      const STOP_CN = new Set(['可以', '用于', '需要', '返回', '结果', '内容', '参数', '工具', '调用', '执行', '输入', '输出',
        '支持', '指定', '以及', '或者', '如果', '然后', '其中', '进行', '完成', '使用', '相关', '信息', '数据', '文件',
        '路径', '名称', '描述', '时候', '可以', '这个', '那个', '一个', '我们', '你们', '他们', '什么', '怎么', '如何',
        '以及', '并且', '但是', '因为', '所以', '通过', '根据', '按照', '当前', '默认', '是否', '需要', '可能'])
      const bigramsOf = (s) => {
        const t = String(s ?? '').replace(/[^\u4e00-\u9fa5A-Za-z0-9]+/g, ' ').trim()
        const out = new Set()
        for (const chunk of t.split(/\s+/)) {
          if (!chunk) continue
          if (/^[A-Za-z0-9]+$/.test(chunk)) {
            const w = chunk.toLowerCase()
            if (w.length >= 2 && !STOP.has(w)) out.add(w)
            continue
          }
          for (let i = 0; i + 2 <= chunk.length; i++) {
            const g = chunk.slice(i, i + 2)
            if (!STOP_CN.has(g)) out.add(g)
          }
        }
        return [...out]
      }
      let added = 0
      for (const t of tools_) {
        if (!force && Array.isArray(kw[t.name]) && kw[t.name].length) continue
        // 工具名去掉 mcp__ 命名空间再切词：mcp__wincu__windows_computer_use_click → wincu/windows/computer/click
        const bare = String(t.name ?? '').replace(/^mcp_+/, '').replace(/^[a-z0-9]+__/i, '')
        const fromName = bare.split(/[_-]+/).map((x) => x.toLowerCase())
          .filter((x) => x.length >= 2 && !STOP.has(x) && !/^\d+$/.test(x))
        // 工具名是唯一标识，权重最高：全部保留；描述词只补 4 个，避免把描述里的通用词带进来
        const fromDesc = bigramsOf(t.desc_short).slice(0, 4)
        const words = [...new Set([...fromName, ...fromDesc])].slice(0, 10)
        if (words.length) { kw[t.name] = words; added += 1 }
      }
      if (added || force) writeJsonSync(file, { _seeded: 3, keywords: kw, aliases: cur.aliases ?? {}, _manual: cur._manual ?? {}, _manualAliases: cur._manualAliases ?? {} })
      return added
    } catch { return 0 }
  }

  #normalizeCard(raw) {
    if (!raw || typeof raw !== 'object') return null
    // 判源迁移（P0-1）：旧卡（无 source_origin 标记）里有一批宿主机 agent 层工具被标成
    // plugin，这里按已知名单在**加载期**纠正成 builtin，让高危闸门立刻生效，不必等重发现。
    // 新发现流程写的卡带 source_origin='discovery_diff'，跳过本迁移 —— 判源以宿主视图为准。
    const rawSource = SOURCES.includes(raw.source) ? raw.source : 'plugin'
    const migratedBuiltin = raw.source_origin !== 'discovery_diff'
      && rawSource === 'plugin'
      && HOST_AGENT_TOOL_HINT.has(String(raw.name ?? ''))
    const card = {
      tool_id: String(raw.tool_id ?? raw.toolId ?? raw.name ?? ''),
      name: String(raw.name ?? ''),
      desc_short: String(raw.desc_short ?? raw.descShort ?? ''),
      desc_full: raw.desc_full ?? raw.descFull ?? null,
      source: migratedBuiltin ? 'builtin' : rawSource,
      pinned: raw.pinned === true,
      enabled: raw.enabled !== false,
      risk_level: Math.max(0, Math.min(100, Number(raw.risk_level ?? raw.riskLevel) || 0)),
      use_count_30d: Math.max(0, Number(raw.use_count_30d ?? raw.useCount30d) || 0),
      hit_count_30d: Math.max(0, Number(raw.hit_count_30d ?? raw.hitCount30d) || 0),
      token_cost: Math.max(0, Number(raw.token_cost ?? raw.tokenCost) || 0),
      status: [STATUS.ACTIVE, STATUS.OBSERVE, STATUS.DISABLED].includes(raw.status) ? raw.status : STATUS.OBSERVE,
      probe_rank: raw.probe_rank ?? raw.probeRank ?? null,
      hash: raw.hash ?? null,
      parameters: raw.parameters ?? null,
      // 高危 pinned 延迟生效（SPEC §6.11 CO-R-02）
      pin_confirmed_at: raw.pin_confirmed_at ?? raw.pinConfirmedAt ?? null,
      pin_last_review: raw.pin_last_review ?? raw.pinLastReview ?? null,
    }
    if (!card.tool_id || !card.name) return null
    // 高危定级：命中六类能力之一 → 强制 ≥70（fail-safe 就高）
    const risk = classifyRisk(card, { riskHigh: RISK_HIGH })
    if (risk.forced && card.risk_level < risk.riskLevel) {
      card.risk_level = risk.riskLevel
      card.risk_reasons = risk.reasons
    }
    // 显式封顶：只用于宿主内置工具（read/glob/pwsh…）这类"本来就在默认工具面"的卡，
    // 让能力词命中不至于把它们永久挡在高危闸门外。cap 为 null/undefined 时不封顶。
    //
    // P0-3：宿主内置工具的 cap **按当前 cfg 现算**，不再信任盘上的 risk_cap ——
    // 盘值可能是旧逻辑写的（实盘 28 张 builtin 卡全是 40，那是"可变类硬压 40"时代的残余），
    // 信任它会让 cfg 改了也不生效，pwsh 命中关键词算出 70 又被 40 截回去，等于白改。
    // 盘值只在 cfg 缺键时兜底。
    const caps = this.cfg?.screen?.builtinRiskCap ?? {}
    const readCap = Number.isFinite(Number(caps.readonly)) ? Number(caps.readonly) : 0
    const mutCap = Number.isFinite(Number(caps.mutating)) ? Number(caps.mutating) : 70
    let cap = raw.risk_cap ?? raw.riskCap
    if (HOST_READONLY_TOOLS.has(card.name)) cap = readCap
    else if (HOST_MUTATING_TOOLS.has(card.name)) {
      cap = mutCap
      // 已知可变工具保底高危（与发现期同一条口径）：描述换了措辞也不该漏判。
      const floor = Math.min(RISK_HIGH, mutCap)
      if (card.risk_level < floor) {
        card.risk_level = floor
        card.risk_reasons = [...new Set([...(card.risk_reasons ?? []), 'host_mutating_floor'])]
      }
    }
    if (cap !== null && cap !== undefined && Number.isFinite(Number(cap))) {
      card.risk_cap = Math.max(0, Math.min(100, Number(cap)))
      if (card.risk_level > card.risk_cap) card.risk_level = card.risk_cap
    }
    card.hash = card.hash ?? hashText(cardHashInput(card))
    return card
  }

  // ── 策略 ───────────────────────────────────────────────────────────────────
  async loadPolicy() {
    const pins = readJsonSync(this.p('registry', 'policy', 'pins.json')) ?? { pins: [] }
    const disable = readJsonSync(this.p('registry', 'policy', 'disable.json')) ?? { disabled: [] }
    const kw = readJsonSync(this.p('registry', 'policy', 'keywords.json')) ?? { keywords: {}, aliases: {} }
    // 人工词表优先：`_manual` 由人工/运维维护，`#seedKeywords` 全量重刷时不会覆盖它，
    // 合并时按工具名逐条覆盖 seed 结果。此前 _seeded 变更即全量重刷，
    // 把人工调过的关键词一起冲掉（实盘出现过 pwsh 词条被重置）。
    const manual = kw._manual && typeof kw._manual === 'object' ? kw._manual : {}
    // L2-2.2 自动学习词表：`_auto` 是"命中回写"的产物，与 seed 结果按工具名并集合并；
    // 人工 `_manual` 仍最后覆盖，任何自动学习都不得改掉人工调过的词条。
    const auto = kw._auto && typeof kw._auto === 'object' ? kw._auto : {}
    const merged = {}
    for (const src of [kw.keywords ?? {}, auto]) {
      for (const [name, terms] of Object.entries(src)) {
        if (!Array.isArray(terms)) continue
        merged[name] = [...new Set([...(merged[name] ?? []), ...terms])]
      }
    }
    this.policy = {
      pins: Array.isArray(pins.pins) ? pins.pins : [],
      disabled: Array.isArray(disable.disabled) ? disable.disabled : [],
      keywords: { ...merged, ...manual },
      aliases: { ...(kw.aliases ?? {}), ...(kw._manualAliases ?? {}) },
      manualKeywords: manual,
      autoKeywords: auto,
    }
  }

  /**
   * 读磁盘规则包，**只登记为候选**，不直接生效。
   *
   * 候选是否生效由 `#verifyRulePackReload()` 决定（AV-04 两步校验）。
   * 这样「拒绝重载」时 `this.rulePack` 保持上一个已验证版本不动，
   * 不会把运维自定义的词表丢掉（SPEC §6.10.8「保留旧规则版本」）。
   */
  async loadRulePack() {
    const file = this.p('registry', 'policy', 'fastpath.json')
    // 文件**存在**即登记为候选，即使内容非法也交给 AV-04 判定（不能在这里静默回落内置包，
    // 否则磁盘规则包被篡改/损坏时 `reload.ok` 仍为 true，两步校验形同虚设）。
    // 只有文件**缺失**才用随包交付的内置规则包作候选。
    const exists = existsSync(file)
    const disk = exists ? readJsonSync(file) : null
    this.rulePackFromDisk = exists
    this.rulePackCandidate = exists ? (disk ?? {}) : DEFAULT_RULE_PACK
    this.rulePackFile = file
  }

  /**
   * 经写链路改规则包后**同步**触发 AV-04 两步校验（裁定 TR-07）。
   *
   * 触发点只有两个：`init()`（冷启动）与本方法（`tr:apply` 的 `fastpath_reload` 动作）。
   * **不使用 fs.watch** —— 宿主进程里挂 watcher 会带来清理时序问题，超出 SPEC 要求。
   *
   * @returns {Promise<{ok:boolean, reason?:string, p1?:boolean, sha256?:string, total?:number, registered?:boolean, source?:string}>}
   */
  async reloadRulePack() {
    await this.loadRulePack()
    return this.#verifyRulePackReload()
  }

  // ── 索引 ───────────────────────────────────────────────────────────────────
  /** 重建索引（派生数据，可随时从注册表重建）。 */
  async reindex() {
    const db = this.db
    const ins = db.prepare(`INSERT INTO tool(
      tool_id,name,source,desc_short,pinned,enabled,risk_level,use_count_30d,hit_count_30d,
      token_cost,status,probe_rank,hash,vec) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(tool_id) DO UPDATE SET
        name=excluded.name, source=excluded.source, desc_short=excluded.desc_short,
        pinned=excluded.pinned, enabled=excluded.enabled, risk_level=excluded.risk_level,
        use_count_30d=excluded.use_count_30d, hit_count_30d=excluded.hit_count_30d,
        token_cost=excluded.token_cost, status=excluded.status, probe_rank=excluded.probe_rank,
        hash=excluded.hash, vec=excluded.vec`)
    const del = db.prepare('DELETE FROM tool WHERE tool_id = ?')
    // 向量先全部算完再开事务：`embedOne()` 是 async（侧车档位要走子进程往返，单次可能
    // 几百毫秒 × 两百多张卡），把它留在事务里会让写锁横跨整个嵌入往返窗口，且一旦
    // 中途抛错，索引已经删了一半卡。
    //
    // 裁定 TR-08 的坑仍在：必须 await，早期同步取值拿到 Promise，`normalize(Promise)`
    // 产出长度 0 的空向量，索引 BLOB 为空、cosine 恒 0、候选全卡在 0.40 阈值下。
    const planned = []
    for (const card of this.cards.values()) {
      const text = `${card.name} ${card.desc_short}`
      const vec = await this.embedder.embedOne(text)
      card.vec = vec ? normalize(vec) : null
      planned.push(card)
    }
    // 写阶段原子化：删-插-清孤儿三步要么全成、要么全回滚，不留「一部分卡在、一部分卡没了」
    // 的半成品索引（检索命中率莫名下跌，而 reindex 又「看起来成功了」）。
    // 用 SAVEPOINT 而非 BEGIN：SAVEPOINT 在已有外层事务时也合法，BEGIN 嵌套会抛
    // "cannot start a transaction within a transaction"。
    let savepoint = false
    try {
      db.exec('SAVEPOINT reindex_tool')
      savepoint = true
    } catch (e) {
      // 开不出保存点（只读库等）→ 退回非原子路径，可用性与修复前一致
      this.log?.warn?.('[dsh-suite-toolrouter] reindex 无法开启事务，降级为非原子重建', e?.message)
    }
    try {
      const seen = new Set()
      for (const card of planned) {
        seen.add(card.tool_id)
        ins.run(
          card.tool_id, card.name, card.source, card.desc_short,
          card.pinned ? 1 : 0, card.enabled ? 1 : 0, card.risk_level,
          card.use_count_30d, card.hit_count_30d, card.token_cost,
          card.status, card.probe_rank, card.hash,
          card.vec ? vecToBlob(card.vec) : null,
        )
      }
      for (const row of db.prepare('SELECT tool_id FROM tool').all()) {
        if (!seen.has(String(row.tool_id))) del.run(String(row.tool_id))
      }
      if (savepoint) db.exec('RELEASE reindex_tool')
    } catch (err) {
      if (savepoint) {
        try {
          db.exec('ROLLBACK TO reindex_tool')
          db.exec('RELEASE reindex_tool')
        } catch {
          /* 回滚本身失败：异常仍按原语义上抛 */
        }
      }
      throw err
    }
    metaSet(db, 'reindexed_at', String(this.now()))
    metaSet(db, 'tool_count', String(this.cards.size))
    return { rows: this.cards.size }
  }

  /** 从索引读回全卡（含向量）—— 证明「重建后条目一致」用。 */
  readIndexRows() {
    return this.db.prepare('SELECT * FROM tool ORDER BY tool_id').all().map((r) => ({
      ...r,
      vec: blobToVec(r.vec),
    }))
  }

  vacuum() {
    return vacuum(this.db)
  }

  // ── 工具索引视图 ───────────────────────────────────────────────────────────
  /** 供快答轻任务唯一定位用的索引（SPEC §6.10.3 轻任务特征②）。 */
  toolIndex() {
    const out = []
    for (const c of this.cards.values()) {
      out.push({
        toolId: c.tool_id,
        name: c.name,
        aliases: this.policy.aliases ? Object.keys(this.policy.aliases).filter((a) => this.policy.aliases[a] === c.name) : [],
        enabled: c.enabled,
        status: c.status,
        riskLevel: c.risk_level,
      })
    }
    return out
  }

  /** 生效的 pinned 名单（高危 pinned 需延迟生效 + 复核未逾期）。 */
  effectivePinned() {
    const names = new Set(this.policy.pins ?? [])
    const out = []
    const now = this.now()
    for (const c of this.cards.values()) {
      if (c.pinned !== true && !names.has(c.name)) continue
      if (c.enabled === false || c.status === STATUS.DISABLED) continue
      if (c.risk_level >= RISK_HIGH) {
        if (!c.pin_confirmed_at) continue
        if (!pinEffective(c.pin_confirmed_at, now, { delayH: this.cfg.highRisk?.pinEffectDelayH ?? 24 }).effective) continue
        if (pinRecheckDue(c.pin_last_review ?? c.pin_confirmed_at, now, { recheckDays: this.cfg.highRisk?.pinRecheckDays ?? 30 }).due) continue
      }
      out.push(c.name)
    }
    return out.sort(cmpName).slice(0, this.cfg.screen?.pinnedMax ?? 4)
  }

  /** 全量基线 token（直通判据用）。 */
  baselineTokens() {
    let total = 0
    for (const c of this.cards.values()) {
      if (c.enabled === false || c.status === STATUS.DISABLED) continue
      total += c.token_cost > 0 ? c.token_cost : serializeToolSet([c]).tokens
    }
    return total
  }

  activeToolCount() {
    let n = 0
    for (const c of this.cards.values()) {
      if (c.enabled === false || c.status === STATUS.DISABLED) continue
      n += 1
    }
    return n
  }

  recomputePassThrough() {
    const baseline = this.baselineTokens()
    const active = this.activeToolCount()
    // 裁定 TR-10：运维手动关闭优先于阈值判据。
    //
    // 缺口来源：`tr:apply` 的 `pass_through_toggle` 动作会把 `passThrough.auto` 写进
    // config.json（api.js:369-374），但此前全仓没有任何读取点——运维关掉直通后，
    // 阈值判据（基线 ≤1500 token 或工具 ≤10 个）仍会把插件拉回直通态，
    // 是一次「写了不生效」的可观测不一致。
    //
    // 口径：auto === false 时强制 enter=false（reason 记 auto_disabled），
    // 不再走 passThroughEnter 的阈值分支；auto 缺省或 true 时行为不变。
    if (this.cfg.passThrough?.auto === false) {
      this.passThroughState = {
        ...this.passThroughState,
        baselineTokens: baseline,
        activeTools: active,
        enter: { enter: false, reason: 'auto_disabled', baselineTokens: baseline, activeTools: active },
      }
      return this.passThroughState
    }
    const enter = passThroughEnter(baseline, active, {
      tokenThreshold: this.cfg.passThrough?.tokenThreshold ?? 1500,
      toolCountMax: this.cfg.passThrough?.toolCountMax ?? 10,
    })
    this.passThroughState = { ...this.passThroughState, baselineTokens: baseline, activeTools: active, enter }
    return this.passThroughState
  }

  // ── 会话与轮次状态 ─────────────────────────────────────────────────────────
  sessionState(sessionId) {
    let st = this.sessions.get(sessionId)
    if (!st) {
      st = newSessionState(sessionId, RULE_VERSION, this.cfg.fastpath?.sessionStateTtlDays ?? 7)
      st.lastLane = 'full'
      this.sessions.set(sessionId, st)
    }
    return st
  }

  turnStateOf(sessionId) {
    let st = this.turnState.get(sessionId)
    if (!st) {
      st = {
        sticky: newStickyState(),
        suggestion: null,
        miss: newMissState(),
        degrade: newDegradeState(),
        hrConfirm: { entries: [], cap: this.cfg.highRisk?.confirmCachePerSession ?? 16 },
        lastSupplemented: false,
        prevQuestion: null,
        prevFinalSet: [],
        rescreenCallsThisTurn: 0,
        hrPinAudited: new Set(),
        // L1-1.2 失败学习：模型请求过但没注入的工具名（最近 N 条，按时间新→旧）。
        learned: [],
      }
      this.turnState.set(sessionId, st)
    }
    return st
  }

  onSessionStart({ sessionId, source }) {
    const st = newSessionState(sessionId, RULE_VERSION, this.cfg.fastpath?.sessionStateTtlDays ?? 7)
    st.lastLane = 'full'
    this.sessions.set(sessionId, st)
    // 新会话：冷却清零、粘性/建议缓存清零（SPEC §3.2.5 / §6.10.7）
    this.turnState.delete(sessionId)
    return { sessionId, source }
  }

  nextTurnId() {
    this.turnSeq += 1
    return `tr${this.turnSeq}`
  }

  // ── 快答判定（SPEC §6.10） ─────────────────────────────────────────────────
  /**
   * @returns {Promise<{lane:string, judged:object|null, reason:string}>}
   */
  async judge({ text, sessionId }) {
    const st = this.sessionState(sessionId)
    const ts = this.turnStateOf(sessionId)
    if (this.cfg.fastpath?.enabled !== true) {
      return { lane: LANE.FULL, judged: null, reason: 'fastpath_disabled' }
    }
    const input = {
      text,
      sessionId,
      inCooldown: (st.cooldownLeft ?? 0) > 0,
      hasActiveSubtask: false,
      // P1：补注入只在"问题仍相关"时阻断快答。旧实现无条件阻断，导致
      // "复杂任务（补注入）→ 用户道谢"这种序列被迫生成整段工具清单。
      prevSupplement: this.#suppRelated(ts, text),
      prevWasLight: st.lastLane === LANE.CHAT || st.lastLane === LANE.LIGHT_TOOL,
      judgeError: this.breaker.tripped === true,
      toolIndex: this.toolIndex(),
    }
    // judgeWithTimeout 内部已 record 熔断计数，这里不得重复计数（否则熔断阈值翻倍）
    const judged = await judgeWithTimeout(input, this.rulePack, {
      hardTimeoutMs: this.cfg.fastpath?.judgeHardTimeoutMs ?? 80,
      breaker: this.breaker,
      maxChars: this.cfg.fastpath?.maxChars ?? 50,
      lightTool: this.cfg.fastpath?.lightTool !== false,
      highRiskBlock: this.cfg.fastpath?.highRiskBlock !== false,
      riskHighThreshold: RISK_HIGH,
    })
    if (!judged || judged.timedOut === true) {
      return { lane: LANE.FULL, judged: judged ?? null, reason: judged?.reason ?? 'judge_timeout' }
    }
    return { lane: judged.lane, judged, reason: judged.reason }
  }

  /**
   * 补注入是否仍然"相关"（P1）。
   *
   * 相关 → 保持保守：本轮不走快答、不做问题沿用/粘性（因为上轮候选集被证明是错的，
   * 直接复用会把错误固化）。不相关（问候、换话题）→ 放行，省掉整段工具 token。
   *
   * 判定失败一律返回 true：保守优先，宁可多花一次工具段也不让该补的工具再次漏掉。
   */
  #suppRelated(ts, question) {
    if (ts.lastSupplemented !== true) return false
    try {
      const scope = this.cfg.screen?.supplementScope ?? {}
      const keywords = [...(ts.lastSupplementedNames ?? []), ...(ts.learned ?? [])]
      const r = supplementScope(ts.prevQuestion, question, true, {
        enabled: scope.enabled !== false,
        sim: scope.sim ?? 0.6,
        keywordHit: scope.keywordHit !== false,
        keywords,
      })
      this.lastSupplementScope = r
      return r.block === true
    } catch {
      return true
    }
  }

  /** 用户纠正逃逸（次轮含否定纠正特征且上一轮为轻量轮）。 */
  recordEscape(sessionId, escapeType) {
    const st = this.sessionState(sessionId)
    const next = enterCooldown(st, escapeType, this.cfg.fastpath?.cooldownTurns ?? 3)
    this.sessions.set(sessionId, { ...next, lastLane: st.lastLane })
    this.usageSignals.set(`escape:${escapeType}`, { n: (this.usageSignals.get(`escape:${escapeType}`)?.n ?? 0) + 1, ts: this.now() })
    return next
  }

  // ── 筛选主链路（SPEC §6.1 固定顺序） ──────────────────────────────────────
  /**
   * @param {object} p
   * @param {string} p.question
   * @param {string} p.sessionId
   * @param {string} [p.turnId]
   * @param {'main'|'sub'} [p.agentRole]
   * @param {boolean} [p.lastTurnSupplemented]
   * @param {boolean} [p.coexist] 合装（与记忆插件同装）时复筛限额收紧
   * @param {boolean} [p.lastTurnNoSupplement] 上轮无补注入（问题沿用/粘性的前置条件）
   * @returns {Promise<object>} 筛选结果（供 ctx 装配与决策日志）
   */
  async screen(p) {
    const started = this.monotonic()
    const ts = this.turnStateOf(p.sessionId)
    const max = p.agentRole === 'sub' ? SUB_MAX : (this.cfg.screen?.finalMaxMain ?? 8)
    const deadline = started + (this.cfg.timeouts?.chainTotalMs ?? 1500)
    const turnId = p.turnId ?? this.nextTurnId()
    // 单轮复筛配额按 turnId 归零：生产路径原来只在写决策日志时复位，
    // 一旦某轮没走决策日志（或外部直接调用 screen），计数会跨轮累计把额度吃光。
    // 首次调用（lastTurnId 未设置）不动计数，保留调用方显式预置的"本轮已用 N 次"。
    if (ts.lastTurnId && ts.lastTurnId !== turnId) {
      ts.rescreenCallsThisTurn = 0
    }
    ts.lastTurnId = turnId
    // L2-2.2：记下当轮问题，供 noteUse（工具真被调用）时做词表学习
    this.lastQuestion = p.question
    // 补注入标记（P1）：调用方显式传 `lastTurnSupplemented:true` 时保持旧语义（无条件阻断）；
    // 传 `supplementRelated:true` 时按"问题是否仍相关"收窄；都不传时回落到轮次状态。
    const rawSupplement = p.lastTurnSupplemented ?? ts.lastSupplemented === true
    const lastSupplemented = !rawSupplement
      ? false
      : (p.supplementRelated === true ? this.#suppRelated(ts, p.question) : true)
    const noSupplement = p.lastTurnNoSupplement ?? !lastSupplemented

    // ── 直通模式（SPEC §6.8） ──
    if (this.passThroughState.enter?.enter === true) {
      const cards = this.activeCards()
      const ser = serializeToolSet(cards)
      return {
        passThrough: true,
        lane: 'pass_through',
        turnId,
        agent: p.agentRole === 'sub' ? 'sub' : 'main',
        pinned: this.effectivePinned(),
        candidates: [],
        finalSet: ser.names,
        filtered: [],
        rescreen: { called: false },
        sticky: { mode: STICKY_MODE.UPDATED, jaccard: 0 },
        budgetUsed: ser.tokens,
        budgetCap: this.cfg.passThrough?.budget ?? BUDGETS.passThrough,
        missRecovery: { local_rescreen: 0, neighbor: 0, catalog: false },
        cards,
        json: ser.json,
        highRisk: cards.filter((c) => c.risk_level >= RISK_HIGH).map((c) => c.name),
        quotaFallback: false,
        degrade: { level: DEGRADE_LEVEL.LOCAL, timeout_flag: false, degraded_flag: false },
        notInCandidates: [],
        opIds: [],
        ms: this.monotonic() - started,
      }
    }

    // ── 1. 问题沿用快判 ──
    const reuse = questionReuse(ts.prevQuestion, p.question, lastSupplemented, {
      shingleSim: this.cfg.screen?.questionReuse?.shingleSim ?? 0.85,
    })
    if (reuse.reuse && ts.prevFinalSet.length) {
      const cards = ts.prevFinalSet.map((n) => this.byName.get(n)).filter(Boolean)
      const ser = serializeToolSet(cards)
      ts.sticky = { ...ts.sticky, mode: STICKY_MODE.QUESTION_REUSE, jaccard: reuse.sim }
      return this.#result({
        p, turnId, agentRole: p.agentRole, lane: 'reuse', max,
        candidates: [], pinned: this.effectivePinned(), filtered: [], finalSet: ts.prevFinalSet,
        cards, ser, sticky: { mode: STICKY_MODE.QUESTION_REUSE, jaccard: reuse.sim },
        rescreen: { called: false }, miss: ts.miss,
        degrade: { level: DEGRADE_LEVEL.LOCAL, timeout_flag: false, degraded_flag: false },
        started, deadline, quotaFallback: false,
        lean: { tried: false, took: false, n: 0 },
      })
    }

    // ── 2. 规则快筛 + 3. 本地初筛 ──
    // 轻成集（P2）：快答判不出（无线索词 / 工具指向不明）时先跑一级本地重筛 ——
    // K 放到 24、阈值降到 0.30，纯本地零 API 成本。只有结果落在 1..maxFinal 条时
    // 才按"轻成集"注入这少量工具（且不调度复筛）；0 条或过多条退回原全链路。
    const leanCfg = this.cfg.screen?.lean ?? {}
    const leanTried = p.lean === true && leanCfg.enabled !== false
    const questionVec = await this.#questionVec(p.question)
    const sel = selectCandidates(
      { tools: this.activeCards(), questionVec, question: p.question, keywords: this.policy.keywords, aliases: this.policy.aliases, disabled: this.policy.disabled },
      {
        k: leanTried ? Math.max(leanCfg.k ?? 24, this.#effectiveK()) : this.#effectiveK(),
        sLocalMin: leanTried ? (leanCfg.sLocal ?? 0.3) : (this.cfg.screen?.sLocalMin ?? 0.4),
        highFreqMin: this.cfg.screen?.highFreqMin ?? 20,
        tierBonus: this.cfg.screen?.tierBonus ?? 0.1,
        ruleWeight: this.cfg.screen?.ruleMatchWeight ?? 0.25,
      },
    )
    const pinned = this.effectivePinned()
    const candidates = sel.candidates.filter((c) => !pinned.includes(c.name))
    const filtered = [...sel.filtered]

    // 建议缓存并入（SPEC §6.4 ⑥「建议集并入该轮候选参与打分」）
    //
    // 复筛的候选封闭性决定了 selected 必然 ⊆ 当轮 candidateIds，因此「不在候选里就 push、
    // 在候选里就 continue」会让建议缓存永远合不进任何东西（早前的实现在此漏并）。
    // 正确语义：已在候选里的要**标记 from_suggestion**（保留其打分结果），
    // 不在候选里的（问题变化导致初筛落榜）才作为新候选并入。
    if (ts.suggestion) {
      const app = suggestionApplicable(ts.suggestion, p.question, {
        suggestionMinSim: this.cfg.rescreen?.suggestionMinSim ?? 0.5,
      })
      if (app.apply) {
        for (const id of ts.suggestion.selected ?? []) {
          const card = this.cards.get(id)
          if (!card) continue
          const existing = candidates.find((c) => c.tool_id === id)
          if (existing) {
            existing.from_suggestion = true
            continue
          }
          const vec = card.vec && questionVec ? cosine(questionVec, card.vec) : 0
          candidates.push({
            tool_id: card.tool_id, name: card.name,
            score: Math.round(scoreTool({ vec, ruleMatch: false, tierBonus: 0 }) * 1e6) / 1e6,
            rule_match: false, tier_bonus: 0, vec: Math.round(vec * 1e6) / 1e6,
            from_suggestion: true,
          })
        }
      }
    }

    // ── 建议缓存之后：失败学习并入（L1-1.2） ──
    //
    // 模型曾点名却因收窄没注入到的工具，记在 ts.learned。若不处理，同一会话里
    // 同一个工具会在"没注入 → 再点 → 再没注入"之间反复漏掉，只能靠三级 miss 兜底救一次。
    // 这里把它们直接并回候选池：受 maxLearned 限额、跳过高危（高危必须走确认闸门）、
    // 跳过停用/观察态，并按 ruleMatch=true 给基础分，保证能进成集排序。
    const learnedMax = this.cfg.screen?.maxLearned ?? 3
    const learnedTtlMs = Math.max(0, Number(this.cfg.screen?.learnedTtlHours ?? 48) || 0) * 3600_000
    if (learnedMax > 0 && ts.learned?.length) {
      const nowMs = this.now()
      let used = 0
      for (const name of ts.learned) {
        if (used >= learnedMax) break
        // F5 时效：有记录时间且已过期 → 跳过（无记录时间的旧状态按不过期处理，避免误伤）
        if (learnedTtlMs > 0) {
          const at = Number(ts.learnedAt?.[name] ?? 0)
          if (at > 0 && nowMs - at > learnedTtlMs) continue
        }
        const card = this.byName.get(name)
        if (!card) continue
        if (card.status && card.status !== 'active') continue
        if (card.risk_level >= RISK_HIGH) continue
        if (pinned.includes(name)) continue
        if (candidates.some((c) => c.name === name)) continue
        const vec = card.vec && questionVec ? cosine(questionVec, card.vec) : 0
        candidates.push({
          tool_id: card.tool_id, name: card.name,
          score: Math.round(scoreTool({ vec, ruleMatch: true, tierBonus: 0 }) * 1e6) / 1e6,
          rule_match: true, tier_bonus: 0, vec: Math.round(vec * 1e6) / 1e6,
          from_learned: true,
        })
        used += 1
      }
    }

    // ── 3.5 预测预取（L3，只读） ──
    // 只重排候选顺序供下一轮预热，不增删成员、不参与注入决定；出错也不影响本轮结果。
    try {
      ts.prefetch = buildPrefetch({
        question: p.question,
        candidates,
        cards: this.byName,
        limit: this.cfg.screen?.prefetch?.limit ?? 6,
      })
      this.lastPrefetch = ts.prefetch
    } catch {
      ts.prefetch = null
    }

    // ── 4. 粘性判定（置于复筛之前） ──
    const namesNow = [...pinned, ...candidates.map((c) => c.name)].sort(cmpName)
    const stick = stickyKeep(namesNow, ts.prevFinalSet, lastSupplemented, {
      jaccardKeep: this.cfg.sticky?.jaccardKeep ?? 0.75,
    })
    void noSupplement

    // ── 5. 成集 ──
    // 轻成集（P2）：本地重筛只给出 1..maxFinal 条时，就按这个宽度注入，不为了"凑满 8 条"
    // 去扩大候选 —— 入口已经证明这是个小问题。条数过多说明问题不简单，退回原宽度。
    const leanMax = leanCfg.maxFinal ?? 2
    const leanN = candidates.length + pinned.length
    const leanTook = leanTried && leanN >= 1 && leanN <= leanMax
    const effectiveMax = leanTook ? Math.min(max, leanMax) : max
    this.lastLean = { tried: leanTried, took: leanTook, n: leanN, at: this.now() }
    const set = buildFinalSet({ candidates, pinned, max: effectiveMax })
    for (const d of set.dropped) {
      filtered.push({ tool_id: this.byName.get(d.name)?.tool_id ?? d.name, name: d.name, reason: d.reason })
    }
    const finalNames = set.finalSet
    // 预算截断需要「相关度」与「pinned 身份」：pinned 可能来自 policy/pins.json 而非卡片字段，
    // 因此这里统一在传给 truncateToolSegment 的卡上标注 __score 与 __pinned（不改写注册表）。
    const scoreOf = new Map(candidates.map((c) => [c.name, c.score]))
    const pinnedSet = new Set(pinned)
    const cards = finalNames
      .map((n) => this.byName.get(n))
      .filter(Boolean)
      .map((c) => ({ ...c, __score: scoreOf.get(c.name) ?? 0, __pinned: pinnedSet.has(c.name) }))

    // ── 6. 预算截断 ──
    const seg = truncateToolSegment(cards, this.cfg.budgets?.toolsSegment ?? BUDGETS.toolsSegment)
    for (const t of seg.truncated) {
      filtered.push({ tool_id: this.byName.get(t.name)?.tool_id ?? t.name, name: t.name, reason: FILTER_REASON.BUDGET_TRUNCATED })
    }
    const finalSet = seg.kept.map((c) => c.name).sort(cmpName)

    // ── 7. 复筛调度（异步、不回写当轮、下一轮生效） ──
    const candidateIds = candidates.map((c) => c.tool_id)
    const withPinned = candidates.length + pinned.length
    const rescreen = { called: false, async: true, applied_turn: null, tokens_in: 0, tokens_out: 0, confidence: null }
    let quotaFallback = false
    const coexist = p.coexist === true
    const callCap = coexist
      ? (this.cfg.rescreen?.callsPerTurnCoexist ?? LIMITS.rescreenCallsPerTurnCoexist)
      : (this.cfg.rescreen?.callsPerTurn ?? LIMITS.rescreenCallsPerTurn)

    if (stick.keep) {
      ts.sticky = { ...ts.sticky, mode: STICKY_MODE.SET_REUSE, jaccard: stick.jaccard }
    } else {
      ts.sticky = { ...ts.sticky, mode: STICKY_MODE.UPDATED, jaccard: stick.jaccard }
      // 复筛触发条件（2026-12-10 修正）：
      // 旧口径 `withPinned > skipRescreenAt(8)` 让"候选为空/很少"时永不请模型，
      // 而中文口语正是靠这条路径才救得回来的 —— 复筛被锁在门外，模型通道形同虚设。
      // 新口径：候选多到需要精选（>skipRescreenAt）要筛；候选为空或少（口语问句、
      // 词表没命中）也要筛，否则该轮等于没路由。两种情况都受单轮配额与预算闸门约束。
      const needPick = withPinned > (this.cfg.screen?.skipRescreenAt ?? 8)
      const needRecall = withPinned <= 1 && this.activeToolCount() > 0
      // 轻成集命中时不调度复筛：本地已经明确"就这么几条"，再花一次模型调用没有增量。
      if (!leanTook && (needPick || needRecall)) {
        if (ts.rescreenCallsThisTurn >= callCap) {
          quotaFallback = true
        } else if (this.rescreenFrozen === true) {
          quotaFallback = true
        } else {
          // 预算由通道层强制：月/日限额耗尽 → 转本地成集并记 quota_fallback
          const budget = this.budget.request('rescreen', {
            tokensIn: this.cfg.rescreen?.maxTokensIn ?? 1500,
            tokensOut: this.cfg.rescreen?.maxTokensOut ?? 300,
          })
          if (!budget.ok) {
            quotaFallback = true
            this.budgetExceeded = { code: budget.code, reason: budget.reason }
          } else {
            rescreen.called = true
            ts.rescreenCallsThisTurn += 1
            // 召回场景（候选空/极少）没有候选可"精排"，把活跃工具全表交给模型挑，
            // 否则 prompt 里没有可选项，模型再强也选不出来。
            const pool = candidates.length
              ? candidates.map((c) => ({ tool_id: c.tool_id, name: c.name }))
              : this.activeCards().slice(0, this.cfg.rescreen?.recallMax ?? 40)
                .map((c) => ({ tool_id: c.tool_id, name: c.name }))
            // 协议可切：`index` = 候选带序号、只回序号（默认，本地映射回 tool_id）；
            // `id` = 旧协议，模型复述完整 tool_id。两者共用同一份候选顺序。
            const protocol = this.cfg.rescreen?.protocol === 'id' ? 'id' : 'index'
            const prompt = protocol === 'index'
              ? buildRescreenPromptIndexed(p.question, pool.map((c) => {
                const card = this.cards.get(c.tool_id)
                return { tool_id: c.tool_id, name: c.name, desc_short: card?.desc_short ?? '' }
              }), pinned)
              : buildRescreenPrompt(p.question, pool.map((c) => {
                const card = this.cards.get(c.tool_id)
                return { tool_id: c.tool_id, name: c.name, desc_short: card?.desc_short ?? '' }
              }), pinned)
            this.#scheduleRescreen({
              turnId, sessionId: p.sessionId, prompt, question: p.question,
              candidateIds: pool.map((c) => c.tool_id), pinned, protocol,
            })
          }
        }
      }
    }

    const degrade = {
      level: rescreen.called ? DEGRADE_LEVEL.RESCREEN : DEGRADE_LEVEL.LOCAL,
      timeout_flag: this.monotonic() > deadline,
      degraded_flag: quotaFallback,
    }

    return this.#result({
      p, turnId, agentRole: p.agentRole, lane: 'full', max,
      candidates, pinned, filtered, finalSet,
      cards: seg.kept, ser: { json: seg.json, bytes: seg.bytes, tokens: seg.used },
      sticky: { mode: ts.sticky.mode, jaccard: ts.sticky.jaccard },
      rescreen, miss: ts.miss, degrade, started, deadline, quotaFallback,
      lean: { tried: leanTried, took: leanTook, n: leanN },
    })
  }

  #result(o) {
    const highRisk = o.finalSet.filter((n) => (this.byName.get(n)?.risk_level ?? 0) >= RISK_HIGH)
    return {
      passThrough: false,
      lane: o.lane,
      turnId: o.turnId,
      agent: o.agentRole === 'sub' ? 'sub' : 'main',
      pinned: o.pinned,
      candidates: o.candidates,
      finalSet: o.finalSet,
      filtered: o.filtered,
      rescreen: o.rescreen,
      sticky: o.sticky,
      budgetUsed: o.ser?.tokens ?? 0,
      budgetCap: o.max === SUB_MAX
        ? (this.cfg.budgets?.subAgentInject ?? BUDGETS.subAgentInject)
        : (this.cfg.budgets?.toolsSegment ?? BUDGETS.toolsSegment),
      missRecovery: {
        local_rescreen: o.miss?.level1_count ?? 0,
        neighbor: o.miss?.level2_count ?? 0,
        catalog: o.miss?.catalog_fallback === true,
      },
      cards: o.cards ?? [],
      json: o.ser?.json ?? '[]',
      highRisk,
      quotaFallback: o.quotaFallback === true,
      degrade: o.degrade,
      notInCandidates: o.notInCandidates ?? [],
      // 轻成集（P2）：tried=是否尝试本地重筛；took=是否真的按轻成集注入；n=本地结果条数
      lean: o.lean ?? { tried: false, took: false, n: 0 },
      opIds: [],
      ms: this.monotonic() - o.started,
    }
  }

  async #questionVec(question) {
    const v = await this.embedder.embedOne(question)
    return v ? normalize(v) : null
  }

  activeCards() {
    const out = []
    for (const c of this.cards.values()) {
      if (c.enabled === false || c.status === STATUS.DISABLED) continue
      out.push(c)
    }
    return out
  }

  // ── 复筛调度（异步、延迟一拍） ────────────────────────────────────────────
  #scheduleRescreen(job) {
    // 复筛为异步任务，不在注入关键路径；结果入建议缓存，下一轮生效。
    // 本实现不主动发起任何网络调用：真实线上复筛由宿主 llm 服务经 `rescreenProvider` 注入；
    // 未注入时按「模型不可用」降级处理（记 E_MODEL_DEGRADED 状态码 + 补偿行），不阻塞主对话。
    const provider = this.rescreenProvider
    const tokensIn = Math.min(this.cfg.rescreen?.maxTokensIn ?? 1500, estimateSafe(job.prompt))
    if (typeof provider !== 'function') {
      this.bumpDegrade('rescreen_no_provider')
      this.#appendRescreenLog({ turn_id: job.turnId, verdict: 'no_provider', tokens_in: 0, tokens_out: 0 })
      this.#scheduleCompensation(job.turnId, job.sessionId, {
        called: true, async: true, applied_turn: null, tokens_in: 0, tokens_out: 0,
        confidence: null, degraded: 'no_provider', state_code: 'E_MODEL_DEGRADED',
      })
      return
    }
    const started = this.monotonic()
    Promise.resolve()
      .then(() => provider(job.prompt, {
        connectMs: this.cfg.rescreen?.connectMs ?? 2000,
        generateMs: this.cfg.rescreen?.generateMs ?? 8000,
        signal: undefined,
      }))
      .then((out) => {
        const text = typeof out === 'string' ? out : JSON.stringify(out)
        const tokensOut = Math.min(this.cfg.rescreen?.maxTokensOut ?? 300, estimateSafe(text))
        const parsed = job.protocol === 'index'
          ? parseRescreenIndexed(out, {
            candidateIds: job.candidateIds,
            pinnedCount: job.pinned.length,
            finalMax: this.cfg.screen?.finalMaxMain ?? 8,
            confidenceFloor: this.cfg.rescreen?.confidenceFloor ?? 0.6,
          })
          : parseRescreen(out, {
            candidateIds: job.candidateIds,
            pinnedCount: job.pinned.length,
            finalMax: this.cfg.screen?.finalMaxMain ?? 8,
            confidenceFloor: this.cfg.rescreen?.confidenceFloor ?? 0.6,
          })
        // 超时或异常终止的调用按实际消耗计入预算（SPEC §6.12.1）
        this.budget.chargeConsumed('rescreen', tokensIn + tokensOut)
        if (!parsed.ok) {
          this.#illegalRescreen(job.turnId)
          this.#appendRescreenLog({ turn_id: job.turnId, verdict: 'illegal', reason: parsed.reason, raw: text.slice(0, 1200), ms: this.monotonic() - started })
          this.#scheduleCompensation(job.turnId, job.sessionId, {
            called: true, async: true, applied_turn: null, tokens_in: tokensIn, tokens_out: tokensOut,
            confidence: parsed.confidence, degraded: parsed.reason, state_code: 'E_MODEL_DEGRADED',
          })
          return
        }
        const ts = this.turnStateOf(job.sessionId)
        ts.suggestion = {
          question_sim_base: job.question,
          selected: parsed.selected,
          confidence: parsed.confidence,
          produced_turn: job.turnId,
          applied_turn: null,
        }
        this.illegalRescreenStreak = 0
        this.#appendRescreenLog({
          turn_id: job.turnId, verdict: 'ok', selected: parsed.selected, confidence: parsed.confidence,
          tokens_in: tokensIn, tokens_out: tokensOut, ms: this.monotonic() - started, empty_legal: parsed.emptyLegal,
        })
        this.#scheduleCompensation(job.turnId, job.sessionId, {
          called: true, async: true, applied_turn: null, tokens_in: tokensIn, tokens_out: tokensOut,
          confidence: parsed.confidence, empty_legal: parsed.emptyLegal,
        })
      })
      .catch((e) => {
        this.#appendRescreenLog({ turn_id: job.turnId, verdict: 'error', reason: String(e?.message ?? e) })
        this.#scheduleCompensation(job.turnId, job.sessionId, {
          called: true, async: true, applied_turn: null, tokens_in: tokensIn, tokens_out: 0,
          confidence: null, degraded: 'error', state_code: 'E_MODEL_DEGRADED',
        })
      })
  }

  /** 非法输出连续三轮即冻结复筛角色转本地层并生成治理待办（SPEC §6.4 ⑤）。 */
  #illegalRescreen(turnId) {
    this.illegalRescreenStreak = (this.illegalRescreenStreak ?? 0) + 1
    if (this.illegalRescreenStreak >= 3 && this.rescreenFrozen !== true) {
      this.rescreenFrozen = true
      this.todos.push({
        id: `todo-rescreen-frozen-${turnId}`,
        kind: 'rescreen_frozen',
        title: '复筛连续三轮非法输出，已冻结并转本地层',
        created_at: this.now(),
      })
    }
  }

  /** 人工解除复筛冻结（经治理待办确认后调用）。 */
  unfreezeRescreen() {
    this.rescreenFrozen = false
    this.illegalRescreenStreak = 0
    return { ok: true }
  }

  get todos() {
    if (!this._todos) this._todos = []
    return this._todos
  }

  #appendRescreenLog(row) {
    try {
      // `appendJsonl` 是异步接口；此处用同步落盘，保证补偿行与异步任务在同一 tick 内不丢
      appendJsonlSync(this.p('metrics', 'rescreen.jsonl'), { ts: this.now(), ...row })
    } catch (e) {
      this.log.warn?.('[dsh-suite-toolrouter] rescreen 日志写入失败', e?.message)
    }
  }

  #scheduleCompensation(turnId, sessionId, rescreen) {
    this.pending.set(turnId, { turnId, sessionId, rescreen, at: this.now() })
    // 补偿行只登记待写，不在异步完成时立即落盘：占位行在轮次结束时先落，
    // 补偿行随后追加 —— 保证「占位行 + 补偿行」成对出现且不改写原行（SPEC §3.2.2）。
    const ts = this.turnStateOf(sessionId)
    ts.pendingCompensation = { turnId, rescreen }
  }

  /**
   * 追加补偿行（异步复筛完成后调用）。**不改写原占位行**。
   * 若占位行尚未落盘，补偿行先登记，等 `flushTurnLog` 时成对落盘。
   */
  async flushCompensation(turnId, sessionId) {
    const comp = this.pending.get(turnId)
    if (!comp) return { written: 0, reason: 'no_pending' }
    const file = this.decisionLogFile(this.now())
    try {
      await appendJsonl(file, {
        turn_id: turnId,
        agent: 'main',
        ts: this.now(),
        compensation: true,
        rescreen: comp.rescreen,
      })
      this.pending.delete(turnId)
      return { written: 1, file }
    } catch (e) {
      this.log.warn?.('[dsh-suite-toolrouter] 补偿行写入失败', e?.message)
      return { written: 0, reason: String(e?.message ?? e) }
    }
  }

  /** 轮次结束时把占位行 + 补偿行一起落盘（SPEC §3.2.2）。 */
  async flushTurnLog(sessionId, turnId, baseRow) {
    const file = this.decisionLogFile(this.now())
    const rows = []
    const row = { ...baseRow, turn_id: turnId, ts: this.now() }
    rows.push(row)
    const comp = this.pending.get(turnId)
    if (comp) {
      rows.push({
        turn_id: turnId,
        agent: baseRow.agent ?? 'main',
        ts: this.now(),
        compensation: true,
        rescreen: comp.rescreen,
      })
      this.pending.delete(turnId)
    }
    let written = 0
    let dropped = 0
    for (const r of rows) {
      // 写前主动适配预算：旧实现只在 appendJsonl 抛 E_LINE_TOO_LONG 后抢救，
      // 而占位行的抢救是「事后补一行」——一旦抢救也失败，主行就彻底消失，
      // 只剩补偿行（实测 12-10 起 decisions 全字段行归零、只有 5 键补偿行）。
      // 现在先量字节：超限就按等级降级，保证结构性字段一定能落盘。
      let toWrite = r
      const bytes = this.#rowBytes(toWrite)
      if (bytes > MAX_LINE_BYTES) {
        toWrite = this.#fitRow(toWrite)
        this.bumpDegrade('line_fitted')
      }
      try {
        await appendJsonl(file, toWrite)
        written += 1
      } catch (e) {
        if (e?.code === 'E_LINE_TOO_LONG') {
          // 兜底线：连 #fitRow 之后仍超限，用最狠的骨架版再试一次。
          dropped += 1
          this.bumpDegrade('line_dropped')
          this.log.warn?.('[dsh-suite-toolrouter] 决策日志单行超 4000 字节，已降级骨架后重试', e?.bytes)
          try {
            await appendJsonl(file, this.#skeletonRow(toWrite))
            written += 1
            dropped -= 1
            this.bumpDegrade('line_skeleton')
          } catch { /* 骨架版也失败 → 保持 dropped */ }
        } else {
          this.log.warn?.('[dsh-suite-toolrouter] 决策日志写入失败', e?.message)
          this.bumpDegrade('line_write_failed')
        }
      }
    }
    // 轮次结束：滚动本轮状态到下一轮（问题沿用指纹 / 粘性 / 补注入标记 / 复筛计数归零）
    const ts = this.turnStateOf(sessionId)
    ts.prevQuestion = baseRow.question ?? ts.prevQuestion
    ts.prevFinalSet = baseRow.final_set ?? ts.prevFinalSet
    ts.lastSupplemented = baseRow.supplemented === true
    // P1：记下上轮补注入的具体工具名，下一轮做关键词兜底（补完立刻追问时仍保持保守）
    ts.lastSupplementedNames = Array.isArray(baseRow.supplemented_names)
      ? baseRow.supplemented_names.filter((n) => typeof n === 'string').slice(0, 8)
      : []
    // P0：档位命中矩阵（本轮真的调了几次工具）
    try {
      const lane = baseRow.fast_path?.lane ?? baseRow.lane ?? 'full'
      this.recordTier({ lane, toolCalls: Number(baseRow.tool_calls ?? 0) || 0 })
    } catch { /* 统计失败不影响主链路 */ }
    ts.rescreenCallsThisTurn = 0
    ts.notInCandidates = []
    ts.miss = newMissState()
    return { written, dropped, file }
  }

  decisionLogFile(nowMs = this.now()) {
    const d = new Date(nowMs)
    const ym = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
    return this.p('metrics', `decisions_${ym}.jsonl`)
  }

  /**
   * 整行超限时的抢救版：保留所有「结构性」字段，只把体积大且可重建的明细降级。
   *
   * 保留：turn_id / agent / session_id / ts / lane / query_digest / question(摘要) /
   *       final_set / restrict / rescreen / tool_calls / degrade / 各计数
   * 降级：candidates → {n, top5}；filtered → {n}；pinned/op_ids/high_risk → n
   *
   * 为什么这么切：日报与回放真正要用的是「选了哪些、为什么少、降级没降级」，
   * 候选榜前 5 名足够复盘；完整候选榜已在 rescreen 日志与 registry 里另有记录。
   */
  #slimRow(row) {
    const out = { ...row }
    const slimList = (v) => {
      if (Array.isArray(v)) return { n: v.length, top5: v.slice(0, 5) }
      if (v && typeof v === 'object') return { n: Object.keys(v).length }
      return v ?? null
    }
    out.candidates = slimList(row.candidates)
    out.filtered = slimList(row.filtered)
    out.final_set = row.final_set
    out.not_in_candidates = slimList(row.not_in_candidates)
    out.op_ids = slimList(row.op_ids)
    out.high_risk = slimList(row.high_risk)
    if (Array.isArray(row.pinned)) out.pinned = { n: row.pinned.length }
    if (Array.isArray(row.supplemented_names)) out.supplemented_names = row.supplemented_names.slice(0, 3)
    out.slimmed = true
    return out
  }

  /** 一行的 JSONL 字节数（含行尾换行，与 appendJsonl 口径一致）。 */
  #rowBytes(row) {
    try {
      return Buffer.byteLength(JSON.stringify(row) + '\n', 'utf8')
    } catch {
      return Number.POSITIVE_INFINITY
    }
  }

  /**
   * 按等级把行压进 MAX_LINE_BYTES。逐级降级，直到装得下：
   *   ①被 #slimRow 处理（候选榜只留前 5）→ ②final_set 也只留计数 → ③骨架。
   *
   * 与旧 #slimRow 的差别：这里**一定会返回装得下的行**，不是「试一次不行就算」。
   * 决策行是复盘与日报的唯一数据源，丢一行等于丢一轮的证据。
   */
  #fitRow(row) {
    const levels = [
      (r) => this.#slimRow(r),
      (r) => {
        const s = this.#slimRow(r)
        s.final_set = { n: (r.final_set ?? []).length, top10: (r.final_set ?? []).slice(0, 10) }
        return s
      },
      (r) => this.#skeletonRow(r),
    ]
    let cur = row
    for (const step of levels) {
      cur = step(cur)
      if (this.#rowBytes(cur) <= MAX_LINE_BYTES) return cur
    }
    return cur
  }

  /**
   * 最后一级：只保留「本轮走到哪一步」的骨架。
   * 字段选择依据 SPEC §3.2.3 的轻量标记行 —— 即使明细全丢，
   * turn_id / lane / final_set 计数 / restrict.mode / degrade 也足以回到日志里定位。
   */
  #skeletonRow(row) {
    return {
      turn_id: row.turn_id,
      agent: row.agent,
      session_id: row.session_id,
      ts: row.ts,
      lane: row.lane,
      query_digest: row.query_digest,
      question: typeof row.question === 'string' ? row.question.slice(0, 80) : null,
      question_bytes: row.question_bytes ?? null,
      question_ref: row.question_ref ?? null,
      final_set_n: Array.isArray(row.final_set) ? row.final_set.length : (row.final_set?.n ?? 0),
      final_set: Array.isArray(row.final_set)
        ? { n: row.final_set.length, top10: row.final_set.slice(0, 10) }
        : row.final_set,
      // E2：骨架抢救行也保留实测 schema 数，避免超长行降级后探针字段缺失。
      schema_count: Number.isFinite(row.schema_count) ? row.schema_count : 0,
      restrict: row.restrict ? { mode: row.restrict.mode, applied_n: (row.restrict.applied ?? []).length } : null,
      rescreen: row.rescreen?.called === true,
      tool_calls: row.tool_calls ?? 0,
      supplemented: row.supplemented === true,
      degrade: row.degrade ?? null,
      skeleton: true,
    }
  }

  // ── §6.6 三级误筛兜底 ─────────────────────────────────────────────────────
  /**
   * 模型请求未注入工具时触发。
   * @param {{sessionId:string, question:string, requested:string[]}} p
   */
  async recoverMiss(p) {
    const ts = this.turnStateOf(p.sessionId)
    const out = { level: 0, added: [], catalog: false, tokens: 0, text: null, severe: false }

    // 第一级：本地重筛（阈值 0.40→0.30，K 12→24，单轮一次）
    if (ts.miss.level1_count < (this.cfg.miss?.localRescreen?.perTurn ?? 1)) {
      ts.miss.level1_count += 1
      const missVec = await this.#questionVec(p.question)
      const sel = localRescreen(
        { tools: this.activeCards(), questionVec: missVec, question: p.question, keywords: this.policy.keywords, aliases: this.policy.aliases, disabled: this.policy.disabled },
        {
          sLocal: this.cfg.miss?.localRescreen?.sLocal ?? 0.3,
          k: this.cfg.miss?.localRescreen?.k ?? 24,
          highFreqMin: this.cfg.screen?.highFreqMin ?? 20,
          tierBonus: this.cfg.screen?.tierBonus ?? 0.1,
          ruleWeight: this.cfg.screen?.ruleMatchWeight ?? 0.25,
        },
      )
      const names = sel.candidates.map((c) => c.name)
      if (names.length) {
        out.level = 1
        out.added = names
        out.cards = names.map((n) => this.byName.get(n)).filter(Boolean)
        out.json = serializeToolSet(out.cards).json
        out.tokens = serializeToolSet(out.cards).tokens
        return out
      }
    }

    // 第二级：语义邻域（以误请求工具短向量为锚，取 top-3，单轮一次）
    if (ts.miss.level2_count < (this.cfg.miss?.neighbor?.perTurn ?? 1)) {
      ts.miss.level2_count += 1
      const anchor = (p.requested ?? []).map((n) => this.byName.get(n)).filter(Boolean)[0]
      if (anchor) {
        const nb = semanticNeighbors(this.activeCards(), anchor, { topn: this.cfg.miss?.neighbor?.topn ?? 3 })
        if (nb.length) {
          out.level = 2
          out.added = nb.map((x) => x.name)
          out.cards = out.added.map((n) => this.byName.get(n)).filter(Boolean)
          out.json = serializeToolSet(out.cards).json
          out.tokens = serializeToolSet(out.cards).tokens
          return out
        }
      }
    }

    // 第三级：两级目录兜底（目录枚举一律排除高危）
    if (ts.miss.catalog_disabled !== true && ts.miss.level3_count < (this.cfg.miss?.catalog?.perTurn ?? 1)) {
      ts.miss.level3_count += 1
      const catalog = buildCatalog(this.activeCards(), {
        directAllBelow: this.cfg.miss?.catalog?.directAllBelow ?? 60,
        tier1Rows: this.cfg.miss?.catalog?.tier1Rows ?? 24,
        riskHigh: RISK_HIGH,
      })
      ts.miss.catalog_fallback = true
      ts.catalog = catalog
      out.level = 3
      out.catalog = true
      // 被目录排除的高危工具名单（SPEC §6.6 第三级：目录枚举一律排除 risk_level ≥ 70）。
      // buildCatalog 只给计数，这里补出具体 name，便于决策日志与治理页追溯。
      out.catalogExcludedHighRisk = this.activeCards()
        .filter((c) => (Number(c.risk_level) || 0) >= RISK_HIGH)
        .map((c) => c.name)
        .sort(cmpName)
      out.catalogExcludedHighRiskCount = catalog.excludedHighRisk
      out.text = catalogText(catalog)
      out.tokens = estimateSafe(out.text)
      out.shardOf = (source, budget) => this.catalogShardFor(p.sessionId, source, budget)
      return out
    }

    // 三级全部未命中 → 记严重误筛事件并生成治理待办
    out.severe = true
    this.todos.push({
      id: `todo-severe-miss-${this.nextTurnId()}`,
      kind: 'severe_miss',
      title: '三级兜底全部未命中（严重误筛）',
      detail: { requested: p.requested ?? [], question_digest: hashText(p.question ?? '').slice(0, 16) },
      created_at: this.now(),
    })
    return out
  }

  /** 二级分片（模型点名类别后展开）。 */
  catalogShardFor(sessionId, source, budget) {
    const ts = this.turnStateOf(sessionId)
    const catalog = ts.catalog ?? null
    if (!catalog) return null
    return catalogShard(catalog, source, budget ?? this.cfg.budgets?.catalogTier2 ?? BUDGETS.catalogTier2)
  }

  /** 目录卡不可识别 → 置禁用标记，后续轮次不再重试（SPEC §6.6 末段）。 */
  disableCatalog(sessionId, reason) {
    const ts = this.turnStateOf(sessionId)
    ts.miss.catalog_disabled = true
    this.todos.push({
      id: `todo-catalog-unrecognizable-${this.nextTurnId()}`,
      kind: 'catalog_unrecognizable',
      title: '目录卡不可识别，已禁用该兜底路径',
      detail: { reason },
      created_at: this.now(),
    })
    return { disabled: true, reason }
  }

  // ── 使用信号采集（SPEC §6.9） ─────────────────────────────────────────────
  onToolUsed(name, { recovered = false } = {}) {
    const card = this.byName.get(name)
    if (!card) return null
    card.use_count_30d += 1
    // L2-2.2：真正被调用才学习（注入不算），避免用候选噪声污染词表
    try { this.learnFromUse(card.name) } catch { /* 学习失败不影响使用信号 */ }
    if (!recovered) card.hit_count_30d += 1
    try {
      this.db.prepare('UPDATE tool SET use_count_30d = ?, hit_count_30d = ? WHERE tool_id = ?')
        .run(card.use_count_30d, card.hit_count_30d, card.tool_id)
    } catch { /* 信号写失败不阻断 */ }
    return { name, use_count_30d: card.use_count_30d, hit_count_30d: card.hit_count_30d }
  }

  /** 模型请求了未注入的工具 → 记录 `not_in_candidates`（不变式 ④）。 */
  noteRequestedNotInCandidates(sessionId, requested, finalSet) {
    const ts = this.turnStateOf(sessionId)
    const set = new Set(finalSet ?? [])
    const extra = (requested ?? []).filter((n) => !set.has(n))
    ts.notInCandidates = [...new Set([...(ts.notInCandidates ?? []), ...extra])]
    // L1-1.2 失败学习：跨轮保留（新→旧，上限 8 条），下一轮由 screen() 优先召回。
    // F5：同时记入 learnedAt，超过 screen.learnedTtlHours 自动失效——工具改名、语义变化后
    // 旧的"点名未注入"不该永久压制候选池。
    if (extra.length) {
      const at = (ts.learnedAt && typeof ts.learnedAt === 'object') ? ts.learnedAt : {}
      const nowMs = this.now()
      for (const n of extra) at[n] = nowMs
      const next = [...extra, ...(ts.learned ?? []).filter((n) => !extra.includes(n))].slice(0, 8)
      const keptAt = {}
      for (const n of next) if (Number(at[n]) > 0) keptAt[n] = Number(at[n])
      ts.learned = next
      ts.learnedAt = keptAt
    }
    return ts.notInCandidates
  }

  // ── 巡检 ───────────────────────────────────────────────────────────────────
  async dailySweep() {
    const out = { expiredSessions: 0, pinnedOverdue: [], vacuum: false }
    const ttlMs = (this.cfg.fastpath?.sessionStateTtlDays ?? 7) * 86400_000
    const now = this.now()
    for (const [sid, st] of this.sessions) {
      const last = st.lastActiveTs ?? 0
      if (last && now - last > ttlMs) {
        this.sessions.delete(sid)
        this.turnState.delete(sid)
        out.expiredSessions += 1
      }
    }
    // 高危 pinned 复核逾期 → 自动退出 pinned 并生成治理待办
    for (const c of this.cards.values()) {
      if (c.pinned !== true || c.risk_level < RISK_HIGH) continue
      const due = pinRecheckDue(c.pin_last_review ?? c.pin_confirmed_at ?? now, now, {
        recheckDays: this.cfg.highRisk?.pinRecheckDays ?? 30,
      })
      if (due.due) {
        c.pinned = false
        out.pinnedOverdue.push(c.name)
        this.todos.push({
          id: `todo-pin-recheck-${c.tool_id}`,
          kind: 'high_risk_pin_recheck',
          title: `高危 pinned「${c.name}」逾期未复核，已自动退出`,
          created_at: now,
        })
      }
    }
    if (out.pinnedOverdue.length) {
      try { await this.reindex() } catch { /* ignore */ }
    }
    out.vacuum = this.vacuum()
    // L2-2.3 候选宽度自适应：够样本才动，样本不足返回 null（沿用基线，不改配置）
    try {
      out.adaptive = this.#tuneCandidates(now)
    } catch (e) {
      out.adaptive = { ok: false, reason: e?.message ?? 'adaptive_failed' }
    }
    // L2-2.2 词表晋升：够次数才写 `_auto`，人工词表不受影响
    try {
      out.keywordLearn = this.#sweepKeywordLearn(now)
    } catch (e) {
      out.keywordLearn = { ok: false, reason: e?.message ?? 'keyword_learn_failed' }
    }
    // L2-2.1 工具生命周期：连续 staleDays 零使用 → 生成治理待办（不自动降级）
    try {
      out.lifecycle = this.#sweepLifecycle(now)
    } catch (e) {
      out.lifecycle = { ok: false, reason: e?.message ?? 'lifecycle_failed' }
    }
    // L1-1.5 决策质量日报：把当天决策日志压成一份人可读的 Markdown，
    // 失败一律不影响清扫（日报是旁路产物，不能反过来拖垮主链路）。
    try {
      out.digest = this.#writeDailyDigest(now)
    } catch (e) {
      out.digest = { ok: false, reason: e?.message ?? 'digest_failed' }
    }
    return out
  }

  /**
   * 决策质量日报（L1-1.5）。
   *
   * 输入是当天已落盘的 `metrics/decisions_<YYYY-MM>.jsonl`。日志里只有复筛补偿行带
   * 明细（tokens/confidence/state_code），所以这里统计的是"复筛这条链路"的质量，
   * 不是整轮路由质量 —— 指标名保持 restricted 语义，避免被误读成全量成功率。
   */
  #writeDailyDigest(nowMs = this.now()) {
    const d = new Date(nowMs)
    const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
    const file = this.decisionLogFile(nowMs)
    if (!existsSync(file)) return { ok: true, file: null, day, rows: 0 }
    let raw = ''
    try { raw = readFileSync(file, 'utf8') } catch { return { ok: false, file: null, day, rows: 0 } }
    let rows = 0
    let rescreen = 0
    let invalid = 0
    let empty = 0
    let confSum = 0
    let confN = 0
    let tokensIn = 0
    let tokensOut = 0
    const emptyLegalCodes = new Set(['empty_legal'])
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue
      let r
      try { r = JSON.parse(line) } catch { continue }
      const ts = Number(r.ts ?? 0)
      if (!ts || new Date(ts).toDateString() !== d.toDateString()) continue
      rows += 1
      const rs = r.rescreen
      if (!rs || typeof rs !== 'object') continue
      // 占位行同样带 rescreen:{called:false}，它不是一次真实调用；
      // 直接按"有 rescreen 就计数"会把分母灌水，得出漂亮但无意义的无效率。
      const real = Number.isFinite(Number(rs.confidence))
        || typeof rs.state_code === 'string'
        || Number(rs.tokens_in) > 0
      if (!real) continue
      rescreen += 1
      tokensIn += Number(rs.tokens_in ?? 0)
      tokensOut += Number(rs.tokens_out ?? 0)
      if (Number.isFinite(Number(rs.confidence))) { confSum += Number(rs.confidence); confN += 1 }
      if (rs.empty_legal === true || emptyLegalCodes.has(rs.state_code)) empty += 1
      if (rs.state_code && !emptyLegalCodes.has(rs.state_code)) invalid += 1
    }
    const avgConf = confN ? Math.round((confSum / confN) * 1000) / 1000 : null
    const invalidRate = rescreen ? Math.round((invalid / rescreen) * 1000) / 1000 : 0
    const md = [
      `# 工具路由决策日报 ${day}`,
      '',
      `- 决策行：${rows}`,
      `- 复筛调用：${rescreen}（无有效输出 ${invalid}，空集合法 ${empty}）`,
      `- 无效率：${(invalidRate * 100).toFixed(1)}%`,
      `- 平均置信度：${avgConf === null ? 'n/a' : avgConf}`,
      `- token：in ${tokensIn} / out ${tokensOut}`,
      ...this.#tierDigestLines(),
      '',
      worstLine(confSum, confN, invalidRate),
    ].join('\n')
    const out = this.p('metrics', `digest_${day}.md`)
    writeFileSync(out, md, 'utf8')
    // L2-2.5 日报回灌：指标触发阈值时直接把问题变成治理待办，不等人工看日报。
    // 同一天同一类只留一条，避免清扫天天跑、待办天天堆。
    if (invalidRate >= 0.3 || (avgConf !== null && avgConf < 0.7)) {
      const id = `todo-rescreen-quality-${day}`
      if (!this.todos.some((t) => t?.id === id)) {
        this.todos.push({
          id,
          kind: 'rescreen_quality',
          title: invalidRate >= 0.3
            ? `复筛无效率 ${(invalidRate * 100).toFixed(0)}% 超标（${day}）`
            : `复筛平均置信 ${avgConf} 偏低（${day}）`,
          reason: `复筛 ${rescreen} 次，无有效输出 ${invalid}，平均置信 ${avgConf ?? 'n/a'}`,
          created_at: nowMs,
        })
      }
    }
    return { ok: true, file: out, day, rows, rescreen, invalid, empty, invalidRate, avgConfidence: avgConf }
  }

  // ── 供 api / ctx 读取 ─────────────────────────────────────────────────────
  shortCards() {
    return [...this.cards.values()].map(toShortCard)
  }

  fullCard(name) {
    return this.byName.get(name) ?? null
  }

  /**
   * 档位命中矩阵（P0）。
   *
   * 要回答的唯一问题：**判出来的档位，模型真的用得上工具吗？**
   *   chat  → 不该有工具调用，withTool > 0 即误判（本该闲聊却逼出了工具）
   *   light → 应该有 1 次调用，withTool = 0 说明那条工具白注入了
   *   full  → withTool / rounds 就是"复杂档的浪费率"，这是唯一验收指标
   *
   * 只记计数、不记问题正文；按日重置（跨日自动开新桶）。纯本地磁盘写，零模型成本。
   */
  recordTier({ lane, toolCalls = 0 } = {}) {
    if (this.cfg.diagnostics?.tierStats !== true) return { ok: false, reason: 'disabled' }
    try {
      const key = lane === LANE.CHAT ? 'chat' : lane === LANE.LIGHT_TOOL ? 'light' : 'full'
      const file = this.p('state', 'tier-stats.json')
      const day = this.#dayString()
      const keep = Math.max(1, Number(this.cfg.diagnostics?.tierStatsKeepDays ?? 14) || 14)
      const norm = (b) => ({
        rounds: Math.max(0, Number(b?.rounds ?? 0) || 0),
        withTool: Math.max(0, Number(b?.withTool ?? 0) || 0),
        tools: Math.max(0, Number(b?.tools ?? 0) || 0),
      })
      let doc = null
      try { doc = JSON.parse(readFileSync(file, 'utf8')) } catch { doc = null }

      // 历史桶：新结构读 doc.days；旧单日结构（只有 day + 三桶）原地迁移成一天。
      let days = {}
      if (doc && typeof doc === 'object' && doc.days && typeof doc.days === 'object') {
        for (const [d, v] of Object.entries(doc.days)) {
          if (!v || typeof v !== 'object') continue
          days[d] = { chat: norm(v.chat), light: norm(v.light), full: norm(v.full) }
        }
      } else if (doc && typeof doc === 'object' && typeof doc.day === 'string' && (doc.chat || doc.light || doc.full)) {
        days[doc.day] = { chat: norm(doc.chat), light: norm(doc.light), full: norm(doc.full) }
      }

      const today = days[day] ?? {
        chat: { rounds: 0, withTool: 0, tools: 0 },
        light: { rounds: 0, withTool: 0, tools: 0 },
        full: { rounds: 0, withTool: 0, tools: 0 },
      }
      const calls = Math.max(0, Number(toolCalls) || 0)
      const b = today[key]
      b.rounds += 1
      b.tools += calls
      if (calls > 0) b.withTool += 1
      days[day] = today

      // 只保留最近 keep 天（YYYY-MM-DD 字典序即时间序）
      const kept = {}
      for (const d of Object.keys(days).sort().slice(-keep)) kept[d] = days[d]

      // 顶层三桶始终是"今日"，保持单日读法与 O20 断言不变；历史在 days。
      const next = { day, ...today, days: kept, updated_at: this.now() }
      writeJsonSync(file, next)
      this.lastTierStats = next
      return { ok: true, file, bucket: key, rounds: b.rounds, withTool: b.withTool, days: Object.keys(kept).length }
    } catch (e) {
      return { ok: false, reason: String(e?.message ?? e) }
    }
  }

  #dayString(nowMs = this.now()) {
    const d = new Date(nowMs)
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  }

  /**
   * 日报里的档位命中段（P0 的可读出口）。
   *
   * 只输出三行以内：三档各自的轮次/有工具调用轮次 + 复杂档命中率，以及 chat 档出现
   * 工具调用时的告警。数字来自 state/tier-stats.json（按日重置），没有数据就不占版面。
   */
  #tierDigestLines() {
    try {
      const doc = this.lastTierStats ?? JSON.parse(readFileSync(this.p('state', 'tier-stats.json'), 'utf8'))
      if (!doc || typeof doc !== 'object') return []
      const norm = (b) => ({ rounds: Number(b?.rounds ?? 0) || 0, withTool: Number(b?.withTool ?? 0) || 0 })
      const c = norm(doc.chat)
      const l = norm(doc.light)
      const f = norm(doc.full)
      const total = c.rounds + l.rounds + f.rounds
      if (!total) return []
      const rate = (b) => (b.rounds ? Math.round((b.withTool / b.rounds) * 1000) / 10 : null)
      const lines = [
        `- 档位命中：chat ${c.rounds} 轮（${c.withTool} 轮调过工具）/ light ${l.rounds} 轮（${l.withTool}）/ full ${f.rounds} 轮（${f.withTool}）`,
      ]
      const hit = rate(f)
      if (hit !== null) {
        lines.push(`- 复杂档工具命中率：${hit}%（full 里真的调了工具的比例；低于 50% 说明误升档偏多）`)
      }
      if (c.withTool > 0) {
        lines.push(`- 注意：chat 档出现 ${c.withTool} 轮工具调用，快答判定偏松，先查这几轮的线索词。`)
      }
      return lines
    } catch { return [] }
  }

  health() {
    let rows = 0
    try { rows = Number(this.db.prepare('SELECT COUNT(*) AS n FROM tool').get()?.n ?? 0) } catch { rows = 0 }
    return {
      root: this.root,
      registry: this.cards.size,
      indexRows: rows,
      passThrough: this.passThroughState,
      fastpathEnabled: this.cfg.fastpath?.enabled === true,
      fastpathRuleVersion: this.rulePack?.ruleVersion ?? RULE_VERSION,
      rescreenFrozen: this.rescreenFrozen === true,
      embedMode: this.embedMode,
      pinned: this.effectivePinned(),
      frozen: this.frozen(),
      pendingCompensations: this.pending.size,
      todos: this.todos.length,
      // L3 预测预取（只读）：最近一轮的预热结果，供面板展示"下一轮会优先排哪些"
      prefetch: this.lastPrefetch ?? null,
      // P0 档位命中矩阵：顶层是"今日"三桶（兼容单日读法），trend 是最近 3 天，dayCount 是保留天数
      tierStats: (() => {
        try {
          const doc = this.lastTierStats ?? JSON.parse(readFileSync(this.p('state', 'tier-stats.json'), 'utf8'))
          if (!doc || typeof doc !== 'object') return null
          const days = (doc.days && typeof doc.days === 'object') ? doc.days : {}
          const keys = Object.keys(days).sort()
          const day = typeof doc.day === 'string' ? doc.day : (keys[keys.length - 1] ?? null)
          const pick = (v, k) => ({
            rounds: Number(v?.[k]?.rounds ?? 0) || 0,
            withTool: Number(v?.[k]?.withTool ?? 0) || 0,
            tools: Number(v?.[k]?.tools ?? 0) || 0,
          })
          const trend = keys.slice(-3).map((d) => ({
            day: d,
            chat: pick(days[d], 'chat'),
            light: pick(days[d], 'light'),
            full: pick(days[d], 'full'),
          }))
          const { days: _omit, ...rest } = doc
          return { ...rest, day, dayCount: keys.length, trend }
        } catch { return null }
      })(),
      // P1 补注入范围：最近一次判定的 {block, sim, related, reason}，用于解释"为什么这轮又走了全链路"
      supplementScope: this.lastSupplementScope ?? null,
      // P2 轻成集：最近一轮是否尝试本地重筛、是否命中
      lean: this.lastLean ?? null,
      // L4 建议模式：只给带 double_sign 要求的建议，不给写配置的能力
      advice: (() => {
        try {
          return advise({
            cfg: this.cfg,
            health: { frozen: this.frozen() },
            adaptive: { sampleMin: this.cfg.screen?.adaptive?.sampleMin ?? 20, sample: this.lastAdaptive?.sample ?? 0 },
            decisions: { sample: this.lastAdaptive?.sample ?? 0 },
          })
        } catch { return [] }
      })(),
      // AV-04 规则包热重载两步校验结果（ok / reason / sha256 / total / registered / source）
      rulePackReload: this.rulePackReload ?? null,
      // 规则包来源与生效态：
      //   verified=false → 当前生效的是内置兜底版本（冷启动校验失败）
      //   verified=true  → 磁盘候选通过校验并已生效（磁盘文件缺失时为随包内置包）
      rulePackVerified: this.rulePackVerified === true,
      rulePackSource: this.rulePackVerified !== true
        ? 'builtin-fallback'
        : (this.rulePackFromDisk === true ? 'disk' : 'builtin'),
      // 降级单调计数：任何非零值都表示「某条本该生效的路径退化了」。
      // 三类历史静默断裂的哨兵：restrict_*（收窄未生效）、line_dropped（决策行被裁）、
      // rescreen_no_provider（复筛恒降级）。归零才是健康态。
      degraded: this.degradeSnapshot(),
      degradedTotal: (() => {
        try {
          return Object.values(this.degradeCounters).reduce((a, b) => a + (Number(b) || 0), 0)
        } catch { return 0 }
      })(),
    }
  }
}

function estimateSafe(text) {
  // 预算估算统一走 shared/budget.js 的 estimateTokens
  try {
    return estimateTokens(String(text ?? ''))
  } catch {
    return String(text ?? '').length
  }
}

export { estimateSafe }

/** 日报尾行的可执行建议：只给一条，避免日报变成指标罗列。 */
function worstLine(confSum, confN, invalidRate) {
  if (invalidRate >= 0.3) {
    return '- 建议：无效率 ≥30%。协议已切编号，仍失败多为上游不守 JSON 输出；先查 provider 返回原文，再考虑降 confidenceFloor。'
  }
  const avg = confN ? confSum / confN : null
  if (avg !== null && avg < 0.7) {
    return '- 建议：平均置信 <0.7，候选描述区分度不足；补 desc_short 或收窄候选池后再看。'
  }
  return '- 建议：无需动作。'
}
