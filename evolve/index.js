// DSH 全家桶 —— 进化引擎（技能与偏好学习，施工单 v1.1）
// 四模块单包：core / api / ctx / trace
// 初始化顺序固定：core → api → ctx → trace
// core 或 api 失败 → 整包拒绝加载；trace 失败 → 仅禁用该模块并记告警
//
// 裁定 D-14（lead 定）：Config 必须用宿主内置 Schemastery（唯一同时满足官方 config.zh.md
//   与 dsh-app-boot/lib/index.js isNativeConfigSchema 的写法；zod 通不过投影器）。
//   包名 @deepseek-ai/schemastery，从 profile 内本包路径可解析，默认导出是函数；
//   不在 package.json 加 dependencies（宿主 profile 已内置）。

import Schema from '@deepseek-ai/schemastery'
import { readFileSync } from 'node:fs'

import { resolveDataRoot, suitePath, domainIdFor } from '../shared/paths.js'
import { resolveConfig, toCamel, verifySharedParams } from '../shared/config.js'
import { initAll, selfCheck, probeWritable, probeCapacity, probeSyncTakeover, archiveGate } from '../shared/init.js'
import { instanceGuard } from '../shared/singlelock.js'
import { Embedder } from '../shared/embed.js'
import { WriteChannel, opsPaths } from '../shared/audit.js'
import { Channel } from '../shared/errors.js'
import { RouteHost } from '../shared/web.js'
import { readJson, audit } from '../shared/fsx.js'
import { RULE_VERSION, newSessionState, enterCooldown, tickCooldown, DEFAULT_RULE_PACK } from '../shared/fastpath.js'
import { ORDERS as SUITE_ORDERS } from '../shared/orders.js'

import { EvolveCore } from './core.js'
import { EvolveCtx } from './ctx.js'
import { EvolveApi } from './api.js'
import { Precip, judgeSignalText } from './precip.js'
import { SkillPackages } from './packages.js'
import { getSharedDecisionEngine, resolveDecisionConfig, DecisionError } from '../shared/decision.js'

export const name = 'dsh-suite-evolve'

// 只写硬依赖；其余服务一律 ctx.get?.() 软取，拿不到就降级
export const inject = ['systemPrompt']

// 模块开关既接受扁平布尔（基线写法），也接受施工单的 `{ enabled: true }` 嵌套写法；
// 归一在 shared/config.js 的 resolveConfig → normalizeModules 里统一完成。
const Toggle = Schema.union([Schema.boolean(), Schema.object({ enabled: Schema.boolean() })])

export const Config = Schema.object({
  dataRoot: Schema.string().default(''),
  selfCheckOnStart: Schema.boolean().default(true),
  embedMode: Schema.union(['hash-bow', 'python-sidecar', 'lexical-only']).default('hash-bow'),
  modules: Schema.object({ trace: Toggle.default(false) }).default({}),
  fastpath: Schema.object({ enabled: Schema.boolean().default(false) }).default({}),
  console: Schema.object({ writeEnabled: Schema.boolean().default(false) }).default({}),
  inject: Schema.object({
    positionMode: Schema.union(['before_retrieval', 'after_retrieval', 'none']).default('before_retrieval'),
  }).default({}),
  // 沉淀 API 档默认关闭（SPEC §7）；本地规则层为默认实现
  precipApiEnabled: Schema.boolean().default(false),
  // 写通道角色默认 editor（SPEC §6.3）
  role: Schema.union(['viewer', 'editor', 'admin']).default('editor'),
})

/** 注入段 order：唯一分配表在 shared/orders.js（宿主按 order 升序拼接，三插件共用一个列表）。 */
export const ORDERS = SUITE_ORDERS.evolve

export async function apply(ctx, config) {
  const log = ctx.logger ?? console
  const disposers = []
  const dispose = (fn) => { if (typeof fn === 'function') disposers.push(fn) }
  ctx.effect(() => () => {
    for (const fn of disposers.splice(0)) {
      try { fn() } catch (e) { log.warn?.('[dsh-suite-evolve] dispose failed', e?.message) }
    }
  })

  // ── 数据根与目录 ──────────────────────────────────────────────────────────
  const dataRoot = resolveDataRoot(config.dataRoot)
  const root = suitePath(dataRoot, 'auto', 'evolution')
  const workspace = ctx.get?.('workingDirectory')?.defaultDirectory ?? process.cwd()
  const domainId = domainIdFor(workspace)

  const init = initAll(dataRoot, { projectId: domainId })
  log.info?.('[dsh-suite-evolve] data root', dataRoot, 'domain', domainId, 'dirs', init.dirsCreated)

  // 同步盘接管 / 容量 / 可写 三项启动巡检（SPEC §16.5：命中即冻结写入）
  const sync = probeSyncTakeover(dataRoot)
  const writable = probeWritable(dataRoot)
  const capacity = await probeCapacity(dataRoot)
  let frozen = false
  let frozenReason = ''
  if (sync.taken) { frozen = true; frozenReason = 'sync_takeover:' + sync.markers.join(',') }
  else if (!writable.ok) { frozen = true; frozenReason = 'not_writable' }
  else if (capacity.readonly === true) { frozen = true; frozenReason = 'disk_readonly' }

  // 第四项：单实例锁（SPEC §15.8 / D04 / M07）。第二实例降只读，写请求返回 E_FROZEN。
  const guard = instanceGuard(dataRoot, {
    plugin: 'evolve',
    alreadyFrozen: frozen,
    warn: (msg, detail) => log.warn?.(`[dsh-suite-evolve] ${msg}`, detail),
  })
  dispose(() => guard.release())
  if (guard.frozen && !frozen) { frozen = true; frozenReason = guard.frozenReason }
  if (frozen) log.warn?.('[dsh-suite-evolve] 写入冻结', frozenReason)

  if (config.selfCheckOnStart) {
    const sc = await selfCheck(dataRoot, { warnGb: 5, readonlyGb: 2 })
    archiveGate(dataRoot, 'evolve', sc)
    if (!sc.ok) log.warn?.('[dsh-suite-evolve] 自检未全绿', sc.checks.filter((c) => c.verdict !== 'ok'))
  }

  // ── 配置 ──────────────────────────────────────────────────────────────────
  const diskCfgRaw = await readJson(suitePath(root, 'config.json'))
  const diskCfg = diskCfgRaw ? toCamel(diskCfgRaw) : null
  // 裁定 D-22（修正版）：开关块必须**先剥掉再合并**。
  // schemastery 会把 `.default(false)` 的叶子补成显式值（实测：外层不给
  // `.default()` 也照样递归补全），于是 patch 层会带着全 false 的开关块
  // 把磁盘 config.json 整层覆盖掉——P3/P5 就无法靠 `config set` 开通。
  const {
    modules: _pm, fastpath: _pf, console: _pc, inject: _pi,
    precipApiEnabled: _pp, ...patchRest
  } = config
  const cfg = resolveConfig('evolve', diskCfg, patchRest)
  // 默认 false 的开关取「或」：patch 显式 true 优先，否则尊重磁盘值。
  cfg.modules = cfg.modules ?? {}
  cfg.modules.trace = _pm?.trace === true || cfg.modules.trace === true
  cfg.fastpath = cfg.fastpath ?? {}
  cfg.fastpath.enabled = _pf?.enabled === true || cfg.fastpath.enabled === true
  cfg.console = cfg.console ?? {}
  cfg.console.writeEnabled = _pc?.writeEnabled === true || cfg.console.writeEnabled === true
  cfg.inject = cfg.inject ?? {}
  // 字符串枚举：磁盘显式给值优先（schemastery 默认值无法与显式值区分）
  cfg.inject.positionMode = diskCfg?.inject?.positionMode ?? _pi?.positionMode ?? cfg.inject.positionMode
  cfg.precipApiEnabled = _pp === true || diskCfg?.precipApiEnabled === true
  cfg.riskHighThreshold = cfg.fuse?.riskHighThreshold ?? cfg.riskHighThreshold ?? 70

  // AV-01 三单同源参数一致性（不阻塞主链路，只告警）
  const same = verifySharedParams({ evolve: cfg })
  if (!same.ok) log.warn?.('[dsh-suite-evolve] 同源参数不一致（不阻塞主链路）', same.mismatches.slice(0, 5))

  // ── 模型层 ────────────────────────────────────────────────────────────────
  const embedder = new Embedder({ mode: config.embedMode, logger: log })
  dispose(() => embedder.dispose?.())

  // ── core（不对外提供写接口） ──────────────────────────────────────────────
  const core = new EvolveCore({
    dataRoot,
    config: cfg,
    logger: log,
    embedder,
    skipSelfCheck: true,
  })
  try {
    await core.load()
  } catch (e) {
    log.error?.('[dsh-suite-evolve] core 初始化失败，整包拒绝加载', e)
    try { core.dispose() } catch { /* ignore */ }
    throw e
  }
  dispose(() => core.dispose())

  // ── 技能召回兜底（可选）：本地 hash-bow 对跨词改写同样只有约 1/3 命中，
  // 有模型通道时在"候选为空"时让模型在技能清单里直选一次。走决策层 expand 角色
  // 统一额度/超时/审计；无通道或超时则静默回落本地候选。
  if (cfg.skills?.pick?.enabled !== false) {
    try {
      const decision = getSharedDecisionEngine({
        dataRoot, ctx, log,
        budget: core.budget,
        config: resolveDecisionConfig({ config: cfg.decision ?? {} }),
      })
      if (decision.hasModel('expand')) {
        core.pickProvider = async (prompt) => {
          const r = await decision.decide({
            role: 'expand',
            prompt,
            meta: { plugin: 'evolve', stage: 'skill_pick' },
          })
          if (r.layer !== 'model') throw new DecisionError('E_MODEL_DEGRADED', { reason: r.reason ?? 'non_model_layer' })
          return r.text ?? ''
        }
      } else {
        log.info?.('[dsh-suite-evolve] 无模型通道，技能直选关闭（只走本地二级组词面）')
      }
    } catch (e) {
      log.info?.('[dsh-suite-evolve] 技能直选接线失败，回落本地', e?.message)
    }
  }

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
    // 裁定 D-22（修正版）同源问题：`config.role` 有 schemastery 默认值 'editor'，
    // 所以 `config.role ?? cfg.console.roleDefault` 里 patch 默认值恒胜，
    // 磁盘 `console.role_default` 永远不生效。磁盘显式给值时以磁盘为准
    // （SPEC 把角色落点定在 config 的 `console.role_default`，与 memory/toolrouter 同口径），
    // 磁盘没给才回落 patch。
    role: diskCfg?.console?.roleDefault ?? config.role ?? cfg.console?.roleDefault ?? 'editor',
    writeEnabled: cfg.console?.writeEnabled === true,
    logger: log,
    onAudit: (ev) => audit(suitePath(root, 'metrics', 'console_audit.jsonl'), ev),
    onReindex: () => core.rebuildIndex(),
  })
  wc.setFrozen(frozen, frozenReason)
  dispose(() => wc.setFrozen?.(true, 'plugin_dispose'))

  // ── 沉淀算子 + 技能包 ─────────────────────────────────────────────────────
  const precip = new Precip({ core, cfg, log, wc })
  const packages = new SkillPackages({ core, cfg, log, wc })

  // ── api（不绕过保险丝） ───────────────────────────────────────────────────
  const api = new EvolveApi({ ctx, log, cfg, core, precip, packages, wc, root, domainId })
  const channel = new Channel({
    auditFile: suitePath(root, 'metrics', 'console_audit.jsonl'),
    logger: log,
  })
  api.register(channel)
  await api.init()

  // ── ctx：子块装配（不写持久存储） ─────────────────────────────────────────
  const ectx = new EvolveCtx({ core, config: cfg, logger: log })
  dispose(() => { /* EvolveCtx 无外部资源 */ })

  // ── 规则包热重载前置两步（SPEC §8.5 / AV-04，裁定 EV-07 / EV-23） ──────────
  //   ①共用用例集文件 sha256 与版本锁记录一致，不匹配 → 拒绝重载、不执行用例、记 P1 告警
  //   ②本地全量执行共用用例集，任一失败 → 拒绝重载、保留旧规则版本
  // 两步校验由 shared/fastpath.js 的 verifyRulePackReload 唯一实现（三单共用）；
  // core.load() 已对**磁盘上真实生效的那个包**跑过一遍（候选 = memory 侧权威 fastpath.json，
  // 缺失或预检不过才回落内置 DEFAULT_RULE_PACK）。此处只把结果取出供 trace/诊断呈现，
  // 不再重复校验，避免「启动校验两次、首次登记写两次版本锁」。
  let rulePack = core.rulePack()
  let reload = { ok: core.rulePackVerified(), source: core.rulePackSource() }
  if (!reload.ok) log.warn?.('[dsh-suite-evolve] 规则包未过 AV-04（已按 fail-safe 回落/保留旧版本）')

  // ── hooks ─────────────────────────────────────────────────────────────────
  const sessions = new Map()
  const onCreated = (payload) => {
    try {
      const agent = payload?.agent
      const sid = String(agent?.id ?? 'unknown')
      sessions.set(sid, newSessionState(sid, RULE_VERSION, cfg.fastpath?.sessionStateTtlDays ?? 7))
    } catch (e) { log.warn?.('[dsh-suite-evolve] agent/created 异常（不阻塞）', e?.message) }
  }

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
      const text = extractText(last)
      const prevPlan = ectx.last.plan
      const plan = await ectx.planTurn({
        turnId: `${sid}:${payload?.turn ?? 0}:${payload?.step ?? 0}`,
        agent: isSubAgent(agent) ? String(agent?.subagentId ?? agent?.id ?? 'sub') : 'main',
        sessionId: sid,
        domainId,
        text,
        sessionState: st,
        hasActiveSubtask: false,
        prevSupplement: prevPlan?.supplemented === true,
        prevWasLight: st.lastLane === 'chat' || st.lastLane === 'light_tool',
        prevQuestion: ectx.last.question,
        prevPlan,
        prevCorrection: prevPlan?.correction === true,
        toolIndex: [],
        subBodyLoadUsed: Number(prevPlan?.budgetUsed?.subBody ?? 0) > 0 ? 1 : 0,
      })
      // 记下本轮问题文本，供 turn-stopping 的信号采集使用（沉淀算子按问题文本聚类）。
      // 不写进 plan 本身：plan 会被 turnPlans 缓存复用，question 只属于「当前这一次请求」。
      // agent 与 planTurn 的幂等键一致（`turn_id::agent`），主与子各记各的。
      ectx.noteQuestion(plan.turn_id, text, plan.agent)
      // P1-1：单轮信号（① 显式纠正 / ④ 显式指令）必须在「本轮用户原文在手」的这一刻判定。
      // turn-stopping 只拿到 plan 与消息历史，判定结果没有第二条来路；判定口径全部下沉到
      // `evolve/precip.js` 的 judgeSignalText（可配置词表 + 正则），本处不做任何硬编码。
      // 只判主智能体：子 Agent 的 pre-step 文本是主 Agent 派发的任务描述，不是用户原话。
      st.signalJudge = isSubAgent(agent)
        ? { correction: false, instruction: false, hits: { correction: [], instruction: [] } }
        : judgeSignalText({
          text,
          cfg,
          rulePack: core.rulePack(),
          triggerWords: core.precipWords?.() ?? [],
        })
      // 精确记下本会话本次装配出来的 plan 的幂等键：turn-stopping 只按它取，
      // 绝不回退到「全局最后一个 plan」（那正是 P1-1 缺陷本身）。
      st.planKey = `${plan.turn_id}::${plan.agent}`
      st.lastLane = plan.lane
      tickCooldown(st, core.clock.now())
      if (plan.zeroAction) return decision
      // 子块交付路径（宿主契约）：只走 systemPrompt.context 的两个命名段
      // （dsh-suite.evolve.skills / dsh-suite.evolve.prefs，见 apply() 末尾的 sp.context 注册），
      // 由宿主 runtimeContext.project(sections) 统一打包成一条合法 runtime-context 用户消息。
      // 此前在 pre-step 里再用 appendBlock 往 decision.messages 追加自拼 user 消息属于重复注入：
      // ① 同一份子块进上下文两次，白吃 token；② 自拼消息一旦缺 source，宿主 agent-loop
      // 第 874 行 `message.source.kind` 零防御读取会直接抛
      // "Cannot read properties of undefined (reading 'kind')"，整轮崩。
      return decision
    } catch (e) {
      log.warn?.('[dsh-suite-evolve] pre-step 异常（降级放行）', e?.message)
      return decision
    }
  }

  const onTurnStopping = async (payload) => {
    try {
      const sid = String(payload?.agent?.id ?? 'unknown')
      const st = sessions.get(sid)
      // P1-1 核心修复：**只取本会话的 plan**。
      //
      // 旧写法 `[...ectx.turnPlans.values()].pop()` 取的是「全部会话里最后装配的那个 plan」，
      // 多会话/多子 Agent 并行时会把 B 会话的信号记到 A 会话的 plan 上（turn_id、domain、
      // question 全错），单会话时又恰好蒙对 —— 正是这种「平时看不出来」的缺陷最难查。
      // 现在按 pre-step 记下的幂等键 `turn_id::agent` 精确取，并二次校验 plan.session_id
      // 必须等于当前 sessionId；取不到就**不采集**（降级 + 一条 WARN），绝不回退全局 .pop()。
      const picked = pickPlanForSession(ectx, sid, st?.planKey)
      if (!picked.plan) {
        log.warn?.('[dsh-suite-evolve] turn-stopping 取不到本会话 plan，本轮跳过信号采集', {
          sessionId: sid, planKey: st?.planKey ?? null, reason: picked.reason,
        })
        return
      }
      const plan = picked.plan
      await ectx.commitLog(plan)
      // 信号采集（快答与轻量轮不采信号）
      if (!plan.zeroAction && cfg.modules?.precip !== false) {
        // 单轮信号来自 pre-step 的判定结果（本轮用户原文只在那时在手），绝不在这里写死 false。
        const judged = st?.signalJudge ?? { correction: false, instruction: false }
        // toolSeq：本插件没有 tool-call 类 hook，但从 turn-stopping 的 payload.messages 里
        // 上一轮 user 消息之后的 assistant `type:'tool-call'` 内容块可以取到**真实**工具名序列
        // （与 toolrouter/effort.js 的 analyzeMessages 同一份宿主消息约定）。
        // 取不到就是空数组 —— 不伪造、不用占位符。
        const toolSeq = extractToolSeq(payload?.messages)
        await precip.collect({
          turnId: plan.turn_id,
          domainId: plan.domain_id,
          sessionId: sid,
          text: plan._question ?? '',
          toolSeq,
          correction: judged.correction === true,
          instruction: judged.instruction === true,
          mono: core.clock.now(),
        })
      }
    } catch (e) { log.warn?.('[dsh-suite-evolve] turn-stopping 异常（不阻塞）', e?.message) }
  }

  const onInserted = (payload) => {
    try {
      const sid = String(payload?.agent?.id ?? 'unknown')
      const st = sessions.get(sid)
      if (!st) return
      const text = extractText(payload?.message)
      if (isUserCorrection(text, core.rulePack())) enterCooldown(st, 'user_correction', cfg.fastpath?.cooldownTurns ?? 3)
    } catch (e) { log.warn?.('[dsh-suite-evolve] inbox/inserted 异常（不阻塞）', e?.message) }
  }

  if (ctx.on) {
    ctx.on('agent/created', onCreated, true)
    dispose(() => ctx.off?.('agent/created', onCreated, true))
    ctx.on('agent/pre-step', onPreStep, true)
    dispose(() => ctx.off?.('agent/pre-step', onPreStep, true))
    ctx.on('agent/turn-stopping', onTurnStopping, true)
    dispose(() => ctx.off?.('agent/turn-stopping', onTurnStopping, true))
    ctx.on('agent/inbox/inserted', onInserted)
    dispose(() => ctx.off?.('agent/inbox/inserted', onInserted))
  }

  // ── 注入位：两个子块 context（interpolate 必须 false） ─────────────────────
  const sp = ctx.systemPrompt
  if (sp?.context) {
    const d1 = sp.context({
      name: 'dsh-suite.evolve.skills',
      order: ORDERS.skills,
      interpolate: false,
      required: false,
      text: (actx) => {
        try { return blockFor(ectx, cfg, 'skillsIndex', actx) } catch (e) {
          log.warn?.('[dsh-suite-evolve] 技能索引子块异常', e?.message)
          return ''
        }
      },
    })
    if (typeof d1 === 'function') dispose(d1)
    const d2 = sp.context({
      name: 'dsh-suite.evolve.prefs',
      order: ORDERS.prefs,
      interpolate: false,
      required: false,
      text: (actx) => {
        try { return blockFor(ectx, cfg, 'prefs', actx) } catch (e) {
          log.warn?.('[dsh-suite-evolve] 偏好摘要子块异常', e?.message)
          return ''
        }
      },
    })
    if (typeof d2 === 'function') dispose(d2)
  } else {
    log.warn?.('[dsh-suite-evolve] systemPrompt 不可用，注入位降级为无注入（EV-M01 降级二）')
  }

  // ── trace（只读诊断面板）：失败仅禁用该模块 ───────────────────────────────
  let trace = null
  if (cfg.modules?.trace === true) {
    try {
      const { EvolveTrace } = await import('./trace.js')
      trace = new EvolveTrace({ core, ctx: ectx, precip, cfg, log })
    } catch (e) {
      log.warn?.('[dsh-suite-evolve] trace 模块初始化失败，仅禁用该模块', e?.message)
      trace = null
    }
  }

  // ── 每日首次启动巡检（衰减 / 复核待办 / 草案归档 / 暂存区双上限） ─────────
  try {
    core.dailySweep()
    await precip.sweepExpired()
    packages.sweepStaging()
  } catch (e) { log.warn?.('[dsh-suite-evolve] 每日巡检异常（不阻塞）', e?.message) }

  // ── 每周首次启动触发归纳算子（默认本地规则、零外部调用） ───────────────────
  try {
    if (precip.shouldInduce()) {
      const drafts = await precip.induce()
      if (drafts.length) {
        await precip.saveDrafts(drafts)
        precip.markInduced()
        log.info?.('[dsh-suite-evolve] 归纳草案已入观察态', drafts.length)
      } else {
        precip.markInduced()
      }
    }
  } catch (e) { log.warn?.('[dsh-suite-evolve] 每周归纳异常（不阻塞）', e?.message) }

  // ── loopback 数据面 + UI ──────────────────────────────────────────────────
  const webServer = ctx.get?.('webServer')
  const routes = new RouteHost({ auditFile: suitePath(root, 'metrics', 'console_audit.jsonl'), logger: log })
  if (webServer) {
    api.mountRoutes(webServer, routes)
    dispose(() => routes.disposeAll())
    const dUi = registerUi({ webServer, log, core, cfg, domainId, trace })
    if (typeof dUi === 'function') dispose(dUi)
  } else {
    log.warn?.('[dsh-suite-evolve] webServer 不可用，通道与界面不可达（主链路不受影响）')
  }

  // ── 宿主能力面（工具/命令/技能/设置/事件）────────────────────────────────
  let hostFaces = null
  let skillProvider = null
  try {
    const { wireHostFaces } = await import('../shared/host-face.js')
    hostFaces = await wireHostFaces({
      ctx, log, plugin: 'evolve', core, cfg, api, schema: Config, dispose,
    })
    if (hostFaces?.errors?.length) {
      log.warn?.('[dsh-suite-evolve] 能力面降级清单', hostFaces.errors)
    }
  } catch (e) {
    log.warn?.('[dsh-suite-evolve] 能力面对接层载入失败（主链路不受影响）', e?.message)
  }

  log.info?.('[dsh-suite-evolve] 就绪', {
    dataRoot, domain: domainId, frozen: wc.frozen === true,
    trace: trace ? 'on' : 'off',
    positionMode: cfg.inject?.positionMode ?? 'before_retrieval',
    embed: embedder.mode ?? config.embedMode,
    rulePack: reload.ok ? 'reloaded' : 'kept',
    faces: hostFaces?.faces ?? null,
  })

  // cordis 把 apply 的返回值当作 fiber effect 的 disposer：只接受函数或 nullish，
  // 普通对象会在 fiber.ts safeCollect() 里抛 "Invalid effect"（三插件曾因此全部激活失败）。
  // 返回 no-op disposer 并挂上句柄：cordis 拿到合法 disposer，直接调用者仍能读到
  // core/api/writeChannel；真正的清理由开头的 ctx.effect(() => () => {...}) 负责。
  const handle = {
    dataRoot, domainId, root,
    core, api, ctx: ectx, precip, packages, trace,
    writeChannel: wc,
    frozen: () => wc.frozen === true,
    faces: hostFaces?.faces ?? null,
    skillProvider: () => skillProvider,
  }
  return Object.assign(() => {}, handle)
}

export default { name, inject, Config, apply, ORDERS }

// ---------------------------------------------------------------------------
// 规则包热重载前置两步（SPEC §8.5 / AV-04）
//
// 实现已下沉到 shared/fastpath.js 的 verifyRulePackReload / locateCaseSet /
// defaultCaseInput（三单共用唯一实现）。本文件不再保留本地 locateCaseSet /
// reloadRulePack / defaultBuildInput，避免三处口径漂移。
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// UI（host 侧 loopback 路由 + 独立 HTML 页）
// ---------------------------------------------------------------------------

function registerUi({ webServer, log, core, cfg, domainId, trace }) {
  let html = ''
  try {
    html = readFileSync(new URL('./ui/index.html', import.meta.url), 'utf8')
  } catch (e) {
    log.warn?.('[dsh-suite-evolve] ui/index.html 不可读，界面不可达', e?.message)
    return null
  }
  const dispose = webServer.register({
    kind: 'prefix',
    path: '/dsh-suite/evolve/',
    handler: async (req, res) => {
      try {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
        res.end(html)
      } catch (e) {
        log.warn?.('[dsh-suite-evolve] UI 响应失败', e?.message)
      }
    },
  })
  return typeof dispose === 'function' ? dispose : null
}

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

/** 取子块文本（context 形态下按子块名拆分 place() 的输出）。 */
function blockFor(ectx, cfg, which, actx) {
  const plan = [...ectx.turnPlans.values()].pop()
  if (!plan || plan.zeroAction) return ''
  if (cfg?.inject?.positionMode === 'none') return ''
  return which === 'skillsIndex' ? (plan.blocks?.skillsIndex ?? '') : (plan.blocks?.prefs ?? '')
}

/** 从 UserMessage 里取纯文本。 */
function extractText(msg) {
  if (!msg) return ''
  if (typeof msg === 'string') return msg
  const c = msg.content ?? msg.text ?? ''
  if (typeof c === 'string') return c
  if (Array.isArray(c)) return c.map((x) => (typeof x === 'string' ? x : (x?.text ?? ''))).join('')
  return ''
}

/** 是否子 Agent（宿主形态未知时按 id 特征保守判断）。 */
function isSubAgent(agent) {
  return agent?.isSubagent === true || agent?.subagent === true || agent?.parent != null
}

/**
 * 取本会话的 plan（P1-1 核心）。
 *
 * 两条路，**都不允许跨会话**：
 *   ① 精确键：pre-step 记下的 `${plan.turn_id}::${plan.agent}`，命中后仍二次校验
 *      `plan.session_id === sessionId`（幂等键不含会话，理论上同 turn_id 可能撞车）。
 *   ② 会话内回退：只在 `turnPlans` 里筛**本会话**的 plan，取最后一个；优先主智能体那份。
 *      这不是「全局 .pop()」：旧实现完全不看 sessionId，多会话并行时必然取错。
 * 取不到返回 `{ plan: null, reason }`，调用方降级为不采集 + 一条 WARN。
 *
 * @param {object} ectx
 * @param {string} sessionId
 * @param {string|null} [planKey]
 * @returns {{plan: object|null, reason: string, via: 'key'|'session'|null}}
 */
function pickPlanForSession(ectx, sessionId, planKey) {
  const sid = String(sessionId ?? '')
  if (!ectx?.turnPlans || !sid) return { plan: null, reason: 'no_session_id', via: null }
  const belongs = (p) => p && String(p.session_id ?? '') === sid

  if (planKey) {
    const hit = ectx.turnPlans.get(String(planKey))
    if (belongs(hit)) return { plan: hit, reason: 'key_hit', via: 'key' }
  }
  const mine = [...ectx.turnPlans.values()].filter(belongs)
  if (mine.length === 0) return { plan: null, reason: 'no_plan_for_session', via: null }
  const main = mine.filter((p) => p.agent === 'main')
  const picked = (main.length ? main : mine).slice(-1)[0]
  return { plan: picked, reason: 'session_scan', via: 'session' }
}

/**
 * 从宿主消息历史取**真实**工具名序列（本轮 user 消息之后、按出现顺序）。
 *
 * 宿主 ContentBlock 约定（与 `toolrouter/effort.js:96-104` 同一口径）：assistant 消息的
 * `content` 里 `type:'tool-call'` 的块带 `name`。本插件不注册 tool-call hook，这是
 * turn-stopping 时唯一能拿到真实工具序列的来源；拿不到就返回 `[]`，不伪造。
 *
 * @param {Array} messages
 * @returns {string[]}
 */
function extractToolSeq(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return []
  let lastUser = -1
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === 'user') { lastUser = i; break }
  }
  if (lastUser < 0) return []
  const out = []
  for (let i = lastUser + 1; i < messages.length; i += 1) {
    const m = messages[i]
    if (!m || m.role !== 'assistant' || !Array.isArray(m.content)) continue
    for (const block of m.content) {
      if (block?.type === 'tool-call' && typeof block.name === 'string' && block.name) out.push(block.name)
    }
  }
  return out.slice(0, 32)
}

/**
 * 否定纠正特征（与两单 `fastpath.json` 否定纠正词表同源只读消费）。
 *
 * 裁定 EV-23（否定纠正词表的取用来源）：词表来源必须与快答判定器**同一个包**（`core.rulePack()`，即 memory 侧权威磁盘包，
 * 缺失时回落内置包）。此前这里读的是内置 `DEFAULT_RULE_PACK`，会让信号采集与快答判定看到两套词表。
 * @param {string} text
 * @param {object} [rulePack] 当前生效规则包（缺省回落内置包，fail-safe）
 */
function isUserCorrection(text, rulePack = null) {
  const neg = rulePack?.negation ?? DEFAULT_RULE_PACK.negation ?? []
  const t = String(text ?? '').toLowerCase()
  return neg.some((w) => w && t.includes(String(w).toLowerCase()))
}

/**
 * 宿主契约备忘（本文件不再自拼用户消息）：
 * `MessageBase` 的 id / content / source 三个字段全部必需，`MessageSourceMap` 的合法
 * kind 全集里没有 `plugin`（只有 user / model / tool / system-prompt / action-cards /
 * runtime-context / tool-registry / skill-invocation 等）。插件往上下文里加内容的
 * 唯一正路是 `systemPrompt.context()` 命名段，由宿主 runtimeContext 统一打包。
 */
