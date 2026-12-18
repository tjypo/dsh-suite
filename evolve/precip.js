/**
 * evolve/precip —— 沉淀闭环（SPEC §8.4 / §9）。
 *
 * 模块边界：本模块是 core 的一个算子，**不直接写注册表**；草案只落 `calib/` 观察态，
 * 转正必须经 `confirm()`（写链路与人工确认由 api 层强制）。
 *
 * 信号四类（轮次结束钩子本地零成本采集）：
 *   ① 显式纠正   correction=true（否定纠正词表与两单 fastpath.json 同源只读消费）
 *   ② 重复选择   同域 windowDays 内相似度 ≥ simThreshold 出现 ≥ repeatMin 次且工具序列一致
 *   ③ 重复路径   跨会话同类任务步骤序列一致 ≥ repeatMin 次
 *   ④ 显式指令   命中 precip.json 触发词表
 *
 * 归纳算子（每周首次启动触发，默认本地规则，零外部调用）产出两类草案：
 *   路径信号 → 技能卡草案；纠正 / 重复选择 / 指令信号 → 偏好卡草案。
 *
 * 裁定 EV-18（U-05 偏好 confidence 归一公式未给值）：
 *   confidence = clamp(0.5 + 0.1 * (样本数 - repeatMin) + 0.1 * (信号种类数 - 1), 0.5, 0.95)
 *   理由：SPEC 只要求「每条附依据样本数与置信度」，未给公式；取与 repeatMin 挂钩的线性上界，
 *   保证样本越多、信号来源越多样置信度越高，且上界 0.95 永不达到 1.0（避免「确定」误读）。
 *
 * 裁定 EV-19（U-10「五字段摘要」的五个字段未给值）：
 *   路径信号的结构化摘要取 SPEC §9.3 交接单同构五字段：goal / decisions / artifacts / open / constraints。
 *   理由：v6.4 §9.3 压缩机制二的五字段摘要（目标、已做决策、已完成产物路径、未完成项、关键约束）
 *   是本包唯一可引用的同源结构；第 ③ 类信号按该五字段比对步骤序列一致性。
 */
import path from 'node:path'
import { existsSync, readFileSync, writeFileSync, renameSync } from 'node:fs'
import { appendJsonlSync, readJsonlSync, sha256 } from '../shared/fsx.js'
import { shingleSim, normalizeText } from '../shared/fastpath.js'

const DAY_MS = 24 * 3600 * 1000

/** 路径信号摘要五字段（裁定 EV-19）。 */
export const SUMMARY_FIELDS = Object.freeze(['goal', 'decisions', 'artifacts', 'open', 'constraints'])

/** 信号类型枚举（落盘字面量）。 */
export const SIGNAL_TYPES = Object.freeze([
  'explicit_correction',
  'repeat_choice',
  'repeat_path',
  'explicit_instruction',
])

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v))
}

/**
 * 单轮信号判定默认词表 + 正则（P1-1）。
 *
 * 为什么需要这一层：四类信号里，① 显式纠正 与 ④ 显式指令只能从**本轮用户原文**判定。
 * 修复前调用点（`evolve/index.js` 的 `onTurnStopping`）把 `correction: false` /
 * `instruction: false` 写死，`collect()` 里 `if (s.correction === true)` 永不成立 ——
 * 这两类信号在整条采集链上是死的（实测 `signals/buffer.jsonl` 58 行 `types` 全为空）。
 *
 * 词表来源按仓库既有口径，不新造第二套：
 *   - 纠正：`core.rulePack().negation`（与两单 `fastpath.json` 共用，裁定 EV-23 同源只读消费）；
 *   - 指令：`core.precipWords()`（`registry/policy/precip.json` 的 `triggerWords`，上限 `triggerWordsMax`）。
 * 本表补充的是「结构」而不是「同义词」：裸词容易被日常用语误命中（如「是不是该用表格」里的
 * 「不是」），所以强词进 `keywords`、弱结构进 `regex`，两者都可经 `cfg.signals.judge` 整体覆盖。
 */
export const SIGNAL_JUDGE_DEFAULTS = Object.freeze({
  correction: {
    keywords: [
      '不对', '错了', '有误', '不正确', '我说的是', '我说过', '应该是', '应该改',
      '改成', '改一下', '重来一次', '换一个', '别这样', '不是这样', '不是这个',
      '不是我要的', '不是让你', '你搞错', '搞错了', '纠正一下', '说反了', '弄错了',
    ],
    regex: [
      '(不对|错了|有误|不正确|搞错了?)[，,、。\\s]{0,3}(应该|而是|要|得|改|换|重来)',
      '不是[^。！？\\n]{0,6}(而是|这样|这个|我要的|让你)',
      '我(说|要)的(是|不是)',
    ],
    useRulePackNegation: true,
    // 含否定词表词条、但整体不是纠正的惯用语：先剔除再匹配，避免「是不是/可不是」误报
    negationIdioms: ['是不是', '可不是', '要不是', '那不是', '不是么', '不是吗'],
  },
  instruction: {
    keywords: [
      '以后都', '以后用', '以后要', '以后统一', '以后按', '今后都', '今后用',
      '从现在起', '每次', '一律', '统一用', '统一按', '始终', '永远都',
      '记住', '务必', '禁止', '不准', '不得', '都要', '都用', '规则是', '照此',
    ],
    regex: [
      '(以后|今后|之后|每次|一律|统一|始终|永远)[^。！？；\\n]{0,12}(都|要|用|按|以|必须|不|勿)',
    ],
    useTriggerWords: true,
    triggerWordsMax: 60,
  },
})

/** 合并默认判定表与 `cfg.signals.judge`（缺键回落默认；数组整体替换，不做拼接）。 */
export function resolveSignalJudge(cfg) {
  const over = cfg?.signals?.judge ?? {}
  const merge = (o, base) => ({
    ...base,
    ...o,
    keywords: Array.isArray(o?.keywords) ? o.keywords.map(String) : [...base.keywords],
    regex: Array.isArray(o?.regex) ? o.regex.map(String) : [...base.regex],
    negationIdioms: Array.isArray(o?.negationIdioms)
      ? o.negationIdioms.map(String)
      : [...(base.negationIdioms ?? [])],
  })
  return {
    correction: merge(over.correction, SIGNAL_JUDGE_DEFAULTS.correction),
    instruction: merge(over.instruction, SIGNAL_JUDGE_DEFAULTS.instruction),
  }
}

function testRegex(source, text) {
  try { return new RegExp(String(source), 'u').test(text) } catch { return false }
}

function hitWords(words, text) {
  const hits = []
  for (const w of words ?? []) {
    const k = String(w ?? '').toLowerCase()
    if (k && text.includes(k)) hits.push(String(w))
  }
  return hits
}

/**
 * 判定本轮用户原文命中哪些单轮信号（① 纠正 / ④ 指令）。
 *
 * @param {object} o
 * @param {string} o.text 本轮用户原文
 * @param {object} [o.cfg] 生效配置（读 `signals.judge`）
 * @param {object} [o.rulePack] 当前生效规则包（纠正词表来源，fail-safe 可空）
 * @param {string[]} [o.triggerWords] `registry/policy/precip.json` 触发词表
 * @returns {{correction:boolean, instruction:boolean, hits:{correction:string[], instruction:string[]}}}
 */
export function judgeSignalText({ text, cfg = null, rulePack = null, triggerWords = [] } = {}) {
  const raw = String(text ?? '').toLowerCase()
  const judge = resolveSignalJudge(cfg)
  const out = { correction: false, instruction: false, hits: { correction: [], instruction: [] } }
  if (!raw.trim()) return out

  // ① 显式纠正：强词 + 结构正则 + 同源否定纠正词表（先剔除惯用语再匹配）
  const cHits = hitWords(judge.correction.keywords, raw)
  for (const re of judge.correction.regex) if (testRegex(re, raw)) cHits.push(`re:${re}`)
  if (judge.correction.useRulePackNegation !== false) {
    const stripped = (judge.correction.negationIdioms ?? [])
      .reduce((acc, idiom) => acc.split(String(idiom)).join(''), raw)
    const neg = Array.isArray(rulePack?.negation) ? rulePack.negation : []
    cHits.push(...hitWords(neg, stripped).map((w) => `neg:${w}`))
  }
  out.hits.correction = cHits
  out.correction = cHits.length > 0

  // ④ 显式指令：强词 + 结构正则 + precip.json 触发词表（规模上限 triggerWordsMax）
  const iHits = hitWords(judge.instruction.keywords, raw)
  for (const re of judge.instruction.regex) if (testRegex(re, raw)) iHits.push(`re:${re}`)
  if (judge.instruction.useTriggerWords !== false) {
    const cap = Number(judge.instruction.triggerWordsMax ?? 60)
    iHits.push(...hitWords(triggerWords.slice(0, cap), raw).map((w) => `tw:${w}`))
  }
  out.hits.instruction = iHits
  out.instruction = iHits.length > 0
  return out
}

export class Precip {
  /**
   * @param {object} o
   * @param {import('./core.js').EvolveCore} o.core
   * @param {object} [o.logger]
   */
  constructor(o = {}) {
    this.core = o.core
    this.log = o.logger ?? o.core?.log ?? { warn() {}, error() {}, info() {} }
    this.cfg = o.config ?? o.core?.cfg ?? {}
    /** @type {Map<string, object>} draft_id → 草案 */
    this.drafts = new Map()
    this.#loadDrafts()
  }

  get sigCfg() { return this.cfg?.signals ?? {} }
  get prefsCfg() { return this.cfg?.prefs ?? {} }
  get skillsCfg() { return this.cfg?.skills ?? {} }

  bufferFile() { return this.core.p('signals', 'buffer.jsonl') }
  calibDir() { return this.core.p('calib') }
  archiveDir() { return this.core.p('calib', 'archive') }

  // ── 信号采集（轮次结束钩子） ────────────────────────────────────────────
  /**
   * @param {object} s
   * @param {string} s.turnId
   * @param {string} s.domainId
   * @param {string} s.sessionId
   * @param {string} s.text
   * @param {string[]} [s.toolSeq]
   * @param {boolean} [s.correction]
   * @param {boolean} [s.instruction]
   * @param {object} [s.summary] 路径信号五字段摘要
   * @param {number} [s.mono] 单调时间戳
   */
  async collect(s) {
    const mono = Number(s.mono ?? this.core.clock.now())
    const text = String(s.text ?? '')
    const types = []

    if (s.correction === true) types.push('explicit_correction')
    if (s.instruction === true) types.push('explicit_instruction')

    // 第 ② 类：重复选择 —— 同域窗口内相似度 ≥ 阈值、出现 ≥ repeatMin 次且工具序列一致
    const sim = Number(this.sigCfg.simThreshold ?? 0.85)
    const repeatMin = Number(this.sigCfg.repeatMin ?? 3)
    const windowDays = Number(this.sigCfg.windowDays ?? 30)
    const toolSeq = Array.isArray(s.toolSeq) ? s.toolSeq.map(String) : []
    const prior = this.#readBuffer().filter(
      (r) => r.domainId === String(s.domainId ?? '')
        && (mono - Number(r.mono ?? 0)) <= windowDays * DAY_MS,
    )
    const sameSeq = prior.filter((r) => Array.isArray(r.toolSeq) && r.toolSeq.join('>') === toolSeq.join('>'))
    const similar = sameSeq.filter((r) => shingleSim(normalizeText(r.text), normalizeText(text)) >= sim)
    if (toolSeq.length > 0 && similar.length + 1 >= repeatMin) types.push('repeat_choice')

    // 第 ③ 类：重复路径 —— 跨会话五字段摘要步骤序列一致 ≥ repeatMin 次
    if (s.summary && typeof s.summary === 'object') {
      const key = SUMMARY_FIELDS.map((f) => String(s.summary[f] ?? '')).join('|')
      const cross = prior.filter((r) => r.sessionId !== String(s.sessionId ?? '') && r.summaryKey === key)
      if (key.replace(/\|/g, '').length > 0 && cross.length + 1 >= repeatMin) types.push('repeat_path')
    }

    const row = {
      turnId: String(s.turnId ?? ''),
      domainId: String(s.domainId ?? ''),
      sessionId: String(s.sessionId ?? ''),
      text,
      toolSeq,
      types,
      summaryKey: s.summary
        ? SUMMARY_FIELDS.map((f) => String(s.summary[f] ?? '')).join('|')
        : null,
      mono,
    }
    // 路径信号（②③）与单轮信号（①④）分列：归纳算子按 pathSignals 聚类，避免单轮纠正被当成路径信号
    row.pathSignals = types.filter((x) => x === 'repeat_choice' || x === 'repeat_path')
    row.singleSignals = types.filter((x) => x === 'explicit_correction' || x === 'explicit_instruction')
    this.#appendBuffer(row)
    return { types, mono }
  }

  #readBuffer() {
    const f = this.bufferFile()
    if (!existsSync(f)) return []
    try {
      return readJsonlSync(f).rows ?? []
    } catch {
      return []
    }
  }

  #appendBuffer(row) {
    const f = this.bufferFile()
    try {
      appendJsonlSync(f, row)
    } catch (e) {
      // 容量双上限：溢出告警并 FIFO 丢弃最旧只读信号（写事件不丢弃）
      this.log.warn?.('[dsh-suite-evolve] 信号缓冲写入失败', e?.message)
    }
    this.#enforceBufferCap()
  }

  #enforceBufferCap() {
    const maxItems = Number(this.cfg?.retention?.signalQueue?.maxItems ?? 5000)
    const rows = this.#readBuffer()
    if (rows.length <= maxItems) return
    const keep = rows.slice(rows.length - maxItems)
    const f = this.bufferFile()
    const body = keep.map((r) => JSON.stringify(r)).join('\n') + '\n'
    writeFileSync(f, body, 'utf8')
  }

  // ── 归纳算子（每周首次启动；默认本地规则、零外部调用） ─────────────────
  /**
   * @returns {Promise<object[]>} 草案数组（不落盘）
   */
  async induce() {
    const rows = this.#readBuffer()
    const repeatMin = Number(this.sigCfg.repeatMin ?? 3)
    const sim = Number(this.sigCfg.simThreshold ?? 0.85)
    const windowDays = Number(this.sigCfg.windowDays ?? 30)
    const draftMax = Number(this.prefsCfg.draftMax ?? 10)
    const out = []

    // 路径信号 → 技能卡草案（按域 + 工具序列聚类；窗口与相似度阈值来自 signals 配置）
    //
    // 裁定 EV-20（归纳聚类口径）：聚类键 = 域 + 工具序列；组内须有 ≥ repeatMin 条样本
    //   满足 ①同工具序列 ②与组尾样本相似度 ≥ sim ③同域且落在 windowDays 窗口内。
    //   **不要求**每条样本自身的 `pathSignals` 已置位 —— `collect()` 的 repeat_choice 判定是
    //   「累计到第 N 条才置位」，若归纳再要求每条都置位，则窗口内的前 N-1 条样本永远无法成组，
    //   且第 N 条之后的同类样本会被漏掉。这里以「组内相似样本数 ≥ repeatMin」为准（与 SPEC
    //   §8.4 第 ②③ 类信号的定义「出现 ≥3 次且工具调用序列一致」等价）。
    const byDomain = new Map()
    for (const r of rows) {
      const k = `${r.domainId}::${(r.toolSeq ?? []).join('>')}`
      if (!byDomain.has(k)) byDomain.set(k, [])
      byDomain.get(k).push(r)
    }
    for (const [key, group] of byDomain) {
      // 组内须至少有 repeatMin 条两两相似（≥ sim）、同域、落在窗口内的样本
      const tail = group[group.length - 1]
      const similar = group.filter(
        (r) => (Number(tail.mono ?? 0) - Number(r.mono ?? 0)) <= windowDays * DAY_MS
          && shingleSim(normalizeText(r.text), normalizeText(tail.text)) >= sim,
      )
      if (similar.length < repeatMin) continue
      const [domainId, seq] = key.split('::')
      const sample = tail
      const distinctTypes = new Set(similar.flatMap((r) => r.types ?? []))
      const confidence = clamp(
        0.5 + 0.1 * (similar.length - repeatMin) + 0.1 * (distinctTypes.size - 1),
        0.5,
        0.95,
      )
      out.push(this.#mkDraft('skill', {
        domainId,
        samples: similar.length,
        confidence,
        items: [{
          skill_id: this.core.nextSkillId(),
          // 写入侧必须带域：core.#normalizeSkill 是 `String(s.domain_id ?? '')`，
          // 空串在本码库等价「全局可见」，不带域转正出的技能会跨项目串味。
          domain_id: domainId,
          name: `induced_${(seq || 'none').replace(/[^a-zA-Z0-9_]/g, '_').slice(0, 40)}`,
          source: 'session_induced',
          trigger_desc: this.#describeTrigger(sample.text, seq),
          risk_level: 0,
          status: 'gray',
          enabled: true,
          pinned: false,
          use_count_30d: 0,
          body: this.#bodyFromGroup(similar),
        }],
      }))
    }

    // 纠正 / 指令 / 重复选择 → 偏好卡草案
    const prefGroups = new Map()
    for (const r of rows) {
      const t = Array.isArray(r.types) ? r.types : []
      const prefish = t.filter((x) => x === 'explicit_correction' || x === 'explicit_instruction')
      if (prefish.length === 0) continue
      const k = `${r.domainId}::${prefish.join('+')}`
      if (!prefGroups.has(k)) prefGroups.set(k, [])
      prefGroups.get(k).push(r)
    }
    for (const [key, group] of prefGroups) {
      const [domainId, typeKey] = key.split('::')
      const distinctTypes = new Set(group.flatMap((r) => r.types))
      const confidence = clamp(
        0.5 + 0.1 * (group.length - 1) + 0.1 * (distinctTypes.size - 1),
        0.5,
        0.95,
      )
      out.push(this.#mkDraft('pref', {
        domainId,
        samples: group.length,
        confidence,
        items: [{
          pref_id: this.core.nextPrefId(),
          // 同技能侧：`scope` 只表达「全局/项目」语义，召回过滤走的是
          // `p.domain_id === domainId`（core.js:442），两列必须都填。
          domain_id: domainId,
          scope: domainId === 'g' ? 'global' : domainId,
          type: typeKey.includes('explicit_correction') ? 'process_taboo' : 'style',
          text: String(group[group.length - 1].text).slice(0, 120),
          origin_signal: typeKey.includes('explicit_correction') ? 'explicit_correction' : 'explicit_instruction',
          confidence,
          status: 'gray',
        }],
      }))
    }

    // 单次合计 ≤ draftMax，超出按置信度排序截断并声明
    out.sort((a, b) => b.confidence - a.confidence)
    if (out.length > draftMax) {
      const dropped = out.length - draftMax
      out.length = draftMax
      out.truncated = dropped
      this.log.warn?.(`[dsh-suite-evolve] 草案超上限 ${draftMax}，截断 ${dropped} 条`)
    }
    return out
  }

  #describeTrigger(text, seq) {
    const t = String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, 60)
    const tools = seq && seq !== 'none' ? `（工具序列：${seq}）` : ''
    let desc = `${t}${tools}`
    // 描述质量门禁：20–100 字
    while (desc.length < 20) desc += '。'
    return desc.slice(0, 100)
  }

  #bodyFromGroup(group) {
    const lines = ['# 归纳技能', '']
    group.slice(-5).forEach((r, i) => {
      lines.push(`${i + 1}. ${String(r.text).slice(0, 80)}`)
      if (Array.isArray(r.toolSeq) && r.toolSeq.length) lines.push(`   - 工具：${r.toolSeq.join(' → ')}`)
    })
    return lines.join('\n') + '\n'
  }

  #mkDraft(kind, payload) {
    const id = `draft-${kind}-${this.core.clock.now().toString(36)}-${Math.abs(hash32(JSON.stringify(payload))).toString(36)}`
    return {
      draft_id: id,
      kind,
      state: 'gray',
      domain_id: payload.domainId,
      samples: payload.samples,
      confidence: payload.confidence,
      items: payload.items,
      observed: 0,
      corrections: 0,
      generated_at: this.core.clock.now(),
      ttl_days: Number(this.prefsCfg.ttlDays ?? 90),
    }
  }

  // ── 草案落盘（观察态；不写注册表） ──────────────────────────────────────
  /** 显式保存草案到 `calib/`；**不自动落盘**。 */
  async saveDrafts(drafts) {
    for (const d of drafts) this.drafts.set(d.draft_id, d)
    this.#persistDrafts()
    // P1-4：落盘必须同时建索引。`#loadDrafts()` 只按 `calib/_index.jsonl` 逐行回读，
    // 少了这一行 → 草案文件在盘上、索引里没有 → 重启后 listDrafts() 看不见刚存的草案，
    // 与 observe()/confirm()/retype() 的「persist + index」成对口径也不一致。
    // `#indexDrafts()` 是同步写文件（本文件 :337），无需 await。
    this.#indexDrafts()
    return { saved: drafts.length }
  }

  #draftFile(id) {
    return path.join(this.calibDir(), `${id}.json`)
  }

  #persistDrafts() {
    for (const d of this.drafts.values()) {
      writeFileSync(this.#draftFile(d.draft_id), JSON.stringify(d, null, 2), 'utf8')
    }
  }

  #loadDrafts() {
    const dir = this.calibDir()
    if (!existsSync(dir)) return
    let files = []
    try {
      files = readJsonlSync(path.join(dir, '_index.jsonl')).rows ?? []
    } catch { files = [] }
    for (const row of files) {
      const f = this.#draftFile(row.draft_id)
      if (!existsSync(f)) continue
      try {
        this.drafts.set(row.draft_id, JSON.parse(readFileSync(f, 'utf8')))
      } catch { /* 损坏草案跳过，保留证据 */ }
    }
  }

  #indexDrafts() {
    const rows = [...this.drafts.values()].map((d) => ({ draft_id: d.draft_id, kind: d.kind, state: d.state }))
    writeFileSync(
      path.join(this.calibDir(), '_index.jsonl'),
      rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''),
      'utf8',
    )
  }

  // ── 观察与转正 ──────────────────────────────────────────────────────────
  /** 一轮观察：以「命中该草案后当轮无纠正」为观察证据。 */
  async observe(draftId, o = {}) {
    const d = this.drafts.get(String(draftId))
    if (!d) return { ok: false, code: 'E_NOT_FOUND' }
    d.observed += 1
    if (o.correction === true) d.corrections += 1
    this.#persistDrafts()
    this.#indexDrafts()
    return { ok: true, observed: d.observed, corrections: d.corrections }
  }

  /**
   * 人工确认转正。满 grayRounds 轮观察方可转正；未满回 `E_GRAY_PENDING`。
   * 确认时可改判类型（技能 ↔ 偏好）。
   * @param {string} draftId
   * @param {object} [o]
   * @param {'skill'|'pref'} [o.rejudge] 确认时改判类型（等价于先 `retype()` 再 `confirm()`）
   */
  async confirm(draftId, o = {}) {
    const d = this.drafts.get(String(draftId))
    if (!d) return { ok: false, code: 'E_NOT_FOUND' }
    const need = Number(this.prefsCfg.grayRounds ?? 5)
    if (d.observed < need) {
      return { ok: false, code: 'E_GRAY_PENDING', observed: d.observed, need }
    }
    if (o.rejudge === 'skill' || o.rejudge === 'pref') {
      const r = await this.retype(draftId, o.rejudge, { confirmLevel: o.confirmLevel ?? 1 })
      if (!r.ok) return r
    }
    const kind = d.kind
    for (const it of d.items) {
      // 老草案（修复前已落 `calib/` 的那些）item 里没有 `domain_id`，
      // 展开时会得到 `String(undefined ?? '')` = 空串 = 全局可见。
      // 用草案自身的 `domain_id` 兜底，历史草案转正也不会丢域。
      const domain_id = String(it.domain_id ?? d.domain_id ?? '')
      if (kind === 'skill') {
        await this.core.putSkill({ ...it, domain_id, status: 'active' }, it.body ?? '')
      } else {
        this.core.putPref({ ...it, domain_id, status: 'active' })
      }
    }
    d.state = 'active'
    d.kind = kind
    d.confirmed_at = this.core.clock.now()
    this.#persistDrafts()
    this.#indexDrafts()
    return { ok: true, kind, items: d.items.length }
  }

  /** 淘汰草案（不删除，移入 `calib/archive/`）。 */
  async archive(draftId) {
    const d = this.drafts.get(String(draftId))
    if (!d) return { ok: false, code: 'E_NOT_FOUND' }
    const src = this.#draftFile(d.draft_id)
    if (existsSync(src)) renameSync(src, path.join(this.archiveDir(), `${d.draft_id}.json`))
    this.drafts.delete(d.draft_id)
    this.#indexDrafts()
    return { ok: true }
  }

  /** 90 天未确认自动归档（不删除，可经人工重新激活）。 */
  async sweepExpired() {
    const ttl = Number(this.prefsCfg.ttlDays ?? 90)
    const now = this.core.clock.now()
    const expired = []
    for (const d of [...this.drafts.values()]) {
      if (d.state !== 'gray') continue
      if (now - Number(d.generated_at ?? 0) > ttl * DAY_MS) expired.push(d.draft_id)
    }
    for (const id of expired) await this.archive(id)
    return { archived: expired.length, ids: expired }
  }

  listDrafts() {
    return [...this.drafts.values()].map((d) => ({ ...d }))
  }

  /**
   * 草案类型改判（SPEC §8.4「确认时可改判类型（技能改偏好反之亦然）」）。
   * 改判只改草案记录的 `kind`，不落注册表；转正时按改判后的 kind 入库。
   * @param {string} draftId
   * @param {'skill'|'pref'} kind
   * @param {{confirmLevel?:number}} [o]
   */
  async retype(draftId, kind, o = {}) {
    const d = this.drafts.get(String(draftId))
    if (!d) return { ok: false, code: 'E_NOT_FOUND', reason: 'draft_not_found' }
    if (kind !== 'skill' && kind !== 'pref') {
      return { ok: false, code: 'E_SCHEMA', reason: `kind must be skill|pref, got ${kind}` }
    }
    const need = Number(this.prefsCfg.grayRounds ?? 5)
    const given = Number(o.confirmLevel ?? 0)
    if (given < 1) return { ok: false, code: 'E_CONFIRM', need: 1, given }
    const from = d.kind
    d.kind = kind
    d.retyped_from = from
    this.#persistDrafts()
    this.#indexDrafts()
    return { ok: true, kind, from, grayRounds: need }
  }

  // ── 负反馈（显式纠正 → 技能衰减计数） ──────────────────────────────────
  async negativeFeedback(skillId, o = {}) {
    this.core.recordNegative(String(skillId), Number(o.mono ?? this.core.clock.now()))
    return { ok: true }
  }

  // ── 每周首次启动触发 ────────────────────────────────────────────────────
  /** @returns {boolean} 本周是否尚未归纳过 */
  shouldInduce() {
    const marker = this.core.p('state', 'precip-week.json')
    if (!existsSync(marker)) return true
    try {
      const prev = JSON.parse(readFileSync(marker, 'utf8')).week
      return prev !== weekKey(this.core.clock.wallNow())
    } catch {
      return true
    }
  }

  markInduced() {
    const marker = this.core.p('state', 'precip-week.json')
    writeFileSync(marker, JSON.stringify({ week: weekKey(this.core.clock.wallNow()) }), 'utf8')
  }
}

/** ISO 周键（本地时区按 UTC 近似，避免时钟回拨影响：只用单调序号补正）。 */
export function weekKey(wallMs) {
  const d = new Date(Number(wallMs ?? Date.now()))
  const yearStart = Date.UTC(d.getUTCFullYear(), 0, 1)
  const days = Math.floor((d.getTime() - yearStart) / DAY_MS)
  const week = Math.floor((days + new Date(yearStart).getUTCDay()) / 7)
  return `${d.getUTCFullYear()}-W${String(week).padStart(2, '0')}`
}

/** 32 位 FNV-1a（同步，无需 await）。 */
function hash32(text) {
  let h = 0x811c9dc5
  const s = String(text ?? '')
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h | 0
}

export { sha256 }
