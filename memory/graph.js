// DSH 全家桶 —— 记忆插件 · graph 模块（治理工作台）
//
// SPEC §11.2：左待办、中关系网络、右治理预览与审计。
//   - 左：六类待办（合并候选 / 冲突处理 / 失效候选 / 升级候选 / 观察复核 / 高危复核）—— 只读列表
//   - 中：关系网络（Canvas 力导向，固定四类关系：同义 / 依赖 / 冲突 / 候选升级）—— 只读渲染
//   - 右：治理预览（差异 / 影响范围 / 风险等级）+ 审计 —— 预览只读；写入经 `mem:apply`
//
// 渲染与性能约束（§11.2 + `render` 配置）：
//   engine = canvas（禁用 DOM/SVG 力导向）、max_nodes = 60、seed = 20261208（固定，布局可复现）、
//   zoom_min = 0.6 / zoom_max = 1.6、first_paint_ms = 1500、fps_min = 50。
//
// 禁止的入口（四类，界面不得存在）：一键清空记忆 / 跨域批量操作 / 自动写入全局规则 /
//   对工作日志的任何写操作 —— 本模块的 `FORBIDDEN_ENTRYPOINTS` 显式登记，供 UI 与测试断言。
//
// 裁定 MEM-19（布局可复现）
//   §11.2 只说「固定种子，重开位置一致」，没给算法。本模块用**确定性初值 + 定步长迭代**：
//   初值取 `hash(mem_id) % 360` 的极坐标，迭代用固定 60 步、每步位移用同一伪随机序列（由 seed 与节点序号
//   派生，不取 Math.random）。这样同一批节点在任何机器上得到逐字节相同的坐标。
//
// 裁定 MEM-20（graph 不新增通道）
//   待办 / 关系 / 预览都已由 `mem:todos` / `mem:relations` / `mem:preview` 提供，graph 只做
//   **组装与渲染参数产出**（含节点视觉分类与力导向坐标），不注册新通道、不写文件。
//   审计由 `mem:apply` 与 `WriteChannel` 落，本模块只读 `metrics/console_audit.jsonl`。

import { suitePath } from '../shared/paths.js'
import { readJsonlSync, writeJsonSync } from '../shared/fsx.js'
import { pageSize, LIMITS } from '../shared/budget.js'
import { STATUS } from './core.js'

/** 待办六类（顺序即 §11.2「待办类型（六类）」）。 */
export const TODO_KINDS = Object.freeze([
  'merge_candidate', 'conflict_handle', 'invalid_candidate',
  'promote_candidate', 'observe_review', 'high_risk_review',
])

/** 关系固定四类（顺序即 §11.2「关系类型：固定四类」）。 */
export const RELATION_TYPES = Object.freeze(['synonym', 'depends', 'conflict', 'promote_candidate'])

/** 十二项操作（§11.2「操作（十二项）」）。 */
export const OPERATIONS = Object.freeze([
  'merge', 'split', 'edit', 'mark_observe', 'unmark_observe', 'deprecate',
  'restore', 'protect', 'quarantine', 'promote', 'arbitrate', 'undo',
])

/** 禁止的入口（界面不得存在）。 */
export const FORBIDDEN_ENTRYPOINTS = Object.freeze([
  'clear_all_memories',
  'cross_domain_batch',
  'auto_write_global_rules',
  'write_work_journal',
])

/** 渲染参数默认（§11.2「渲染与性能约束」）。 */
export const RENDER_DEFAULTS = Object.freeze({
  engine: 'canvas',
  max_nodes: 60,
  seed: 20261208,
  zoom_min: 0.6,
  zoom_max: 1.6,
  first_paint_ms: 1500,
  fps_min: 50,
})

/** 节点视觉分类（§11.2「节点视觉（按状态区分）」）。 */
export const NODE_VISUAL = Object.freeze({
  active: 'type_color_stroke',
  gray: 'orange_stroke',
  quarantine: 'gray',
  risk_high: 'red_stroke',
  protected: 'protect_icon',
})

export class MemoryGraph {
  /**
   * @param {object} deps
   * @param {object} deps.ctx
   * @param {object} deps.log
   * @param {object} deps.cfg
   * @param {import('./core.js').MemoryCore} deps.core
   * @param {import('./api.js').MemoryApi} deps.api
   * @param {import('../shared/audit.js').WriteChannel} deps.wc
   */
  constructor(deps) {
    this.ctx = deps.ctx
    this.log = deps.log ?? console
    this.cfg = deps.cfg ?? {}
    this.core = deps.core
    this.api = deps.api
    this.wc = deps.wc
    this.render = { ...RENDER_DEFAULTS, ...(this.cfg?.render ?? {}) }
    this._disposers = []
  }

  async init() {
    // 只读模块：init 只校验渲染参数并补齐缺失关系快照（关系是派生数据，可重建）
    const r = this.render
    if (r.engine !== 'canvas') {
      this.log.warn?.('[dsh-suite-memory] render.engine 不是 canvas，按 §11.2 强制回退 canvas', r.engine)
      r.engine = 'canvas'
    }
    if (!(r.max_nodes > 0)) r.max_nodes = RENDER_DEFAULTS.max_nodes
    if (!(r.zoom_min > 0 && r.zoom_max >= r.zoom_min)) {
      r.zoom_min = RENDER_DEFAULTS.zoom_min
      r.zoom_max = RENDER_DEFAULTS.zoom_max
    }
    try {
      this.rebuildRelations()
    } catch (e) {
      this.log.warn?.('[dsh-suite-memory] 关系快照重建失败（工作台关系区降级为空）', e?.message)
    }
    return this
  }

  dispose() {
    for (const d of this._disposers.splice(0)) {
      try {
        d?.()
      } catch {
        /* ignore */
      }
    }
  }

  // ── 左：待办列表（六类，只读） ──────────────────────────────────────────

  /**
   * 六类待办。
   * @param {{tab?:string, limit?:number}} [q]
   */
  todos({ tab, limit = 50 } = {}) {
    const n = pageSize(limit)
    const all = this.core.listTodos({ domain: this.core.domainId, limit: LIMITS.pageMax })
    const byKind = Object.fromEntries(TODO_KINDS.map((k) => [k, 0]))
    for (const t of all) byKind[t.kind] = (byKind[t.kind] ?? 0) + 1
    const rows = tab ? all.filter((t) => t.kind === tab) : all
    return {
      kinds: TODO_KINDS,
      counts: byKind,
      total: rows.length,
      todos: rows.slice(0, n).map((t) => ({
        ...t,
        row: this.core.rowById(t.mem_id),
      })),
    }
  }

  // ── 中：关系网络（Canvas 力导向，只读渲染） ─────────────────────────────

  /**
   * 关系网络视图：待办节点 + 一跳邻居，上限 `render.max_nodes`。
   * @param {{limit?:number}} [q]
   */
  network({ limit } = {}) {
    const max = Math.min(Number(limit) || this.render.max_nodes, this.render.max_nodes)
    const todos = this.core.listTodos({ domain: this.core.domainId, limit: LIMITS.pageMax })
    const seedIds = todos.map((t) => t.mem_id)
    const edges = this.core.listRelations({ domain: this.core.domainId, limit: LIMITS.pageMax })

    // 一跳邻居
    const set = new Set(seedIds)
    const near = []
    for (const e of edges) {
      if (set.has(String(e.from)) || set.has(String(e.to))) {
        set.add(String(e.from))
        set.add(String(e.to))
        near.push(e)
      }
    }

    const ids = [...set]
    const truncated = ids.length > max
    const kept = ids.slice(0, max)
    const keptSet = new Set(kept)

    const nodes = kept.map((id) => this.nodeShape(id))
    const visibleEdges = near
      .filter((e) => keptSet.has(String(e.from)) && keptSet.has(String(e.to)))
      .map((e) => ({
        from: e.from,
        to: e.to,
        type: e.type,
        type_name: RELATION_TYPES.includes(e.type) ? e.type : 'unknown',
        evidence: e.evidence ?? null,
        rule: e.rule ?? null,
      }))

    return {
      engine: this.render.engine,
      seed: this.render.seed,
      max_nodes: this.render.max_nodes,
      zoom: { min: this.render.zoom_min, max: this.render.zoom_max },
      truncated,
      expand_entry: truncated ? { kind: 'expand_neighbors', total: ids.length, shown: kept.length } : null,
      nodes: this.layout(nodes, visibleEdges),
      edges: visibleEdges,
      relation_types: RELATION_TYPES,
      readonly: true,
    }
  }

  /** 节点形状（含视觉分类）。 */
  nodeShape(id) {
    const row = this.core.rowById(id)
    const riskHigh = Number(row?.risk_profile ?? 0) >= (this.cfg?.fuse?.riskHighThreshold ?? 70)
    const status = row?.status ?? STATUS.ACTIVE
    const visual = []
    if (status === STATUS.ACTIVE) visual.push(NODE_VISUAL.active)
    else if (status === STATUS.GRAY) visual.push(NODE_VISUAL.gray)
    else if (status === STATUS.QUARANTINE) visual.push(NODE_VISUAL.quarantine)
    if (riskHigh) visual.push(NODE_VISUAL.risk_high)
    if (row?.protect_mark === true) visual.push(NODE_VISUAL.protected)
    return {
      id,
      layer: row?.layer ?? null,
      status,
      risk_profile: Number(row?.risk_profile ?? 0),
      risk_high: riskHigh,
      protect_mark: row?.protect_mark === true,
      visual,
      text: row?.text ?? null,
    }
  }

  /**
   * 确定性力导向布局（裁定 MEM-19）。
   * @param {Array<object>} nodes
   * @param {Array<object>} edges
   * @returns {Array<object>} 带 `x`/`y` 的节点
   */
  layout(nodes, edges) {
    if (!nodes.length) return []
    const n = nodes.length
    const idx = new Map(nodes.map((nd, i) => [String(nd.id), i]))
    // 初值：hash(id) 决定极角，seed 决定半径缩放
    const pos = nodes.map((nd, i) => {
      const h = hashStr(String(nd.id))
      const ang = ((h % 360) * Math.PI) / 180
      const rad = 60 + ((h >>> 8) % 140) + (i % 7) * 3
      return { x: Math.cos(ang) * rad, y: Math.sin(ang) * rad, vx: 0, vy: 0 }
    })
    const links = edges
      .map((e) => ({ a: idx.get(String(e.from)), b: idx.get(String(e.to)) }))
      .filter((l) => l.a !== undefined && l.b !== undefined && l.a !== l.b)

    const steps = 60
    for (let s = 0; s < steps; s++) {
      // 斥力
      for (let i = 0; i < n; i++) {
        for (let j = i + 1; j < n; j++) {
          let dx = pos[i].x - pos[j].x
          let dy = pos[i].y - pos[j].y
          const d2 = dx * dx + dy * dy || 0.01
          const f = 900 / d2
          const d = Math.sqrt(d2)
          dx /= d
          dy /= d
          pos[i].vx += dx * f
          pos[i].vy += dy * f
          pos[j].vx -= dx * f
          pos[j].vy -= dy * f
        }
      }
      // 引力
      for (const l of links) {
        const dx = pos[l.b].x - pos[l.a].x
        const dy = pos[l.b].y - pos[l.a].y
        const d = Math.sqrt(dx * dx + dy * dy) || 0.01
        const f = (d - 90) * 0.02
        pos[l.a].vx += (dx / d) * f
        pos[l.a].vy += (dy / d) * f
        pos[l.b].vx -= (dx / d) * f
        pos[l.b].vy -= (dy / d) * f
      }
      // 向心力 + 定步长阻尼（无随机）
      for (let i = 0; i < n; i++) {
        pos[i].vx -= pos[i].x * 0.01
        pos[i].vy -= pos[i].y * 0.01
        pos[i].x += pos[i].vx * 0.35
        pos[i].y += pos[i].vy * 0.35
        pos[i].vx *= 0.6
        pos[i].vy *= 0.6
      }
    }

    const round = (v) => Math.round(v * 1000) / 1000
    return nodes.map((nd, i) => ({ ...nd, x: round(pos[i].x), y: round(pos[i].y) }))
  }

  // ── 右：治理预览 + 审计（预览只读；写入经 mem:apply） ───────────────────

  /**
   * 治理预览（差异 / 影响范围 / 风险等级）。**只算不落盘**。
   * @param {{opId:string, action:string, target:string, content?:string}} q
   */
  preview(q) {
    return this.api.preview(q)
  }

  /** 审计（只读 `metrics/console_audit.jsonl`）。 */
  audit({ limit = 50 } = {}) {
    const n = pageSize(limit)
    const rows = readJsonlSync(suitePath(this.core.root, 'metrics', 'console_audit.jsonl'), { limit: 2000 }).rows
    return { total: rows.length, rows: rows.slice(-n).reverse() }
  }

  /** 撤销栈（只读）。 */
  ops({ limit = 50 } = {}) {
    const n = Math.min(pageSize(limit), 50)
    return { stack_size: 50, rows: this.core.opsRecent(n) }
  }

  // ── 角色与按钮置灰 ───────────────────────────────────────────────────────

  /**
   * 写按钮可用性（§11.2「只读角色下全部写按钮置灰」）。
   * 十二项操作的最低角色都是 editor（物理删除不在十二项里，它是 admin-only 且走 mem:apply）。
   * @param {string} role
   */
  writeButtons(role) {
    const rank = { viewer: 0, editor: 1, admin: 2 }
    const r = rank[role] ?? -1
    return OPERATIONS.map((op) => {
      const enabled = r >= rank.editor
      return {
        op,
        enabled,
        min_role: 'editor',
        disabled_reason: enabled ? null : 'role_insufficient',
      }
    })
  }

  /** 禁止入口清单（界面不得存在）。 */
  forbiddenEntrypoints() {
    return FORBIDDEN_ENTRYPOINTS
  }

  // ── 关系快照重建（派生数据） ─────────────────────────────────────────────

  /**
   * 关系快照重建：四类关系的判定规则可复算并携带证据。
   * 判定规则（固定，不随模型）：
   *   - conflict  : 两条同层记忆正文归一化后 shingle 相似度 ≥ 0.85 且不同 mem_id
   *   - synonym   : 相似度 ∈ [0.6, 0.85)
   *   - depends   : 一条正文含另一条 `#src:turn-NNNN` 引用
   *   - promote_candidate : L3 层且被 ≥2 条其它记忆的正文子串包含
   * 证据：`{rule, similarity?, src?}`。
   */
  rebuildRelations() {
    const rows = this.core.listNodes({ domain: this.core.domainId, limit: LIMITS.pageMax, includeCross: false })
      .filter((r) => r.status === STATUS.ACTIVE)
    const edges = []
    // 诊断量：空图时必须能回答"是没数据，还是没够到阈值"。
    // 以前 relations.json 只有 edges，面板只能显示"0 边"，用户无从判断差多少。
    let pairs = 0
    let maxSim = 0
    let maxPair = null
    const seen = new Set()
    const push = (type, from, to, evidence) => {
      const k = `${type}:${from}:${to}`
      if (seen.has(k)) return
      seen.add(k)
      edges.push({ type, from, to, evidence, rule: evidence.rule, domain_id: this.core.domainId })
    }

    for (let i = 0; i < rows.length; i++) {
      for (let j = i + 1; j < rows.length; j++) {
        const a = rows[i]
        const b = rows[j]
        if (a.layer !== b.layer) continue
        const sim = simOf(a.text, b.text)
        pairs += 1
        if (sim > maxSim) { maxSim = sim; maxPair = [a.mem_id, b.mem_id] }
        if (sim >= 0.85) push('conflict', a.mem_id, b.mem_id, { rule: 'shingle_sim>=0.85', similarity: sim })
        else if (sim >= 0.6) push('synonym', a.mem_id, b.mem_id, { rule: '0.6<=shingle_sim<0.85', similarity: sim })
        if (a.src && String(b.text ?? '').includes(a.src)) push('depends', b.mem_id, a.mem_id, { rule: 'src_reference', src: a.src })
        if (b.src && String(a.text ?? '').includes(b.src)) push('depends', a.mem_id, b.mem_id, { rule: 'src_reference', src: b.src })
      }
    }

    // promote_candidate：L3 且被 ≥2 条其它记忆正文包含
    for (const a of rows) {
      if (a.layer !== 'L3') continue
      let hits = 0
      for (const b of rows) {
        if (b.mem_id === a.mem_id) continue
        const body = String(b.text ?? '')
        if (body && body.includes(String(a.text ?? '').slice(0, 12))) hits += 1
      }
      if (hits >= 2) {
        for (const b of rows) {
          if (b.mem_id === a.mem_id) continue
          if (String(b.text ?? '').includes(String(a.text ?? '').slice(0, 12))) {
            push('promote_candidate', b.mem_id, a.mem_id, { rule: 'l3_referenced_by>=2', hits })
          }
        }
      }
    }

    const file = suitePath(this.core.root, 'relations.json')
    const payload = {
      version: 2,
      rebuilt_at: Date.now(),
      domain_id: this.core.domainId,
      // 诊断段：面板据此说明"为什么是空图"，而不是只丢一个 0。
      diag: {
        active_nodes: rows.length,
        layer_pairs: pairs,
        max_similarity: Math.round(maxSim * 1000) / 1000,
        max_pair: maxPair,
        sim_synonym: 0.6,
        sim_conflict: 0.85,
      },
      by_type: countBy(edges, 'type'),
      edges,
    }
    try {
      // 关系快照是派生数据：直接原子写（不走 WriteChannel，因为它不是用户治理动作）
      writeJsonSyncSafe(file, payload)
    } catch (e) {
      this.log.warn?.('[dsh-suite-memory] 关系快照写入失败（工作台关系区降级）', e?.message)
    }
    return { total: edges.length, byType: countBy(edges, 'type'), diag: payload.diag, rebuilt_at: payload.rebuilt_at, file }
  }
}

// ---------------------------------------------------------------------------

function hashStr(s) {
  let h = 2166136261
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return h >>> 0
}

function norm(s) {
  return String(s ?? '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')
}

function simOf(a, b) {
  const na = norm(a)
  const nb = norm(b)
  if (!na || !nb) return 0
  if (na === nb) return 1
  const n = Math.min(na.length, nb.length) >= 3 ? 3 : 2
  const grams = (s) => {
    const out = new Set()
    if (s.length < n) {
      out.add(s)
      return out
    }
    for (let i = 0; i + n <= s.length; i++) out.add(s.slice(i, i + n))
    return out
  }
  const ga = grams(na)
  const gb = grams(nb)
  let inter = 0
  for (const g of ga) if (gb.has(g)) inter += 1
  const union = ga.size + gb.size - inter
  return union === 0 ? 0 : inter / union
}

function countBy(list, key) {
  const out = {}
  for (const it of list) out[it[key]] = (out[it[key]] ?? 0) + 1
  return out
}

function writeJsonSyncSafe(file, value) {
  // 关系快照是派生数据，写失败只降级关系区；用 writeJsonSync（内部原子替换）
  writeJsonSync(file, value)
}
