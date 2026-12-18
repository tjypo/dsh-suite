// DSH 全家桶 —— 进化引擎 · api 模块（八条通道）
//
// SPEC §6.2 八条通道（读六写二）：
//   ev:health / ev:skills / ev:prefs / ev:turns / ev:turnDetail / ev:preview / ev:apply(写) / ev:opsUndo(写)
//
// 通道包装顺序（shared/errors.js `Channel.route`）：
//   ① spec.validate(args)   → E_SCHEMA
//   ② spec.perm.minRole     → E_PERM
//   ③ spec.confirmLevel     → E_CONFIRM
//   ④ spec.write && frozen  → E_FROZEN
//   ⑤ spec.handler(args, ctx)
//
// SPEC §6.3 角色三级矩阵：
//   admin  读可 / 常规可 / 高权可（二级确认）
//   editor 读可 / 常规按确认矩阵 / 高权不可
//   viewer 仅读
//   高权操作 = pins_change、delete、package_accept（导入整包接受）
//
// SPEC §6.4 确认级别矩阵（9 键，逐字）：
//   skill_enable 1 / skill_disable 1 / pins_change 2 / gray_confirm 1 / delete 2 /
//   calib_confirm 1 / pref_review 1 / package_accept 2 / package_export_raw 2
//
// SPEC §6.5 错误码十一条：
//   E_SCHEMA / E_PERM / E_CONFIRM / E_FILE_CHANGED / E_BACKUP_FAIL / E_LOCKED /
//   E_BUDGET_EXCEEDED / E_FROZEN / E_PACKAGE_INVALID / E_COOP_UNAVAILABLE(状态码) / E_MODEL_DEGRADED(状态码)
//
// 裁定 EV-11（确认级别的两级落地，与记忆 MEM-13 同构）
//   `Channel.route` 只在**通道级**校验一次 `spec.confirmLevel`，而 `ev:apply` 的确认级别
//   **取决于动作**（§6.4：skill_enable=1 / pins_change=2 / delete=2 …）。本包处理：
//     - `ev:apply` 在 Channel 层**不设** `confirmLevel`（设了会把 1 级动作也挡在 2 级）；
//     - 动作级确认由 `WriteChannel.write()` 的 `req.perm.matrix` + `req.confirmLevel` 统一校验
//       （内部用 `confirmLevelFor(action, matrix, isWrite)`，未定义写操作取 2）；
//     - **但高权动作**（pins_change / delete / package_accept）必须在 Channel 层就挡掉 viewer+editor
//       （§6.3「高权仅 admin」），故 handler 入口再查一次角色，不足抛 `E_PERM`。
//   理由：单一真源在 WriteChannel，Channel 层只做「与动作无关」的粗粒度闸门。
//
// 裁定 EV-12（`ev:apply` 动作枚举，附录 B U-12 未给值）
//   动作取值 = SPEC §6.4 的 9 个 `require_confirm` 键 + 三个补充动作：
//     skill_enable / skill_disable / pins_change / gray_confirm / delete / calib_confirm /
//     pref_review / package_accept / package_export_raw /
//     pref_promote（偏好转正，对应 gray_confirm 级 1）/ draft_retype（草案类型改判，对应 calib_confirm 级 1）/
//     package_reject（拒绝整包，对应 package_accept 级 2）
//   未列出的动作一律按「未定义写操作取最高确认级别 2」处理（`confirmLevelFor` 兜底），不静默放行。
//   理由：§6.4 是唯一落点，补充动作必须能通过同一张矩阵校验而不是绕过它。
//
// 裁定 EV-13（`ev:turns` / `ev:turnDetail` 的子条目关联，附录 B X-05 未给值）
//   决策日志每轮主智能体与每个子智能体各一条（§5.3），但通道以轮次标识为键。
//   实现：`ev:turns` 按 `turn_id` 聚合，返回行含 `agents: ["main", "sub-1", …]`；
//   `ev:turnDetail` 以 `turn_id`（可选 `agent`）为入参，返回该轮**全部** agent 条目 `rows[]`，
//   并把 `main` 条目单独提升为顶层 `main` 字段供面板直接渲染。
//   理由：不新增会话事件类型（不变式与 practices.md 禁止），只调整读通道的聚合口径。

import { readFileSync } from 'node:fs'

import { suitePath } from '../shared/paths.js'
import { suiteError, confirmLevelFor, roleAtLeast } from '../shared/errors.js'
import { channelPath } from '../shared/web.js'
import { readJsonlSync, writeJsonSync, atomicWrite } from '../shared/fsx.js'
import { pageSize } from '../shared/budget.js'

/** 八条通道（读六写二），顺序即 SPEC §6.2 顺序。 */
export const CHANNELS = Object.freeze([
  'ev:health', 'ev:skills', 'ev:prefs', 'ev:turns', 'ev:turnDetail',
  'ev:preview', 'ev:apply', 'ev:opsUndo',
])

/** 写通道集合。 */
export const WRITE_CHANNELS = Object.freeze(['ev:apply', 'ev:opsUndo'])

/** 确认级别矩阵（SPEC §6.4 逐字 9 键 + 裁定 EV-12 的 3 个补充键）。 */
export const CONFIRM_MATRIX = Object.freeze({
  skill_enable: 1,
  skill_disable: 1,
  pins_change: 2,
  gray_confirm: 1,
  delete: 2,
  calib_confirm: 1,
  pref_review: 1,
  package_accept: 2,
  package_export_raw: 2,
  pref_promote: 1,
  draft_retype: 1,
  package_reject: 2,
})

/** 仅 admin 可执行的高权动作（SPEC §6.3）。 */
export const ADMIN_ONLY_ACTIONS = Object.freeze(['pins_change', 'delete', 'package_accept', 'package_reject', 'package_export_raw'])

/** 动作 → 落盘目标（`WriteChannel` 的 target）。 */
const TARGET_FILE = Object.freeze({
  skills: ['registry', 'skills.json'],
  prefs: ['registry', 'prefs.json'],
  calib: ['calib', 'drafts.json'],
  packages: ['registry', 'packages', 'staging.json'],
})

/** 动作 → 目标种类。 */
const ACTION_TARGET = Object.freeze({
  skill_enable: 'skills',
  skill_disable: 'skills',
  pins_change: 'skills',
  gray_confirm: 'skills',
  delete: 'skills',
  pref_promote: 'prefs',
  pref_review: 'prefs',
  calib_confirm: 'calib',
  draft_retype: 'calib',
  package_accept: 'packages',
  package_reject: 'packages',
  package_export_raw: 'packages',
})

export class EvolveApi {
  /**
   * @param {object} deps
   * @param {object} deps.ctx
   * @param {object} deps.log
   * @param {object} deps.cfg
   * @param {import('./core.js').EvolveCore} deps.core
   * @param {import('./precip.js').Precip} deps.precip
   * @param {import('./packages.js').SkillPackages} [deps.packages]
   * @param {import('../shared/audit.js').WriteChannel} deps.wc
   * @param {string} deps.root  `<dataRoot>/auto/evolution`
   * @param {string} deps.domainId
   */
  constructor(deps) {
    this.ctx = deps.ctx
    this.log = deps.log ?? console
    this.cfg = deps.cfg ?? {}
    this.core = deps.core
    this.precip = deps.precip
    this.packages = deps.packages ?? null
    this.wc = deps.wc
    this.root = deps.root
    this.domainId = deps.domainId ?? ''
    /** @type {Map<string, Function>} */
    this.handlers = new Map()
  }

  // ── 注册 ────────────────────────────────────────────────────────────────

  /** 往 `Channel` 上注册八条通道。 */
  register(channel) {
    const specs = this.channelSpecs()
    for (const name of CHANNELS) {
      const spec = specs[name]
      if (!spec) continue
      this.handlers.set(name, channel.route(name, spec))
    }
    return this.handlers
  }

  /** 通道规格表（register 与 mountRoutes 共用）。 */
  channelSpecs() {
    const core = this.core
    const api = this
    return {
      'ev:health': {
        perm: { minRole: 'viewer' },
        validate: () => ({ ok: true }),
        handler: async () => api.health(),
      },

      'ev:skills': {
        perm: { minRole: 'viewer' },
        validate: (a) => api.validateSkills(a),
        handler: async (a) => api.skills(a),
      },

      'ev:prefs': {
        perm: { minRole: 'viewer' },
        validate: (a) => api.validatePrefs(a),
        handler: async (a) => api.prefs(a),
      },

      'ev:turns': {
        perm: { minRole: 'viewer' },
        validate: (a) => api.validateTurns(a),
        handler: async (a) => api.turns(a),
      },

      'ev:turnDetail': {
        perm: { minRole: 'viewer' },
        validate: (a) => api.validateTurnDetail(a),
        handler: async (a) => api.turnDetail(a),
      },

      'ev:preview': {
        perm: { minRole: 'viewer' },
        validate: (a) => api.validatePreview(a),
        handler: async (a) => api.preview(a),
      },

      'ev:apply': {
        perm: { minRole: 'editor' },
        write: true,
        validate: (a) => api.validateApply(a),
        handler: async (a, c) => api.apply(a, c),
      },

      'ev:opsUndo': {
        perm: { minRole: 'editor' },
        write: true,
        validate: (a) => api.validateOpsUndo(a),
        handler: async (a, c) => api.undo(a, c),
      },
    }
  }

  // ── 入参 schema ─────────────────────────────────────────────────────────

  validateSkills(a) {
    if (!isObj(a)) return bad('args must be object')
    if (a.status !== undefined && !['active', 'gray', 'disabled'].includes(String(a.status))) {
      return bad('status must be active|gray|disabled')
    }
    if (a.pinned !== undefined && typeof a.pinned !== 'boolean' && a.pinned !== 'true' && a.pinned !== 'false') {
      return bad('pinned must be boolean')
    }
    if (a.limit !== undefined && !isPositiveInt(a.limit)) return bad('limit must be positive integer')
    return { ok: true }
  }

  validatePrefs(a) {
    if (!isObj(a)) return bad('args must be object')
    if (a.scope !== undefined && !['global', 'domain'].includes(String(a.scope))) {
      return bad('scope must be global|domain')
    }
    if (a.type !== undefined && !['style', 'format', 'tool_choice', 'taboo'].includes(String(a.type))) {
      return bad('type must be style|format|tool_choice|taboo')
    }
    if (a.limit !== undefined && !isPositiveInt(a.limit)) return bad('limit must be positive integer')
    return { ok: true }
  }

  validateTurns(a) {
    if (!isObj(a)) return bad('args must be object')
    if (a.sessionId !== undefined && !nonEmptyStr(a.sessionId)) return bad('sessionId must be non-empty string')
    if (a.limit !== undefined && !isPositiveInt(a.limit)) return bad('limit must be positive integer')
    return { ok: true }
  }

  validateTurnDetail(a) {
    if (!isObj(a)) return bad('args must be object')
    if (!nonEmptyStr(a.turnId)) return bad('turnId is required')
    if (a.agent !== undefined && !nonEmptyStr(a.agent)) return bad('agent must be non-empty string')
    return { ok: true }
  }

  validatePreview(a) {
    if (!isObj(a)) return bad('args must be object')
    if (!nonEmptyStr(a.todoId)) return bad('todoId is required')
    return { ok: true }
  }

  validateApply(a) {
    if (!isObj(a)) return bad('args must be object')
    if (!nonEmptyStr(a.action)) return bad('action is required')
    if (!nonEmptyStr(a.target)) return bad('target is required')
    if (a.confirmLevel !== undefined && !isNonNegInt(a.confirmLevel)) {
      return bad('confirmLevel must be non-negative integer')
    }
    if (a.expectedHash !== undefined && a.expectedHash !== null && typeof a.expectedHash !== 'string') {
      return bad('expectedHash must be string')
    }
    return { ok: true }
  }

  validateOpsUndo(a) {
    if (!isObj(a)) return bad('args must be object')
    if (!nonEmptyStr(a.opId)) return bad('opId is required')
    if (a.confirmLevel !== undefined && !isNonNegInt(a.confirmLevel)) {
      return bad('confirmLevel must be non-negative integer')
    }
    return { ok: true }
  }

  // ── 读通道实现 ──────────────────────────────────────────────────────────

  health() {
    const h = this.core.health()
    const skills = this.core.listSkills()
    const prefs = this.core.listPrefs()
    return {
      ...h,
      domain: this.domainId,
      skills_active: skills.filter((s) => s.status === 'active' && s.enabled).length,
      skills_gray: skills.filter((s) => s.status === 'gray').length,
      skills_disabled: skills.filter((s) => s.status === 'disabled').length,
      prefs_total: prefs.length,
      prefs_active: prefs.filter((p) => p.status === 'active').length,
      pass_through: this.#passThrough(),
      drafts: this.precip.listDrafts().length,
      packages: this.packages?.staging() ?? [],
      coop: {
        enabled: this.cfg?.coop?.enabled === true,
        protocol_version: Number(this.cfg?.coop?.protocolVersion ?? 1),
        state: this.cfg?.coop?.enabled === true ? 'ok' : 'E_COOP_UNAVAILABLE',
      },
      precip_model: {
        provider: 'api',
        model: 'deepseek-chat',
        enabled: this.cfg?.precipApiEnabled === true,
        state: this.cfg?.precipApiEnabled === true ? 'ok' : 'E_MODEL_DEGRADED',
      },
      position_mode: this.cfg?.inject?.positionMode ?? 'before_retrieval',
    }
  }

  skills(a) {
    const limit = pageSize(a.limit)
    let rows = this.core.listSkills()
    if (a.status !== undefined) rows = rows.filter((s) => s.status === String(a.status))
    if (a.pinned !== undefined) rows = rows.filter((s) => s.pinned === (a.pinned === true || a.pinned === 'true'))
    const total = rows.length
    return { total, rows: rows.slice(0, limit) }
  }

  prefs(a) {
    const limit = pageSize(a.limit)
    let rows = this.core.listPrefs(a.domain ?? null)
    if (a.scope !== undefined) rows = rows.filter((p) => p.scope === String(a.scope))
    if (a.type !== undefined) rows = rows.filter((p) => p.type === String(a.type))
    const total = rows.length
    const globalCount = this.core.listPrefs().filter((p) => p.scope === 'global').length
    const domainCount = this.core.listPrefs(this.domainId).filter((p) => p.scope === 'domain').length
    return {
      total,
      rows: rows.slice(0, limit),
      capacity: {
        global: { used: globalCount, max: Number(this.cfg?.prefs?.globalMax ?? 30) },
        domain: { used: domainCount, max: Number(this.cfg?.prefs?.domainMax ?? 20) },
      },
    }
  }

  turns(a) {
    const n = pageSize(a.limit)
    const file = this.core.decisionLogFile()
    const rows = readJsonlSync(file, { limit: 5000 }).rows
    let list = rows
    if (a.sessionId) list = list.filter((r) => String(r.session_id) === String(a.sessionId))
    // 裁定 EV-13：按 turn_id 聚合，主与子各一条合并为一行摘要。
    const byTurn = new Map()
    for (const r of list) {
      const k = String(r.turn_id)
      if (!byTurn.has(k)) {
        byTurn.set(k, {
          turn_id: k,
          session_id: r.session_id ?? null,
          domain_id: r.domain_id ?? null,
          ts: r.ts ?? null,
          agents: [],
          pass_through: r.pass_through === true,
          injected_index: [],
          body_loaded: [],
          prefs_injected: [],
          budget_used: r.budget_used ?? null,
        })
      }
      const agg = byTurn.get(k)
      if (r.agent && !agg.agents.includes(String(r.agent))) agg.agents.push(String(r.agent))
      agg.injected_index.push(...(r.skills?.injected_index ?? []))
      agg.body_loaded.push(...(r.skills?.body_loaded ?? []))
      agg.prefs_injected.push(...(r.prefs?.injected ?? []))
    }
    const page = [...byTurn.values()].slice(-n).reverse()
    return { total: byTurn.size, rows: page }
  }

  turnDetail(a) {
    const file = this.core.decisionLogFile()
    const rows = readJsonlSync(file, { limit: 5000 }).rows
    let list = rows.filter((r) => String(r.turn_id) === String(a.turnId))
    if (list.length === 0) throw suiteError('E_NOT_FOUND', { turnId: a.turnId })
    if (a.agent) list = list.filter((r) => String(r.agent) === String(a.agent))
    const main = list.find((r) => r.agent === 'main') ?? list[0]
    return {
      turn_id: String(a.turnId),
      main,
      rows: list,
      agents: list.map((r) => r.agent),
      candidates: main.skills?.candidates ?? [],
      filtered: main.skills?.filtered ?? [],
      budget_used: main.budget_used ?? {},
    }
  }

  preview(a) {
    const todo = this.core.listTodos().find((t) => String(t.id ?? t.todo_id ?? '') === String(a.todoId))
    if (!todo) throw suiteError('E_NOT_FOUND', { todoId: a.todoId })
    const impact = []
    if (todo.skill_id) {
      const s = this.core.getSkill(todo.skill_id)
      if (s) {
        impact.push({
          kind: 'skill', id: s.skill_id, name: s.name, status: s.status,
          pinned: s.pinned, risk_level: Number(s.risk_level ?? 0),
        })
      }
    }
    if (todo.pref_id) {
      const p = this.core.getPref(todo.pref_id)
      if (p) impact.push({ kind: 'pref', id: p.pref_id, text: p.text, status: p.status, risk_level: 0 })
    }
    const action = TODO_ACTION[todo.kind] ?? 'delete'
    const need = confirmLevelFor(action, CONFIRM_MATRIX, true)
    // 高危阈值与两单同源（SPEC §6.5 高危门槛 ≥70；`hardening`/`riskHighThreshold`）。
    // skill impact 必须带上 risk_level，否则「高危待办」在 preview 里查不出来，
    // 治理界面就少了一道红色提示。
    const riskHigh = impact.some((x) => Number(x.risk_level ?? 0) >= Number(this.cfg?.riskHighThreshold ?? 70))
    return {
      todo: todo,
      action,
      confirm_level_needed: need,
      risk_high: riskHigh,
      impact,
      diff: { before: impact, after: null },
    }
  }

  // ── 写通道实现 ──────────────────────────────────────────────────────────

  async apply(a, c = {}) {
    const action = String(a.action)
    const role = c?.role ?? 'editor'
    const need = confirmLevelFor(action, CONFIRM_MATRIX, true)
    if (ADMIN_ONLY_ACTIONS.includes(action) && !roleAtLeast(role, 'admin')) {
      throw suiteError('E_PERM', { action, role, need: 'admin' })
    }
    const given = Number(a.confirmLevel ?? c?.confirmLevel ?? 0)
    if (given < need) throw suiteError('E_CONFIRM', { action, given, need })

    const targetKind = ACTION_TARGET[action]
    if (!targetKind) throw suiteError('E_SCHEMA', { action, reason: 'unknown_action' })
    const target = suitePath(this.root, ...TARGET_FILE[targetKind])

    // 先在内存态执行并算出落盘内容，再统一经 WriteChannel 落盘（单一写通道）。
    const next = await this.#mutate(action, a)
    if (!next.ok) throw suiteError(next.code ?? 'E_SCHEMA', next.details ?? { action })
    const content = JSON.stringify(next.payload, null, 2)

    const r = await this.wc.write({
      action,
      target,
      content,
      opId: a.opId ?? undefined,
      expectedHash: a.expectedHash ?? undefined,
      confirmLevel: given,
      perm: { minRole: ADMIN_ONLY_ACTIONS.includes(action) ? 'admin' : 'editor', isWrite: true, matrix: CONFIRM_MATRIX },
      meta: { plugin: 'evolve', targetKind, target: a.target },
      afterWrite: async () => {
        // 同一写操作内含的附加文件变更（如清空被删技能的正文）。
        for (const fx of next.sideEffects ?? []) {
          if (fx.op !== 'truncate') continue
          try {
            await atomicWrite(fx.file, '')
          } catch (e) {
            this.log.warn?.('[dsh-suite-evolve] 附加文件变更失败', fx.file, e?.message)
          }
        }
        try { await this.core.rebuildIndex() } catch (e) { this.log.warn?.('[dsh-suite-evolve] 重建索引失败', e?.message) }
      },
    })
    return { op_id: r.opId, hash: r.hash, prev_hash: r.prevHash, bytes: r.bytes, action, target: a.target, result: next.result ?? null }
  }

  async undo(a, c = {}) {
    const given = Number(a.confirmLevel ?? c?.confirmLevel ?? 0)
    if (given < 1) throw suiteError('E_CONFIRM', { given, need: 1 })
    const r = await this.wc.undo(String(a.opId))
    try { await this.core.rebuildIndex() } catch (e) { this.log.warn?.('[dsh-suite-evolve] 撤销后重建索引失败', e?.message) }
    return { op_id: r.opId, mode: r.mode, replay_hash: r.hash ?? null }
  }

  // ── 动作 → 内存态变更（返回落盘 payload） ──────────────────────────────

  /**
   * 动作 → 内存态变更（返回落盘 payload）。
   *
   * 所有 core 变更入口一律带 `deferPersist: true`：**只改内存态，不落盘、不重建索引**。
   * 落盘与索引重建统一由 `apply()` 的 `WriteChannel.write` 承担——写链路七步要求
   * 「先备份、再原子替换」，若 core 先行落盘，`WriteChannel` 步骤③读到的当前哈希
   * 与步骤④的备份就都是**变更后**的状态，撤销将无法还原到变更前。
   */
  async #mutate(action, a) {
    const core = this.core
    const id = String(a.target)
    const confirm = { confirmLevel: Number(a.confirmLevel ?? 0), deferPersist: true }
    switch (action) {
      case 'skill_enable':
      case 'skill_disable': {
        const status = action === 'skill_enable' ? 'active' : 'disabled'
        const r = await core.setStatus(id, status, confirm)
        if (!r.ok) return { ok: false, code: r.code ?? 'E_SCHEMA', details: { action, target: id, reason: r.reason } }
        return { ok: true, payload: { skills: core.listSkills() }, result: { status } }
      }
      case 'pins_change': {
        const value = a.value === true || a.value === 'true'
        const r = await core.setPinned(id, value, { ...confirm, force: a.force === true })
        if (!r.ok) return { ok: false, code: r.code ?? 'E_SCHEMA', details: { action, target: id, reason: r.reason } }
        return { ok: true, payload: { skills: core.listSkills() }, result: { pinned: value } }
      }
      case 'gray_confirm': {
        const r = await core.setStatus(id, 'active', confirm)
        if (!r.ok) return { ok: false, code: r.code ?? 'E_SCHEMA', details: { action, target: id, reason: r.reason } }
        return { ok: true, payload: { skills: core.listSkills() }, result: { status: 'active' } }
      }
      case 'delete': {
        const kind = a.kind === 'pref' ? 'pref' : 'skill'
        const r = kind === 'pref' ? await core.deletePref(id, confirm) : await core.deleteSkill(id, confirm)
        if (!r.ok) return { ok: false, code: r.code ?? 'E_SCHEMA', details: { action, target: id, reason: r.reason } }
        return {
          ok: true,
          payload: kind === 'pref' ? { prefs: core.listPrefs() } : { skills: core.listSkills() },
          result: { deleted: id, kind },
          // 技能正文是独立文件：清空它属于同一次写操作的一部分（由 afterWrite 统一执行）。
          sideEffects: kind === 'skill' && r.bodyFile ? [{ op: 'truncate', file: r.bodyFile }] : [],
        }
      }
      case 'pref_promote': {
        const p = core.getPref(id)
        if (!p) return { ok: false, code: 'E_NOT_FOUND', details: { action, target: id } }
        const r = await core.reviewPref(id, 'restore', confirm)
        if (!r.ok) return { ok: false, code: r.code ?? 'E_SCHEMA', details: { action, target: id } }
        return { ok: true, payload: { prefs: core.listPrefs() }, result: { status: 'active' } }
      }
      case 'pref_review': {
        const r = await core.reviewPref(id, String(a.value ?? 'restore'), confirm)
        if (!r.ok) return { ok: false, code: r.code ?? 'E_SCHEMA', details: { action, target: id } }
        return { ok: true, payload: { prefs: core.listPrefs() }, result: { action: String(a.value ?? 'restore') } }
      }
      case 'calib_confirm': {
        const r = await this.precip.confirm(id, { ...confirm, retype: a.retype })
        if (!r.ok) return { ok: false, code: r.code ?? 'E_SCHEMA', details: { action, target: id, reason: r.reason } }
        return { ok: true, payload: { drafts: this.precip.listDrafts() }, result: r }
      }
      case 'draft_retype': {
        const r = await this.precip.retype(id, String(a.value ?? 'pref'), confirm)
        if (!r.ok) return { ok: false, code: r.code ?? 'E_SCHEMA', details: { action, target: id, reason: r.reason } }
        return { ok: true, payload: { drafts: this.precip.listDrafts() }, result: r }
      }
      case 'package_accept':
      case 'package_reject': {
        if (!this.packages) return { ok: false, code: 'E_PACKAGE_INVALID', details: { reason: 'packages_module_absent' } }
        const r = action === 'package_accept'
          ? await this.packages.accept(id, { ...confirm, role: a.role ?? 'admin', signed: a.signed })
          : await this.packages.reject(id, { ...confirm, reason: a.reason })
        if (!r.ok) return { ok: false, code: r.code ?? 'E_PACKAGE_INVALID', details: { action, target: id, reason: r.reason } }
        return { ok: true, payload: { skills: core.listSkills(), staging: this.packages.staging() }, result: r }
      }
      case 'package_export_raw': {
        if (!this.packages) return { ok: false, code: 'E_PACKAGE_INVALID', details: { reason: 'packages_module_absent' } }
        const r = await this.packages.exportRaw(id, confirm)
        if (!r.ok) return { ok: false, code: r.code ?? 'E_SCHEMA', details: { action, target: id, reason: r.reason } }
        // P1-5：`packages.exportRaw()` 的真实返回里**没有** `exports` 字段（原写法 `r.exports ?? []`
        // 恒为空）。真实结构是 `{ ok, file, file_name, bytes, sha256, redacted, skills, hash_ok, entries, manifest, raw }`，
        // 其中 `file` 是落盘 ZIP 的绝对路径、`entries` 是包内条目 `{name, bytes, sha256}` 列表。
        // 二进制不进 HTTP JSON payload（会撑爆响应），只回条目元信息 + 包级摘要；
        // ZIP 本体由调用方按 `result.file` 路径自取（本插件没有静态下载路由，也不新增）。
        //
        // 另外：`apply()` 会把 `payload` **原样写成目标文件**（本动作的 targetKind 是 `packages`
        // → `registry/packages/staging.json`，schema 为 `{staged:[...]}`）。原写法只写
        // `{exports:[]}` 会把暂存清单整份抹掉。因此 payload 必须同时带上 `staged`（保持文件 schema，
        // 消除覆盖）与 `exports`（保持旧字段名可读，填真实条目）。
        const exports_ = (Array.isArray(r.entries) ? r.entries : []).map((e) => ({
          name: String(e.name),
          bytes: Number(e.bytes ?? 0),
          sha256: String(e.sha256 ?? ''),
        }))
        return {
          ok: true,
          payload: {
            staged: this.packages ? this.packages.staging() : [],
            exports: exports_,
          },
          result: {
            file: r.file ?? null,
            file_name: r.file_name ?? null,
            bytes: Number(r.bytes ?? 0),
            sha256: r.sha256 ?? null,
            redacted: r.redacted === true,
            skills: Number(r.skills ?? 0),
            hash_ok: r.hash_ok === true,
            raw: r.raw === true,
            entries: exports_,
          },
        }
      }
      default:
        return { ok: false, code: 'E_SCHEMA', details: { action, reason: 'unknown_action' } }
    }
  }

  // ── 直通态 ──────────────────────────────────────────────────────────────

  #passThrough() {
    const auto = this.cfg?.passThrough?.auto === true
    const noSkills = this.core.listSkills().filter((s) => s.enabled && s.status === 'active').length === 0
    const noPrefs = this.core.listPrefs(this.domainId).filter((p) => p.status === 'active').length === 0
    return auto && noSkills && noPrefs
  }

  // ── 落盘通道 schema（SPEC §6.2「入参与出参均需模式校验」） ───────────────

  /** 把八条通道的入参/出参 schema 落盘到 `registry/schemas/`。 */
  async init() {
    const dir = suitePath(this.root, 'registry', 'schemas')
    const schemas = {
      'ev:health': { args: {}, out: { root: 'string', skills: 'integer', prefs: 'integer', pass_through: 'boolean' } },
      'ev:skills': {
        args: { status: 'active|gray|disabled?', pinned: 'boolean?', limit: 'integer<=200' },
        out: { total: 'integer', rows: 'array<=200' },
      },
      'ev:prefs': {
        args: { domain: 'string?', scope: 'global|domain?', type: 'style|format|tool_choice|taboo?', limit: 'integer<=200' },
        out: { total: 'integer', rows: 'array<=200', capacity: 'object' },
      },
      'ev:turns': { args: { sessionId: 'string?', limit: 'integer<=200' }, out: { total: 'integer', rows: 'array<=200' } },
      'ev:turnDetail': { args: { turnId: 'string!', agent: 'string?' }, out: { turn_id: 'string', rows: 'array', agents: 'array' } },
      'ev:preview': { args: { todoId: 'string!' }, out: { action: 'string', confirm_level_needed: 'integer', impact: 'array' } },
      'ev:apply': {
        args: { opId: 'string?', action: 'string!', target: 'string!', value: 'any?', confirmLevel: 'integer>=0', expectedHash: 'string?' },
        out: { op_id: 'string', hash: 'string', prev_hash: 'string|null', bytes: 'integer' },
      },
      'ev:opsUndo': { args: { opId: 'string!', confirmLevel: 'integer>=1' }, out: { op_id: 'string', mode: 'restore|compensation', replay_hash: 'string|null' } },
    }
    writeJsonSync(suitePath(dir, 'evolve.channels.json'), {
      version: 1,
      channels: CHANNELS,
      write_channels: WRITE_CHANNELS,
      confirm_matrix: CONFIRM_MATRIX,
      admin_only_actions: ADMIN_ONLY_ACTIONS,
      schemas,
      ts: Date.now(),
    })
    return this
  }

  /** 把八条通道挂到宿主 webServer 上。 */
  mountRoutes(webServer, routes) {
    const specs = this.channelSpecs()
    const out = []
    for (const name of CHANNELS) {
      const spec = specs[name]
      const handle = this.handlers.get(name)
      if (!spec || !handle) continue
      const isWrite = WRITE_CHANNELS.includes(name)
      out.push(
        routes.exact(webServer, channelPath('evolve', name), {
          methods: isWrite ? ['POST'] : ['GET', 'POST'],
          validate: spec.validate,
          handler: async (payload, c) => {
            const r = await handle(payload, { role: c?.role, frozen: c?.frozen, confirmLevel: payload?.confirmLevel })
            if (!r.ok) {
              const err = suiteError(r.error.code, r.error.details)
              err.message = r.error.msg
              throw err
            }
            return r.data
          },
        }),
      )
    }
    return out
  }
}

/** 待办种类 → 建议动作（供 preview 给出确认级别）。 */
const TODO_ACTION = Object.freeze({
  skill_retire: 'delete',
  pref_review: 'pref_review',
  body_hash_mismatch: 'delete',
  negative_demoted: 'skill_disable',
  desc_to_improve: 'skill_disable',
  capacity_overflow: 'pref_review',
  conflict_with_profile: 'pref_review',
  package_high_risk: 'package_accept',
})

// ---------------------------------------------------------------------------
// 内部工具
// ---------------------------------------------------------------------------

function isObj(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}
function nonEmptyStr(v) {
  return typeof v === 'string' && v.trim().length > 0
}
function isPositiveInt(v) {
  const n = Number(v)
  return Number.isFinite(n) && Number.isInteger(n) && n > 0
}
function isNonNegInt(v) {
  const n = Number(v)
  return Number.isFinite(n) && Number.isInteger(n) && n >= 0
}
function bad(reason) {
  return { ok: false, error: reason }
}
function readTextSync(file) {
  if (!file) return ''
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return ''
  }
}

export { readTextSync }
