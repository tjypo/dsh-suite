/**
 * Web 路由封装 —— 宿主 `webServer` 服务（`dsh/docs/subsystems/web-server.md`）。
 *
 * 契约（已核对源码）：
 *   WebRouteKind = 'exact' | 'prefix'
 *   WebRoute = { kind, path, handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void> }
 *   path 为绝对 pathname、无尾斜杠；`register(route)` 返回 disposer。
 *   匹配顺序：exact 表 → 最长 prefix → fallback（fallback 一个 owner，第二次注册抛错）。
 *
 * 通道安全四条硬性要求（三单一致）：
 *   ① 渲染进程开启上下文隔离并关闭 Node 集成（宿主保证）
 *   ② 预加载脚本只暴露白名单通道
 *   ③ 每个处理函数先做模式校验，非法请求直接拒绝并记入审计
 *   ④ 渲染层不得直接访问文件系统
 *
 * 裁定 D-12（loopback 校验）：桌面端 `dsh-app://` 转发会删掉 host/origin/cookie 再注入启动 cookie，
 * 所以「缺 host 头」**不等于**可信。本包照抄已装插件 se-mem-router 的 fail-closed 口径：
 *   - 有 host 头 → 必须指向 loopback
 *   - 无 host 头 → 必须携带 `dsh-auth-` 前缀 cookie
 *   两者都不满足即拒绝。
 */
import { suiteError, ERR } from './errors.js'
import { appendJsonlSync } from './fsx.js'

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1', '0:0:0:0:0:0:0:1'])

/** host 头是否指向 loopback。 */
export function isLoopbackHost(hostHeader) {
  if (!hostHeader) return false
  const h = String(hostHeader).toLowerCase().trim()
  const host = h.startsWith('[') ? h.slice(0, h.indexOf(']') + 1) : h.split(':')[0]
  return LOOPBACK_HOSTS.has(host)
}

/**
 * 请求是否可信（fail-closed）。
 * @param {import('node:http').IncomingMessage} req
 * @returns {{ok:boolean, reason?:string}}
 */
export function isTrustedRequest(req) {
  const host = req.headers?.host
  if (host) return isLoopbackHost(host) ? { ok: true } : { ok: false, reason: 'non_loopback_host' }
  const cookie = String(req.headers?.cookie ?? '')
  if (/(?:^|;\s*)dsh-auth-[^=]+=/.test(cookie)) return { ok: true }
  return { ok: false, reason: 'no_host_and_no_auth_cookie' }
}

/** 读 JSON body（上限 1 MiB，超限拒绝）。 */
export async function readJsonBody(req, maxBytes = 1024 * 1024) {
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    total += chunk.length
    if (total > maxBytes) throw suiteError('E_SCHEMA', { reason: 'body_too_large', bytes: total })
    chunks.push(chunk)
  }
  if (!total) return {}
  const text = Buffer.concat(chunks).toString('utf8')
  try {
    return JSON.parse(text)
  } catch {
    throw suiteError('E_SCHEMA', { reason: 'body_not_json' })
  }
}

/** 统一 JSON 响应。 */
export function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

/**
 * 把一个「通道处理函数」包成 Web handler：loopback 校验 → 方法校验 → body 解析 → 调用 → 响应。
 *
 * @param {object} deps
 * @param {string} deps.auditFile
 * @param {object} [deps.logger]
 * @param {boolean} [deps.frozen]
 */
export class RouteHost {
  constructor(deps) {
    this.auditFile = deps.auditFile
    this.logger = deps.logger ?? console
    this.frozen = deps.frozen ?? false
    /** @type {Array<()=>void>} */
    this.disposers = []
  }

  /**
   * 注册一条 exact 路由。
   * @param {object} webServer 宿主 webServer 服务（`ctx.get('webServer')`）
   * @param {string} path 绝对 pathname，无尾斜杠
   * @param {object} spec
   * @param {(args:any, ctx:object)=>Promise<any>} spec.handler
   * @param {string[]} [spec.methods] 默认 ['GET','POST']
   * @param {boolean} [spec.readBody] 默认 POST 时读 body
   * @param {(args:any)=>{ok:boolean, error?:string}} [spec.validate]
   */
  exact(webServer, routePath, spec) {
    const self = this
    const methods = new Set((spec.methods ?? ['GET', 'POST']).map((m) => m.toUpperCase()))
    const handler = async (req, res) => {
      const started = Date.now()
      const method = String(req.method ?? 'GET').toUpperCase()
      try {
        const trust = isTrustedRequest(req)
        if (!trust.ok) {
          self.#audit({ path: routePath, verdict: 'reject', code: 'E_PERM', reason: trust.reason })
          sendJson(res, 403, { ok: false, error: { code: 'E_PERM', msg: 'untrusted request', kind: 'reject' } })
          return
        }
        if (!methods.has(method)) {
          sendJson(res, 405, { ok: false, error: { code: 'E_SCHEMA', msg: `method ${method} not allowed`, kind: 'reject' } })
          return
        }
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        const query = Object.fromEntries(url.searchParams.entries())
        const args = method === 'POST' || method === 'PUT' ? await readJsonBody(req) : {}
        const payload = { ...query, ...args }
        if (spec.validate) {
          const v = spec.validate(payload)
          if (!v.ok) {
            self.#audit({ path: routePath, verdict: 'reject', code: 'E_SCHEMA', reason: v.error })
            sendJson(res, 400, { ok: false, error: { code: 'E_SCHEMA', msg: v.error ?? 'invalid args', kind: 'reject' } })
            return
          }
        }
        const data = await spec.handler(payload, { method, req, frozen: self.frozen })
        self.#audit({ path: routePath, verdict: 'ok', ms: Date.now() - started })
        sendJson(res, 200, { ok: true, data })
      } catch (err) {
        const code = err?.code && ERR[err.code] ? err.code : 'E_INTERNAL'
        self.#audit({ path: routePath, verdict: ERR[code].kind === 'state' ? 'state' : 'reject', code, detail: err?.details ?? null })
        sendJson(res, ERR[code].http, {
          ok: false,
          error: { code, msg: err?.message ?? ERR[code].msg, kind: ERR[code].kind, details: err?.details },
        })
      }
    }
    const dispose = webServer.register({ kind: 'exact', path: routePath, handler })
    this.disposers.push(dispose)
    return dispose
  }

  /** 释放全部路由。 */
  disposeAll() {
    for (const d of this.disposers.splice(0)) {
      try {
        d()
      } catch {
        /* ignore */
      }
    }
  }

  #audit(event) {
    try {
      appendJsonlSync(this.auditFile, { ts: Date.now(), ...event })
    } catch {
      /* 审计失败不阻断 */
    }
  }
}

/**
 * 通道前缀。三单各自的通道名前缀（SPEC 逐字）：
 *   记忆 `mem:`、工具路由 `tr:`、进化 `ev:`
 */
export const CHANNEL_PREFIX = Object.freeze({ memory: 'mem', toolrouter: 'tr', evolve: 'ev' })

/** 通道名 → 路由路径。 */
export function channelPath(plugin, channel) {
  const p = CHANNEL_PREFIX[plugin]
  if (!p) throw new Error(`unknown plugin: ${plugin}`)
  const bare = channel.startsWith(`${p}:`) ? channel.slice(p.length + 1) : channel
  return `/api/dsh-suite/${p}/${bare}`
}
