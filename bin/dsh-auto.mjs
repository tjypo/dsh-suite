#!/usr/bin/env node
/**
 * dsh-auto —— 三单门禁的脚本载体（施工单 P0–P8 里 20+ 条命令的唯一入口）。
 *
 * 设计约束（DEV-GUIDE §4）：
 *   - 零依赖：只用 node 内置模块与本包 shared/；
 *   - 零网络：除 `model ping` 外不发任何请求，`model ping` 无 key 时也直接返回 disabled；
 *   - 可脚本化：stdout 一律单个 JSON 对象，退出码 0=通过 / 1=失败；
 *   - 幂等：`init` 不覆盖既有内容，`versions write` 只重写锁文件。
 *
 * 用法：
 *   dsh-auto init [--project <id>] [--data-root <dir>] [--embed-mode hash-bow]
 *   dsh-auto versions write [--data-root <dir>] [--embed-mode hash-bow]
 *   dsh-auto selftest [--level env|storage] [--plugin memory|toolrouter|evolve]
 *   dsh-auto schema verify [--data-root <dir>]
 *   dsh-auto domain add <domain-id> [--workspace <path>]
 *   dsh-auto model register [--data-root <dir>] [--embed-mode hash-bow]
 *   dsh-auto model ping
 *   dsh-auto doctor [--data-root <dir>]
 */
import { existsSync, readFileSync, writeSync } from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'

import { resolveDataRoot, suitePath } from '../shared/paths.js'
import { initAll, initProjectDirs, selfCheck, archiveGate, computeScriptHashes, SUITE_ROOT } from '../shared/init.js'
import { buildVersionsLock } from '../shared/config.js'
import { describeEmbedMode } from '../shared/embed.js'
import { validatePluginConfig } from '../shared/schema.js'
import { writeJsonSync, readJsonSync, ensureDirSync } from '../shared/fsx.js'

const USAGE = `dsh-auto <command>

  init            幂等建目录与基线文件（可选 --project <id>）
  versions write  重写三份 versions.lock（真实 sha256 / locked_at / device_id）
  selftest        跑 P0 自检并归档门禁报告
  schema verify   用 config.schema.json 校验三份磁盘配置
  domain add <id> 新建域与项目层目录
  model register  按实际档位重写三份 model.lock
  model ping      探测决策层是否有可用模型通道（无 key 时 disabled）
  doctor          依次跑 schema/versions/selftest，任一失败即退出码 1
`

function out(obj, code = 0) {
  // 必须同步写 fd 1 再退出：Electron-as-node 下 stdout 是异步管道，
  // 无论是 process.stdout.write 后立刻 exit，还是等回调再 exit，
  // 都可能整段丢失（表现为"退出码 0 但 stdout 为空"）。
  const text = JSON.stringify(obj, null, 2) + '\n'
  try {
    writeSync(1, text)
  } catch {
    /* 管道已关闭等情况忽略：退出码仍然可信 */
  }
  process.exit(code)
}

const PLUGIN_CONFIG = {
  memory: 'auto/config.json',
  toolrouter: 'auto/toolrouter/config.json',
  evolve: 'auto/evolution/config.json',
}
const PLUGIN_ROOT = {
  memory: 'auto',
  toolrouter: 'auto/toolrouter',
  evolve: 'auto/evolution',
}

function readSchema() {
  const file = path.join(SUITE_ROOT, 'config.schema.json')
  if (!existsSync(file)) return null
  return JSON.parse(readFileSync(file, 'utf8'))
}

function verifyAllSchemas(dataRoot) {
  const schema = readSchema()
  if (!schema) {
    return { ok: false, reason: 'config.schema.json missing', results: [] }
  }
  const results = []
  for (const [plugin, rel] of Object.entries(PLUGIN_CONFIG)) {
    const file = suitePath(dataRoot, rel)
    const cfg = readJsonSync(file)
    if (!cfg) {
      results.push({ plugin, ok: false, errors: [{ path: '$', message: '配置文件不存在或非法 JSON' }] })
      continue
    }
    const r = validatePluginConfig(plugin, cfg, schema)
    results.push({ plugin, ok: r.ok, errors: r.errors })
  }
  return { ok: results.every((r) => r.ok), results }
}

function writeVersions(dataRoot, embedMode) {
  const embed = describeEmbedMode(embedMode)
  const lock = buildVersionsLock({
    embed_provider: embed.provider,
    embed_model: embed.model,
    script_hashes: computeScriptHashes(SUITE_ROOT),
    device_id: process.env.COMPUTERNAME || process.env.HOSTNAME || 'unknown-host',
    locked_at: Math.floor(Date.now() / 1000),
  })
  const written = []
  for (const root of Object.values(PLUGIN_ROOT)) {
    const file = suitePath(dataRoot, `${root}/state/versions.lock`)
    ensureDirSync(path.dirname(file))
    writeJsonSync(file, lock)
    written.push(file)
  }
  return { lock, written }
}

function writeModelLock(dataRoot, embedMode) {
  const embed = describeEmbedMode(embedMode)
  const base = { embed: { provider: embed.provider, model: embed.model, dim: 512, net: false } }
  const payloads = {
    memory: {
      ...base,
      curator: { provider: 'api', model: 'deepseek-chat', net: true, enabled: false },
      arbiter: { provider: 'api', model: 'deepseek-chat', net: true, enabled: false },
      router: { provider: 'rule', model: null, net: false },
    },
    toolrouter: { ...base, rescreen: { provider: 'api', model: 'deepseek-chat', net: true, enabled: false } },
    evolve: { ...base, precip: { provider: 'api', model: 'deepseek-chat', net: true, enabled: false } },
  }
  const written = []
  for (const [plugin, root] of Object.entries(PLUGIN_ROOT)) {
    const file = suitePath(dataRoot, `${root}/state/model.lock`)
    ensureDirSync(path.dirname(file))
    writeJsonSync(file, payloads[plugin])
    written.push(file)
  }
  return { embed, written }
}

async function cmdInit(flags) {
  const dataRoot = resolveDataRoot(flags['data-root'] ?? '')
  const res = initAll(dataRoot, {
    projectId: flags.project,
    embedMode: flags['embed-mode'] ?? 'hash-bow',
  })
  out({ cmd: 'init', dataRoot, ...res })
}

async function cmdVersions(flags) {
  const dataRoot = resolveDataRoot(flags['data-root'] ?? '')
  const r = writeVersions(dataRoot, flags['embed-mode'] ?? 'hash-bow')
  const model = writeModelLock(dataRoot, flags['embed-mode'] ?? 'hash-bow')
  out({
    cmd: 'versions.write',
    dataRoot,
    embed: model.embed,
    scriptHashes: Object.keys(r.lock.script_hashes).length,
    lockedAt: r.lock.locked_at,
    files: [...r.written, ...model.written],
  })
}

async function cmdSelftest(flags) {
  const dataRoot = resolveDataRoot(flags['data-root'] ?? '')
  const plugin = flags.plugin ?? 'memory'
  const res = await selfCheck(dataRoot, { level: flags.level ?? 'env' })
  archiveGate(dataRoot, plugin, res)
  out({ cmd: 'selftest', dataRoot, plugin, ok: res.ok, level: res.level, checks: res.checks }, res.ok ? 0 : 1)
}

async function cmdSchema(flags) {
  const dataRoot = resolveDataRoot(flags['data-root'] ?? '')
  const r = verifyAllSchemas(dataRoot)
  out({ cmd: 'schema.verify', dataRoot, ...r }, r.ok ? 0 : 1)
}

async function cmdDomain(flags, positionals) {
  const id = positionals[0]
  if (!id) out({ error: 'domain add 需要 <domain-id>' }, 1)
  const dataRoot = resolveDataRoot(flags['data-root'] ?? '')
  const metaFile = suitePath(dataRoot, 'auto/domains/domain-meta.json')
  const meta = readJsonSync(metaFile) ?? { domains: [] }
  const domains = Array.isArray(meta.domains) ? meta.domains : []
  const existed = domains.some((d) => d.id === id)
  if (!existed) domains.push({ id, workspace: flags.workspace ?? null, created_at: Math.floor(Date.now() / 1000) })
  writeJsonSync(metaFile, { ...meta, domains })
  const proj = initProjectDirs(dataRoot, id)
  out({ cmd: 'domain.add', dataRoot, domainId: id, existed, project: proj })
}

async function cmdModel(sub, flags) {
  if (sub === 'register') {
    const dataRoot = resolveDataRoot(flags['data-root'] ?? '')
    const r = writeModelLock(dataRoot, flags['embed-mode'] ?? 'hash-bow')
    out({ cmd: 'model.register', dataRoot, embed: r.embed, files: r.written })
  }
  if (sub === 'ping') {
    const { getSharedDecisionEngine, resolveDecisionConfig, DECISION_ROLES, makeHttpProvider } = await import('../shared/decision.js')
    const cfg = resolveDecisionConfig({ config: {} })
    const engine = getSharedDecisionEngine({ dataRoot: null, config: cfg })
    const roles = {}
    for (const role of Object.keys(DECISION_ROLES)) roles[role] = engine.hasModel(role)
    const base = {
      cmd: 'model.ping',
      enabled: cfg.enabled,
      apiBase: cfg.apiBase,
      model: cfg.model,
      hasKey: Boolean(cfg.apiKey),
      extra: Object.keys(cfg.extra ?? {}),
      roles,
    }
    // 无 key 或显式 --no-live：只报配置，不发请求（保持零网络默认）
    if (!cfg.enabled || flags['no-live']) {
      out({ ...base, live: false, note: cfg.enabled ? '仅检查配置（--no-live）' : '未配置 DSH_SUITE_API_KEY，决策层全部走规则层（零网络）' })
    }
    const provider = makeHttpProvider({
      baseUrl: cfg.apiBase, apiKey: cfg.apiKey, model: cfg.model, extra: cfg.extra,
    })
    const t0 = Date.now()
    let ok = false
    let sample = ''
    let error = null
    try {
      const text = await provider('只输出 JSON，不要解释：{"ok":true}', { maxTokens: 64, generateMs: 20000 })
      sample = String(text ?? '').trim().slice(0, 200)
      ok = /\{[\s\S]*\}/.test(sample)
      if (!ok) error = 'not_json'
    } catch (e) {
      error = String(e?.message ?? e)
    }
    out({
      ...base,
      live: true,
      ok,
      latencyMs: Date.now() - t0,
      sample,
      ...(error ? { error } : {}),
    }, ok ? 0 : 1)
  }
  out({ error: `未知子命令 model ${sub ?? ''}` }, 1)
}

async function cmdDoctor(flags) {
  const dataRoot = resolveDataRoot(flags['data-root'] ?? '')
  const schema = verifyAllSchemas(dataRoot)
  const sc = await selfCheck(dataRoot, { level: 'env' })
  const locks = ['auto/state/versions.lock', 'auto/toolrouter/state/versions.lock', 'auto/evolution/state/versions.lock']
    .map((rel) => ({ rel, exists: existsSync(suitePath(dataRoot, rel)), data: readJsonSync(suitePath(dataRoot, rel)) }))
  const hashesOk = locks.every((l) => l.data && Object.keys(l.data.script_hashes ?? {}).length > 0)
  const embedOk = locks.every((l) => l.data && l.data.embed_provider && !String(l.data.embed_model ?? '').startsWith('bge-'))
  const sameSource = locks.every((l) => {
    const base = locks[0]?.data
    if (!base || !l.data) return false
    return ['vec_dim', 'fastpath_rule_version', 'coop_protocol_version', 'risk_high_threshold', 'embed_model']
      .every((k) => JSON.stringify(base[k]) === JSON.stringify(l.data[k]))
  })
  const ok = schema.ok && sc.ok && hashesOk && embedOk && sameSource
  out({
    cmd: 'doctor',
    dataRoot,
    ok,
    schema,
    selfCheck: { ok: sc.ok, checks: sc.checks },
    locks: { hashesOk, embedOk, sameSource },
  }, ok ? 0 : 1)
}

async function main() {
  const { values: flags, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      'data-root': { type: 'string' },
      project: { type: 'string' },
      'embed-mode': { type: 'string' },
      level: { type: 'string' },
      plugin: { type: 'string' },
      workspace: { type: 'string' },
    },
  })
  const cmd = positionals[0]
  if (!cmd || cmd === 'help' || cmd === '--help') {
    process.stdout.write(USAGE)
    process.exit(cmd ? 0 : 1)
  }
  switch (cmd) {
    case 'init': return cmdInit(flags)
    case 'versions':
      if (positionals[1] === 'write') return cmdVersions(flags)
      out({ error: '用法：dsh-auto versions write' }, 1)
      break
    case 'selftest': return cmdSelftest(flags)
    case 'schema':
      if (positionals[1] === 'verify') return cmdSchema(flags)
      out({ error: '用法：dsh-auto schema verify' }, 1)
      break
    case 'domain':
      if (positionals[1] === 'add') return cmdDomain(flags, positionals.slice(2))
      out({ error: '用法：dsh-auto domain add <id>' }, 1)
      break
    case 'model': return cmdModel(positionals[1], flags)
    case 'doctor': return cmdDoctor(flags)
    default:
      process.stdout.write(USAGE)
      process.exit(1)
  }
}

main().catch((e) => {
  process.stdout.write(JSON.stringify({ error: e?.message ?? String(e) }, null, 2) + '\n')
  process.exit(1)
})