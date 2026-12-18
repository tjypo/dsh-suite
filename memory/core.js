// DSH 全家桶 —— 记忆插件 · core 模块
//
// 定位（SPEC §5.6）：索引与打分是派生数据，记忆正文落在四层文件里。
// core **不对外提供写接口**（index.js 注释）：一切写操作经 MemoryApi → WriteChannel。
//
// 裁定 MEM-01：`layer` / `source_tag` / `status` 的 SQLite 落地字面量（SPEC §5.3「枚举字面量文档未给值」）
//   layer     : 'L1' | 'L2' | 'L3' | 'L4'  （与 §5.1 四层一一对应；诊断面板显示时补中文）
//   sourceTag : 'manual' | 'seed' | 'subagent'  （人工 / 系统种子 / 子 Agent 产出）
//   status    : 'active' | 'gray' | 'quarantine'  （活跃 / 观察 / 隔离）
//   理由：SPEC 只给中文语义，落地必须有确定字面量才能写 CHECK 约束与跨进程比对；
//         取 ASCII 小写下划线，与已装插件 se-mem-router 的 SQLite 字面量风格一致，
//         且全部落进 `docs/裁定记录.md` 供运维核对。
//
// 裁定 MEM-02：条目 `[时间]` 与 `#src` 的字面格式（SPEC §5.2「[时间] 格式未给值」）
//   `[时间]` = `YYYY-MM-DD HH:mm`（本地时区、分钟精度）；`#src` = `turn-NNNN`（四位零填充）。
//   理由：正文文件是人读的 Markdown，秒级与时区偏移在长文件里是噪声；分钟精度足以支撑
//         「按时间排序 / 过期判定」；`#src` 用 SPEC 自己给的形式。
//
// 裁定 MEM-03：8 类保留标记的编码（SPEC §5.2「具体字面量与编码方式文档未给值」）
//   以 `#<标记名>` 追加在正文行尾，标记名取 ASCII：
//     forced（强制注入） expiry（到期失效） conflict（冲突组） superseded（被替代）
//     merged（被合并） cold（冷标记） quote（原文引用） pinned（钉住，对应 #pin 加成）
//   `#pinned` 是第 8 类（SPEC 列表 7 个名字但写「共 8 类」，Z-03），它同时是 §9.1 的 `#pin` 加成开关。
//   理由：Markdown 行尾标记不影响可读性、可被 grep 精确计数、不与 `#scope`/`#src` 冲突。
//
// 裁定 MEM-04：`turn_id` 格式与生成（SPEC §5.5 示例 `t31`）
//   `t<base36 单调序号>`，序号取自 core 内部单调计数器（不依赖系统时钟），
//   跨进程持久化在 `auto/state/turn-seq`（纯文本整数）。
//   理由：SPEC 只给示例；单调保证「同一次会话内不重复、不回退」，且满足 §8.1「不依赖系统时钟」。
//
// 裁定 MEM-05：过滤原因 7 类里 SPEC 未给值的 6 类（§5.5.3）
//   重复     = 'duplicate'
//   过期     = 'expired'
//   隔离     = 'quarantined'
//   灰度待转正 = 'gray_pending'
//   跨域拒绝  = 'domain_denied'
//   预算截断  = 'budget_truncated'
//   分数不足  = 'score_below_threshold'（SPEC 已给，原样沿用）
//   理由：与 SPEC 已给的唯一一个值同族（全小写 snake_case），且与 U-02 已定的 evolve 侧六个值
//         （`not_active_status` / `disabled` / `degraded_no_inject` / `duplicate_idempotent` 等）
//         刻意区分 —— 记忆侧的语义是「召回过滤」，进化侧是「沉淀筛掉」，同名会混淆审计。
//
// 裁定 MEM-06：`op_ids` 语义（§5.5.1「操作编号列表」）
//   本轮**由治理通道发起并落盘**的操作编号数组；检索/注入本身不产生 op_id，故纯检索轮恒为 `[]`。
//   理由：SPEC §5.5 把 `op_ids` 与「注入项/过滤项/分数」并列，说明它是治理维度而非检索维度；
//         若检索也写 op_id，撤销栈会被无意义的记录灌满。
//
// 裁定 MEM-07：`mem_id` 生成（§5.3「唯一标识，生成」）
//   `<layer>-<base36 单调序号>`（如 `L3-1a`），序号取 `auto/state/mem-seq`。
//   理由：与 SPEC §5.5 示例 `"injected": ["L3-014"]` 的形状一致（层级前缀 + 序号），
//         单调保证不重复；不把 hash 放进 id，避免正文变更导致 id 漂移。

// 裁定 MEM-09：disk 规则包必须**先经 AV-04 两步校验才提升为生效版本**；热重载触发点 =
//   经 `mem:apply` 的 `fastpath_reload` 动作**同步**触发（`afterWrite` 里调
//   `core.verifyRulePackReload()`），**不使用 fs.watch**。
//   背景（与 toolrouter D-26 同源）：旧实现先 `this._rulePack = toCamelDeep(disk)`（只要
//   `validateRulePack` 过）再调 `verifyRulePackReload()`，而后者只读不写 → 一版「schema 合法
//   但会让权威用例集失败」的规则包**已经对所有会话生效**，门禁只是打了一条 WARN。
//   现在：磁盘包只进 `_rulePackCandidate`；`reload.ok` 才提升为 `_rulePack` 并置
//   `_rulePackVerified=true`；`!reload.ok` 时——
//     · 热重载（`_rulePackVerified` 已为 true）→ `_rulePack` **保持不动**（SPEC §10.8「拒绝热重载
//       并保留旧规则版本」）；
//     · 冷启动（仍为 false）→ 回落 `DEFAULT_RULE_PACK` 保证 fail-safe 可启动。
//   两种都只 WARN + P1，不阻断主链路。
//   `rulePackSource` 暴露 `'disk' | 'builtin-fallback'` 供诊断面板与契约测试断言。

import path from 'node:path'
import { existsSync, readdirSync, readFileSync, unlinkSync, writeFileSync, appendFileSync, mkdirSync, statSync, copyFileSync, cpSync, rmSync, renameSync } from 'node:fs'

import { suitePath, projectRoot, GLOBAL_DOMAIN } from '../shared/paths.js'
import { MEMORY_SCORE_WEIGHTS, toCamel } from '../shared/config.js'
import { vecToBlob, normalize, textRecall, vecRecall, metaGet, metaSet, effectiveChars, cosine } from '../shared/db.js'
import { hashBow } from '../shared/embed.js'
import {
  readJsonl, readJson, verifyTail, hashText,
  ensureDirSync, readJsonSync, writeJsonSync, appendJsonlSync, readJsonlSync, MAX_LINE_BYTES,
} from '../shared/fsx.js'
import { estimateTokens, truncateByBudget, BUDGETS, LIMITS } from '../shared/budget.js'
import {
  DEFAULT_RULE_PACK, validateRulePack, RULE_VERSION, normalizeText,
  verifyRulePackReload, defaultCaseInput,
} from '../shared/fastpath.js'

// ---------------------------------------------------------------------------
// 常量
// ---------------------------------------------------------------------------

/** 层级字面量（D-16）。 */
export const LAYERS = Object.freeze(['L1', 'L2', 'L3', 'L4'])

/** 层级中文名（诊断面板用）。 */
export const LAYER_NAMES = Object.freeze({
  L1: '全局画像', L2: '全局规则', L3: '项目约定', L4: '工作日志',
})

/** 状态字面量（D-16）。 */
export const STATUS = Object.freeze({ ACTIVE: 'active', GRAY: 'gray', QUARANTINE: 'quarantine' })

/** 来源标签字面量（D-16）。 */
export const SOURCE_TAG = Object.freeze({ MANUAL: 'manual', SEED: 'seed', SUBAGENT: 'subagent' })

/** 过滤原因 7 类（D-20）。 */
export const FILTER_REASON = Object.freeze({
  SCORE: 'score_below_threshold',
  DUPLICATE: 'duplicate',
  EXPIRED: 'expired',
  QUARANTINED: 'quarantined',
  GRAY: 'gray_pending',
  DOMAIN: 'domain_denied',
  BUDGET: 'budget_truncated',
})

/** 保留标记（D-18）。 */
export const MARKS = Object.freeze([
  'forced', 'expiry', 'conflict', 'superseded', 'merged', 'cold', 'quote', 'pinned',
])

/** 打分阈值（SPEC §9.1 只给公式，注入门槛未给值 → 裁定 MEM-08）。 */
export const SCORE_THRESHOLD = 0.3

/** 单条正文上限（SPEC §5.2「单条长度不超过 400 字符」）。 */
export const MAX_ENTRY_CHARS = 400

/**
 * 自动沉淀的"显式陈述"判据（2026-12-10 增补）。
 * 只认用户自己下的指令/约定，不做偏好推断 —— 宁可漏，不可乱存。
 */
export const DIRECTIVE_RE = /(以后都|以后别|每次|都要|一定要|不要再|别再|记住|我喜欢|我习惯|我的习惯|统一用|固定用|一律|禁止|必须|不许|不要用|用这个|改叫|称呼)/u

/** 稳定前缀段预算（§5.1）。 */
export const STABLE_BUDGET = Object.freeze({ profile: BUDGETS.profile, project: BUDGETS.projectMemory })

/** 决策日志目录与月份格式。 */
const DECISION_DIR = 'metrics'
const DECISION_PREFIX = 'decisions-'

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

/** 层文件行首时间戳（与读取侧解析格式一致）。 */
function stampNow(d = new Date()) {
  const p = (x) => String(x).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

/** 递归建目录（自动沉淀写层文件前调用）。 */
function mkdirpSync(dir) {
  try { mkdirSync(dir, { recursive: true }) } catch {}
}

/** base36 单调序号（不依赖系统时钟）。 */
function nextSeq(key) {
  const cur = Number(metaSeqGet(key) ?? 0)
  const next = (Number.isFinite(cur) ? cur : 0) + 1
  metaSeqSet(key, next)
  return next
}

// 序号持久化在索引的 meta 表里（core 唯一可写的派生位置）。
let seqDb = null
function metaSeqGet(key) {
  if (!seqDb) return null
  try {
    return metaGet(seqDb, `seq:${key}`)
  } catch {
    return null
  }
}
function metaSeqSet(key, v) {
  if (!seqDb) return
  try {
    metaSet(seqDb, `seq:${key}`, String(v))
  } catch {
    /* 序号丢失只影响标识唯一性提示，不阻塞 */
  }
}

/** `[时间]` 文本（D-17，本地时区分钟精度）。 */
export function stampText(ms) {
  const d = new Date(ms)
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

/** `#src:turn-NNNN`（D-17）。 */
export function srcTag(turnSeq) {
  return `turn-${String(turnSeq).padStart(4, '0')}`
}

/** 解析正文行里的保留标记与 `#scope` / `#src`（D-18）。 */
export function parseMarks(line) {
  const marks = []
  for (const m of MARKS) {
    if (new RegExp(`#${m}(?![a-z_])`).test(line)) marks.push(m)
  }
  const scope = /#scope:(g|p)/.exec(line)?.[1] ?? null
  const src = /#src:(turn-\d+)/.exec(line)?.[1] ?? null
  const body = line
    .replace(/^-\s*\[[^\]]*\]\s*/, '')
    .replace(/#scope:[gp]\s*/g, '')
    .replace(/#src:turn-\d+\s*/g, '')
    .replace(/#[a-z_]+/g, '')
    .trim()
  return { marks, scope, src, body }
}

/** 计算内容哈希（§5.3：范围含正文、layer 与 source_tag）。 */
export function contentHash(text, layer, sourceTag) {
  return hashText(`${text}\u0001${layer}\u0001${sourceTag}`)
}

/**
 * 纯函数打分（§9.1）—— 唯一口径，诊断面板与注入共用。
 * @param {{vec?:number, bm25?:number, ageDays?:number, pinned?:boolean, successRate?:number, crossDomain?:boolean}} p
 * @returns {{score:number, parts:{vec:number, bm25:number, timeDecay:number, pin:number, perf:number, discount:number}}}
 */
export function scoreEntry(p) {
  const w = MEMORY_SCORE_WEIGHTS
  const vec = clamp01(p.vec ?? 0)
  const bm25 = clamp01(p.bm25 ?? 0)
  const age = Number.isFinite(p.ageDays) ? Math.max(0, p.ageDays) : 0
  const timeDecay = Math.exp(-age / w.decayDays)
  let base = w.vec * vec + w.bm25 * bm25 + w.timeDecay * timeDecay
  // Z-02：`#pin` 单列 0.15，不计入绩效 0.10 封顶
  const pin = p.pinned === true ? 0.15 : 0
  const perf = Number(p.successRate ?? 0) > 0.7 ? 0.1 : 0
  base += pin + perf
  // F6：折扣从配置读（domain.crossReadDiscount），旧版硬编码 0.7 使该配置成死键。
  // 越界值退回 0.7，避免把跨域权重配成 0 或 1 以上的意外行为。
  const raw = Number(p.crossDiscount ?? 0.7)
  const cd = Number.isFinite(raw) && raw > 0 && raw <= 1 ? raw : 0.7
  const discount = p.crossDomain === true ? cd : 1
  const score = Math.min(1.0, base * discount)
  return {
    score,
    parts: { vec, bm25, timeDecay, pin, perf, discount },
  }
}

function clamp01(n) {
  const v = Number(n)
  if (!Number.isFinite(v)) return 0
  return v < 0 ? 0 : v > 1 ? 1 : v
}

/** 从消息对象里取纯文本（宿主消息形态多样，尽力而为）。 */
function textOfMessage(msg) {
  if (msg == null) return ''
  if (typeof msg === 'string') return msg
  const c = msg.content ?? msg.text ?? msg.value
  if (typeof c === 'string') return c
  if (Array.isArray(c)) {
    return c
      .map((blk) => (typeof blk === 'string' ? blk : blk?.text ?? blk?.content ?? ''))
      .filter(Boolean)
      .join('\n')
  }
  if (c && typeof c === 'object' && typeof c.text === 'string') return c.text
  return ''
}

// ---------------------------------------------------------------------------
// MemoryCore
// ---------------------------------------------------------------------------

export class MemoryCore {
  /**
   * @param {object} deps
   * @param {object} deps.ctx 宿主上下文
   * @param {object} deps.log logger
   * @param {object} deps.cfg 已解析配置（camelCase）
   * @param {import('node:sqlite').DatabaseSync} deps.db
   * @param {object} deps.embedder
   * @param {string} deps.dataRoot
   * @param {string} deps.root `<dataRoot>/auto`
   * @param {string} deps.domainId
   * @param {string} deps.workspace
   * @param {()=>boolean} deps.frozen
   */
  constructor(deps) {
    this.ctx = deps.ctx
    this.log = deps.log ?? console
    this.cfg = deps.cfg ?? {}
    this.db = deps.db
    this.embedder = deps.embedder
    this.dataRoot = deps.dataRoot
    this.root = deps.root
    this.domainId = deps.domainId
    this.workspace = deps.workspace
    this.isFrozen = typeof deps.frozen === 'function' ? deps.frozen : () => false
    /** 冻结原因取值器（诊断用，health 暴露 frozen_reason） */
    this.frozenReason = typeof deps.frozenReason === 'function' ? deps.frozenReason : () => ''

    /** 单调时钟起点（毫秒）。 */
    this._mono0 = Number(process.hrtime.bigint() / 1000000n)
    /** 会话状态缓存：`sid -> state`。 */
    this._sessions = new Map()
    /** 本轮检索结果缓存：`sid -> { turnId, block, decision }`，供 retrievedFor / turnDetail 用。 */
    this._lastRetrieval = new Map()
    /** 轮次序号（单调）。 */
    this._turnSeq = 0
    /** 索引代数（每次 reindex +1）。 */
    this._generation = 0
    /** 本轮待写的 op_ids（D-21）。 */
    this._pendingOpIds = new Map()
    /** 稳定前缀缓存（profile / project），会话内只算一次。 */
    this._stable = new Map()
    /** 规则包（init 后确定）。初值恒为内置默认包 —— 磁盘包只是候选（D-27）。 */
    this._rulePack = DEFAULT_RULE_PACK
    /** 磁盘规则包候选（经 validateRulePack 预检但**尚未**过 AV-04，D-27）。 */
    this._rulePackCandidate = null
    /** 当前 `_rulePack` 是否已通过 AV-04 两步校验（D-27）。 */
    this._rulePackVerified = false
    /** 生效规则包来源：'disk' | 'builtin-fallback'（D-27）。 */
    this._rulePackSource = 'builtin-fallback'
    /** 本轮上下文占用（token），由 ctx 模块回填，供压缩档位判定。 */
    this._contextUsage = new Map()
    /** 压缩计数（单会话 L5 ≤3 次）。 */
    this._l5Count = new Map()
    /** 子 Agent 契约异常滚动窗口（AV-07）。 */
    this._contractWindow = []
  }

  // ── 初始化 ───────────────────────────────────────────────────────────────

  async init() {
    seqDb = this.db
    try {
      // 规则包：磁盘包只进**候选**，不写 `_rulePack`（D-27）。
      // 预检（validateRulePack）只用于提前告警：**不通过也照样作为候选交给 AV-04**，
      // 否则 `_rulePackCandidate` 为 null 时 `verifyRulePackReload()` 会退而校验
      // 内置默认包并返回 ok:true —— 磁盘上明明是非法包却报「通过」，门禁形同虚设。
      const file = suitePath(this.root, 'registry', 'policy', 'fastpath.json')
      const disk = await readJson(file)
      if (disk && typeof disk === 'object') {
        const camel = toCamelDeep(disk)
        this._rulePackCandidate = camel
        const v = validateRulePack(camel)
        if (!v.ok) this.log.warn?.('[dsh-suite-memory] 磁盘规则包预检未通过（交 AV-04 统一拒绝）', v.errors?.slice(0, 3))
      }
    } catch (e) {
      this.log.warn?.('[dsh-suite-memory] 规则包读取失败（使用内置默认包）', e?.message)
    }

    // AV-04 两步校验（记忆 §10.8）：sha256 核验 + 本地全量执行权威用例集。
    // 必须在 _rulePack 定下来之后立刻做；失败只保留旧规则版本 + 告警，不阻断主链路。
    try {
      this.verifyRulePackReload()
    } catch (e) {
      this.log.warn?.('[dsh-suite-memory] AV-04 校验异常（不阻塞）', e?.message)
    }

    try {
      // 启动尾行校验（§4.5）：决策日志与操作日志
      for (const f of this.decisionLogFiles()) await verifyTail(f).catch(() => {})
      await verifyTail(suitePath(this.root, 'metrics', 'turns.jsonl')).catch(() => {})
      await verifyTail(suitePath(this.root, 'state', 'console_ops.jsonl')).catch(() => {})
    } catch (e) {
      this.log.warn?.('[dsh-suite-memory] 尾行校验异常（不阻塞）', e?.message)
    }

    try {
      // 域注册：确保当前域在 domain-meta.json 里
      this.ensureDomain()
    } catch (e) {
      this.log.warn?.('[dsh-suite-memory] 域注册异常（不阻塞）', e?.message)
    }

    try {
      this._generation = Number(metaGet(this.db, 'index:generation') ?? 0)
      this._turnSeq = Number(metaGet(this.db, 'seq:turn') ?? 0)
    } catch {
      /* 首次启动 */
    }

    // 索引是派生数据，启动时必须按「当前域」重建一次。
    // 以前只在 capture/apply 之后 reindex，进程重启沿用的是上一次的 DB 快照：
    // 换域、手工改文件、上一轮失败回滚，都会让面板显示旧世界（实盘出现过 12/20 条来回跳、L3 整层消失）。
    try {
      this.reindex()
    } catch (e) {
      this.log.warn?.('[dsh-suite-memory] 启动重建索引失败（不阻塞）', e?.message)
    }
    return this
  }

  /** 规则包（index.js 在 apply 里一次性取走）。 */
  rulePack() {
    return this._rulePack
  }

  /**
   * 数据根下的绝对路径（唯一允许的拼接入口之一，SPEC §3.2）。
   * 供 AV-04 两步校验定位版本锁与数据根回落用例集。
   * @param {...string} segments
   * @returns {string}
   */
  p(...segments) {
    return suitePath(this.root, ...segments)
  }

  /**
   * AV-04 规则包热重载两步校验（记忆 §10.8，与工具路由 §6.10.8 / 进化 §8.5 同源）。
   *
   * 第一步：用例集 sha256 与磁盘 `state/versions.lock` 记录比对（不匹配即拒绝、**不执行用例**、P1）。
   * 第二步：本地全量执行权威用例集（套件根 `tests/fastpath_cases.jsonl`，≥60 条），任一失败即拒绝。
   *
   * 裁定 MEM-09：**通过才提升**。待校验对象是 `_rulePackCandidate ?? _rulePack`；
   * `reload.ok` → `_rulePack = candidate`、`_rulePackVerified = true`、`_rulePackSource = 'disk'`；
   * `!reload.ok` → 热重载（已 verified）保持旧版本不动，冷启动回落 `DEFAULT_RULE_PACK`
   * 并标 `_rulePackSource = 'builtin-fallback'`。两种都只 WARN + P1，不阻断主链路。
   *
   * @returns {{ok:boolean, reason?:string, p1?:boolean, sha256?:string, total?:number, registered?:boolean, source?:string}}
   */
  verifyRulePackReload() {
    const casesRel = this.cfg?.fastpath?.sharedCases ?? 'tests/fastpath_cases.jsonl'
    // 候选必须与「当前生效包」区分：磁盘上有包就用磁盘包校验，
    // 绝不回退去校验内置默认包（那会把非法磁盘包误判为通过）。
    const candidate = this._rulePackCandidate ?? this._rulePack
    let reload
    try {
      reload = verifyRulePackReload({
        casesRel,
        dataFallback: this.p(casesRel),
        lockFile: this.p('state', 'versions.lock'),
        rulePack: candidate,
        cfg: this.cfg,
        log: this.log,
        // 显式传 defaultCaseInput：runCaseSet 内置兜底构造不认 inCooldown /
        // hasActiveSubtask / prevSupplement / judgeError 等豁免标志，会让 C-070…C-073
        // 豁免变体用例恒失败（等于那些门禁从未被真正验证过）。
        buildInput: (_id, c) => defaultCaseInput(c),
      })
    } catch (e) {
      // 校验本身异常同样 fail-safe：保留旧规则版本、不阻断主链路
      reload = { ok: false, reason: `reload_check_error: ${e?.message}`, p1: true }
      this.log.warn?.('[dsh-suite-memory] 规则包热重载校验异常', e?.message)
    }

    if (reload.ok) {
      this._rulePack = candidate
      this._rulePackVerified = true
      this._rulePackSource = 'disk'
    } else {
      this.log.warn?.('[dsh-suite-memory] 规则包热重载被拒绝', reload.reason)
      if (this._rulePackVerified) {
        // 热重载：SPEC §10.8「拒绝热重载并保留旧规则版本」——_rulePack 保持不动
      } else {
        // 冷启动：回落内置默认包，保证 fail-safe 可启动
        this._rulePack = DEFAULT_RULE_PACK
        this._rulePackSource = 'builtin-fallback'
      }
    }
    this._lastReload = reload
    return reload
  }

  /**
   * 从磁盘重新读入规则包候选并做 AV-04 两步校验（`mem:apply` 的 `fastpath_reload` 在
   * `afterWrite` 里同步调用，D-27；**不使用 fs.watch**）。
   * @returns {Promise<{ok:boolean, reason?:string, p1?:boolean, sha256?:string, total?:number, registered?:boolean, source?:string}>}
   */
  async reloadRulePackFromDisk() {
    try {
      const file = suitePath(this.root, 'registry', 'policy', 'fastpath.json')
      const disk = await readJson(file)
      if (disk && typeof disk === 'object') {
        const camel = toCamelDeep(disk)
        const v = validateRulePack(camel)
        // 预检不过也照样交给 AV-04：让拒绝原因与 P1 走统一口径，且不动 _rulePack
        this._rulePackCandidate = camel
        if (!v.ok) this.log.warn?.('[dsh-suite-memory] 磁盘规则包预检未通过', v.errors?.slice(0, 3))
      }
    } catch (e) {
      this.log.warn?.('[dsh-suite-memory] 规则包重读失败', e?.message)
    }
    return this.verifyRulePackReload()
  }

  /** 最近一次 AV-04 校验结果（诊断面板 / 契约测试用）。 */
  lastReload() {
    return this._lastReload ?? null
  }

  /** 生效规则包是否已过 AV-04（D-27）。 */
  rulePackVerified() {
    return this._rulePackVerified === true
  }

  /** 生效规则包来源：'disk' | 'builtin-fallback'（D-27）。 */
  rulePackSource() {
    return this._rulePackSource
  }

  /** 单调时钟（毫秒）。 */
  monotonicNow() {
    return Number(process.hrtime.bigint() / 1000000n) - this._mono0
  }

  /** 轮次标识（index.js 用于轻量标记行与标准行）。 */
  turnIdOf(payload) {
    // 宿主若给了稳定标识就用它，否则用本地单调序号（D-19）
    const given = payload?.turnId ?? payload?.turn_id ?? payload?.request?.turnId
    if (typeof given === 'string' && given) return given
    this._turnSeq += 1
    try {
      metaSet(this.db, 'seq:turn', String(this._turnSeq))
    } catch {
      /* 不阻塞 */
    }
    return `t${this._turnSeq.toString(36)}`
  }

  /** 取消息纯文本。 */
  extractUserText(msg) {
    try {
      return textOfMessage(msg)
    } catch {
      return ''
    }
  }

  // ── 域 ───────────────────────────────────────────────────────────────────

  /**
   * 登记域。参数缺省时用当前域（保持旧调用不变）。
   *
   * 规则：一个工作区 = 一个项目域。`workspace` 是该域对应的工作区绝对路径，
   * 首次登记时写进 meta，面板据此显示"这个域是哪个文件夹"。
   * @param {string} [domainId]
   * @param {string} [workspace]
   */
  ensureDomain(domainId = this.domainId, workspace = this.workspace) {
    const file = suitePath(this.root, 'domains', 'domain-meta.json')
    const meta = readJsonSync(file) ?? { domains: [] }
    if (!Array.isArray(meta.domains)) meta.domains = []
    let row = meta.domains.find((d) => d?.id === domainId)
    if (!row) {
      row = {
        id: domainId,
        mode: this.cfg?.domain?.defaultMode ?? 'strict',
        workspace: workspace ?? null,
        created_at: Date.now(),
      }
      meta.domains.push(row)
      writeJsonSync(file, meta)
    } else if (row.workspace == null && workspace) {
      // 历史条目没有 workspace（旧版按部署目录算域）→ 首次明确时补上，便于面板识别归属
      row.workspace = workspace
      writeJsonSync(file, meta)
    }
    // 项目目录（journal / project/MEMORY.md 落点）必须在切域后立即存在，否则第一次写会失败
    try { mkdirSync(projectRoot(this.dataRoot, domainId), { recursive: true }) } catch { /* 目录创建失败由后续写入报错 */ }
    return row
  }

  /**
   * 切换当前项目域（F7：一个工作区 = 一个项目）。
   *
   * 只改实例上的 `domainId`：读取路径全部实时取 `this.domainId`，所以切换后立即生效；
   * 数据库是单文件、按 `domain_id` 列区分，不需要重建索引。
   * 返回 `{changed, from, to}`，调用方据此打日志。
   * @param {string} id 目标域（`p_xxx` 或全局域 `g`）
   * @param {{workspace?:string}} [opts]
   */
  setDomain(id, opts = {}) {
    const next = String(id ?? '').trim()
    if (!next) return { changed: false, domain: this.domainId, reason: 'empty' }
    const valid = next === GLOBAL_DOMAIN || /^p_[0-9a-z]+$/.test(next)
    if (!valid) return { changed: false, domain: this.domainId, reason: 'invalid' }
    const workspace = typeof opts.workspace === 'string' && opts.workspace ? opts.workspace : this.workspace
    if (next === this.domainId) {
      // 同域也可能首次登记（冷启动时 apply 算出的域没写过 meta）
      try { if (next !== GLOBAL_DOMAIN) this.ensureDomain(next, workspace) } catch { /* 登记失败不阻塞 */ }
      return { changed: false, domain: next, reason: 'same' }
    }
    const from = this.domainId
    this.domainId = next
    if (workspace) this.workspace = workspace
    try {
      if (next !== GLOBAL_DOMAIN) this.ensureDomain(next, this.workspace)
    } catch (e) {
      // 登记失败要回滚，否则后续写入会落进一个没有目录的域
      this.domainId = from
      return { changed: false, domain: from, reason: String(e?.message ?? e) }
    }
    let claim = null
    if (this.cfg?.domain?.autoClaimLegacy !== false) {
      try { claim = this.claimLegacyDomain(this.workspace) } catch (e) { claim = { claimed: false, reason: String(e?.message ?? e) } }
      if (claim?.claimed === true) {
        this.log?.info?.('[dsh-suite-memory] 已认领旧域条目', claim.from, '→', claim.to, claim.entries)
      }
    }
    // 切域等于换了 L3/L4 的正文来源：不重建索引，面板和检索都还在看上一个域的条目。
    try { this.reindex() } catch { /* 重建失败不阻塞切域本身 */ }
    return { changed: true, from, to: next, workspace: this.workspace, claim }
  }

  /** 当前域对应的项目目录（面板与诊断用）。 */
  projectDir(domainId = this.domainId) {
    return projectRoot(this.dataRoot, domainId)
  }

  /**
   * 认领"旧版按部署目录算出来的域"（F7 一次性迁移）。
   *
   * 旧版把 `workingDirectory.defaultDirectory`（DSH 配置目录）当工作区，于是所有项目共用
   * 一个域。改成按会话工作区算域后，这个旧域会变成"检索不到的孤儿"。这里把它整体并进当前域。
   *
   * 只在同时满足以下条件时执行，否则一律不动（宁可留孤儿，不可错迁）：
   *   ① 旧域 workspace 为空、或指向 `.dsh\profiles` / DSH 安装配置目录；
   *   ② 旧域有条目、当前域 0 条；
   *   ③ 符合条件的候选旧域**恰好 1 个**。
   * 迁移前把 memory.db 复制成 `memory.db.bak-claim-<ts>`；meta 里给新域留 `claimed_from`。
   * 关掉自动认领：配置 `domain.autoClaimLegacy: false`。
   * @param {string} [workspace]
   */
  claimLegacyDomain(workspace = this.workspace) {
    const next = this.domainId
    if (!next || next === GLOBAL_DOMAIN) return { claimed: false, reason: 'global_domain' }
    const metaFile = suitePath(this.root, 'domains', 'domain-meta.json')
    const meta = readJsonSync(metaFile) ?? { domains: [] }
    const rows = Array.isArray(meta.domains) ? meta.domains : []
    const count = (id) => {
      try { return Number(this.db.prepare('SELECT COUNT(*) AS n FROM mem WHERE domain_id = ?').get(id)?.n ?? 0) } catch { return 0 }
    }
    // 部署目录特征：空、`.dsh/profiles`、或 DSH 的 userData 目录
    const isDeploy = (w) => {
      const s = String(w ?? '').replace(/\\/g, '/').toLowerCase()
      if (!s) return true
      return s.includes('/.dsh/profiles') || s.includes('/appdata/roaming/@deepseek-ai') || s.includes('/programs/deepseek harness')
    }
    const cands = rows.filter((d) => d && d.id && d.id !== next && d.id !== GLOBAL_DOMAIN && isDeploy(d.workspace))
    if (cands.length !== 1) {
      return {
        claimed: false,
        reason: cands.length ? 'ambiguous' : 'no_candidate',
        candidates: cands.map((d) => d.id),
        seen: rows.map((d) => ({ id: d?.id, ws: d?.workspace ?? null })),
      }
    }
    const old = cands[0].id
    // 旧域有没有数据不能只看 DB：索引是派生数据，冷启动时可能还没扫过，
    // 但正文文件一直在。只看 DB 会把「文件有内容、索引还没建」的旧域判成空的，永远不认领。
    const fileCount = (id) => {
      let n = 0
      try {
        const dir = projectRoot(this.dataRoot, id)
        const l3 = path.join(dir, 'project', 'MEMORY.md')
        const countLines = (txt) => String(txt ?? '').split('\n').filter((l) => l.trim().startsWith('- ')).length
        if (existsSync(l3)) n += countLines(readFileSync(l3, 'utf8'))
        const jd = path.join(dir, 'journal')
        if (existsSync(jd)) {
          for (const f of readdirSync(jd)) {
            if (f.endsWith('.md')) n += countLines(readFileSync(path.join(jd, f), 'utf8'))
          }
        }
      } catch { /* 读不到就当没有 */ }
      return n
    }
    const oldN = count(old) || fileCount(old)
    if (oldN === 0) return { claimed: false, reason: 'legacy_empty' }
    if (count(next) > 0 || fileCount(next) > 0) return { claimed: false, reason: 'target_not_empty' }
    try {
      const dbFile = suitePath(this.root, 'index', 'memory.db')
      if (existsSync(dbFile)) copyFileSync(dbFile, `${dbFile}.bak-claim-${Date.now()}`)
      this.db.prepare('UPDATE mem SET domain_id = ? WHERE domain_id = ?').run(next, old)
      // 项目目录（journal / L3 MEMORY.md）跟着搬。
      // 关键修正：`ensureDomain` 会先把新域目录建成**空骨架**，旧代码用 `!existsSync(to)` 判断，
      // 于是"目标已存在"永远成立 → 文件一次都没搬过，DB 里的条目却已经改了 domain_id，
      // 结果是「数据标新域、正文留在旧域」，L3 整层查不到、写入落到空目录。
      const from = projectRoot(this.dataRoot, old)
      const to = projectRoot(this.dataRoot, next)
      const isEmptyDir = (p) => {
        try { return !existsSync(p) || readdirSync(p).length === 0 } catch { return false }
      }
      if (existsSync(from) && isEmptyDir(to)) {
        try {
          mkdirSync(path.dirname(to), { recursive: true })
          if (existsSync(to)) rmSync(to, { recursive: true, force: true })
          renameSync(from, to)
        } catch {
          /* 搬不动（被占用等）就留着，正文仍在文件里，下次启动会重试 */
        }
      } else if (existsSync(from) && existsSync(to)) {
        // 两边都有内容：只补缺，不覆盖新域里已有的文件
        try {
          for (const name of readdirSync(from)) {
            const dst = path.join(to, name)
            if (!existsSync(dst)) cpSync(path.join(from, name), dst, { recursive: true })
          }
        } catch { /* 同上，失败不阻塞 */ }
      }
      meta.domains = rows.filter((d) => d?.id !== old)
      const row = meta.domains.find((d) => d?.id === next)
      if (row) {
        row.claimed_from = old
        if (workspace) row.workspace = workspace
        row.claimed_at = Date.now()
      }
      writeJsonSync(metaFile, meta)
      return { claimed: true, from: old, to: next, entries: oldN }
    } catch (e) {
      return { claimed: false, reason: String(e?.message ?? e) }
    }
  }

  /** 域模式。 */
  domainMode(domainId = this.domainId) {
    const meta = readJsonSync(suitePath(this.root, 'domains', 'domain-meta.json')) ?? { domains: [] }
    const row = (meta.domains ?? []).find((d) => d?.id === domainId)
    return row?.mode ?? this.cfg?.domain?.defaultMode ?? 'strict'
  }

  /** 跨域是否允许读（strict 需显式授权表）。 */
  canReadDomain(otherDomain) {
    if (otherDomain === this.domainId) return true
    const mode = this.domainMode(otherDomain)
    if (mode === 'open') return true
    const grants = readJsonSync(suitePath(this.root, 'domains', 'grants.json')) ?? { grants: [] }
    return (grants.grants ?? []).some((g) => g?.from === this.domainId && g?.to === otherDomain)
  }

  // ── 稳定前缀块 ───────────────────────────────────────────────────────────

  /**
   * 稳定前缀块文本（会话开始建立、只算一次）。
   * key = 'profile'（L1 画像 + L2 全局规则）| 'project'（L3 项目约定）
   * 返回的文本不含 `{{...}}` 语法依赖（index.js 已设 interpolate:false），空数据返回空串。
   */
  stableBlock(key) {
    try {
      const cacheKey = `${key}:${this.domainId}`
      // 失效戳：正文文件 mtime+size 变了就重建。此前只按进程缓存，
      // 运行期改了 profile.md / MEMORY.md 在当前进程里看不到，必须重启宿主 ——
      // 实盘表现为「刚写完记忆，模型这轮还用旧的」。
      const stamp = this.stableStamp(key)
      const hit = this._stable.get(cacheKey)
      if (hit && hit.stamp === stamp) return hit.text
      let text = ''
      if (key === 'profile') {
        const profile = this.readLayerFile('L1')
        const rules = this.readLayerFile('L2')
        const budget = STABLE_BUDGET.profile + BUDGETS.userRules
        text = joinSegments([
          section('全局画像', profile, BUDGETS.profile),
          section('全局规则', rules, BUDGETS.userRules),
        ])
        text = clipTokens(text, budget)
      } else if (key === 'project') {
        const proj = this.readLayerFile('L3')
        text = clipTokens(section('项目约定', proj, STABLE_BUDGET.project), STABLE_BUDGET.project)
      } else {
        text = ''
      }
      // 防御：稳定段绝不能带插值语法
      text = text.replace(/\{\{[^}]*\}\}/g, '')
      this._stable.set(cacheKey, { stamp, text })
      return text
    } catch (e) {
      this.log.warn?.('[dsh-suite-memory] stableBlock 异常', key, e?.message)
      return ''
    }
  }

  /** 稳定前缀块的失效戳：相关正文文件的 mtime+size。读不到就给固定标记（空文件也算稳定）。 */
  stableStamp(key) {
    try {
      const files = key === 'project'
        ? [suitePath(projectRoot(this.dataRoot, this.domainId), 'project', 'MEMORY.md')]
        : [suitePath(this.root, 'profile', 'profile.md'), suitePath(this.root, 'user', 'MEMORY.md')]
      return files.map((f) => {
        try {
          const s = statSync(f)
          return `${s.mtimeMs}:${s.size}`
        } catch { return '-' }
      }).join('|')
    } catch { return '?' }
  }

  /** 工作日志目录（L4）。 */
  journalDir() {
    return suitePath(projectRoot(this.dataRoot, this.domainId), 'journal')
  }

  /**
   * 当日工作日志文件：`journal/YYYY-MM-DD.md`（v6.4 §4.1 按日分文件）。
   * @param {Date} [date]
   */
  journalPath(date = new Date()) {
    const y = date.getFullYear()
    const m = String(date.getMonth() + 1).padStart(2, '0')
    const d = String(date.getDate()).padStart(2, '0')
    return suitePath(this.journalDir(), `${y}-${m}-${d}.md`)
  }

  /** 旧版单文件 `journal/journal.md`（迁移期双读，不再写入）。 */
  legacyJournalPath() {
    return suitePath(this.journalDir(), 'journal.md')
  }

  /** 列出全部工作日志文件（按文件名倒序 = 按日期倒序）。 */
  journalFiles() {
    try {
      return readdirSync(this.journalDir())
        .filter((f) => f.endsWith('.md'))
        .sort()
        .reverse()
        .map((f) => suitePath(this.journalDir(), f))
    } catch {
      return []
    }
  }

  /** 读某一层的正文文件。 */
  readLayerFile(layer) {
    const rel = {
      L1: suitePath(this.root, 'profile', 'profile.md'),
      L2: suitePath(this.root, 'user', 'MEMORY.md'),
      L3: suitePath(projectRoot(this.dataRoot, this.domainId), 'project', 'MEMORY.md'),
    }[layer]
    if (!rel) {
      if (layer !== 'L4') return ''
      // L4：当日文件优先，回退旧版单文件
      try {
        return readFileTextSync(this.journalPath())
      } catch {
        try {
          return readFileTextSync(this.legacyJournalPath())
        } catch {
          return ''
        }
      }
    }
    try {
      return readFileTextSync(rel)
    } catch {
      return ''
    }
  }

  // ── 检索 ─────────────────────────────────────────────────────────────────

  /** F6：跨域折扣读取（兼容 crossReadDiscount 与历史 snake 写法 cross_read_discount）。 */
  #crossDiscount() {
    const d = this.cfg?.domain ?? {}
    const raw = Number(d.crossReadDiscount ?? d.cross_read_discount ?? 0.7)
    return Number.isFinite(raw) && raw > 0 && raw <= 1 ? raw : 0.7
  }

  /**
   * 执行一次检索并打分。
   * @param {{query:string, limit?:number, includeCrossDomain?:boolean, turnId?:string}} req
   * @returns {{rows:object[], filtered:object[], budget:{used:number, cap:number}, mode:string}}
   */
  retrieve(req) {
    const query = String(req?.query ?? '').trim()
    const limit = Math.min(Number(req?.limit ?? 12) || 12, 50)
    const now = Date.now()
    const cap = BUDGETS.retrieved

    if (!query) return { rows: [], filtered: [], budget: { used: 0, cap }, mode: 'none' }

    // ① 文本召回
    // P0-4：主查询带域过滤，与向量路同口径（本域 + 全局域）。此前无过滤，别的项目的条目
    // 会占满 limit 50，本域条目被 bm25 排序挤掉 —— 表现为「搜自己项目搜不到、别人的东西倒出来」。
    // **状态不在 SQL 里筛**：灰/隔离/失效条目必须留在候选里，好让打分循环把它们记进
    // `filtered`（灰 → E_GRAY_PENDING、隔离 → quarantined），那是面板与契约都依赖的可见性。
    // **跨域行单独探头**：域被 SQL 挡掉后，打分循环根本看不到它们，也就无从记 E_DOMAIN_DENIED。
    // 而「这条被他域挡住」是运维要看的信息，所以另跑一条**只取跨域**的小查询补进 candidates，
    // 让循环照旧判 domain_denied。探头只取 20 条：它的用途是可解释性，不是召回。
    // 显式跨域（includeCrossDomain=true）时主查询不收窄域 —— 域是否可读仍由 canReadDomain 逐条判。
    const crossOk = req?.includeCrossDomain === true
    const text = textRecall(this.db, 'mem_fts', 'mem', ['text', 'tags'], query, crossOk
      ? { limit: 50 }
      : {
        limit: 50,
        where: 'domain_id = ? OR domain_id = ?',
        params: [this.domainId, GLOBAL_DOMAIN],
      })
    const crossProbe = crossOk ? { rows: [] } : textRecall(this.db, 'mem_fts', 'mem', ['text', 'tags'], query, {
      limit: 20,
      where: 'domain_id <> ? AND domain_id <> ?',
      params: [this.domainId, GLOBAL_DOMAIN],
    })
    const byRowid = new Map()
    for (const r of text.rows) byRowid.set(r.rowid, r.bm25)

    // ② 向量召回（纯 JS 余弦；embedder 不可用时跳过）
    let vecRows = []
    if (this.embedder?.available) {
      const qv = this._lastQueryVec(query)
      if (qv) {
        const vr = vecRecall(this.db, 'mem', 'mem_id', qv, {
          limit: 50,
          // 全局域（L1/L2）必须一起参与向量召回：早前 where 只取本域，
          // 全局条目 vec 恒为 0，叠加跨域折扣后几乎注定低于阈值（A/B 实测 L1 0 条过阈）。
          where: '(domain_id = ? OR domain_id = ?) AND status = ?',
          params: [this.domainId, GLOBAL_DOMAIN, STATUS.ACTIVE],
        })
        vecRows = vr.rows
      }
    }
    const vecById = new Map(vecRows.map((r) => [r.id, r.score]))

    // ③ 合并候选
    const ids = new Set()
    for (const r of text.rows) {
      const row = this.rowByRowid(r.rowid)
      if (row) ids.add(row.mem_id)
    }
    // 跨域探头：只为让循环记下 domain_denied（可解释性），不参与正常召回。
    for (const r of crossProbe.rows) {
      const row = this.rowByRowid(r.rowid)
      if (row) ids.add(row.mem_id)
    }
    for (const r of vecRows) ids.add(r.id)

    const scored = []
    const filtered = []
    // 阈值随查询长度自适应：hash-bow 的余弦会被长问句稀释（同一事实，整句问法比短词问法低
    // 0.1–0.2），固定 0.3 会让自然问句整片掉线。长查询按查询长度线性放宽，短查询仍守 0.3。
    const qLen = effectiveChars(query)
    const threshold = qLen >= 20 ? 0.24 : (qLen >= 10 ? 0.26 : SCORE_THRESHOLD)
    const crossDiscount = this.#crossDiscount()
    for (const id of ids) {
      const row = this.rowById(id)
      if (!row) continue
      // 全局域（L1 画像 / L2 用户规则）本来就是给所有项目共用的，不算跨域：
      // 既不按 0.7 打折，也不走 E_DOMAIN_DENIED 过滤。只有「别的项目域」才是跨域。
      const cross = row.domain_id !== this.domainId && row.domain_id !== GLOBAL_DOMAIN
      // 状态过滤（§8.5）
      // §8.2：「观察期不参与正式召回且命中返回 E_GRAY_PENDING」——reason 是日志字段，
      // code 是 §6.5 已登记的错误码，两者并存，调用方（面板 / 契约测试）按 code 断言。
      if (row.status === STATUS.GRAY) {
        filtered.push({ mem_id: id, reason: FILTER_REASON.GRAY, code: 'E_GRAY_PENDING' })
        continue
      }
      if (row.status === STATUS.QUARANTINE) {
        filtered.push({ mem_id: id, reason: FILTER_REASON.QUARANTINED, code: 'E_QUARANTINED' })
        continue
      }
      if (cross) {
        if (req?.includeCrossDomain !== true || !this.canReadDomain(row.domain_id)) {
          filtered.push({ mem_id: id, reason: FILTER_REASON.DOMAIN, code: 'E_DOMAIN_DENIED' })
          continue
        }
      }
      if (this.isExpired(row, now)) {
        filtered.push({ mem_id: id, reason: FILTER_REASON.EXPIRED })
        continue
      }
      const ageDays = (now - Number(row.updated_at || row.created_at || now)) / 86400000
      const vec = vecById.get(id) ?? 0
      const bm25 = rowidBm25(byRowid, this.rowidOf(id))
      const marks = parseMarks(row.text ?? '')
      const s = scoreEntry({
        vec,
        bm25,
        ageDays,
        pinned: Number(row.protect_mark) === 1 || marks.marks.includes('pinned'),
        successRate: Number(row.success_rate ?? 0),
        crossDomain: cross,
        crossDiscount,
      })
      if (s.score < threshold) {
        filtered.push({ mem_id: id, reason: FILTER_REASON.SCORE })
        continue
      }
      scored.push({ id, score: s.score, text: marks.body || row.text, row, parts: s.parts })
    }

    // ④ 去重（同一 mem_id 只留一条；正文哈希相同的不同 id 记 duplicate）
    const seenHash = new Set()
    const uniq = []
    for (const it of scored.sort((a, b) => b.score - a.score)) {
      const h = it.row.hash ?? ''
      if (h && seenHash.has(h)) {
        filtered.push({ mem_id: it.id, reason: FILTER_REASON.DUPLICATE })
        continue
      }
      if (h) seenHash.add(h)
      uniq.push(it)
    }

    // ⑤ 预算截断（§9.2 检索注入段 1500 token）
    const tb = truncateByBudget(uniq.slice(0, limit), cap, (it) => estimateTokens(it.text))
    for (const t of tb.truncated) filtered.push({ mem_id: t.id, reason: FILTER_REASON.BUDGET })

    return {
      rows: tb.kept,
      filtered,
      budget: { used: tb.used, cap },
      mode: text.mode,
    }
  }

  /** 同步取查询向量（core 在检索里需要同步调用，故缓存 embedder 结果）。 */
  _lastQueryVec(query) {
    const cached = this._vecCache?.get(query)
    if (cached !== undefined) return cached
    return null
  }

  /**
   * 预热查询向量（由 ctx 模块在异步上下文里调用）。
   * @param {string} query
   */
  async warmQueryVec(query) {
    if (!this._vecCache) this._vecCache = new Map()
    if (!this.embedder?.available) {
      this._vecCache.set(query, null)
      return null
    }
    try {
      const v = await this.embedder.embedOne(query)
      const n = v ? normalize(v) : null
      this._vecCache.set(query, n)
      if (this._vecCache.size > 64) {
        const first = this._vecCache.keys().next().value
        this._vecCache.delete(first)
      }
      return n
    } catch {
      this._vecCache.set(query, null)
      return null
    }
  }

  // ── 索引读写（core 内部，索引是派生数据） ─────────────────────────────────

  rowById(id) {
    try {
      return this.db.prepare('SELECT rowid AS _rowid, * FROM mem WHERE mem_id = ?').get(String(id)) ?? null
    } catch {
      return null
    }
  }

  rowByRowid(rowid) {
    try {
      return this.db.prepare('SELECT rowid AS _rowid, * FROM mem WHERE rowid = ?').get(Number(rowid)) ?? null
    } catch {
      return null
    }
  }

  rowidOf(id) {
    const r = this.rowById(id)
    return r ? Number(r._rowid) : -1
  }

  /** 索引行数（mem:health 用）。 */
  indexCount() {
    try {
      return Number(this.db.prepare('SELECT COUNT(*) AS n FROM mem').get()?.n ?? 0)
    } catch {
      return 0
    }
  }

  /** 索引代数。 */
  generation() {
    return this._generation
  }

  isExpired(row, now = Date.now()) {
    const marks = parseMarks(row.text ?? '')
    if (!marks.marks.includes('expiry')) return false
    const m = /#expiry:(\d{4}-\d{2}-\d{2})/.exec(row.text ?? '')
    if (!m) return false
    const at = Date.parse(m[1] + 'T23:59:59')
    return Number.isFinite(at) && now > at
  }

  /**
   * 重建索引（从四层正文文件重新解析）。索引是派生数据，可随时重建（§5.6）。
   * @returns {{rows:number, generation:number}}
   */
  reindex() {
    try {
      // id 必须跟着「内容」走，不能跟着扫描顺序走。
      // 以前每条都 nextSeq，一次 reindex 全表换号——重启后面板记下的 id 全部失效
      // （实盘 L2-1a 一路漂到 L2-1s），撤销记录里的旧 id 也再查不到。
      const reused = new Map()
      try {
        // 先查持久映射表，再当期表覆盖：
        // 内容 A→B→A 时（改了又撤销），当期表里只剩 B 的 hash，光靠它 A 会拿到新号，
        // 于是"撤销一次，id 漂一次"。持久表记得住 A 曾经是什么号。
        this.db.exec('CREATE TABLE IF NOT EXISTS mem_id_map(layer TEXT NOT NULL, hash TEXT NOT NULL, mem_id TEXT NOT NULL, PRIMARY KEY(layer, hash))')
        for (const r of this.db.prepare('SELECT layer, hash, mem_id FROM mem_id_map').all()) {
          if (r?.hash) reused.set(`${r.layer}|${r.hash}`, r.mem_id)
        }
        for (const r of this.db.prepare('SELECT mem_id, layer, hash FROM mem').all()) {
          if (r?.hash) reused.set(`${r.layer}|${r.hash}`, r.mem_id)
        }
      } catch {
        /* 空库 / 旧 schema：没有可复用的，全量新号即可 */
      }
      const rows = this.scanFiles(reused)
      // 只删「本次扫描到的域」，不是全表删。
      //
      // 旧实现是 `DELETE FROM mem` 全表清空再重插，而 scanFiles 只扫 GLOBAL(L1/L2) +
      // 当前域(L3/L4)，于是**每切一次域就把别的项目的索引行全删掉**——单文件库本可以
      // 按 domain_id 列共存，实测 mem_id_map 里 L3 留了 12 条、L4 留了 17 条历史号，
      // 而 mem 表只剩当前域，就是反复清空的证据。别的域下次被打开时才重新扫回来，
      // 期间面板/检索看到的是空域。
      const scanned = [GLOBAL_DOMAIN, this.domainId]
      // 复用号必须限定在「本次会写回的域」里：别的项目域里内容相同的条目
      // （例如两个项目都写了"用表格"）hash 一样，若把它的 mem_id 借过来，
      // 下面 INSERT 的 ON CONFLICT(mem_id) 会把别人的行**改域**抢走，
      // 表现为「打开项目 B，项目 A 的条目消失了」。
      const liveIds = new Set()
      try {
        const rs = this.db.prepare(`SELECT mem_id FROM mem WHERE domain_id IN (${scanned.map(() => '?').join(',')})`).all(...scanned)
        for (const r of rs) if (r?.mem_id) liveIds.add(r.mem_id)
      } catch { /* 老库没这列就当作没有可保护的号 */ }
      for (const [k, id] of [...reused]) {
        // 号属于别的域（不在本次重扫范围里）→ 不给复用，否则会把它的行改域抢走
        if (id && !liveIds.has(id)) reused.delete(k)
      }
      // 删-插必须原子：先 DELETE 本次扫描到的域、再逐行 INSERT，中途任何一步抛错都会
      // 留下「旧行已删、新行只插了一半」的半成品索引（检索少条目、面板缺行、resume
      // 拿到的 id 对不上），而外层 catch 只 warn 一句就把异常吞成 { rows: 0 }，没人能
      // 发现索引已经坏了。用 SAVEPOINT 包裹：正常路径 RELEASE（等价 COMMIT），失败
      // 路径 ROLLBACK TO + RELEASE，索引回到重建前的完整状态。
      //
      // 用 SAVEPOINT 而不是 BEGIN 的原因：SAVEPOINT 在「已有外层事务」和「没有事务」
      // 两种上下文下都合法，而 BEGIN 嵌套会直接抛
      // "cannot start a transaction within a transaction"；reindex 目前虽只在顶层调用，
      // 但 onReindex 回调未来若被事务内路径复用，BEGIN 会把这个用例炸掉。
      let savepoint = false
      try {
        this.db.exec('SAVEPOINT reindex_mem')
        savepoint = true
      } catch (e) {
        // 开不出保存点（只读库等）→ 退回原来的非原子路径，行为与修复前一致，不改变可用性
        this.log.warn?.('[dsh-suite-memory] reindex 无法开启事务，降级为非原子重建', e?.message)
      }
      try {
        this.db.prepare(`DELETE FROM mem WHERE domain_id IN (${scanned.map(() => '?').join(',')})`).run(...scanned)
        const ins = this.db.prepare(`
          INSERT INTO mem(mem_id, domain_id, layer, scope, text, tags, created_at, updated_at,
                           status, risk_profile, hash, producer_agent_id, source_tag, success_rate,
                           cost_time_ms, token_cost, protect_mark, gray_round, vec)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
          ON CONFLICT(mem_id) DO UPDATE SET
            text=excluded.text, tags=excluded.tags, updated_at=excluded.updated_at,
            status=excluded.status, risk_profile=excluded.risk_profile, hash=excluded.hash,
            source_tag=excluded.source_tag, protect_mark=excluded.protect_mark,
            gray_round=excluded.gray_round, vec=excluded.vec`)
        let n = 0
        for (const r of rows) {
          const vec = r.vec ? vecToBlob(r.vec) : null
          ins.run(
            r.mem_id, r.domain_id, r.layer, r.scope, r.text, r.tags, r.created_at, r.updated_at,
            r.status, r.risk_profile, r.hash, r.producer_agent_id, r.source_tag, r.success_rate,
            r.cost_time_ms, r.token_cost, r.protect_mark, r.gray_round, vec,
          )
          n += 1
        }
        if (savepoint) this.db.exec('RELEASE reindex_mem')
        this._generation += 1
        metaSet(this.db, 'index:generation', String(this._generation))
        metaSet(this.db, 'index:rebuilt_at', String(Date.now()))
        this._stable.clear()
        return { rows: n, generation: this._generation }
      } catch (err) {
        if (savepoint) {
          try {
            this.db.exec('ROLLBACK TO reindex_mem')
            this.db.exec('RELEASE reindex_mem')
          } catch {
            /* 回滚本身失败：索引保持半成品，但异常仍按原语义上抛 */
          }
        }
        throw err
      }
    } catch (e) {
      // 注意：这里是「保证异常不打断调用方」的兜底，不是掩盖失败 —— 上面的内层 catch
      // 已经把半成品索引 ROLLBACK 掉了，所以走到这里时索引仍是重建前的完整状态。
      this.log.warn?.('[dsh-suite-memory] reindex 失败', e?.message)
      return { rows: 0, generation: this._generation }
    }
  }

  /** 扫描四层正文文件 → 索引行。 */
  scanFiles(reused = null) {
    const out = []
    const used = new Set()
    const files = [
      { layer: 'L1', scope: 'g', file: suitePath(this.root, 'profile', 'profile.md'), domain: GLOBAL_DOMAIN },
      { layer: 'L2', scope: 'g', file: suitePath(this.root, 'user', 'MEMORY.md'), domain: GLOBAL_DOMAIN },
      { layer: 'L3', scope: 'p', file: suitePath(projectRoot(this.dataRoot, this.domainId), 'project', 'MEMORY.md'), domain: this.domainId },
      // L4：按日分文件，逐文件扫描（旧版 journal.md 一并兼容）
      ...this.journalFiles().map((file) => ({ layer: 'L4', scope: 'p', file, domain: this.domainId })),
    ]
    for (const f of files) {
      let text = ''
      try {
        text = readFileTextSync(f.file)
      } catch {
        continue
      }
      if (!text) continue
      for (const line of text.split('\n')) {
        const t = line.trim()
        if (!t.startsWith('- ')) continue
        const p = parseMarks(t)
        if (!p.body) continue
        const hash = contentHash(p.body, f.layer, SOURCE_TAG.MANUAL)
        let memId = reused?.get(`${f.layer}|${hash}`) ?? null
        const isNewId = !memId || used.has(memId)
        if (isNewId) memId = `${f.layer}-${nextSeq(`mem:${f.layer}`).toString(36)}`
        used.add(memId)
        if (isNewId) {
          try {
            this.db.prepare('INSERT OR REPLACE INTO mem_id_map(layer, hash, mem_id) VALUES(?,?,?)')
              .run(f.layer, hash, memId)
          } catch { /* 映射表写不进不影响索引本身 */ }
        }
        const created = Date.parse((/\[\s*([^\]]+)\s*\]/.exec(t)?.[1] ?? '') + ':00')
        const ts = Number.isFinite(created) ? created : Date.now()
        const status = p.marks.includes('cold') ? STATUS.GRAY
          : (/\(quarantine\)|隔离/.test(t) ? STATUS.QUARANTINE : STATUS.ACTIVE)
        out.push({
          mem_id: memId,
          domain_id: f.domain,
          layer: f.layer,
          scope: p.scope ?? f.scope,
          text: t.slice(0, MAX_ENTRY_CHARS),
          tags: p.marks.join(','),
          created_at: ts,
          updated_at: ts,
          status,
          risk_profile: Number(/\brisk:(\d+)/.exec(t)?.[1] ?? 0),
          hash,
          producer_agent_id: '',
          source_tag: SOURCE_TAG.MANUAL,
          success_rate: 0,
          cost_time_ms: 0,
          token_cost: estimateTokens(p.body),
          protect_mark: p.marks.includes('pinned') || p.marks.includes('forced') ? 1 : 0,
          gray_round: 0,
          vec: hashBowVec(p.body),
        })
      }
    }
    return out
  }

  // ── 轮次与会话 ───────────────────────────────────────────────────────────

  /** 会话开始。 */
  onSessionStart({ sessionId, source } = {}) {
    try {
      const sid = String(sessionId ?? 'unknown')
      const st = {
        sessionId: sid,
        cooldownLeft: 0,
        escapeType: null,
        ruleVersion: this._rulePack?.ruleVersion ?? RULE_VERSION,
        lastActiveTs: this.monotonicNow(),
        ttlDays: this.cfg?.fastpath?.sessionStateTtlDays ?? 7,
        source: source ?? null,
        turnCount: 0,
        l5Count: 0,
        subtasks: new Set(),
        lastSupplemented: false,
      }
      this._sessions.set(sid, st)
      this._l5Count.set(sid, 0)
      // 稳定前缀在会话开始建立
      this.stableBlock('profile')
      this.stableBlock('project')
      this.persistSessionState(sid, st)
      return st
    } catch (e) {
      this.log.warn?.('[dsh-suite-memory] onSessionStart 异常（不阻塞）', e?.message)
      return null
    }
  }

  /** 是否有进行中的子任务（快答判定要保守）。 */
  hasActiveSubtask(sid) {
    const st = this._sessions.get(String(sid))
    return !!st && st.subtasks.size > 0
  }

  /** 上一轮是否做过补充注入（快答判定用）。 */
  lastTurnSupplemented(sid) {
    const st = this._sessions.get(String(sid))
    return !!st && st.lastSupplemented === true
  }

  /** 记录轻量轮（快答/轻任务）：只写轻量标记行（§5.5.2）。 */
  recordLightTurn({ turnId, sessionId, lane, judged } = {}) {
    try {
      const sid = String(sessionId ?? 'unknown')
      const st = this._sessions.get(sid)
      if (st) {
        st.turnCount += 1
        st.lastActiveTs = this.monotonicNow()
        st.lastSupplemented = false
      }
      const fp = {
        lane: lane === 'light_tool' ? 'light_tool' : 'chat',
        category: judged?.category ?? null,
        rule_version: judged?.ruleVersion ?? this._rulePack?.ruleVersion ?? RULE_VERSION,
        cooldown: judged?.cooldown === true,
      }
      if (fp.lane === 'light_tool' && judged?.toolId) fp.tool_id = judged.toolId
      const line = {
        turn_id: String(turnId ?? `t${(this._turnSeq += 1).toString(36)}`),
        domain_id: this.domainId,
        session_id: sid,
        ts: Math.floor(Date.now() / 1000),
        fast_path: fp,
        injected: [],
        model_calls: 0,
      }
      this.appendDecision(line)
      return line
    } catch (e) {
      this.log.warn?.('[dsh-suite-memory] recordLightTurn 异常（不阻塞）', e?.message)
      return null
    }
  }

  /** 记录逃逸（§9.6）。 */
  recordEscape({ sessionId, escapeType } = {}) {
    try {
      const sid = String(sessionId ?? 'unknown')
      const st = this._sessions.get(sid)
      if (st) {
        st.escapeType = escapeType ?? null
        st.lastActiveTs = this.monotonicNow()
      }
      appendJsonlSync(suitePath(this.root, 'metrics', 'escapes.jsonl'), {
        ts: Date.now(),
        session_id: sid,
        domain_id: this.domainId,
        escape_type: escapeType ?? null,
      })
      return true
    } catch {
      return false
    }
  }

  /** 用户纠正检测（词表命中 + 与上一轮相似度）。 */
  detectUserCorrection(text, sessionState) {
    try {
      const norm = normalizeText(text ?? '')
      if (!norm) return false
      const words = this._rulePack?.negation ?? DEFAULT_RULE_PACK.negation
      for (const w of words) {
        const nw = normalizeText(w)
        if (nw && norm.includes(nw)) return true
      }
      // 上一轮若注入过而本轮很短且含否定词，也算纠正（保守）
      if (sessionState?.lastSupplemented === true && norm.length <= 12) {
        return /不|别|错|重/.test(norm)
      }
      return false
    } catch {
      return false
    }
  }

  /** 轮次结束：写标准决策日志行 + 轮次摘要。 */
  async onTurnStop({ payload, sessionId } = {}) {
    try {
      const sid = String(sessionId ?? 'unknown')
      const st = this._sessions.get(sid)
      const turnId = this.turnIdOf(payload)
      const last = this._lastRetrieval.get(sid)
      const injected = []
      const filtered = []
      const scores = {}
      let budgetUsed = 0
      const budgetCap = BUDGETS.retrieved
      if (last) {
        for (const it of last.rows ?? []) {
          injected.push(it.id)
          scores[it.id] = round4(it.score)
        }
        for (const f of last.filtered ?? []) filtered.push({ mem_id: f.mem_id, reason: f.reason })
        budgetUsed = last.budget?.used ?? 0
      }
      const riskFlags = []
      for (const it of last?.rows ?? []) {
        if (Number(it.row?.risk_profile ?? 0) >= (this.cfg?.fuse?.riskHighThreshold ?? 70)) {
          riskFlags.push({ mem_id: it.id, kind: 'risk_high' })
        }
      }
      const opIds = this._pendingOpIds.get(sid) ?? []
      const line = {
        turn_id: turnId,
        domain_id: this.domainId,
        ts: Math.floor(Date.now() / 1000),
        injected,
        filtered,
        scores,
        budget_used: budgetUsed,
        budget_cap: budgetCap,
        risk_flags: riskFlags,
        op_ids: opIds,
        model_calls: last?.modelCalls ?? 0,
      }
      this.appendDecision(line)
      this._pendingOpIds.set(sid, [])

      // 轮次摘要（mem:turns 用）
      appendJsonlSync(suitePath(this.root, 'metrics', 'turns.jsonl'), {
        ts: Date.now(),
        turn_id: turnId,
        domain_id: this.domainId,
        session_id: sid,
        injected_count: injected.length,
        filtered_count: filtered.length,
        budget_used: budgetUsed,
        budget_cap: budgetCap,
        op_ids: opIds,
      })

      if (st) {
        st.turnCount += 1
        st.lastActiveTs = this.monotonicNow()
        this.persistSessionState(sid, st)
      }
      this._lastRetrieval.delete(sid)
      return line
    } catch (e) {
      this.log.warn?.('[dsh-suite-memory] onTurnStop 异常（不阻塞）', e?.message)
      return null
    }
  }

  /**
   * 对话 → 条目的自动沉淀（2026-12-10 增补）。
   *
   * 设计取舍：本包原先只有 `mem:apply` 一条写入路径，实盘 28 轮零沉淀 —— "记忆未来有用"
   * 无从成立。这里补最小自动通路，但**只认用户显式陈述**（"以后都/每次/不要/记住/统一用"
   * 等强指示词），不猜偏好、不总结对话；写入 L3 项目层，立即生效（来源是用户本人），
   * 同时记 `capture` 流水，可看板一键 deprecate 或 opsUndo 回滚。
   *
   * 保守闸门：长度 8–200 字、同域近重复（余弦 ≥0.92）跳过、每日条数上限（默认 20）。
   *
   * @param {{text:string, turnId?:string, layer?:string}} req
   * @returns {{ok:boolean, code?:string, mem_id?:string, layer?:string}}
   */
  captureUserStatement({ text, turnId = '', layer = 'L3' } = {}) {
    try {
      const raw = String(text ?? '').replace(/\s+/g, ' ').trim()
      if (!this.cfg?.capture?.enabled) return { ok: false, code: 'disabled' }
      if (raw.length < 8 || raw.length > 200) return { ok: false, code: 'length' }
      if (!DIRECTIVE_RE.test(raw)) return { ok: false, code: 'no_directive' }
      // 疑问句不是陈述（避免把"我该怎么记住你"存成偏好）
      if (/[?？]\s*$/.test(raw)) return { ok: false, code: 'question' }

      const day = new Date().toISOString().slice(0, 10)
      const cap = Number(this.cfg?.capture?.maxPerDay ?? 20)
      const today = this.#captureCount(day)
      if (today >= cap) return { ok: false, code: 'daily_cap' }

      // 近重复：与现有 active 条目余弦 ≥0.92 视为已有
      const qv = hashBow(raw)
      for (const n of this.listNodes({ limit: 200, status: STATUS.ACTIVE })) {
        const other = String(n.text ?? '')
        if (!other) continue
        if (cosine(qv, hashBow(other)) >= 0.92) return { ok: false, code: 'duplicate', mem_id: n.mem_id }
      }

      const scope = layer === 'L1' || layer === 'L2' ? 'g' : 'p'
      const file = layer === 'L1'
        ? suitePath(this.root, 'profile', 'profile.md')
        : layer === 'L2'
          ? suitePath(this.root, 'user', 'MEMORY.md')
          : suitePath(projectRoot(this.dataRoot, this.domainId), 'project', 'MEMORY.md')
      mkdirpSync(path.dirname(file))
      if (!existsSync(file)) writeFileSync(file, '', 'utf8')
      const line = this.cfg?.capture?.gray === false
        ? `- [${stampNow()}] #scope:${scope} ${raw} #src:turn-${turnId || 'live'}`
        // 算子产出进观察区：自动沉淀默认落 gray（`#cold`），需转正才参与召回，
        // 与 evolve 的 status=gray 约定一致；否则一次误判会被直接写成长期偏好。
        : `- [${stampNow()}] #cold #scope:${scope} ${raw} #src:turn-${turnId || 'live'}`
      appendFileSync(file, line + '\n', 'utf8')

      this.reindex()
      const hit = this.listNodes({ limit: 200 }).find((n) => String(n.text).includes(raw.slice(0, 12)))
      this.#appendCapture({
        ts: Date.now(), turn_id: turnId, domain_id: this.domainId, layer, scope,
        mem_id: hit?.mem_id ?? null, chars: raw.length, text: raw.slice(0, 120),
      })
      return { ok: true, mem_id: hit?.mem_id ?? null, layer }
    } catch (e) {
      this.log.warn?.('[dsh-suite-memory] 自动沉淀异常（不阻塞）', e?.message)
      return { ok: false, code: 'error' }
    }
  }

  #captureCount(day) {
    try {
      const file = suitePath(this.root, 'metrics', 'capture.jsonl')
      if (!existsSync(file)) return 0
      let n = 0
      for (const line of readFileSync(file, 'utf8').split('\n')) {
        if (!line.trim()) continue
        try { if (String(JSON.parse(line).day) === day) n += 1 } catch {}
      }
      return n
    } catch { return 0 }
  }

  #appendCapture(ev) {
    try {
      appendJsonlSync(suitePath(this.root, 'metrics', 'capture.jsonl'), {
        ...ev, day: new Date(ev.ts).toISOString().slice(0, 10),
      })
    } catch {}
  }

  /** 记本轮产生的 op_id（D-21）。 */
  noteOpId(sessionId, opId) {
    const sid = String(sessionId ?? 'unknown')
    const arr = this._pendingOpIds.get(sid) ?? []
    arr.push(String(opId))
    this._pendingOpIds.set(sid, arr)
  }

  /** 缓存本轮检索结果（ctx 模块写入，供 onTurnStop / turnDetail 用）。 */
  setLastRetrieval(sessionId, result) {
    this._lastRetrieval.set(String(sessionId ?? 'unknown'), result)
  }

  /** 取本轮检索结果。 */
  lastRetrieval(sessionId) {
    return this._lastRetrieval.get(String(sessionId ?? 'unknown')) ?? null
  }

  /** 上下文占用（token），由 ctx 回填。 */
  setContextUsage(sessionId, tokens) {
    this._contextUsage.set(String(sessionId ?? 'unknown'), Number(tokens) || 0)
  }

  /** 上下文占用。 */
  contextUsage(sessionId) {
    return this._contextUsage.get(String(sessionId ?? 'unknown')) ?? 0
  }

  /** L5 压缩计数（单会话 ≤3 次）。 */
  bumpL5(sessionId) {
    const sid = String(sessionId ?? 'unknown')
    const n = (this._l5Count.get(sid) ?? 0) + 1
    this._l5Count.set(sid, n)
    return n
  }

  l5Count(sessionId) {
    return this._l5Count.get(String(sessionId ?? 'unknown')) ?? 0
  }

  /** 子 Agent 契约异常（AV-07 滚动窗口）。 */
  noteContractAnomaly(ok) {
    this._contractWindow.push(ok ? 0 : 1)
    if (this._contractWindow.length > 100) this._contractWindow.shift()
    const bad = this._contractWindow.reduce((a, b) => a + b, 0)
    return {
      window: this._contractWindow.length,
      bad,
      ratio: this._contractWindow.length ? bad / this._contractWindow.length : 0,
      alert: this._contractWindow.length >= 100 && bad / this._contractWindow.length > 0.05,
    }
  }

  // ── 决策日志 ─────────────────────────────────────────────────────────────

  /** 当月决策日志文件。 */
  decisionLogFile(ts = Date.now()) {
    const d = new Date(ts)
    return suitePath(this.root, DECISION_DIR, `${DECISION_PREFIX}${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}.jsonl`)
  }

  /** 全部决策日志文件（按月）。 */
  decisionLogFiles() {
    try {
      const dir = suitePath(this.root, DECISION_DIR)
      const fs = requireFs()
      if (!fs?.readdirSync || !fs.existsSync(dir)) return []
      return fs
        .readdirSync(dir)
        .filter((f) => f.startsWith(DECISION_PREFIX) && f.endsWith('.jsonl'))
        .sort()
        .map((f) => path.join(dir, f))
    } catch {
      return []
    }
  }

  /** 追加决策日志行（单行 ≤4000 字节，超限则压缩 scores / filtered）。 */
  appendDecision(line) {
    const file = this.decisionLogFile()
    let json = JSON.stringify(line)
    let bytes = Buffer.byteLength(json, 'utf8')
    if (bytes > MAX_LINE_BYTES) {
      // ① 先砍 scores 到 top-20
      const entries = Object.entries(line.scores ?? {}).sort((a, b) => b[1] - a[1]).slice(0, 20)
      const shrunk = { ...line, scores: Object.fromEntries(entries), truncated_fields: ['scores'] }
      json = JSON.stringify(shrunk)
      bytes = Buffer.byteLength(json, 'utf8')
      if (bytes > MAX_LINE_BYTES) {
        // ② 再砍 filtered 到前 50 条并标注
        const f2 = { ...shrunk, filtered: (line.filtered ?? []).slice(0, 50), truncated_fields: ['scores', 'filtered'] }
        json = JSON.stringify(f2)
        bytes = Buffer.byteLength(json, 'utf8')
        if (bytes > MAX_LINE_BYTES) {
          // ③ 仍超限 → 只留骨架 + 明细指针
          const skeleton = {
            turn_id: line.turn_id, domain_id: line.domain_id, ts: line.ts,
            injected: [], filtered: [], scores: {},
            budget_used: line.budget_used, budget_cap: line.budget_cap,
            risk_flags: [], op_ids: line.op_ids ?? [], model_calls: line.model_calls ?? 0,
            truncated_fields: ['injected', 'filtered', 'scores', 'risk_flags'],
          }
          json = JSON.stringify(skeleton)
        }
      }
    }
    try {
      appendJsonlSync(file, json, { raw: true })
      return true
    } catch (e) {
      this.log.warn?.('[dsh-suite-memory] 决策日志写入失败（不阻塞）', e?.message)
      return false
    }
  }

  /** 读决策日志（分页）。 */
  async readDecisions({ limit = 50, sessionId, turnId } = {}) {
    const files = this.decisionLogFiles()
    const rows = []
    for (const f of files.slice(-3)) {
      const r = await readJsonl(f).catch(() => ({ rows: [], bad: 0 }))
      rows.push(...r.rows)
    }
    let out = rows
    if (sessionId) out = out.filter((r) => r?.session_id === sessionId)
    if (turnId) out = out.filter((r) => r?.turn_id === turnId)
    const n = Math.min(Number(limit) || 50, LIMITS.pageMax)
    return out.slice(-n)
  }

  // ── 会话状态持久化 ───────────────────────────────────────────────────────

  persistSessionState(sid, st) {
    try {
      const file = suitePath(this.root, 'state', 'session', `${safeName(sid)}.json`)
      writeJsonSync(file, {
        session_id: sid,
        cooldown_left: st.cooldownLeft,
        escape_type: st.escapeType,
        rule_version: st.ruleVersion,
        last_active_ts: st.lastActiveTs,
        ttl_days: st.ttlDays,
        turn_count: st.turnCount,
        updated_at: Date.now(),
      })
    } catch {
      /* 状态落盘失败不阻塞 */
    }
  }

  /** 每日首次启动巡检（index.js 同步调用）。 */
  dailySweep() {
    try {
      const today = new Date().toISOString().slice(0, 10)
      const markFile = suitePath(this.root, 'state', 'last-sweep')
      let last = ''
      try {
        last = readFileTextSync(markFile).trim()
      } catch {
        last = ''
      }
      if (last === today) return { skipped: true, reason: 'already_swept_today' }

      const ttlDays = this.cfg?.fastpath?.sessionStateTtlDays ?? 7
      const dir = suitePath(this.root, 'state', 'session')
      const fs = requireFs()
      const removed = []
      if (fs?.readdirSync && fs.existsSync(dir)) {
        const nowMono = this.monotonicNow()
        for (const f of fs.readdirSync(dir)) {
          if (!f.endsWith('.json')) continue
          const p = path.join(dir, f)
          let row
          try {
            row = JSON.parse(fs.readFileSync(p, 'utf8'))
          } catch {
            continue
          }
          const ageDays = (nowMono - Number(row?.last_active_ts ?? 0)) / 86400000
          const sid = String(row?.session_id ?? '')
          const active = this._sessions.has(sid)
          if (ageDays > ttlDays && !active) {
            try {
              fs.unlinkSync(p)
              removed.push(sid)
            } catch {
              /* 忽略 */
            }
          }
        }
      }
      if (removed.length) {
        appendJsonlSync(suitePath(this.root, 'metrics', 'sweep.jsonl'), {
          ts: Date.now(), kind: 'session_state_ttl', removed, ttl_days: ttlDays,
        })
      }
      // 索引代数与体积巡检（不自动 VACUUM，仅记录）
      const count = this.indexCount()
      appendJsonlSync(suitePath(this.root, 'metrics', 'sweep.jsonl'), {
        ts: Date.now(), kind: 'daily', index_rows: count, generation: this._generation,
        vacuum_pending: count > 5000,
      })
      ensureDirSync(path.dirname(markFile))
      try {
        writeJsonSync(markFile + '.json', { day: today })
        const fs2 = requireFs()
        fs2?.writeFileSync?.(markFile, today, 'utf8')
      } catch {
        /* 标记失败会导致重复巡检，可接受 */
      }
      return { skipped: false, removedSessions: removed.length, indexRows: count }
    } catch (e) {
      this.log.warn?.('[dsh-suite-memory] dailySweep 异常（不阻塞）', e?.message)
      return { skipped: true, reason: 'error' }
    }
  }

  // ── 供 api / trace / graph 使用的只读访问器 ──────────────────────────────

  /** 列节点（mem:nodes）。 */
  listNodes({ domain = this.domainId, layer, status, limit = 50, offset = 0, includeCross = false } = {}) {
    const n = Math.min(Number(limit) || 50, LIMITS.pageMax)
    const off = Math.max(0, Number(offset) || 0)
    const where = []
    const params = []
    if (!includeCross) {
      where.push('(domain_id = ? OR domain_id = ?)')
      params.push(String(domain), GLOBAL_DOMAIN)
    }
    if (layer) {
      where.push('layer = ?')
      params.push(String(layer))
    }
    if (status) {
      where.push('status = ?')
      params.push(String(status))
    }
    const sql = `SELECT rowid AS _rowid, * FROM mem${where.length ? ' WHERE ' + where.join(' AND ') : ''} ORDER BY updated_at DESC LIMIT ? OFFSET ?`
    try {
      const rows = this.db.prepare(sql).all(...params, n, off)
      return rows.map((r) => this.shapeRow(r))
    } catch {
      return []
    }
  }

  /** 节点出参形状（13 字段 + 派生）。 */
  shapeRow(r) {
    const marks = parseMarks(r.text ?? '')
    return {
      mem_id: r.mem_id,
      domain_id: r.domain_id,
      layer: r.layer,
      layer_name: LAYER_NAMES[r.layer] ?? r.layer,
      scope: r.scope,
      text: r.text,
      tags: r.tags,
      marks,
      status: r.status,
      risk_profile: Number(r.risk_profile ?? 0),
      hash: r.hash,
      producer_agent_id: r.producer_agent_id ?? '',
      source_tag: r.source_tag,
      success_rate: Number(r.success_rate ?? 0),
      cost_time_ms: Number(r.cost_time_ms ?? 0),
      token_cost: Number(r.token_cost ?? 0),
      protect_mark: Number(r.protect_mark) === 1,
      gray_round: Number(r.gray_round ?? 0),
      created_at: Number(r.created_at ?? 0),
      updated_at: Number(r.updated_at ?? 0),
    }
  }

  /** 关系网络（固定四类：同义 / 依赖 / 冲突 / 候选升级）。 */
  listRelations({ domain = this.domainId, type, limit = 50, nodes } = {}) {
    const rel = readJsonSync(suitePath(this.root, 'relations.json')) ?? { edges: [] }
    const n = Math.min(Number(limit) || 50, LIMITS.pageMax)
    let edges = (rel.edges ?? []).filter((e) => e?.domain_id === domain || !e?.domain_id)
    if (type) edges = edges.filter((e) => e.type === type)
    if (Array.isArray(nodes) && nodes.length) {
      const set = new Set(nodes.map(String))
      edges = edges.filter((e) => set.has(String(e.from)) || set.has(String(e.to)))
    }
    return edges.slice(0, n)
  }

  /**
   * 关系快照 + 诊断段（面板图谱页用）。
   * `listRelations` 保持"返回数组"的旧语义不动（graph.js 等调用方依赖它）；
   * 这里额外给 diag / by_type / rebuilt_at，让面板能回答
   * "空图是因为没产边，还是因为相似度没够到 0.6"。
   */
  relationsSnapshot({ domain = this.domainId, type, limit = 50, nodes } = {}) {
    const rel = readJsonSync(suitePath(this.root, 'relations.json')) ?? { edges: [] }
    return {
      edges: this.listRelations({ domain, type, limit, nodes }),
      diag: rel?.diag ?? null,
      by_type: rel?.by_type ?? {},
      rebuilt_at: rel?.rebuilt_at ?? null,
      all_edges: Array.isArray(rel?.edges) ? rel.edges.length : 0,
    }
  }

  /** 治理待办六类（合并候选 / 冲突处理 / 失效候选 / 升级候选 / 观察复核 / 高危复核）。 */
  listTodos({ domain = this.domainId, tab, limit = 50 } = {}) {
    const n = Math.min(Number(limit) || 50, LIMITS.pageMax)
    const rows = this.listNodes({ domain, limit: LIMITS.pageMax, includeCross: false })
    const riskHigh = this.cfg?.fuse?.riskHighThreshold ?? 70
    const grayRounds = this.cfg?.fuse?.grayRounds ?? 5
    // 2.4 自动转正预审：机器把"该转正的"挑出来并算好条件，但**不改状态** ——
    // 变更仍走 promote（2 级确认）与撤销栈，符合 §8.3「机器给建议、人做决定」。
    // 这样自动化的边界停在"预审"，而不是开一条绕过确认矩阵的写路径。
    const ap = this.cfg?.fuse?.autoPromote ?? {}
    const apEnabled = ap.enabled !== false
    const apRounds = Number(ap.minGrayRounds ?? grayRounds)
    const apRiskBelow = Number(ap.riskBelow ?? riskHigh)
    const todos = []
    for (const r of rows) {
      if (r.status === STATUS.GRAY) {
        if (r.gray_round >= apRounds) {
          const conflict = r.marks?.marks?.includes('conflict') === true
          const autoReady = apEnabled && !conflict && Number(r.risk_profile ?? 0) < apRiskBelow
          todos.push({
            kind: 'observe_review',
            mem_id: r.mem_id,
            reason: autoReady ? 'auto_ready' : (conflict ? 'conflict_mark' : 'gray_rounds_reached'),
            risk: r.risk_profile,
            auto_ready: autoReady,
          })
        }
        continue
      }
      if (r.status === STATUS.QUARANTINE) {
        todos.push({ kind: 'invalid_candidate', mem_id: r.mem_id, reason: 'quarantined', risk: r.risk_profile })
        continue
      }
      if (r.risk_profile >= riskHigh) todos.push({ kind: 'high_risk_review', mem_id: r.mem_id, reason: 'risk_ge_threshold', risk: r.risk_profile })
      if (r.marks?.marks?.includes('conflict')) todos.push({ kind: 'conflict_handle', mem_id: r.mem_id, reason: 'conflict_mark', risk: r.risk_profile })
      if (r.marks?.marks?.includes('merged')) todos.push({ kind: 'merge_candidate', mem_id: r.mem_id, reason: 'merged_mark', risk: r.risk_profile })
      if (r.marks?.marks?.includes('expiry')) todos.push({ kind: 'invalid_candidate', mem_id: r.mem_id, reason: 'expiry_mark', risk: r.risk_profile })
      if (r.marks?.marks?.includes('forced')) todos.push({ kind: 'promote_candidate', mem_id: r.mem_id, reason: 'forced_mark', risk: r.risk_profile })
    }
    const dedup = []
    const seen = new Set()
    for (const t of todos) {
      const k = `${t.kind}:${t.mem_id}`
      if (seen.has(k)) continue
      seen.add(k)
      dedup.push(t)
    }
    const out = tab ? dedup.filter((t) => t.kind === tab) : dedup
    return out.slice(0, n)
  }

  /** 撤销栈最近 N 条。 */
  opsRecent(n = 50) {
    // 写通道落的是 `state/ops.jsonl`（字段是 camel：opId / prevHash）；
    // `state/console_ops.jsonl` 是早期名字。以前只读后者，于是面板"撤销栈"永远 0 条——
    // 用户明明写过，界面却说没操作过。
    const files = ['ops.jsonl', 'console_ops.jsonl'].map((f) => suitePath(this.root, 'state', f))
    const rows = []
    for (const f of files) {
      const r = readJsonlSync(f, { limit: 500 })
      if (Array.isArray(r?.rows)) rows.push(...r.rows)
    }
    rows.sort((a, b) => Number(a?.ts ?? 0) - Number(b?.ts ?? 0))
    // 同一个 opId 会被写两次（apply 一条、undo 一条），按 opId 归并取最后状态，
    // 否则面板上会看到同一操作出现两行（一条 applied、一条 undone）。
    const byId = new Map()
    for (const r of rows) {
      const id = r?.opId ?? r?.op_id
      if (id) byId.set(String(id), r)
      else byId.set(`anon-${byId.size}`, r)
    }
    const merged = [...byId.values()]
    const cap = Math.min(Math.max(1, Number(n) || 50), 50)
    // 统一成面板要的 key（snake），并把 mem_id 提出来——target 是文件路径，直接显示太长。
    return merged.slice(-cap).reverse().map((r) => ({
      op_id: r?.op_id ?? r?.opId ?? null,
      action: r?.action ?? null,
      mem_id: r?.meta?.mem_id ?? null,
      target: r?.target ?? null,
      prev_hash: r?.prev_hash ?? r?.prevHash ?? null,
      hash: r?.hash ?? null,
      state: r?.state ?? 'applied',
      role: r?.role ?? r?.meta?.role ?? null,
      role: r?.role ?? null,
      confirm_level: r?.confirm_level ?? r?.confirmLevel ?? null,
      cascade_of: r?.meta?.cascade_of ?? null,
      ts: r?.ts ?? null,
      reversible: r?.state === undefined || r?.state === 'applied',
    }))
  }

  /** 健康检查（mem:health）。 */
  health() {
    const meta = readJsonSync(suitePath(this.root, 'domains', 'domain-meta.json')) ?? { domains: [] }
    // 面板要区分「冻结」与「写开关关着」——两者都报 E_FROZEN，以前 health 只说冻结，
    // 于是界面上写着"冻结 false"却什么都写不进去。这里把两道的真实状态分开给。
    const writeOn = this.cfg?.console?.writeEnabled === true
    const frozenNow = this.isFrozen()
    let dbBytes = 0
    try { dbBytes = Number(statSync(suitePath(this.root, 'index', 'memory.db')).size) || 0 } catch { dbBytes = 0 }
    return {
      plugin: 'dsh-suite-memory',
      ok: !frozenNow,
      // 三态：frozen / read_only / ok。以前只有 frozen 与 ok 两态，"写开关关着"也报 ok，
      // 面板于是显示"健康：正常"而所有按钮都是死的。
      status: frozenNow ? 'frozen' : (writeOn ? 'ok' : 'read_only'),
      data_root: this.dataRoot,
      root: this.root,
      domain_id: this.domainId,
      domain_mode: this.domainMode(),
      domain_workspace: this.workspace ?? null,
      index_rows: this.indexCount(),
      index_generation: this._generation,
      index_bytes: dbBytes,
      vec_dim: this.embedder?.mode === 'lexical-only' ? 0 : 512,
      embed_mode: this.embedder?.mode ?? 'unknown',
      frozen: frozenNow,
      // 写开关与冻结是两道独立的闸门，但都报 E_FROZEN（shared/audit.js:131/134）。
      write_enabled: writeOn,
      read_only: !writeOn || frozenNow,
      fastpath_enabled: this.cfg?.fastpath?.enabled === true,
      frozen_reason: (() => { try { return String(this.frozenReason?.() ?? '') } catch { return '' } })(),
      domains: (meta.domains ?? []).map((d) => ({ id: d.id, mode: d.mode, workspace: d.workspace ?? null })),
      modules: this.cfg?.modules ?? {},
      decision_log_files: this.decisionLogFiles().length,
      rule_pack_verified: this.rulePackVerified(),
      rule_pack_source: this.rulePackSource(),
      rule_pack_reload: this.lastReload(),
      ts: Date.now(),
    }
  }
}

// ---------------------------------------------------------------------------
// 内部工具
// ---------------------------------------------------------------------------

function round4(n) {
  return Math.round(Number(n) * 10000) / 10000
}

function rowidBm25(byRowid, rowid) {
  if (!byRowid || rowid < 0) return 0
  return byRowid.get(rowid) ?? 0
}

/**
 * 稳定前缀的一层（画像 / 规则 / 项目约定）。
 *
 * 裁定 MEM-10：只注入「真实条目」。基线文件自带 `# 标题` 行、HTML 注释与空行
 * （`shared/init.js:115-116` 写入的脚手架），它们不是记忆正文；剥离后若一条
 * `- ` 开头的条目都不剩，本层返回空串，使 SPEC「空数据返回空串」在真实数据根
 * 上成立，而不是把脚手架当画像注入。
 */
function section(title, body, budget) {
  const b = meaningfulBody(body)
  if (!b) return ''
  const body2 = clipTokens(b, Math.max(1, budget - estimateTokens(`## ${title}\n`)))
  if (!body2) return ''
  return `## ${title}\n${body2}\n`
}

/** 剥掉标题行、HTML 注释与空行，只保留条目行（`- ` 开头）及其续行。 */
function meaningfulBody(body) {
  const raw = String(body ?? '')
  if (!raw) return ''
  const withoutComments = raw.replace(/<!--[\s\S]*?-->/g, '')
  const lines = []
  for (const ln of withoutComments.split('\n')) {
    const t = ln.trim()
    if (!t) continue
    if (t.startsWith('#')) continue
    lines.push(t)
  }
  const entries = lines.filter((t) => t.startsWith('- '))
  if (entries.length === 0) return ''
  return lines.join('\n')
}

function joinSegments(segs) {
  return segs.filter(Boolean).join('\n')
}

function clipTokens(text, budget) {
  const s = String(text ?? '')
  if (!s) return ''
  if (estimateTokens(s) <= budget) return s
  // 按行贪心截断，保证稳定前缀不被半行截断
  const lines = s.split('\n')
  const out = []
  let used = 0
  for (const ln of lines) {
    const c = estimateTokens(ln + '\n')
    if (used + c > budget) break
    out.push(ln)
    used += c
  }
  return out.join('\n')
}

function safeName(s) {
  return String(s).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120) || 'unknown'
}

function toCamelDeep(v) {
  if (Array.isArray(v)) return v.map(toCamelDeep)
  if (v && typeof v === 'object') {
    const out = {}
    for (const [k, val] of Object.entries(v)) out[toCamel(k)] = toCamelDeep(val)
    return out
  }
  return v
}

let _fs = null
function requireFs() {
  if (!_fs) _fs = { existsSync, readdirSync, readFileSync, unlinkSync, writeFileSync }
  return _fs
}

function readFileTextSync(file) {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return ''
  }
}

/** 同步向量化（仅 hash-bow 档位；其它档位 reindex 时不给向量，召回退化为纯词法）。 */
function hashBowVec(text) {
  try {
    return normalize(hashBow(text))
  } catch {
    return null
  }
}
