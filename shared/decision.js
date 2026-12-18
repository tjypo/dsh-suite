/**
 * 决策编排层 —— 三单（记忆 v6.4 / 工具路由 v1.6 / 进化 v1.1）共用的模型角色调度面。
 *
 * 解决的问题（本轮测绘发现的阻断项）：
 *   施工单把「专用角色 → 主模型 → 规则 → 人工」写成固定四层降级链（v6.4 §7.3），
 *   但实物里每个插件的 provider 各自去 `ctx.get('llm')` 探针，宿主并不提供该服务，
 *   于是全部静默落到 `E_MODEL_DEGRADED`。本模块把「找模型 / 限流 / 超时 / 退避 /
 *   置信度门槛 / 审计」收成唯一入口，插件只声明「角色 + 提示词 + 解析器 + 规则兜底」。
 *
 * 与 SPEC 的对应关系：
 *   §7.1 白名单        —— 角色级 allowModel 开关，router 角色**禁止**调用模型（80 ms 硬预算）
 *   §7.3 四层降级      —— dedicate → main → rule → human；任一层超时/不可用/低置信直接下一层
 *   §7.3 唯一重试例外  —— 429 或瞬断只退避一次（backoff_max=1），退避后仍失败即下一层
 *   §7.4 限额          —— 单轮 ≤2 次调用、≤600 token；复用 BudgetLedger 的月度/日度额度
 *
 * 硬纪律（与 DEV-GUIDE §4 一致）：
 *   1. 默认零网络：未显式注入 provider 且未配置 apiKey 时，一次请求都不发。
 *   2. 任何异常都必须降级而不是抛出——调用方拿到的一定是 `{ok, value, layer}`。
 *   3. 本模块不写业务数据，只追加决策审计 `metrics/decision_audit.jsonl`。
 */

import path from 'node:path'
import { appendJsonlSync, readJsonSync } from './fsx.js'
import { estimateTokens, LIMITS, BUDGETS } from './budget.js'

/** 决策角色定义。`allowModel=false` 的角色永不发起模型调用。 */
export const DECISION_ROLES = Object.freeze({
  // 分流/快答：施工单 §7.2「分流角色默认以规则实现，不部署模型」
  router: { label: '分流与快答', allowModel: false, connectMs: 800, generateMs: 800, floor: 0.6, tokensOut: 60 },
  // 工具复筛（v1.6 §8.4）：异步、延迟一拍，允许秒级。
  // 生成超时按"本机网关"量级给（实测 5–9 s，云端 1–2 s）；仍由单轮/日/月额度上限兜底。
  rescreen: {
    label: '工具复筛', allowModel: true, connectMs: 3000, generateMs: 20000, floor: 0.6,
    tokensIn: BUDGETS.rescreenIn, tokensOut: BUDGETS.rescreenOut,
  },
  // 高危裁决（v6.4 §7.2）：默认关闭，仅高危操作时出建议，不具决定效力
  arbiter: {
    label: '高危裁决', allowModel: true, connectMs: 800, generateMs: 800, floor: 0.6,
    tokensOut: 200, defaultEnabled: false,
  },
  // 检索改写（2026-12-10 增补）：把自然问句改写成检索关键词，供记忆召回二次检索。
  // 只输出词，不做推理，故生成时长给得比复筛紧；失败一律降级为本地召回。
  expand: {
    label: '检索改写', allowModel: true, connectMs: 1500, generateMs: 4000, floor: 0.5,
    tokensIn: 300, tokensOut: 80,
  },
  // 整理沉淀（v6.4 §7.4 / v1.1 §8.4）
  curator: {
    label: '整理沉淀', allowModel: true, connectMs: 2000, generateMs: 60000, floor: 0.6,
    tokensIn: LIMITS.curatorMaxIn, tokensOut: LIMITS.curatorMaxOut,
  },
  // 偏好归纳（v1.1 §9.2）
  precip: {
    label: '偏好归纳', allowModel: true, connectMs: 2000, generateMs: 20000, floor: 0.6,
    tokensIn: BUDGETS.precipIn, tokensOut: BUDGETS.precipOut,
  },
})

/** 可重试的瞬时失败（只重试一次，SPEC §7.3 唯一例外）。 */
const RETRYABLE_STATUS = new Set([408, 429, 500, 502, 503, 504])

/** 决策层错误：只在 provider 内部使用，外部一律降级。 */
export class DecisionError extends Error {
  constructor(code, details = {}) {
    super(`${code}${details.reason ? `:${details.reason}` : ''}`)
    this.name = 'DecisionError'
    this.code = code
    this.details = details
    if (details.status !== undefined) this.status = details.status
  }
}

function sleep(ms, signal) {
  if (!(ms > 0)) return Promise.resolve()
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms)
    if (signal && typeof signal.addEventListener === 'function') {
      signal.addEventListener('abort', () => { clearTimeout(t); resolve() }, { once: true })
    }
  })
}

/** 给任意 promise 套硬超时；超时以 DecisionError('E_MODEL_DEGRADED',{reason:'timeout'}) 拒绝。 */
function withTimeout(promise, ms, reason = 'timeout') {
  if (!(ms > 0)) return promise
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new DecisionError('E_MODEL_DEGRADED', { reason })), ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

/**
 * HTTP provider：OpenAI 兼容的 /chat/completions。
 * 只在显式配置 apiKey 时才会被构造（默认零网络）。
 */
export function makeHttpProvider({
  baseUrl = 'https://api.deepseek.com/v1',
  apiKey,
  model = 'deepseek-chat',
  fetchImpl,
  retryJitterMs = 500,
  extra = {},
} = {}) {
  if (!apiKey) return null
  return async function httpProvider(prompt, opts = {}) {
    const f = fetchImpl ?? globalThis.fetch
    if (typeof f !== 'function') throw new DecisionError('E_MODEL_DEGRADED', { reason: 'no_fetch' })
    const url = `${String(baseUrl).replace(/\/+$/, '')}/chat/completions`
    const extraKeys = Object.keys(extra ?? {})
    /** 组装请求体；withExtra=false 用于网关不认附加字段时的降级重试 */
    const buildBody = (maxTokens, withExtra) => JSON.stringify({
      model,
      messages: [{ role: 'user', content: String(prompt ?? '') }],
      max_tokens: maxTokens,
      temperature: 0,
      stream: false,
      ...(withExtra ? extra : {}),
    })
    const once = async (maxTokens, withExtra, generateMs) => {
      const ctrl = new AbortController()
      const timer = setTimeout(() => ctrl.abort(), generateMs)
      try {
        return await f(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
          body: buildBody(maxTokens, withExtra),
          signal: ctrl.signal,
        })
      } finally {
        clearTimeout(timer)
      }
    }
    const genMs = opts.generateMs ?? 8000
    let res = await once(opts.maxTokens ?? 300, extraKeys.length > 0, genMs)
    // 网关可能因未知字段返回 400：剥掉附加字段再试一次，保持"附加字段是优化、不是硬依赖"
    if (!res?.ok && extraKeys.length > 0 && (res?.status === 400 || res?.status === 422)) {
      res = await once(opts.maxTokens ?? 300, false, genMs)
    }
    if (!res?.ok) {
      throw new DecisionError('E_MODEL_DEGRADED', { reason: 'http_status', status: res?.status })
    }
    const json = await res.json()
    return json?.choices?.[0]?.message?.content ?? ''
  }
}

/**
 * 决策引擎。一个 dataRoot 一个实例（三插件共享同一额度账本与审计文件）。
 */
export class DecisionEngine {
  /**
   * @param {object} opts
   * @param {string} opts.dataRoot 数据根（审计与额度落盘）
   * @param {object} [opts.ctx] 宿主 context（用于探针 `ctx.get('llm')`）
   * @param {object} [opts.log] 日志器
   * @param {object} [opts.budget] BudgetLedger 实例（缺省则不限额，仅计量）
   * @param {object} [opts.config] 决策配置（见 resolveDecisionConfig）
   * @param {(ms:number)=>Promise<void>} [opts.sleepImpl] 测试注入
   */
  constructor({ dataRoot, ctx = null, log = null, budget = null, config = {}, sleepImpl = sleep } = {}) {
    this.dataRoot = dataRoot
    this.ctx = ctx
    this.log = log
    this.budget = budget
    this.config = config
    this.sleepImpl = sleepImpl
    this.providers = new Map()
    this.now = config.now ?? (() => Date.now())
    this.auditFile = dataRoot ? path.join(dataRoot, 'metrics', 'decision_audit.jsonl') : null
  }

  /** 显式注入某个角色的 provider（最高优先级，测试与宿主适配都用它）。 */
  setProvider(role, fn) {
    if (fn) this.providers.set(role, fn)
    else this.providers.delete(role)
    return this
  }

  getProvider(role) {
    if (this.providers.has(role)) return this.providers.get(role)
    // 宿主探针：不同版本可能叫 llm / model / inference，统一找可用的单次补全函数
    const svcNames = ['llm', 'model', 'inference']
    for (const name of svcNames) {
      let svc
      try {
        svc = this.ctx?.get?.(name)
      } catch {
        svc = null
      }
      if (!svc) continue
      const fn = svc.complete ?? svc.chat ?? svc.generate ?? svc.request
      if (typeof fn !== 'function') continue
      const provider = (prompt, opts = {}) => fn.call(svc, {
        prompt,
        model: this.config.model ?? 'deepseek-chat',
        maxTokens: opts.maxTokens,
        signal: opts.signal,
      })
      this.providers.set(role, provider)
      return provider
    }
    // HTTP 兜底：仅当显式给了 apiKey
    const http = makeHttpProvider({
      baseUrl: this.config.apiBase,
      apiKey: this.config.apiKey,
      model: this.config.model,
      fetchImpl: this.config.fetchImpl,
      retryJitterMs: this.config.retryJitterMs,
      extra: this.config.extra,
    })
    if (http) {
      this.providers.set(role, http)
      return http
    }
    return null
  }

  /** 该角色当前是否有可用模型（用于 health / 直通判据）。 */
  hasModel(role) {
    if (!DECISION_ROLES[role]?.allowModel) return false
    return typeof this.getProvider(role) === 'function'
  }

  #charge(role, tokensIn, tokensOut) {
    if (!this.budget?.chargeConsumed) return
    try {
      this.budget.chargeConsumed(role, tokensIn + tokensOut)
    } catch {
      /* 计量失败不影响主链路 */
    }
  }

  #audit(row) {
    if (!this.auditFile) return
    try {
      appendJsonlSync(this.auditFile, row)
    } catch {
      /* 审计写失败不影响主链路 */
    }
  }

  /**
   * 执行一次决策。
   *
   * @param {object} req
   * @param {string} req.role DECISION_ROLES 的键
   * @param {string} req.prompt 送给模型的提示词
   * @param {(text:string, raw:any)=>{value:any, confidence?:number}} [req.parse] 输出解析器
   * @param {()=>any} [req.rule] 规则层兜底（同步或返回 Promise）
   * @param {object} [req.meta] 审计附加字段
   * @returns {Promise<{ok:boolean, value:any, layer:'model'|'rule'|'human'|'disable', code:string|null,
   *   reason:string|null, confidence:number|null, tokensIn:number, tokensOut:number,
   *   latencyMs:number, retried:boolean, text?:string}>}
   */
  async decide({ role, prompt = '', parse = null, rule = null, meta = {} } = {}) {
    const started = this.now()
    const def = DECISION_ROLES[role]
    const base = {
      role, tokensIn: 0, tokensOut: 0, confidence: null, retried: false,
      latencyMs: 0, code: null, reason: null,
    }

    const finish = (layer, value, extra = {}) => {
      const row = {
        ...base, ...extra, ok: layer === 'model' || layer === 'rule' || layer === 'human',
        layer, value: undefined, latencyMs: this.now() - started, ts: started, ...meta,
      }
      delete row.value
      this.#audit(row)
      return { ...base, ...extra, ok: layer !== 'disable', layer, value }
    }

    if (!def) {
      return finish('disable', null, { ok: false, code: 'E_SCHEMA', reason: 'unknown_role' })
    }

    // 规则角色：不碰模型（快答判定 ≤80 ms 硬预算）
    const ruleValue = async () => (typeof rule === 'function' ? rule() : null)

    if (def.allowModel !== true) {
      return finish('rule', await ruleValue(), { reason: 'rule_only' })
    }

    const provider = this.getProvider(role)
    if (typeof provider !== 'function') {
      return finish('rule', await ruleValue(), { code: 'E_MODEL_DEGRADED', reason: 'no_provider' })
    }

    const tokensIn = Math.min(def.tokensIn ?? 0, estimateTokens(String(prompt ?? '')))
    const tokensOut = def.tokensOut ?? 0

    // 额度闸门（SPEC §7.4 由通道层强制）
    if (this.budget?.request) {
      let grant
      try {
        grant = this.budget.request(role, { tokensIn, tokensOut })
      } catch {
        grant = { ok: true }
      }
      if (grant && grant.ok === false) {
        return finish('rule', await ruleValue(), {
          code: grant.code ?? 'E_BUDGET_EXCEEDED', reason: grant.reason ?? 'budget', tokensIn,
        })
      }
    }

    let retried = false
    let attempt = 0
    let text = ''
    const maxAttempts = 1 + Math.max(0, Math.min(1, this.config.retryMax ?? 1)) // 只允许一次重试
    // 压测/测试用的统一超时覆盖；生产不设时按角色 connect+generate 计算
    const budgetMs = this.config.timeoutMsOverride ?? (def.connectMs + def.generateMs)

    while (attempt < maxAttempts) {
      attempt += 1
      try {
        const raw = await withTimeout(
          Promise.resolve().then(() => provider(prompt, {
            generateMs: def.generateMs,
            maxTokens: tokensOut || undefined,
            role,
          })),
          budgetMs,
          'timeout',
        )
        text = typeof raw === 'string' ? raw : (raw?.text ?? raw?.content ?? '')
        break
      } catch (e) {
        const status = e?.status
        const retryable = RETRYABLE_STATUS.has(status) || e?.details?.reason === 'network'
        if (retryable && attempt < maxAttempts) {
          retried = true
          const jitter = this.config.retryJitterMs ?? 500
          await this.sleepImpl(jitter)
          continue
        }
        const reason = e?.details?.reason ?? (e?.code === 'E_MODEL_DEGRADED' ? 'provider_error' : 'exception')
        this.log?.warn?.(`[dsh-suite-decision] ${role} 降级：${reason}${status ? ` (status=${status})` : ''}`)
        return finish('rule', await ruleValue(), {
          code: 'E_MODEL_DEGRADED', reason, tokensIn, retried,
        })
      }
    }

    // 置信度门槛（SPEC §7.3：低于 0.6 直接进下一层）
    let value = text
    let confidence = null
    if (typeof parse === 'function') {
      try {
        const parsed = parse(text, null) ?? {}
        value = parsed.value ?? parsed
        confidence = typeof parsed.confidence === 'number' ? parsed.confidence : null
      } catch (e) {
        return finish('rule', await ruleValue(), {
          code: 'E_MODEL_DEGRADED', reason: 'parse_failed', tokensIn, retried,
        })
      }
    }
    if (confidence !== null && confidence < (def.floor ?? 0.6)) {
      return finish('rule', await ruleValue(), {
        code: 'E_MODEL_DEGRADED', reason: 'low_confidence', confidence, tokensIn, retried,
      })
    }

    this.#charge(role, tokensIn, tokensOut)
    return finish('model', value, { confidence, tokensIn, tokensOut, retried, text })
  }
}

/**
 * 从环境与配置解析决策层参数。
 * 优先级：显式配置 > 环境变量。默认全部关闭（零网络）。
 */
export function resolveDecisionConfig({ config = {}, env = process.env } = {}) {
  const apiKey = config.apiKey || env.DSH_SUITE_API_KEY || null
  const enabled = config.enabled === true || (config.enabled !== false && Boolean(apiKey))
  // 附加请求字段：默认关闭思维链（推理模型的思考过程对"选几个工具"无价值，只是纯延迟与纯费用）
  // DSH_SUITE_THINKING=default 可恢复网关默认行为；DSH_SUITE_PARAMS 传 JSON 可整体覆盖。
  const thinking = String(config.thinking ?? env.DSH_SUITE_THINKING ?? 'disabled').toLowerCase()
  let extra = config.extra && typeof config.extra === 'object' ? { ...config.extra } : {}
  if (!config.extra) {
    if (thinking === 'disabled') extra.thinking = { type: 'disabled' }
    const raw = env.DSH_SUITE_PARAMS
    if (raw) {
      try {
        const parsed = JSON.parse(raw)
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) extra = { ...extra, ...parsed }
      } catch {
        /* 非法 JSON 忽略，保持默认 */
      }
    }
  }
  return {
    enabled,
    apiBase: config.apiBase || env.DSH_SUITE_API_BASE || 'https://api.deepseek.com/v1',
    model: config.model || env.DSH_SUITE_MODEL || 'deepseek-chat',
    apiKey: enabled ? apiKey : null,
    extra,
    retryMax: Number.isFinite(config.retryMax) ? config.retryMax : 1,
    retryJitterMs: Number.isFinite(config.retryJitterMs) ? config.retryJitterMs : 500,
    now: config.now,
  }
}

/** 进程内共享引擎（同一 dataRoot 三插件复用，避免重复计费与审计分裂）。 */
const SHARED = new Map()

export function getSharedDecisionEngine({ dataRoot, ctx = null, log = null, budget = null, config = {} } = {}) {
  const key = String(dataRoot ?? '')
  const hit = SHARED.get(key)
  if (hit) {
    if (log) hit.log = log
    if (ctx) hit.ctx = ctx
    if (budget) hit.budget = budget
    return hit
  }
  const engine = new DecisionEngine({ dataRoot, ctx, log, budget, config })
  SHARED.set(key, engine)
  return engine
}

export function resetSharedDecisionEngines() {
  SHARED.clear()
}

export default { DECISION_ROLES, DecisionEngine, DecisionError, makeHttpProvider, resolveDecisionConfig, getSharedDecisionEngine }