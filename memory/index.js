// DSH 全家桶 —— 记忆插件（施工单 v6.4）
// 六模块单包：core / api / trace / graph / curator / compress
// 初始化顺序固定：core → api → trace → graph → curator → compress
// core 或 api 失败 → 整包拒绝加载；后四模块失败 → 仅禁用该模块并记告警

// 裁定 D-14：Config 必须用宿主内置 Schemastery（唯一同时满足官方 config.zh.md
// 与 dsh-app-boot/lib/index.js isNativeConfigSchema 的写法；zod 通不过投影器）
import Schema from '@deepseek-ai/schemastery'
import {
  resolveDataRoot, suitePath, autoRoot, projectRoot, domainIdFor, GLOBAL_DOMAIN,
} from '../shared/paths.js'
import { resolveConfig, toCamel, MEMORY_DEFAULTS, verifySharedParams } from '../shared/config.js'
import { initAll, selfCheck, probeWritable, probeCapacity, probeSyncTakeover, archiveGate } from '../shared/init.js'
import { instanceGuard } from '../shared/singlelock.js'
import { openDb, initSchema, vecRecall, textRecall, planTextQuery, effectiveChars, metaGet, metaSet, vecToBlob, blobToVec, vacuum } from '../shared/db.js'
import { Embedder } from '../shared/embed.js'
import { WriteChannel, opsPaths, verifyDigest, writeDigest } from '../shared/audit.js'
import { Channel, suiteError, ERR } from '../shared/errors.js'
import { RouteHost, channelPath } from '../shared/web.js'
import { BUDGETS, LIMITS, estimateTokens, truncateByBudget, pageSize } from '../shared/budget.js'
import { ORDERS as SUITE_ORDERS } from '../shared/orders.js'
import { getSharedDecisionEngine, resolveDecisionConfig, DecisionError } from '../shared/decision.js'
import {
  judgeFastPath, newSessionState, enterCooldown, tickCooldown, detectDrift,
  JudgeCircuitBreaker, judgeWithTimeout, shingleSim, normalizeText, DEFAULT_RULE_PACK, RULE_VERSION,
} from '../shared/fastpath.js'
import {
  appendJsonl, readJsonl, readJson, writeJson, fileHash, verifyTail, audit, hashText, nextOpId,
} from '../shared/fsx.js'
import { MemoryCore } from './core.js'
import { MemoryCtx } from './ctx.js'
import { MemoryApi } from './api.js'
import { registerUi } from './ui.js'

export const name = 'dsh-suite-memory'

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
    graph: Toggle.default(false),
    curator: Toggle.default(false),
    compress: Toggle.default(false),
  }),
  fastpath: Schema.object({ enabled: Schema.boolean().default(false) }),
  console: Schema.object({ writeEnabled: Schema.boolean().default(false) }),
  approval: Schema.object({
    gate1: Schema.boolean().default(true),
    gate2: Schema.boolean().default(true),
    gate3: Schema.boolean().default(true),
  }).default({}),
})

// ── 注入段 order（自定义数值，不得调 getContextOrder） ───────────────────────
// 唯一分配表在 shared/orders.js：三插件的注入段都在宿主同一个升序列表里，
// 各自挑数字会让 SPEC 七段顺序变成碰运气（见 shared/orders.js 头部说明）。
export const ORDERS = SUITE_ORDERS.memory

// ── 六模块初始化 ────────────────────────────────────────────────────────────
export async function apply(ctx, config) {
  const log = ctx.logger ?? console
  const disposers = []
  const dispose = (fn) => { if (typeof fn === 'function') disposers.push(fn) }
  ctx.effect(() => () => { for (const fn of disposers.splice(0)) { try { fn() } catch (e) { log.warn?.('[dsh-suite-memory] dispose failed', e) } } })

  // ── 数据根与目录 ──────────────────────────────────────────────────────────
  const dataRoot = resolveDataRoot(config.dataRoot)
  const root = autoRoot(dataRoot)
  // F7：启动时只能拿到"部署兜底目录"，它不代表用户当前打开的项目。
  // 这里算出的 domainId 只作**冷启动默认域**；真正的项目域由 ctx.syncDomain()
  // 在每个会话的首轮 / 轻量轮 / 检索前，按该会话自己的工作区重新解析并切换。
  const workspace = ctx.get?.('workingDirectory')?.defaultDirectory ?? process.cwd()
  const domainId = domainIdFor(workspace)

  const init = initAll(dataRoot, { projectId: domainId })
  log.info?.('[dsh-suite-memory] data root', dataRoot, 'domain', domainId, 'dirs', init.dirsCreated)

  // 同步盘接管 / 容量 / 可写 三项启动巡检
  const sync = probeSyncTakeover(dataRoot)
  const writable = probeWritable(dataRoot)
  const capacity = await probeCapacity(dataRoot)
  let frozen = false
  let frozenReason = ''
  if (sync.taken) { frozen = true; frozenReason = 'sync_takeover:' + sync.markers.join(',') }
  else if (!writable.ok) { frozen = true; frozenReason = 'not_writable' }
  else if (capacity.readonly === true) { frozen = true; frozenReason = 'disk_readonly' }

  // 第四项：单实例锁（SPEC §15.8 / D04 / M07）。
  // 宿主没有暴露单实例锁能力（M07 判定不可实现），按 SPEC 的退路自建锁文件 + 心跳；
  // 第二实例启动即自动降为只读，写请求返回冻结类错误（E_FROZEN）。
  // 锁归属是**进程**不是插件（裁定 SL-02），三插件共用同一 dataRoot 时会复用同一 lease。
  const guard = instanceGuard(dataRoot, {
    plugin: 'memory',
    alreadyFrozen: frozen,
    warn: (msg, detail) => log.warn?.(`[dsh-suite-memory] ${msg}`, detail),
  })
  dispose(() => guard.release())
  if (guard.frozen && !frozen) { frozen = true; frozenReason = guard.frozenReason }
  if (frozen) log.warn?.('[dsh-suite-memory] 写入冻结', frozenReason)

  if (config.selfCheckOnStart) {
    const sc = await selfCheck(dataRoot, { warnGb: 5, readonlyGb: 2 })
    archiveGate(dataRoot, 'memory', sc)
    if (!sc.ok) log.warn?.('[dsh-suite-memory] 自检未全绿', sc.checks.filter((c) => c.verdict !== 'ok'))
  }

  // ── 配置 ──────────────────────────────────────────────────────────────────
  // readJson 是 async（shared/fsx.js:64），必须 await，否则磁盘层整层静默失效；
  // 磁盘上的键是 SPEC 的 snake_case，内部统一 camelCase（裁定 D-04），
  // 所以要过 toCamel 再交给 resolveConfig（它只做 deepMerge，不转键名）。
  const diskCfgRaw = await readJson(suitePath(root, 'config.json'))
  const diskCfg = diskCfgRaw ? toCamel(diskCfgRaw) : null
  // 裁定 D-22（修正版）：开关块必须**先剥掉再合并**。
  // schemastery 会把 `.default(false)` 的叶子补成显式值（实测：外层不给
  // `.default()` 也照样递归补全，`config.console` 恒为 `{writeEnabled:false}`），
  // 于是 patch 层会带着全 false 的开关块把磁盘 config.json 整层覆盖掉——
  // P3/P5 就无法靠 `config set` 开通。剥掉后开关按「或」裁决：
  // patch 显式 true 优先，否则尊重磁盘值。
  const { modules: _pm, fastpath: _pf, console: _pc, ...patchRest } = config
  const cfg = resolveConfig('memory', diskCfg, patchRest)
  const patchModules = _pm ?? {}
  cfg.modules = cfg.modules ?? {}
  for (const k of ['trace', 'graph', 'curator', 'compress']) {
    cfg.modules[k] = patchModules[k] === true || cfg.modules[k] === true
  }
  cfg.fastpath = cfg.fastpath ?? {}
  cfg.fastpath.enabled = _pf?.enabled === true || cfg.fastpath.enabled === true
  cfg.console = cfg.console ?? {}
  cfg.console.writeEnabled = _pc?.writeEnabled === true || cfg.console.writeEnabled === true

  // AV-01 三单同源参数一致性（记忆单独立也不阻断主链路，只告警）
  const same = verifySharedParams({ memory: cfg })
  if (!same.ok) log.warn?.('[dsh-suite-memory] 同源参数不一致（不阻塞主链路）', same.mismatches.slice(0, 5))

  // ── 模型层 ────────────────────────────────────────────────────────────────
  const embedder = new Embedder({ mode: config.embedMode, logger: log })
  dispose(() => embedder.dispose?.())

  // ── 索引 ──────────────────────────────────────────────────────────────────
  const dbFile = suitePath(root, 'index', 'memory.db')
  let db
  try {
    db = openDb(dbFile)
    initSchema(db, 'memory')
  } catch (e) {
    // 索引损坏 → 派生数据可重建：隔离坏库后重建
    log.warn?.('[dsh-suite-memory] 索引打开失败，尝试重建', e?.message)
    const { renameSync } = await import('node:fs')
    try { renameSync(dbFile, `${dbFile}.corrupt-${Date.now()}`) } catch {}
    db = openDb(dbFile)
    initSchema(db, 'memory')
  }
  dispose(() => { try { db.close() } catch {} })

  // ── 写通道 ────────────────────────────────────────────────────────────────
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
    onAudit: (ev) => audit(suitePath(root, 'metrics', 'console_audit.jsonl'), ev),
    onReindex: () => core.reindex(),
  })
  wc.setFrozen(frozen, frozenReason)
  dispose(() => wc.setFrozen?.(true, 'plugin_dispose'))

  // ── core（不对外提供写接口） ──────────────────────────────────────────────
  const core = new MemoryCore({
    ctx, log, cfg, db, embedder, dataRoot, root, domainId, workspace,
    frozen: () => wc.frozen === true,
    frozenReason: () => wc.frozenReason ?? '',
  })
  await core.init()

  // ── api（不绕过保险丝） ───────────────────────────────────────────────────
  const api = new MemoryApi({ ctx, log, cfg, core, wc, dataRoot, root, domainId })
  const channel = new Channel({
    auditFile: suitePath(root, 'metrics', 'console_audit.jsonl'),
    logger: log,
  })
  api.register(channel)
  await api.init()

  // ── ctx：注入装配 ─────────────────────────────────────────────────────────
  const mctx = new MemoryCtx({ ctx, log, cfg, core, embedder, dataRoot, root, domainId })
  await mctx.init()
  dispose(() => mctx.dispose())

  // ── 检索改写（可选）：本地 hash-bow 对自然问句只有约 1/5 命中率，
  // 有模型通道时把问句改写成检索词再召一次（两路按 id 取高分合并）。
  // 走决策层 expand 角色：额度、超时、审计统一在 shared/decision.js，失败静默降级。
  if (cfg.retrieve?.expand?.enabled !== false) {
    const decision = getSharedDecisionEngine({
      dataRoot, ctx, log,
      budget: core.budget,
      config: resolveDecisionConfig({ config: cfg.decision ?? {} }),
    })
    if (decision.hasModel('expand')) {
      mctx.expandProvider = async (question) => {
        const r = await decision.decide({
          role: 'expand',
          prompt: [
            '把用户这句话改写成用于本地记忆库检索的关键词。',
            '要求：只输出关键词，空格分隔，3–6 个，优先名词与专名，不要解释、不要标点、不要换行。',
            `用户原话：${question}`,
          ].join('\n'),
          meta: { plugin: 'memory', stage: 'query_expand' },
        })
        if (r.layer !== 'model') throw new DecisionError('E_MODEL_DEGRADED', { reason: r.reason ?? 'non_model_layer' })
        return r.text ?? ''
      }
      // 词面 + 改写都空时的兜底：把条目清单交给模型直选（个人级库几十条时最有效）
      mctx.pickProvider = async (question, items) => {
        const list = items.map((x) => `${x.no}. ${x.text}`).join('\n')
        const r = await decision.decide({
          role: 'expand',
          prompt: [
            '下面是一个本地记忆库的条目清单（编号. 正文）。',
            '请判断哪些条目与用户的问题相关，最多选 3 条；一条都不相关就返回空数组。',
            '只输出 JSON，不要解释：{"ids":[编号...],"confidence":0到1的小数}',
            '',
            '用户问题：' + question,
            '',
            '条目清单：',
            list,
          ].join('\n'),
          meta: { plugin: 'memory', stage: 'model_pick' },
        })
        if (r.layer !== 'model') throw new DecisionError('E_MODEL_DEGRADED', { reason: r.reason ?? 'non_model_layer' })
        return r.text ?? ''
      }
    } else {
      log.info?.('[dsh-suite-memory] 检索改写未启用（决策层无可用模型通道），按本地召回运行')
    }
  }

  // ── hooks：会话开始 / 模型请求前 / 工具调用后 / 轮次结束 / 会话结束 ────────
  const sessions = new Map()
  const breaker = new JudgeCircuitBreaker({
    consecutive: cfg.fastpath?.autoDisableThreshold?.consecutive ?? 3,
    perSession: cfg.fastpath?.autoDisableThreshold?.perSession ?? 5,
  })
  const rulePack = core.rulePack()

  const onCreated = (payload) => {
    try {
      const agent = payload?.agent
      const sid = String(agent?.id ?? 'unknown')
      const st = newSessionState(sid, RULE_VERSION, cfg.fastpath?.sessionStateTtlDays ?? 7)
      sessions.set(sid, st)
      core.onSessionStart({ sessionId: sid, source: payload?.source })
      mctx.onSessionStart({ agent, sessionId: sid })
    } catch (e) { log.warn?.('[dsh-suite-memory] agent/created 异常（不阻塞）', e?.message) }
  }
  if (ctx.on) {
    ctx.on('agent/created', onCreated)
    dispose(() => ctx.off?.('agent/created', onCreated))

    // 模型请求前：快答判定先行，未命中方检索打分装配
    const onPreStep = async function (payload, next) {
      let decision
      try { decision = await next() } catch (e) { throw e }
      // 下游插件会直接读 decision.kind；本层绝不能把 undefined 传下去（否则整轮崩）
      if (!decision || typeof decision !== 'object') {
        decision = { kind: 'enter', messages: Array.isArray(payload?.messages) ? payload.messages : [] }
      }
      try {
        if (decision.kind !== 'enter') return decision
        const agent = payload?.agent
        const sid = String(agent?.id ?? 'unknown')
        const st = sessions.get(sid) ?? newSessionState(sid, RULE_VERSION, 7)
        sessions.set(sid, st)
        const last = payload?.messages?.[payload.messages.length - 1]
        const text = core.extractUserText(last)

        let lane = 'full'
        let judged = null
        if (cfg.fastpath?.enabled === true) {
          judged = await judgeWithTimeout({
            text,
            sessionId: sid,
            inCooldown: (st.cooldownLeft ?? 0) > 0,
            hasActiveSubtask: core.hasActiveSubtask(sid),
            prevSupplement: core.lastTurnSupplemented(sid),
            prevWasLight: st.lastLane === 'chat' || st.lastLane === 'light_tool',
            judgeError: breaker.tripped,
            toolIndex: [],
          }, rulePack, { hardTimeoutMs: cfg.fastpath?.judgeHardTimeoutMs ?? 80, breaker })
          if (!judged) { breaker.record(); lane = 'full' }
          else { lane = judged.lane; breaker.record?.(false) }
        }

        if (lane === 'chat' || lane === 'light_tool') {
          st.lastLane = lane
          tickCooldown(st, core.monotonicNow())
          core.recordLightTurn({ turnId: core.turnIdOf(payload), sessionId: sid, lane, judged })
          mctx.onLightTurn({ agent, lane, judged })
          return decision
        }
        st.lastLane = 'full'
        tickCooldown(st, core.monotonicNow())
        // 检索装配：assembleRetrieved 只负责算分并把结果写进 mctx._blocks，
        // 由 systemPrompt.context 的 `dsh-suite.memory.retrieved` 段输出（见 apply() 内 sp.context 注册），
        // 宿主 runtimeContext 会把这些命名段统一打包成一条合法 runtime-context 用户消息。
        // 这里**不再**改写 decision.messages —— 自拼 user 消息既违反 MessageBase 契约
        // （id/content/source 三字段必需，且 MessageSourceMap 没有 plugin 这个 kind），
        // 又会触发宿主 agent-loop `message.source.kind` 的零防御读取而整轮崩。
        await mctx.assembleRetrieved({ payload, sessionId: sid })
        return decision
      } catch (e) {
        log.warn?.('[dsh-suite-memory] pre-step 异常（降级放行）', e?.message)
        return decision
      }
    }
    ctx.on('agent/pre-step', onPreStep, true)
    dispose(() => ctx.off?.('agent/pre-step', onPreStep, true))

    // 轮次结束：写决策日志与轮次记录
    const onTurnStopping = async (payload) => {
      try {
        const sid = String(payload?.agent?.id ?? 'unknown')
        // ① 先沉淀：本轮用户若有显式陈述（"以后都/每次/不要…"），落成 L3 条目
        //    —— 只认显式指令，不推断偏好；长度/近重复/每日上限三重闸门，失败静默。
        try {
          const msgs = Array.isArray(payload?.messages) ? payload.messages : []
          const lastUser = [...msgs].reverse().find((m) => m?.role === 'user')
          const utext = core.extractUserText(lastUser)
          if (utext) {
            const cap = core.captureUserStatement({ text: utext, turnId: core.turnIdOf(payload) })
            if (cap?.ok) log.info?.('[dsh-suite-memory] 已自动沉淀一条记录', cap.mem_id)
          }
        } catch (e) { log.warn?.('[dsh-suite-memory] 自动沉淀异常（不阻塞）', e?.message) }
        await core.onTurnStop({ payload, sessionId: sid })
      } catch (e) { log.warn?.('[dsh-suite-memory] turn-stopping 异常（不阻塞）', e?.message) }
    }
    ctx.on('agent/turn-stopping', onTurnStopping)
    dispose(() => ctx.off?.('agent/turn-stopping', onTurnStopping))

    // 新用户输入：漂移检测 + 逃逸判定
    const onInserted = (payload) => {
      try {
        const sid = String(payload?.agent?.id ?? 'unknown')
        const st = sessions.get(sid)
        if (!st) return
        const text = core.extractUserText(payload?.message)
        if (core.detectUserCorrection(text, st)) {
          enterCooldown(st, 'user_correction', cfg.fastpath?.cooldownTurns ?? 3)
          core.recordEscape({ sessionId: sid, escapeType: 'user_correction' })
        }
      } catch (e) { log.warn?.('[dsh-suite-memory] inbox/inserted 异常（不阻塞）', e?.message) }
    }
    ctx.on('agent/inbox/inserted', onInserted)
    dispose(() => ctx.off?.('agent/inbox/inserted', onInserted))
  }

  // ── 稳定前缀块（会话开始建立，只算一次） ──────────────────────────────────
  // 稳定前缀块：交给 core.stableBlock，它内部按正文文件 mtime+size 失效，
// 运行期改了 profile.md / MEMORY.md 下一轮就生效，不必重启宿主。
  const stableText = (key) => core.stableBlock(key)
  const sp = ctx.systemPrompt
  if (sp?.context) {
    // 记忆位置头：agent 常因不知道记忆落在哪个路径而反复翻目录找。
    // 这里把四层正文与索引库的绝对路径写进画像段，成本约 300 字节，省掉整轮搜索。
    //
    // 必须**每次现场求值**：这里的 domainId 是 apply() 冷启动时按部署兜底目录算出的默认域
    // （实测 C:\Users\...\profiles\desktop → p_7eznh6），而真实项目域由 ctx.syncDomain()
    // 每轮按会话工作区切换（实测 D:\deep seek\1 → p_143lplh）。曾经这里用 IIFE 只算一次，
    // 切域后路径头仍然写着旧域，agent 照着旧路径去读 L3/L4 必然读到空文件。
    const buildPathsHeader = () => {
      try {
        const liveDomain = core.domainId ?? domainId
        const proj = projectRoot(dataRoot, liveDomain)
        let today = ''
        try { today = core.journalPath() } catch { today = suitePath(proj, 'journal', 'YYYY-MM-DD.md') }
        return [
          '## 记忆文件位置（直接读写这些路径，不要另行搜索）',
          `- 数据根：${dataRoot}`,
          `- L1 全局画像：${suitePath(root, 'profile', 'profile.md')}`,
          `- L2 全局规则：${suitePath(root, 'user', 'MEMORY.md')}`,
          `- L3 项目约定：${suitePath(proj, 'project', 'MEMORY.md')}（域 ${liveDomain}）`,
          `- L4 当日日志：${today}`,
          `- 检索索引（派生数据）：${suitePath(root, 'index', 'memory.db')}`,
          '- 格式：每行必须以 "- " 开头才会被扫描；#pinned 常驻、#scope:g 全局、#scope:p 项目；改完正文文件必须 reindex，否则召回为空',
        ].join('\n')
      } catch (e) {
        log.warn?.('[dsh-suite-memory] 记忆位置头生成失败（不影响画像段）', e?.message)
        return ''
      }
    }
    const withPaths = (key) => {
      const body = stableText(key)
      if (key !== 'profile') return body
      const pathsHeader = buildPathsHeader()
      return pathsHeader ? `${pathsHeader}\n\n${body}` : body
    }
    sp.context({ name: 'dsh-suite.memory.profile', order: ORDERS.profile, interpolate: false, required: false,
      text: () => withPaths('profile') })
    sp.context({ name: 'dsh-suite.memory.project', order: ORDERS.project, interpolate: false, required: false,
      text: () => stableText('project') })
    sp.context({ name: 'dsh-suite.memory.retrieved', order: ORDERS.retrieved, interpolate: false, required: false,
      text: (actx) => mctx.retrievedFor(actx) })
  } else {
    log.warn?.('[dsh-suite-memory] systemPrompt 不可用，注入段降级为无注入')
  }

  // ── 后四模块：失败仅禁用该模块 ────────────────────────────────────────────
  const modules = {}
  if (cfg.modules?.trace === true) {
    try {
      const { MemoryTrace } = await import('./trace.js')
      modules.trace = new MemoryTrace({ ctx, log, cfg, core, api })
      await modules.trace.init()
    } catch (e) { log.warn?.('[dsh-suite-memory] trace 模块初始化失败，仅禁用该模块', e?.message); modules.trace = null }
  }
  if (cfg.modules?.graph === true) {
    try {
      const { MemoryGraph } = await import('./graph.js')
      modules.graph = new MemoryGraph({ ctx, log, cfg, core, api, wc })
      await modules.graph.init()
      // 面板「重建关系」按钮走 mem:graphRebuild，handler 需要拿到实例。
      // 不注入就等于通道永远 E_COOP_UNAVAILABLE。
      api.graph = modules.graph
    } catch (e) { log.warn?.('[dsh-suite-memory] graph 模块初始化失败，仅禁用该模块', e?.message); modules.graph = null }
  }
  if (cfg.modules?.curator === true) {
    try {
      const { MemoryCurator } = await import('./curator.js')
      modules.curator = new MemoryCurator({ ctx, log, cfg, core, wc })
      await modules.curator.init()
    } catch (e) { log.warn?.('[dsh-suite-memory] curator 模块初始化失败，仅禁用该模块', e?.message); modules.curator = null }
  }
  if (cfg.modules?.compress === true) {
    try {
      const { MemoryCompress } = await import('./compress.js')
      modules.compress = new MemoryCompress({ ctx, log, cfg, core })
      await modules.compress.init()
    } catch (e) { log.warn?.('[dsh-suite-memory] compress 模块初始化失败，仅禁用该模块', e?.message); modules.compress = null }
  }

  // ── 每日首次启动巡检（TTL 清理 / digest 校验 / 归档） ─────────────────────
  core.dailySweep()

  // ── loopback 数据面 + UI ──────────────────────────────────────────────────
  const webServer = ctx.get?.('webServer')
  const routes = new RouteHost({ auditFile: suitePath(root, 'metrics', 'console_audit.jsonl'), logger: log })
  if (webServer) {
    api.mountRoutes(webServer, routes)
    dispose(() => routes.disposeAll())
    dispose(await registerUi({ ctx, log, webServer, core, api, cfg, domainId }))
  } else {
    log.warn?.('[dsh-suite-memory] webServer 不可用，通道与界面不可达（主链路不受影响）')
  }

  // ── 宿主能力面（工具/命令/技能/设置/事件）────────────────────────────────
  // 每个面独立降级：任一面失败只禁用该面，不影响主链路。契约见 docs/HOST-CONTRACTS.md
  let hostFaces = null
  try {
    const { wireHostFaces } = await import('../shared/host-face.js')
    hostFaces = await wireHostFaces({
      ctx, log, plugin: 'memory', core, cfg, api, schema: Config, dispose,
    })
    if (hostFaces?.errors?.length) {
      log.warn?.('[dsh-suite-memory] 能力面降级清单', hostFaces.errors)
    }
  } catch (e) {
    log.warn?.('[dsh-suite-memory] 能力面对接层载入失败（主链路不受影响）', e?.message)
  }

  log.info?.('[dsh-suite-memory] 就绪', {
    dataRoot, domain: domainId, frozen: wc.frozen === true,
    modules: Object.fromEntries(Object.entries(modules).map(([k, v]) => [k, v ? 'on' : 'off'])),
    embed: embedder.mode ?? config.embedMode,
    faces: hostFaces?.faces ?? null,
  })

  // cordis 把 apply 的返回值当作 fiber effect 的 disposer：只接受函数或 nullish，
  // 普通对象会在 fiber.ts safeCollect() 里抛 "Invalid effect"（三插件曾因此全部激活失败）。
  // 这里返回一个 no-op disposer，并把句柄挂到它上面：cordis 拿到合法 disposer，
  // 直接调用者（boot.contract 等测试）仍能从返回值读到 core/api/writeChannel。
  // 真正的资源清理仍由本函数开头的 ctx.effect(() => () => {...}) 负责。
  const handle = {
    dataRoot, domainId, root,
    core, api, ctx: mctx, modules,
    writeChannel: wc,
    frozen: () => wc.frozen === true,
    faces: hostFaces?.faces ?? null,
  }
  return Object.assign(() => {}, handle)
}

export default { name, inject, Config, apply }
