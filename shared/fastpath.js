/**
 * 三单同源快答判定器（记忆 §10 / 工具路由 §6.10 / 进化 §8.5）。
 *
 * 三插件**各自独立执行同一判定**、互不依赖；规则版本号入三单版本锁，
 * 规则包经写链路与人工确认后热重载（`registry/policy/fastpath.json`）。
 *
 * 裁定 D-06（规则包形态）：SPEC 要求规则包是一个 JSON 文件、四类词表 + 工具触发词表 +
 * 别名表 + 记忆指涉词表 + 多意图连接词表 + 否定纠正词表 + 规则版本 + 豁免清单。
 * 本模块**内置一份与 SPEC 语义一致的默认规则包**（`DEFAULT_RULE_PACK`），
 * 磁盘上的 `fastpath.json` 覆盖它。这样三单在 P0/P1（规则包尚未经人工确认落盘）也能跑同一判定，
 * 且默认规则包同样过构建期词表一致性硬校验（同一词条不得出现在两个及以上词表，唯一例外见 D-07）。
 *
 * 裁定 D-07（词表重叠唯一例外）：SPEC 只允许「否定纠正词表」与「记忆指涉词表」重叠，
 * 且须登记豁免清单并说明裁决优先级。本模块的裁决优先级固定为
 * **记忆指涉词表 > 否定纠正词表**（记忆指涉命中即强制全链路，否定纠正只在「上一轮为轻量轮」时才有意义）。
 *
 * 裁定 D-08（M-02：判定开销「≤50 ms」与硬超时 80 ms）：两者是不同口径，不冲突——
 * 50 ms 是 P95 目标预算（`judge_budget_ms`），80 ms 是异常熔断硬超时（`judge_hard_timeout_ms`）。
 * 判定器输出超 80 ms 即按异常处置（强制不命中、记 WARN、不计入指标样本）。
 *
 * 关键不变量：
 *   - 判定位于链路**最前端**，先于问题沿用快判、embed、初筛、复筛
 *   - 纯本地规则计算、零模型调用、零 embed
 *   - 命中快答 → 零工具注入（**pinned 一并不注入**）、零子块追加、零信号采集
 *   - 命中轻任务 → 仅注入唯一定位工具 + pinned
 *   - 词表缺失/加载失败 → **fail-safe 走全链路并告警**（绝不快答）
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { effectiveChars } from './db.js'
import { sha256 } from './fsx.js'

export const RULE_VERSION = 1

/** 四类快答类别（封闭清单，不得增删）。 */
export const FASTPATH_CATEGORIES = Object.freeze(['greet', 'thanks', 'chitchat', 'commonsense'])

/** 词表规模上限（`fastpath.limits`），构建期硬校验。 */
export const TABLE_LIMITS = Object.freeze({
  toolTrigger: 120,
  toolAlias: 200,
  memoryRef: 60,
  negation: 40,
  categoryEach: 40,
  total: 600,
})

/**
 * 默认规则包。键名即 SPEC §6.10.3 的词表名。
 * 规模均远低于上限，便于后续人工扩充后仍过校验。
 */
export const DEFAULT_RULE_PACK = Object.freeze({
  ruleVersion: RULE_VERSION,
  // 工具触发词表（命令式动词）：命中即否定「无工具语义」
  toolTrigger: [
    '查', '搜', '搜索', '检索', '读', '读取', '写', '写入', '打开', '运行', '执行',
    '分析', '生成', '删除', '修改', '导出', '导入', '部署', '安装', '下载', '上传',
    '创建', '新建', '编辑', '保存', '复制', '移动', '重命名', '编译', '构建', '测试',
    '启动', '停止', '重启', '连接', '发送', '提交', '推送', '拉取', '克隆', '查看',
  ],
  // 工具别名表：别名 → 工具名（用于轻任务唯一定位）
  toolAlias: {},
  // 记忆指涉词表（两分支共同要求「不命中」）
  memoryRef: [
    '上次', '之前', '刚才', '我们说过', '记不记得', '前面提到', '还记得', '上次那个',
    '之前那个', '老规矩', '照旧', '像上次', '按之前', '上次你', '之前你', '你还记得',
  ],
  // 否定纠正词表（用户纠正；与 memoryRef 允许重叠，见 D-07）
  negation: [
    '不对', '错了', '不是', '重来', '换一个', '别这样', '不要', '不用', '错了不是',
    '你搞错', '不是这个', '再想想', '重来一次',
  ],
  // 四类快答类别词表
  categories: {
    greet: ['你好', '您好', 'hi', 'hello', 'hey', '在吗', '在不在', '早上好', '下午好', '晚上好', '嗨'],
    thanks: ['谢谢', '多谢', '感谢', 'thx', 'thanks', 'thank you', '辛苦了', '麻烦你了', '收到谢谢'],
    chitchat: [
      '你是谁', '你叫什么', '你能做什么', '你会什么', '聊聊', '无聊', '在干嘛', '在做什么',
      '今天天气', '天气怎么样', '讲个笑话', '开心吗', '累不累',
    ],
    commonsense: [
      '什么是', '为什么', '怎么理解', '解释一下', '区别是什么', '是什么原理', '什么意思',
      '有哪些', '有什么不同', '简单说', '通俗讲',
    ],
  },
  // 多意图连接词（命中即轻任务一律不命中）
  multiIntent: ['然后', '接着', '并且', '再然后', '之后', '随后', '同时', '另外', '还有', '以及', '顺便'],
  // 豁免清单（登记允许重叠的词条，值 = 裁决优先级说明）
  overlaps: {
    allowed: [['negation', 'memoryRef']],
    priority: 'memoryRef > negation',
  },
  // 轻任务不得命中的其它硬性条件由调用方传入的 toolIndex 判定（观察态/停用/高危）
})

/** 判定结果。 */
export const LANE = Object.freeze({ CHAT: 'chat', LIGHT_TOOL: 'light_tool', FULL: 'full' })

/**
 * 归一化文本：去空白、去标点、小写。用于长度计数与相似度。
 * @param {string} text
 */
export function normalizeText(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '')
}

/**
 * 字符 shingle 相似度（问题沿用快判用，纯文本、不经 embed）。
 * 3-gram Jaccard。长度不足 3 时退化为 2-gram，再不足退化为全等。
 * @param {string} a
 * @param {string} b
 * @returns {number} 0–1
 */
export function shingleSim(a, b) {
  const na = normalizeText(a)
  const nb = normalizeText(b)
  if (!na || !nb) return 0
  if (na === nb) return 1
  const grams = (s, n) => {
    const out = new Set()
    if (s.length < n) {
      out.add(s)
      return out
    }
    for (let i = 0; i + n <= s.length; i++) out.add(s.slice(i, i + n))
    return out
  }
  const n = Math.min(na.length, nb.length) >= 3 ? 3 : 2
  const ga = grams(na, n)
  const gb = grams(nb, n)
  let inter = 0
  for (const g of ga) if (gb.has(g)) inter += 1
  const union = ga.size + gb.size - inter
  return union === 0 ? 0 : inter / union
}

/** 词表命中检测（子串匹配，词表已归一化）。 */
function hitsAny(normalized, words) {
  if (!Array.isArray(words) || !words.length) return false
  for (const w of words) {
    const nw = normalizeText(w)
    if (nw && normalized.includes(nw)) return true
  }
  return false
}

/** 代码块 / 路径 / 附件 / 选中文本 等强工具语义特征。 */
export function hasToolArtifact(text) {
  const s = String(text ?? '')
  if (!s) return false
  if (/```/.test(s)) return true // 代码块
  if (/`[^`\n]+`/.test(s)) return true // 行内代码
  if (/(?:^|[\s"'(])(?:[A-Za-z]:[\\/]|\.{0,2}\/)[^\s"')]{2,}/.test(s)) return true // 路径
  if (/\b[\w-]+\.(?:js|ts|json|md|py|ps1|yml|yaml|html|css|db|sqlite|log|txt|csv|xlsx|docx|pptx|png|jpg)\b/i.test(s)) return true // 文件名
  if (/\b(?:附件|attachment|附上|这个文件|选中|selected)\b/i.test(s)) return true
  if (/^\s*\d+\s*[.、)]\s+/m.test(s)) return true // 有序步骤列表
  return false
}

/**
 * 规则包构建期硬校验。任一不通过即判构建失败、禁止发布。
 * @param {object} pack
 * @returns {{ok:boolean, errors:string[], warnings:string[]}}
 */
export function validateRulePack(pack) {
  const errors = []
  const warnings = []
  if (!pack || typeof pack !== 'object') return { ok: false, errors: ['rule pack missing'], warnings }
  if (pack.ruleVersion !== RULE_VERSION) {
    errors.push(`ruleVersion mismatch: expected ${RULE_VERSION}, got ${pack.ruleVersion}`)
  }

  const tables = {
    toolTrigger: pack.toolTrigger ?? [],
    toolAlias: Object.keys(pack.toolAlias ?? {}),
    memoryRef: pack.memoryRef ?? [],
    negation: pack.negation ?? [],
    multiIntent: pack.multiIntent ?? [],
  }
  for (const [cat, words] of Object.entries(pack.categories ?? {})) tables[`category:${cat}`] = words

  // 1) 规模上限
  const counts = {
    toolTrigger: tables.toolTrigger.length,
    toolAlias: tables.toolAlias.length,
    memoryRef: tables.memoryRef.length,
    negation: tables.negation.length,
    categoryEach: Math.max(0, ...FASTPATH_CATEGORIES.map((c) => (tables[`category:${c}`] ?? []).length)),
  }
  for (const [k, v] of Object.entries(counts)) {
    if (v > TABLE_LIMITS[k]) errors.push(`table ${k} exceeds limit: ${v} > ${TABLE_LIMITS[k]}`)
  }
  const total = Object.values(tables).reduce((a, t) => a + t.length, 0)
  if (total > TABLE_LIMITS.total) errors.push(`total entries exceed limit: ${total} > ${TABLE_LIMITS.total}`)

  // 2) 四类类别必须齐备且封闭
  const declared = Object.keys(pack.categories ?? {}).sort()
  const expected = [...FASTPATH_CATEGORIES].sort()
  if (JSON.stringify(declared) !== JSON.stringify(expected)) {
    errors.push(`categories must be exactly ${expected.join(',')}; got ${declared.join(',') || '(none)'}`)
  }

  // 3) 词条跨表唯一（唯一例外 = negation ∩ memoryRef，须登记豁免）
  const allowed = new Set()
  for (const [a, b] of pack.overlaps?.allowed ?? []) {
    allowed.add(`${a}|${b}`)
    allowed.add(`${b}|${a}`)
  }
  const seen = new Map()
  for (const [tableName, words] of Object.entries(tables)) {
    for (const w of words) {
      const nw = normalizeText(w)
      if (!nw) {
        errors.push(`empty entry in table ${tableName}`)
        continue
      }
      const prev = seen.get(nw)
      if (prev && prev !== tableName) {
        const key = `${prev}|${tableName}`
        if (!allowed.has(key)) {
          errors.push(`entry "${nw}" appears in both ${prev} and ${tableName} (not in overlap allow-list)`)
        } else {
          warnings.push(`allowed overlap "${nw}": ${prev} / ${tableName}`)
        }
      } else if (!prev) {
        seen.set(nw, tableName)
      }
    }
  }

  // 4) 豁免清单必须写明裁决优先级
  if ((pack.overlaps?.allowed ?? []).length && !pack.overlaps?.priority) {
    errors.push('overlaps.allowed present but overlaps.priority (adjudication order) is missing')
  }

  return { ok: errors.length === 0, errors, warnings, counts, total }
}

/**
 * 判定器输入。
 * @typedef {object} JudgeInput
 * @property {string} text 用户消息或子任务描述
 * @property {string} sessionId
 * @property {string} [domainId]
 * @property {number} [turn] 当前轮次号
 * @property {boolean} [inCooldown] 调用方已判定处于冷却窗口
 * @property {boolean} [hasActiveSubtask] 会话存在活跃子任务
 * @property {boolean} [prevSupplement] 上一轮发生补注入
 * @property {boolean} [prevWasLight] 上一轮为轻量轮（供否定纠正判定）
 * @property {Array<{toolId:string,name:string,enabled:boolean,status:string,riskLevel:number,pinned:boolean,aliases?:string[]}>} [toolIndex] 轻任务唯一定位用
 * @property {boolean} [judgeError] 判定器自身异常（词表缺失等），fail-safe 走全链路
 */

/**
 * 判定器输出。
 * @typedef {object} JudgeResult
 * @property {'chat'|'light_tool'|'full'} lane
 * @property {string|null} category 快答类别（lane=chat 时）
 * @property {string|null} toolId 唯一定位工具（lane=light_tool 时）
 * @property {number} ruleVersion
 * @property {boolean} cooldown 本轮是否处于冷却
 * @property {string|null} reason 判定依据（供决策日志与面板）
 * @property {boolean} escaped 是否触发逃逸入口（由调用方在下一轮置位）
 */

/**
 * 执行快答判定。**纯本地、零模型调用**。
 * @param {JudgeInput} input
 * @param {object} [rulePack]
 * @param {{maxChars?:number, lightTool?:boolean, highRiskBlock?:boolean, riskHighThreshold?:number}} [opts]
 * @returns {JudgeResult}
 */
export function judgeFastPath(input, rulePack = DEFAULT_RULE_PACK, opts = {}) {
  const maxChars = opts.maxChars ?? 50
  const lightTool = opts.lightTool ?? true
  const highRiskBlock = opts.highRiskBlock ?? true
  const riskHigh = opts.riskHighThreshold ?? 70
  const base = { ruleVersion: rulePack?.ruleVersion ?? RULE_VERSION, cooldown: false, escaped: false }

  // 豁免条件：任一成立即强制全链路，不再判定
  if (input.judgeError) {
    return { ...base, lane: LANE.FULL, category: null, toolId: null, reason: 'judge_error_failsafe' }
  }
  if (input.inCooldown) {
    return { ...base, lane: LANE.FULL, category: null, toolId: null, reason: 'cooldown_window', cooldown: true }
  }
  if (input.hasActiveSubtask) {
    return { ...base, lane: LANE.FULL, category: null, toolId: null, reason: 'active_subtask' }
  }
  if (input.prevSupplement) {
    return { ...base, lane: LANE.FULL, category: null, toolId: null, reason: 'prev_supplement_injection' }
  }

  const raw = String(input.text ?? '')
  const norm = normalizeText(raw)
  if (!norm) {
    return { ...base, lane: LANE.FULL, category: null, toolId: null, reason: 'empty_text' }
  }

  // 长度阈值：去除空白与标点后 ≤ maxChars
  const eff = effectiveChars(raw)
  if (eff > maxChars) {
    return { ...base, lane: LANE.FULL, category: null, toolId: null, reason: `length_exceeded:${eff}>${maxChars}` }
  }

  const memoryRefHit = hitsAny(norm, rulePack.memoryRef)
  const toolTriggerHit = hitsAny(norm, rulePack.toolTrigger)
  const multiIntentHit = hitsAny(norm, rulePack.multiIntent)
  const artifactHit = hasToolArtifact(raw)
  const negationHit = hitsAny(norm, rulePack.negation)

  // 记忆指涉：两分支共同要求不命中（D-07：优先级最高）
  if (memoryRefHit) {
    return { ...base, lane: LANE.FULL, category: null, toolId: null, reason: 'memory_reference' }
  }

  // 用户纠正（否定词表命中且上一轮为轻量轮）→ 判为误判，触发冷却
  if (negationHit && input.prevWasLight) {
    return {
      ...base,
      lane: LANE.FULL,
      category: null,
      toolId: null,
      reason: 'user_correction',
      escaped: true,
    }
  }

  // ---- 快答分支 ----
  let hitCategory = null
  for (const cat of FASTPATH_CATEGORIES) {
    if (hitsAny(norm, rulePack.categories?.[cat] ?? [])) {
      hitCategory = cat
      break
    }
  }

  // 混合意图防护：命中类别词表但同时命中工具触发词表 → 从严，直接全链路
  // 工具触发词表优先为唯一裁决口径
  if (hitCategory && (toolTriggerHit || artifactHit)) {
    return {
      ...base,
      lane: LANE.FULL,
      category: null,
      toolId: null,
      reason: 'mixed_intent_tool_trigger_wins',
    }
  }

  if (hitCategory) {
    // 快答四条件同时成立：类别命中 + 长度达标 + 无工具语义 + 无记忆指涉
    return { ...base, lane: LANE.CHAT, category: hitCategory, toolId: null, reason: `chat:${hitCategory}` }
  }

  // ---- 轻任务分支 ----
  if (!lightTool) {
    return { ...base, lane: LANE.FULL, category: null, toolId: null, reason: 'light_tool_disabled' }
  }
  if (!toolTriggerHit) {
    return { ...base, lane: LANE.FULL, category: null, toolId: null, reason: 'no_tool_trigger' }
  }
  if (artifactHit) {
    return { ...base, lane: LANE.FULL, category: null, toolId: null, reason: 'tool_artifact_present' }
  }
  if (multiIntentHit) {
    return { ...base, lane: LANE.FULL, category: null, toolId: null, reason: 'multi_intent' }
  }

  const located = locateUniqueTool(norm, input.toolIndex ?? [], rulePack.toolAlias ?? {})
  if (!located.ok) {
    return { ...base, lane: LANE.FULL, category: null, toolId: null, reason: `light_tool_${located.reason}` }
  }
  if (highRiskBlock && located.tool.riskLevel >= riskHigh) {
    return {
      ...base,
      lane: LANE.FULL,
      category: null,
      toolId: null,
      reason: `light_tool_high_risk:${located.tool.toolId}`,
    }
  }

  return {
    ...base,
    lane: LANE.LIGHT_TOOL,
    category: null,
    toolId: located.tool.toolId,
    reason: `light_tool:${located.tool.toolId}`,
  }
}

/**
 * 轻任务唯一定位：经工具关键词与别名表定位**唯一一个**已启用、非观察态工具（含 pinned）。
 * @returns {{ok:true, tool:object} | {ok:false, reason:string}}
 */
function locateUniqueTool(norm, toolIndex, aliasMap) {
  if (!toolIndex.length) return { ok: false, reason: 'empty_registry' }
  const matched = []
  for (const tool of toolIndex) {
    if (!tool.enabled) continue
    if (tool.status && tool.status !== 'active') continue // 观察态 / 停用一律不命中
    const names = [tool.name, ...(tool.aliases ?? [])]
    // 别名表：alias → toolName
    for (const [alias, target] of Object.entries(aliasMap)) {
      if (target === tool.name) names.push(alias)
    }
    const hit = names.some((n) => {
      const nn = normalizeText(n)
      return nn && norm.includes(nn)
    })
    if (hit) matched.push(tool)
  }
  if (matched.length === 0) return { ok: false, reason: 'no_match' }
  if (matched.length > 1) return { ok: false, reason: `multi_match:${matched.length}` }
  return { ok: true, tool: matched[0] }
}

// ---------------------------------------------------------------------------
// 冷却状态（会话级，四字段）
// ---------------------------------------------------------------------------

/**
 * @typedef {object} SessionState
 * @property {string} sessionId
 * @property {number} cooldownLeft 剩余冷却轮数
 * @property {string|null} escapeType 工具逃逸 / 轻任务执行失败 / 用户纠正
 * @property {number} ruleVersion 冷却触发时的 rule_version
 * @property {number} lastActiveTs 单调时间戳
 * @property {number} ttlDays
 */

export const ESCAPE_TYPES = Object.freeze(['tool_escape', 'light_tool_failure', 'user_correction'])

/** 新建会话状态（新建会话或新建项目域时冷却即清零）。 */
export function newSessionState(sessionId, ruleVersion = RULE_VERSION, ttlDays = 7) {
  return {
    sessionId,
    cooldownLeft: 0,
    escapeType: null,
    ruleVersion,
    lastActiveTs: 0,
    ttlDays,
  }
}

/**
 * 触发逃逸：置冷却 = cooldownTurns，记逃逸类型。
 * @param {SessionState} state
 * @param {string} escapeType
 * @param {number} [cooldownTurns]
 */
export function enterCooldown(state, escapeType, cooldownTurns = 3) {
  if (!ESCAPE_TYPES.includes(escapeType)) throw new Error(`unknown escape type: ${escapeType}`)
  return { ...state, cooldownLeft: cooldownTurns, escapeType, ruleVersion: RULE_VERSION }
}

/**
 * 每轮推进：冷却递减到 0 即恢复判定。
 * @param {SessionState} state
 * @param {number} [monotonicNow]
 */
export function tickCooldown(state, monotonicNow = 0) {
  const next = Math.max(0, (state.cooldownLeft ?? 0) - 1)
  return { ...state, cooldownLeft: next, lastActiveTs: monotonicNow || state.lastActiveTs }
}

/**
 * 会话标识漂移判定：宿主返回的 sessionId 与上一轮不同而上下文未被重置 → 漂移。
 * 漂移处置：丢弃该会话冷却计数（按清零）、记 WARN、不阻断主链路。
 */
export function detectDrift(prevSessionId, nextSessionId, contextReset) {
  if (!prevSessionId || !nextSessionId) return false
  if (prevSessionId === nextSessionId) return false
  return !contextReset
}

/** 判定器超时熔断计数（连续 3 轮或单会话累计 5 轮 → 自动禁用至下次启动）。 */
export class JudgeCircuitBreaker {
  constructor(opts = {}) {
    this.consecutiveMax = opts.consecutive ?? 3
    this.perSessionMax = opts.perSession ?? 5
    this.consecutive = 0
    this.perSession = 0
    this.tripped = false
  }
  /** @param {boolean} timedOut */
  record(timedOut) {
    if (timedOut) {
      this.consecutive += 1
      this.perSession += 1
      if (this.consecutive >= this.consecutiveMax || this.perSession >= this.perSessionMax) this.tripped = true
    } else {
      this.consecutive = 0
    }
    return this.tripped
  }
  reset() {
    this.consecutive = 0
    this.perSession = 0
    this.tripped = false
  }
}

/**
 * 带硬超时的判定执行。
 * 判定器在独立执行上下文运行、硬超时 80 ms；超时即强制不命中、当轮全链路、记 WARN、不计入指标样本。
 * @param {JudgeInput} input
 * @param {object} rulePack
 * @param {object} opts
 * @param {number} [opts.hardTimeoutMs]
 * @param {JudgeCircuitBreaker} [opts.breaker]
 * @returns {Promise<JudgeResult & {elapsedMs:number, timedOut:boolean}>}
 */
export async function judgeWithTimeout(input, rulePack, opts = {}) {
  const hardTimeoutMs = opts.hardTimeoutMs ?? 80
  const breaker = opts.breaker
  const started = performance.now()
  let timer = null
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), hardTimeoutMs)
    if (timer.unref) timer.unref()
  })
  let result = null
  try {
    result = await Promise.race([Promise.resolve(judgeFastPath(input, rulePack, opts)), timeout])
  } catch {
    result = null
  } finally {
    if (timer) clearTimeout(timer)
  }
  const elapsedMs = performance.now() - started
  const timedOut = result === null
  if (breaker) breaker.record(timedOut)
  if (timedOut) {
    return {
      lane: LANE.FULL,
      category: null,
      toolId: null,
      ruleVersion: rulePack?.ruleVersion ?? RULE_VERSION,
      cooldown: false,
      escaped: false,
      reason: `judge_timeout:${hardTimeoutMs}ms`,
      elapsedMs,
      timedOut: true,
    }
  }
  return { ...result, elapsedMs, timedOut: false }
}

// ---------------------------------------------------------------------------
// 用例集（`tests/fastpath_cases.jsonl`，三单共用）
// ---------------------------------------------------------------------------

/**
 * 用例集每行格式：
 * `{"id":"C-001","text":"你好","expect":{"lane":"chat","category":"greet"},"note":"..."}`
 * `{"id":"C-002","text":"读一下 README","expect":{"lane":"light_tool","toolId":"T-READ"},"note":"..."}`
 * `{"id":"C-003","text":"把这个文件改一下然后导出","expect":{"lane":"full"},"note":"..."}`
 */

/**
 * 全量执行用例集。热重载第二步：全部通过方可切换。
 * @param {Array<object>} cases
 * @param {object} rulePack
 * @param {object} opts 传给 judgeFastPath 的 opts
 * @param {(caseId:string)=>JudgeInput} [buildInput] 由调用方补齐 sessionId / toolIndex 等
 * @returns {{ok:boolean, total:number, failed:{id:string, expected:any, actual:any}[]}}
 */
export function runCaseSet(cases, rulePack, opts = {}, buildInput = null) {
  const failed = []
  for (const c of cases ?? []) {
    const input = buildInput
      ? buildInput(c.id, c)
      : { text: c.text, sessionId: 'case', toolIndex: c.toolIndex ?? [] }
    const actual = judgeFastPath(input, rulePack, opts)
    const exp = c.expect ?? {}
    const okLane = exp.lane === undefined || actual.lane === exp.lane
    const okCat = exp.category === undefined || actual.category === exp.category
    const okTool = exp.toolId === undefined || actual.toolId === exp.toolId
    if (!okLane || !okCat || !okTool) {
      failed.push({
        id: c.id,
        expected: exp,
        actual: { lane: actual.lane, category: actual.category, toolId: actual.toolId, reason: actual.reason },
      })
    }
  }
  return { ok: failed.length === 0, total: (cases ?? []).length, failed }
}

/** 解析 jsonl 用例集文件内容。 */
export function parseCases(text) {
  const out = []
  const bad = []
  const lines = String(text ?? '').split('\n')
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim()
    if (!t) continue
    try {
      out.push(JSON.parse(t))
    } catch {
      bad.push({ line: i + 1, text: t.slice(0, 120) })
    }
  }
  return { cases: out, bad }
}

// ---------------------------------------------------------------------------
// AV-04：规则包热重载前置两步校验（三单共用）
// ---------------------------------------------------------------------------

/**
 * 定位共用用例集文件。
 *
 * 裁定 D-23：SPEC（记忆 §10.8 / 工具路由 §6.10.8 / 进化 §8.5）要求用例集**三单共用**
 * 且随包发布，因此权威副本是**套件根**下的 `tests/fastpath_cases.jsonl`
 * （用 `import.meta.url` 反推套件根，与插件子目录无关，三单解析到同一份）。
 *
 * 数据根里的同名文件作为回落（运维可在不重装包的情况下换用例集），
 * 但此时 sha256 校验必须拦住未登记的替换。
 *
 * @param {string} casesRel 相对路径，如 `tests/fastpath_cases.jsonl`
 * @param {string} [dataFallback] 数据根里的候选路径（core.p(casesRel)）
 * @returns {{file:string, source:'package'|'data'}|null}
 */
export function locateCaseSet(casesRel, dataFallback = null) {
  const rel = String(casesRel ?? 'tests/fastpath_cases.jsonl').replace(/^\.?\//, '')
  // shared/fastpath.js → 套件根
  try {
    const suiteRoot = new URL('../', import.meta.url)
    const packaged = new URL(rel, suiteRoot)
    if (existsSync(packaged)) return { file: fileURLToPath(packaged), source: 'package' }
  } catch { /* 落到数据根 */ }
  if (dataFallback && existsSync(dataFallback)) return { file: dataFallback, source: 'data' }
  return null
}

/**
 * AV-04 两步校验（三单共用唯一实现）。
 *
 * 第一步：用例集文件 sha256 与版本锁记录比对。不匹配即判定用例集被篡改或非受控替换
 *         → 直接拒绝重载、**不执行用例**、记 P1 告警。
 * 第二步：本地全量执行用例集（≥60 条）。任一失败 → 拒绝重载并保留旧规则版本。
 *
 * 锁里还没有用例集哈希 = 首次登记：补写进版本锁（基线补全，非治理变更）。
 * 不补写的话下次启动仍是 null，AV-04 永远没有可比对的基准——这正是旧实现
 * `want && want !== got` 在 `want` 恒为 null 时第一步被永久静默跳过的根因。
 *
 * @param {object} o
 * @param {string} o.casesRel 用例集相对路径
 * @param {string} [o.dataFallback] 数据根候选路径
 * @param {string} [o.lockFile] 磁盘上的 versions.lock 路径
 * @param {object} o.rulePack 待校验的规则包
 * @param {object} [o.cfg] 读 hardening.caseSetSha256Check
 * @param {object} [o.log] logger
 * @param {(caseId:string, c:object)=>JudgeInput} [o.buildInput]
 * @param {number} [o.minCases] 用例集下限（SPEC 硬门槛 60）
 * @returns {{ok:boolean, reason?:string, p1?:boolean, sha256?:string, total?:number, registered?:boolean, source?:string}}
 */
export function verifyRulePackReload(o) {
  const { casesRel, dataFallback, lockFile, rulePack, cfg, log, buildInput, minCases = 60 } = o
  const loc = locateCaseSet(casesRel, dataFallback)
  if (!loc) {
    return { ok: false, reason: `用例集不可读：${casesRel}`, p1: true }
  }
  let text
  try {
    text = readFileSync(loc.file, 'utf8')
  } catch (e) {
    return { ok: false, reason: `用例集不可读：${casesRel}（${loc.source}）`, p1: true }
  }
  const got = sha256(Buffer.from(text, 'utf8'))

  // 第一步：sha256 核验（锁值必须从**磁盘上的 versions.lock** 读）
  let lock = null
  if (lockFile) {
    try { lock = JSON.parse(readFileSync(lockFile, 'utf8')) } catch { lock = null }
  }
  const want = lock?.fastpath_case_set_sha256 ?? null
  if (cfg?.hardening?.caseSetSha256Check !== false && want && want !== got) {
    log?.warn?.('[dsh-suite] P1：用例集 sha256 与版本锁不一致，拒绝热重载', { want, got, source: loc.source })
    return { ok: false, reason: 'case_set_sha256_mismatch', p1: true, sha256: got, source: loc.source }
  }

  // 首次登记（基线补全）：不补写则 AV-04 永远没有比对基准
  let registered = false
  if (!want && lock && lockFile) {
    try {
      lock.fastpath_case_set_sha256 = got
      writeFileSync(lockFile, JSON.stringify(lock, null, 2) + '\n', 'utf8')
      registered = true
      log?.info?.('[dsh-suite] 用例集 sha256 首次登记进版本锁', { got, source: loc.source })
    } catch (e) {
      // 登记失败不阻断：仍按第二步执行，只是本次起不到防篡改作用
      log?.warn?.('[dsh-suite] 用例集 sha256 登记失败（本次热重载无防篡改基准）', e?.message)
    }
  }

  // 第二步：本地全量执行。
  // 默认必须用 defaultCaseInput——runCaseSet 内置的兜底构造不认 inCooldown /
  // hasActiveSubtask / prevSupplement / judgeError 等豁免标志，会让 C-070 一类的
  // 豁免变体用例恒失败（等于那些门禁从未被真正验证过）。
  const { cases, bad } = parseCases(text)
  // parseCases 返回数组（每项 {line,text}）；若未来改成计数，这里按两种形态都成立。
  const badCount = Array.isArray(bad) ? bad.length : (Number(bad) || 0)
  if (badCount > 0 || cases.length < minCases) {
    return {
      ok: false,
      reason: `用例集不完整：${cases.length} 条 / 坏行 ${badCount}`,
      p1: true,
      sha256: got,
      source: loc.source,
    }
  }
  const v = validateRulePack(rulePack)
  if (!v.ok) {
    return { ok: false, reason: `规则包校验失败：${v.errors.slice(0, 3).join(';')}`, p1: true, sha256: got }
  }
  const res = runCaseSet(cases, rulePack, {}, buildInput ?? ((id, c) => defaultCaseInput(c)))
  if (!res.ok) {
    return {
      ok: false,
      reason: `用例集执行失败：${res.failed.length} 条（首条 ${res.failed[0]?.id}）`,
      p1: true,
      sha256: got,
      source: loc.source,
    }
  }
  return { ok: true, sha256: got, total: res.total, registered, source: loc.source }
}

/**
 * `runCaseSet` 的默认输入构造（用例行可自带 toolIndex / 豁免标志）。
 *
 * 裁定 D-23：`judgeError` 必须能由用例驱动。硬编码 false 会让
 * 「判定器自身异常 fail-safe 走全链路」那条门禁永远按正常判定跑、恒失败，
 * 等于该 fail-safe 从未被真正验证过。
 */
export function defaultCaseInput(c) {
  return {
    text: c.text,
    sessionId: c.sessionId ?? 'case',
    domainId: c.domainId ?? 'p_case',
    turn: c.turn ?? 1,
    inCooldown: c.inCooldown === true,
    hasActiveSubtask: c.hasActiveSubtask === true,
    prevSupplement: c.prevSupplement === true,
    prevWasLight: c.prevWasLight === true,
    judgeError: c.judgeError === true,
    toolIndex: Array.isArray(c.toolIndex) ? c.toolIndex : [],
  }
}
