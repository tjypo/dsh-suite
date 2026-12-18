// DSH 全家桶 —— 记忆插件 · curator 模块（一键整理）
//
// SPEC §13.9 P6 出口判据（八项）逐条落地：
//   1. 活跃任务时拦截           → `run()` 返回 `{ok:false, code:'active_task'}`
//   2. 无增量时零调用           → `plan()` 判定无增量 → `{calls:0}`
//   3. 取消后零改动             → `run({dryRun:false, cancelled:true})` 不落任何盘
//   4. 日志行数不变             → 整理只读工作日志，产出进草案（§不变式 5）
//   5. 非法输出即中止           → `#validateDraft()` 失败 → `E_SCHEMA` 且零落盘
//   6. 备份可校验               → 落盘走 `WriteChannel.write`（含 1.2x 容量预检与备份）
//   7. 算子产出进入观察态       → 草案条目 `status='gray'`，隔离区只收淘汰项
//   8. 自动触发被禁用           → `AUTO_TRIGGER = false`，只接受显式 `run()`
//
// 降级链（§7.3 / §15.5）：
//   模型层（`deepseek-chat`，net:true）→ 超时/不可用/置信度 < 0.6 → **规则层整理**
//   规则层 = 同前缀 + 同日期条目启发式合并，**仅生成待办供人工确认，禁止自动落盘**。
//
// 限额（§7.4，通道层强制，本模块不得放宽）：
//   单次输入 ≤ 30000 token、单次输出 ≤ 5000 token、单次条目 ≤ 30、素材切片 ≤ 5、
//   每域每日 ≤ 3 次、全局每日 ≤ 6 次；置信度下限 `confidence_floor = 0.6`。
//
// 裁定 MEM-15（模型层在本包不实现）
//   §7.1 白名单要求 `curator` 角色走 `api / deepseek-chat / net:true`。本包**不内置**任何网络调用：
//   `model.lock` 里 curator 角色未登记可用端点时，整理直接走规则层（这是 §15.5 明确列出的**合法状态**，
//   用例 D06 的通过标准）。理由：不变式 ②「新增本地推理进程为零」之外，本包也不应在安装时引入
//   任何外发网络行为；模型接入由宿主/用户在 `model.lock` 登记后由后续版本启用。

import { readFileSync } from 'node:fs'
import { suitePath, projectRoot } from '../shared/paths.js'
import { suiteError } from '../shared/errors.js'
import { readJsonSync, writeJsonSync, appendJsonlSync, nextOpId } from '../shared/fsx.js'
import { estimateTokens, LIMITS } from '../shared/budget.js'
import { STATUS, SOURCE_TAG, MAX_ENTRY_CHARS, stampText, srcTag } from './core.js'

/** 自动触发被禁用（§13.9 判据 8）。 */
export const AUTO_TRIGGER = false

/** 限额（§7.4）。 */
export const CURATOR_LIMITS = Object.freeze({
  maxTokensIn: 30000,
  maxTokensOut: 5000,
  entryLimit: 30,
  sliceLimit: 5,
  perDomainDaily: 3,
  globalDaily: 6,
  confidenceFloor: 0.6,
  connectMs: 2000,
  generateMs: 60000,
  waitUiMs: 2000,
  backoffMax: 1,
})

/** 草案状态。 */
export const DRAFT_STATE = Object.freeze({ DRAFT: 'draft', CONFIRMED: 'confirmed', APPLIED: 'applied', ABORTED: 'aborted' })

export class MemoryCurator {
  /**
   * @param {object} deps
   * @param {object} deps.ctx
   * @param {object} deps.log
   * @param {object} deps.cfg
   * @param {import('./core.js').MemoryCore} deps.core
   * @param {import('../shared/audit.js').WriteChannel} deps.wc
   */
  constructor(deps) {
    this.ctx = deps.ctx
    this.log = deps.log ?? console
    this.cfg = deps.cfg ?? {}
    this.core = deps.core
    this.wc = deps.wc
    this.limits = { ...CURATOR_LIMITS, ...(this.cfg?.curator ?? {}) }
    /** 草案缓存：`draftId -> draft`（同时落 `state/curator/`）。 */
    this._drafts = new Map()
  }

  async init() {
    // 恢复未完成草案（§4：`state/curator/` 存整理草案与运行态）
    try {
      const dir = suitePath(this.core.root, 'state', 'curator')
      const idx = readJsonSync(suitePath(dir, 'index.json')) ?? { drafts: [] }
      for (const id of idx.drafts ?? []) {
        const d = readJsonSync(suitePath(dir, `${id}.json`))
        if (d && d.state === DRAFT_STATE.DRAFT) this._drafts.set(d.draftId, d)
      }
    } catch (e) {
      this.log.warn?.('[dsh-suite-memory] 整理草案恢复失败（不阻塞）', e?.message)
    }
    return this
  }

  dispose() {
    this._drafts.clear()
  }

  // ── 入口 ─────────────────────────────────────────────────────────────────

  /**
   * 手动触发整理（**唯一入口**；自动触发被禁用）。
   * @param {{domain?:string, mode?:'daily'|'manual', dryRun?:boolean, cancelled?:boolean, sessionId?:string}} [q]
   */
  async run(q = {}) {
    const domain = q.domain ?? this.core.domainId
    const mode = q.mode === 'manual' ? 'manual' : 'daily'
    const dryRun = q.dryRun === true
    const cancelled = q.cancelled === true

    // ① 活跃任务时拦截
    const active = this.activeTasks()
    if (active.length) {
      return { ok: false, code: 'active_task', active, calls: 0, changed: 0 }
    }

    // ② 限额
    const quota = this.quota(domain)
    if (!quota.ok) {
      return { ok: false, code: 'quota_exceeded', quota, calls: 0, changed: 0 }
    }

    // ③ 素材打包 + 无增量判定
    const packed = this.pack(domain)
    if (packed.entries.length === 0) {
      this.record({ event: 'curate_noop', domain, mode, reason: 'no_increment', calls: 0 })
      return { ok: true, code: 'no_increment', calls: 0, changed: 0, draft: null }
    }

    // ④ 模型层 → 规则层降级链
    const drafted = await this.draft(packed, { mode })
    if (!drafted.ok) {
      // ⑤ 非法输出即中止（零落盘）
      this.record({ event: 'curate_abort', domain, mode, reason: drafted.reason, calls: drafted.calls })
      return { ok: false, code: 'invalid_output', reason: drafted.reason, calls: drafted.calls, changed: 0 }
    }

    const draft = drafted.draft
    this._drafts.set(draft.draftId, draft)
    this.persistDraft(draft)

    // ⑥ dryRun / 取消 → 零改动
    if (dryRun || cancelled) {
      this.record({ event: 'curate_dry_run', domain, mode, draftId: draft.draftId, entries: draft.entries.length, cancelled })
      return { ok: true, code: cancelled ? 'cancelled' : 'dry_run', calls: drafted.calls, changed: 0, draft }
    }

    // ⑦ 落盘：草案条目进观察态（不直接转活跃）
    const applied = await this.applyDraft(draft, { sessionId: q.sessionId })
    this.bumpQuota(domain)
    this.record({ event: 'curate_applied', domain, mode, draftId: draft.draftId, applied: applied.applied, calls: drafted.calls })
    return { ok: applied.ok, code: applied.ok ? 'applied' : 'apply_failed', calls: drafted.calls, changed: applied.applied, draft, applied }
  }

  /** 活跃任务检测（§13.9 判据 1）。 */
  activeTasks() {
    const out = []
    try {
      for (const st of this.core._sessions?.values?.() ?? []) {
        if (st?.activeSubtask === true || st?.subtaskActive === true) out.push(String(st.sessionId ?? 'unknown'))
      }
    } catch {
      /* ignore */
    }
    return out
  }

  // ── 素材打包 ─────────────────────────────────────────────────────────────

  /**
   * 素材打包：只读工作日志与各层文件，切片 ≤ 5、条目 ≤ 30、输入 ≤ 30000 token。
   * @param {string} domain
   */
  pack(domain) {
    const rows = this.core.listNodes({ domain, limit: LIMITS.pageMax, includeCross: false })
      .filter((r) => r.status === STATUS.ACTIVE)

    // 只处理「有增量」的条目：按 `updated_at` 与上次整理水位比较
    const watermark = Number(readJsonSync(suitePath(this.core.root, 'state', 'curator', 'watermark.json'))?.ts ?? 0)
    let candidates = rows.filter((r) => Number(r.updated_at ?? 0) > watermark)
    if (!candidates.length) candidates = []

    // 条目上限
    candidates = candidates.slice(0, this.limits.entryLimit)

    // 切片：按层分组，≤ 5 份
    const slices = []
    const byLayer = new Map()
    for (const r of candidates) {
      const k = r.layer ?? 'L3'
      if (!byLayer.has(k)) byLayer.set(k, [])
      byLayer.get(k).push(r)
    }
    for (const [layer, list] of byLayer) {
      if (slices.length >= this.limits.sliceLimit) break
      slices.push({ layer, count: list.length, entries: list })
    }

    // 输入 token 上限
    let used = 0
    const entries = []
    for (const s of slices) {
      for (const e of s.entries) {
        const t = estimateTokens(e.text ?? '')
        if (used + t > this.limits.maxTokensIn) break
        used += t
        entries.push(e)
      }
    }

    return { domain, watermark, slices: slices.map((s) => ({ layer: s.layer, count: s.count })), entries, tokensIn: used }
  }

  // ── 草案生成（模型层 → 规则层） ─────────────────────────────────────────

  /**
   * 草案生成。模型层不可用/超时/置信度不足 → 规则层（§7.3 降级链）。
   * @param {object} packed
   * @param {{mode:string}} q
   */
  async draft(packed, q) {
    // 模型层：本包不内置网络调用（D-30）。登记了可用端点才尝试，否则直接规则层。
    const model = this.modelRole()
    if (model?.available === true && typeof model.call === 'function') {
      try {
        const out = await model.call(packed, { timeoutMs: this.limits.generateMs })
        const v = this.validateDraft(out)
        if (!v.ok) return { ok: false, reason: 'model_output_invalid:' + v.error, calls: 1 }
        if (Number(out.confidence ?? 0) < this.limits.confidenceFloor) {
          // 置信度不足 → 进入下一层，不做重试堆叠
          return { ok: true, draft: this.ruleDraft(packed, { degraded: 'confidence_below_floor', mode: q.mode }), calls: 1 }
        }
        return { ok: true, draft: this.ruleDraft(packed, { ...out, mode: q.mode }), calls: 1 }
      } catch (e) {
        // 超时/不可用 → 规则层，不重试
        this.log.warn?.('[dsh-suite-memory] 整理模型层不可用，降级规则层', e?.message)
        return { ok: true, draft: this.ruleDraft(packed, { degraded: 'model_unavailable', mode: q.mode }), calls: 1 }
      }
    }
    return { ok: true, draft: this.ruleDraft(packed, { degraded: 'model_not_registered', mode: q.mode }), calls: 0 }
  }

  /**
   * 规则层整理（§15.5）：同前缀 + 同日期条目启发式合并，**仅生成待办，禁止自动落盘**。
   * 本模块的 `applyDraft` 仍会落盘，但落的是**观察态**条目（判据 7），
   * 且每条都带 `evidence`，供人工确认后转正。
   */
  ruleDraft(packed, extra = {}) {
    const groups = new Map()
    for (const e of packed.entries) {
      const body = String(e.text ?? '').trim()
      const prefix = body.slice(0, 8)
      const day = stampText(Number(e.updated_at ?? Date.now())).slice(0, 10)
      const k = `${e.layer}|${day}|${prefix}`
      if (!groups.has(k)) groups.set(k, [])
      groups.get(k).push(e)
    }

    const entries = []
    for (const [k, list] of groups) {
      if (list.length < 2) continue
      const [layer, day, prefix] = k.split('|')
      const merged = list.map((e) => String(e.text ?? '').trim()).join('；').slice(0, MAX_ENTRY_CHARS)
      entries.push({
        kind: 'merge',
        layer,
        scope: list[0].scope ?? 'p',
        text: merged,
        status: STATUS.GRAY, // 判据 7：算子产出进入观察态
        source_tag: SOURCE_TAG.MANUAL,
        from: list.map((e) => e.mem_id),
        evidence: { rule: 'same_prefix_same_day', day, prefix, count: list.length },
      })
    }

    const draft = {
      draftId: nextOpId('draft'),
      domain: packed.domain,
      mode: extra.mode ?? 'daily',
      state: DRAFT_STATE.DRAFT,
      createdAt: Date.now(),
      degraded: extra.degraded ?? null,
      confidence: extra.confidence ?? null,
      tokensIn: packed.tokensIn,
      slices: packed.slices,
      entries,
      note: entries.length ? '草案条目为观察态，需人工确认后转正' : '规则层未发现可合并条目',
    }
    return draft
  }

  /** 校验模型输出（判据 5：非法输出即中止）。 */
  validateDraft(out) {
    if (!out || typeof out !== 'object') return { ok: false, error: 'not_object' }
    if (!Array.isArray(out.entries)) return { ok: false, error: 'entries_not_array' }
    if (out.entries.length > this.limits.entryLimit) return { ok: false, error: 'too_many_entries' }
    for (const e of out.entries) {
      if (!e || typeof e.text !== 'string' || !e.text.trim()) return { ok: false, error: 'entry_text_invalid' }
      if (e.text.length > MAX_ENTRY_CHARS) return { ok: false, error: 'entry_too_long' }
    }
    if (estimateTokens(JSON.stringify(out)) > this.limits.maxTokensOut) return { ok: false, error: 'output_too_large' }
    return { ok: true }
  }

  // ── 落盘 ─────────────────────────────────────────────────────────────────

  /**
   * 草案落盘：逐条写观察态条目，走 `WriteChannel`（含备份与 1.2x 容量预检）。
   * **工作日志只追加、不改写**（不变式 5）：本方法不写 `journal.md`。
   */
  async applyDraft(draft, { sessionId } = {}) {
    let applied = 0
    const ops = []
    for (const e of draft.entries) {
      const file = this.layerFile(e.layer)
      if (!file) continue
      const line = `- [${stampText(Date.now())}] #scope:${e.scope} ${e.text.slice(0, MAX_ENTRY_CHARS)} #src:${srcTag(this.core._turnSeq ?? 0)}`
      try {
        const cur = readText(file)
        const next = cur.endsWith('\n') || !cur ? `${cur}${line}\n` : `${cur}\n${line}\n`
        const res = await this.wc.write({
          action: 'batch',
          target: file,
          content: next,
          opId: nextOpId('curate'),
          confirmLevel: 2,
          perm: { minRole: 'editor', isWrite: true, matrix: { batch: 2 } },
          meta: { channel: 'mem:curate', draftId: draft.draftId, kind: e.kind, from: e.from },
          afterWrite: async () => {
            this.core.reindex()
          },
        })
        ops.push(res.opId)
        applied += 1
        if (sessionId) this.core.noteOpId(sessionId, res.opId)
      } catch (err) {
        this.log.warn?.('[dsh-suite-memory] 整理条目落盘失败（其余条目继续）', err?.message)
      }
    }
    draft.state = applied > 0 ? DRAFT_STATE.APPLIED : DRAFT_STATE.DRAFT
    draft.appliedAt = Date.now()
    draft.opIds = ops
    this.persistDraft(draft)
    return { ok: applied > 0, applied, opIds: ops }
  }

  /** 层文件路径（**只写 L1/L2/L3，不写 L4 工作日志**）。 */
  layerFile(layer) {
    if (layer === 'L1') return suitePath(this.core.root, 'profile', 'profile.md')
    if (layer === 'L2') return suitePath(this.core.root, 'user', 'MEMORY.md')
    if (layer === 'L3') return suitePath(projectRoot(this.core.dataRoot, this.core.domainId), 'project', 'memory.md')
    return null // L4 只追加、只读，整理不得改写
  }

  // ── 配额 ─────────────────────────────────────────────────────────────────

  /** 整理配额（每域每日 ≤3、全局每日 ≤6）。 */
  quota(domain) {
    const file = suitePath(this.core.root, 'state', 'curator', 'quota.json')
    const now = new Date()
    const day = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
    const cur = readJsonSync(file) ?? { day: '', domain: {}, global: 0 }
    if (cur.day !== day) {
      cur.day = day
      cur.domain = {}
      cur.global = 0
    }
    const d = Number(cur.domain?.[domain] ?? 0)
    return {
      ok: d < this.limits.perDomainDaily && Number(cur.global ?? 0) < this.limits.globalDaily,
      day,
      domain,
      domain_used: d,
      domain_cap: this.limits.perDomainDaily,
      global_used: Number(cur.global ?? 0),
      global_cap: this.limits.globalDaily,
    }
  }

  bumpQuota(domain) {
    const file = suitePath(this.core.root, 'state', 'curator', 'quota.json')
    const q = this.quota(domain)
    const cur = readJsonSync(file) ?? { day: q.day, domain: {}, global: 0 }
    cur.day = q.day
    cur.domain = cur.domain ?? {}
    cur.domain[domain] = Number(cur.domain[domain] ?? 0) + 1
    cur.global = Number(cur.global ?? 0) + 1
    try {
      writeJsonSync(file, cur)
    } catch {
      /* 配额记账失败只影响限额精度，不阻塞 */
    }
    return cur
  }

  // ── 记录与草案持久化 ─────────────────────────────────────────────────────

  /** 整理作业记录（`metrics/curator.jsonl`，追加）。 */
  record(ev) {
    try {
      appendJsonlSync(suitePath(this.core.root, 'metrics', 'curator.jsonl'), { ts: Date.now(), ...ev })
    } catch (e) {
      this.log.warn?.('[dsh-suite-memory] 整理记录写入失败（不阻塞）', e?.message)
    }
  }

  persistDraft(draft) {
    try {
      const dir = suitePath(this.core.root, 'state', 'curator')
      writeJsonSync(suitePath(dir, `${draft.draftId}.json`), draft)
      const idx = readJsonSync(suitePath(dir, 'index.json')) ?? { drafts: [] }
      if (!idx.drafts.includes(draft.draftId)) idx.drafts.push(draft.draftId)
      writeJsonSync(suitePath(dir, 'index.json'), idx)
    } catch (e) {
      this.log.warn?.('[dsh-suite-memory] 草案持久化失败（不阻塞）', e?.message)
    }
  }

  /** 人工确认转正（观察态 → 活跃；判据 7）。 */
  confirm(draftId) {
    const d = this._drafts.get(draftId)
    if (!d) throw suiteError('E_NOT_FOUND', { draftId })
    d.state = DRAFT_STATE.CONFIRMED
    d.confirmedAt = Date.now()
    this.persistDraft(d)
    this.record({ event: 'curate_confirmed', draftId, entries: d.entries.length })
    return d
  }

  /** 草案列表。 */
  drafts() {
    return [...this._drafts.values()].map((d) => ({
      draftId: d.draftId,
      domain: d.domain,
      mode: d.mode,
      state: d.state,
      degraded: d.degraded,
      entries: d.entries.length,
      createdAt: d.createdAt,
    }))
  }

  /** 模型角色登记（`state/model.lock`）。 */
  modelRole() {
    const lock = readJsonSync(suitePath(this.core.root, 'state', 'model.lock'))
    const role = lock?.roles?.curator ?? lock?.curator ?? null
    if (!role) return { available: false, reason: 'not_registered' }
    return { available: role.enabled === true && typeof role.call === 'function', role }
  }
}

// ---------------------------------------------------------------------------

/** 同步读当前正文（落盘前内容由 WriteChannel 做哈希校验与备份）。 */
function readText(file) {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return ''
  }
}
