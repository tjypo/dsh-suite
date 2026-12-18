/**
 * 预算与限额 —— 三单通道层强制，组件不得自行放宽。
 *
 * 汇总来源：
 *   - 记忆 §7.5 预算测算（profile 300 / userRules 500 / projectMemory 800 / retrieved 1500 /
 *     subAgentToMain 600 / 单轮模型 token ≤ 600）
 *   - 工具路由 §7.2 工具段 900 / 目录一级 300 / 分片 500 / 直通 1500 / 子侧 600；
 *     §6.12.4 复筛月度 150 万、日 60 次、单轮 2 次（合装 1 次）、输入 1500、输出 300
 *   - 进化 §7 沉淀月度 30 万、日 3 次、输入 3000、输出 2000；
 *     §8.1 子块索引 200 / 偏好 100 / pinned 正文 300；正文主 1500 / 子 800
 *
 * 裁定 D-09（token 估算口径）：SPEC 全篇只给 token 数值不给估算函数。
 * 本包用**确定性启发式** `estimateTokens`：CJK 字符按 1 token/字、ASCII 按 4 字符/token、
 * 其它按 1 token/字，加 1 个边界 token。该口径只用于预算截断，不用于任何验收指标。
 * 真值在首次注入时由宿主模型实测回写（工具路由 §3.1 `token_cost`、进化 §5.1 `body_tokens`）。
 */
import { readJsonSync, writeJsonSync, appendJsonlSync } from './fsx.js'
import path from 'node:path'

/** 三单各段预算（token）。 */
export const BUDGETS = Object.freeze({
  // 记忆
  profile: 300,
  userRules: 500,
  projectMemory: 800,
  retrieved: 1500,
  subAgentToMain: 600,
  memoryPerTurnModel: 600,
  // 工具路由
  toolsSegment: 900,
  catalogTier1: 300,
  catalogTier2: 500,
  passThrough: 1500,
  toolSubAgentInject: 600,
  rescreenIn: 1500,
  rescreenOut: 300,
  // 进化
  skillsIndex: 200,
  prefs: 100,
  pinnedBody: 300,
  bodyMain: 1500,
  bodySub: 800,
  precipIn: 3000,
  precipOut: 2000,
  // 合装
  threeSuiteMonthlyAlertFactor: 1.2,
})

/** 限额（非 token）。 */
export const LIMITS = Object.freeze({
  // 工具路由复筛
  rescreenCallsPerTurn: 2,
  rescreenCallsPerTurnCoexist: 1,
  rescreenDailyCalls: 60,
  rescreenMonthlyTokens: 1_500_000,
  rescreenAlertRatio: 0.8,
  // 记忆整理
  curatorMaxIn: 30_000,
  curatorMaxOut: 5000,
  curatorDailyPerDomain: 3,
  curatorDailyGlobal: 6,
  curatorSliceLimit: 5,
  curatorEntryLimit: 30,
  // 进化沉淀
  precipDailyCalls: 3,
  precipMonthlyTokens: 300_000,
  precipAlertRatio: 0.8,
  // 记忆单轮模型调用
  memoryModelCallsPerTurn: 2,
  // 通道分页
  pageMax: 200,
  // 决策日志单行
  lineMaxBytes: 4000,
})

/** 估算 token（确定性启发式，见裁定 D-09）。 */
export function estimateTokens(text) {
  const s = String(text ?? '')
  if (!s) return 0
  let tokens = 1
  let asciiRun = 0
  for (const ch of s) {
    const cp = ch.codePointAt(0)
    if (cp < 0x80) {
      asciiRun += 1
      if (asciiRun === 4) {
        tokens += 1
        asciiRun = 0
      }
    } else {
      if (asciiRun) {
        tokens += 1
        asciiRun = 0
      }
      tokens += 1
    }
  }
  if (asciiRun) tokens += 1
  return tokens
}

/**
 * 按预算截断条目。超出按 `score` 降序保留，被截断项返回原因。
 * @template {{id:string, score:number, text:string}} T
 * @param {T[]} items 已按 score 降序或可排序
 * @param {number} budget
 * @param {(item:T)=>number} [costOf]
 * @returns {{kept:T[], truncated:{id:string, reason:'budget_truncated', tokens:number}[], used:number}}
 */
export function truncateByBudget(items, budget, costOf = (it) => estimateTokens(it.text)) {
  const sorted = [...items].sort((a, b) => (b.score ?? 0) - (a.score ?? 0))
  const kept = []
  const truncated = []
  let used = 0
  for (const it of sorted) {
    const cost = costOf(it)
    if (used + cost <= budget) {
      kept.push(it)
      used += cost
    } else {
      truncated.push({ id: it.id, reason: 'budget_truncated', tokens: cost })
    }
  }
  return { kept, truncated, used }
}

/**
 * 月度/日度限额账本。落 `state/budgets.json`，追加型日志记 `metrics/*`。
 * 预算耗尽期间自动转本地兜底并告警；次月 1 日自动复位；
 * 断网冻结期间按冻结时刻水位继续计量、跨月不重置。
 */
export class BudgetLedger {
  /**
   * @param {string} file 绝对路径 `<root>/state/budgets.json`
   * @param {string} logFile 绝对路径 `<root>/metrics/budget.jsonl`
   * @param {object} [opts]
   */
  constructor(file, logFile, opts = {}) {
    this.file = file
    this.logFile = logFile
    this.now = opts.now ?? (() => Date.now())
    this.state = readJsonSync(file) ?? { month: null, day: null, tokens: {}, calls: {}, frozen: null }
  }

  #bucket() {
    const d = new Date(this.now())
    const month = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
    const day = `${month}-${String(d.getDate()).padStart(2, '0')}`
    if (this.state.month !== month) {
      // 次月 1 日自动复位（冻结期间不重置）
      if (this.state.frozen !== true) {
        this.state.tokens = {}
        this.state.calls = {}
      }
      this.state.month = month
    }
    if (this.state.day !== day) {
      this.state.calls = {}
      this.state.day = day
    }
    return this.state
  }

  /** 冻结（断网/巡检）：期间跨月不重置。 */
  freeze(reason) {
    this.state = { ...this.#bucket(), frozen: true, frozenReason: reason }
    this.#persist()
  }

  unfreeze() {
    this.state = { ...this.#bucket(), frozen: false, frozenReason: null }
    this.#persist()
  }

  #persist() {
    try {
      writeJsonSync(this.file, this.state)
    } catch {
      /* 预算账本写失败不阻断主链路 */
    }
  }

  /**
   * 申请一次调用额度。
   * @param {string} role 'rescreen' | 'precip' | 'curator'
   * @param {{tokensIn:number, tokensOut:number, scope?:string}} req
   * @returns {{ok:boolean, code?:'E_BUDGET_EXCEEDED', reason?:string, warn?:boolean, used:number, cap:number}}
   */
  request(role, req) {
    const s = this.#bucket()
    const monthlyCap =
      role === 'rescreen'
        ? LIMITS.rescreenMonthlyTokens
        : role === 'precip'
          ? LIMITS.precipMonthlyTokens
          : null
    const dailyCap =
      role === 'rescreen'
        ? LIMITS.rescreenDailyCalls
        : role === 'precip'
          ? LIMITS.precipDailyCalls
          : role === 'curator'
            ? LIMITS.curatorDailyGlobal
            : null
    const alertRatio = role === 'rescreen' ? LIMITS.rescreenAlertRatio : LIMITS.precipAlertRatio

    const usedTokens = s.tokens[role] ?? 0
    const usedCalls = s.calls[role] ?? 0
    const need = (req.tokensIn ?? 0) + (req.tokensOut ?? 0)

    if (monthlyCap !== null && usedTokens + need > monthlyCap) {
      this.#log(role, 'deny', req, 'monthly_token_cap')
      return { ok: false, code: 'E_BUDGET_EXCEEDED', reason: 'monthly_token_cap', used: usedTokens, cap: monthlyCap }
    }
    if (dailyCap !== null && usedCalls + 1 > dailyCap) {
      this.#log(role, 'deny', req, 'daily_call_cap')
      return { ok: false, code: 'E_BUDGET_EXCEEDED', reason: 'daily_call_cap', used: usedCalls, cap: dailyCap }
    }
    if (role === 'curator' && req.scope) {
      const perDomain = s.calls[`curator:${req.scope}`] ?? 0
      if (perDomain + 1 > LIMITS.curatorDailyPerDomain) {
        this.#log(role, 'deny', req, 'daily_call_cap_per_domain')
        return { ok: false, code: 'E_BUDGET_EXCEEDED', reason: 'daily_call_cap_per_domain', used: perDomain, cap: LIMITS.curatorDailyPerDomain }
      }
      s.calls[`curator:${req.scope}`] = perDomain + 1
    }

    s.tokens[role] = usedTokens + need
    s.calls[role] = usedCalls + 1
    const warn = monthlyCap !== null && s.tokens[role] >= monthlyCap * alertRatio
    this.#persist()
    this.#log(role, 'allow', req, warn ? 'alert_ratio_reached' : null)
    return { ok: true, warn, used: s.tokens[role], cap: monthlyCap ?? dailyCap }
  }

  /** 超时或异常终止的调用按实际消耗计入预算（工具路由 §6.12.1）。 */
  chargeConsumed(role, tokens) {
    const s = this.#bucket()
    s.tokens[role] = (s.tokens[role] ?? 0) + tokens
    this.#persist()
    this.#log(role, 'charge_consumed', { tokensIn: tokens, tokensOut: 0 }, null)
  }

  /** 当前水位（`tr:budget` / `ev:health` 读）。 */
  snapshot() {
    const s = this.#bucket()
    return {
      month: s.month,
      day: s.day,
      frozen: s.frozen === true,
      tokens: { ...s.tokens },
      calls: { ...s.calls },
      caps: {
        rescreenMonthlyTokens: LIMITS.rescreenMonthlyTokens,
        rescreenDailyCalls: LIMITS.rescreenDailyCalls,
        precipMonthlyTokens: LIMITS.precipMonthlyTokens,
        precipDailyCalls: LIMITS.precipDailyCalls,
        curatorDailyGlobal: LIMITS.curatorDailyGlobal,
        curatorDailyPerDomain: LIMITS.curatorDailyPerDomain,
      },
      alertRatio: LIMITS.rescreenAlertRatio,
    }
  }

  #log(role, verdict, req, note) {
    try {
      appendJsonlSync(this.logFile, {
        ts: this.now(),
        role,
        verdict,
        tokens_in: req.tokensIn ?? 0,
        tokens_out: req.tokensOut ?? 0,
        scope: req.scope ?? null,
        note,
      })
    } catch {
      /* 日志失败不阻断 */
    }
  }
}

/**
 * 三单合装月度告警线 = 三单月度预算之和 × 1.2（进化附录 A ③）。
 * v6.4 整理的月度预算数值 SPEC 未复述（U-14），本包按 `curatorDailyGlobal` 折算上界：
 * 每日 6 次 × 30 天 × 单次 (30000 + 5000) token = 630 万 token —— 这是**上界**，
 * 实际告警线在运行期按实测月度均值重算，`v64MonthlyTokens` 由 `mem:health` 上报后填入。
 */
export function threeSuiteAlertLine(v64MonthlyTokens = null) {
  const known = LIMITS.rescreenMonthlyTokens + LIMITS.precipMonthlyTokens
  const total = known + (v64MonthlyTokens ?? 0)
  return {
    known,
    v64: v64MonthlyTokens,
    line: Math.round(total * BUDGETS.threeSuiteMonthlyAlertFactor),
    incomplete: v64MonthlyTokens === null,
  }
}

/** 单页返回上限（三单通道通则：单页不超过 200 条）。 */
export function pageSize(requested) {
  const n = Number(requested)
  if (!Number.isFinite(n) || n <= 0) return 50
  return Math.min(Math.floor(n), LIMITS.pageMax)
}

/** 决策日志单行字节上限（工具路由 §2.3 / 记忆 §5.5）。 */
export function assertLineBytes(json) {
  const bytes = Buffer.byteLength(json, 'utf8')
  if (bytes > LIMITS.lineMaxBytes) {
    const err = new Error(`decision log line too long: ${bytes} > ${LIMITS.lineMaxBytes}`)
    err.code = 'E_LINE_TOO_LONG'
    err.bytes = bytes
    throw err
  }
  return bytes
}

/** 预算账本默认落点。 */
export function budgetLedgerPaths(root) {
  return {
    file: path.join(root, 'state', 'budgets.json'),
    log: path.join(root, 'metrics', 'budget.jsonl'),
  }
}
