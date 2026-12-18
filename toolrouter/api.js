// DSH 全家桶 —— 工具路由 api 模块（通道服务 / 参数校验 / 限额强制 / 审计写入）
//
// 十条通道（SPEC §4.1，读八条写两条）：
//   读：tr:health / tr:tools / tr:turns / tr:turnDetail / tr:coop / tr:budget / tr:preview / tr:board
//   写：tr:apply / tr:opsUndo
//
// **不绕过保险丝**：所有写一律经 shared/audit.js 的 WriteChannel（备份 / 哈希 / 原子替换 / 审计 / 撤销栈）。
// 确认矩阵（SPEC §4.2）：常规 1 级 admin+editor；2 级仅 admin。
//   1 级：tool_enable / tool_disable / gray_confirm / keyword_edit / calib_confirm
//   2 级：pins_change / pass_through_toggle / delete / high_risk_inject

import { suiteError, confirmLevelFor } from '../shared/errors.js'
import { readJsonSync, readJsonlSync, nextOpId } from '../shared/fsx.js'
import { pageSize } from '../shared/budget.js'
import { channelPath } from '../shared/web.js'
import { validateCard, STATUS, RISK_HIGH, withHighRiskConfirm } from './screen.js'
import { BOARD_PAGES } from './board.js'

/** 确认矩阵（与 config.console.requireConfirm 同源；SPEC §4.2）。 */
export const CONFIRM_MATRIX = Object.freeze({
  tool_enable: 1,
  tool_disable: 1,
  gray_confirm: 1,
  keyword_edit: 1,
  calib_confirm: 1,
  // 规则包热重载：策略变更，1 级确认（与 keyword_edit 同族）
  fastpath_reload: 1,
  // P1-6：显式重扫工具面。会写 tools.json（合并语义，不冲人工卡），属策略变更 → 1 级确认。
  discover: 1,
  pins_change: 2,
  pass_through_toggle: 2,
  delete: 2,
  high_risk_inject: 2,
})

/** 仅 admin 可执行的动作（SPEC §4.2「admin 二级确认」）。 */
export const ADMIN_ONLY = Object.freeze([
  'pins_change', 'pass_through_toggle', 'delete', 'high_risk_inject',
])

/** 动作 → 最低角色。 */
export function minRoleFor(action) {
  return ADMIN_ONLY.includes(action) ? 'admin' : 'editor'
}

/**
 * 生效确认矩阵（裁定 TR-09）。
 *
 * `config.console.requireConfirm` 落盘形态是 **camelCase**（shared/config.js 的
 * `toolEnable` / `pinsChange` / `highRiskInject` …），而本插件的动作名与 SPEC §4.2 的
 * 通道参数一致用 **snake_case**（`tool_enable` / `pins_change` …）。直接拿蛇形键去查
 * 驼峰表会全部 miss，`confirmLevelFor` 的兜底 `isWrite ? 2 : 0` 会把本该 1 级的
 * 策略变更（keyword_edit / gray_confirm / calib_confirm / fastpath_reload）抬成 2 级，
 * 运维按 SPEC 给 1 级确认就永远被 `E_CONFIRM` 拒绝。
 *
 * 这里把两种键形归一到一个查找表：先取磁盘矩阵（管理员可调），按蛇形键读，
 * 读不到再按驼峰键读，最后才回落本插件内置常量。`fastpath_reload` 磁盘表里没有，
 * 走内置 1 级。
 *
 * @param {Record<string, number>|undefined|null} diskMatrix
 * @returns {Record<string, number>}
 */
export function resolveConfirmMatrix(diskMatrix) {
  const out = { ...CONFIRM_MATRIX }
  if (!diskMatrix || typeof diskMatrix !== 'object') return out
  for (const [key, value] of Object.entries(diskMatrix)) {
    if (typeof value !== 'number') continue
    const snake = key.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)
    out[snake] = value
  }
  return out
}

export class ToolRouterApi {
  constructor(deps) {
    this.ctx = deps.ctx
    this.log = deps.log
    this.core = deps.core
    this.cfg = deps.cfg
    this.root = deps.root
    this.write = deps.write          // WriteChannel
    this.channel = deps.channel      // shared/errors.js Channel
    this.coop = deps.coop ?? null
    /**
     * board provider（延迟绑定）：index.js 在 api 之后创建 board 模块，
     * 故用函数惰性取值；board 未启用/初始化失败时返回 null，通道拒绝 E_UNAVAILABLE。
     */
    this.boardProvider = deps.boardProvider ?? (() => null)
    // P1-6：显式 force 重发现需要的活体 agent 句柄；取不到就报 no_live_agent
    this.agentProvider = deps.agentProvider ?? (() => null)
    this.frozen = deps.frozen ?? (() => false)
    this.role = deps.role ?? 'editor'
    /** @type {Map<string, object>} 待办（tr:preview / tr:apply 用） */
    this.todos = new Map()
    /** @type {Map<string, Function>} 通道名 → handler(args, ctx) */
    this.handlers = new Map()
    this.turnIndex = new Map()
  }

  async init() {
    this.register(this.channel)
    return this
  }

  p(...seg) {
    return `${this.root}/${seg.join('/')}`
  }

  // ── 注册十条通道 ───────────────────────────────────────────────────────────
  register(channel) {
    const matrix = resolveConfirmMatrix(this.cfg.console?.requireConfirm)
    const def = (name, spec) => {
      const h = channel.route(name, {
        ...spec,
        frozen: this.frozen(),
      })
      this.handlers.set(name, h)
      return h
    }

    // ── 读通道 ──
    def('tr:health', {
      perm: { minRole: 'viewer' },
      handler: async () => this.core.health(),
    })

    def('tr:tools', {
      perm: { minRole: 'viewer' },
      validate: (a) => this.#vPage(a),
      handler: async (a) => {
        const page = pageSize(a.pageSize)
        const offset = Math.max(0, Number(a.offset ?? 0) || 0)
        let cards = this.core.shortCards()
        if (a.status) cards = cards.filter((c) => c.status === a.status)
        if (a.source) cards = cards.filter((c) => c.source === a.source)
        if (a.pinned !== undefined) cards = cards.filter((c) => String(c.pinned) === String(a.pinned))
        if (a.q) {
          const q = String(a.q).toLowerCase()
          cards = cards.filter((c) => c.name.toLowerCase().includes(q) || String(c.desc_short ?? '').toLowerCase().includes(q))
        }
        const total = cards.length
        return { total, page, offset, items: cards.slice(offset, offset + page) }
      },
    })

    def('tr:turns', {
      perm: { minRole: 'viewer' },
      validate: (a) => this.#vPage(a),
      handler: async (a) => {
        const page = pageSize(a.pageSize)
        const offset = Math.max(0, Number(a.offset ?? 0) || 0)
        const rows = this.#readDecisionRows()
        const filtered = a.session_id ? rows.filter((r) => r.session_id === a.session_id) : rows
        const items = filtered.slice(-(offset + page)).slice(-page).reverse()
        return { total: filtered.length, page, offset, items: items.map((r) => ({
          turn_id: r.turn_id,
          agent: r.agent,
          session_id: r.session_id ?? null,
          ts: r.ts,
          final_set: r.final_set ?? [],
          budget_used: r.budget_used ?? 0,
          rescreen_called: r.rescreen?.called === true,
          fast_path: r.fast_path ?? null,
          compensation: r.compensation === true,
        })) }
      },
    })

    def('tr:turnDetail', {
      perm: { minRole: 'viewer' },
      validate: (a) => (a.turn_id ? { ok: true } : { ok: false, error: 'turn_id required' }),
      handler: async (a) => {
        const rows = this.#readDecisionRows().filter((r) => r.turn_id === a.turn_id)
        if (!rows.length) throw suiteError('E_NOT_FOUND', { turn_id: a.turn_id })
        const base = rows.find((r) => r.compensation !== true) ?? rows[0]
        const comp = rows.filter((r) => r.compensation === true)
        return {
          turn_id: a.turn_id,
          base,
          compensations: comp,
          paired: rows.some((r) => r.compensation !== true) && (base.rescreen?.called !== true || comp.length > 0),
        }
      },
    })

    def('tr:coop', {
      perm: { minRole: 'viewer' },
      handler: async () => {
        const coop = this.coop
        if (!coop || this.cfg.coop?.enabled !== true) {
          return {
            available: false,
            state_code: 'E_COOP_UNAVAILABLE',
            protocol_version: this.cfg.coop?.protocolVersion ?? 1,
            reason: coop ? 'coop_disabled' : 'coop_module_absent',
            drafts: [],
          }
        }
        return coop.status()
      },
    })

    def('tr:budget', {
      perm: { minRole: 'viewer' },
      handler: async () => {
        const snap = this.core.budget.snapshot()
        const resident = this.#residentTokens()
        return {
          rescreen: snap,
          tools_resident_token: resident,
          pass_through: this.core.passThroughState,
          three_suite_alert_factor: 1.2,
        }
      },
    })

    def('tr:preview', {
      perm: { minRole: 'viewer' },
      validate: (a) => (a.todo_id ? { ok: true } : { ok: false, error: 'todo_id required' }),
      handler: async (a) => {
        const t = this.todos.get(a.todo_id)
        if (!t) throw suiteError('E_NOT_FOUND', { todo_id: a.todo_id })
        return t
      },
    })

    // 统一管控看板六页（SPEC §9.2）：只读通道，权限上限 viewer。
    // 看板自身不持有写通道、不绕过两插件权限矩阵（不变式 ⑫ / G11）。
    // page 必须是 BOARD_PAGES 之一，非法页名经 E_SCHEMA 拒绝。
    def('tr:board', {
      perm: { minRole: 'viewer' },
      validate: (a) => {
        const page = a?.page
        if (!BOARD_PAGES.includes(page)) {
          return { ok: false, error: `page must be one of ${BOARD_PAGES.join(',')}` }
        }
        return { ok: true }
      },
      handler: async (a) => {
        const board = this.boardProvider()
        if (!board) throw suiteError('E_NOT_FOUND', { reason: 'board_module_disabled' })
        // 防御性再校验：即使 provider 被替换，也只暴露白名单页。
        if (!BOARD_PAGES.includes(a.page)) throw suiteError('E_SCHEMA', { page: a.page })
        const data = await board.page(a.page, a)
        if (data === null || data === undefined) throw suiteError('E_SCHEMA', { page: a.page })
        return { page: a.page, data }
      },
    })

    // ── 写通道 ──
    def('tr:apply', {
      perm: { minRole: 'editor' },
      write: true,
      validate: (a) => {
        if (!a || typeof a !== 'object') return { ok: false, error: 'args must be object' }
        if (!a.action) return { ok: false, error: 'action required' }
        if (!CONFIRM_MATRIX[a.action]) return { ok: false, error: `unknown action: ${a.action}` }
        return { ok: true }
      },
      handler: async (a, c) => this.#apply(a, c),
    })

    def('tr:opsUndo', {
      perm: { minRole: 'editor' },
      write: true,
      validate: (a) => (a?.opId || a?.op_id ? { ok: true } : { ok: false, error: 'opId required' }),
      handler: async (a) => {
        const opId = a.opId ?? a.op_id
        const r = await this.write.undo(opId)
        await this.core.reindex()
        this.core.recomputePassThrough()
        return r
      },
    })
  }

  #vPage(a) {
    if (a === null || typeof a !== 'object') return { ok: false, error: 'args must be object' }
    if (a.pageSize !== undefined && !Number.isFinite(Number(a.pageSize))) {
      return { ok: false, error: 'pageSize must be number' }
    }
    return { ok: true }
  }

  #residentTokens() {
    // 常驻 token 均值：近 200 行决策日志里 budget_used 的均值（SPEC §15.2 口径）
    const rows = this.#readDecisionRows().filter((r) => r.compensation !== true && typeof r.budget_used === 'number')
    const tail = rows.slice(-200)
    if (!tail.length) return { value: 0, samples: 0, watch: 900, pass: 800 }
    const v = tail.reduce((s, r) => s + r.budget_used, 0) / tail.length
    return { value: Math.round(v), samples: tail.length, watch: 900, pass: 800 }
  }

  #readDecisionRows() {
    const now = this.core.now()
    const d = new Date(now)
    const files = []
    for (let i = 0; i < 2; i += 1) {
      const dd = new Date(d.getFullYear(), d.getMonth() - i, 1)
      const ym = `${dd.getFullYear()}-${String(dd.getMonth() + 1).padStart(2, '0')}`
      files.push(this.p('metrics', `decisions_${ym}.jsonl`))
    }
    const out = []
    for (const f of files) {
      try {
        const { rows } = readJsonlSync(f)
        for (const r of rows) out.push(r)
      } catch { /* 文件不存在或损坏跳过 */ }
    }
    return out
  }

  // ── tr:apply 动作实现 ─────────────────────────────────────────────────────
  async #apply(a, c) {
    const action = a.action
    const need = confirmLevelFor(action, resolveConfirmMatrix(this.cfg.console?.requireConfirm), true)
    const given = Number(a.confirmLevel ?? c?.confirmLevel ?? 0)
    if (given < need) throw suiteError('E_CONFIRM', { action, given, need })
    const minRole = minRoleFor(action)
    // 通道层已做 minRole=editor 校验；2 级动作在此再校验 admin
    if (minRole === 'admin' && (c?.role ?? this.role) !== 'admin') {
      throw suiteError('E_PERM', { action, role: c?.role ?? this.role, need: 'admin' })
    }

    switch (action) {
      case 'tool_enable':
      case 'tool_disable': {
        const card = this.core.fullCard(a.target)
        if (!card) throw suiteError('E_TOOL_UNREGISTERED', { target: a.target })
        return this.#writeCard({ ...card, enabled: action === 'tool_enable' }, action, a)
      }
      case 'gray_confirm': {
        const card = this.core.fullCard(a.target)
        if (!card) throw suiteError('E_TOOL_UNREGISTERED', { target: a.target })
        if (card.status !== STATUS.OBSERVE) {
          throw suiteError('E_SCHEMA', { reason: 'not_in_observe_state', target: a.target, status: card.status })
        }
        return this.#writeCard({ ...card, status: STATUS.ACTIVE, gray_round: 0 }, action, a)
      }
      case 'keyword_edit': {
        const file = this.p('registry', 'policy', 'keywords.json')
        const cur = readJsonSync(file) ?? { keywords: {}, aliases: {} }
        const next = { keywords: a.keywords ?? cur.keywords ?? {}, aliases: a.aliases ?? cur.aliases ?? {} }
        return this.#writeJson(file, next, action, a)
      }
      case 'discover': {
        // P1-6：显式重扫工具面。日常发现只在注册表为空时跑一次，迟到的 MCP 服务器
        // （实盘 `rea` 的 26 个工具）永远进不来且无任何告警 —— 这条是唯一的补录入入口。
        // 走合并语义（core.#mergeDiscoveredCards）：已在册的卡原样保留，只补新出现的工具，
        // 绝不把人工维护的 status/pinned/risk 冲成 observe。
        const agent = this.agentProvider?.() ?? null
        if (!agent) {
          // 前置条件缺失，不是代码出错。用既有 E_SCHEMA + reason 表达（不新增错误码：
          // shared.smoke 钉住「state 类恰好两个」，扩表会破坏跨插件契约）。
          throw suiteError('E_SCHEMA', { reason: 'no_live_agent', hint: '需要至少一个活跃 agent 才能取到 agent-scoped 工具视图' })
        }
        const r = await this.core.discoverFromAgent(agent, { force: true })
        if (r?.ok !== true) {
          throw suiteError('E_SCHEMA', { reason: 'discover_failed', detail: r?.reason ?? 'unknown' })
        }
        return { ok: true, ...r }
      }
      case 'fastpath_reload': {
        // 规则包落点固定为 registry/policy/fastpath.json（SPEC §6.10.3）。
        // 写入走写链路（备份 / 哈希 / 原子替换 / 审计 / 可撤销），写完**同步**触发 AV-04 两步校验，
        // 并把校验结果原样返回（裁定 TR-07：热重载触发点 = 本动作，不使用 fs.watch）。
        // 校验失败时 core 保留旧规则版本（已验证版本不动），只 WARN + P1，不阻断主链路。
        const file = this.p('registry', 'policy', 'fastpath.json')
        const next = a.rulePack
        if (!next || typeof next !== 'object' || Array.isArray(next)) {
          throw suiteError('E_SCHEMA', { reason: 'rule_pack_required', expected: 'object' })
        }
        const content = `${JSON.stringify(next, null, 2)}\n`
        const r = await this.write.write({
          action,
          target: file,
          content,
          opId: a.opId ?? a.op_id ?? nextOpId('tr'),
          expectedHash: a.expectedHash,
          confirmLevel: Number(a.confirmLevel ?? 0),
          perm: {
            minRole: minRoleFor(action),
            isWrite: true,
            matrix: resolveConfirmMatrix(this.cfg.console?.requireConfirm),
          },
          meta: { action, args: { ...a, rulePack: undefined } },
          afterWrite: async () => {
            // 同步重载 + 校验；结果由调用方拿到，不在这里抛错（绝不阻断主链路）
            await this.core.reloadRulePack()
          },
        })
        const reload = this.core.rulePackReload ?? { ok: false, reason: 'reload_not_run' }
        return {
          ok: r.ok,
          opId: r.opId,
          hash: r.hash,
          bytes: r.bytes,
          prevHash: r.prevHash,
          action,
          target: file,
          reload,
          // 校验失败时规则包保持旧版本：给出明确状态让调用方知道「已写入但未生效」
          rule_pack_effective: reload.ok === true,
          rule_pack_source: this.core.health().rulePackSource,
        }
      }
      case 'pins_change': {
        const names = Array.isArray(a.pins) ? a.pins.map(String) : []
        if (names.length > (this.cfg.screen?.pinnedMax ?? 4)) {
          throw suiteError('E_SCHEMA', { reason: 'pinned_over_limit', given: names.length, max: this.cfg.screen?.pinnedMax ?? 4 })
        }
        for (const n of names) {
          const card = this.core.fullCard(n)
          if (!card) throw suiteError('E_TOOL_UNREGISTERED', { target: n })
        }
        const file = this.p('registry', 'policy', 'pins.json')
        return this.#writeJson(file, { pins: names }, action, a)
      }
      case 'pass_through_toggle': {
        const cfgFile = this.p('config.json')
        const cur = readJsonSync(cfgFile) ?? {}
        const next = { ...cur, pass_through: { ...(cur.pass_through ?? {}), auto: a.auto === true } }
        return this.#writeJson(cfgFile, next, action, a)
      }
      case 'delete': {
        const card = this.core.fullCard(a.target)
        if (!card) throw suiteError('E_TOOL_UNREGISTERED', { target: a.target })
        // 物理删除：需 admin + 二级确认 + 手输标识（SPEC §4.2 / 记忆 §8.2 保险丝一）
        if (String(a.typed ?? '') !== card.name) {
          throw suiteError('E_CONFIRM', { reason: 'typed_identifier_mismatch', expected: card.name })
        }
        const file = this.p('registry', 'tools.json')
        const cur = readJsonSync(file) ?? { tools: [] }
        const next = { tools: (cur.tools ?? []).filter((t) => (t.name ?? t.tool_id) !== card.name) }
        return this.#writeJson(file, next, action, a)
      }
      case 'high_risk_inject': {
        const card = this.core.fullCard(a.target)
        if (!card) throw suiteError('E_TOOL_UNREGISTERED', { target: a.target })
        if (card.risk_level < RISK_HIGH) {
          throw suiteError('E_SCHEMA', { reason: 'not_high_risk', target: a.target, risk_level: card.risk_level })
        }
        // 确认后写入会话级高危确认缓存（上限 16 条，LRU）
        const sessionId = a.session_id
        if (!sessionId) throw suiteError('E_SCHEMA', { reason: 'session_id required' })
        const ts = this.core.turnStateOf(sessionId)
        ts.hrConfirm = withHighRiskConfirm(ts.hrConfirm, card.name, this.core.now(), {
          cap: this.cfg.highRisk?.confirmCachePerSession ?? 16,
        })
        return { ok: true, tool: card.name, session_id: sessionId, entries: ts.hrConfirm.entries.length }
      }
      case 'calib_confirm': {
        const file = this.p('coop', 'calib', `${a.draft_id}.json`)
        const cur = readJsonSync(file)
        if (!cur) throw suiteError('E_NOT_FOUND', { draft_id: a.draft_id })
        return this.#writeJson(file, { ...cur, state: 'active', confirmed_at: this.core.now() }, action, a)
      }
      default:
        throw suiteError('E_SCHEMA', { reason: 'unknown_action', action })
    }
  }

  async #writeCard(card, action, a) {
    const file = this.p('registry', 'tools.json')
    const cur = readJsonSync(file) ?? { tools: [] }
    const list = (cur.tools ?? []).map((t) => ((t.name ?? t.tool_id) === card.name ? card : t))
    if (!list.some((t) => (t.name ?? t.tool_id) === card.name)) list.push(card)
    const v = validateCard(card)
    if (!v.ok) throw suiteError('E_SCHEMA', { reason: 'invalid_card', errors: v.errors })
    return this.#writeJson(file, { tools: list }, action, a)
  }

  async #writeJson(file, next, action, a) {
    const r = await this.write.write({
      action,
      target: file,
      content: `${JSON.stringify(next, null, 2)}\n`,
      opId: a.opId ?? a.op_id ?? nextOpId('tr'),
      expectedHash: a.expectedHash,
      confirmLevel: Number(a.confirmLevel ?? 0),
      perm: { minRole: minRoleFor(action), isWrite: true, matrix: resolveConfirmMatrix(this.cfg.console?.requireConfirm) },
      meta: { action, args: a },
      afterWrite: async () => {
        await this.core.loadRegistry()
        await this.core.loadPolicy()
        await this.core.reindex()
        this.core.recomputePassThrough()
      },
    })
    return { ...r, action, target: file }
  }

  // ── 路由挂载 ───────────────────────────────────────────────────────────────
  /**
   * 把十条通道挂到宿主 webServer。
   * @param {object} webServer
   * @param {import('../shared/web.js').RouteHost} routes
   * @returns {Array<()=>void>}
   */
  mountRoutes(webServer, routes) {
    const out = []
    for (const [name, handler] of this.handlers) {
      const routePath = channelPath('toolrouter', name)
      out.push(routes.exact(webServer, routePath, {
        handler: async (payload, ctx) => {
          const r = await handler(payload, { ...ctx, frozen: this.frozen() })
          if (!r.ok) throw suiteError(r.error.code, r.error.details)
          return r.data
        },
      }))
    }
    return out
  }

  /** 供测试与内部调用：直接走通道（不经 HTTP）。 */
  async call(name, args = {}, ctx = {}) {
    const h = this.handlers.get(name)
    if (!h) throw suiteError('E_NOT_FOUND', { channel: name })
    return h(args, { role: this.role, frozen: this.frozen(), ...ctx })
  }
}

export default ToolRouterApi
