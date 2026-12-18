// DSH 全家桶 —— 进化引擎 · packages 模块（技能包导入 / 导出）
//
// SPEC §10 技能包导入导出。
//
// §10.1 包格式：ZIP，`<package>.zip/{manifest.json, skills/<skill_id>.md}`；
//   格式版本入版本锁，跨两个及以上主版本不保证兼容 → `E_PACKAGE_INVALID` 拒绝并提示升级。
//   manifest.json 四类内容：格式版本、技能清单、来源声明、脱敏标记。
//
// §10.2 导入七步（任一步失败整包拒绝，暂存区隔离留证）：
//   ①暂存 `registry/packages/` 隔离，签认前不入注册表
//   ②哈希校验（清单与正文逐条 sha256）
//   ③风险扫描（六类高危定级规则，不确定就高）
//   ④描述质量门禁（20–100 字、中文覆盖主要触发语义、中英双写）
//   ⑤逐条签认（>20 条时高危结果逐条呈现并逐条签认，禁止一键全部接受，未签认入观察态）
//   ⑥观察态入库
//   ⑦写链路落盘与审计
//   暂存区双上限 30 天 / 500 MB，先到清理最旧；自动发现类导入首次出现高危技能记 P2 告警。
//
// §10.3 导出：默认脱敏（剔除个人画像引用、项目路径与绝对路径，替换为占位符），
//   manifest 标注脱敏标记，导出附技能清单与逐条哈希、落盘后校验；
//   非脱敏导出须 admin 二级确认并写审计；**导出包不包含偏好卡**。
//
// 裁定 EV-14（ZIP 解包不引入第三方依赖）
//   本机 profile 内没有 `jszip`/`adm-zip`/`yauzl`，宿主 Node 亦未内置 ZIP。
//   实现：自写**只读** ZIP 解析器（仅支持 `stored` 与 `deflate` 两种方法、仅支持
//   central directory 寻址、拒绝加密位与 ZIP64 之外的多盘标记）。
//   理由：不新增运行时依赖即可满足 §10.1 的 `{manifest.json, skills/*.md}` 两类条目读取；
//   解析器只读不写，导出走自写的 `stored` 归档器（同文件内 `#buildZip`），字节可复算。
//   超出能力范围（加密、ZIP64、其它压缩方法）一律按 `E_PACKAGE_INVALID` 拒绝并留证，不猜。
//
// 裁定 EV-15（`manifest.json` 键名字面量，附录 B U-11 未给值）
//   四个必需键：`format_version`（整数）、`skills`（数组，每项 `{skill_id, name, trigger_desc, body_sha256, source, risk_level?}`）、
//   `origin`（来源声明字符串）、`redacted`（布尔脱敏标记）。
//   理由：SPEC 只给了「四类内容」，未给键名；取最小可校验集合，与 §10.1 的目录布局一一对应。
//   缺任一键 → `E_PACKAGE_INVALID`。
//
// 裁定 EV-16（格式版本兼容判据）
//   `format_version` 为整数主版本。**跨两个及以上主版本**（`Math.abs(next - cur) >= 2`）
//   一律拒绝并提示升级；跨一个主版本允许导入但降级为「仅观察态、需人工复核」。

import path from 'node:path'
import { existsSync, readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs'
import { inflateRawSync } from 'node:zlib'

import { sha256, hashText, appendJsonlSync } from '../shared/fsx.js'
import { estimateTokens } from '../shared/budget.js'

/** 当前技能包格式版本（入版本锁）。 */
export const PACKAGE_FORMAT = 1

/** §10.1 目录布局常量。 */
const MANIFEST_NAME = 'manifest.json'
const SKILLS_PREFIX = 'skills/'

/** 六类高危能力关键词（§10.2 第 ③ 步；判定不确定一律按高危处理）。 */
export const HIGH_RISK_PATTERNS = Object.freeze([
  { id: 'write_delete', label: '写入或删除数据', re: /(删除|删掉|清空|覆盖|写入|保存为|rm\s+-rf|drop\s+table|delete\s+from|truncate)/i },
  { id: 'exec', label: '执行命令或脚本', re: /(执行命令|运行脚本|跑命令|shell|powershell|bash|cmd\.exe|exec\(|spawn\(|subprocess|os\.system)/i },
  { id: 'pay', label: '发起支付或下单', re: /(支付|付款|下单|扣款|转账|checkout|payment|stripe|paypal)/i },
  { id: 'send', label: '对外发送消息或邮件', re: /(发送邮件|发邮件|发送消息|群发|短信|邮件通知|send\s+mail|smtp|webhook)/i },
  { id: 'syscfg', label: '修改系统或安全配置', re: /(修改系统|系统配置|安全配置|防火墙|注册表|权限设置|chmod|chown|sudo|registry)/i },
  { id: 'secret', label: '访问凭据与密钥', re: /(密钥|凭据|密码|令牌|token|api[_\s-]?key|secret|credential|password|private\s+key)/i },
])

export class SkillPackages {
  /**
   * @param {object} deps
   * @param {import('./core.js').EvolveCore} deps.core
   * @param {object} [deps.cfg]
   * @param {object} [deps.log]
   * @param {import('../shared/audit.js').WriteChannel} [deps.wc]
   */
  constructor(deps = {}) {
    this.core = deps.core
    this.cfg = deps.cfg ?? {}
    this.log = deps.log ?? { warn() {}, error() {}, info() {} }
    this.wc = deps.wc ?? null
    this.root = this.core.root
    /** @type {Map<string, object>} 暂存包 id → 暂存记录 */
    this.staged = new Map()
    this.#loadStaging()
  }

  // ── 布局 ────────────────────────────────────────────────────────────────

  stagingDir() {
    return this.core.p('registry', 'packages')
  }

  stagingFile() {
    return path.join(this.stagingDir(), 'staging.json')
  }

  #loadStaging() {
    const f = this.stagingFile()
    if (!existsSync(f)) return
    try {
      const raw = JSON.parse(readFileSync(f, 'utf8'))
      for (const row of raw?.staged ?? []) this.staged.set(String(row.package_id), row)
    } catch (e) {
      this.log.warn?.('[dsh-suite-evolve] staging.json 读取失败', e?.message)
    }
  }

  #persistStaging() {
    try {
      writeFileSync(this.stagingFile(), JSON.stringify({ staged: [...this.staged.values()] }, null, 2), 'utf8')
    } catch (e) {
      this.log.warn?.('[dsh-suite-evolve] staging.json 写入失败', e?.message)
    }
  }

  /** 暂存清单（供 `ev:health` 与面板读取）。 */
  staging() {
    return [...this.staged.values()].map((r) => ({ ...r }))
  }

  /**
   * 测试/巡检用：按 package_id 覆写暂存记录的可变字段（仅 `staged_at` 等元数据）。
   * 不接受 `state`/`skills` 覆写，避免绕过导入七步。
   */
  touchStaged(packageId, patch = {}) {
    const rec = this.staged.get(String(packageId))
    if (!rec) return null
    if ('staged_at' in patch) rec.staged_at = Number(patch.staged_at)
    this.#persistStaging()
    return { ...rec }
  }

  // ── 导入七步 ────────────────────────────────────────────────────────────

  /**
   * 第 ①–④ 步：暂存 + 哈希校验 + 风险扫描 + 描述质量门禁。
   * 任一步失败整包拒绝并留证（暂存区保留 `rejected` 记录）。
   *
   * @param {Buffer|Uint8Array|string} zip  ZIP 字节，或 ZIP 文件路径
   * @param {object} [o]
   * @param {string} [o.origin]  来源声明（`manual` / `auto_discovered` / `imported`）
   * @param {boolean} [o.autoDiscovered]  自动发现类导入（首次高危记 P2 告警）
   * @returns {Promise<{ok:boolean, code?:string, reason?:string, package_id?:string, staged?:object}>}
   */
  async stage(zip, o = {}) {
    const buf = typeof zip === 'string' ? readFileSync(zip) : Buffer.from(zip ?? new Uint8Array())
    const packageId = `PK-${hashText(String(buf.length) + ':' + Buffer.from(buf.subarray(0, 4096)).toString('base64')).slice(0, 12)}`
    const dir = path.join(this.stagingDir(), packageId)
    const record = {
      package_id: packageId,
      state: 'staging',
      origin: String(o.origin ?? 'imported'),
      bytes: buf.length,
      staged_at: this.core.clock.wallNow(),
      skills: [],
      rejections: [],
      p2_alerts: [],
    }

    // ① 暂存隔离
    try {
      mkdirSync(dir, { recursive: true })
      writeFileSync(path.join(dir, 'package.zip'), buf)
    } catch (e) {
      return { ok: false, code: 'E_PACKAGE_INVALID', reason: `暂存失败：${e?.message}` }
    }

    const reject = (reason, detail) => {
      record.state = 'rejected'
      record.rejections.push({ reason, detail: detail ?? null })
      this.staged.set(packageId, record)
      this.#persistStaging()
      this.#audit({ event: 'package_rejected', package_id: packageId, reason })
      return { ok: false, code: 'E_PACKAGE_INVALID', reason, package_id: packageId, staged: record }
    }

    // 解包（只读解析器；能力范围外一律拒绝）
    // P1-7：把本包的暂存目录作为基准目录传下去，条目名净化后的前缀比对（path.relative）
    // 即可证明「规范化结果落在暂存目录之内」。
    let entries
    try {
      entries = readZipEntries(buf, { baseDir: dir })
    } catch (e) {
      return reject(`ZIP 解析失败：${e?.message}`, { code: e?.code ?? null })
    }

    const manifestEntry = entries.find((e) => e.name === MANIFEST_NAME || e.name === `./${MANIFEST_NAME}`)
    if (!manifestEntry) return reject('缺少 manifest.json', { entries: entries.map((e) => e.name).slice(0, 20) })

    let manifest
    try {
      manifest = JSON.parse(manifestEntry.text)
    } catch (e) {
      return reject(`manifest.json 非合法 JSON：${e?.message}`)
    }

    // 裁定 EV-15 / EV-16：四类内容键 + 格式版本判据
    for (const key of ['format_version', 'skills', 'origin', 'redacted']) {
      if (!(key in manifest)) return reject(`manifest 缺少必需键 ${key}（裁定 EV-15）`)
    }
    // 格式版本必须是 JSON number：显式拒绝字符串/布尔/数组，避免 Number() 隐式转换
    // 把 `"1"`、`" 1 "`、`true`、`[1]` 误判为合法版本。
    if (typeof manifest.format_version !== 'number') {
      return reject(`format_version 必须为数字（实际 ${typeof manifest.format_version}）`, {
        format_version: manifest.format_version ?? null,
      })
    }
    const fmt = manifest.format_version
    if (!Number.isInteger(fmt) || fmt <= 0) return reject('format_version 必须为正整数')
    if (Math.abs(fmt - PACKAGE_FORMAT) >= 2) {
      return reject(`技能包格式版本 ${fmt} 与当前 ${PACKAGE_FORMAT} 跨两个及以上主版本，需升级插件后重试`, { format_version: fmt, current: PACKAGE_FORMAT })
    }
    if (!Array.isArray(manifest.skills) || manifest.skills.length === 0) {
      return reject('manifest.skills 必须为非空数组')
    }

    // ② 哈希校验（清单与正文逐条 sha256）
    for (const s of manifest.skills) {
      const id = String(s.skill_id ?? '')
      if (!id) return reject('技能清单项缺少 skill_id')
      const bodyEntry = entries.find((e) => e.name === `${SKILLS_PREFIX}${id}.md` || e.name === `./${SKILLS_PREFIX}${id}.md`)
      if (!bodyEntry) return reject(`缺少正文 skills/${id}.md`)
      const got = sha256(Buffer.from(bodyEntry.text, 'utf8'))
      if (s.body_sha256 && String(s.body_sha256) !== got) {
        return reject(`正文哈希不符：${id}`, { want: String(s.body_sha256), got })
      }
      s._body = bodyEntry.text
      s._body_sha256 = got
    }

    // ③ 风险扫描（六类高危；判定不确定就高）
    const riskHigh = Number(this.cfg?.riskHighThreshold ?? 70)
    for (const s of manifest.skills) {
      const text = `${s.trigger_desc ?? ''}\n${s._body ?? ''}`
      const hits = HIGH_RISK_PATTERNS.filter((p) => p.re.test(text)).map((p) => ({ id: p.id, label: p.label }))
      const declared = Number(s.risk_level ?? 0)
      // fail-safe 就高：命中任一高危能力或声明值不足，一律抬到 ≥ 阈值；无命中但声明高危则保留声明值。
      s.risk_level = hits.length > 0 || declared >= riskHigh ? Math.max(declared, riskHigh) : declared
      s.high_risk = s.risk_level >= riskHigh
      s.risk_hits = hits
      // 不确定即高：正文含绝对路径、盘符路径或围栏代码块但未命中关键词表时，按高危处理。
      // 说明：fenced 代码块用 ` ``` ` 判定（行首或任意位置三反引号）；裸绝对路径只认
      // POSIX 系统根目录与 Windows 盘符，避免把「/api/v1」这类 URL 路径误判。
      if (!s.high_risk && /([A-Za-z]:\\|(?:^|[\s`'(])\/(?:Users|home|var|opt|etc|tmp|srv|mnt|data|root)\/|```)/.test(text)) {
        s.risk_level = riskHigh
        s.high_risk = true
        s.risk_hits = [...hits, { id: 'uncertain', label: '含路径或代码块，判定不确定按高危处理' }]
      }
    }

    // ④ 描述质量门禁（20–100 字、中文覆盖主要触发语义、中英双写）
    const minChars = Number(this.cfg?.skills?.descMinChars ?? 20)
    const maxChars = Number(this.cfg?.skills?.descMaxChars ?? 100)
    for (const s of manifest.skills) {
      const desc = String(s.trigger_desc ?? '')
      const n = [...desc].length
      if (n < minChars || n > maxChars) {
        return reject(`描述质量不达标：${s.skill_id}（${n} 字，要求 ${minChars}–${maxChars} 字）`)
      }
      if (!/[\u4e00-\u9fa5]/.test(desc)) {
        return reject(`描述质量不达标：${s.skill_id} 须含中文（覆盖主要触发语义，纯英文须中英双写）`)
      }
      if (!/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(String(s.name ?? ''))) {
        return reject(`技能 name 不合规：${s.skill_id}（须匹配 ^[A-Za-z][A-Za-z0-9_]{0,63}$）`)
      }
    }

    // 记录暂存（含逐条签认状态；第 ⑤ 步在 accept() 里执行）
    record.format_version = fmt
    record.origin_declared = String(manifest.origin)
    record.redacted = manifest.redacted === true
    record.skills = manifest.skills.map((s) => ({
      skill_id: String(s.skill_id),
      name: String(s.name),
      source: String(s.source ?? 'imported'),
      trigger_desc: String(s.trigger_desc),
      risk_level: Number(s.risk_level),
      high_risk: s.high_risk === true,
      risk_hits: s.risk_hits ?? [],
      body_sha256: s._body_sha256,
      body_tokens: estimateTokens(String(s._body ?? '')),
      body: String(s._body ?? ''),
      signed: false,
      status: 'gray',
    }))
    record.skill_count = record.skills.length
    record.high_risk_count = record.skills.filter((s) => s.high_risk).length
    record.requires_per_item_sign = record.skill_count > Number(this.cfg?.packages?.signPerAbove ?? 20)
    if (o.autoDiscovered === true && record.high_risk_count > 0) {
      record.p2_alerts.push('自动发现类导入首次出现高危技能')
      this.#audit({ event: 'p2_alert', package_id: packageId, level: 'P2', reason: 'auto_discovered_high_risk' })
    }
    this.staged.set(packageId, record)
    this.#persistStaging()
    this.#audit({ event: 'package_staged', package_id: packageId, skills: record.skill_count, high_risk: record.high_risk_count })
    return { ok: true, package_id: packageId, staged: record }
  }

  /**
   * 第 ⑤–⑦ 步：逐条签认 → 观察态入库 → 写链路落盘与审计。
   *
   * §10.2 第 ⑤ 步：导入 > 20 条时高危判定结果须逐条呈现并逐条签认，
   * **禁止「一键全部接受」**，未签认工具进入观察态不参与任何注入。
   *
   * @param {string} packageId
   * @param {object} [o]
   * @param {string[]} [o.signed]  已逐条签认的 skill_id 列表
   * @param {boolean} [o.acceptAll]  「一键全部接受」——一律拒绝
   * @param {string} [o.role]
   * @param {number} [o.confirmLevel]
   */
  async accept(packageId, o = {}) {
    const rec = this.staged.get(String(packageId))
    if (!rec) return { ok: false, code: 'E_NOT_FOUND', reason: 'package_not_staged' }
    if (rec.state === 'rejected') return { ok: false, code: 'E_PACKAGE_INVALID', reason: 'package_rejected' }
    if (o.acceptAll === true) {
      return { ok: false, code: 'E_SCHEMA', reason: '禁止「一键全部接受」：须逐条签认（SPEC §10.2 第 ⑤ 步）' }
    }
    const need = Number(this.cfg?.console?.requireConfirm?.packageAccept ?? 2)
    const given = Number(o.confirmLevel ?? 0)
    if (given < need) return { ok: false, code: 'E_CONFIRM', need, given }

    const signed = new Set((o.signed ?? []).map((x) => String(x)))
    if (rec.requires_per_item_sign && signed.size === 0) {
      return { ok: false, code: 'E_SCHEMA', reason: `导入 ${rec.skill_count} 条 > ${this.cfg?.packages?.signPerAbove ?? 20}，须逐条签认` }
    }
    // 高危技能必须逐条出现在 signed 列表里；未签认一律保持观察态、不入库。
    const unsignedHighRisk = rec.skills.filter((s) => s.high_risk && !signed.has(s.skill_id))
    if (unsignedHighRisk.length > 0) {
      return {
        ok: false,
        code: 'E_SCHEMA',
        reason: `高危技能须逐条签认，未签认 ${unsignedHighRisk.length} 条`,
        unsigned: unsignedHighRisk.map((s) => s.skill_id),
      }
    }
    // 签认列表必须真实存在于本包：防「签认了不存在的 id」把 requires_per_item_sign 绕过。
    const known = new Set(rec.skills.map((s) => s.skill_id))
    const unknown = [...signed].filter((id) => !known.has(id))
    if (unknown.length > 0) {
      return { ok: false, code: 'E_SCHEMA', reason: `签认列表含本包不存在的技能：${unknown.join(',')}`, unknown }
    }

    const accepted = []
    const pending = []
    for (const s of rec.skills) {
      if (signed.size > 0 && !signed.has(s.skill_id)) {
        pending.push(s.skill_id)
        continue
      }
      s.signed = true
      await this.core.putSkill({
        skill_id: s.skill_id,
        name: s.name,
        source: 'imported',
        trigger_desc: s.trigger_desc,
        pinned: false,
        enabled: true,
        risk_level: s.risk_level,
        status: 'gray',
        use_count_30d: 0,
        hit_count_30d: 0,
      }, s.body)
      accepted.push(s.skill_id)
    }
    rec.state = 'accepted'
    rec.accepted_at = this.core.clock.wallNow()
    rec.accepted_ids = accepted
    rec.pending_ids = pending
    this.#persistStaging()
    this.#audit({ event: 'package_accepted', package_id: packageId, accepted: accepted.length, pending: pending.length })
    return { ok: true, package_id: packageId, accepted, pending, high_risk: rec.high_risk_count }
  }

  /** 整包拒绝（暂存区留证，不删除）。 */
  async reject(packageId, o = {}) {
    const rec = this.staged.get(String(packageId))
    if (!rec) return { ok: false, code: 'E_NOT_FOUND', reason: 'package_not_staged' }
    const need = Number(this.cfg?.console?.requireConfirm?.packageAccept ?? 2)
    if (Number(o.confirmLevel ?? 0) < need) return { ok: false, code: 'E_CONFIRM', need }
    rec.state = 'rejected'
    rec.rejections.push({ reason: String(o.reason ?? 'manual_reject'), detail: null })
    this.#persistStaging()
    this.#audit({ event: 'package_rejected', package_id: packageId, reason: String(o.reason ?? 'manual_reject') })
    return { ok: true, package_id: packageId }
  }

  // ── 导出 ────────────────────────────────────────────────────────────────

  /**
   * 默认脱敏导出（§10.3）：剔除个人画像引用、项目路径与绝对路径，替换为占位符；
   * manifest 标注脱敏标记；附技能清单与逐条哈希；落盘后校验。
   * **导出包不包含偏好卡。**
   *
   * @param {string[]} skillIds
   * @param {{redact?:boolean, outDir?:string}} [o]
   */
  async export(skillIds, o = {}) {
    const redact = o.redact !== false && this.cfg?.packages?.exportRedact !== false
    const ids = (skillIds ?? []).map((x) => String(x))
    const skills = []
    const missing = []
    for (const id of ids) {
      const s = this.core.getSkill(id)
      if (!s) { missing.push(id); continue }
      const body = this.core.loadBody(id)
      if (!body.ok) { missing.push(id); continue }
      const text = redact ? redactText(body.body) : body.body
      const desc = redact ? redactText(s.trigger_desc) : s.trigger_desc
      skills.push({
        skill_id: s.skill_id,
        name: s.name,
        source: s.source,
        trigger_desc: desc,
        risk_level: s.risk_level,
        body: text,
        body_sha256: sha256(Buffer.from(text, 'utf8')),
      })
    }
    if (missing.length) return { ok: false, code: 'E_NOT_FOUND', reason: `技能不存在或正文不可读：${missing.join(',')}` }

    const manifest = {
      format_version: PACKAGE_FORMAT,
      skills: skills.map((s) => ({
        skill_id: s.skill_id,
        name: s.name,
        source: s.source,
        trigger_desc: s.trigger_desc,
        risk_level: s.risk_level,
        body_sha256: s.body_sha256,
      })),
      origin: 'dsh-suite-evolve export',
      redacted: redact,
      // 裁定 EV-17：导出包**不包含偏好卡**（§10.3「偏好属个人数据不出插件数据目录」）。
      prefs_included: false,
      exported_at: this.core.clock.wallNow(),
    }
    const files = [
      { name: MANIFEST_NAME, text: JSON.stringify(manifest, null, 2) },
      ...skills.map((s) => ({ name: `${SKILLS_PREFIX}${s.skill_id}.md`, text: s.body })),
    ]
    // P1-7 写侧：`buildZip` 现在会拒绝非法条目名（如技能 id 含 `/`、`..`、盘符），
    // 这里转成结构化失败而不是把裸异常抛给调用方。
    let buf
    try {
      buf = buildZip(files)
    } catch (e) {
      return { ok: false, code: e?.code ?? 'E_PACKAGE_INVALID', reason: `导出包条目非法：${e?.message}` }
    }
    const outDir = o.outDir ?? path.join(this.stagingDir(), 'exports')
    mkdirSync(outDir, { recursive: true })
    const file = path.join(outDir, `skills-export-${this.core.clock.wallNow()}.zip`)
    writeFileSync(file, buf)
    // 落盘后校验：重解析一次并逐条比对哈希。
    const check = readZipEntries(readFileSync(file))
    const okHash = skills.every((s) => {
      const e = check.find((x) => x.name === `${SKILLS_PREFIX}${s.skill_id}.md`)
      return !!e && sha256(Buffer.from(e.text, 'utf8')) === s.body_sha256
    })
    // P1-5：导出函数的真实产物是「落盘的 ZIP」+「包内条目」，没有 `exports` 字段。
    // 这里把条目元信息（名字、字节数、sha256）一并返回，供 `evolve/api.js` 的
    // `package_export_raw` 填 `payload.exports`——元信息进 JSON，二进制只留在文件里。
    const entries = check.map((e) => ({
      name: e.name,
      bytes: Buffer.byteLength(e.text, 'utf8'),
      sha256: sha256(Buffer.from(e.text, 'utf8')),
    }))
    this.#audit({ event: 'package_exported', file, skills: skills.length, redacted: redact, hash_ok: okHash })
    return {
      ok: true,
      file,
      file_name: path.basename(file),
      bytes: buf.length,
      sha256: sha256(buf),
      redacted: redact,
      skills: skills.length,
      hash_ok: okHash,
      entries,
      manifest,
    }
  }

  /** 非脱敏导出：须 admin 二级确认并写审计。 */
  async exportRaw(packageId, o = {}) {
    const need = Number(this.cfg?.console?.requireConfirm?.packageExportRaw ?? 2)
    const given = Number(o.confirmLevel ?? 0)
    if (given < need) return { ok: false, code: 'E_CONFIRM', need, given }
    const ids = o.skillIds ?? this.core.listSkills().map((s) => s.skill_id)
    const r = await this.export(ids, { redact: false, outDir: o.outDir })
    if (!r.ok) return r
    this.#audit({ event: 'package_export_raw', package_id: packageId ?? null, file: r.file, role: 'admin' })
    return { ...r, raw: true }
  }

  // ── 暂存区双上限巡检（30 天 / 500 MB，先到清理最旧） ─────────────────────

  /** @returns {{removed:string[], bytesFreed:number}} */
  sweepStaging() {
    const days = Number(this.cfg?.packages?.stagingDays ?? 30)
    const maxMb = Number(this.cfg?.packages?.stagingMb ?? 500)
    const now = this.core.clock.wallNow()
    const rows = [...this.staged.values()].sort((a, b) => Number(a.staged_at ?? 0) - Number(b.staged_at ?? 0))
    const removed = []
    let bytes = 0
    const remove = (rec, reason) => {
      const dir = path.join(this.stagingDir(), rec.package_id)
      try {
        if (existsSync(dir)) rmSync(dir, { recursive: true, force: true })
      } catch (e) {
        this.log.warn?.('[dsh-suite-evolve] 暂存目录清理失败', e?.message)
      }
      bytes += Number(rec.bytes ?? 0)
      this.staged.delete(rec.package_id)
      removed.push(`${rec.package_id}:${reason}`)
    }
    // 先按 TTL
    for (const rec of [...rows]) {
      if (now - Number(rec.staged_at ?? 0) > days * 24 * 3600 * 1000) remove(rec, 'ttl')
    }
    // 再按容量
    let total = 0
    for (const rec of this.staged.values()) total += Number(rec.bytes ?? 0)
    for (const rec of [...this.staged.values()].sort((a, b) => Number(a.staged_at ?? 0) - Number(b.staged_at ?? 0))) {
      if (total <= maxMb * 1024 * 1024) break
      remove(rec, 'capacity')
      total -= Number(rec.bytes ?? 0)
    }
    if (removed.length) {
      this.#persistStaging()
      this.#audit({ event: 'staging_swept', removed: removed.length, bytes_freed: bytes })
    }
    return { removed, bytesFreed: bytes }
  }

  // ── 审计 ────────────────────────────────────────────────────────────────

  #audit(event) {
    try {
      appendJsonlSync(this.core.p('metrics', 'packages.jsonl'), { ts: this.core.clock.wallNow(), ...event })
    } catch {
      /* 审计失败不阻断主链路 */
    }
  }
}

// ---------------------------------------------------------------------------
// 脱敏
// ---------------------------------------------------------------------------

/** 剔除个人画像引用、项目路径与绝对路径，替换为占位符（§10.3）。 */
export function redactText(text) {
  let s = String(text ?? '')
  s = s.replace(/[A-Za-z]:\\[^\s`'"<>|]*/g, '<ABS_PATH>')
  s = s.replace(/(?:^|\s)\/(?:Users|home|var|opt|etc|tmp|srv|mnt|data)\/[^\s`'"<>|]*/g, ' <ABS_PATH>')
  s = s.replace(/@local\/[A-Za-z0-9._-]+/g, '<PROFILE_REF>')
  s = s.replace(/(?:画像|profile|用户偏好|user\s+profile)\s*[：:]\s*\S+/gi, '<PROFILE_REF>')
  s = s.replace(/(?:项目路径|project\s+root|工作区)\s*[：:]\s*\S+/gi, '<PROJECT_PATH>')
  return s
}

// ---------------------------------------------------------------------------
// 只读 ZIP 解析器（裁定 EV-14）
// ---------------------------------------------------------------------------

/** 条目名长度上限（宽松取 255，与常见归档器一致）。 */
const ENTRY_NAME_MAX = 255

/** Windows 绝对/UNC 形态：`C:`、`C:\x`、`C:/x`、`\\server\share`、`//server/share`。 */
function looksAbsolute(name) {
  if (path.posix.isAbsolute(name)) return true
  if (path.win32.isAbsolute(name)) return true
  return /^[A-Za-z]:/.test(name)
}

/** 是否含 `..` 路径段（同时按 `/` 与 `\` 切分，避免只查一种分隔符被绕过）。 */
function hasDotDotSegment(name) {
  return name.split(/[\\/]+/).some((seg) => seg === '..')
}

/**
 * 条目名净化与校验（P1-7 修复点）。
 *
 * zip slip 的根因是「把归档里的条目名当真路径直接用」：`readZipEntries` 原来直接把
 * central directory 里的名字 `.toString('utf8')` 就返回，调用方再拿它拼路径写文件。
 * 这里在**解析阶段**就把非法名挡掉，口径与仓库既有 `memory/api.js#withinDataRoot` 一致：
 * 用 `path.resolve` + `path.relative` 做前缀比对（不用 `includes('..')` 这种能被绕过的字符串判断）。
 *
 * @param {string} raw 归档内的原始条目名
 * @param {{baseDir?:string|null}} [o] `baseDir` 为解包基准目录（暂存目录）；缺省时跳过越界回退检查
 * @returns {{ok:true, name:string} | {ok:false, reason:string}}
 */
export function sanitizeEntryName(raw, o = {}) {
  let name = String(raw ?? '')
  if (name.length === 0) return { ok: false, reason: '条目名为空' }
  if (name.length > ENTRY_NAME_MAX) return { ok: false, reason: `条目名过长（${name.length} > ${ENTRY_NAME_MAX}）` }
  // NUL 字节与控制字符（含 CR/LF/TAB/DEL）：会让下游路径函数截断或被日志/命令行吞掉。
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(name)) return { ok: false, reason: '条目名含 NUL 或控制字符' }
  // URL 编码变体（%2e%2e / %2f / %5c / %00）：解码后再判，解码后与原名不一致一律拒绝。
  if (/%[0-9a-fA-F]{2}/.test(name)) {
    let decoded
    try {
      decoded = decodeURIComponent(name)
    } catch {
      return { ok: false, reason: '条目名含非法百分号编码' }
    }
    if (decoded !== name) return { ok: false, reason: '条目名含百分号编码（拒绝编码变体）' }
  }
  if (looksAbsolute(name)) return { ok: false, reason: '条目名为绝对路径（含盘符/UNC/根路径）' }
  if (hasDotDotSegment(name)) return { ok: false, reason: '条目名含 ".." 路径段' }
  // 兼容部分归档器的 `./` 前缀：先校验再归一，避免把合法包误杀（stage() 原本也接受 `./manifest.json`）。
  while (name.startsWith('./')) name = name.slice(2)
  if (name.length === 0) return { ok: false, reason: '条目名归一后为空' }
  if (name.includes('\\')) return { ok: false, reason: '条目名含反斜杠分隔符（不接受 Windows 风格路径）' }
  const baseDir = o.baseDir === undefined || o.baseDir === null ? null : path.resolve(String(o.baseDir))
  if (baseDir) {
    const abs = path.resolve(baseDir, name)
    const rel = path.relative(baseDir, abs)
    if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
      return { ok: false, reason: '条目名规范化后落在暂存目录之外' }
    }
  }
  return { ok: true, name }
}

/** 错误信息里的条目名截断（避免超长/异常字符污染日志与 responses）。 */
function clipName(name) {
  const s = String(name ?? '').replace(/[\u0000-\u001f\u007f]/g, '?')
  return s.length > 80 ? `${s.slice(0, 80)}…` : s
}

/**
 * §10.1 包格式白名单：只允许 `manifest.json` 与 `skills/*.md`，其余条目一律非法。
 * @param {string} name 已通过 `sanitizeEntryName` 的条目名
 */
export function isAllowedEntryName(name) {
  if (name === MANIFEST_NAME) return true
  if (!name.startsWith(SKILLS_PREFIX)) return false
  const rest = name.slice(SKILLS_PREFIX.length)
  // 只允许一级、安全字符集、且必须以 .md 结尾（`skills/a/b.md`、`skills/.md` 一律拒绝）。
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(rest) && rest.endsWith('.md') && !rest.includes('..')
}

/**
 * 读取 ZIP 的 central directory 并解压全部条目。
 * 仅支持 stored(0) 与 deflate(8)；加密位、ZIP64、多盘标记一律抛错（按 E_PACKAGE_INVALID 拒绝）。
 *
 * P1-7：每个条目名都先过 `sanitizeEntryName`（拒绝绝对路径、`..` 段、编码变体、控制字符、
 * 以及规范化后越出基准目录），再过 §10.1 白名单（仅 `manifest.json` 与 `skills/*.md`）。
 * 非法条目按既有 `zipErr` 风格抛结构化错误（`code='E_PACKAGE_INVALID'`），由 `stage()` 转成整包拒绝。
 *
 * @param {Buffer} buf
 * @param {{baseDir?:string|null}} [o] `baseDir` 为解包基准目录（如暂存目录）
 * @returns {{name:string, text:string, method:number, size:number}[]}
 */
export function readZipEntries(buf, o = {}) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf)
  const baseDir = o.baseDir ?? null
  if (b.length < 22) throw zipErr('ZIP 长度不足 22 字节')
  // End of central directory（从尾部回扫，最多 64 KiB 注释）
  let eocd = -1
  const floor = Math.max(0, b.length - 22 - 65535)
  for (let i = b.length - 22; i >= floor; i -= 1) {
    if (b.readUInt32LE(i) === 0x06054b50) { eocd = i; break }
  }
  if (eocd < 0) throw zipErr('未找到 End of central directory')
  const total = b.readUInt16LE(eocd + 10)
  const cdSize = b.readUInt32LE(eocd + 12)
  const cdOffset = b.readUInt32LE(eocd + 16)
  if (b.readUInt16LE(eocd + 4) !== 0 || b.readUInt16LE(eocd + 6) !== 0) {
    throw zipErr('多盘 ZIP 不支持')
  }
  if (cdOffset === 0xffffffff || cdSize === 0xffffffff || total === 0xffff) {
    throw zipErr('ZIP64 不支持（裁定 EV-14）')
  }
  if (cdOffset + cdSize > b.length) throw zipErr('central directory 越界')
  const out = []
  let p = cdOffset
  for (let n = 0; n < total; n += 1) {
    if (p + 46 > b.length) throw zipErr('central directory 条目越界')
    if (b.readUInt32LE(p) !== 0x02014b50) throw zipErr('central directory 签名错误')
    const flags = b.readUInt16LE(p + 8)
    const method = b.readUInt16LE(p + 10)
    const compSize = b.readUInt32LE(p + 20)
    const nameLen = b.readUInt16LE(p + 28)
    const extraLen = b.readUInt16LE(p + 30)
    const commentLen = b.readUInt16LE(p + 32)
    const localOffset = b.readUInt32LE(p + 42)
    if (flags & 0x0001) throw zipErr('加密 ZIP 不支持')
    if (flags & 0x0008) throw zipErr('data descriptor 形态不支持')
    if (method !== 0 && method !== 8) throw zipErr(`压缩方法 ${method} 不支持（仅 stored/deflate）`)
    const rawName = b.subarray(p + 46, p + 46 + nameLen).toString('utf8')
    // P1-7：条目名先净化（绝对路径 / `..` / 编码变体 / 控制字符 / 越出基准目录），
    // 再按 §10.1 白名单放行；任何一步不过即整包拒绝，绝不把归档里的名字当真路径用。
    const sane = sanitizeEntryName(rawName, { baseDir })
    if (!sane.ok) throw zipErr(`非法条目名「${clipName(rawName)}」：${sane.reason}`)
    const name = sane.name
    if (!isAllowedEntryName(name)) {
      throw zipErr(`非法条目「${clipName(name)}」：包内只允许 ${MANIFEST_NAME} 与 ${SKILLS_PREFIX}*.md（§10.1）`)
    }
    if (localOffset + 30 > b.length) throw zipErr(`local header 越界：${name}`)
    if (b.readUInt32LE(localOffset) !== 0x04034b50) throw zipErr(`local header 签名错误：${name}`)
    const lNameLen = b.readUInt16LE(localOffset + 26)
    const lExtraLen = b.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + lNameLen + lExtraLen
    if (dataStart + compSize > b.length) throw zipErr(`条目数据越界：${name}`)
    const raw = b.subarray(dataStart, dataStart + compSize)
    let text
    try {
      text = (method === 0 ? raw : inflateRawSync(raw)).toString('utf8')
    } catch (e) {
      throw zipErr(`解压失败：${name}（${e?.message}）`)
    }
    out.push({ name, text, method, size: text.length })
    p += 46 + nameLen + extraLen + commentLen
  }
  return out
}

function zipErr(msg) {
  const e = new Error(msg)
  e.code = 'E_PACKAGE_INVALID'
  return e
}

/**
 * 写一个最小 ZIP（stored 归档，字节可复算）。
 *
 * P1-7 写侧：entry 名同样要过净化 + 白名单，堵住「自己造出恶意包」这条路。
 * 传非法名一律抛结构化错误（E_PACKAGE_INVALID），不做静默净化——
 * 静默改名会让调用方以为写出去的就是它给的名字。
 *
 * @param {{name:string, text:string}[]} files
 * @returns {Buffer}
 */
export function buildZip(files) {
  if (!Array.isArray(files)) throw zipErr('buildZip 入参必须为数组')
  const seen = new Set()
  const entries = files.map((f) => {
    const checked = sanitizeEntryName(f?.name)
    if (!checked.ok) throw zipErr(`拒绝写入非法条目名「${clipName(f?.name)}」：${checked.reason}`)
    const name = checked.name
    if (!isAllowedEntryName(name)) {
      throw zipErr(`拒绝写入非法条目「${clipName(name)}」：包内只允许 ${MANIFEST_NAME} 与 ${SKILLS_PREFIX}*.md（§10.1）`)
    }
    if (seen.has(name)) throw zipErr(`条目名重复：${clipName(name)}`)
    seen.add(name)
    const data = Buffer.from(String(f.text ?? ''), 'utf8')
    return { name: Buffer.from(name, 'utf8'), data, crc: crc32(data) }
  })
  let localSize = 0
  let cdSize = 0
  for (const e of entries) {
    localSize += 30 + e.name.length + e.data.length
    cdSize += 46 + e.name.length
  }
  const buf = Buffer.alloc(localSize + cdSize + 22)
  let lp = 0
  const offsets = []
  for (const e of entries) {
    offsets.push(lp)
    buf.writeUInt32LE(0x04034b50, lp)
    buf.writeUInt16LE(20, lp + 4) // version needed
    buf.writeUInt16LE(0, lp + 6) // flags
    buf.writeUInt16LE(0, lp + 8) // stored
    buf.writeUInt16LE(0, lp + 10) // time
    buf.writeUInt16LE(0x21, lp + 12) // date
    buf.writeUInt32LE(e.crc, lp + 14)
    buf.writeUInt32LE(e.data.length, lp + 18)
    buf.writeUInt32LE(e.data.length, lp + 22)
    buf.writeUInt16LE(e.name.length, lp + 26)
    buf.writeUInt16LE(0, lp + 28)
    e.name.copy(buf, lp + 30)
    e.data.copy(buf, lp + 30 + e.name.length)
    lp += 30 + e.name.length + e.data.length
  }
  const cdStart = lp
  let cp = cdStart
  entries.forEach((e, i) => {
    buf.writeUInt32LE(0x02014b50, cp)
    buf.writeUInt16LE(20, cp + 4)
    buf.writeUInt16LE(20, cp + 6)
    buf.writeUInt16LE(0, cp + 8)
    buf.writeUInt16LE(0, cp + 10)
    buf.writeUInt16LE(0, cp + 12)
    buf.writeUInt16LE(0x21, cp + 14)
    buf.writeUInt32LE(e.crc, cp + 16)
    buf.writeUInt32LE(e.data.length, cp + 20)
    buf.writeUInt32LE(e.data.length, cp + 24)
    buf.writeUInt16LE(e.name.length, cp + 28)
    buf.writeUInt16LE(0, cp + 30)
    buf.writeUInt16LE(0, cp + 32)
    buf.writeUInt16LE(0, cp + 34)
    buf.writeUInt16LE(0, cp + 36)
    buf.writeUInt32LE(0, cp + 38)
    buf.writeUInt32LE(offsets[i], cp + 42)
    e.name.copy(buf, cp + 46)
    cp += 46 + e.name.length
  })
  const eocd = cdStart + cdSize
  buf.writeUInt32LE(0x06054b50, eocd)
  buf.writeUInt16LE(0, eocd + 4)
  buf.writeUInt16LE(0, eocd + 6)
  buf.writeUInt16LE(entries.length, eocd + 8)
  buf.writeUInt16LE(entries.length, eocd + 10)
  buf.writeUInt32LE(cdSize, eocd + 12)
  buf.writeUInt32LE(cdStart, eocd + 16)
  buf.writeUInt16LE(0, eocd + 20)
  return buf
}

let CRC_TABLE = null
function crc32(buf) {
  if (!CRC_TABLE) {
    CRC_TABLE = new Int32Array(256)
    for (let i = 0; i < 256; i += 1) {
      let c = i
      for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
      CRC_TABLE[i] = c
    }
  }
  let crc = -1
  for (let i = 0; i < buf.length; i += 1) crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ buf[i]) & 0xff]
  return (crc ^ -1) >>> 0
}
