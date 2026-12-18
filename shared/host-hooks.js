/**
 * 宿主事件面（只读观测层）
 *
 * 目标：把宿主 5 个事件接进一条只读计数器通道，为后续「234 条工具冻结 / 提示词真实字节 /
 * llm 流接入点」提供实测数据。本文件**只读**：除 counters 外不改任何宿主对象、不改任何流。
 *
 * 契约依据（全部实测，见 docs/HOST-CONTRACTS.md §5）：
 *   1. tools/change           dsh-tools/lib/index.js 里的 `this.ctx.emit("tools/change")`
 *                             → emit 分发，handler 收到 0 个参数，返回值被忽略。
 *   2. system-prompt/assemble dsh-system-prompt/lib/index.js
 *                             → `ctx.waterfall(target, "system-prompt/assemble", assembly, context, () => Promise.resolve(assembly))`
 *                             → handler 签名为 (assembly, context, next)，**必须把 next() 的返回值原样返回**：
 *                               不返回会把 transformed 变成 undefined，宿主随后 `[...transformed.sections]` 抛错，
 *                               整轮系统提示词崩溃。这是本文件最关键的约束。
 *   3. llm/stream             dsh-vision-router `ctx.on('llm/stream', (options, next) => next())`
 *                             → waterfall 分发，签名 (options, next)，同样必须原样转发。
 *   4. session/event          宿主 agent-loop `ctx.on("session/event", (subject, event) => ...)`
 *                             → 非 waterfall，签名 (session, event)，返回值被忽略。
 *   5. agent/request-error    宿主 agent-loop `this.dispatch.waterfall("agent/request-error", {...}, () => Promise.resolve(void 0))`
 *                             → waterfall 分发，签名 (payload, next)，同样必须原样转发。
 *
 * 关于「非 waterfall 形式注册」：cordis 的 `ctx.on(name, listener, options)` 里第三个参数的
 * 真实含义是 **prepend**（`if (typeof options !== "object") options = { prepend: options }`），
 * 不是「以 waterfall 语义注册」。本文件全部调用只传两个参数（即 append/push），从不 prepend，
 * 因此不抢在任何已注册监听之前、不改变链序；waterfall 事件的安全性由「原样转发 next()」保证。
 *
 * 关于 dispose：cordis **没有 `ctx.off()` 方法**（实例方法只有 on/once/register/unregister/dispatch），
 * 正解是调用 `ctx.on()` 返回的 disposer。因此本文件优先用 disposer，只有在 disposer 拿不到时
 * 才退化为 `ctx.off(event, handler)`（两者都做 typeof 守卫），保证任何宿主版本下都能摘干净。
 *
 * 不 import 任何宿主包（硬约束：不得 import @deepseek-ai/dsh-tools，本文件零 import）。
 */

/** 会以 waterfall 方式分发的事件：这类 handler 必须原样 return next() 的结果。 */
const WATERFALL_EVENTS = ['system-prompt/assemble', 'llm/stream', 'agent/request-error']

/** last_error 的截断长度。 */
const ERROR_MAX_CHARS = 200

/**
 * 建立初始计数器（字段必须齐全，值必须可预测）。
 * @returns {{tools_change:number, assembled_bytes_last:number, llm_calls:number, llm_unavailable:number, session_events:number, request_errors:number, last_error:string}}
 */
function initialCounters() {
  return {
    tools_change: 0,
    assembled_bytes_last: -1,
    llm_calls: 0,
    llm_unavailable: 0,
    session_events: 0,
    request_errors: 0,
    last_error: '',
  }
}

/** 安全取字符串（任何异常都退化为空串）。 */
function safeString(value) {
  try {
    if (typeof value === 'string') return value
    if (value === null || value === undefined) return ''
    return String(value)
  } catch {
    return ''
  }
}

/** UTF-8 字节数；无 Buffer 时退化为字符数。 */
function byteLength(text) {
  const s = safeString(text)
  try {
    if (typeof Buffer !== 'undefined' && typeof Buffer.byteLength === 'function') return Buffer.byteLength(s, 'utf8')
  } catch { /* 退化为字符数 */ }
  return s.length
}

/**
 * 与宿主 renderPrompt / renderContextSections 同构地量一段 section 列表：
 * 逐段 trim、丢弃空段、用 "\n\n" 连接（不做 {{变量}} 插值 —— 插值需要 variables 且可能抛错，
 * 这里只做只读度量，不介入装配）。
 *
 * @param {unknown} list
 * @returns {number|null} 取不到（不是数组）时返回 null，用于区分「0 字节」与「拿不到」。
 */
function measureSections(list) {
  if (!Array.isArray(list)) return null
  const parts = []
  for (const item of list) {
    try {
      if (!item || typeof item !== 'object') continue
      const text = safeString(item.text).trim()
      if (text.length > 0) parts.push(text)
    } catch { /* 单段异常不影响整体度量 */ }
  }
  if (parts.length === 0) return 0
  let total = 0
  for (const part of parts) total += byteLength(part)
  total += byteLength('\n\n') * (parts.length - 1)
  return total
}

/** 从 payload 的 failure 结构里抽一条可读摘要（宿主 failure 形如 { message, code, status, ... }）。 */
function summarizeFailure(payload) {
  try {
    const failure = payload && typeof payload === 'object' && payload.failure !== undefined ? payload.failure : payload
    if (typeof failure === 'string') return failure.slice(0, ERROR_MAX_CHARS)
    if (!failure || typeof failure !== 'object') return safeString(failure).slice(0, ERROR_MAX_CHARS)

    const parts = []
    if (typeof failure.code === 'string' && failure.code) parts.push(failure.code)
    if (typeof failure.status === 'number') parts.push(`status=${failure.status}`)
    if (typeof failure.message === 'string' && failure.message) parts.push(failure.message)
    if (typeof failure.provider === 'string' && failure.provider) parts.push(`provider=${failure.provider}`)
    if (parts.length > 0) return parts.join(' | ').slice(0, ERROR_MAX_CHARS)

    try {
      const json = JSON.stringify(failure)
      if (typeof json === 'string') return json.slice(0, ERROR_MAX_CHARS)
    } catch { /* 循环引用等：退回 toString */ }
    return safeString(failure).slice(0, ERROR_MAX_CHARS)
  } catch {
    return ''
  }
}

/**
 * 挂载宿主事件面。
 *
 * @param {object} options
 * @param {object} options.ctx     宿主 ctx（必须有 on；off/get/inject 均软取）
 * @param {object} [options.log]   插件 logger（只用 warn，且整条 try/catch）
 * @param {string} [options.plugin] 插件名，仅用于日志前缀
 * @param {object} [options.metrics] 指标面预留位；host-face 当前传 null，本文件**不猜测**其方法名，故不使用
 * @param {object} [options.core]  插件 core（当前不参与计数，保留签名）
 * @param {object} [options.cfg]   已 resolve 的配置（当前不参与计数，保留签名）
 * @returns {{dispose: Function, counters: object, events: string[]}}
 */
export function installHostHooks({ ctx, log, plugin, metrics, core, cfg } = {}) {
  const label = `dsh-suite-${typeof plugin === 'string' && plugin ? plugin : 'suite'}`
  const counters = initialCounters()
  /** 注册台账：{ event, handler, disposer, target } */
  const registrations = []
  /** 已成功挂上的事件名（按注册顺序去重后返回，便于上层打印） */
  const events = []
  let disposed = false
  /** ctx.inject 的 disposer（若有），dispose 时一并摘下 */
  let injectDisposer = null
  /** llm/stream 是否已挂上（inject 可能被宿主重复调用，必须幂等） */
  let llmStreamBound = false

  /** 所有告警都走这里：logger 自己抛错也绝不外泄。 */
  const warn = (event, error) => {
    try {
      const detail = error && error.message ? error.message : safeString(error)
      log?.warn?.(`[${label}] ${event} 观测异常（不阻塞主链路）`, detail)
    } catch { /* logger 不可用也不外抛 */ }
  }

  /**
   * 注册一个监听。第三个参数一律不传（cordis 会落成 { prepend: false }，即 append），
   * 不抢在任何已有监听之前，不改变链序。
   */
  const register = (target, event, handler) => {
    // 硬性要求：调用 on 之前先 typeof 守卫
    if (!target || typeof target.on !== 'function') return false
    try {
      const disposer = target.on(event, handler)
      registrations.push({
        event,
        handler,
        target,
        disposer: typeof disposer === 'function' ? disposer : null,
      })
      if (!events.includes(event)) events.push(event)
      return true
    } catch (e) {
      warn(event, e)
      return false
    }
  }

  /**
   * 非 waterfall 事件的 handler：只计数，返回值被宿主忽略。
   * 用普通函数（非箭头）以便访问 arguments，兼容「宿主传 0 个参数」的 emit 场景。
   */
  const makeObserver = (event, observe) => function hostHookObserver() {
    try {
      observe(arguments)
    } catch (e) {
      warn(event, e)
    }
    // 明确返回 undefined：emit 忽略返回值，serial 用 isBailed(undefined) 判定继续。
    return undefined
  }

  // ── 1. tools/change ────────────────────────────────────────────────────────
  register(ctx, 'tools/change', makeObserver('tools/change', () => {
    counters.tools_change += 1
  }))

  // ── 2. system-prompt/assemble（waterfall，装配后量字节）────────────────────
  const recordAssembled = (assembly) => {
    try {
      if (!assembly || typeof assembly !== 'object') {
        counters.assembled_bytes_last = -1
        return
      }
      const sectionBytes = measureSections(assembly.sections)
      const contextBytes = measureSections(assembly.contexts)
      if (sectionBytes === null && contextBytes === null) {
        counters.assembled_bytes_last = -1
        return
      }
      counters.assembled_bytes_last = (sectionBytes ?? 0) + (contextBytes ?? 0)
    } catch {
      counters.assembled_bytes_last = -1
    }
  }

  const onAssemble = function hostHookAssemble(assembly, context, next) {
    // 非 waterfall 调用（含自测直接调用、或宿主改版）：只按入参度量，不阻断。
    if (typeof next !== 'function') {
      recordAssembled(assembly)
      return undefined
    }
    // next() 同步抛错必须原样上抛，绝不能吞成 undefined（否则宿主拿不到 assembly）。
    const pending = next()
    try {
      if (pending && typeof pending.then === 'function') {
        // 装配后才知道真实结果：用 then 观测，并原样透传 value / rejection。
        return pending.then(
          (value) => {
            recordAssembled(value && typeof value === 'object' ? value : assembly)
            return value
          },
          (error) => { throw error },
        )
      }
    } catch (e) {
      warn('system-prompt/assemble', e)
    }
    recordAssembled(pending && typeof pending === 'object' ? pending : assembly)
    return pending
  }
  register(ctx, 'system-prompt/assemble', onAssemble)

  // ── 3. llm/stream（只读计数，绝不改流）────────────────────────────────────
  const makeLlmStreamHandler = () => function hostHookLlmStream(options, next) {
    try {
      counters.llm_calls += 1
    } catch (e) {
      warn('llm/stream', e)
    }
    if (typeof next !== 'function') return undefined
    // 原样转发：不包 Promise、不改参数、不读流内容。
    return next()
  }

  // ── 4. session/event ──────────────────────────────────────────────────────
  register(ctx, 'session/event', makeObserver('session/event', () => {
    counters.session_events += 1
  }))

  // ── 5. agent/request-error（waterfall，记录错误摘要）───────────────────────
  const onRequestError = function hostHookRequestError(payload, next) {
    // 先计数再转发；计数区独立 try/catch，异常绝不阻断转发。
    try {
      counters.request_errors += 1
      counters.last_error = summarizeFailure(payload)
    } catch (e) {
      warn('agent/request-error', e)
    }
    if (typeof next !== 'function') return undefined
    return next()
  }
  register(ctx, 'agent/request-error', onRequestError)

  // ── llm 软取：先 get，再 inject ───────────────────────────────────────────
  // 注意 cordis 的 ctx.get 在服务未声明时可能直接抛（"cannot get property ... without inject"），
  // 所以必须整条 try/catch，不能裸调。
  /** 挂 llm/stream（幂等：宿主重复触发 inject 时只挂一次）。 */
  const bindLlmStream = (target) => {
    if (llmStreamBound) return
    if (register(target, 'llm/stream', makeLlmStreamHandler())) llmStreamBound = true
  }

  let llmService = null
  try {
    if (typeof ctx?.get === 'function') llmService = ctx.get('llm')
  } catch (e) {
    warn('llm/get', e)
    llmService = null
  }

  if (llmService) {
    // 直取成功：不需要 inject，也不该记 unavailable。
    bindLlmStream(ctx)
  } else if (typeof ctx?.inject === 'function') {
    let injectAccepted = false
    try {
      const disposer = ctx.inject(['llm'], (sctx) => {
        // 服务到位：挂上去，并撤回同步阶段预记的那一次 unavailable（保证计数真实）。
        if (!llmStreamBound && counters.llm_unavailable > 0) counters.llm_unavailable -= 1
        bindLlmStream(sctx)
        return null
      })
      if (typeof disposer === 'function') injectDisposer = disposer
      injectAccepted = true
    } catch (e) {
      // inject 本身不可用：这就是「拿不到」。
      warn('llm/inject', e)
    }

    if (!injectAccepted) {
      counters.llm_unavailable += 1
    } else if (!llmStreamBound) {
      // inject 是异步的：同步返回时回调还没跑。先如实记一次 unavailable，
      // 回调到位后由上方分支撤回，因此不会长期虚高。
      counters.llm_unavailable += 1
    }
  } else {
    counters.llm_unavailable += 1
    warn('llm', '宿主既无 ctx.get 也无 ctx.inject，llm/stream 跳过')
  }

  /**
   * 摘掉所有已注册的监听。
   * 优先用 ctx.on 返回的 disposer（cordis 正解）；拿不到时才退化到 ctx.off(event, handler)。
   * 幂等：重复调用不会二次摘除。
   */
  const dispose = () => {
    if (disposed) return
    disposed = true
    const pending = registrations.splice(0)
    for (const item of pending) {
      try {
        if (typeof item.disposer === 'function') {
          item.disposer()
          continue
        }
        const off = item.target && item.target.off
        if (typeof off === 'function') off.call(item.target, item.event, item.handler)
      } catch (e) {
        warn(item.event, e)
      }
    }
    if (typeof injectDisposer === 'function') {
      try {
        injectDisposer()
      } catch (e) {
        warn('llm/inject', e)
      } finally {
        injectDisposer = null
      }
    }
  }

  return { dispose, counters, events }
}

export default { installHostHooks }
