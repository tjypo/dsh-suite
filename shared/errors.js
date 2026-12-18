/**
 * 三单错误码统一表 —— 记忆 §6.5（10 个）、工具路由 §5（11 个）、进化 §6.5（11 个）。
 *
 * 裁定 D-10（前缀）：SPEC 说「前缀字面量未给值」。本包统一用 `E_` 前缀（与 SPEC 表格里已给出的
 * `E_SCHEMA` / `E_PERM` / ... 一致），并给每个码补 `kind`：
 *   - `reject` 拒绝码：调用被拒，业务不继续
 *   - `state`  状态码：不拒绝，主体转入降级链（`E_MODEL_DEGRADED` / `E_COOP_UNAVAILABLE`）
 *
 * 裁定 D-11（记忆「十一个」与正文 10 个不符，Z-01）：以正文枚举的 10 个为准。
 */
import { appendJsonlSync } from './fsx.js'

/** @typedef {'reject'|'state'} ErrKind */

export const ERR = Object.freeze({
  // ---- 三单共有 ----
  E_SCHEMA: { kind: 'reject', http: 400, msg: '参数或 schema 不合法' },
  E_PERM: { kind: 'reject', http: 403, msg: '角色无权限' },
  E_CONFIRM: { kind: 'reject', http: 403, msg: '确认等级不足' },
  E_FILE_CHANGED: { kind: 'reject', http: 409, msg: '目标文件哈希不符，需先回滚' },
  E_BACKUP_FAIL: { kind: 'reject', http: 507, msg: '备份失败（含容量预检不足），已中止全部写入' },
  E_LOCKED: { kind: 'reject', http: 423, msg: '文件锁被占用，请重试' },
  // D-43：功能开关（如 fuse.autoPromote.enabled=false）关闭时拒绝执行。
  // 归在 reject 而不是 internal：这是配置选择，不是故障。
  E_DISABLED: { kind: 'reject', http: 409, msg: '该功能已被配置关闭，拒绝执行' },
  E_FROZEN: { kind: 'reject', http: 423, msg: '冻结开关生效，拒绝全部写操作' },
  E_MODEL_DEGRADED: { kind: 'state', http: 200, msg: '模型不可用，已转入降级链' },
  E_BUDGET_EXCEEDED: { kind: 'reject', http: 429, msg: '限额或月度预算超限，转本地兜底并告警' },
  // ---- 记忆专有 ----
  E_GRAY_PENDING: { kind: 'reject', http: 409, msg: '灰度未转正，不可作为正式记忆召回' },
  E_DOMAIN_DENIED: { kind: 'reject', http: 403, msg: '跨域读取未授权' },
  // ---- 工具路由专有 ----
  E_TOOL_UNREGISTERED: { kind: 'reject', http: 404, msg: '注入目标未登记或处于停用' },
  E_COOP_UNAVAILABLE: { kind: 'state', http: 200, msg: '联动不可用，主链路不受影响' },
  // ---- 进化专有 ----
  E_PACKAGE_INVALID: { kind: 'reject', http: 422, msg: '技能包格式非法或哈希不符，已隔离' },
  // ---- 本包内部（不在 SPEC 表内，属实现层） ----
  E_LINE_TOO_LONG: { kind: 'reject', http: 500, msg: '决策日志单行超 4000 字节' },
  E_NOT_FOUND: { kind: 'reject', http: 404, msg: '目标不存在' },
  E_INTERNAL: { kind: 'reject', http: 500, msg: '内部错误' },
})

/** 记忆插件可见错误码（10 个，SPEC §6.5）。 */
export const MEMORY_ERRORS = Object.freeze([
  'E_SCHEMA', 'E_PERM', 'E_CONFIRM', 'E_FILE_CHANGED', 'E_BACKUP_FAIL',
  'E_LOCKED', 'E_GRAY_PENDING', 'E_FROZEN', 'E_DOMAIN_DENIED', 'E_MODEL_DEGRADED',
])

/** 工具路由可见错误码（11 个，SPEC §5）。 */
export const TOOLROUTER_ERRORS = Object.freeze([
  'E_SCHEMA', 'E_PERM', 'E_CONFIRM', 'E_FILE_CHANGED', 'E_BACKUP_FAIL', 'E_LOCKED',
  'E_BUDGET_EXCEEDED', 'E_FROZEN', 'E_TOOL_UNREGISTERED', 'E_COOP_UNAVAILABLE', 'E_MODEL_DEGRADED',
])

/** 进化可见错误码（11 个，SPEC §6.5）。 */
export const EVOLVE_ERRORS = Object.freeze([
  'E_SCHEMA', 'E_PERM', 'E_CONFIRM', 'E_FILE_CHANGED', 'E_BACKUP_FAIL', 'E_LOCKED',
  'E_BUDGET_EXCEEDED', 'E_FROZEN', 'E_PACKAGE_INVALID', 'E_COOP_UNAVAILABLE', 'E_MODEL_DEGRADED',
])

/**
 * 构造一个带 `code` 的 Error。`details` 挂到 `err.details`，供通道层写审计与返回体。
 * @param {keyof typeof ERR} code
 * @param {object} [details]
 * @returns {Error & {code:string, kind:ErrKind, http:number, details?:object}}
 */
export function suiteError(code, details) {
  const def = ERR[code] ?? ERR.E_INTERNAL
  const err = new Error(def.msg)
  err.code = ERR[code] ? code : 'E_INTERNAL'
  err.kind = def.kind
  err.http = def.http
  if (details !== undefined) err.details = details
  return err
}

/** 是否为状态码（不拒绝，转降级）。 */
export function isStateCode(code) {
  return ERR[code]?.kind === 'state'
}

/**
 * 统一通道包装器：模式校验 → 权限 → 确认 → 业务 → 错误转译 → 审计。
 *
 * @param {object} deps
 * @param {string} deps.auditFile 绝对路径 `metrics/console_audit.jsonl`
 * @param {(role:string)=>string} deps.resolveRole
 * @param {string} [deps.role] 当前角色
 * @param {(event:object)=>void} [deps.onAudit]
 * @param {object} [deps.logger]
 */
export class Channel {
  constructor(deps) {
    this.auditFile = deps.auditFile
    this.role = deps.role ?? 'editor'
    this.onAudit = deps.onAudit
    this.logger = deps.logger ?? console
  }

  /**
   * @param {string} name 通道名，如 `mem:apply`
   * @param {object} spec
   * @param {(args:any, ctx:object)=>Promise<any>} spec.handler
   * @param {(args:any)=>{ok:boolean, error?:string}} [spec.validate] 模式校验
   * @param {{minRole?:'viewer'|'editor'|'admin'}} [spec.perm]
   * @param {number} [spec.confirmLevel] 需要的确认级别
   * @param {boolean} [spec.write] 是否写通道（写通道强制冻结检查）
   * @param {boolean} [spec.frozen] 当前冻结状态（由宿主注入）
   * @returns {(args:any, ctx?:object)=>Promise<{ok:boolean, data?:any, error?:{code:string, msg:string, kind:string, details?:any}}>}
   */
  route(name, spec) {
    const self = this
    return async function handle(args, ctx = {}) {
      const started = Date.now()
      const role = ctx.role ?? self.role
      try {
        // ① 模式校验：非法请求直接拒绝并记审计
        if (spec.validate) {
          const v = spec.validate(args)
          if (!v.ok) throw suiteError('E_SCHEMA', { channel: name, reason: v.error })
        }
        // ② 权限
        if (spec.perm?.minRole && !roleAtLeast(role, spec.perm.minRole)) {
          throw suiteError('E_PERM', { channel: name, role, need: spec.perm.minRole })
        }
        // ③ 确认等级
        if (spec.confirmLevel) {
          const given = Number(args?.confirmLevel ?? ctx.confirmLevel ?? 0)
          if (given < spec.confirmLevel) {
            throw suiteError('E_CONFIRM', { channel: name, given, need: spec.confirmLevel })
          }
        }
        // ④ 冻结（仅写通道）
        if (spec.write && (spec.frozen || ctx.frozen)) {
          throw suiteError('E_FROZEN', { channel: name })
        }
        const data = await spec.handler(args, { ...ctx, role })
        self.#audit({ channel: name, verdict: 'ok', role, ms: Date.now() - started, op: args?.opId ?? null })
        return { ok: true, data }
      } catch (err) {
        const code = err?.code && ERR[err.code] ? err.code : 'E_INTERNAL'
        const out = {
          code,
          msg: err?.message ?? ERR[code].msg,
          kind: ERR[code].kind,
          details: err?.details,
        }
        self.#audit({
          channel: name,
          verdict: ERR[code].kind === 'state' ? 'state' : 'reject',
          code,
          role,
          ms: Date.now() - started,
          op: args?.opId ?? null,
          detail: out.details ?? null,
        })
        if (code === 'E_INTERNAL') self.logger.error?.(`suite[${name}]`, err)
        return { ok: false, error: out }
      }
    }
  }

  #audit(event) {
    try {
      appendJsonlSync(this.auditFile, { ts: Date.now(), ...event })
    } catch {
      /* 审计失败不阻断主链路 */
    }
    this.onAudit?.(event)
  }
}

const ROLE_RANK = Object.freeze({ viewer: 0, editor: 1, admin: 2 })

/** 角色是否达到最低要求。 */
export function roleAtLeast(role, min) {
  return (ROLE_RANK[role] ?? -1) >= (ROLE_RANK[min] ?? 99)
}

/**
 * 兜底规则：未在权限矩阵中定义的写操作一律取最高确认级别（记忆 §6.2 / 工具路由 §4.2 / 进化 §6.3）。
 */
export function confirmLevelFor(action, matrix, isWrite) {
  const v = matrix?.[action]
  if (typeof v === 'number') return v
  return isWrite ? 2 : 0
}
