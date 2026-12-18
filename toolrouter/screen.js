// DSH 全家桶 —— 工具路由：纯算法层（无 I/O，可离线单测）
//
// 全部算法逐字来自 toolrouter SPEC v1-6：
//   §6.1 链路总览、§6.2 规则快筛、§6.3 本地初筛、§6.4 线上复筛、§6.5 降级链、
//   §6.6 三级误筛兜底、§6.7 子智能体、§6.8 直通、§6.10 快答、§6.11 高危、
//   §6.12 超时与预算、§6.13 数据结构形状、§7.1–§7.5 上下文管理。
//
// 本文件不碰文件系统、不碰宿主、不碰时钟 —— 一切外部输入由调用方注入，
// 因此 `tests/toolrouter.screen.mjs` 可以完全离线跑绿。

import { VEC_WEIGHT_TOOLROUTER } from '../shared/config.js'
import { estimateTokens } from '../shared/budget.js'
import { normalizeText, shingleSim } from '../shared/fastpath.js'
import { cosine } from '../shared/db.js'

// ── 枚举字面量 ───────────────────────────────────────────────────────────────

/** 工具来源（SPEC §3.1 四值，逐字）。 */
export const SOURCES = Object.freeze(['builtin', 'mcp', 'mcp_gateway', 'plugin'])

/**
 * 工具状态。SPEC §3.1 只给中文「活跃/观察/停用」，英文字面量未给值（问题清单 D12）。
 * 裁定 D-15：取 `active` / `observe` / `disabled`。
 * 依据：`shared/fastpath.js` 的 `locateUniqueTool` 用 `tool.status !== 'active'` 排除非活跃工具，
 * 该字面量已被 shared 层固化，本插件必须与之一致，否则轻任务唯一定位会漏判。
 */
export const STATUS = Object.freeze({ ACTIVE: 'active', OBSERVE: 'observe', DISABLED: 'disabled' })

/** 筛掉原因七类（SPEC §3.2.4）。 */
export const FILTER_REASON = Object.freeze({
  /** 初筛分不足（SPEC 唯一给出英文值的类别） */
  LOW_SCORE: 'score_below_threshold',
  /** 复筛剔除（SPEC 样例值） */
  RESCREEN_OUT: 'llm_screened_out',
  /** 规则禁用 */
  RULE_DISABLED: 'rule_disabled',
  /** 预算截断（SPEC 样例值） */
  BUDGET_TRUNCATED: 'budget_truncated',
  /**
   * 非候选。裁定 TR-01：SPEC §3.2.4 的「非候选」与 §1.3 不变式 ④ 的 `not_in_candidates`
   * 字段同名但语义不同（前者是筛掉原因，后者是「被模型请求但未入候选」的工具名单）。
   * 本包把筛掉原因命名为 `not_candidate`，把 `not_in_candidates` 保留给决策日志顶层字段
   * （string[]，元素为工具 name），避免两个语义共用一个标识符。
   */
  NOT_CANDIDATE: 'not_candidate',
  /** 观察态降权后仍不足 */
  OBSERVE_DOWNWEIGHTED: 'observe_downweighted',
  /** 粘性沿用（仅标注该轮未更新集合，**不计入过滤统计**） */
  STICKY_KEEP: 'sticky_keep',
})

/** 非「筛掉」型标记（SPEC §3.2.4 末段）。 */
export const MARK = Object.freeze({
  EMPTY_LEGAL: 'empty_legal',
  QUOTA_FALLBACK: 'quota_fallback',
  TIMEOUT: 'timeout',
})

/** 粘性模式（SPEC §3.2 `sticky.mode` 三值，逐字）。 */
export const STICKY_MODE = Object.freeze({
  QUESTION_REUSE: 'question_reuse',
  SET_REUSE: 'set_reuse',
  UPDATED: 'updated',
})

/** 降级层（SPEC §6.13 `DegradeState.level` 四值，逐字）。 */
export const DEGRADE_LEVEL = Object.freeze({
  RESCREEN: 'rescreen',
  LOCAL: 'local',
  RULE: 'rule',
  MANUAL: 'manual',
})

/** 工具 name 正则（SPEC §7.4 / §3.1，逐字）。 */
export const NAME_RE = /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/

/** 高危阈值（SPEC §6.11，与记忆 §8.3 门二同源）。 */
export const RISK_HIGH = 70

// ── §6.3 本地初筛打分（唯一口径） ────────────────────────────────────────────

/**
 * `s = min(1.0, 0.75 * vec + 0.25 * rule_match + tier_bonus)`
 * @param {{vec:number, ruleMatch:boolean|number, tierBonus:number}} p
 * @param {{vecWeight?:number, ruleWeight?:number}} [opts]
 */
export function scoreTool(p, opts = {}) {
  const vecWeight = opts.vecWeight ?? VEC_WEIGHT_TOOLROUTER
  const ruleWeight = opts.ruleWeight ?? 0.25
  const rule = p.ruleMatch ? 1 : 0
  return Math.min(1.0, vecWeight * (Number(p.vec) || 0) + ruleWeight * rule + (Number(p.tierBonus) || 0))
}

/** 高频档位加成：`use_count_30d >= highFreqMin` → 固定 0.10（SPEC §6.2）。 */
export function tierBonusFor(useCount30d, opts = {}) {
  const min = opts.highFreqMin ?? 20
  const bonus = opts.tierBonus ?? 0.1
  return (Number(useCount30d) || 0) >= min ? bonus : 0
}

/**
 * 观察态降权系数。裁定 TR-02：SPEC §3.2.4 有「观察态降权后仍不足」这一筛掉原因，
 * 但降权幅度全文未给值。取 0.5 —— 与记忆 §5.4 跨域降权 0.7 同族但更严（fail-safe 就高）。
 * 观察态工具必须仍能被打分命中，否则 §3.1.3「累计 10 轮使用验证」的转正条件永远无法满足。
 */
export const OBSERVE_DISCOUNT = 0.5

// ── §6.2 规则快筛 + §6.3 本地初筛 → 候选集 ───────────────────────────────────

/**
 * @typedef {object} ToolCard
 * @property {string} tool_id
 * @property {string} name
 * @property {string} [desc_short]
 * @property {string} [desc_full]
 * @property {string} [source]
 * @property {boolean} [pinned]
 * @property {boolean} [enabled]
 * @property {number} [risk_level]
 * @property {number} [use_count_30d]
 * @property {number} [hit_count_30d]
 * @property {number} [token_cost]
 * @property {string} [status]
 * @property {number} [probe_rank]
 * @property {string} [hash]
 * @property {object} [parameters]
 * @property {Float32Array|null} [vec]
 */

/**
 * 规则快筛 + 本地初筛，产出候选集与筛掉清单。
 *
 * 顺序（SPEC §6.2 三条并行 + §6.3）：
 *   1. pinned 直入（计入上限、**不参与打分**）
 *   2. disable 名单剔除 → rule_disabled
 *   3. keyword/alias 命中置 rule_match = 1
 *   4. tier_bonus（use_count_30d ≥ 20）
 *   5. s = min(1, 0.75*vec + 0.25*rule_match + tier_bonus)，观察态再 ×0.5
 *   6. s ≥ s_local_min 进候选；取前 K（不足全取）
 *
 * @param {object} p
 * @param {ToolCard[]} p.tools 注册表全量
 * @param {Float32Array|null} p.questionVec 已归一化的问题向量
 * @param {string} p.question 原始问题文本（关键词命中用）
 * @param {Record<string,string[]>|string[]} [p.keywords] 关键词表（name → 词表）或全局词表
 * @param {Record<string,string>} [p.aliases] 别名 → 工具 name
 * @param {string[]} [p.disabled] disable 名单（tool name）
 * @param {object} [opts]
 * @returns {{candidates:{tool_id:string,name:string,score:number,rule_match:boolean,tier_bonus:number,vec:number}[], pinned:string[], filtered:{tool_id:string,name:string,reason:string}[], scanned:number}}
 */
export function selectCandidates(p, opts = {}) {
  const k = opts.k ?? 12
  const sLocalMin = opts.sLocalMin ?? 0.4
  const highFreqMin = opts.highFreqMin ?? 20
  const tierBonus = opts.tierBonus ?? 0.1
  const ruleWeight = opts.ruleWeight ?? 0.25
  const vecWeight = opts.vecWeight ?? VEC_WEIGHT_TOOLROUTER
  const observeDiscount = opts.observeDiscount ?? OBSERVE_DISCOUNT

  const normQ = normalizeText(p.question ?? '')
  const disabled = new Set(p.disabled ?? [])
  const pinned = []
  const filtered = []
  const scored = []
  let scanned = 0

  for (const t of p.tools ?? []) {
    scanned += 1
    const name = String(t.name ?? '')
    // ① pinned 直入：不参与打分、不看 enable 状态（名单由人工确认维护）
    if (t.pinned === true) {
      pinned.push(name)
      continue
    }
    // 停用工具不参与任何筛选
    if (t.enabled === false || t.status === STATUS.DISABLED) {
      filtered.push({ tool_id: t.tool_id, name, reason: FILTER_REASON.RULE_DISABLED })
      continue
    }
    // ② disable 名单
    if (disabled.has(name)) {
      filtered.push({ tool_id: t.tool_id, name, reason: FILTER_REASON.RULE_DISABLED })
      continue
    }
    // ③ 关键词/别名置位（命中的词数也留着：词表命中比词面余弦更可信）
    const ruleHits = countKeywords(normQ, name, p.keywords, p.aliases)
    const ruleMatch = ruleHits > 0
    // ④ tier bonus
    const bonus = tierBonusFor(t.use_count_30d, { highFreqMin, tierBonus })
    // ⑤ 向量分（问题向量缺失时 vec=0，退化为规则层 —— 与 §6.5 降级链第 3 层同口径）
    const vecScore = p.questionVec && t.vec ? cosine(p.questionVec, t.vec) : 0
    let s = scoreTool({ vec: vecScore, ruleMatch, tierBonus: bonus }, { vecWeight, ruleWeight })
    const isObserve = t.status === STATUS.OBSERVE
    if (isObserve) s *= observeDiscount
    // ⑥ 阈值：关键词表命中视为显式意图映射，免除阈值剔除（分数仍按实际打折后计，
    // 只影响排序不影响入选）。否则出厂自举的 observe 卡永远进不了候选，路由空转。
    if (s < sLocalMin && !ruleMatch) {
      filtered.push({
        tool_id: t.tool_id,
        name,
        reason: isObserve ? FILTER_REASON.OBSERVE_DOWNWEIGHTED : FILTER_REASON.LOW_SCORE,
      })
      continue
    }
    scored.push({
      tool_id: t.tool_id,
      name,
      score: round6(s),
      rule_match: ruleMatch,
      tier_bonus: bonus,
      vec: round6(vecScore),
    })
  }

  scored.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
  const candidates = scored.slice(0, k)
  // 被 K 截断的也算「初筛分不足」之外的截断：SPEC 未给该原因，归入分数不足族但标注
  for (const rest of scored.slice(k)) {
    filtered.push({ tool_id: rest.tool_id, name: rest.name, reason: FILTER_REASON.LOW_SCORE })
  }
  return { candidates, pinned, filtered, scanned }
}

/** 关键词/别名命中检测（SPEC §6.2「关键词置位」）。 */
export function hitKeywords(normQuestion, toolName, keywords, aliases) {
  return countKeywords(normQuestion, toolName, keywords, aliases) > 0
}

/** 命中的关键词个数（关键词表是人工/自举维护的强信号，命中数越多越可信）。 */
export function countKeywords(normQuestion, toolName, keywords, aliases) {
  if (!normQuestion) return 0
  let n = 0
  for (const w of collectWords(toolName, keywords, aliases)) {
    const nw = normalizeText(w)
    if (nw && normQuestion.includes(nw)) n += 1
  }
  return n
}

function collectWords(toolName, keywords, aliases) {
  const out = []
  if (keywords) {
    if (Array.isArray(keywords)) out.push(...keywords)
    else if (typeof keywords === 'object') {
      for (const [key, list] of Object.entries(keywords)) {
        if (key === toolName) out.push(...(Array.isArray(list) ? list : [list]))
        else if (Array.isArray(list) && list.includes(toolName)) out.push(key)
      }
    }
  }
  if (aliases && typeof aliases === 'object') {
    for (const [alias, target] of Object.entries(aliases)) {
      if (target === toolName) out.push(alias)
    }
  }
  return out
}

function round6(n) {
  return Math.round((Number(n) || 0) * 1e6) / 1e6
}

// ── §7.3 粘性与问题沿用 ─────────────────────────────────────────────────────

/** Jaccard 相似度（集合）。 */
export function jaccard(a, b) {
  const sa = new Set(a ?? [])
  const sb = new Set(b ?? [])
  if (!sa.size && !sb.size) return 1
  let inter = 0
  for (const x of sa) if (sb.has(x)) inter += 1
  const union = sa.size + sb.size - inter
  return union === 0 ? 0 : inter / union
}

/**
 * 问题沿用快判（SPEC §6.1 / §7.3）：归一化文本一致 **或** 字符相似度 ≥ 0.85，
 * 且上轮无补注入 → 直接沿用上轮注入集，跳过 embed、初筛与复筛。
 * @returns {{reuse:boolean, sim:number, reason:string}}
 */
export function questionReuse(prevText, nextText, lastTurnSupplemented, opts = {}) {
  const threshold = opts.shingleSim ?? 0.85
  if (lastTurnSupplemented) return { reuse: false, sim: 0, reason: 'last_turn_supplemented' }
  if (!prevText) return { reuse: false, sim: 0, reason: 'no_prev_question' }
  const a = normalizeText(prevText)
  const b = normalizeText(nextText)
  if (!a || !b) return { reuse: false, sim: 0, reason: 'empty_text' }
  if (a === b) return { reuse: true, sim: 1, reason: 'normalized_equal' }
  const sim = shingleSim(a, b)
  return sim >= threshold
    ? { reuse: true, sim: round6(sim), reason: 'shingle_sim' }
    : { reuse: false, sim: round6(sim), reason: 'below_threshold' }
}

/**
 * 粘性判定（SPEC §6.1 / §7.3）：新集与当前集 Jaccard ≥ 0.75 且上轮无补注入 → 沿用当前集跳过复筛。
 */
export function stickyKeep(newSet, currentSet, lastTurnSupplemented, opts = {}) {
  const threshold = opts.jaccardKeep ?? 0.75
  if (lastTurnSupplemented) return { keep: false, jaccard: 0, reason: 'last_turn_supplemented' }
  if (!currentSet || !currentSet.length) return { keep: false, jaccard: 0, reason: 'no_current_set' }
  const j = jaccard(newSet, currentSet)
  return j >= threshold
    ? { keep: true, jaccard: round6(j), reason: 'jaccard_keep' }
    : { keep: false, jaccard: round6(j), reason: 'below_threshold' }
}

/** 归一化文本相似度（供补注入范围判定复用，避免重复实现）。 */
export function textSimilarity(a, b) {
  const x = normalizeText(a)
  const y = normalizeText(b)
  if (!x || !y) return 0
  if (x === y) return 1
  return round6(shingleSim(x, y))
}

/**
 * 补注入的影响范围（P1）。
 *
 * 旧口径：上轮发生过补注入 → 本轮无条件不走快答、不做问题沿用/粘性。
 * 问题是"补注入"是**上一轮**的纠错事件，与**这一轮**的问题是否相关并无必然关系；
 * 于是"复杂任务 → 补注入 → 用户说句谢谢"会被迫生成整段工具清单，白花 token。
 *
 * 新口径：只在问题还相关时保持保守 ——
 *   ① 与上轮问题相似度 ≥ `sim`；或
 *   ② 问题里出现上轮补注入/落榜工具的名字（`keywords` 兜底，覆盖"补完工具立刻追问"）。
 * 不相关则返回 `block:false`，允许本轮正常参与快答判定与集合复用。
 *
 * 注意：`enabled:false` 时退化为旧行为（无条件阻断），供回滚使用。
 * @param {string} prevText 上轮问题
 * @param {string} nextText 本轮问题
 * @param {boolean} lastTurnSupplemented 上轮是否发生过补注入
 * @param {{enabled?:boolean, sim?:number, keywordHit?:boolean, keywords?:string[]}} [opts]
 * @returns {{block:boolean, sim:number, related:boolean, reason:string}}
 */
export function supplementScope(prevText, nextText, lastTurnSupplemented, opts = {}) {
  if (lastTurnSupplemented !== true) return { block: false, sim: 0, related: false, reason: 'no_supplement' }
  const enabled = opts.enabled !== false
  if (!enabled) return { block: true, sim: 0, related: true, reason: 'scope_disabled' }
  const threshold = opts.sim ?? 0.6
  const sim = textSimilarity(prevText, nextText)
  if (sim >= threshold) return { block: true, sim, related: true, reason: 'similar' }
  if (opts.keywordHit !== false) {
    const q = normalizeText(nextText)
    const list = Array.isArray(opts.keywords) ? opts.keywords : []
    for (const k of list) {
      if (typeof k !== 'string' || k.length < 2) continue
      if (q.includes(normalizeText(k))) return { block: true, sim, related: true, reason: 'keyword_hit' }
    }
  }
  return { block: false, sim, related: false, reason: 'unrelated' }
}

// ── §7.2 预算截断 + §7.4 序列化（T15 字节稳定） ──────────────────────────────

/**
 * 把全卡序列化成 function calling 形态。
 * 键序固定 `name` → `description` → `parameters`，无空白差异，
 * 因此「同一注入集在任意两轮序列化结果逐字节一致」（SPEC §7.3 T15）。
 * @param {ToolCard[]} cards
 * @returns {{json:string, bytes:number, tokens:number, names:string[], truncated:boolean}}
 */
export function serializeToolSet(cards) {
  const list = [...(cards ?? [])].sort((a, b) => cmpName(a.name, b.name))
  const schemas = list.map((c) => ({
    name: c.name,
    description: String(c.desc_full ?? c.desc_short ?? ''),
    parameters: c.parameters ?? { type: 'object', properties: {} },
  }))
  const json = JSON.stringify(schemas)
  return {
    json,
    bytes: Buffer.byteLength(json, 'utf8'),
    tokens: estimateTokens(json),
    names: list.map((c) => c.name),
    truncated: false,
  }
}

/** name 字典序（按 UTF-16 code unit，稳定且与宿主无关）。 */
export function cmpName(a, b) {
  const x = String(a ?? '')
  const y = String(b ?? '')
  return x < y ? -1 : x > y ? 1 : 0
}

/**
 * 最终注入集成集：pinned 前置 + 精选，合计不超过 max（含 pinned），按 score 降序取。
 * @returns {{finalSet:string[], dropped:{name:string, reason:string}[]}}
 */
export function buildFinalSet({ candidates, pinned, max }) {
  const pinnedNames = [...(pinned ?? [])].sort(cmpName)
  const room = Math.max(0, max - pinnedNames.length)
  const sorted = [...(candidates ?? [])].sort((a, b) => b.score - a.score || cmpName(a.name, b.name))
  const chosen = sorted.slice(0, room).map((c) => c.name)
  const dropped = sorted.slice(room).map((c) => ({ name: c.name, reason: FILTER_REASON.BUDGET_TRUNCATED }))
  return { finalSet: [...pinnedNames, ...chosen].sort(cmpName), dropped }
}

/**
 * 工具段预算截断（SPEC §7.2：900 token，pinned + 精选合计，超出按相关度截断记 budget_truncated）。
 * @param {ToolCard[]} cards 已成集的全卡
 * @param {number} budget
 * @returns {{kept:ToolCard[], truncated:{name:string, reason:string, tokens:number}[], used:number, json:string, bytes:number}}
 */
export function truncateToolSegment(cards, budget) {
  // 预算截断必须保持 pinned 优先：pinned 不可被截断（不变式 ②「常驻 pinned」）。
  // pinned 身份优先取调用方标注的 `__pinned`（policy/pins.json 可能使非 pinned 卡成为 pinned），
  // 回退到卡片字段 `pinned`。
  const isPinned = (c) => c.__pinned === true || (c.__pinned === undefined && c.pinned === true)
  const pinnedCards = (cards ?? []).filter(isPinned)
  const rest = (cards ?? []).filter((c) => !isPinned(c))
  const pinnedCost = serializeToolSet(pinnedCards).tokens

  const keptRest = []
  const truncated = []
  let used = pinnedCost
  // 按相关度降序（调用方通过 `__score` 标注），同名时按 name 字典序保证确定性
  const ordered = [...rest].sort((a, b) => (b.__score ?? 0) - (a.__score ?? 0) || cmpName(a.name, b.name))
  for (const c of ordered) {
    const cost = serializeToolSet([c]).tokens
    if (used + cost <= budget) {
      keptRest.push(c)
      used += cost
    } else {
      truncated.push({ name: c.name, reason: FILTER_REASON.BUDGET_TRUNCATED, tokens: cost })
    }
  }
  const all = [...pinnedCards, ...keptRest]
  const ser = serializeToolSet(all)
  return { kept: all, truncated, used: ser.tokens, json: ser.json, bytes: ser.bytes }
}

// ── §6.6 三级误筛兜底 ───────────────────────────────────────────────────────

/**
 * 第一级本地重筛：阈值 0.40 → 0.30，K 12 → 24，单轮一次。
 * 直接复用 `selectCandidates`（同一公式，只放宽阈值与 K）。
 */
export function localRescreen(p, opts = {}) {
  return selectCandidates(p, {
    ...opts,
    sLocalMin: opts.sLocal ?? 0.3,
    k: opts.k ?? 24,
  })
}

/**
 * 第二级语义邻域：以被误请求工具的短向量为锚，取邻域前 topN。
 * @param {ToolCard[]} tools
 * @param {ToolCard} anchor 被误请求的工具
 * @param {{topn?:number, exclude?:string[]}} [opts]
 */
export function semanticNeighbors(tools, anchor, opts = {}) {
  const topn = opts.topn ?? 3
  const exclude = new Set([anchor?.name, ...(opts.exclude ?? [])])
  if (!anchor?.vec) return []
  const scored = []
  for (const t of tools ?? []) {
    if (exclude.has(t.name)) continue
    if (t.enabled === false || t.status === STATUS.DISABLED) continue
    if (!t.vec) continue
    scored.push({ name: t.name, tool_id: t.tool_id, score: round6(cosine(anchor.vec, t.vec)) })
  }
  scored.sort((a, b) => b.score - a.score || cmpName(a.name, b.name))
  return scored.slice(0, topn)
}

/**
 * 第三级目录兜底。**目录枚举一律排除 `risk_level >= 70`**（SPEC §6.6 / §6.11 ②）。
 *   - 注册表 ≤ directAllBelow(60) 条 → 全量目录（预算 500 token）
 *   - > 60 条 → 一级分类目录（≤ 24 行、预算 300 token），点名后展开二级分片（500 token/片）
 *
 * 裁定 TR-03：一级目录聚合维度 SPEC 未定（「按 source **或** 能力域」，问题清单 D2），
 * 且「能力域」枚举全文未给值。取 `source` —— 唯一有明确枚举的维度（builtin/mcp/mcp_gateway/plugin）。
 *
 * @param {ToolCard[]} tools
 * @param {{directAllBelow?:number, tier1Rows?:number, tier1Budget?:number, tier2Budget?:number, riskHigh?:number}} [opts]
 * @returns {{mode:'full'|'tiered', rows:{name:string, source:string, desc_short:string}[], tier1:{source:string, count:number}[], excludedHighRisk:number}}
 */
export function buildCatalog(tools, opts = {}) {
  const directAllBelow = opts.directAllBelow ?? 60
  const tier1Rows = opts.tier1Rows ?? 24
  const riskHigh = opts.riskHigh ?? RISK_HIGH

  let excludedHighRisk = 0
  const pool = []
  for (const t of tools ?? []) {
    if (t.enabled === false || t.status === STATUS.DISABLED) continue
    if ((Number(t.risk_level) || 0) >= riskHigh) {
      excludedHighRisk += 1
      continue
    }
    pool.push(t)
  }

  const rows = pool
    .map((t) => ({ name: t.name, source: t.source ?? 'plugin', desc_short: String(t.desc_short ?? '') }))
    .sort((a, b) => cmpName(a.name, b.name))

  if (rows.length <= directAllBelow) {
    return { mode: 'full', rows, tier1: [], excludedHighRisk }
  }
  const bySource = new Map()
  for (const r of rows) bySource.set(r.source, (bySource.get(r.source) ?? 0) + 1)
  const tier1 = [...bySource.entries()]
    .map(([source, count]) => ({ source, count }))
    .sort((a, b) => b.count - a.count || cmpName(a.source, b.source))
    .slice(0, tier1Rows)
  return { mode: 'tiered', rows, tier1, excludedHighRisk }
}

/** 目录卡文本（临时附加于工具段之后；该轮视为序列化例外，不影响 T15 判定）。 */
export function catalogText(catalog) {
  if (catalog.mode === 'full') {
    const lines = catalog.rows.map((r) => `- ${r.name}：${r.desc_short}`)
    return ['【工具目录】以下工具本轮未注入，需要时请点名：', ...lines].join('\n')
  }
  const lines = catalog.tier1.map((t) => `- ${t.source}（${t.count} 个）`)
  return [
    '【工具目录·一级分类】以下类别本轮未注入，需要时请点名类别：',
    ...lines,
    '（高危工具经目录不可达，需人工确认后显式补注册）',
  ].join('\n')
}

/** 二级分片：点名类别后展开该类别的工具（预算 500 token/片，按初筛分数序截断）。 */
export function catalogShard(catalog, source, budget = 500) {
  const rows = catalog.rows.filter((r) => r.source === source)
  const out = []
  let used = 0
  const header = `【工具目录·${source}】`
  used += estimateTokens(header)
  out.push(header)
  for (const r of rows) {
    const line = `- ${r.name}：${r.desc_short}`
    const cost = estimateTokens(line)
    if (used + cost > budget) break
    used += cost
    out.push(line)
  }
  if (out.length < rows.length + 1) out.push('（目录外工具不可达，需人工补注册）')
  return { text: out.join('\n'), tokens: used, truncated: out.length < rows.length + 1 }
}

// ── §6.8 直通模式 ────────────────────────────────────────────────────────────

/**
 * 直通进入判据（SPEC §6.8）：全量基线 ≤ 1500 token **或** 活跃工具 ≤ 10 个。
 * @returns {{enter:boolean, reason:string, baselineTokens:number, activeTools:number}}
 */
export function passThroughEnter(baselineTokens, activeTools, opts = {}) {
  const tokenThreshold = opts.tokenThreshold ?? 1500
  const toolCountMax = opts.toolCountMax ?? 10
  const byToken = baselineTokens <= tokenThreshold
  const byCount = activeTools <= toolCountMax
  return {
    enter: byToken || byCount,
    reason: byToken ? 'baseline_token_below' : byCount ? 'tool_count_below' : 'above_both',
    baselineTokens,
    activeTools,
  }
}

/**
 * 直通退出判据：全量基线 > 1500 token **且** 活跃工具 > 10 个、持续 exitDays(7) 日并复测确认。
 * 裁定 TR-04：SPEC 问题清单 C6 指出「持续七日」起算点未定义。
 * 本包口径 = 以「首次同时超阈值的自然日」为起算点，连续满足 exitDays 天即退出；
 * 中途任一日回落则起算点清零。调用方传入按日聚合的连续超阈值天数。
 */
export function passThroughExit(consecutiveDaysOver, opts = {}) {
  const exitDays = opts.exitDays ?? 7
  return { exit: consecutiveDaysOver >= exitDays, consecutiveDaysOver, need: exitDays }
}

// ── §6.11 高危工具 ──────────────────────────────────────────────────────────

/** 六类高危能力（SPEC §6.11 ⑤，逐字）。命中任一即导入时强制 `risk_level >= 70`。 */
export const HIGH_RISK_CAPABILITIES = Object.freeze([
  '写入或删除本地/远端数据',
  '执行命令或脚本',
  '发起支付或下单',
  '对外发送消息或邮件',
  '修改系统或安全配置',
  '访问凭据与密钥',
])

// 六条与 HIGH_RISK_CAPABILITIES 一一对应（索引对齐，勿增删条目，只扩内容）。
// 扩充原因（P0-2，实盘证据）：原表以中文动词为主，英文描述几乎打不中 ——
// `mcp__github__merge_pull_request`(Merge a pull request)、`create_repository`、
// `mcp__wincu__windows_computer_use_click` 全部被判 0 分，等于高危工具免确认。
// 英文动词一律加词边界（`\b`），避免 "runtime" 命中 "run"、"message" 误伤之外还要防
// "created_at" 之类标识符串进来。
const HIGH_RISK_PATTERNS = Object.freeze([
  /(?:\bwrite\b|\bwrites\b|\bwriting\b|\bdelete\b|\bdelete[ds]\b|\bdeleting\b|\bremove\b|\bremove[ds]\b|\bremoving\b|\bdrop\b|\bunlink|\btruncate|\brmdir|\boverwrite|\bmerge\b|\bmerges\b|\bmerging\b|\bpush\b|\bpushes\b|\bpushing\b|\bmove\b|\bmoves\b|\bmoving\b|\brename\b|\brenames\b|\brenaming\b|\bupload|\bpatch\w*|\binsert|\bappend|\bcreate\b|\bcreates\b|\bcreating\b|\bupdate\b|\bupdates\b|\bupdating\b|写入|删除|移除|覆盖|合并|推送|上传|重命名|新建|创建|更新|保存)/i,
  /(?:powershell|\bexec\b|\bexecs\b|\bexecute[ds]?\b|\bexecuting\b|\bspawn|\bshell\b|\bbash\b|\bcmd\b|\bcommands?\b|\bscripts?\b|\brun\b|\bruns\b|\brunning\b|\blaunch\w*|\binstall\w*|\buninstall\w*|运行|执行|脚本|启动|安装|卸载)/i,
  /(?:\bpay\b|\bpayment\w*|\bcheckout\b|\border[ds]?\b|\bpurchase\w*|\bbuy\b|\bbuys\b|\btransaction\w*|支付|下单|购买|交易)/i,
  /(?:\bsend\b|\bsends\b|\bsending\b|\bemail\w*|\bmail\b|\bnotify\b|\bnotification\w*|\bsms\b|\bpublish\w*|\bcomments?\b|\breply\b|\breplies\b|发送|邮件|消息|通知|发布|评论|回复)/i,
  /(?:\bconfig\w*|\bconfigure[ds]?\b|\bsettings?\b|\bpermission\w*|\bfirewall\b|\bregistr(?:y|ies)\b|\bgrant\w*|\brevoke\w*|\bapprove[ds]?\b|\bapproval\w*|\bpolicy\b|配置|系统设置|安全配置|权限|授权|审批)/i,
  /(?:\bcredential\w*|\bsecrets?\b|\btokens?\b|\bpasswords?\b|\bpasswd\b|apikey|api_key|keychain|凭据|密钥|口令|密码)/i,
])

/**
 * MCP 服务器级默认风险下限（P0-2 ②）。
 *
 * 存在理由：单卡描述是**上游服务器写的散文**，同一个服务器的能力面高度一致（能点、能写、
 * 能建仓），只靠关键词会漏；而漏判的代价是「高危工具免确认」。这里按服务器给保守下限，
 * **只升不降**（导入方声明更高值时保持更高值），且下限一律 < 70，不把整个服务器一票打成高危，
 * 只保证「有写/执行/交互能力的服务器」不会停在 0 分。
 *
 * 只列确有写/执行/交互能力的服务器；search / weather / time / sequential_thinking 这类纯读
 * 服务器不入表（实测它们全为只读，加下限只会制造噪音）。
 */
export const MCP_SERVER_RISK_FLOOR = Object.freeze({
  wincu: 60, // 桌面/浏览器实操：点击、输入、启动应用、关闭窗口
  github: 50, // 建仓、推文件、合 PR、发评论
  notion: 50, // 改页面/库内容、发评论
  filesystem: 50, // 写/移动/删除本地文件
  memory: 40, // 改知识图谱实体与关系
})

/** 从 `mcp__<server>__<tool>` 里取服务器名（服务器名可能含下划线，如 sequential_thinking）。 */
export function mcpServerOf(name) {
  const m = /^mcp__([^]+)$/.exec(String(name ?? ''))
  if (!m) return null
  const rest = m[1]
  const cut = rest.indexOf('__')
  return cut > 0 ? rest.slice(0, cut) : null
}

/** 工具名的服务器级风险下限（非 MCP / 未登记服务器 → 0）。 */
export function serverRiskFloor(name) {
  const s = mcpServerOf(name)
  return s && MCP_SERVER_RISK_FLOOR[s] ? MCP_SERVER_RISK_FLOOR[s] : 0
}

/**
 * 高危定级（SPEC §6.11 ⑤）：由工具卡描述、schema 与来源声明三项判定；
 * 判定不确定一律按高危处理（fail-safe 就高）。
 * @returns {{riskLevel:number, reasons:string[], forced:boolean}}
 */
export function classifyRisk(card, opts = {}) {
  const declared = Number(card.risk_level) || 0
  const riskHigh = opts.riskHigh ?? RISK_HIGH
  const hay = [
    card.name,
    card.desc_short,
    card.desc_full,
    card.source,
    card.parameters ? JSON.stringify(card.parameters) : '',
  ]
    .filter(Boolean)
    .join('\n')
  const reasons = []
  HIGH_RISK_PATTERNS.forEach((re, i) => {
    if (re.test(hay)) reasons.push(HIGH_RISK_CAPABILITIES[i])
  })
  // ② 服务器级下限（P0-2）：关键词未命中时按服务器能力兜底，只升不降。
  const floor = serverRiskFloor(card.name)
  if (floor > declared) reasons.push(`mcp_server_floor:${mcpServerOf(card.name)}`)
  const base = Math.max(declared, floor)
  if (!reasons.length) return { riskLevel: base, reasons, forced: false }
  // 命中任一能力 → 强制 ≥ 70，不得由导入方下调
  return { riskLevel: Math.max(base, riskHigh), reasons, forced: true }
}

/**
 * 高危 pinned 延迟生效（SPEC §6.11 CO-R-02）：确认后需经 24 小时冷却方可生效。
 * @param {number} confirmedAtMs
 * @param {number} nowMs
 * @param {{delayH?:number}} [opts]
 */
export function pinEffective(confirmedAtMs, nowMs, opts = {}) {
  const delayH = opts.delayH ?? 24
  const readyAt = confirmedAtMs + delayH * 3600_000
  return { effective: nowMs >= readyAt, readyAt, remainMs: Math.max(0, readyAt - nowMs) }
}

/**
 * 高危 pinned 复核逾期（SPEC §6.11：每 30 天须复核一次，逾期未复核自动退出 pinned）。
 */
export function pinRecheckDue(lastReviewMs, nowMs, opts = {}) {
  const days = opts.recheckDays ?? 30
  const dueAt = lastReviewMs + days * 86400_000
  return { due: nowMs >= dueAt, dueAt, overdueDays: Math.max(0, Math.floor((nowMs - dueAt) / 86400_000)) }
}

/**
 * 会话级高危确认缓存（SPEC §6.11 ③ / CO-R-05）：单会话条目上限 16 条，超出按最久未用淘汰。
 * @param {{entries:{tool_id:string, confirmed_at:number}[], cap?:number}} cache
 * @param {string} toolId
 * @param {number} nowMs
 */
export function withHighRiskConfirm(cache, toolId, nowMs, opts = {}) {
  const cap = opts.cap ?? 16
  const entries = [...(cache?.entries ?? [])]
  const idx = entries.findIndex((e) => e.tool_id === toolId)
  if (idx >= 0) {
    entries[idx] = { tool_id: toolId, confirmed_at: nowMs }
  } else {
    entries.push({ tool_id: toolId, confirmed_at: nowMs })
  }
  // 最久未用淘汰（confirmed_at 升序，保留最新 cap 条）
  const sorted = [...entries].sort((a, b) => b.confirmed_at - a.confirmed_at)
  return { entries: sorted.slice(0, cap), cap, evicted: Math.max(0, entries.length - cap) }
}

export function hasHighRiskConfirm(cache, toolId) {
  return (cache?.entries ?? []).some((e) => e.tool_id === toolId)
}

// ── §6.4 线上复筛 ────────────────────────────────────────────────────────────

/**
 * 复筛输出解析与合法性校验（SPEC §6.4 六条约束）。
 * @param {string|object} raw 复筛原始输出
 * @param {{candidateIds:string[], pinnedCount:number, finalMax?:number, confidenceFloor?:number}} p
 * @returns {{ok:boolean, selected:string[], confidence:number, reason:string, emptyLegal:boolean}}
 */
export function parseRescreen(raw, p) {
  const floor = p.confidenceFloor ?? 0.6
  const finalMax = p.finalMax ?? 8
  const candidateSet = new Set(p.candidateIds ?? [])
  let obj = raw
  if (typeof raw === 'string') {
    // 真实模型常把 JSON 包在 ```json 围栏里或前后带说明文字，这里先削到第一个 { 到最后一个 }
    let text = raw.trim()
    const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i)
    if (fence?.[1]) text = fence[1].trim()
    const s = text.indexOf('{')
    const e = text.lastIndexOf('}')
    if (s >= 0 && e > s) text = text.slice(s, e + 1)
    try {
      obj = JSON.parse(text)
    } catch {
      return { ok: false, selected: [], confidence: 0, reason: 'parse_failed', emptyLegal: false }
    }
  }
  if (!obj || typeof obj !== 'object') {
    return { ok: false, selected: [], confidence: 0, reason: 'not_object', emptyLegal: false }
  }
  // 键名容忍：模型常写 ids / tools 代替 selected（协议不变，只做同义收口）
  const selected = obj.selected ?? obj.ids ?? obj.tools ?? obj.tool_ids ?? obj.toolIds
  const confidence = Number(obj.confidence)
  if (!Array.isArray(selected)) {
    return { ok: false, selected: [], confidence: 0, reason: 'selected_not_array', emptyLegal: false }
  }
  // ① 只能引用候选内 tool_id（越界即判非法输出）② 条数 ≤ finalMax − pinned
  for (const id of selected) {
    if (!candidateSet.has(String(id))) {
      return { ok: false, selected: [], confidence: 0, reason: `out_of_candidates:${id}`, emptyLegal: false }
    }
  }
  if (selected.length > Math.max(0, finalMax - (p.pinnedCount ?? 0))) {
    return { ok: false, selected: [], confidence: 0, reason: 'too_many_selected', emptyLegal: false }
  }
  if (!Number.isFinite(confidence) || confidence < floor) {
    return { ok: false, selected: [], confidence: Number.isFinite(confidence) ? confidence : 0, reason: 'confidence_below_floor', emptyLegal: false }
  }
  // ④ 空集为合法输出
  return {
    ok: true,
    selected: selected.map(String),
    confidence,
    reason: selected.length === 0 ? MARK.EMPTY_LEGAL : 'ok',
    emptyLegal: selected.length === 0,
  }
}

/** 建议缓存是否并入本轮候选（SPEC §6.4 ⑥：问题相似度 ≥ 0.5 才并入）。 */
export function suggestionApplicable(cache, question, opts = {}) {
  const minSim = opts.suggestionMinSim ?? 0.5
  if (!cache) return { apply: false, sim: 0, reason: 'no_cache' }
  const sim = shingleSim(cache.question_sim_base ?? '', question ?? '')
  return sim >= minSim
    ? { apply: true, sim: round6(sim), reason: 'sim_ok' }
    : { apply: false, sim: round6(sim), reason: 'sim_below' }
}

/** 复筛输入提示词（SPEC §6.4：问题原文 + 候选短卡；模板入版本锁）。 */
export function buildRescreenPrompt(question, candidates, pinnedNames = []) {
  const lines = (candidates ?? []).map((c) => `- ${c.tool_id} | ${c.name} | ${c.desc_short ?? ''}`)
  const pin = pinnedNames.length ? `\n常驻工具（不在可选范围内）：${pinnedNames.join(', ')}` : ''
  return [
    '你是工具筛选器。只允许从下面的候选中选择，不得虚构工具名。',
    `问题：${question}`,
    '候选：',
    ...lines,
    pin,
    '输出严格 JSON：{"selected":["<tool_id>"],"confidence":<0-1>}',
    '若本问题不需要任何工具，输出 {"selected":[],"confidence":<0-1>}。',
    // 召回路径（候选由全表兜底送来）必须允许"都不匹配"，否则闲聊问句也会被硬塞一个工具
    '宁缺勿滥：只有候选确实能完成该问题才选；闲聊、问天气、问常识这类问题一律返回空数组。',
    'confidence 表示你对自己选择的把握，勉强相关的不要给高分。',
  ].join('\n')
}

/**
 * 编号协议复筛提示词（L1-1.1）。
 *
 * 旧协议要求模型回 tool_id 原文（形如 `mcp__search__search_with_synthesis`），
 * 一个字符不对就整条判废；实测输出只有 9–13 token，省下来的 token 都花在复述
 * 长 id 上。这里改成"候选带序号、只回序号"，把匹配工作交回本地。
 */
export function buildRescreenPromptIndexed(question, candidates, pinnedNames = []) {
  const lines = (candidates ?? []).map((c, i) => `${i + 1}. ${c.name} — ${c.desc_short ?? ''}`)
  const pin = pinnedNames.length ? `\n常驻工具（不在可选范围内，不要选）：${pinnedNames.join(', ')}` : ''
  return [
    '你是工具筛选器。只能从下面的编号中选择，不要输出工具名。',
    `问题：${question}`,
    '候选：',
    ...lines,
    pin,
    '输出严格 JSON：{"picked":[<编号>],"confidence":<0-1>}',
    '若本问题不需要任何工具，输出 {"picked":[],"confidence":<0-1>}。',
    '宁缺勿滥：闲聊、问天气、问常识这类问题一律返回空数组。',
    'confidence 表示你对自己选择的把握，勉强相关的不要给高分。',
  ].join('\n')
}

/**
 * 编号协议解析（L1-1.1）。
 *
 * 与 {@link parseRescreen} 的关键差别是**容错粒度**：越界编号、非数字、重复编号
 * 逐条丢弃并计数，而不是让一个坏编号废掉整轮复筛；只有"完全解析不出来"和
 * "置信度低于地板"才判非法。条数超限按置信度上限截断，不判废。
 *
 * @param {string|object} raw
 * @param {{candidateIds:string[], pinnedCount:number, finalMax?:number, confidenceFloor?:number}} p
 */
export function parseRescreenIndexed(raw, p) {
  const floor = p.confidenceFloor ?? 0.6
  const finalMax = p.finalMax ?? 8
  const ids = Array.isArray(p.candidateIds) ? p.candidateIds : []
  const maxPick = Math.max(0, finalMax - (p.pinnedCount ?? 0))
  let obj = raw
  if (typeof raw === 'string') {
    let text = raw.trim()
    const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i)
    if (fence?.[1]) text = fence[1].trim()
    const s = text.indexOf('{')
    const e = text.lastIndexOf('}')
    if (s >= 0 && e > s) text = text.slice(s, e + 1)
    try {
      obj = JSON.parse(text)
    } catch {
      return { ok: false, selected: [], confidence: 0, reason: 'parse_failed', emptyLegal: false, dropped: 0, truncated: false }
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return { ok: false, selected: [], confidence: 0, reason: 'not_object', emptyLegal: false, dropped: 0, truncated: false }
  }
  // 键名容忍：picked / indices / ids / selected 都接受；元素可以是数字或数字字符串。
  const rawPicked = obj.picked ?? obj.indices ?? obj.ids ?? obj.selected
  if (!Array.isArray(rawPicked)) {
    return { ok: false, selected: [], confidence: 0, reason: 'picked_not_array', emptyLegal: false, dropped: 0, truncated: false }
  }
  const confidence = Number(obj.confidence)
  const seen = new Set()
  const picked = []
  let dropped = 0
  for (const item of rawPicked) {
    const n = typeof item === 'number' ? item : Number(String(item).trim())
    if (!Number.isInteger(n) || n < 1 || n > ids.length) {
      dropped += 1
      continue
    }
    const id = String(ids[n - 1])
    if (seen.has(id)) continue
    seen.add(id)
    picked.push(id)
  }
  const truncated = picked.length > maxPick
  const selected = truncated ? picked.slice(0, maxPick) : picked
  if (!Number.isFinite(confidence) || confidence < floor) {
    return {
      ok: false,
      selected: [],
      confidence: Number.isFinite(confidence) ? confidence : 0,
      reason: 'confidence_below_floor',
      emptyLegal: false,
      dropped,
      truncated,
    }
  }
  return {
    ok: true,
    selected,
    confidence,
    reason: selected.length === 0 ? MARK.EMPTY_LEGAL : 'ok',
    emptyLegal: selected.length === 0,
    dropped,
    truncated,
  }
}

// ── §6.7 子智能体 ────────────────────────────────────────────────────────────

/** 子智能体最终上限（含 pinned）。 */
export const SUB_MAX = 6

// ── §3.1 工具卡校验 ─────────────────────────────────────────────────────────

/**
 * 注册期 schema 强制校验（SPEC §7.4 / §3.1），非法即拒绝注册（E_SCHEMA）。
 * @returns {{ok:boolean, errors:string[]}}
 */
export function validateCard(card) {
  const errors = []
  const name = String(card?.name ?? '')
  if (!NAME_RE.test(name)) errors.push(`name 不匹配 ${NAME_RE.source}：${JSON.stringify(name)}`)
  const desc = String(card?.desc_full ?? card?.desc_short ?? '')
  if (!desc) errors.push('description 必填')
  if (desc.length > 1024) errors.push(`description 超 1024 字符：${desc.length}`)
  if (card?.source !== undefined && !SOURCES.includes(card.source)) {
    errors.push(`source 必须是 ${SOURCES.join('/')} 之一：${card.source}`)
  }
  const params = card?.parameters
  if (params !== undefined) {
    if (!params || typeof params !== 'object' || Array.isArray(params)) errors.push('parameters 必须是 JSON Schema object')
    else if (params.type !== undefined && params.type !== 'object') errors.push('parameters.type 必须是 object')
    else if (hasDeepCombinator(params)) errors.push('oneOf/anyOf 嵌套超过一层')
    else if (hasExternalRef(params)) errors.push('parameters 含外部 $ref')
  }
  if (card?.desc_short !== undefined) {
    const n = String(card.desc_short).length
    if (n < 20 || n > 100) errors.push(`desc_short 必须 20–100 字：${n}`)
  }
  return { ok: errors.length === 0, errors }
}

function hasDeepCombinator(node, depth = 0) {
  if (!node || typeof node !== 'object') return false
  if (node.oneOf || node.anyOf) {
    if (depth >= 1) return true
    const branches = node.oneOf ?? node.anyOf
    if (Array.isArray(branches)) return branches.some((b) => hasDeepCombinator(b, depth + 1))
  }
  for (const v of Object.values(node)) {
    if (Array.isArray(v)) {
      if (v.some((x) => hasDeepCombinator(x, depth))) return true
    } else if (v && typeof v === 'object') {
      if (hasDeepCombinator(v, depth)) return true
    }
  }
  return false
}

function hasExternalRef(node) {
  if (!node || typeof node !== 'object') return false
  if (typeof node.$ref === 'string' && !node.$ref.startsWith('#')) return true
  for (const v of Object.values(node)) {
    if (Array.isArray(v)) {
      if (v.some((x) => hasExternalRef(x))) return true
    } else if (v && typeof v === 'object') {
      if (hasExternalRef(v)) return true
    }
  }
  return false
}

/** 短卡投影（SPEC §3.1.2：短卡永不进入上下文，仅供筛选与面板）。 */
export function toShortCard(card) {
  return {
    tool_id: card.tool_id,
    name: card.name,
    desc_short: card.desc_short ?? '',
    source: card.source ?? 'plugin',
    pinned: card.pinned === true,
    enabled: card.enabled !== false,
    use_count_30d: Number(card.use_count_30d) || 0,
  }
}

/** 全卡内容哈希（SPEC §3.1 `hash`：注入前逐工具核对，不符即拒绝注入并记 E_TOOL_UNREGISTERED）。 */
export function cardHashInput(card) {
  return JSON.stringify({
    name: card.name,
    desc_short: card.desc_short ?? '',
    desc_full: card.desc_full ?? '',
    parameters: card.parameters ?? null,
    source: card.source ?? null,
  })
}

// ── §6.13 数据结构形状 ──────────────────────────────────────────────────────

export function newStickyState() {
  return { mode: STICKY_MODE.UPDATED, jaccard: 0, prev_question_hash: null, prev_question_text: null }
}

export function newMissState() {
  return { level1_count: 0, level2_count: 0, level3_count: 0, catalog_fallback: false, catalog_disabled: false }
}

export function newDegradeState() {
  return { level: DEGRADE_LEVEL.RESCREEN, timeout_flag: false, degraded_flag: false }
}
