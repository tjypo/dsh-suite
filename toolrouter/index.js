// DSH 全家桶 —— 工具路由与上下文管理插件（施工单 v1.6）
// 五模块单包：core / api / ctx / trace / board（+ coop 联动辅助）
// 初始化顺序固定：core → api → ctx → trace → board
// core 或 api 失败 → 整包拒绝加载；trace / board 失败 → 仅禁用该模块并记告警
//
// 界面已摘除：本插件不再注册任何 HTML 页面（用户判定工具路由看板无效，要求物理删除）。
// 通道与决策链路保留，`/dsh-suite/toolrouter` 路由不再存在。
//
// 裁定 D-14：Config 必须用宿主内置 Schemastery（唯一同时满足官方 config.zh.md
// 与 dsh-app-boot/lib/index.js isNativeConfigSchema 的写法；zod 通不过投影器）
import Schema from '@deepseek-ai/schemastery'

import { resolveDataRoot, suitePath } from '../shared/paths.js'
import { resolveConfig, toCamel, verifySharedParams } from '../shared/config.js'
import {
  initAll, selfCheck, probeWritable, probeCapacity, probeSyncTakeover, archiveGate, PLUGIN_ROOTS,
} from '../shared/init.js'
import { instanceGuard } from '../shared/singlelock.js'
import { WriteChannel, opsPaths } from '../shared/audit.js'
import { Channel } from '../shared/errors.js'
import { RouteHost } from '../shared/web.js'
import { readJson, audit, appendJsonlSync } from '../shared/fsx.js'
import { getSharedDecisionEngine, resolveDecisionConfig, DecisionError } from '../shared/decision.js'

import { ToolRouterCore } from './core.js'
import { ToolRouterApi } from './api.js'
import { ToolRouterCtx } from './ctx.js'
import { ToolRouterCoop } from './coop.js'

export const name = 'dsh-suite-toolrouter'

// 只写硬依赖；其余服务一律 ctx.get?.() 软取，拿不到就降级
export const inject = ['systemPrompt']

// 模块开关既接受扁平布尔（基线写法），也接受施工单的 `{ enabled: true }` 嵌套写法；
// 归一在 shared/config.js 的 resolveConfig → normalizeModules 里统一完成。
const Toggle = Schema.union([Schema.boolean(), Schema.object({ enabled: Schema.boolean() })])

export const Config = Schema.object({
  dataRoot: Schema.string().default(''),
  selfCheckOnStart: Schema.boolean().default(true),
  embedMode: Schema.union(['hash-bow', 'python-sidecar', 'lexical-only']).default('hash-bow'),
  // 裁定 D-22（修正版）：这些开关块**在 apply 里先剥掉再合并**，schema 这层
  // 保留 .default() 无害但也无用（schemastery 实测会递归补全叶子默认值，
  // 外层不给 .default() 也一样），真正的裁决在 apply 的「或」运算里。
  modules: Schema.object({
    trace: Toggle.default(false),
    // P7 门禁产物：基线必须关，开通走 patch `modules.board: { enabled: true }`
    board: Toggle.default(false),
  }),
  fastpath: Schema.object({ enabled: Schema.boolean().default(false) }),
  console: Schema.object({ writeEnabled: Schema.boolean().default(false) }),
  passThrough: Schema.object({ auto: Schema.boolean().default(true) }),
  // 裁定 TR-05：线上复筛默认不主动调用宿主模型（避免未经确认地消耗宿主额度）；
  // 未开启时按 E_MODEL_DEGRADED 降级为本地成集并写补偿行，主链路不受影响。
  rescreen: Schema.object({ enabled: Schema.boolean().default(false) }),
})

/** UI 前缀路由已移除（工具路由看板物理删除，见文件头）。 */

// ── apply ────────────────────────────────────────────────────────────────────
export async function apply(ctx, config) {
  const log = ctx.logger ?? console
  const disposers = []
  const dispose = (fn) => { if (typeof fn === 'function') disposers.push(fn) }
  ctx.effect(() => () => {
    for (const fn of disposers.splice(0)) {
      try { fn() } catch (e) { log.warn?.('[dsh-suite-toolrouter] dispose failed', e?.message) }
    }
  })

  // ── 数据根与目录（SPEC §2.1：只落 <userData>/auto/toolrouter/） ────────────
  const dataRoot = resolveDataRoot(config.dataRoot)
  const root = suitePath(dataRoot, PLUGIN_ROOTS.toolrouter)
  const workspace = ctx.get?.('workingDirectory')?.defaultDirectory ?? process.cwd()

  const init = initAll(dataRoot)
  log.info?.('[dsh-suite-toolrouter] data root', dataRoot, 'root', root, 'dirs', init.dirsCreated)

  // 同步盘接管 / 可写 / 容量 三项启动巡检 → 冻结写入
  const sync = probeSyncTakeover(dataRoot)
  const writable = probeWritable(root)
  const capacity = await probeCapacity(dataRoot)
  let frozen = false
  let frozenReason = ''
  if (sync.taken) { frozen = true; frozenReason = `sync_takeover:${sync.markers.join(',')}` }
  else if (!writable.ok) { frozen = true; frozenReason = 'not_writable' }
  else if (capacity.readonly === true) { frozen = true; frozenReason = 'disk_readonly' }

  // 第四项：单实例锁（SPEC §15.8 / D04 / M07）。第二实例降只读，写请求返回 E_FROZEN。
  const guard = instanceGuard(dataRoot, {
    plugin: 'toolrouter',
    alreadyFrozen: frozen,
    warn: (msg, detail) => log.warn?.(`[dsh-suite-toolrouter] ${msg}`, detail),
  })
  dispose(() => guard.release())
  if (guard.frozen && !frozen) { frozen = true; frozenReason = guard.frozenReason }
  if (frozen) log.warn?.('[dsh-suite-toolrouter] 写入冻结', frozenReason)

  if (config.selfCheckOnStart) {
    const sc = await selfCheck(dataRoot, { warnGb: 5, readonlyGb: 2 })
    archiveGate(dataRoot, 'toolrouter', sc)
    if (!sc.ok) log.warn?.('[dsh-suite-toolrouter] 自检未全绿', sc.checks.filter((c) => c.verdict !== 'ok'))
  }

  // ── 配置（磁盘 + patch 合并；SPEC §10 基线在 shared/config.js） ─────────────
  // readJson 是 async（shared/fsx.js:64），必须 await，否则磁盘层整层静默失效；
  // 磁盘上的键是 SPEC 的 snake_case，内部统一 camelCase（裁定 D-04）。
  const diskCfgRaw = await readJson(suitePath(root, 'config.json'))
  const diskCfg = diskCfgRaw ? toCamel(diskCfgRaw) : null
  // 裁定 D-22：patch 的开关块必须**先剥掉再合并**。
  // schemastery 会把 `.default(false)` 的叶子补成显式值（实测：外层不给
  // `.default()` 也照样递归补全），于是 patch 层会带着
  // `{modules:{trace:false,board:false}, fastpath:{enabled:false}, console:{writeEnabled:false}}`
  // 把磁盘 config.json 整层覆盖掉——P3/P5 就无法靠 `config set` 开通。
  const {
    modules: _pm, fastpath: _pf, console: _pc, passThrough: _pt, rescreen: _pr,
    ...patchRest
  } = config
  const cfg = resolveConfig('toolrouter', diskCfg, patchRest)
  // 默认 false 的开关取「或」：patch 显式 true 优先，否则尊重磁盘值。
  cfg.modules = cfg.modules ?? {}
  cfg.modules.trace = _pm?.trace === true || cfg.modules.trace === true
  // 看板默认启用（统一管控看板纳入默认视图）；默认 true 的开关走「磁盘优先」，
  // 保留用户经 config.json 显式关闭的能力（与 passThrough.auto 同族，裁定 D-22）。
  if (diskCfg?.modules?.board !== undefined) {
    cfg.modules.board = diskCfg.modules.board === true
  } else {
    cfg.modules.board = _pm?.board !== false
  }
  cfg.fastpath = cfg.fastpath ?? {}
  cfg.fastpath.enabled = _pf?.enabled === true || cfg.fastpath.enabled === true
  cfg.console = cfg.console ?? {}
  cfg.console.writeEnabled = _pc?.writeEnabled === true || cfg.console.writeEnabled === true
  // 默认 true 的开关取「磁盘优先」：schemastery 会把 patch 默认补成 true，
  // 无法区分「显式 true」与「默认 true」，所以磁盘显式给值时以磁盘为准。
  cfg.passThrough = cfg.passThrough ?? {}
  if (diskCfg?.passThrough?.auto !== undefined) {
    cfg.passThrough.auto = diskCfg.passThrough.auto === true
  } else {
    cfg.passThrough.auto = _pt?.auto !== false
  }
  cfg.rescreen = cfg.rescreen ?? {}
  cfg.rescreen.enabled = _pr?.enabled === true || cfg.rescreen.enabled === true

  // AV-01 三单同源参数一致性：不一致 → 告警并拒绝联动归并（不阻塞本插件独立运行）
  const same = verifySharedParams({ toolrouter: cfg })
  let coopAllowed = true
  if (!same.ok) {
    coopAllowed = false
    log.warn?.('[dsh-suite-toolrouter] 同源参数不一致，已禁用联动归并（主链路不受影响）', same.mismatches.slice(0, 5))
  }

  // ── core（不对外提供写接口） ──────────────────────────────────────────────
  let core
  try {
    core = new ToolRouterCore({
      ctx, log, cfg, dataRoot, root,
      embedMode: config.embedMode,
      frozen: () => wcFrozen(),
    })
    await core.init()
  } catch (e) {
    // core 失败 → 整包拒绝加载
    log.error?.('[dsh-suite-toolrouter] core 初始化失败，整包拒绝加载', e)
    throw e
  }
  dispose(() => core.dispose())

  // 线上复筛 provider（可选，默认关闭）：统一走 shared/decision.js 的 rescreen 角色
  // —— 额度闸门、连接/生成超时、429 单次退避、置信度门槛、审计都在决策层完成，
  //    这里只负责把「模型层结果」翻译成 core 认识的一行文本；非模型层直接抛 E_MODEL_DEGRADED，
  //    由 core 既有的异步降级链记补偿行（主链路不受影响）。
  if (config.rescreen?.enabled === true) {
    const decision = getSharedDecisionEngine({
      dataRoot,
      ctx,
      log,
      budget: core.budget,
      config: resolveDecisionConfig({ config: config.decision ?? {} }),
    })
    if (decision.hasModel('rescreen')) {
      core.rescreenProvider = async (prompt, opts) => {
        const r = await decision.decide({
          role: 'rescreen',
          prompt,
          meta: { plugin: 'toolrouter', turn_id: opts?.turnId ?? null },
        })
        if (r.layer !== 'model') throw new DecisionError('E_MODEL_DEGRADED', { reason: r.reason ?? 'non_model_layer' })
        return r.text ?? ''
      }
    } else {
      log.warn?.('[dsh-suite-toolrouter] 复筛已开启但决策层无可用模型通道（宿主 llm 服务缺失且未配置 DSH_SUITE_API_KEY），按降级处理')
    }
  }

  // ── 写通道（单一写通道；备份 / 哈希 / 原子替换 / 审计 / 撤销栈） ───────────
  const paths = opsPaths(root)
  const wc = new WriteChannel({
    opsFile: paths.opsFile,
    auditFile: paths.auditFile,
    backupDir: paths.backupDir,
    // 备份双上限走配置面（storage.backupRetentionDays / backupMaxCount）；
    // 缺省或脏值由 fsx.pruneBackups 回落到 30 天 / 120 份常量
    backupRetentionDays: cfg.storage?.backupRetentionDays,
    backupMaxCount: cfg.storage?.backupMaxCount,
    role: cfg.console?.roleDefault ?? 'editor',
    writeEnabled: cfg.console?.writeEnabled === true,
    logger: log,
    onAudit: (ev) => audit(paths.auditFile, ev),
    onReindex: async () => { try { await core.reindex(); core.recomputePassThrough() } catch { /* ignore */ } },
  })
  function wcFrozen() { return wc?.frozen === true }
  wc.setFrozen(frozen, frozenReason)
  dispose(() => wc.setFrozen?.(true, 'plugin_dispose'))

  // ── coop（可选增强；不可用不影响主链路） ─────────────────────────────────
  const coop = new ToolRouterCoop({
    core, cfg, root, log, dataRoot,
    memoryCaller: null, // 裁定 TR-06：宿主无进程内通道注册表，默认走文件只读探测
  })
  try { await coop.init() } catch (e) { log.warn?.('[dsh-suite-toolrouter] coop 初始化失败，联动整体失效', e?.message) }
  if (!coopAllowed) { coop.disabled = true; coop.disabledReason = 'same_source_param_mismatch' }
  dispose(() => coop.dispose())

  // ── api（不绕过保险丝） ───────────────────────────────────────────────────
  // board 在 api 之后创建：用惰性 provider 打通 tr:board 通道，
  // 避免把未初始化的模块实例传给 api（D16：board 失败仅禁用，不拖垮 api）。
  let boardInstance = null
  let api
  // P1-6：显式 force 重发现要活体 agent 句柄（agent-scoped 工具视图）。
  // api 先于 tctx 构造，故用 ref 惰性取值。
  const tctxRef = { current: null }
  try {
    const channel = new Channel({ auditFile: paths.auditFile, logger: log })
    api = new ToolRouterApi({
      ctx, log, core, cfg, root,
      write: wc,
      channel,
      coop,
      boardProvider: () => boardInstance,
      frozen: () => wcFrozen(),
      role: cfg.console?.roleDefault ?? 'editor',
      agentProvider: () => tctxRef.current?.pickLiveAgent?.() ?? null,
    })
    await api.init()
  } catch (e) {
    log.error?.('[dsh-suite-toolrouter] api 初始化失败，整包拒绝加载', e)
    throw e
  }

  // ── ctx：工具段装配 + 工具收窄 ────────────────────────────────────────────
  const tctx = new ToolRouterCtx({
    ctx, log, core, cfg,
    writeAudit: (ev) => audit(paths.auditFile, ev),
    frozen: () => wcFrozen(),
  })
  tctxRef.current = tctx
  await tctx.init()
  dispose(() => tctx.dispose())

  // ── hooks（全部 try/catch + WARN，异常绝不阻塞主对话） ─────────────────────
  if (typeof ctx.on === 'function') {
    const on = (event, handler, waterfall) => {
      ctx.on(event, handler, waterfall)
      dispose(() => { try { ctx.off?.(event, handler, waterfall) } catch { /* ignore */ } })
    }

    on('agent/created', async (payload) => { await tctx.onAgentCreated(payload) })
    on('agent/disposed', (payload) => tctx.onAgentDisposed(payload))
    on('agent/pre-step', async function (payload, next) { return tctx.onPreStep(payload, next) }, true)
    on('agent/turn-stopping', async (payload) => { await tctx.onTurnStopping(payload) })

    // 实盘探针：注册在最末（prepend 后位于最外层），包住整条 pre-step 瀑布。
    // 宿主（dsh-action-cards / dsh-agent-instructions）会直接读 decision.kind；
    // 若这里观察到 undefined / 异常，就是"本轮运行失败"的定位证据。
    // 默认**关闭**（diagnostics.preStepTrace），只读、限 200 行、不影响主链路。
    // 排查时把它打开即可，不必再改代码；长期开启只会白写盘。
    const traceCfg = tctx.cfg?.diagnostics ?? {}
    let preStepTraceLeft = traceCfg.preStepTrace === true ? Math.max(1, Number(traceCfg.preStepTraceLines ?? 200)) : 0
    on('agent/pre-step', async function dshSuitePreStepTrace(payload, next) {
      const t0 = Date.now()
      let value
      let failure = null
      try {
        value = await next()
      } catch (e) {
        failure = e
      }
      try {
        if (preStepTraceLeft > 0) {
          preStepTraceLeft -= 1
          appendJsonlSync(tctx.core.p('registry', 'prestep-trace.jsonl'), {
            ts: Date.now(),
            ms: Date.now() - t0,
            payloadKeys: payload && typeof payload === 'object' ? Object.keys(payload).slice(0, 10) : [typeof payload],
            payloadMessages: Array.isArray(payload?.messages) ? payload.messages.length : null,
            valueType: typeof value,
            valueKeys: value && typeof value === 'object' ? Object.keys(value) : null,
            valueKind: value?.kind ?? null,
            valueMessages: Array.isArray(value?.messages) ? value.messages.length : null,
            messageShapes: Array.isArray(value?.messages)
              ? value.messages.slice(-4).map((m) => ({
                role: m?.role ?? null,
                keys: m && typeof m === 'object' ? Object.keys(m).slice(0, 8) : [typeof m],
                content: Array.isArray(m?.content) ? 'array' : typeof m?.content,
                partTypes: Array.isArray(m?.content) ? [...new Set(m.content.map((p) => p?.type ?? typeof p))].slice(0, 6) : null,
              }))
              : null,
            error: failure ? String(failure?.stack ?? failure?.message ?? failure).slice(0, 900) : null,
          })
        }
      } catch { /* 诊断失败不影响主链路 */ }
      if (failure) throw failure
      return value
    }, true)

    // 模型请求未注入的工具 → not_in_candidates + 三级兜底（SPEC §6.6）
    // 本插件不拥有决策：必须 return next()
    on('tools/pre-execute', async function (exec, next) {
      try {
        const name = exec?.name ?? exec?.toolName
        const agent = exec?.agent
        const meta = agent?.id ? tctx.agents.get(agent.id) : null
        if (name && meta) {
          const st = tctx.bySession.get(meta.sessionId)
          if (st && !(st.finalSet ?? []).includes(name)) {
            core.noteRequestedNotInCandidates(meta.sessionId, [name], st.finalSet ?? [])
            st.notInCandidates = [...new Set([...(st.notInCandidates ?? []), name])]
            const r = await tctx.onMiss({
              sessionId: meta.sessionId,
              question: st.question ?? '',
              requested: [name],
            })
            if (r?.level === 1 || r?.level === 2) {
              st.supplemented = true
              // P1：补注入工具名留痕，供下一轮判"是否仍相关"（关键词兜底）
              st.supplementedNames = [...new Set([...(st.supplementedNames ?? []), ...(r.added ?? [])])].slice(0, 8)
            }
          }
        }
      } catch (e) {
        log.warn?.('[dsh-suite-toolrouter] tools/pre-execute 处理失败（不阻塞）', e?.message)
      }
      return next()
    }, true)

    // 工具调用后：更新使用计数与信号（SPEC §4.5）
    on('tools/post-execute', async function (exec, result, next) {
      try {
        const name = exec?.name ?? exec?.toolName
        if (name) core.onToolUsed(name, { recovered: false })
        // P0 档位命中矩阵：本轮真的调用了工具 → 计数（turn-stopping 时写进 state/tier-stats.json）
        const meta = exec?.agent?.id ? tctx.agents.get(exec.agent.id) : null
        if (meta) {
          const st = tctx.bySession.get(meta.sessionId)
          if (st) st.toolCallsThisTurn = (Number(st.toolCallsThisTurn ?? 0) || 0) + 1
        }
      } catch (e) {
        log.warn?.('[dsh-suite-toolrouter] tools/post-execute 处理失败（不阻塞）', e?.message)
      }
      return next()
    }, true)
  }

  // ── trace / board：失败仅禁用该模块 ──────────────────────────────────────
  const modules = { trace: null, board: null }
  if (cfg.modules?.trace === true) {
    try {
      const { ToolRouterTrace } = await import('./trace.js')
      modules.trace = new ToolRouterTrace({ core, cfg, root, log })
      await modules.trace.init()
    } catch (e) {
      log.warn?.('[dsh-suite-toolrouter] trace 模块初始化失败，仅禁用该模块', e?.message)
      modules.trace = null
    }
  }
  if (cfg.modules?.board === true) {
    try {
      const { ToolRouterBoard } = await import('./board.js')
      modules.board = new ToolRouterBoard({ core, cfg, root, log, api, coop })
      await modules.board.init()
      boardInstance = modules.board
    } catch (e) {
      log.warn?.('[dsh-suite-toolrouter] board 模块初始化失败，仅禁用该模块', e?.message)
      modules.board = null
      boardInstance = null
    }
  }

  // ── 每日首次启动巡检（会话 TTL / 高危 pinned 复核 / VACUUM） ──────────────
  try { await core.dailySweep() } catch (e) { log.warn?.('[dsh-suite-toolrouter] 巡检失败', e?.message) }

  // ── loopback 数据面（界面已摘除，只挂通道）─────────────────────────────
  const webServer = ctx.get?.('webServer')
  const routes = new RouteHost({ auditFile: paths.auditFile, logger: log, frozen: frozen })
  if (webServer) {
    try {
      for (const d of api.mountRoutes(webServer, routes)) dispose(d)
      dispose(() => routes.disposeAll())
    } catch (e) {
      log.warn?.('[dsh-suite-toolrouter] 路由注册失败，通道不可达（主链路不受影响）', e?.message)
    }
  } else {
    log.warn?.('[dsh-suite-toolrouter] webServer 不可用，通道不可达（主链路不受影响）')
  }

  // ── 宿主能力面（工具/命令/设置/事件，toolrouter 无技能面）──────────────────
  let hostFaces = null
  try {
    const { wireHostFaces } = await import('../shared/host-face.js')
    hostFaces = await wireHostFaces({
      ctx, log, plugin: 'toolrouter', core, cfg, api, schema: Config, dispose,
    })
    if (hostFaces?.errors?.length) {
      log.warn?.('[dsh-suite-toolrouter] 能力面降级清单', hostFaces.errors)
    }
  } catch (e) {
    log.warn?.('[dsh-suite-toolrouter] 能力面对接层载入失败（主链路不受影响）', e?.message)
  }

  log.info?.('[dsh-suite-toolrouter] 就绪', {
    dataRoot,
    root,
    workspace,
    frozen: wcFrozen(),
    modules: { trace: modules.trace ? 'on' : 'off', board: modules.board ? 'on' : 'off' },
    coop: coop.available ? 'on' : 'off',
    embed: config.embedMode,
    rescreen: config.rescreen?.enabled === true && typeof core.rescreenProvider === 'function' ? 'on' : 'off',
    faces: hostFaces?.faces ?? null,
  })

  // cordis 把 apply 的返回值当作 fiber effect 的 disposer：只接受函数或 nullish，
  // 普通对象会在 fiber.ts safeCollect() 里抛 "Invalid effect"（三插件曾因此全部激活失败）。
  // 返回 no-op disposer 并挂上句柄：cordis 拿到合法 disposer，直接调用者仍能读到
  // core/api/writeChannel；真正的清理由开头的 ctx.effect(() => () => {...}) 负责。
  const handle = {
    dataRoot,
    root,
    core,
    api,
    ctx: tctx,
    coop,
    modules,
    writeChannel: wc,
    frozen: () => wcFrozen(),
  }
  return Object.assign(() => {}, handle)
}

// 界面已物理删除：本文件不再读 ui/index.html，也不再注册 HTML 前缀路由。
// 若日后要恢复看板，需同时补回 UI_PREFIX、registerUi 与 isTrustedRequest/readFileSync 导入。

// 线上复筛 provider 已统一收敛到 shared/decision.js（角色 rescreen），
// 本文件不再各自做 `ctx.get('llm')` 探针：宿主没有该服务时，
// 决策层会明确返回 no_provider 而不是静默 undefined。

export default { name, inject, Config, apply }
