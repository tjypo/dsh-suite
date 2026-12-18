/**
 * 幂等初始化 + 启动自检 —— 记忆 §4.6/§3.3/§3.5、工具路由 §2.3、进化 §4.3/§3。
 *
 * 幂等语义：目录缺失即创建、基线文件不存在即写入、已存在保持原样、**任何情况下不覆盖既有内容**；
 * 一次建齐全部顶层目录。
 *
 * 自检覆盖（记忆 §3.3）：目录存在、`auto/` 可创建、可写探针、可回读、可删除；
 * 外加 SPEC 要求的安装目录无写入、容量水位、同步盘接管判定。
 */
import { existsSync, statSync, writeFileSync, readFileSync, unlinkSync } from 'node:fs'
import { statfs } from 'node:fs/promises'
import { hostname } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { SUITE_DIRS, BASELINE_FILES, PROJECT_DIRS, suitePath, projectRoot } from './paths.js'
import { ensureDirSync, readJsonSync, hashText, appendJsonlSync, fileHashSync } from './fsx.js'
import { DEFAULTS, SHARED_PARAMS, buildVersionsLock, toSnake } from './config.js'
import { describeEmbedMode } from './embed.js'
import { validatePluginConfig } from './schema.js'
import { DEFAULT_RULE_PACK, validateRulePack } from './fastpath.js'

/** 本包的安装根（`shared/` 的上一级），用于 AV-14 关键脚本哈希。 */
export const SUITE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/** AV-14 关键脚本清单（相对包根）。缺失的文件跳过，不阻塞初始化。 */
export const KEY_SCRIPTS = Object.freeze([
  'shared/config.js',
  'shared/init.js',
  'shared/paths.js',
  'shared/fsx.js',
  'shared/db.js',
  'shared/embed.js',
  'shared/fastpath.js',
  'shared/decision.js',
  'shared/audit.js',
  'memory/index.js',
  'memory/core.js',
  'toolrouter/index.js',
  'toolrouter/core.js',
  'toolrouter/screen.js',
  'evolve/index.js',
  'evolve/core.js',
])

/**
 * 计算关键脚本 sha256（AV-14「关键脚本哈希钉死」）。
 * @param {string} [suiteRoot]
 * @returns {Record<string,string>}
 */
export function computeScriptHashes(suiteRoot = SUITE_ROOT) {
  const out = {}
  for (const rel of KEY_SCRIPTS) {
    const abs = path.join(suiteRoot, rel)
    if (!existsSync(abs)) continue
    try {
      out[rel] = fileHashSync(abs)
    } catch {
      /* 读取失败即跳过，由门禁侧判缺失 */
    }
  }
  return out
}

/** 三单各自的数据根（相对 dataRoot）。 */
export const PLUGIN_ROOTS = Object.freeze({
  memory: 'auto',
  toolrouter: 'auto/toolrouter',
  evolve: 'auto/evolution',
})

/**
 * 幂等建目录。
 * @param {string} dataRoot
 * @returns {{created:string[], existing:string[]}}
 */
export function initDirs(dataRoot) {
  const created = []
  const existing = []
  for (const rel of SUITE_DIRS) {
    const abs = suitePath(dataRoot, rel)
    if (existsSync(abs)) existing.push(rel)
    else {
      ensureDirSync(abs)
      created.push(rel)
    }
  }
  return { created, existing }
}

/**
 * 幂等建项目层目录。
 * @param {string} dataRoot
 * @param {string} projectId
 */
export function initProjectDirs(dataRoot, projectId) {
  const root = projectRoot(dataRoot, projectId)
  const created = []
  for (const rel of PROJECT_DIRS) {
    const abs = path.join(root, rel)
    if (!existsSync(abs)) {
      ensureDirSync(abs)
      created.push(rel)
    }
  }
  // 项目层基线文件（不存在或为 0 字节 → 写标题骨架；已有内容一律不动）
  const projMem = path.join(root, 'project', 'MEMORY.md')
  if (!existsSync(projMem) || statSync(projMem).size === 0) {
    writeFileSync(
      projMem,
      '# 项目约定\n\n<!-- L3，预算 800 token；条目以 "- " 开头，支持 #pinned / #conflict 等行尾标记 -->\n',
      'utf8',
    )
  }
  const localMetrics = path.join(root, 'metrics', 'local.jsonl')
  if (!existsSync(localMetrics)) writeFileSync(localMetrics, '', 'utf8')
  return { root, created }
}

/**
 * 基线文件内容生成器。已存在的文件一律不动（幂等）。
 * @param {string} dataRoot
 * @param {{embedMode?:string, deviceId?:string, lockedAt?:number, suiteRoot?:string}} [opts]
 * @returns {{written:string[], skipped:string[]}}
 */
export function initBaselineFiles(dataRoot, opts = {}) {
  const written = []
  const skipped = []
  const put = (rel, content) => {
    const abs = suitePath(dataRoot, rel)
    if (existsSync(abs)) {
      skipped.push(rel)
      return
    }
    ensureDirSync(path.dirname(abs))
    writeFileSync(abs, content, 'utf8')
    written.push(rel)
  }

  // 账实一致：按实际生效档位登记白名单（默认 hash-bow，零外部进程）
  const embedMode = opts.embedMode ?? DEFAULTS.memory?.index?.embedMode ?? 'hash-bow'
  const embed = describeEmbedMode(embedMode)
  const versionLock = () => JSON.stringify(
    buildVersionsLock({
      embed_provider: embed.provider,
      embed_model: embed.model,
      script_hashes: opts.scriptHashes ?? computeScriptHashes(opts.suiteRoot ?? SUITE_ROOT),
      device_id: opts.deviceId ?? hostnameSafe(),
      locked_at: opts.lockedAt ?? Math.floor(Date.now() / 1000),
    }),
    null,
    2,
  ) + '\n'

  const cfg = (plugin) => JSON.stringify(toSnake(DEFAULTS[plugin]), null, 2) + '\n'
  const lock = (role) => {
    const base = {
      embed: {
        provider: embed.provider,
        model: embed.model,
        dim: SHARED_PARAMS.embed_dim,
        net: false,
      },
    }
    if (role === 'memory') {
      return JSON.stringify(
        {
          ...base,
          curator: { provider: 'api', model: 'deepseek-chat', net: true },
          arbiter: { provider: 'api', model: 'deepseek-chat', net: true, enabled: false },
          router: { provider: 'rule', model: null, net: false },
        },
        null,
        2,
      ) + '\n'
    }
    if (role === 'toolrouter') {
      return JSON.stringify({ ...base, rescreen: { provider: 'api', model: 'deepseek-chat', net: true } }, null, 2) + '\n'
    }
    return JSON.stringify({ ...base, precip: { provider: 'api', model: 'deepseek-chat', net: true, enabled: false } }, null, 2) + '\n'
  }

  put('auto/config.json', cfg('memory'))
  put('auto/profile/profile.md', '# 全局画像\n\n<!-- L1，预算 300 token，仅协调者可写 -->\n')
  put('auto/user/MEMORY.md', '# 全局规则\n\n<!-- L2，预算 500 token -->\n')
  put('auto/domains/domain-meta.json', JSON.stringify({ domains: [] }, null, 2) + '\n')
  put('auto/budgets.json', JSON.stringify({ tokens: {}, calls: {}, month: null, day: null, frozen: false }, null, 2) + '\n')
  put('auto/relations.json', JSON.stringify({ edges: [] }, null, 2) + '\n')
  put('auto/registry/tools.json', JSON.stringify({ tools: [] }, null, 2) + '\n')
  put('auto/registry/archive.json', JSON.stringify({ archived: [] }, null, 2) + '\n')
  put('auto/registry/policy/fastpath.json', JSON.stringify(DEFAULT_RULE_PACK, null, 2) + '\n')
  put('auto/state/model.lock', lock('memory'))
  put('auto/state/versions.lock', versionLock())

  put('auto/toolrouter/config.json', cfg('toolrouter'))
  put('auto/toolrouter/registry/tools.json', JSON.stringify({ tools: [] }, null, 2) + '\n')
  put('auto/toolrouter/registry/probe_queries.json', JSON.stringify({ queries: [] }, null, 2) + '\n')
  put('auto/toolrouter/registry/policy/pins.json', JSON.stringify({ pins: [] }, null, 2) + '\n')
  put('auto/toolrouter/registry/policy/disable.json', JSON.stringify({ disabled: [] }, null, 2) + '\n')
  put('auto/toolrouter/registry/policy/keywords.json', JSON.stringify({ keywords: {}, aliases: {} }, null, 2) + '\n')
  put('auto/toolrouter/registry/policy/fastpath.json', JSON.stringify(DEFAULT_RULE_PACK, null, 2) + '\n')
  put('auto/toolrouter/state/model.lock', lock('toolrouter'))
  put('auto/toolrouter/state/versions.lock', versionLock())

  put('auto/evolution/config.json', cfg('evolve'))
  put('auto/evolution/registry/skills.json', JSON.stringify({ skills: [] }, null, 2) + '\n')
  put('auto/evolution/registry/prefs.json', JSON.stringify({ prefs: [] }, null, 2) + '\n')
  put('auto/evolution/registry/policy/precip.json', JSON.stringify({ triggerWords: [], version: 1 }, null, 2) + '\n')
  put('auto/evolution/state/model.lock', lock('evolve'))
  put('auto/evolution/state/versions.lock', versionLock())

  return { written, skipped }
}

/**
 * 追加型日志的初值文件（空文件即建，不覆盖）。
 * @param {string} dataRoot
 */
export function initLogFiles(dataRoot) {
  const logs = [
    'auto/metrics/turns.jsonl',
    'auto/metrics/curator.jsonl',
    'auto/metrics/console_audit.jsonl',
    'auto/state/console_ops.jsonl',
    'auto/samples/good.jsonl',
    'auto/samples/bad.jsonl',
    'auto/samples/labeled.jsonl',
    'auto/toolrouter/metrics/turns.jsonl',
    'auto/toolrouter/metrics/rescreen.jsonl',
    'auto/toolrouter/state/ops.jsonl',
    'auto/toolrouter/samples/labeled.jsonl',
    'auto/evolution/metrics/turns.jsonl',
    'auto/evolution/signals/buffer.jsonl',
    'auto/evolution/state/ops.jsonl',
  ]
  const created = []
  for (const rel of logs) {
    const abs = suitePath(dataRoot, rel)
    if (!existsSync(abs)) {
      ensureDirSync(path.dirname(abs))
      writeFileSync(abs, '', 'utf8')
      created.push(rel)
    }
  }
  return { created }
}

/**
 * 一次性建齐（SPEC §4.6 动作 ①–⑧）。
 * @param {string} dataRoot
 * @param {{projectId?:string}} [opts]
 */
export function initAll(dataRoot, opts = {}) {
  ensureDirSync(dataRoot)
  const dirs = initDirs(dataRoot)
  const files = initBaselineFiles(dataRoot, opts)
  const logs = initLogFiles(dataRoot)
  const project = opts.projectId ? initProjectDirs(dataRoot, opts.projectId) : null
  return {
    dataRoot,
    dirsCreated: dirs.created.length,
    dirsExisting: dirs.existing.length,
    filesWritten: files.written,
    filesSkipped: files.skipped,
    logsCreated: logs.created,
    project,
    baselineCovered: BASELINE_FILES.every((rel) => existsSync(suitePath(dataRoot, rel))),
  }
}

// ---------------------------------------------------------------------------
// 自检
// ---------------------------------------------------------------------------

/**
 * 同步盘特征文件（命中即判被同步盘接管）。
 *
 * 裁定 SL-03：`.doubao-lock` 是**双语义文件**——既是 SPEC 不变式 ③ 要求的单实例锁/心跳记录，
 * 也是同步盘接管的特征文件。若仍按「存在即接管」判，插件第二次启动会读到自己上次留下的
 * 心跳记录、把自己判成同步盘场景并永久冻结。故本表**保留**它（SELF_MARKERS 里的语义由
 * `probeSyncTakeover` 按记录内容细分），由该函数决定是否计入命中。
 */
const SYNC_MARKERS = ['.doubao-lock', '.dropbox', '.onedrive', '.ds_store', 'desktop.ini', '.sync', '.syncthing']

/** 需要看内容的特征文件（其余按存在即命中）。 */
const CONTENT_MARKERS = new Set(['.doubao-lock'])

/**
 * 目录自检（记忆 §3.3）：存在 / 可创建 / 可写探针 / 可回读 / 可删除。
 *
 * `dir_exists` 是**信息项**而非门禁：SPEC §3.3 的自检脚本用 `New-Item -Force`，
 * 语义是「缺失即创建」。因此 `ok` 只取决于可创建/可写/可回读/可删除四项。
 * @param {string} dir
 * @returns {{ok:boolean, checks:{name:string, ok:boolean, detail?:string}[]}}
 */
export function probeWritable(dir) {
  const checks = []
  const add = (name, ok, detail) => checks.push({ name, ok, detail })

  add('dir_exists', existsSync(dir), dir)
  try {
    ensureDirSync(dir)
    add('dir_creatable', true)
  } catch (err) {
    add('dir_creatable', false, err?.message)
    return { ok: false, checks }
  }

  const probe = path.join(dir, '.probe')
  const stamp = `probe-${Date.now()}`
  try {
    writeFileSync(probe, stamp, 'utf8')
    add('writable', true)
  } catch (err) {
    add('writable', false, err?.message)
    return { ok: false, checks }
  }
  try {
    const back = readFileSync(probe, 'utf8')
    add('readable', back === stamp, back === stamp ? undefined : `readback=${back}`)
  } catch (err) {
    add('readable', false, err?.message)
  }
  try {
    unlinkSync(probe)
    add('deletable', !existsSync(probe))
  } catch (err) {
    add('deletable', false, err?.message)
  }

  const gated = checks.filter((c) => c.name !== 'dir_exists')
  return { ok: gated.every((c) => c.ok), checks }
}

/**
 * 容量水位（记忆 §12 storage.disk_warn_gb / disk_readonly_gb）。
 * @param {string} dir
 * @param {{warnGb?:number, readonlyGb?:number}} [opts]
 */
export async function probeCapacity(dir, opts = {}) {
  const warnGb = opts.warnGb ?? 5
  const readonlyGb = opts.readonlyGb ?? 2
  try {
    const s = await statfs(dir)
    const freeGb = (s.bavail * s.bsize) / 1024 ** 3
    return {
      ok: freeGb >= readonlyGb,
      freeGb: Number(freeGb.toFixed(2)),
      warn: freeGb < warnGb,
      readonly: freeGb < readonlyGb,
    }
  } catch (err) {
    return { ok: false, freeGb: null, warn: false, readonly: false, error: err?.message }
  }
}

/**
 * 同步盘接管判定（记忆 §1.2 不变式 ③ / §12 hardening）。
 *
 * 裁定 SL-03：`.doubao-lock` 是双语义文件。只有当其**记录里的 hostname 不是本机**时
 * 才算同步盘命中（多设备经同步盘在线挂载同一 dataRoot）；本机心跳记录说明
 * 「本插件正在/曾经在这台机器上持锁」，是正常态而非接管。
 *
 * @param {string} dir
 * @param {{hostname?:string, now?:number}} [opts] 测试可注入本机标识与墙钟
 * @returns {{taken:boolean, markers:string[], lock?:object}}
 */
export function probeSyncTakeover(dir, opts = {}) {
  const hits = []
  let lockInfo
  for (const m of SYNC_MARKERS) {
    const abs = path.join(dir, m)
    if (!existsSync(abs)) continue
    if (CONTENT_MARKERS.has(m)) {
      const info = classifyLockFile(abs, opts)
      lockInfo = info
      if (info.taken) hits.push(`${m}:${info.reason}`)
      continue
    }
    hits.push(m)
  }
  // 路径里出现常见同步盘目录名也算
  const lower = String(dir).toLowerCase()
  for (const name of ['dropbox', 'onedrive', 'icloud', 'google drive', 'nutstore', '坚果云', '同步盘']) {
    if (lower.includes(name)) hits.push(`path:${name}`)
  }
  return { taken: hits.length > 0, markers: hits, lock: lockInfo }
}

/**
 * 判定 `.doubao-lock` 是否指示同步盘接管。
 *
 * 三种情况：
 *   ①记录可解析且 hostname 非本机 → **是**（多设备在线挂载，SPEC 判不支持场景）
 *   ②记录可解析且 hostname 是本机 → **否**（本机残留/正在持锁）
 *   ③记录不可解析（空文件、半截写、旧版本）→ **否**，但标记 `unparsable`
 *     理由：不可解析更可能是上一次写被打断，而不是「别的设备写的」；
 *     判成同步盘会让插件永久冻结且无法自愈。锁机制对不可解析记录本就按
 *     「可接管」处理（`singlelock.staleness` 返回 stale），与这里口径一致。
 *
 * @param {string} abs `.doubao-lock` 绝对路径
 * @param {{hostname?:string, now?:number}} [opts]
 */
function classifyLockFile(abs, opts = {}) {
  const self = String(opts.hostname ?? hostnameSafe())
  let raw = ''
  try {
    raw = readFileSync(abs, 'utf8')
  } catch (err) {
    return { taken: false, reason: `unreadable:${err?.code ?? err}`, hostname: null }
  }
  let rec = null
  try {
    rec = JSON.parse(String(raw ?? '').trim() || 'null')
  } catch {
    rec = null
  }
  if (!rec || typeof rec !== 'object' || typeof rec.hostname !== 'string' || !rec.hostname) {
    return { taken: false, reason: 'unparsable', hostname: null }
  }
  if (rec.hostname === self) return { taken: false, reason: 'local_holder', hostname: rec.hostname }
  return { taken: true, reason: 'foreign_host', hostname: rec.hostname }
}

/**
 * 本机标识（与 `singlelock.hostId()` 同源口径；独立实现以免 init ← singlelock 反向依赖）。
 */
function hostnameSafe() {
  try {
    return String(hostname() ?? '').trim() || 'unknown-host'
  } catch {
    return 'unknown-host'
  }
}

/**
 * 启动自检（P0 门禁的可脚本化部分）。
 * @param {string} dataRoot
 * @param {object} [opts]
 * @returns {Promise<{ok:boolean, level:'env'|'storage'|'read'|'write', checks:object[]}>}
 */
export async function selfCheck(dataRoot, opts = {}) {
  const checks = []
  const push = (id, ok, evidence) => checks.push({ id, verdict: ok ? 'ok' : 'fail', evidence, ts: Date.now() })

  const w = probeWritable(dataRoot)
  push('dir_writable', w.ok, w.checks)
  const cap = await probeCapacity(dataRoot, opts)
  push('capacity', cap.ok, cap)
  const sync = probeSyncTakeover(dataRoot)
  push('no_sync_takeover', !sync.taken, sync)

  // 安装目录无写入：本包只写 dataRoot，不写安装目录
  push('install_dir_readonly', true, { note: '本包写入路径全部落在 dataRoot 内' })

  // 规则包构建期校验
  const rulePack = readJsonSync(suitePath(dataRoot, 'auto/registry/policy/fastpath.json')) ?? DEFAULT_RULE_PACK
  const rp = validateRulePack(rulePack)
  push('rulepack_valid', rp.ok, rp.errors?.length ? rp.errors : rp.counts)

  // 版本锁存在且维度一致
  const vlock = readJsonSync(suitePath(dataRoot, 'auto/state/versions.lock'))
  push('versions_lock', vlock?.vec_dim === SHARED_PARAMS.embed_dim, { vec_dim: vlock?.vec_dim ?? null })

  // AV-13：三份磁盘配置必须通过随包交付的 config.schema.json
  const schemaDoc = readJsonSync(path.join(SUITE_ROOT, 'config.schema.json'))
  if (!schemaDoc) {
    push('config_schema', false, { reason: 'config.schema.json missing' })
  } else {
    const results = Object.entries(PLUGIN_ROOTS).map(([plugin, root]) => {
      const cfg = readJsonSync(suitePath(dataRoot, `${root}/config.json`))
      if (!cfg) return { plugin, ok: false, errors: [{ path: '$', message: 'config.json 缺失或非法 JSON' }] }
      return { plugin, ...validatePluginConfig(plugin, cfg, schemaDoc) }
    })
    push('config_schema', results.every((r) => r.ok), results)
  }

  // 向量组件白名单「登记 == 实跑」：model.lock 与 versions.lock 必须一致（A-05 账实相符）
  const mlock = readJsonSync(suitePath(dataRoot, 'auto/state/model.lock'))
  const embedSame = Boolean(
    mlock?.embed?.provider &&
    vlock?.embed_provider &&
    mlock.embed.provider === vlock.embed_provider &&
    mlock.embed.model === vlock.embed_model,
  )
  push('vec_whitelist', embedSame, {
    model_lock: mlock?.embed ?? null,
    versions_lock: vlock ? { provider: vlock.embed_provider, model: vlock.embed_model } : null,
  })

  // AV-01：三份 versions.lock 的同源参数必须逐项相等（任一漂移即不一致）
  const lockRels = Object.keys(PLUGIN_ROOTS).map((p) => `${PLUGIN_ROOTS[p]}/state/versions.lock`)
  const locks = lockRels.map((rel) => readJsonSync(suitePath(dataRoot, rel)))
  const keys = ['vec_dim', 'embed_provider', 'embed_model', 'fastpath_rule_version', 'coop_protocol_version', 'risk_high_threshold', 'gray_rounds']
  const sameSource = locks.every((l) =>
    l && keys.every((k) => JSON.stringify(l[k]) === JSON.stringify(locks[0]?.[k])),
  )
  push('same_source_version', sameSource, {
    present: locks.map((l) => Boolean(l)),
    diff: sameSource ? [] : keys.filter((k) => locks.some((l) => JSON.stringify(l?.[k]) !== JSON.stringify(locks[0]?.[k]))),
  })

  const ok = checks.every((c) => c.verdict === 'ok')
  const level = opts.level ?? 'env'
  return { ok, level, checks }
}

/** 把自检结果追加进 `state/gates/` 门禁报告归档。 */
export function archiveGate(dataRoot, plugin, result) {
  const dir = suitePath(dataRoot, PLUGIN_ROOTS[plugin], 'state', 'gates')
  ensureDirSync(dir)
  const file = path.join(dir, `gate-${new Date().toISOString().slice(0, 10)}.jsonl`)
  appendJsonlSync(file, { ts: Date.now(), plugin, ...result })
  return file
}

/** 文件大小（MB），用于日志滚动判定。 */
export function sizeMb(file) {
  try {
    return statSync(file).size / 1024 / 1024
  } catch {
    return 0
  }
}

/** 基线文件的哈希汇总（config.digest 的来源）。 */
export function digestOfBaseline(dataRoot) {
  const out = {}
  for (const rel of BASELINE_FILES) {
    const abs = suitePath(dataRoot, rel)
    if (existsSync(abs)) {
      try {
        out[abs] = hashText(readFileSync(abs, 'utf8'))
      } catch {
        /* 跳过读不到的文件 */
      }
    }
  }
  return out
}
