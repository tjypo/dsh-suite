// DSH 全家桶 —— 记忆插件 · api 模块（十条通道）
//
// SPEC §6.1 十条通道（读八写二）：health / nodes / relations / todos / preview / turns /
// turnDetail / apply(写) / opsRecent / opsUndo(写)。
// 每个通道：入参 schema 校验 → 角色矩阵 → 确认级别 → 冻结 → 业务 → 出参。
//
// 通道名与 `Channel.route()` 的包装顺序（shared/errors.js）：
//   ① spec.validate(args)      → E_SCHEMA
//   ② spec.perm.minRole       → E_PERM
//   ③ spec.confirmLevel       → E_CONFIRM
//   ④ spec.write && frozen    → E_FROZEN
//   ⑤ spec.handler(args, ctx)
//
// 裁定 MEM-13（确认级别的两级落地）
//   `Channel.route` 只在通道级校验一次 `spec.confirmLevel`，而 `mem:apply` 的确认级别
//   **取决于动作**（§6.3：merge=2 / split=1 / edit=1 …）。本包的处理：
//     - `mem:apply` 在 Channel 层不设 `confirmLevel`（设了会把 1 级动作也挡在 2 级）；
//     - 动作级确认由 `WriteChannel.write()` 的 `req.perm.matrix` + `req.confirmLevel` 统一校验
//       （它已用 `confirmLevelFor(action, matrix, isWrite)`，未定义写操作取 2）；
//     - **但物理删除 / 冻结 / 解冻**必须在 Channel 层就挡掉 viewer+editor（§6.2「仅 admin」），
//       所以本包在 handler 入口再查一次角色，不足抛 E_PERM。
//   理由：单一真源在 WriteChannel，Channel 层只做「与动作无关」的粗粒度闸门。

// 裁定 MEM-14：`fastpath_reload` 动作（记忆 §10.8「替换后即热生效无须重启会话」）
//   旧形态不可达：`verifyRulePackReload()` 只在 init 里被调，而 `mem:apply` 没有任何动作能写
//   `registry/policy/fastpath.json` → 规则包只能靠下次启动生效。
//   本包新增 `mem:apply` 动作 `fastpath_reload`：经**现有写通道** `wc.write` 落盘，
//   `afterWrite` 里**同步**调 `core.reloadRulePackFromDisk()` 并把 reload 结果原样带回。
//   **不引入 fs.watch**（避免后台轮询把门禁变成"异步、不可复现"的行为）。
//   确认级别取 **1**、角色取 **editor**：
//     · 级别：§6.3 矩阵没有「策略类变更」档位，但 §6.2 兜底规则是「未定义写操作取最高确认级别」。
//       本动作不删除、不覆盖记忆正文，且生效仍要过 AV-04 两步校验（不通过则保留旧版本），
//       破坏面被门禁兜住 → 按 1 级（与 edit/restore 同族：单文件可撤销、可回滚）自洽。
//     · 角色：§6.2「常规治理 editor 允许」，策略文件与记忆正文同属 `auto/` 治理面，
//       且物理删除/冻结/解冻才升级为 admin-only → editor。

import { readFileSync } from 'node:fs'
import path from 'node:path'

import { suitePath, projectRoot, GLOBAL_DOMAIN } from '../shared/paths.js'
import { suiteError, confirmLevelFor, roleAtLeast } from '../shared/errors.js'
import { channelPath } from '../shared/web.js'
import { readJsonlSync, writeJsonSync, nextOpId, fileHashSync } from '../shared/fsx.js'
import { pageSize, LIMITS, estimateTokens } from '../shared/budget.js'
import { STATUS, parseMarks, stampText, srcTag, MAX_ENTRY_CHARS } from './core.js'
import { ADVICE_WRITABLE, ADVICE_FILE, buildAdvice, getPath, setPath, validProposed } from './advice.js'

/**
 * F3：读工具路由的档位命中矩阵（只读，不写、不建目录）。
 *
 * 与 `toolrouter/core.recordTier` 写入的结构对齐：顶层是"今日"三桶，`days` 是按日归档。
 * 面板只需要两件东西：今日三档的轮次/命中数，以及最近几天能画出趋势。文件不存在、
 * 被手改坏、或插件未启用 tierStats 时一律返回 null，面板显示"暂无数据"，不报错。
 * @param {string} root suite 根
 * @returns {null|{day:string|null, today:{chat:object,light:object,full:object}, trend:object[], dayCount:number, updated_at:number}}
 */
function readTierStats(root) {
  try {
    const doc = JSON.parse(readFileSync(suitePath(root, 'toolrouter', 'state', 'tier-stats.json'), 'utf8'))
    if (!doc || typeof doc !== 'object') return null
    const days = (doc.days && typeof doc.days === 'object') ? doc.days : {}
    const keys = Object.keys(days).sort()
    const pick = (v, k) => ({
      rounds: Number(v?.[k]?.rounds ?? 0) || 0,
      withTool: Number(v?.[k]?.withTool ?? 0) || 0,
      tools: Number(v?.[k]?.tools ?? 0) || 0,
    })
    const day = typeof doc.day === 'string' ? doc.day : (keys[keys.length - 1] ?? null)
    return {
      day,
      today: {
        chat: pick(doc, 'chat'),
        light: pick(doc, 'light'),
        full: pick(doc, 'full'),
      },
      trend: keys.slice(-3).map((d) => ({
        day: d,
        chat: pick(days[d], 'chat'),
        light: pick(days[d], 'light'),
        full: pick(days[d], 'full'),
      })),
      dayCount: keys.length,
      updated_at: Number(doc.updated_at) || 0,
    }
  } catch {
    return null
  }
}

/**
 * 通道清单（读九写二，共十一条），顺序即 SPEC §6.1 顺序 + D-30 增补。
 *
 * D-30：新增 `mem:decisions`。原先面板的「决策」页读 `mem:turns`，而 turns.jsonl 里
 * 只有 `ts` `turn_id` `session_id` `injected_count` `filtered_count` `budget_used` `op_ids`，
 * **没有 `rescreen` / `lane` / `tool_calls`**——那些在 `metrics/decisions_*.jsonl`。
 * 结果是决策页永远空白、复筛 KPI 恒 0。补一条只读通道直出决策行，不合并进 turns，
 * 因为两者是不同数据源、不同写入时机，混在一起会让"轮次"与"决策"口径打架。
 */
export const CHANNELS = Object.freeze([
  'mem:health', 'mem:nodes', 'mem:relations', 'mem:todos', 'mem:preview',
  'mem:turns', 'mem:turnDetail', 'mem:decisions', 'mem:apply', 'mem:opsRecent', 'mem:opsUndo',
  'mem:graphRebuild',
  // D-43：L4 配置建议的双签闭环（人签 + 机签）+ 自动晋升执行通道。
  // advice 通道读的是 toolrouter/config.json，但签名与审计落在 suite 层
  // state/advice.json，所以仍由记忆插件的写通道统一把关（同一把冻结锁、同一套 ops）。
  'mem:advisory', 'mem:advisorySign', 'mem:advisoryApply', 'mem:autoPromote',
])

/** 写通道集合。 */
export const WRITE_CHANNELS = Object.freeze([
  'mem:apply', 'mem:opsUndo', 'mem:graphRebuild',
  'mem:advisorySign', 'mem:advisoryApply', 'mem:autoPromote',
])

/** 确认级别矩阵 13 键（SPEC §6.3 逐字）+ `fastpath_reload`（D-28）。未定义写操作取最高级别 2。 */
export const CONFIRM_MATRIX = Object.freeze({
  merge: 2,
  split: 1,
  edit: 1,
  mark_observe: 1,
  unmark_observe: 1,
  deprecate: 1,
  restore: 1,
  protect: 1,
  quarantine: 2,
  promote: 2,
  arbitrate: 2,
  delete: 2,
  batch: 2,
  // D-28：策略类变更，SPEC 未单列档位；按 §6.2「未定义写操作取最高级别 2」的兜底规则本应取 2，
  // 但本动作不触碰记忆正文、且生效仍须过 AV-04 两步校验（不过则保留旧版本），
  // 破坏面被门禁兜住 → 取 1 级（与 edit/restore 同族）。理由已写进文件头 D-28。
  fastpath_reload: 1,
})

/** 仅 admin 可执行的动作（§6.2：物理删除 / 冻结 / 解冻 viewer+editor 拒绝）。 */
export const ADMIN_ONLY_ACTIONS = Object.freeze(['delete', 'freeze', 'unfreeze'])

/** 规则包文件（`fastpath_reload` 的唯一写目标，D-28）。 */
const FASTPATH_FILE = Object.freeze(['registry', 'policy', 'fastpath.json'])

/** 动作 → 目标层文件。L4 为按日分文件，由 core.journalPath() 动态解析。 */
const LAYER_FILE = Object.freeze({
  L1: ['profile', 'profile.md'],
  L2: ['user', 'MEMORY.md'],
  L3: ['project', 'MEMORY.md'],
  L4: ['journal', 'journal.md'],
})

export class MemoryApi {
  /**
   * @param {object} deps
   * @param {object} deps.ctx
   * @param {object} deps.log
   * @param {object} deps.cfg
   * @param {import('./core.js').MemoryCore} deps.core
   * @param {import('../shared/audit.js').WriteChannel} deps.wc
   * @param {string} deps.dataRoot
   * @param {string} deps.root
   * @param {string} deps.domainId
   */
  constructor(deps) {
    this.ctx = deps.ctx
    this.log = deps.log ?? console
    this.cfg = deps.cfg ?? {}
    this.core = deps.core
    this.wc = deps.wc
    this.dataRoot = deps.dataRoot
    this.root = deps.root
    this.domainId = deps.domainId
    /** @type {Map<string, Function>} 通道名 → 已包装的 handle */
    this.handlers = new Map()
  }

  // ── 注册 ─────────────────────────────────────────────────────────────────

  /**
   * 往 `Channel` 上注册十条通道。
   * @param {import('../shared/errors.js').Channel} channel
   * @returns {Map<string, Function>}
   */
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
      'mem:health': {
        perm: { minRole: 'viewer' },
        validate: () => ({ ok: true }),
        // F3：把工具路由的档位命中矩阵并进 health（只读同一 suite 根下的状态文件），
        // 面板概览页因此能直出"三档各跑了多少轮、复杂档工具命中率"，不必新增通道。
        // 闸门的真实状态在 WriteChannel（audit.js 读它自己的 writeEnabled）；
        // core 里读的是启动时的 cfg 快照，运行中改配置就不同步了。所以这里以 wc 为准覆盖。
        handler: async () => {
          const h = core.health()
          const writeOn = this.wc ? this.wc.writeEnabled === true : h.write_enabled === true
          return {
            ...h,
            write_enabled: writeOn,
            read_only: !writeOn || h.frozen === true,
            status: h.frozen === true ? 'frozen' : (writeOn ? 'ok' : 'read_only'),
            ok: h.frozen !== true,
            channel_count: CHANNELS.length,
            tier: readTierStats(core.root),
          }
        },
      },

      'mem:nodes': {
        perm: { minRole: 'viewer' },
        validate: (a) => api.validateNodes(a),
        handler: async (a) => {
          const limit = pageSize(a.limit)
          const rows = core.listNodes({
            domain: a.domain ?? core.domainId,
            layer: a.layer,
            status: a.status,
            limit,
            offset: Number(a.offset ?? 0) || 0,
            includeCross: a.includeCross === true || a.includeCross === 'true',
          })
          return { domain: a.domain ?? core.domainId, total: rows.length, rows }
        },
      },

      'mem:relations': {
        perm: { minRole: 'viewer' },
        validate: (a) => api.validateRelations(a),
        handler: async (a) => {
          const snap = core.relationsSnapshot({
            domain: a.domain ?? core.domainId,
            type: a.type,
            limit: pageSize(a.limit),
            nodes: Array.isArray(a.nodes) ? a.nodes : undefined,
          })
          return {
            domain: a.domain ?? core.domainId,
            total: snap.edges.length,
            edges: snap.edges,
            // 面板空图诊断：active_nodes / layer_pairs / max_similarity / 阈值 / 四类计数
            diag: snap.diag,
            by_type: snap.by_type,
            rebuilt_at: snap.rebuilt_at,
            all_edges: snap.all_edges,
          }
        },
      },

      'mem:todos': {
        perm: { minRole: 'viewer' },
        validate: (a) => api.validateTodos(a),
        handler: async (a) => {
          const rows = core.listTodos({
            domain: a.domain ?? core.domainId,
            tab: a.tab === undefined || a.tab === null || String(a.tab) === '' ? undefined : String(a.tab),
            limit: pageSize(a.limit),
          })
          return { domain: a.domain ?? core.domainId, total: rows.length, todos: rows }
        },
      },

      'mem:preview': {
        perm: { minRole: 'viewer' },
        validate: (a) => api.validatePreview(a),
        handler: async (a) => api.preview(a),
      },

      'mem:turns': {
        perm: { minRole: 'viewer' },
        validate: (a) => api.validateTurns(a),
        handler: async (a) => {
          const n = pageSize(a.limit)
          const rows = readJsonlSync(suitePath(this.root, 'metrics', 'turns.jsonl'), { limit: 5000 }).rows
          let list = rows
          if (a.sessionId) list = list.filter((r) => String(r.session_id) === String(a.sessionId))
          if (a.domain) list = list.filter((r) => String(r.domain_id) === String(a.domain))
          const page = list.slice(-n).reverse()
          return { total: list.length, rows: page }
        },
      },

      'mem:turnDetail': {
        perm: { minRole: 'viewer' },
        validate: (a) => api.validateTurnDetail(a),
        handler: async (a) => api.turnDetail(a),
      },

      'mem:decisions': {
        perm: { minRole: 'viewer' },
        validate: (a) => api.validateDecisions(a),
        handler: async (a) => {
          const rows = await core.readDecisions({
            limit: pageSize(a.limit),
            sessionId: a.sessionId === undefined ? undefined : String(a.sessionId),
            turnId: a.turnId === undefined ? undefined : String(a.turnId),
          })
          // lane 过滤在内存里做：readDecisions 不认 lane，硬塞进它会污染"只按轮次/会话"
          // 的既有语义；而面板要的正是"只看复杂档"这类切片。
          const lane = a.lane === undefined ? '' : String(a.lane)
          const out = lane ? rows.filter((r) => String(r?.lane ?? '') === lane) : rows
          return { domain: core.domainId, total: out.length, rows: out }
        },
      },

      'mem:apply': {        perm: { minRole: 'editor' },
        write: true,
        validate: (a) => api.validateApply(a),
        handler: async (a, c) => api.apply(a, c),
      },

      'mem:opsRecent': {
        perm: { minRole: 'viewer' },
        validate: (a) => api.validateOpsRecent(a),
        handler: async (a) => {
          const n = Math.min(Math.max(1, Number(a.count ?? 50) || 50), 50)
          // 栈容量必须报真实上限：以前硬编码 50，面板显示 "0/50" 会让人以为栈永久满员/空着。
          const cap = Math.max(1, Number(this.cfg?.console?.undoStackSize ?? 50) || 50)
          return { stack_size: cap, rows: core.opsRecent(n) }
        },
      },

      'mem:opsUndo': {
        perm: { minRole: 'editor' },
        write: true,
        validate: (a) => api.validateOpsUndo(a),
        handler: async (a, c) => api.undo(a, c),
      },

      // 关系快照重建。走写通道（editor），但**不**经 WriteChannel：
      // relations.json 是派生数据（可从条目复算、无审计价值），不是用户治理动作。
      // 没有它，图谱页只能等 graph 模块在下次 init 时刷新，用户改完条目看不到新边。
      'mem:graphRebuild': {
        perm: { minRole: 'editor' },
        write: true,
        validate: () => ({ ok: true }),
        handler: async () => {
          const g = this.graph
          if (!g || typeof g.rebuildRelations !== 'function') {
            throw suiteError('E_COOP_UNAVAILABLE', { reason: 'graph_module_disabled' })
          }
          const out = g.rebuildRelations()
          return { domain: core.domainId, ...out }
        },
      },

      // 配置建议清单（只读）。建议是"算出来的"，签名与执行状态是"存下来的"，合并后一次返回。
      'mem:advisory': {
        perm: { minRole: 'viewer' },
        validate: () => ({ ok: true }),
        handler: async () => api.advisory(),
      },

      'mem:advisorySign': {
        perm: { minRole: 'editor' },
        write: true,
        validate: (a) => api.validateAdvisoryId(a),
        handler: async (a, c) => api.advisorySign(a, c),
      },

      // 双签的执行端：人签已存在 + 机签现场复算通过，才写配置文件。
      // 写走 WriteChannel（备份 + ops），撤销与其它写动作同一条路。
      'mem:advisoryApply': {
        perm: { minRole: 'editor' },
        write: true,
        validate: (a) => api.validateAdvisoryId(a),
        handler: async (a, c) => api.advisoryApply(a, c),
      },

      // 自动晋升：把「灰度轮次达标 + 无冲突 + 风险低于阈值」的条目按 promote 同一路径
      // 提升到 L2。不是新写路径，只是把 promote 循环起来；每条都进 ops，可逐条撤。
      'mem:autoPromote': {
        perm: { minRole: 'editor' },
        write: true,
        validate: (a) => api.validateAutoPromote(a),
        handler: async (a, c) => api.autoPromote(a, c),
      },
    }
  }

  // ── 入参 schema ──────────────────────────────────────────────────────────

  validateNodes(a) {
    if (!isObj(a)) return bad('args must be object')
    if (a.layer !== undefined && !['L1', 'L2', 'L3', 'L4'].includes(String(a.layer))) return bad('layer must be L1..L4')
    if (a.status !== undefined && !Object.values(STATUS).includes(String(a.status))) return bad('status must be active|gray|quarantine')
    if (a.limit !== undefined && !isPositiveInt(a.limit)) return bad('limit must be positive integer')
    if (a.offset !== undefined && !isNonNegInt(a.offset)) return bad('offset must be non-negative integer')
    return { ok: true }
  }

  validateRelations(a) {
    if (!isObj(a)) return bad('args must be object')
    if (a.type !== undefined && !['synonym', 'depends', 'conflict', 'promote_candidate'].includes(String(a.type))) {
      return bad('type must be synonym|depends|conflict|promote_candidate')
    }
    if (a.nodes !== undefined && !Array.isArray(a.nodes)) return bad('nodes must be array')
    if (a.limit !== undefined && !isPositiveInt(a.limit)) return bad('limit must be positive integer')
    return { ok: true }
  }

  validateTodos(a) {
    if (!isObj(a)) return bad('args must be object')
    const tabs = ['observe_review', 'invalid_candidate', 'high_risk_review', 'conflict_handle', 'merge_candidate', 'promote_candidate']
    if (a.tab !== undefined && a.tab !== null && String(a.tab) !== '' && !tabs.includes(String(a.tab))) {
      return bad('tab must be one of ' + tabs.join('|'))
    }
    if (a.limit !== undefined && !isPositiveInt(a.limit)) return bad('limit must be positive integer')
    return { ok: true }
  }

  validatePreview(a) {
    if (!isObj(a)) return bad('args must be object')
    if (!nonEmptyStr(a.opId)) return bad('opId required')
    if (!nonEmptyStr(a.action)) return bad('action required')
    if (!nonEmptyStr(a.target)) return bad('target required')
    return { ok: true }
  }

  validateTurns(a) {
    if (!isObj(a)) return bad('args must be object')
    if (a.limit !== undefined && !isPositiveInt(a.limit)) return bad('limit must be positive integer')
    return { ok: true }
  }

  validateTurnDetail(a) {
    if (!isObj(a)) return bad('args must be object')
    if (!nonEmptyStr(a.turnId)) return bad('turnId required')
    return { ok: true }
  }

  validateDecisions(a) {
    if (!isObj(a)) return bad('args must be object')
    if (a.limit !== undefined && !isPositiveInt(a.limit)) return bad('limit must be positive integer')
    if (a.sessionId !== undefined && typeof a.sessionId !== 'string') return bad('sessionId must be string')
    if (a.turnId !== undefined && typeof a.turnId !== 'string') return bad('turnId must be string')
    if (a.lane !== undefined && !['chat', 'light', 'full'].includes(String(a.lane))) {
      return bad('lane must be chat|light|full')
    }
    return { ok: true }
  }

  validateApply(a) {
    if (!isObj(a)) return bad('args must be object')
    if (!nonEmptyStr(a.action)) return bad('action required')
    // D-28：`fastpath_reload` 的写目标是固定的规则包文件，调用方不必（也不该）传路径；
    // 其它动作仍要求 `target`（mem_id 或路径）。
    if (String(a.action) !== 'fastpath_reload' && !nonEmptyStr(a.target)) return bad('target required')
    if (a.confirmLevel !== undefined && !isNonNegInt(a.confirmLevel)) return bad('confirmLevel must be non-negative integer')
    if (a.expectedHash !== undefined && typeof a.expectedHash !== 'string') return bad('expectedHash must be string')
    if (a.opId !== undefined && typeof a.opId !== 'string') return bad('opId must be string')
    return { ok: true }
  }

  validateOpsRecent(a) {
    if (!isObj(a)) return bad('args must be object')
    if (a.count !== undefined && !isPositiveInt(a.count)) return bad('count must be positive integer')
    return { ok: true }
  }

  validateOpsUndo(a) {
    if (!isObj(a)) return bad('args must be object')
    if (!nonEmptyStr(a.opId)) return bad('opId required')
    return { ok: true }
  }
  validateAdvisoryId(a) {
    if (!isObj(a)) return bad('args must be object')
    if (!nonEmptyStr(a.id)) return bad('id required')
    return { ok: true }
  }

  validateAutoPromote(a) {
    if (!isObj(a)) return bad('args must be object')
    if (a.max !== undefined && !isPositiveInt(a.max)) return bad('max must be positive integer')
    if (a.dryRun !== undefined && typeof a.dryRun !== 'boolean') return bad('dryRun must be boolean')
    return { ok: true }
  }

  // ── 读通道业务 ───────────────────────────────────────────────────────────

  /** mem:preview —— 差异 / 影响范围 / 风险等级（只算不做）。 */
  preview(a) {
    const action = String(a.action)
    const target = String(a.target)
    const row = this.core.rowById(target)
    const file = this.targetFile(target, row?.layer)
    const before = row?.text ?? ''
    const after = typeof a.content === 'string' ? a.content : before
    const need = confirmLevelFor(action, CONFIRM_MATRIX, true)
    const risk = Number(row?.risk_profile ?? 0)
    const riskHigh = risk >= (this.cfg?.fuse?.riskHighThreshold ?? 70)

    const gates = []
    if (action === 'promote' || (row && row.domain_id !== this.core.domainId)) gates.push('gate1')
    if (riskHigh && ['merge', 'edit', 'promote'].includes(action)) gates.push('gate2')

    const impact = []
    if (row) {
      impact.push({ kind: 'self', mem_id: row.mem_id })
      if (row.layer === 'L1' || row.layer === 'L2') impact.push({ kind: 'cross_domain', reason: 'global_layer_visible_to_all_domains' })
      if (action === 'delete') impact.push({ kind: 'irreversible', reason: 'physical_delete_requires_quarantine_30d' })
    }

    // promote 是跨层写入（L3 项目 → L2 全局），diff 的对象不是原条目，而是 L2 文件的全文。
    // 面板据此在确认框里展示「将要追加哪一行、L2 现在多少条、是否被拦」，避免点了没反应。
    if (action === 'promote') {
      const plan = this.promotePlan(row)
      return {
        op_id: a.opId,
        action,
        target,
        file: plan.l2_file,
        confirm_level_needed: need,
        admin_only: false,
        risk_profile: risk,
        risk_high: riskHigh,
        gates,
        ok: plan.ok === true,
        blocked: plan.ok === true ? null : { code: plan.code, reason: plan.reason, detail: { ...plan, ok: undefined, before: undefined, after: undefined } },
        promote: {
          from_layer: row?.layer ?? null,
          to_layer: 'L2',
          to_domain: GLOBAL_DOMAIN,
          l2_file: plan.l2_file,
          l2_count: plan.l2_count,
          l2_max: plan.l2_max,
          append: plan.append ?? null,
          delta: plan.delta ?? null,
        },
        impact: plan.ok === true ? [...impact, { kind: 'cross_domain', reason: 'global_layer_visible_to_all_domains' }] : impact,
        diff: { before: plan.before, after: plan.after ?? plan.before },
        note: 'preview 只计算不落盘（§8.3：机器可以发现问题、给出建议，变更由人决定）',
      }
    }

    return {
      op_id: a.opId,
      action,
      target,
      file,
      // 面板要把这个原样回传给 mem:apply 的 expectedHash。
      // 以前面板传的是 row.hash（正文内容的哈希），而 WriteChannel 校验的是**文件** sha256，
      // 两者永不相等 → 每次带 expectedHash 的写入都被判 E_FILE_CHANGED。
      expected_hash: (() => { try { return file ? fileHashSync(file) : null } catch { return null } })(),
      confirm_level_needed: need,
      admin_only: ADMIN_ONLY_ACTIONS.includes(action),
      risk_profile: risk,
      risk_high: riskHigh,
      gates,
      impact,
      diff: { before, after },
      note: 'preview 只计算不落盘（§8.3：机器可以发现问题、给出建议，变更由人决定）',
    }
  }

  /** mem:turnDetail —— 候选 / 打分 / 注入结果 / 过滤原因。 */
  async turnDetail(a) {
    const turnId = String(a.turnId)
    const rows = await this.core.readDecisions({ limit: LIMITS.pageMax, turnId })
    const turn = rows.find((r) => String(r.turn_id) === turnId)
    if (!turn) throw suiteError('E_NOT_FOUND', { turnId })

    const candidates = []
    for (const id of turn.injected ?? []) {
      const row = this.core.rowById(id)
      candidates.push({
        mem_id: id,
        layer: row?.layer ?? null,
        status: row?.status ?? null,
        score: turn.scores?.[id] ?? null,
        injected: true,
        text: row?.text ?? null,
      })
    }
    for (const f of turn.filtered ?? []) {
      const row = this.core.rowById(f.mem_id)
      candidates.push({
        mem_id: f.mem_id,
        layer: row?.layer ?? null,
        status: row?.status ?? null,
        score: null,
        injected: false,
        filter_reason: f.reason,
        text: row?.text ?? null,
      })
    }
    return {
      turn_id: turnId,
      domain_id: turn.domain_id,
      ts: turn.ts,
      budget_used: turn.budget_used,
      budget_cap: turn.budget_cap,
      risk_flags: turn.risk_flags ?? [],
      op_ids: turn.op_ids ?? [],
      model_calls: turn.model_calls ?? 0,
      candidates,
    }
  }

  // ── 写通道业务 ───────────────────────────────────────────────────────────

  /**
   * mem:apply —— 治理动作落盘（走 WriteChannel 七步）。
   * @param {object} a
   * @param {{role?:string}} c
   */
  async apply(a, c = {}) {
    const action = String(a.action)
    const target = String(a.target)
    const role = c.role ?? this.wc?.role ?? 'editor'

    // §6.2：物理删除 / 冻结 / 解冻 仅 admin
    if (ADMIN_ONLY_ACTIONS.includes(action) && !roleAtLeast(role, 'admin')) {
      throw suiteError('E_PERM', { action, role, need: 'admin' })
    }

    // §8.3 三道审批门：gate1 / gate2 需要二次确认 + 输入目标标识
    const need = confirmLevelFor(action, CONFIRM_MATRIX, true)
    const given = Number(a.confirmLevel ?? 0)
    if (given < need) throw suiteError('E_CONFIRM', { action, given, need })

    // D-28：`fastpath_reload` —— 写规则包文件，afterWrite 里同步跑 AV-04 两步校验。
    if (action === 'fastpath_reload') {
      const file = suitePath(this.root, ...FASTPATH_FILE)
      const content = typeof a.content === 'string' ? a.content : ''
      if (!content.trim()) throw suiteError('E_SCHEMA', { action, reason: 'content required (rule pack json)' })
      let reload = null
      const res = await this.wc.write({
        action,
        target: file,
        content,
        opId: a.opId ?? nextOpId('apply'),
        expectedHash: a.expectedHash,
        confirmLevel: given,
        perm: { minRole: 'editor', isWrite: true, matrix: CONFIRM_MATRIX },
        meta: { channel: 'mem:apply', action, role, target: 'fastpath' },
        afterWrite: async () => {
          // ⑦ 写完立即热重载（同步）：通过才提升为生效版本，不通过保留旧版本
          reload = await this.core.reloadRulePackFromDisk()
        },
      })
      if (a.sessionId) this.core.noteOpId(a.sessionId, res.opId)
      return {
        op_id: res.opId,
        action,
        target: 'fastpath',
        file,
        hash: res.hash,
        prev_hash: res.prevHash,
        bytes: res.bytes,
        confirm_level_needed: need,
        // reload 结果原样带回（{ok, reason, p1, sha256, total, registered, source}）
        reload: reload ?? this.core.lastReload(),
        rule_pack_verified: this.core.rulePackVerified(),
        rule_pack_source: this.core.rulePackSource(),
      }
    }

    // D-29：promote 是跨层写入（L3 项目 → L2 全局），一次 apply 要动两个文件：
    //   ① L2 `user/MEMORY.md` 追加一行（真正的提升，g 域，所有项目可见）
    //   ② 原项目条目打 `#promoted` 标记（幂等 + 面板可见）
    // 通用路径做不到（buildContent 只处理单文件正文），所以单独分支。
    // 顺序刻意先写 L2：万一第二步失败，结果是「已提升、未标记」，下次 promote 会被
    // body_exists_in_l2 挡住不会重复写；反过来会留下「已标记、未提升」的坏状态。
    if (action === 'promote') {
      const prow = this.core.rowById(target)
      const plan = this.promotePlan(prow)
      if (!plan.ok) {
        throw suiteError(plan.code ?? 'E_SCHEMA', {
          action, target, reason: plan.reason,
          row_domain: plan.row_domain ?? null,
          current_domain: plan.current_domain ?? null,
          l2_count: plan.l2_count ?? null,
          l2_max: plan.l2_max ?? null,
          got_layer: plan.got_layer ?? null,
        })
      }

      const res = await this.wc.write({
        action,
        target: plan.l2_file,
        content: plan.after,
        opId: a.opId ?? nextOpId('apply'),
        // 注意：不接受 a.expectedHash。调用方手里的 hash 是**原条目**的，
        // 而这里写的是 L2 另一个文件，拿它的 hash 去校验必然 E_FILE_CHANGED。
        expectedHash: undefined,
        confirmLevel: given,
        perm: { minRole: 'editor', isWrite: true, matrix: CONFIRM_MATRIX },
        meta: { channel: 'mem:apply', mem_id: target, action, role, from: 'L3', to: 'L2' },
        afterWrite: async () => { this.core.reindex() },
      })

      let marked = false
      try {
        const srcFile = this.targetFile(target, 'L3')
        const old = String(prow?.text ?? '')
        const srcText = readTextSync(srcFile)
        if (old && srcText.includes(old.trim())) {
          const next = srcText.split('\n')
            .map((ln) => (ln.trim() === old.trim() ? `${ln.trimEnd()} #promoted` : ln))
            .join('\n')
          await this.wc.write({
            action: 'edit',
            target: srcFile,
            content: next,
            opId: nextOpId('promote-mark'),
            confirmLevel: 1,
            perm: { minRole: 'editor', isWrite: true, matrix: CONFIRM_MATRIX },
            // 记下主 op：这是一次逻辑操作拆成的第二个写，撤销要一起撤，
            // 否则 L3 留着 #promoted、L2 里已经没有它，再推就被 already_promoted 锁死。
            meta: { channel: 'mem:apply', mem_id: target, action, role, step: 'mark_promoted', cascade_of: String(res.opId) },
            afterWrite: async () => { this.core.reindex() },
          })
          marked = true
        }
      } catch (e) {
        this.log?.warn?.('[dsh-suite-memory] promote 已写入 L2，但原条目打标失败', { target, err: String(e?.message ?? e) })
      }

      if (a.sessionId) this.core.noteOpId(a.sessionId, res.opId)
      return {
        op_id: res.opId,
        action,
        target,
        from_layer: 'L3',
        to_layer: 'L2',
        to_domain: GLOBAL_DOMAIN,
        l2_file: plan.l2_file,
        l2_count: plan.l2_count + 1,
        l2_max: plan.l2_max,
        appended: plan.append,
        marked,
        hash: res.hash,
        prev_hash: res.prevHash,
        confirm_level_needed: need,
      }
    }

    const row = this.core.rowById(target)
    const layer = row?.layer ?? (LAYER_FILE[String(a.layer ?? '')] ? String(a.layer) : 'L3')
    const file = this.targetFile(target, layer)
    if (!file) throw suiteError('E_NOT_FOUND', { target })

    const content = this.buildContent(action, row, a)
    const res = await this.wc.write({
      action,
      target: file,
      content,
      opId: a.opId ?? nextOpId('apply'),
      expectedHash: a.expectedHash,
      confirmLevel: given,
      perm: { minRole: ADMIN_ONLY_ACTIONS.includes(action) ? 'admin' : 'editor', isWrite: true, matrix: CONFIRM_MATRIX },
      meta: { channel: 'mem:apply', mem_id: target, action, role },
      afterWrite: async () => {
        // ⑦ 更新索引与代数
        this.core.reindex()
      },
    })

    if (a.sessionId) this.core.noteOpId(a.sessionId, res.opId)
    return {
      op_id: res.opId,
      action,
      target,
      file,
      hash: res.hash,
      prev_hash: res.prevHash,
      bytes: res.bytes,
      confirm_level_needed: need,
    }
  }

  /** mem:opsUndo —— 撤销一步（editor 限自身操作）。 */
  async undo(a, c = {}) {
    const opId = String(a.opId)
    const role = c.role ?? this.wc?.role ?? 'editor'
    const ops = this.core.opsRecent(50)
    // 注意：core.opsRecent 已统一成 snake_case（op_id / role），这里必须用 snake，
    // 否则 op 恒 undefined，§6.2「editor 只能撤自己的操作」这条闸门会静默失效。
    const op = ops.find((o) => String(o.op_id) === opId)

    // §6.2：editor 限自身操作
    if (op && role === 'editor' && op.role && op.role !== 'editor') {
      throw suiteError('E_PERM', { opId, role, reason: 'editor_can_only_undo_own_ops' })
    }

    // 撤销确认级别固定 1（Z-09）
    const given = Number(a.confirmLevel ?? 0)
    if (given < 1) throw suiteError('E_CONFIRM', { action: 'undo', given, need: 1 })

    // 级联：一次逻辑操作可能拆成多次写（promote = L2 追加 + L3 打标）。
    // 子项在 ops 里记了 cascade_of，撤销主项时先撤子项，否则会留下半个状态。
    const kids = ops.filter((o) => String(o.cascade_of ?? '') === opId && String(o.state ?? '') !== 'undone')
    const cascaded = []
    for (const k of kids) {
      try {
        const r = await this.wc.undo(String(k.op_id))
        cascaded.push({ op_id: k.op_id, mode: r.mode })
      } catch (e) {
        cascaded.push({ op_id: k.op_id, error: String(e?.message ?? e) })
      }
    }

    const res = await this.wc.undo(opId)
    return {
      op_id: opId,
      mode: res.mode,
      hash: res.hash ?? null,
      replay_hash: res.hash ?? null,
      cascaded,
    }
  }

  // ── D-43：L4 双签闭环 + 自动晋升 ─────────────────────────────────────────

  /** 读工具路由配置（advice 的唯一写入目标）。读不到当空对象，不建目录。 */
  readRouterCfg() {
    try {
      const d = JSON.parse(readFileSync(suitePath(this.root, ...ADVICE_FILE), 'utf8'))
      return d && typeof d === 'object' ? d : {}
    } catch {
      return {}
    }
  }

  /** 读签名与执行记录。 */
  adviceDoc() {
    try {
      const d = JSON.parse(readFileSync(suitePath(this.root, 'state', 'advice.json'), 'utf8'))
      if (d && typeof d === 'object' && d.items && typeof d.items === 'object') return d
    } catch {
      /* 缺文件/坏文件都当空 */
    }
    return { version: 1, items: {} }
  }

  saveAdviceDoc(doc) {
    writeJsonSync(suitePath(this.root, 'state', 'advice.json'), { ...doc, updated_at: Date.now() })
  }

  /** mem:advisory —— 建议清单 + 签名状态（只读）。 */
  async advisory() {
    const routerCfg = this.readRouterCfg()
    const doc = this.adviceDoc()
    const frozen = this.wc?.frozen === true
    const items = buildAdvice({ routerCfg, memoryCfg: this.cfg, health: { frozen } })
    const merged = items.map((it) => {
      const rec = doc.items?.[it.id] ?? {}
      const sigs = Array.isArray(rec.sigs) ? rec.sigs : []
      return {
        ...it,
        sigs,
        signed_user: sigs.some((s) => s.by === 'user'),
        applied: rec.applied ?? null,
        can_apply: it.executable !== false && sigs.some((s) => s.by === 'user') && !frozen,
      }
    })
    return {
      domain: this.core.domainId,
      file: suitePath(this.root, ...ADVICE_FILE),
      total: merged.length,
      executable: merged.filter((i) => i.executable !== false).length,
      signed: merged.filter((i) => i.signed_user).length,
      frozen,
      items: merged,
    }
  }

  /**
   * mem:advisorySign —— 人签。
   * 只记签名，不写配置；同一条建议重复签是幂等的。
   * 顺带把「签名时看到的现值」记进签名，供机签复算比对：
   * 人签之后配置被别人改过，就要求重新看一眼再签，不能拿旧认知套新文件。
   */
  async advisorySign(a, c = {}) {
    const id = String(a.id)
    const spec = ADVICE_WRITABLE[id]
    if (!spec) throw suiteError('E_SCHEMA', { id, reason: 'not_executable' })
    const doc = this.adviceDoc()
    const rec = doc.items[id] ?? { sigs: [] }
    if (!Array.isArray(rec.sigs)) rec.sigs = []
    const role = c.role ?? this.wc?.role ?? 'editor'
    const current = getPath(this.readRouterCfg(), spec.path) ?? null
    if (!rec.sigs.some((s) => s.by === 'user')) {
      rec.sigs.push({ by: 'user', role, at: Date.now(), current })
    }
    doc.items[id] = rec
    this.saveAdviceDoc(doc)
    return { id, by: 'user', role, current, need: 'system', sigs: rec.sigs }
  }

  /**
   * mem:advisoryApply —— 机签 + 写配置。
   *
   * 机签是**现场复算**，不是"再点一下"：
   *   ① 人签存在（没有就是 E_CONFIRM，不能跳过）
   *   ② 配置现值仍等于人签时看到的值（变了就 E_FILE_CHANGED，要求重签）
   *   ③ 建议值在白名单里且类型合法
   *   ④ 未冻结（冻结锁与其它写通道共用）
   * 四条都过才落盘，落后写进 ops，可用 mem:opsUndo 原样退回。
   */
  async advisoryApply(a, c = {}) {
    const id = String(a.id)
    const spec = ADVICE_WRITABLE[id]
    if (!spec) throw suiteError('E_SCHEMA', { id, reason: 'not_executable' })
    if (this.wc?.frozen === true) throw suiteError('E_FROZEN', { id })

    const doc = this.adviceDoc()
    const rec = doc.items[id] ?? { sigs: [] }
    if (!Array.isArray(rec.sigs)) rec.sigs = []
    const userSig = rec.sigs.find((s) => s.by === 'user')
    if (!userSig) throw suiteError('E_CONFIRM', { id, reason: 'need_user_sign', need: 'user_sign' })

    const file = suitePath(this.root, ...ADVICE_FILE)
    const cur = this.readRouterCfg()
    const now = getPath(cur, spec.path)
    if (userSig.current !== undefined && JSON.stringify(userSig.current) !== JSON.stringify(now ?? null)) {
      throw suiteError('E_FILE_CHANGED', { id, reason: 'config_changed_since_sign', signed_at_value: userSig.current, current: now ?? null })
    }
    const proposed = spec.proposed
    if (!validProposed(spec, proposed)) throw suiteError('E_SCHEMA', { id, reason: 'invalid_proposed' })
    if (JSON.stringify(now ?? null) === JSON.stringify(proposed)) {
      // 已经是目标值：不写盘，但仍把人签消费掉，避免面板一直提示"待应用"
      rec.applied = rec.applied ?? { at: Date.now(), op_id: null, from: now ?? null, to: proposed, noop: true }
      rec.sigs.push({ by: 'system', at: Date.now(), checks: { noop: true } })
      doc.items[id] = rec
      this.saveAdviceDoc(doc)
      return { id, applied: false, noop: true, current: now ?? null, proposed }
    }

    const next = JSON.parse(JSON.stringify(cur))
    setPath(next, spec.path, proposed)
    const role = c.role ?? this.wc?.role ?? 'editor'
    const res = await this.wc.write({
      action: 'edit',
      target: file,
      content: `${JSON.stringify(next, null, 2)}\n`,
      opId: nextOpId('advice'),
      confirmLevel: 2,
      perm: { minRole: 'editor', isWrite: true, matrix: CONFIRM_MATRIX },
      meta: {
        channel: 'mem:advisoryApply',
        action: 'config_apply',
        id,
        path: spec.path.join('.'),
        from: now ?? null,
        to: proposed,
        role,
      },
    })

    rec.sigs.push({
      by: 'system',
      at: Date.now(),
      checks: { whitelisted: true, user_signed: true, value_unchanged: true, not_frozen: true },
    })
    rec.applied = { at: Date.now(), op_id: res.opId, from: now ?? null, to: proposed }
    doc.items[id] = rec
    this.saveAdviceDoc(doc)
    return { id, applied: true, op_id: res.opId, from: now ?? null, to: proposed, file }
  }

  /**
   * mem:autoPromote —— 自动晋升。
   *
   * 边界（刻意保守）：
   *   · 只挑 `observe_review` 里 `auto_ready=true` 的（灰度轮次达标 + 无冲突 + 风险低于阈值）；
   *   · 每次最多 `maxPerRun`（默认 3，硬上限 10），不做全量清扫；
   *   · 每条都走 `apply('promote')`，与人工 promote **同一条写路径**，因此也带 2 级确认、
   *     L2 容量闸门、`#promoted` 标记与撤销栈——不是新写路径，只是把 promote 循环起来；
   *   · `dryRun=true` 只报"准备动谁"，不写盘。
   */
  async autoPromote(a, c = {}) {
    const ap = this.cfg?.fuse?.autoPromote ?? {}
    if (ap.enabled === false) {
      throw suiteError('E_DISABLED', { channel: 'mem:autoPromote', reason: 'auto_promote_disabled' })
    }
    const max = Math.min(Number(a.max ?? ap.maxPerRun ?? 3) || 3, 10)
    const todos = this.core.listTodos({ tab: 'observe_review', limit: LIMITS.pageMax })
    const ready = todos.filter((t) => t.auto_ready === true)
    if (a.dryRun === true) {
      return { dry_run: true, scanned: todos.length, ready: ready.length, would: ready.slice(0, max) }
    }
    const role = c.role ?? this.wc?.role ?? 'editor'
    const items = []
    for (const t of ready.slice(0, max)) {
      try {
        const r = await this.apply(
          { opId: nextOpId('auto'), action: 'promote', target: t.mem_id, confirmLevel: 2 },
          { role, actor: 'auto' },
        )
        items.push({ mem_id: t.mem_id, ok: true, op_id: r.op_id, to_domain: r.to_domain })
      } catch (e) {
        items.push({ mem_id: t.mem_id, ok: false, error: String(e?.code ?? e?.message ?? e) })
      }
    }
    return {
      dry_run: false,
      scanned: todos.length,
      ready: ready.length,
      promoted: items.filter((i) => i.ok).length,
      items,
    }
  }

  // ── 辅助 ─────────────────────────────────────────────────────────────────

  /**
   * promote 计划与前置校验（L3 项目 → L2 全局）。
   *
   * 语义：把在某个项目里被反复验证的通用经验，提升成对所有项目可见的全局规则。
   * 之所以要「提升」而不是「自动共享」：L2 会进每个会话的注入段，噪音一旦进去就是全项目污染，
   * 所以这一步必须是人工确认（2 级）+ 硬上限。
   *
   * 硬约束：
   *   ① 只允许 L3 → L2。L1/L2 已在全局，L4 是流水账，都不允许。
   *   ② 只允许提升**当前域**的条目。别的项目域必须先切过去，不支持跨项目直提。
   *   ③ 已带 `#promoted` 标记的拒绝（幂等）。
   *   ④ L2 里已有同正文的拒绝（去重）。
   *   ⑤ L2 条数上限 `fuse.promoteMaxL2`（默认 60），超了拒绝并回报当前数。
   *
   * preview 与 apply 共用本方法，保证「看到的就是将要发生的」。
   * @param {object|null} row
   * @returns {object} 计划（ok=false 时带 code/reason）
   */
  promotePlan(row) {
    const cur = this.core?.domainId ?? this.domainId
    const l2File = suitePath(this.root, 'user', 'MEMORY.md')
    const before = readTextSync(l2File)
    const lines = before.split('\n')
    const gLines = lines.filter((l) => /^\s*-\s*\[/.test(l) && /#scope:g/.test(l))
    const max = Number(this.cfg?.fuse?.promoteMaxL2 ?? 60)
    const base = {
      l2_file: l2File,
      l2_count: gLines.length,
      l2_max: max,
      target_layer: 'L2',
      target_domain: GLOBAL_DOMAIN,
      current_domain: cur,
      before,
    }

    if (!row) return { ...base, ok: false, code: 'E_NOT_FOUND', reason: 'target_not_found' }
    if (row.layer !== 'L3') {
      return { ...base, ok: false, code: 'E_SCHEMA', reason: 'only_l3_to_l2', got_layer: row.layer ?? null }
    }
    if (row.domain_id !== cur) {
      return {
        ...base, ok: false, code: 'E_DOMAIN_DENIED', reason: 'cross_domain_promote_denied',
        row_domain: row.domain_id ?? null,
      }
    }
    if (/#promoted/.test(String(row.text ?? ''))) return { ...base, ok: false, code: 'E_SCHEMA', reason: 'already_promoted' }

    const body = parseMarks(String(row.text ?? '')).body
    if (!body) return { ...base, ok: false, code: 'E_SCHEMA', reason: 'empty_body' }

    const dup = gLines.some((l) => parseMarks(l).body === body)
    if (dup) return { ...base, ok: false, code: 'E_SCHEMA', reason: 'body_exists_in_l2' }

    if (gLines.length >= max) return { ...base, ok: false, code: 'E_BUDGET_EXCEEDED', reason: 'l2_full' }

    // 落 L2 时显式写 #scope:g（原条目是 #scope:p），并留 #from:域 便于溯源到来源项目。
    const append = `- [${stampText(Date.now())}] #scope:g ${body.slice(0, MAX_ENTRY_CHARS)} #src:${srcTag(this.turnSeq())} #from:${cur}`
    const head = before.trimEnd()
    return {
      ...base,
      ok: true,
      append,
      after: `${head ? head + '\n' : ''}${append}\n`,
      delta: { lines: 1, chars: append.length, tokens: estimateTokens(body) },
    }
  }

  /**
   * 目标 mem_id / 层 → 绝对文件路径。
   *
   * P0-5：显式带分隔符的 target 过去被**原样**当路径使用，没有 root 约束 ——
   * `target = '..\\..\\evil.md'`（或 `C:\Windows\...\x.md`）就能让记忆写链路写到数据根外。
   * 现在统一做规范化 + 归属校验：落点必须落在 `dataRoot` 内，否则抛 E_SCHEMA。
   * 用 `path.relative` 判定而不是 `startsWith(prefix)`：后者对 `C:\data-evil` 这种
   * 「前缀相同但不是子目录」的兄弟路径会误放行，也会被 `..` 绕开。
   * @returns {string|null} 绝对路径；层不识别时返回 null
   */
  targetFile(target, layer) {
    const t = String(target ?? '')
    if (t.includes('/') || t.includes('\\')) return this.#withinDataRoot(t)
    const l = LAYER_FILE[layer]
    if (!l) return null
    if (layer === 'L1' || layer === 'L2') return suitePath(this.root, l[0], l[1])
    // L4 按日分文件：写入当日文件（v6.4 §4.1），不再写单文件 journal.md
    if (layer === 'L4') return this.core.journalPath()
    // 域是运行期可变的（一个工作区一个域），这里必须取实时域：
    // 用构造时的 this.domainId 会在切域后把治理动作写到上一个项目的目录里。
    return suitePath(projectRoot(this.dataRoot, this.core?.domainId ?? this.domainId), l[0], l[1])
  }

  /**
   * 路径归属校验：规范化后必须位于 `dataRoot` 之内。
   * 越界一律 E_SCHEMA（与其它形状错误同一错误码），details 里带上原值与解析结果便于排查。
   */
  #withinDataRoot(target) {
    const dataRoot = path.resolve(String(this.dataRoot ?? ''))
    const abs = path.resolve(dataRoot, target)
    const rel = path.relative(dataRoot, abs)
    // rel === '' 表示正好等于 dataRoot 本身（那不是文件，拒绝）；
    // 以 '..' 开头或为绝对路径表示越界（Windows 跨盘符时 relative 会返回绝对路径）。
    const outside = rel === '' || rel.startsWith('..') || path.isAbsolute(rel)
    if (outside) {
      throw suiteError('E_SCHEMA', {
        reason: 'target_outside_data_root',
        target: String(target),
        resolved: abs,
        data_root: dataRoot,
      })
    }
    return abs
  }

  /** 按动作生成写入正文（保留其它条目，只改目标行）。 */
  buildContent(action, row, a) {
    const layer = row?.layer ?? String(a.layer ?? 'L3')
    const file = this.targetFile(String(a.target), layer)
    const oldLine = row?.text ?? ''
    // row.text 是文件里的整行（`- [时间] #scope:x 正文 #src:turn-N`），而这里要的是纯正文。
    // 以前直接拿整行当正文再包一层，一次 protect 就把一行写成「行中行」——实盘已踩到：
    // `- [新时间] #scope:g - [旧时间] #scope:g 正文 #scope:g #pinned #src:...`
    const old = stripLineDecor(oldLine)
    let body = typeof a.content === 'string' ? stripLineDecor(a.content) : old

    if (action === 'mark_observe') body = markOf(body, 'cold')
    else if (action === 'unmark_observe') body = unmarkOf(body, 'cold')
    else if (action === 'deprecate') body = markOf(body, 'expiry') + ' #expiry:1970-01-01'
    else if (action === 'restore') body = unmarkOf(body, 'expiry').replace(/#expiry:\d{4}-\d{2}-\d{2}/g, '')
    else if (action === 'protect') body = markOf(body, 'pinned')
    else if (action === 'quarantine') body = `${body} (quarantine)`
    else if (action === 'delete') body = ''

    const newLine = body
      ? `- [${stampText(Date.now())}] #scope:${row?.scope ?? 'p'} ${body.slice(0, MAX_ENTRY_CHARS)} #src:${srcTag(this.turnSeq())}`
      : ''

    const text = readTextSync(file)
    const lines = text.split('\n')
    const out = []
    let replaced = false
    for (const ln of lines) {
      if (!replaced && old && ln.trim() === oldLine.trim()) {
        if (newLine) out.push(newLine)
        replaced = true
        continue
      }
      out.push(ln)
    }
    if (!replaced && newLine) out.push(newLine)
    return out.join('\n').replace(/\n{3,}/g, '\n\n')
  }

  /** 当前轮次序号（用于 `#src:turn-NNNN`）。 */
  turnSeq() {
    try {
      return Number(this.core._turnSeq ?? 0)
    } catch {
      return 0
    }
  }

  /** init：把十条通道的入参 schema 落盘到 `auto/registry/schemas/`（SPEC §6.1 要求）。 */
  async init() {
    const dir = suitePath(this.root, 'registry', 'schemas')
    const schemas = {
      'mem:health': { args: {}, out: { status: 'string', index_rows: 'integer' } },
      'mem:nodes': {
        args: { domain: 'string?', layer: 'L1|L2|L3|L4?', status: 'active|gray|quarantine?', limit: 'integer<=200', offset: 'integer>=0', includeCross: 'boolean?' },
        out: { domain: 'string', total: 'integer', rows: 'array<=200' },
      },
      'mem:relations': {
        args: { domain: 'string?', type: 'synonym|depends|conflict|promote_candidate?', nodes: 'array?', limit: 'integer<=200' },
        out: { domain: 'string', total: 'integer', edges: 'array<=200' },
      },
      'mem:todos': {
        args: { domain: 'string?', tab: 'observe_review|invalid_candidate|high_risk_review|conflict_handle|merge_candidate|promote_candidate?', limit: 'integer<=200' },
        out: { domain: 'string', total: 'integer', todos: 'array<=200' },
      },
      'mem:preview': {
        args: { opId: 'string!', action: 'string!', target: 'string!', content: 'string?' },
        out: { confirm_level_needed: 'integer', risk_high: 'boolean', gates: 'array', impact: 'array', diff: 'object' },
      },
      'mem:turns': { args: { sessionId: 'string?', domain: 'string?', limit: 'integer<=200' }, out: { total: 'integer', rows: 'array<=200' } },
      'mem:turnDetail': { args: { turnId: 'string!' }, out: { turn_id: 'string', candidates: 'array<=200', budget_used: 'integer' } },
      'mem:apply': {
        args: { opId: 'string?', action: 'string!', target: 'string!', content: 'string?', confirmLevel: 'integer>=0', expectedHash: 'string?', layer: 'L1..L4?', sessionId: 'string?' },
        out: { op_id: 'string', hash: 'string', prev_hash: 'string|null', bytes: 'integer' },
      },
      'mem:opsRecent': { args: { count: 'integer<=50' }, out: { stack_size: 50, rows: 'array<=50' } },
      'mem:opsUndo': { args: { opId: 'string!', confirmLevel: 'integer>=1' }, out: { op_id: 'string', mode: 'restore|compensation', replay_hash: 'string|null' } },
      'mem:decisions': {
        args: { limit: 'integer<=200', sessionId: 'string?', turnId: 'string?', lane: 'chat|light|full?' },
        out: { domain: 'string', total: 'integer', rows: 'array<=200' },
      },
      'mem:graphRebuild': {
        args: {},
        out: { domain: 'string', total: 'integer', byType: 'object', diag: 'object', rebuilt_at: 'integer' },
      },
      'mem:advisory': {
        args: {},
        out: { domain: 'string', total: 'integer', executable: 'integer', signed: 'integer', frozen: 'boolean', items: 'array<=50' },
      },
      'mem:advisorySign': {
        args: { id: 'string!' },
        out: { id: 'string', by: 'user|system', current: 'any', sigs: 'array<=8' },
      },
      'mem:advisoryApply': {
        args: { id: 'string!' },
        out: { id: 'string', applied: 'boolean', op_id: 'string|null', from: 'any', to: 'any' },
      },
      'mem:autoPromote': {
        args: { max: 'integer<=10', dryRun: 'boolean?' },
        out: { dry_run: 'boolean', scanned: 'integer', ready: 'integer', promoted: 'integer', items: 'array<=10' },
      },
    }
    writeJsonSync(suitePath(dir, 'memory.channels.json'), {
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

  /**
   * 把十条通道挂到宿主 webServer 上。
   * @param {object} webServer
   * @param {import('../shared/web.js').RouteHost} routes
   */
  mountRoutes(webServer, routes) {
    const specs = this.channelSpecs()
    const out = []
    for (const name of CHANNELS) {
      const spec = specs[name]
      const handle = this.handlers.get(name)
      if (!spec || !handle) continue
      const isWrite = WRITE_CHANNELS.includes(name)
      out.push(
        routes.exact(webServer, channelPath('memory', name), {
          methods: isWrite ? ['POST'] : ['GET', 'POST'],
          validate: spec.validate,
          handler: async (payload, c) => {
            const r = await handle(payload, { role: c?.role, frozen: c?.frozen })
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
/**
 * 从文件整行里剥出正文：去掉行首 `- [时间]`、任意位置的 `#scope:x`，以及 `#src:turn-N`。
 * 注意 scope 不只在行首——实盘有的是行尾写 `#scope:g`，只剥行首会让重写后出现两个 scope。
 */
function stripLineDecor(s) {
  let t = String(s ?? '').trim()
  if (!t) return ''
  t = t.replace(/^-\s*\[[^\]]*\]\s*/, '')
  t = t.replace(/#scope:[A-Za-z0-9_-]+\s*/g, '')
  t = t.replace(/#src:turn-\d+\s*/g, '')
  return t.trim()
}

function markOf(body, name) {
  const s = String(body ?? '').trim()
  return s.includes(`#${name}`) ? s : `${s} #${name}`
}
function unmarkOf(body, name) {
  return String(body ?? '').replace(new RegExp(`\\s*#${name}\\b`, 'g'), '').trim()
}
function readTextSync(file) {
  if (!file) return ''
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return ''
  }
}

export { STATUS, parseMarks }
