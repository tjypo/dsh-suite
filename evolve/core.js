/**
 * evolve/core —— 技能与偏好注册表 / 向量化索引 / 匹配打分 / 沉淀算子底座 / 信号采集与缓冲。
 *
 * 不变式 ①：数据只落 `<dataRoot>/auto/evolution/`；对两单业务目录一律不写。
 * 不变式 ⑤：技能卡与偏好卡只能引用已登记工具名与规则；本模块不产生工具注入。
 * 模块边界：**不对外提供写接口**（对外写一律经 `api.js` 的 `ev:apply` → `WriteChannel`）。
 *
 * 裁定 EV-22（pinned 超上限的确认门）：SPEC 不变式 ③ 规定 pinned 合计 ≤ 2 是硬上限。
 * 当目标已满时，本包要求调用方额外显式给出 `force` 确认，否则回 `E_CONFIRM`（提示需更高确认）；
 * 即使给了 `force`，仍按不变式硬拒 `E_SCHEMA`（pinned 合计不得超过 2）。理由：不变式不可被确认绕过，
 * 但「试图突破不变式」这个动作本身需要一次显式确认才能进入审计链。
 *
 * 裁定 EV-01（链路硬预算结构性触顶）：SPEC §7.3 规定匹配链路本地硬预算 ≤ chain_total_ms、
 * 分级硬超时为 match_hard_ms（200）+ assemble_ms（100）。若配置使分段硬超时之和已大于链路预算，
 * 链路在结构上不可能达标，本包直接按触顶处置（当轮零子块追加 + 记 `timeout`），不做重试。
 *
 * 裁定 EV-02（`skill_id` / `pref_id` 生成规则，U-04 未给值）：
 *   `SK-` + 单调序号四位零填充（`SK-0001`），`PR-` 同理。序号取注册表当前最大序号 + 1，
 *   不依赖系统时钟，可复算。
 *
 * 裁定 EV-03（`hash` 算法，U-04 未给值）：sha256，范围 = `trigger_desc + "\n" + 正文`（技能）、
 *   `scope + "\n" + type + "\n" + text`（偏好）。与记忆 §5.3「hash 范围含正文、layer 与 source_tag」同构。
 *
 * 裁定 EV-04（`source` / `status` 落地字面量，U-06 未给值）：
 *   source ∈ {manual, session_induced, imported}；status ∈ {active, gray, disabled}。
 *
 * 裁定 EV-05（负反馈三次降权，U-03 未给值）：滚动 30 天窗口内累计 3 次负反馈 → `demoted = 1`，
 *   降权表现为该技能本轮打分固定乘 0.5（不改配置、不删卡），计数随 `last_reinforced` 重置。
 *
 * 裁定 EV-06（U-08「技能关键词从哪个字段派生」未给值）：技能关键词 = `trigger_desc` 的中文二元组，
 *   与问题二元组做包含匹配；命中任一二元组即 `rule_match = 1`。
 *   理由：SPEC §8.2 只说「由偏好触发词表与技能关键词命中置一」，未定义技能关键词来源；
 *   取 `trigger_desc`（索引行唯一自由文本）既不需要新增字段，也不会引入额外模型调用。
 *   二元组而非一元组，避免单字噪声把无关技能拉进候选。
 *
 * 裁定 EV-07（AV-04 第一步在 evolve 侧验什么）：`rulePack()` **只读**消费 memory 侧权威落点
 *   `<dataRoot>/auto/registry/policy/fastpath.json`（三单同源），读不到或预检不过才回落内置
 *   `DEFAULT_RULE_PACK`。理由见 SPEC §8.5「同参数、同规则版本、同用例集，三单共用」、§8.4 第 ① 类
 *   「与两单 `fastpath.json` 否定纠正词表同源同版本，本单只读消费」与 §2.3「本插件不读写两单业务文件」。
 *   边界三条：①**只读不写**（对两单目录写入严格为零，文件缺失时回落内置包，绝不代为初始化）；
 *   ②**只有结构合法的包才作为候选**，预检不过不作为候选；③AV-04 通过才提升为生效包，未通过时
 *   热重载保留旧版本、冷启动回落内置包，均只 WARN 不阻断主链路（fail-safe）。
 *   因此 evolve 的 AV-04 第一步验的是**磁盘上真实生效的那个包**，而不是恒定的内置包；
 *   运维在两单侧改动规则包后，evolve 能通过「用例集全量执行」如实检出并拒绝切换。
 */
import path from 'node:path'
import { existsSync, readFileSync, writeFileSync, mkdirSync, renameSync, appendFileSync } from 'node:fs'
import {
  openDb, initSchema, vecRecall, vecToBlob, blobToVec, cosine, normalize, vacuum,
} from '../shared/db.js'
import { Embedder } from '../shared/embed.js'
import { sha256, hashText, nextOpId } from '../shared/fsx.js'
import { VEC_WEIGHT_EVOLVE } from '../shared/config.js'
import { BUDGETS, estimateTokens } from '../shared/budget.js'
import { DEFAULT_RULE_PACK, RULE_VERSION, normalizeText, validateRulePack, verifyRulePackReload } from '../shared/fastpath.js'
// P1-2：域过滤要与 memory 侧同口径，全局域常量只读复用（不新造字面量 'g'）。
import { GLOBAL_DOMAIN } from '../shared/paths.js'

const DAY_MS = 24 * 3600 * 1000

/**
 * 「可信 epoch 毫秒」下界：Unix 毫秒自 2001-09 起就已越过 1e12。
 *
 * 低于此值的 `last_reinforced` 只可能来自历史缺陷 —— 曾经的生产时钟错误地返回
 * `process.hrtime` 毫秒（本次进程启动起算，量级 ~1e6~1e7）。这类值一旦与
 * `days * DAY_MS`（90 天 ≈ 7.78e9）做差，结果恒为正且远超阈值，条目会被立刻
 * 判成「已闲置 90 天」。
 */
const EPOCH_FLOOR = 1e12

/** 归一化文本的中文二元组集合（长度不足 2 时退化为单字）。 */
export function bigrams(normText) {
  const s = String(normText ?? '')
  const out = new Set()
  if (s.length < 2) {
    if (s) out.add(s)
    return out
  }
  for (let i = 0; i < s.length - 1; i += 1) out.add(s.slice(i, i + 2))
  return out
}

/** evolve 自己的目录树（相对 `<dataRoot>/auto/evolution`）。 */
const DIRS = [
  'registry', 'registry/bodies', 'registry/packages', 'registry/policy',
  'index', 'metrics', 'signals', 'calib', 'calib/archive',
  'state', 'state/gates', 'state/session',
  'backup', 'installers', 'diagnostics', 'tests',
]

/**
 * 默认时钟（测试注入 FakeClock）。
 *
 * 这里是**墙上时钟**，不是单调时钟：`now()` 与 `wallNow()` 都返回 Unix 毫秒。
 *
 * 为什么必须是墙上时钟：`last_reinforced` 是**落盘持久化**的时间戳（registry/skills.json、
 * registry/prefs.json、SQLite 列），跨进程、跨重启读取。而 `process.hrtime.bigint()` 的
 * 起点是本次进程启动（Node 里还常被算作开机以来的时间），既不是 Unix 纪元，重启后也会
 * 归零。用 hrtime 存 `last_reinforced` 再与 `days * DAY_MS`（90 天 ≈ 7.78e9 ms）比较，
 * 差值恒为「本进程已运行毫秒数 - 历史时间戳」，结果毫无意义：刚写入的条目会被判成
 * 已衰减 90 天，真放了 90 天的条目反而可能判不出来 —— 90 天衰减/淘汰/负反馈窗口全部失效。
 *
 * 双轨语义保留：`now()` 表示「用于计算时间差的时间戳」，`wallNow()` 表示「用于人读
 * 展示/日志分片的时间戳」，默认实现里两者同源。需要「回拨不影响窗口」语义的地方
 * （负反馈窗口）由测试注入的 FakeClock 提供单调推进，生产环境接受系统时钟回拨的
 * 极小概率误差 —— 这比让 90 天衰减恒定失效好得多。
 */
function systemClock() {
  return {
    /**
     * `epoch: true` 标记「本时钟返回的是 Unix 纪元毫秒」，供 `#saneTs` 判定是否
     * 可以对存量时间戳做自愈。测试注入的 FakeClock 走单调时钟且不带此标记，
     * 因此自愈逻辑对测试路径零影响（否则 1e6 量级的假时钟会把全部用例改写）。
     */
    epoch: true,
    now: () => Date.now(),
    wallNow: () => Date.now(),
  }
}

/** 宽松 JSON 解析：削 ```json 围栏、取第一个 { 到最后一个 }，失败返回 null。 */
function safeJsonLoose(raw) {
  let t = String(raw ?? '').trim()
  const fence = t.match(/```(?:json)?\s*([\s\S]*?)```/i)
  if (fence?.[1]) t = fence[1].trim()
  const s = t.indexOf('{')
  const e = t.lastIndexOf('}')
  if (s >= 0 && e > s) t = t.slice(s, e + 1)
  try { return JSON.parse(t) } catch { return null }
}

export class EvolveCore {
  /**
   * @param {object} o
   * @param {string} o.dataRoot
   * @param {object} [o.config] 已 resolveConfig 的 camelCase 配置
   * @param {object} [o.logger]
   * @param {object} [o.embedder]
   * @param {{now():number, wallNow():number}} [o.clock]
   * @param {boolean} [o.skipSelfCheck]
   */
  constructor(o = {}) {
    this.dataRoot = o.dataRoot
    this.cfg = o.config ?? {}
    this.log = o.logger ?? { warn() {}, error() {}, info() {} }
    this.clock = o.clock ?? systemClock()
    this.skipSelfCheck = o.skipSelfCheck === true
    this.root = path.join(this.dataRoot, 'auto', 'evolution')
    this.embedder = o.embedder ?? null
    this.db = null
    /** @type {Map<string, object>} */
    this.skills = new Map()
    /** @type {Map<string, object>} */
    this.prefs = new Map()
    this.todos = []
    this.demoteWindow = new Map()
    /** P2-1：本次载入是否自愈过脏时间戳（脏则 load() 结束前需回写盘面）。 */
    this._healedRegistry = false
    /** 生效规则包：初值恒为内置默认包，磁盘包只是候选（裁定 EV-07）。 */
    this._rulePack = DEFAULT_RULE_PACK
    /** 磁盘规则包候选（已过 `validateRulePack` 预检但**尚未**过 AV-04，裁定 EV-07）。 */
    this._rulePackCandidate = null
    /** 当前 `_rulePack` 是否已通过 AV-04 两步校验（裁定 EV-07）。 */
    this._rulePackVerified = false
    /** 生效规则包来源：'disk' | 'builtin-fallback'（裁定 EV-07）。 */
    this._rulePackSource = 'builtin-fallback'
  }

  // ── 布局 ────────────────────────────────────────────────────────────────
  p(...segs) {
    return path.join(this.root, ...segs)
  }

  /** 幂等建目录 + 建基线文件（已存在绝不覆盖）。 */
  #ensureLayout() {
    for (const d of DIRS) mkdirSync(this.p(d), { recursive: true })
    const baseline = {
      'registry/skills.json': { skills: [] },
      'registry/prefs.json': { prefs: [] },
      'registry/policy/precip.json': { triggerWords: [], version: 1 },
      'state/model.lock': {
        embed: { provider: 'onnx_cpu', model: 'bge-small-zh-v1.5', dim: 512, net: false },
        precip: { provider: 'api', model: 'deepseek-chat', net: true, enabled: false },
      },
      'state/versions.lock': {},
    }
    for (const [rel, value] of Object.entries(baseline)) {
      const f = this.p(rel)
      if (!existsSync(f)) writeFileSync(f, JSON.stringify(value, null, 2), 'utf8')
    }
  }

  /** 载入：布局 → 规则包候选 → 注册表 → 索引 → AV-04。core 失败由调用方整包拒绝。 */
  async load() {
    this.#ensureLayout()
    if (!this.embedder) {
      this.embedder = new Embedder({ mode: this.cfg?.embedMode ?? 'hash-bow', logger: this.log })
    }
    // 规则包：磁盘包只进**候选**，不写 `_rulePack`（裁定 EV-07）。只读两单落点，不初始化对方文件。
    this._rulePackCandidate = this.#loadRulePackCandidate()
    // AV-04 两步校验（SPEC §8.5）：sha256 核验 + 本地全量执行共用用例集。
    // 失败只保留旧规则版本 + 告警，不阻断主链路。
    try {
      this.verifyRulePackReload()
    } catch (e) {
      this.log.warn?.('[dsh-suite-evolve] AV-04 校验异常（不阻塞）', e?.message)
    }
    this.#loadRegistry()
    // P2-1：把自愈结果固化到盘面。否则脏值只在内存里被修正，下次载入又读到脏值；
    // 更糟的是宿主之后的任意一次写路径会把内存里的干净值写回，看起来像「时好时坏」。
    if (this._healedRegistry) {
      try {
        this.#persistSkills()
        this.#persistPrefs()
        this.log.warn?.('[dsh-suite-evolve] P2-1 已把自愈后的 last_reinforced 回写注册表')
      } catch (e) {
        this.log.warn?.('[dsh-suite-evolve] P2-1 自愈回写失败（不阻塞）', e?.message)
      }
    }
    const dbFile = this.p('index', 'skillvec.db')
    try {
      this.db = openDb(dbFile)
      initSchema(this.db, 'evolve')
    } catch (e) {
      this.log.warn?.('[dsh-suite-evolve] 索引打开失败，隔离后重建', e?.message)
      try { renameSync(dbFile, `${dbFile}.corrupt-${Date.now()}`) } catch { /* ignore */ }
      this.db = openDb(dbFile)
      initSchema(this.db, 'evolve')
    }
    await this.rebuildIndex()
    return this
  }

  dispose() {
    try { this.db?.close() } catch { /* ignore */ }
    try { this.embedder?.dispose?.() } catch { /* ignore */ }
  }

  // ── 注册表 ──────────────────────────────────────────────────────────────
  #loadRegistry() {
    this.skills.clear()
    this.prefs.clear()
    try {
      const raw = JSON.parse(readFileSync(this.p('registry', 'skills.json'), 'utf8'))
      for (const s of raw?.skills ?? []) this.skills.set(String(s.skill_id), this.#normalizeSkill(s))
    } catch (e) { this.log.warn?.('[dsh-suite-evolve] skills.json 读取失败', e?.message) }
    try {
      const raw = JSON.parse(readFileSync(this.p('registry', 'prefs.json'), 'utf8'))
      for (const p of raw?.prefs ?? []) this.prefs.set(String(p.pref_id), this.#normalizePref(p))
    } catch (e) { this.log.warn?.('[dsh-suite-evolve] prefs.json 读取失败', e?.message) }
    try {
      const t = JSON.parse(readFileSync(this.p('state', 'todos.json'), 'utf8'))
      this.todos = Array.isArray(t) ? t : []
    } catch { this.todos = [] }
  }

  /**
   * P2-1：把 `last_reinforced` 归一为一个可参与时间窗计算的 epoch 毫秒值。
   *
   * 历史缺陷：生产时钟曾返回 `process.hrtime` 毫秒（进程启动起算，量级 1e6），
   * 于是存量注册表里留下一批 `< 1e12` 的脏值。这类值与 `days * DAY_MS` 做差
   * 恒为正且远超阈值 —— 刚写入的条目会被立刻判成「已闲置 90 天」并被淘汰。
   *
   * 自愈策略：只有**确认时钟是纪元时钟**（`clock.epoch === true`，即生产
   * `systemClock()`）时才重写脏值，落点取 `now - days * DAY_MS`（窗口边界）——
   * 既不判衰减也不伪装成刚强化，语义上等于「未知时间视为该窗口的起点」。
   * 测试注入的 FakeClock 是单调时钟且无 `epoch` 标记，走原有分支，行为完全不变。
   *
   * @param {unknown} raw 注册表里的原始值
   * @param {unknown} daysCfg 该条目所属窗口的天数配置（缺省 90）
   * @returns {number}
   */
  #saneTs(raw, daysCfg) {
    const rawNum = Number(raw)
    const fallback = () => this.clock.now()
    if (raw === null || raw === undefined || raw === '') return fallback()
    if (!Number.isFinite(rawNum)) return fallback()
    if (rawNum >= EPOCH_FLOOR) return rawNum
    // 低于纪元下界：只可能来自历史 hrtime 缺陷。
    if (this.clock?.epoch !== true) return rawNum
    const days = Number(daysCfg ?? 90)
    const span = (Number.isFinite(days) && days > 0 ? days : 90) * DAY_MS
    const healed = this.clock.now() - span
    this._healedRegistry = true
    this.log.warn?.(
      `[dsh-suite-evolve] P2-1 自愈脏时间戳 last_reinforced=${rawNum} → ${healed}（now - ${days}d）`,
    )
    return healed
  }

  #normalizeSkill(s) {
    return {
      skill_id: String(s.skill_id),
      name: String(s.name ?? ''),
      source: String(s.source ?? 'manual'),
      // P1-3：域隔离的权威字段。缺省 `''` = 未标域（等价全局可见），与偏好侧
      // 「全局条目 domain_id 为空串」的既有约定同口径；老卡（JSON 里没这个键）
      // 因此不会被域过滤误杀。
      domain_id: String(s.domain_id ?? ''),
      trigger_desc: String(s.trigger_desc ?? ''),
      pinned: s.pinned === true,
      enabled: s.enabled !== false,
      risk_level: Number(s.risk_level ?? 0),
      status: String(s.status ?? 'gray'),
      use_count_30d: Number(s.use_count_30d ?? 0),
      hit_count_30d: Number(s.hit_count_30d ?? 0),
      body_tokens: Number(s.body_tokens ?? 0),
      last_reinforced: this.#saneTs(s.last_reinforced, this.cfg?.skills?.idleRetireDays),
      hash: String(s.hash ?? ''),
      demoted: Number(s.demoted ?? 0),
      negative_count: Number(s.negative_count ?? 0),
    }
  }

  #normalizePref(p) {
    return {
      pref_id: String(p.pref_id),
      scope: String(p.scope ?? 'domain'),
      domain_id: String(p.domain_id ?? ''),
      type: String(p.type ?? 'style'),
      text: String(p.text ?? ''),
      origin_signal: String(p.origin_signal ?? 'explicit_instruction'),
      confidence: Number(p.confidence ?? 0.5),
      status: String(p.status ?? 'gray'),
      last_reinforced: this.#saneTs(p.last_reinforced, this.cfg?.prefs?.decayDays),
      hash: String(p.hash ?? ''),
      mem_applied: p.mem_applied === true,
    }
  }

  /** 落注册表（core 内部使用；对外写一律走 api → WriteChannel）。 */
  #persistSkills() {
    writeFileSync(
      this.p('registry', 'skills.json'),
      JSON.stringify({ skills: [...this.skills.values()] }, null, 2),
      'utf8',
    )
  }

  #persistPrefs() {
    writeFileSync(
      this.p('registry', 'prefs.json'),
      JSON.stringify({ prefs: [...this.prefs.values()] }, null, 2),
      'utf8',
    )
  }

  #persistTodos() {
    writeFileSync(this.p('state', 'todos.json'), JSON.stringify(this.todos, null, 2), 'utf8')
  }

  bodyFile(skillId) {
    return this.p('registry', 'bodies', `${skillId}.md`)
  }

  /** 技能卡内容哈希（裁定 EV-03）。 */
  static skillHash(triggerDesc, body) {
    return sha256(Buffer.from(`${triggerDesc}\n${body}`, 'utf8'))
  }

  /** 偏好卡内容哈希（裁定 EV-03）。 */
  static prefHash(scope, type, text) {
    return sha256(Buffer.from(`${scope}\n${type}\n${text}`, 'utf8'))
  }

  // ── 索引 ────────────────────────────────────────────────────────────────
  /** 索引行文本（向量化对象 = name + trigger_desc）。 */
  static indexText(skill) {
    return `${skill.name} ${skill.trigger_desc}`.trim()
  }

  async #embed(text) {
    try {
      const v = await this.embedder.embedOne(text)
      return v ? normalize(v) : null
    } catch (e) {
      this.log.warn?.('[dsh-suite-evolve] embed 失败，降级为纯词法', e?.message)
      return null
    }
  }

  /** 全量重建索引（派生数据，可随时从注册表重建）。 */
  async rebuildIndex() {
    if (!this.db) return { ok: false }
    this.db.exec('DELETE FROM skill')
    const ins = this.db.prepare(
      `INSERT INTO skill(skill_id,name,source,domain_id,trigger_desc,pinned,enabled,risk_level,status,
        use_count_30d,hit_count_30d,body_tokens,last_reinforced,hash,vec)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    )
    for (const s of this.skills.values()) {
      const vec = await this.#embed(EvolveCore.indexText(s))
      ins.run(
        s.skill_id, s.name, s.source, s.domain_id, s.trigger_desc,
        s.pinned ? 1 : 0, s.enabled ? 1 : 0, s.risk_level, s.status,
        s.use_count_30d, s.hit_count_30d, s.body_tokens, s.last_reinforced, s.hash,
        vec ? vecToBlob(vec) : null,
      )
    }
    this.db.exec('DELETE FROM pref')
    const pin = this.db.prepare(
      `INSERT INTO pref(pref_id,scope,domain_id,type,text,origin_signal,confidence,status,last_reinforced,hash)
       VALUES(?,?,?,?,?,?,?,?,?,?)`,
    )
    for (const p of this.prefs.values()) {
      pin.run(p.pref_id, p.scope, p.domain_id, p.type, p.text, p.origin_signal, p.confidence, p.status, p.last_reinforced, p.hash)
    }
    vacuum(this.db)
    return { ok: true }
  }

  indexHasSkill(skillId) {
    try {
      return !!this.db.prepare('SELECT 1 FROM skill WHERE skill_id = ?').get(String(skillId))
    } catch { return false }
  }

  listIndexIds() {
    try {
      return this.db.prepare('SELECT skill_id FROM skill').all().map((r) => String(r.skill_id))
    } catch { return [] }
  }

  // ── 读接口 ──────────────────────────────────────────────────────────────
  getSkill(id) {
    const s = this.skills.get(String(id))
    return s ? { ...s } : null
  }

  listSkills() {
    return [...this.skills.values()].map((s) => ({ ...s }))
  }

  getPref(id) {
    const p = this.prefs.get(String(id))
    return p ? { ...p } : null
  }

  listPrefs(domainId = null) {
    const all = [...this.prefs.values()].map((p) => ({ ...p }))
    if (!domainId) return all
    return all.filter((p) => p.scope === 'global' || p.domain_id === domainId)
  }

  listTodos() {
    return this.todos.map((t) => ({ ...t }))
  }

  addTodo(todo) {
    const row = { id: nextOpId('todo'), ts: this.clock.now(), ...todo }
    if (!this.todos.some((t) => t.kind === row.kind && t.skill_id === row.skill_id && t.pref_id === row.pref_id)) {
      this.todos.push(row)
      this.#persistTodos()
    }
    return row
  }

  removeTodo(id) {
    this.todos = this.todos.filter((t) => t.id !== id)
    this.#persistTodos()
  }

  /** 活跃偏好（摘要子块装配用）。 */
  activePrefs(domainId) {
    return this.listPrefs(domainId).filter((p) => p.status === 'active')
  }

  /** 沉淀触发词表（`registry/policy/precip.json`，规模上限 60）。 */
  precipWords() {
    try {
      const raw = JSON.parse(readFileSync(this.p('registry', 'policy', 'precip.json'), 'utf8'))
      return Array.isArray(raw?.triggerWords) ? raw.triggerWords.map(String) : []
    } catch { return [] }
  }

  /** 快答规则包：三单同源权威落点是 memory 侧磁盘包，本单**只读**消费（裁定 EV-07）。 */
  rulePack() {
    return this._rulePack
  }

  /** 当前规则包是否已过 AV-04（诊断与契约测试用）。 */
  rulePackVerified() {
    return this._rulePackVerified === true
  }

  /** 生效规则包来源：'disk' | 'builtin-fallback'（诊断与契约测试用）。 */
  rulePackSource() {
    return this._rulePackSource
  }

  /**
   * memory 侧权威规则包的**只读**落点（裁定 EV-07）。
   * 相对 `this.root`（`<dataRoot>/auto/evolution`）上跳两级到 `auto/`。
   * 只读：文件不存在即返回 null，由调用方回落内置包；本方法绝不创建、绝不写入两单目录。
   */
  authoritativeRulePackFile() {
    return path.join(this.root, '..', 'registry', 'policy', 'fastpath.json')
  }

  /**
   * 读取磁盘规则包作为**候选**（裁定 EV-07）。不修改 `_rulePack`。
   * 预检不过的磁盘包不作为候选（结构性非法，连 AV-04 都不必跑）。
   * @returns {object|null} 通过预检的候选包；无文件/预检不过返回 null
   */
  #loadRulePackCandidate() {
    const file = this.authoritativeRulePackFile()
    try {
      if (!existsSync(file)) return null
      const raw = JSON.parse(readFileSync(file, 'utf8'))
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
      const v = validateRulePack(raw)
      if (!v.ok) {
        this.log.warn?.('[dsh-suite-evolve] 磁盘规则包预检未通过（不作为候选，回落内置包）', v.errors?.slice(0, 3))
        return null
      }
      return raw
    } catch (e) {
      this.log.warn?.('[dsh-suite-evolve] 磁盘规则包读取失败（回落内置包）', e?.message)
      return null
    }
  }

  /**
   * AV-04 两步校验（SPEC §8.5，与记忆 §10.8 / 工具路由 §6.10.8 同源）。
   *
   * 第一步：共用用例集文件 sha256 与磁盘 `state/versions.lock` 记录比对，不匹配即拒绝、
   *         **不执行用例**、记 P1。
   * 第二步：本地全量执行共用用例集（≥60 条），任一失败即拒绝并保留旧规则版本。
   *
   * 裁定 EV-07：**通过才提升**。待校验对象是 `_rulePackCandidate ?? _rulePack`；
   * `reload.ok` → 提升为生效包并标 `'disk'`；
   * `!reload.ok` → 热重载（已 verified）保留旧版本不动，冷启动回落内置包并标 `'builtin-fallback'`。
   * 两种失败都只 WARN + P1，不阻断主链路（fail-safe）。
   *
   * @returns {{ok:boolean, reason?:string, p1?:boolean, sha256?:string, total?:number, registered?:boolean, source?:string}}
   */
  verifyRulePackReload() {
    const casesRel = this.cfg?.fastpath?.sharedCases ?? 'tests/fastpath_cases.jsonl'
    const candidate = this._rulePackCandidate ?? this._rulePack
    let reload
    try {
      reload = verifyRulePackReload({
        casesRel,
        dataFallback: this.p(casesRel),
        lockFile: this.p('state', 'versions.lock'),
        rulePack: candidate,
        cfg: this.cfg,
        log: this.log,
      })
    } catch (e) {
      this.log.warn?.('[dsh-suite-evolve] AV-04 校验异常（不阻塞）', e?.message)
      return { ok: false, reason: 'verify_error', p1: true }
    }
    if (reload.ok) {
      this._rulePack = candidate
      this._rulePackVerified = true
      this._rulePackSource = this._rulePackCandidate ? 'disk' : 'builtin-fallback'
    } else {
      if (this._rulePackVerified) {
        // 热重载被拒：SPEC §8.5「拒绝重载并保留旧规则版本」—— _rulePack 保持不动
        this.log.warn?.('[dsh-suite-evolve] P1：规则包热重载被拒绝，保留旧规则版本', reload.reason)
      } else {
        this._rulePack = DEFAULT_RULE_PACK
        this._rulePackSource = 'builtin-fallback'
        this.log.warn?.('[dsh-suite-evolve] P1：规则包校验未通过，回落内置默认包', reload.reason)
      }
    }
    return reload
  }

  /** 下一个技能编号（裁定 EV-02）。 */
  nextSkillId() {
    let max = 0
    for (const id of this.skills.keys()) {
      const m = /^SK-(\d+)$/.exec(id)
      if (m) max = Math.max(max, Number(m[1]))
    }
    return `SK-${String(max + 1).padStart(4, '0')}`
  }

  nextPrefId() {
    let max = 0
    for (const id of this.prefs.keys()) {
      const m = /^PR-(\d+)$/.exec(id)
      if (m) max = Math.max(max, Number(m[1]))
    }
    return `PR-${String(max + 1).padStart(4, '0')}`
  }

  // ── 打分（SPEC §8.2 唯一口径） ──────────────────────────────────────────
  /**
   * s = min(1.0, 0.75 * vec + 0.25 * rule_match + tier_bonus)
   * @returns {Promise<{candidates:object[], filtered:object[], scanned:number}>}
   */
  async score(text, opts = {}) {
    const skillsCfg = this.cfg?.skills ?? {}
    const k = Number(skillsCfg.kCandidates ?? 4)
    const sMin = Number(skillsCfg.sLocalMin ?? 0.4)
    const ruleW = Number(skillsCfg.ruleMatchWeight ?? 0.25)
    const tierBonus = Number(skillsCfg.tierBonus ?? 0.1)
    const highFreq = Number(skillsCfg.highFreqMin ?? 20)

    const qNorm = normalizeText(text)
    const qGrams = bigrams(qNorm)
    const words = this.precipWords()
    const anyWord = words.some((w) => w && qNorm.includes(normalizeText(w)))

    const qVec = await this.#embed(String(text ?? ''))
    // ── 域隔离（P1-2） ────────────────────────────────────────────────────
    // 与 `listPrefs(domainId)`（本类 :370-374 一带）同口径：保留本域 + 全局域，
    // 他域条目**从候选剔除**（不是降权）。判定为「全局」的三种形态：
    //   · `domain_id === ''`      —— 未标域的老卡 / 全局卡（实盘 prefs.json 全是空串）
    //   · `domain_id === GLOBAL_DOMAIN` —— 'g'，memory 侧的全局域常量
    //   · `domain_id === opts.domainId`
    // `opts.domainId` 未传（null/undefined/空串）时**不过滤**，保持既有调用方
    // （`tests/acceptance.suite.mjs` 直接 `core.score(q)`）与 v1 行为不变。
    const domainId = String(opts.domainId ?? '')
    const sameDomain = (s) => {
      if (!domainId) return true
      const d = String(s?.domain_id ?? '')
      return d === '' || d === GLOBAL_DOMAIN || d === domainId
    }
    const all = []
    for (const s of this.skills.values()) {
      if (!s.enabled || s.status === 'disabled') {
        all.push({ skill_id: s.skill_id, reason: 'disabled' })
        continue
      }
      if (s.status === 'gray') {
        all.push({ skill_id: s.skill_id, reason: 'gray_not_recalled' })
        continue
      }
      // 过滤必须在这里做：早于 :576 的 slice(0, k)，否则他域条目会先占满 k
      // 再把本域条目挤出去 —— 那是「查了域但没用」的同类缺陷。
      if (!sameDomain(s)) {
        all.push({ skill_id: s.skill_id, reason: 'domain_denied' })
        continue
      }
      const row = this.db?.prepare('SELECT vec FROM skill WHERE skill_id = ?').get(s.skill_id)
      const v = row?.vec ? blobToVec(row.vec) : null
      const vec = qVec && v ? Math.max(0, cosine(qVec, v)) : 0
      const nameHit = s.name && qNorm.includes(normalizeText(s.name.replace(/[_-]/g, '')))
      // 裁定 EV-06（U-08「技能关键词从哪个字段派生」未给值）：技能关键词 = trigger_desc 的中文二元组，
      // 与问题二元组做包含匹配；命中任一即 rule_match = 1。
      const descGrams = bigrams(normalizeText(s.trigger_desc ?? ''))
      const descHit = [...qGrams].some((g) => descGrams.has(g))
      const ruleMatch = anyWord || nameHit || descHit ? 1 : 0
      const bonus = s.use_count_30d >= highFreq ? tierBonus : 0
      let score = Math.min(1.0, VEC_WEIGHT_EVOLVE * vec + ruleW * ruleMatch + bonus)
      if (s.demoted === 1) score *= 0.5
      all.push({
        skill_id: s.skill_id,
        score,
        vec,
        rule_match: ruleMatch,
        tier_bonus: bonus,
        demoted: s.demoted === 1,
      })
    }
    const scored = all.filter((r) => typeof r.score === 'number').sort((a, b) => b.score - a.score)
    const candidates = scored.filter((r) => r.score >= sMin).slice(0, k)
    // 本地词面顶不住跨词改写时（候选为空），让模型在技能清单里直选一次。
    // 与记忆侧 pick 同构：只挑已登记、非 disabled/gray 的技能，选中项标 model_pick。
    if (!candidates.length && typeof this.pickProvider === 'function') {
      const pickCfg = skillsCfg.pick ?? {}
      const pool = [...this.skills.values()]
        .filter((s) => s.enabled && s.status !== 'disabled' && s.status !== 'gray')
        // 模型直选是第三路召回，同样受域约束：否则候选为空时会把他域技能直选回来
        .filter(sameDomain)
      if (pool.length && pool.length <= Number(pickCfg.maxEntries ?? 40)) {
        try {
          const list = pool.map((s) => `${s.skill_id}\t${s.name ?? ''}\t${String(s.trigger_desc ?? '').slice(0, 60)}`).join('\n')
          const prompt = [
            '你是技能检索器。只允许从下列技能中选择，不得虚构。',
            `问题：${String(text ?? '')}`,
            '技能（编号 / 名称 / 触发描述）：',
            list,
            '输出严格 JSON：{"ids":["<SK-xxxx>"],"confidence":<0-1>}；都不匹配就给空数组。',
          ].join('\n')
          const raw = await this.pickProvider(prompt)
          const parsed = typeof raw === 'string' ? safeJsonLoose(raw) : raw
          const ids = Array.isArray(parsed?.ids) ? parsed.ids
            : (Array.isArray(parsed?.selected) ? parsed.selected : [])
          const conf = Number(parsed?.confidence ?? 0)
          if (conf >= Number(pickCfg.confidenceFloor ?? 0.5)) {
            const allow = new Set(pool.map((s) => s.skill_id))
            for (const id of ids.map(String).filter((x) => allow.has(x)).slice(0, k)) {
              candidates.push({ skill_id: id, score: sMin, vec: 0, rule_match: 0, tier_bonus: 0, model_pick: true })
            }
          }
        } catch (e) {
          this.logger?.info?.('[dsh-suite-evolve] 技能直选失败，回落本地候选', e?.message)
        }
      }
    }
    const candIds = new Set(candidates.map((c) => c.skill_id))
    const filtered = []
    for (const r of scored) {
      if (candIds.has(r.skill_id)) continue
      filtered.push({
        skill_id: r.skill_id,
        reason: r.score < sMin ? 'score_below_threshold' : 'budget_truncated',
      })
    }
    for (const r of all) {
      if (typeof r.score === 'number') continue
      filtered.push({ skill_id: r.skill_id, reason: r.reason })
    }
    return { candidates, filtered, scanned: all.length }
  }

  /** 读取并校验正文（加载前逐条核对注册表哈希）。 */
  loadBody(skillId) {
    const s = this.skills.get(String(skillId))
    if (!s) return { ok: false, reason: 'not_found' }
    const f = this.bodyFile(skillId)
    if (!existsSync(f)) return { ok: false, reason: 'body_missing' }
    const body = readFileSync(f, 'utf8')
    const want = EvolveCore.skillHash(s.trigger_desc, body)
    if (s.hash && want !== s.hash) {
      this.addTodo({ kind: 'body_hash_mismatch', skill_id: s.skill_id })
      return { ok: false, reason: 'body_hash_mismatch', body }
    }
    return { ok: true, body, tokens: estimateTokens(body) }
  }

  // ── 淘汰与衰减 ──────────────────────────────────────────────────────────
  /** 技能淘汰候选：90 天零使用且非 pinned。 */
  retireCandidates() {
    const days = Number(this.cfg?.skills?.idleRetireDays ?? 90)
    const now = this.clock.now()
    const out = []
    for (const s of this.skills.values()) {
      if (s.pinned) continue
      if (s.status === 'disabled') continue
      if (s.use_count_30d > 0) continue
      if (now - s.last_reinforced < days * DAY_MS) continue
      out.push({ skill_id: s.skill_id, name: s.name, reason: 'idle_retire' })
    }
    return out
  }

  /** 偏好衰减：>90 天未强化退出摘要子块并生成复核待办。 */
  decayedPrefs() {
    const days = Number(this.cfg?.prefs?.decayDays ?? 90)
    const now = this.clock.now()
    return this.listPrefs().filter((p) => p.status === 'active' && now - p.last_reinforced > days * DAY_MS)
  }

  /** 负反馈累计（裁定 EV-05）。 */
  recordNegative(skillId, mono = this.clock.now()) {
    const s = this.skills.get(String(skillId))
    if (!s) return null
    const days = Number(this.cfg?.signals?.windowDays ?? 30)
    const need = Number(this.cfg?.signals?.repeatMin ?? 3)
    const arr = (this.demoteWindow.get(s.skill_id) ?? []).filter((t) => mono - t <= days * DAY_MS)
    arr.push(mono)
    this.demoteWindow.set(s.skill_id, arr)
    s.negative_count = arr.length
    if (arr.length >= need) {
      s.demoted = 1
      this.addTodo({ kind: 'negative_demoted', skill_id: s.skill_id, count: arr.length })
    }
    this.#persistSkills()
    return { count: arr.length, demoted: s.demoted }
  }

  /** 命中注入且当轮无纠正 → 更新 last_reinforced。 */
  reinforceSkill(skillId) {
    const s = this.skills.get(String(skillId))
    if (!s) return
    s.last_reinforced = this.clock.now()
    this.#persistSkills()
  }

  reinforcePref(prefId) {
    const p = this.prefs.get(String(prefId))
    if (!p) return
    p.last_reinforced = this.clock.now()
    this.#persistPrefs()
  }

  // ── 写入口（core 内部；对外一律经 api） ─────────────────────────────────
  /** 测试/导入/转正共用：写技能卡 + 正文 + 索引行。 */
  async putSkill(skill, body) {
    const s = this.#normalizeSkill(skill)
    const text = body ?? this.#readBodyOrEmpty(s.skill_id)
    s.hash = EvolveCore.skillHash(s.trigger_desc, text)
    s.body_tokens = estimateTokens(text)
    this.skills.set(s.skill_id, s)
    writeFileSync(this.bodyFile(s.skill_id), text, 'utf8')
    this.#persistSkills()
    const vec = await this.#embed(EvolveCore.indexText(s))
    this.db.prepare('DELETE FROM skill WHERE skill_id = ?').run(s.skill_id)
    this.db.prepare(
      `INSERT INTO skill(skill_id,name,source,domain_id,trigger_desc,pinned,enabled,risk_level,status,
        use_count_30d,hit_count_30d,body_tokens,last_reinforced,hash,vec)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      s.skill_id, s.name, s.source, s.domain_id, s.trigger_desc,
      s.pinned ? 1 : 0, s.enabled ? 1 : 0, s.risk_level, s.status,
      s.use_count_30d, s.hit_count_30d, s.body_tokens, s.last_reinforced, s.hash,
      vec ? vecToBlob(vec) : null,
    )
    return { ...s }
  }

  #readBodyOrEmpty(skillId) {
    const f = this.bodyFile(skillId)
    return existsSync(f) ? readFileSync(f, 'utf8') : ''
  }

  putPref(pref) {
    const p = this.#normalizePref(pref)
    p.hash = EvolveCore.prefHash(p.scope, p.type, p.text)
    this.prefs.set(p.pref_id, p)
    this.#persistPrefs()
    this.db.prepare('DELETE FROM pref WHERE pref_id = ?').run(p.pref_id)
    this.db.prepare(
      `INSERT INTO pref(pref_id,scope,domain_id,type,text,origin_signal,confidence,status,last_reinforced,hash)
       VALUES(?,?,?,?,?,?,?,?,?,?)`,
    ).run(p.pref_id, p.scope, p.domain_id, p.type, p.text, p.origin_signal, p.confidence, p.status, p.last_reinforced, p.hash)
    return { ...p }
  }

  /**
   * pinned 变更（SPEC 不变式 ③：合计 ≤ 2；高危禁入 pinned；变更需二级确认）。
   *
   * `opts.deferPersist === true` 时只改内存态、不落盘也不重建索引，由调用方
   * （`api.apply` → `WriteChannel`）统一落盘。理由：写链路七步要求「先备份、再原子替换」，
   * 若这里先写了盘，`WriteChannel` 步骤③读到的当前哈希与步骤④的备份就都是**变更后**的
   * 状态，撤销将无法还原到变更前。
   *
   * @returns {Promise<{ok:boolean, code?:string, reason?:string, deferred?:boolean}>}
   */
  async setPinned(skillId, value, opts = {}) {
    const s = this.skills.get(String(skillId))
    if (!s) return { ok: false, code: 'E_NOT_FOUND', reason: 'skill_not_found' }
    const need = Number(this.cfg?.console?.requireConfirm?.pinsChange ?? 2)
    if (Number(opts.confirmLevel ?? 0) < need) {
      return { ok: false, code: 'E_CONFIRM', reason: `pinned 变更需二级确认（need=${need}）` }
    }
    const risk = Number(this.cfg?.riskHighThreshold ?? 70)
    if (value === true && s.risk_level >= risk) {
      return { ok: false, code: 'E_SCHEMA', reason: `高危技能（risk_level=${s.risk_level} ≥ ${risk}）禁入 pinned` }
    }
    const max = Number(this.cfg?.skills?.pinnedMax ?? 2)
    const current = [...this.skills.values()].filter((x) => x.pinned && x.skill_id !== s.skill_id).length
    if (value === true && current >= max) {
      if (opts.force !== true) {
        return { ok: false, code: 'E_CONFIRM', reason: `pinned 已达上限 ${max}，突破需显式 force 确认` }
      }
      return { ok: false, code: 'E_SCHEMA', reason: `pinned 合计不得超过 ${max}` }
    }
    s.pinned = value === true
    if (opts.deferPersist === true) return { ok: true, deferred: true }
    this.#persistSkills()
    await this.rebuildIndex()
    return { ok: true }
  }

  /** 启用 / 停用 / 观察转正。`opts.deferPersist` 语义同 `setPinned`。 */
  async setStatus(skillId, status, opts = {}) {
    const s = this.skills.get(String(skillId))
    if (!s) return { ok: false, code: 'E_NOT_FOUND' }
    const matrix = this.cfg?.console?.requireConfirm ?? {}
    const key = status === 'active' ? 'grayConfirm' : status === 'disabled' ? 'skillDisable' : 'skillEnable'
    const need = Number(matrix[key] ?? 2)
    if (Number(opts.confirmLevel ?? 0) < need) return { ok: false, code: 'E_CONFIRM', need }
    s.status = status
    if (opts.deferPersist === true) return { ok: true, deferred: true }
    this.#persistSkills()
    await this.rebuildIndex()
    return { ok: true }
  }

  /** 物理删除（二级确认）。`opts.deferPersist` 语义同 `setPinned`。 */
  async deleteSkill(skillId, opts = {}) {
    const s = this.skills.get(String(skillId))
    if (!s) return { ok: false, code: 'E_NOT_FOUND' }
    const need = Number(this.cfg?.console?.requireConfirm?.delete ?? 2)
    if (Number(opts.confirmLevel ?? 0) < need) return { ok: false, code: 'E_CONFIRM', need }
    this.skills.delete(s.skill_id)
    if (opts.deferPersist === true) return { ok: true, deferred: true, bodyFile: this.bodyFile(s.skill_id) }
    try { writeFileSync(this.bodyFile(s.skill_id), '', 'utf8') } catch { /* ignore */ }
    this.#persistSkills()
    await this.rebuildIndex()
    return { ok: true }
  }

  async deletePref(prefId, opts = {}) {
    const p = this.prefs.get(String(prefId))
    if (!p) return { ok: false, code: 'E_NOT_FOUND' }
    const need = Number(this.cfg?.console?.requireConfirm?.delete ?? 2)
    if (Number(opts.confirmLevel ?? 0) < need) return { ok: false, code: 'E_CONFIRM', need }
    this.prefs.delete(p.pref_id)
    if (opts.deferPersist === true) return { ok: true, deferred: true }
    this.#persistPrefs()
    await this.rebuildIndex()
    return { ok: true }
  }

  /** 偏好复核：恢复（重置时间戳）或淘汰（停用）。`opts.deferPersist` 语义同 `setPinned`。 */
  async reviewPref(prefId, action, opts = {}) {
    const p = this.prefs.get(String(prefId))
    if (!p) return { ok: false, code: 'E_NOT_FOUND' }
    const need = Number(this.cfg?.console?.requireConfirm?.prefReview ?? 1)
    if (Number(opts.confirmLevel ?? 0) < need) return { ok: false, code: 'E_CONFIRM', need }
    if (action === 'restore') {
      p.status = 'active'
      p.last_reinforced = this.clock.now()
    } else if (action === 'retire') {
      p.status = 'disabled'
    } else {
      return { ok: false, code: 'E_SCHEMA', reason: 'unknown_action' }
    }
    if (opts.deferPersist === true) return { ok: true, deferred: true }
    this.#persistPrefs()
    await this.rebuildIndex()
    return { ok: true }
  }

  /** 停用满 90 天未恢复 → 物理删除候选。 */
  retiredPrefCandidates() {
    const days = Number(this.cfg?.prefs?.decayDays ?? 90)
    const now = this.clock.now()
    return this.listPrefs().filter((p) => p.status === 'disabled' && now - p.last_reinforced > days * DAY_MS)
  }

  // ── 偏好治理（SPEC §5.2 容量 / §9.3 双路径与冲突） ───────────────────────

  /**
   * 偏好容量检查（SPEC §5.2）：全局 ≤30、单域 ≤20。
   * 超限只生成治理待办，**不自动淘汰**（不变式 ④：写入一律人工确认）。
   * @returns {{globalCount:number, domainCount:number, globalOver:boolean, domainOver:boolean}}
   */
  checkPrefCapacity(domainId) {
    const globalMax = Number(this.cfg?.prefs?.globalMax ?? 30)
    const domainMax = Number(this.cfg?.prefs?.domainMax ?? 20)
    const all = [...this.prefs.values()]
    const globalCount = all.filter((p) => p.scope === 'global').length
    const domainCount = all.filter((p) => p.scope !== 'global' && p.domain_id === String(domainId)).length
    const globalOver = globalCount > globalMax
    const domainOver = domainCount > domainMax
    if (globalOver) {
      this.addTodo({
        kind: 'pref_capacity',
        scope: 'global',
        count: globalCount,
        cap: globalMax,
        reason: 'global_capacity_exceeded',
      })
    }
    if (domainOver) {
      this.addTodo({
        kind: 'pref_capacity',
        domain_id: String(domainId),
        count: domainCount,
        cap: domainMax,
        reason: 'domain_capacity_exceeded',
      })
    }
    return { globalCount, domainCount, globalOver, domainOver }
  }

  /**
   * 双路径互斥（SPEC §9.3）：条目已由 `mem:apply` 沉淀为项目约定 →
   * 自动停用本插件侧副本，并生成治理待办供清理。
   * 本插件对两单数据零直接写，仅停用自己注册表里的副本。
   */
  async markMemApplied(prefId) {
    const p = this.prefs.get(String(prefId))
    if (!p) return { ok: false, code: 'E_NOT_FOUND' }
    p.mem_applied = true
    p.status = 'disabled'
    this.#persistPrefs()
    this.addTodo({
      kind: 'mem_applied_cleanup',
      pref_id: p.pref_id,
      reason: '已沉淀为项目约定，插件侧副本自动停用',
    })
    await this.rebuildIndex()
    return { ok: true, pref_id: p.pref_id }
  }

  /**
   * 与 v6.4 画像冲突（SPEC 不变式 ⑪ / §9.3）：**不自动裁决**，
   * 两端保留原文，仅生成治理待办交人工处置。
   */
  async registerConflict(prefId, o = {}) {
    const p = this.prefs.get(String(prefId))
    if (!p) return { ok: false, code: 'E_NOT_FOUND' }
    const profileText = String(o.profileText ?? '')
    if (!profileText) return { ok: false, code: 'E_SCHEMA', reason: 'profile_text_required' }
    this.addTodo({
      kind: 'pref_conflict',
      pref_id: p.pref_id,
      domain_id: p.domain_id,
      source: String(o.source ?? 'memory.profile'),
      pref_text: p.text,
      profile_text: profileText,
      reason: '与画像冲突，两端保留待人工裁决',
    })
    return { ok: true, pref_id: p.pref_id }
  }

  // ── 测试辅助（仅测试使用，不进通道） ─────────────────────────────────────
  async upsertSkillForTest(skill) {
    return this.putSkill(skill, skill.body ?? '')
  }

  upsertPrefForTest(pref) {
    return this.putPref(pref)
  }

  /** 只改正文、不改注册表哈希 → 模拟外部篡改。 */
  corruptBodyForTest(skillId, newBody) {
    writeFileSync(this.bodyFile(skillId), newBody, 'utf8')
  }

  // ── 决策日志 ────────────────────────────────────────────────────────────
  decisionLogFile(month = null) {
    const d = new Date(this.clock.wallNow())
    const m = month ?? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
    return this.p('metrics', `decisions_${m}.jsonl`)
  }

  turnsLogFile() {
    return this.p('metrics', 'turns.jsonl')
  }

  /** 追加决策日志（单行 ≤ 4000 字节，超限逐级裁剪）。 */
  appendDecision(row) {
    const f = this.decisionLogFile()
    let json = JSON.stringify(row)
    if (Buffer.byteLength(json, 'utf8') <= 4000) {
      this.#appendLine(f, json)
      return { bytes: Buffer.byteLength(json, 'utf8'), trimmed: false }
    }
    const drop = ['note', 'text_preview', 'filler', 'query_text', 'debug']
    for (const k of drop) {
      if (k in row) { delete row[k]; json = JSON.stringify(row) }
      if (Buffer.byteLength(json, 'utf8') <= 4000) {
        this.#appendLine(f, json)
        return { bytes: Buffer.byteLength(json, 'utf8'), trimmed: true }
      }
    }
    // 仍超限：硬裁剪可选明细
    if (row.skills) row.skills.candidates = (row.skills.candidates ?? []).slice(0, 4)
    if (row.prefs) row.prefs.injected = (row.prefs.injected ?? []).slice(0, 10)
    json = JSON.stringify(row)
    if (Buffer.byteLength(json, 'utf8') > 4000) {
      json = JSON.stringify({ turn_id: row.turn_id, agent: row.agent, ts: row.ts, _truncated: true })
    }
    this.#appendLine(f, json)
    return { bytes: Buffer.byteLength(json, 'utf8'), trimmed: true }
  }

  #appendLine(file, line) {
    appendFileSync(file, line + '\n', 'utf8')
  }

  /** 每日首次启动巡检（TTL 清理 / 草案归档 / 复核待办）。 */
  dailySweep() {
    const out = { decayed: [], retired: [], archived: 0 }
    for (const p of this.decayedPrefs()) {
      const row = this.prefs.get(p.pref_id)
      if (row) {
        row.status = 'disabled'
        out.decayed.push(row.pref_id)
        this.addTodo({ kind: 'pref_review', pref_id: row.pref_id })
      }
    }
    if (out.decayed.length) this.#persistPrefs()
    out.retired = this.retiredPrefCandidates().map((p) => p.pref_id)
    for (const c of this.retireCandidates()) this.addTodo({ kind: 'skill_retire', skill_id: c.skill_id })
    return out
  }

  /** 版本锁条目（本单负责的部分）。 */
  versionsLock(extra = {}) {
    return {
      suite_version: '1.0.0',
      vec_dim: 512,
      embed_model: 'bge-small-zh-v1.5',
      skill_package_format: 1,
      fastpath_rule_version: RULE_VERSION,
      fastpath_case_set_sha256: extra.fastpath_case_set_sha256 ?? null,
      coop_protocol_version: 1,
      risk_high_threshold: Number(this.cfg?.riskHighThreshold ?? 70),
      gray_rounds: Number(this.cfg?.prefs?.grayRounds ?? 5),
    }
  }

  /** 数据根自检摘要。 */
  health() {
    return {
      root: this.root,
      skills: this.skills.size,
      prefs: this.prefs.size,
      indexRows: this.listIndexIds().length,
      pinned: [...this.skills.values()].filter((s) => s.pinned).map((s) => s.skill_id),
      todos: this.todos.length,
      budgets: { skillsIndex: BUDGETS.skillsIndex, prefs: BUDGETS.prefs, pinnedBody: BUDGETS.pinnedBody },
      ruleVersion: RULE_VERSION,
    }
  }

  /** 文本哈希（查询摘要用）。 */
  digest(text) {
    return 'sha256:' + hashText(String(text ?? '')).slice(0, 16)
  }
}
