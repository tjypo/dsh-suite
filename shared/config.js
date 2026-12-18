/**
 * 三单配置基线 + 同源参数 + 版本锁。
 *
 * 数据来源：把三份 `config.default.json` 原样搬进代码，作为**唯一真源**。
 *   - `spec/memory/config.default.json`（112 行）
 *   - `spec/toolrouter/config.default.json`（121 行）
 *   - `spec/evolve/config.default.json`（135 行）
 * 运行时 `config.json` 是这份基线的覆盖层，变更一律走写链路。
 *
 * 裁定 D-04（配置键名）：SPEC 的 JSON 键用 snake_case（`write_enabled`、`require_confirm`、
 * `keep_recent_turns`），而 patch 里的 `config` 块与插件 Config schema 用 camelCase。
 * 本包**内部统一 camelCase**，`loadConfig` 负责把磁盘上的 snake_case 与内存里的 camelCase 双向对齐，
 * 这样 SPEC 的基线值可以逐字照抄进 `PLUGIN_DEFAULTS`，不需要人工改写 300 多个键。
 *
 * 裁定 D-05（`vec` 权重 0.75 无配置键，进化 U-01）：按 SPEC §8.2「唯一口径」硬编码为
 * `VEC_WEIGHT_EVOLVE = 0.75`，并在版本锁里登记为常量项，避免运行期被误改。
 */

/** 三单同源参数（任一不一致即门禁阻断，AV-01）。键名即版本锁条目名。 */
export const SHARED_PARAMS = Object.freeze({
  // 快答判定（记忆 §10 / 工具路由 §6.10 / 进化 §8.5）
  fastpath_rule_version: 1,
  fastpath_max_chars: 50,
  fastpath_cooldown_turns: 3,
  fastpath_cooldown_scope: 'session',
  fastpath_judge_budget_ms: 50,
  fastpath_judge_hard_timeout_ms: 80,
  fastpath_auto_disable_consecutive: 3,
  fastpath_auto_disable_per_session: 5,
  fastpath_sample_window: 100,
  fastpath_session_state_ttl_days: 7,
  fastpath_hot_reload_keep_cooldown: true,
  fastpath_case_set_sha256_check: true,
  fastpath_shared_cases: 'tests/fastpath_cases.jsonl',
  // 快答词表规模上限（构建期硬校验）
  limits_tool_trigger: 120,
  limits_tool_alias: 200,
  limits_memory_ref: 60,
  limits_negation: 40,
  limits_category_each: 40,
  limits_total: 600,
  // 高危阈值（记忆 §8.3 门二 / 工具路由 §6.11 / 进化不变式 ⑩）
  risk_high_threshold: 70,
  // 灰度与观察（记忆 §8.2 / 进化不变式 ④）
  gray_rounds: 5,
  // 向量与索引
  embed_dim: 512,
  embed_model: 'bge-small-zh-v1.5',
  embed_provider: 'onnx_cpu',
  // 联动协议（工具路由 §8 / 进化附录 A）
  coop_protocol_version: 1,
  coop_hop_max: 1,
  coop_event_queue_cap: 500,
  // 子 Agent 契约告警（AV-07）
  subagent_contract_alert_ratio: 0.05,
  subagent_contract_window: 100,
  // 判定分歧率上限（AV-01）
  judge_divergence_max: 0.02,
  // 审批门（记忆 §8.3）
  approval_gate1: true,
  approval_gate2: true,
  approval_gate3: true,
  // 角色与撤销
  role_default: 'editor',
  undo_stack_size: 50,
  // 留存与告警分级
  alerts_levels: ['P1', 'P2', 'P3'],
  alerts_snapshot_keep: 10,
  alerts_merge_hours: 24,
})

/** 记忆插件基线（`spec/memory/config.default.json`，键名转 camelCase）。 */
export const MEMORY_DEFAULTS = Object.freeze({
  modules: { trace: false, graph: false, curator: false, compress: false },
  // 2026-12-10 增补：对话 → 条目的自动沉淀（只认用户显式陈述，见 core.captureUserStatement）
  capture: { enabled: true, maxPerDay: 20, gray: true },
  // 检索增强：expand = 模型把问句改成检索词；pick = 词面全空时模型直接读条目清单挑
  // 两者都是**每轮额外模型调用**，故各自带独立开关与配额；关掉任一项记忆仍然工作，
  // 只是回到纯本地词面/向量召回（零模型、零延迟）。
  retrieve: {
    expand: { enabled: true, perTurn: 1 },
    pick: { enabled: true, minChars: 6, maxEntries: 80, confidenceFloor: 0.5, perTurn: 1, dailyCap: 200 },
  },
  domain: { defaultMode: 'strict', crossReadDiscount: 0.7, autoClaimLegacy: true },
  fuse: {
    grayRounds: 5,
    quarantineRetentionDays: 30,
    quarantineDeleteMinDays: 30,
    riskHighThreshold: 70,
    // 2.4 自动转正**预审**：满足条件（观察轮次达标、非冲突、风险低于阈值）的灰度条目
    // 在待办里标 `auto_ready=true`，供治理页一键确认。自动流程只到这里，
    // 真正的状态变更仍走 promote（2 级确认 + 撤销栈），不开绕过确认的写路径。
    autoPromote: { enabled: true, minGrayRounds: 5, riskBelow: 70 },
    // D-29 promote（L3 项目 → L2 全局）的容量闸门：L2 会进每个会话的注入段，
    // 条数失控等于全局污染。超过上限时 promote 直接拒绝（E_BUDGET_EXCEEDED / l2_full），
    // 提示先清理再提。默认 60 条，按"用户规则"的量级给，不是按项目记忆的量级。
    promoteMaxL2: 60,
  },
  approval: { gate1: true, gate2: true, gate3: true },
  budgets: {
    profile: 300,
    userRules: 500,
    projectMemory: 800,
    retrieved: 1500,
    subAgentToMain: 600,
  },
  compress: {
    level1OutputBytes: 4000,
    levels: [60, 70, 80, 88],
    l5MaxPerSession: 3,
    handoffMaxTokens: 400,
  },
  sessionCompress: { manualOnly: true, minTurns: 10, keepRecentTurns: 3 },
  fastpath: {
    enabled: false,
    ruleVersion: 1,
    maxChars: 50,
    cooldownTurns: 3,
    cooldownScope: 'session',
    lightTool: true,
    highRiskBlock: true,
    hotReloadKeepCooldown: true,
    judgeBudgetMs: 50,
    p95TargetMs: 3000,
    sampleWindow: 100,
    sessionStateTtlDays: 7,
    judgeHardTimeoutMs: 80,
    autoDisableThreshold: { consecutive: 3, perSession: 5 },
    limits: { toolTrigger: 120, toolAlias: 200, memoryRef: 60, negation: 40, categoryEach: 40, total: 600 },
  },
  model: {
    embedDim: 512,
    shortTimeoutMs: 800,
    curatorConnectMs: 2000,
    curatorGenerateMs: 60000,
    curatorWaitUiMs: 2000,
    backoffMax: 1,
  },
  curator: {
    maxTokensIn: 30000,
    maxTokensOut: 5000,
    dailyLimitPerDomain: 3,
    dailyLimitGlobal: 6,
    sliceLimit: 5,
    entryLimit: 30,
    confidenceFloor: 0.6,
  },
  index: { vecExtension: 'sqlite-vec', ftsTokenizer: 'trigram', vacuum: 'idle_after_bulk_change' },
  console: {
    writeEnabled: false,
    requireConfirm: {
      merge: 2,
      deprecate: 1,
      edit: 1,
      delete: 2,
      batch: 2,
      promote: 2,
      quarantine: 2,
      restore: 1,
      arbitrate: 2,
      markObserve: 1,
      unmarkObserve: 1,
      protect: 1,
      split: 1,
    },
    undoStackSize: 50,
    roleDefault: 'editor',
  },
  render: {
    maxNodes: 60,
    zoomMin: 0.6,
    zoomMax: 1.6,
    seed: 20261208,
    engine: 'canvas',
    fpsMin: 50,
    firstPaintMs: 1500,
  },
  storage: {
    diskWarnGb: 5,
    diskReadonlyGb: 2,
    backupRetentionDays: 30,
    backupMaxCount: 120,
    journalMaxMb: 2,
    labeledRetentionDays: 90,
    sqlitePragma: { journalMode: 'WAL', synchronous: 'FULL' },
  },
  retention: {
    decisionLog: { months: 12, maxGb: 2 },
    samplesLabeled: { days: 90, maxMb: 500 },
    coopEvents: { months: 12, maxGb: 1 },
    calibDrafts: { days: 90, maxMb: 100 },
  },
  hardening: {
    sameSourceVersionBlock: true,
    judgeDivergenceMax: 0.02,
    caseSetSha256Check: true,
    subagentContractAlertRatio: 0.05,
    runtimeProbe: 'session_init_and_daily',
    exemptDualVerify: true,
    observeOnlyNoAlert: true,
    backupFullMode: true,
  },
  alerts: { levels: ['P1', 'P2', 'P3'], snapshotKeep: 10, mergeHours: 24 },
  metrics: {
    cacheHit: { watch: 0.8, pass: 0.85, coldStartTurns: 2, domainColdDays: 14 },
    toolFirstHit: { watch: 0.9, pass: 0.95, window: 100, highFreqMin: 20 },
    injectPrecision: { watch: 0.85, pass: 0.9, sampleRate: 0.1 },
    budgetUtil: { cap: 0.8, wowRiseMax: 0.1 },
    grayBacklog: { watch: 30, pass: 50, maxStayDays: 7 },
    fastPathHit: { watch: 0.95, pass: 0.98, window: 100 },
    fastPathMiss: { watch: 0.05, pass: 0.02, window: 100 },
    lightTurnP95: { watch: 3500, pass: 3000, scope: 'ms' },
  },
})

/** 工具路由插件基线（`spec/toolrouter/config.default.json`）。 */
export const TOOLROUTER_DEFAULTS = Object.freeze({
  // 诊断开关：preStepTrace 默认关（长期开启只会白写盘，排查时再打开）
  // tierStats（P0 档位命中矩阵）：按 chat/light/full 记 {rounds, withTool}，
  // 落到 state/tier-stats.json。这是"档位判对了吗"的唯一反馈信号，纯本地计数、不花 token。
  diagnostics: { preStepTrace: false, preStepTraceLines: 200, tierStats: true, tierStatsKeepDays: 14 },
  // board 属 P7 门禁产物，基线必须关；开通走 patch `modules.board.enabled: true`
  modules: { trace: false, board: false },
  passThrough: { tokenThreshold: 1500, toolCountMax: 10, exitDays: 7, budget: 1500 },
  screen: {
    kCandidates: 12,
    sLocalMin: 0.4,
    finalMaxMain: 8,
    finalMaxSub: 6,
    skipRescreenAt: 8,
    pinnedMax: 4,
    ruleMatchWeight: 0.25,
    tierBonus: 0.1,
    highFreqMin: 20,
    questionReuse: { shingleSim: 0.85 },
    descMinChars: 20,
    descMaxChars: 100,
    probeRankPass: 5,
    // 词表自学习（L2-2.2）：工具被真正调用后，把当轮问题里的片段记一次；
// 达 minHits 才写进 `_auto`（永不写 `_manual`），并即时重算关键词。
    keywordLearn: {
      enabled: true,
      minHits: 3,
      maxTermsPerSweep: 5,
      maxTermsPerTool: 6,
    },
    // 失败学习（L1-1.2）：模型点名却未注入的工具，下一轮最多并入几条候选。
    maxLearned: 3,
    // F5：学习记录的有效期。超过即失效，避免一次性误判永久压制候选池。
    learnedTtlHours: 48,
    // 候选宽度自适应（L2-2.3）：空集率高→收窄，几乎不空集→放宽；每次只动 step，
    // 样本不足 sampleMin 一律不动，避免用两三条日志就把 K 甩到极端。
    adaptive: {
      enabled: true,
      minK: 8,
      maxK: 16,
      step: 2,
      sampleMin: 10,
      window: 50,
      emptyHigh: 0.5,
      emptyLow: 0.1,
    },
    // 补注入的影响范围（P1）：
    // 旧口径"上轮补过注入 → 本轮一律不走快答、不复用"过于粗暴 —— 补完工具后用户问一句
    // "谢谢"也会被迫生成整段工具清单。新口径只在**问题还相关**时保持保守：
    // 相似度 ≥ sim，或问题里出现上轮补注入/落榜工具的名字（关键词兜底）。
    // 不相关（例如问候）则正常参与快答判定，省下整段工具 token。
    supplementScope: {
      enabled: true,
      sim: 0.6,
      keywordHit: true,
    },
    // 轻成集（P2）：快答判不出（无线索词 / 工具指向不明）时，先跑一级本地重筛
    // （零 API 成本），只有本地结果落在 1..maxFinal 条时才按"轻成集"注入这少量工具，
    // 且不调度复筛；本地 0 条或过多条 → 退回原全链路，保持保守。
    // 只对"判不出"的三类原因尝试，且显式排除 `light_tool_high_risk:*`（高危绝不降档）、
    // `multi_intent`（多意图本身就是复杂）、`length_exceeded`（长问句不降档）。
    lean: {
      enabled: true,
      k: 24,
      sLocal: 0.3,
      maxFinal: 2,
      reasons: ['no_tool_trigger', 'light_tool_no_match', 'light_tool_multi_match'],
    },
    // 内置工具定级上限：readonly=0（只读无风险）；mutating=70（按真实定级，不封顶）。
    // 改成 mutating: 40 可让 pwsh/write/edit 免高危确认，但那等于绕过高危闸门换可用性，
    // 必须由用户显式选择，不能做默认值。
    builtinRiskCap: { readonly: 0, mutating: 70 },
    // 基础工具常驻（P0 修复）：收窄原本只 allow `finalSet`，实盘出现过 finalSet 只有
    // 5 条 MCP 工具、把 pwsh/read/write/edit 一起裁掉的情况 —— 注入段看着正常，
    // 模型却没有读写能力。下列工具不占 finalSet 名额、也不受 maxMain/maxSub 限制，
    // 但会进入 restrict 的 allow 名单；`coreToolsInSegment` 控制是否在工具段里
    // 用极简一行点名（不展开 schema，避免撑爆 900 字节预算）。
    // 注意：必须位于 screen 下，ctx.js 读的是 this.cfg.screen.coreTools。
    coreTools: ['read', 'write', 'edit', 'pwsh', 'grep', 'glob', 'web_fetch'],
    coreToolsInSegment: true,
  },
  rescreen: {
    mode: 'async',
    // 输出协议（L1-1.1）：`index` = 候选带序号、模型只回序号，本地映射回 tool_id；
    // `id` = 旧协议，要求模型复述完整 tool_id（长名易错，一个字符不对整轮判废）。
    protocol: 'index',
    suggestionMinSim: 0.5,
    maxTokensIn: 1500,
    maxTokensOut: 300,
    callsPerTurn: 2,
    callsPerTurnCoexist: 1,
    dailyCallCap: 60,
    monthlyTokenBudget: 1500000,
    budgetAlertRatio: 0.8,
    connectMs: 2000,
    generateMs: 8000,
    confidenceFloor: 0.6,
    backoffMax: 1,
    backoffJitterMs: 500,
  },
  chainBudgetMsP95: 1500,
  timeouts: {
    ruleScreenMs: 30,
    localScreenMs: 300,
    rescreenHardMs: 700,
    chainTotalMs: 1500,
  },
  budgets: { toolsSegment: 900, catalogTier1: 300, catalogTier2: 500, subAgentInject: 600 },
  // 工具生命周期（L2-2.1）：只做"检测 + 生成待办"，不擅自改卡片状态 ——
  // 自动降级属于 L4 受约束自治，必须先有 L2/L3 的 gate 数据。
  lifecycle: {
    enabled: true,
    staleDays: 90,
    // 判定依据：use_count_30d 在 staleDays 内始终为 0（而不是"30 天没动就报"，
    // 30 天窗口本身会滚动，单独看会把季节性工具误判成死工具）。
    minActiveDays: 7,
  },
  // 基础工具常驻（P0 修复）：收窄原本只 allow `finalSet`，实盘出现过 finalSet 只有
  // 5 条 MCP 工具、把 pwsh/read/write/edit 一起裁掉的情况 —— 注入段看着正常，
  // 模型却没有读写能力。下列工具不占 finalSet 名额、也不受 maxMain/maxSub 限制，
  // 但会进入 restrict 的 allow 名单；`coreToolsInSegment` 控制是否在工具段里
  // 用极简一行点名（不展开 schema，避免撑爆 900 字节预算）。
  // 已迁入 screen 块（位于 builtinRiskCap 之后），此处保留空注释位避免误漂移。
  sticky: { jaccardKeep: 0.75 },
  fastpath: {
    enabled: false,
    ruleVersion: 1,
    maxChars: 50,
    cooldownTurns: 3,
    cooldownScope: 'session',
    lightTool: true,
    highRiskBlock: true,
    hotReloadKeepCooldown: true,
    judgeBudgetMs: 50,
    p95TargetMs: 3000,
    sampleWindow: 100,
    sessionStateTtlDays: 7,
    judgeHardTimeoutMs: 80,
    autoDisableThreshold: { consecutive: 3, perSession: 5 },
    limits: { toolTrigger: 120, toolAlias: 200, memoryRef: 60, negation: 40, categoryEach: 40, total: 600 },
  },
  miss: {
    localRescreen: { sLocal: 0.3, k: 24, perTurn: 1 },
    neighbor: { topn: 3, perTurn: 1 },
    catalog: { perTurn: 1, directAllBelow: 60, tier1Rows: 24 },
  },
  coop: {
    enabled: true,
    protocolVersion: 1,
    pullMode: 'channel|file_probe',
    pullEveryTurns: 5,
    eventQueueCap: 500,
    eventsMonthly: true,
    eventsRetainMonths: 12,
    parseFailRatioUnavailable: 0.2,
    netSavingAlertWeeks: 3,
    calib: { weekly: true, draftMax: 20, grayRounds: 5, ttlDays: 90 },
  },
  embed: { dim: 512, timeoutMs: 500 },
  index: { vecExtension: 'sqlite-vec', ftsTokenizer: 'trigram', vacuum: 'idle_after_bulk_change' },
  console: {
    writeEnabled: false,
    requireConfirm: {
      toolEnable: 1,
      toolDisable: 1,
      pinsChange: 2,
      keywordEdit: 1,
      grayConfirm: 1,
      delete: 2,
      passThroughToggle: 2,
      calibConfirm: 1,
      highRiskInject: 2,
    },
    undoStackSize: 50,
    roleDefault: 'editor',
  },
  highRisk: { confirmCachePerSession: 16, pinEffectDelayH: 24, pinRecheckDays: 30 },
  sampling: { labeledRetentionDays: 90 },
  retention: {
    samplesLabeled: { days: 90, maxMb: 500 },
    calibDrafts: { days: 90, maxMb: 100 },
    coopEvents: { months: 12, maxGb: 1 },
    eventQueue: { maxItems: 5000, maxMb: 50 },
  },
  storage: {
    diskWarnGb: 5,
    diskReadonlyGb: 2,
    backupRetentionDays: 30,
    backupMaxCount: 120,
    journalMaxMb: 2,
    labeledRetentionDays: 90,
    decisionLogMonthly: true,
    sqlitePragma: { journalMode: 'WAL', synchronous: 'FULL' },
  },
  hardening: {
    sameSourceVersionBlock: true,
    judgeDivergenceMax: 0.02,
    caseSetSha256Check: true,
    subagentContractAlertRatio: 0.05,
    runtimeProbe: 'session_init_and_daily',
    exemptDualVerify: true,
    observeOnlyNoAlert: true,
    backupFullMode: true,
  },
  metrics: {
    screenHitRate: { watch: 0.92, pass: 0.96, window: 100 },
    missRate: { watch: 0.08, pass: 0.04, window: 100 },
    injectCompleteness: { watch: 0.9, pass: 0.95, sampleMinDaily: 20 },
    toolsResidentToken: { watch: 900, pass: 800, scope: 'weekly_mean' },
    catalogFallbackRate: { watch: 0.01, pass: 0.005 },
    decisionLogReplay: { watch: 0.98, pass: 1.0 },
    cacheHit: { watch: 0.8, pass: 0.85, coldStartTurns: 2 },
    fastPathHit: { watch: 0.95, pass: 0.98, window: 100 },
    fastPathMiss: { watch: 0.05, pass: 0.02, window: 100 },
    lightTurnP95: { watch: 3500, pass: 3000, scope: 'ms' },
    pressTest: { initialScreenP95Ms: 800, memoryPeakGb: 1.5, scales: [300, 500] },
    observeOnly: [
      'netSaving',
      'jointNetSaving',
      'stickyUpdateFreq',
      'rescreenCost',
      'fastPathShare',
      'lightToolShare',
      'judgeDivergence',
      'highRiskInjectShare',
    ],
  },
})

/** 进化插件基线（`spec/evolve/config.default.json`）。 */
export const EVOLVE_DEFAULTS = Object.freeze({
  modules: { trace: false },
  passThrough: { auto: true },
  skills: {
    kCandidates: 4,
    sLocalMin: 0.4,
    directSetAt: 2,
    pinnedMax: 2,
    ruleMatchWeight: 0.25,
    tierBonus: 0.1,
    highFreqMin: 20,
    probeRankPass: 4,
    questionReuse: { shingleSim: 0.85 },
    bodyMaxMain: 1500,
    bodyMaxSub: 800,
    bodyLoadSubPerTurn: 2,
    descMinChars: 20,
    descMaxChars: 100,
    idleRetireDays: 90,
  },
  prefs: {
    summaryBudget: 100,
    decayDays: 90,
    globalMax: 30,
    domainMax: 20,
    weekly: true,
    draftMax: 10,
    grayRounds: 5,
    ttlDays: 90,
  },
  signals: {
    repeatMin: 3,
    windowDays: 30,
    simThreshold: 0.85,
    triggerWordsMax: 60,
    negationShared: true,
  },
  inject: {
    skillsIndexBudget: 200,
    prefsBudget: 100,
    pinnedBodyBudget: 300,
    idempotentKey: 'turn_id+block',
    positionMode: 'before_retrieval',
  },
  packages: { signPerAbove: 20, stagingDays: 30, stagingMb: 500, exportRedact: true },
  timeouts: { matchHardMs: 200, assembleMs: 100, chainTotalMs: 800, judgeHardTimeoutMs: 80 },
  fastpath: { enabled: false, ruleVersion: 1, sharedCases: 'tests/fastpath_cases.jsonl' },
  coop: {
    enabled: true,
    protocolVersion: 1,
    pullMode: 'channel|file_probe',
    pullEveryTurns: 5,
    eventQueueCap: 500,
    eventsMonthly: true,
    eventsRetainMonths: 12,
    parseFailRatioUnavailable: 0.2,
    netSavingAlertWeeks: 3,
  },
  embed: { dim: 512, timeoutMs: 500 },
  index: { vecExtension: 'sqlite-vec', ftsTokenizer: 'trigram', vacuum: 'idle_after_bulk_change' },
  console: {
    writeEnabled: false,
    requireConfirm: {
      skillEnable: 1,
      skillDisable: 1,
      pinsChange: 2,
      grayConfirm: 1,
      delete: 2,
      calibConfirm: 1,
      prefReview: 1,
      packageAccept: 2,
      packageExportRaw: 2,
    },
    undoStackSize: 50,
    roleDefault: 'editor',
  },
  hardening: {
    sameSourceVersionBlock: true,
    judgeDivergenceMax: 0.02,
    caseSetSha256Check: true,
    subagentContractAlertRatio: 0.05,
    runtimeProbe: 'session_init_and_daily',
    exemptDualVerify: true,
    observeOnlyNoAlert: true,
    backupFullMode: true,
  },
  retention: {
    decisionLog: { months: 12, maxGb: 1 },
    calibDrafts: { days: 90, maxMb: 100 },
    signalQueue: { maxItems: 5000, maxMb: 50 },
    packagesStaging: { days: 30, maxMb: 500 },
  },
  storage: {
    diskWarnGb: 5,
    diskReadonlyGb: 2,
    backupRetentionDays: 30,
    backupMaxCount: 120,
    journalMaxMb: 2,
    labeledRetentionDays: 90,
    sqlitePragma: { journalMode: 'WAL', synchronous: 'FULL' },
  },
  metrics: {
    skillsIndexToken: { watch: 200, pass: 180, scope: 'weekly_mean' },
    skillHitRate: { watch: 0.9, pass: 0.95, window: 100 },
    bodyEffectiveRate: { watch: 0.85, observe: true },
    precipConvertRate: { watch: 0.3, observe: true },
    decisionLogReplay: { watch: 0.98, pass: 1.0 },
    prefHitRate: { watch: 0.85, pass: 0.9, window: 100 },
    correctionRecurRate: { watch: 0.1, pass: 0.05, window: '30d', direction: 'down' },
    observeOnly: [
      'skillNetSaving',
      'prefAdoptRate',
      'skillReuseRate',
      'bodyLoadShare',
      'prefReinforceCoverage',
      'prefsUpdateFreq',
      'judgeDivergence',
    ],
  },
})

/** 三单基线按插件名索引。 */
export const DEFAULTS = Object.freeze({
  memory: MEMORY_DEFAULTS,
  toolrouter: TOOLROUTER_DEFAULTS,
  evolve: EVOLVE_DEFAULTS,
})

/** 进化 §8.2 的 `vec` 权重（U-01：SPEC 未给配置键，按「唯一口径」硬编码并入版本锁）。 */
export const VEC_WEIGHT_EVOLVE = 0.75
/** 记忆 §9.1 的三段权重（SPEC 逐字给出，同样无配置键）。 */
export const MEMORY_SCORE_WEIGHTS = Object.freeze({ vec: 0.5, bm25: 0.3, timeDecay: 0.2, decayDays: 30 })
/** 工具路由 §6.3 的 `vec` 权重。 */
export const VEC_WEIGHT_TOOLROUTER = 0.75

// ---------------------------------------------------------------------------
// snake_case ⇄ camelCase
// ---------------------------------------------------------------------------

const snakeToCamel = (s) => s.replace(/_([a-z0-9])/g, (_, c) => c.toUpperCase())
const camelToSnake = (s) => s.replace(/[A-Z]/g, (c) => '_' + c.toLowerCase())

/** 递归 snake_case → camelCase（数组原样、叶子值不动）。 */
export function toCamel(value) {
  if (Array.isArray(value)) return value.map(toCamel)
  if (value && typeof value === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(value)) out[snakeToCamel(k)] = toCamel(v)
    return out
  }
  return value
}

/** 递归 camelCase → snake_case（落盘用，与 SPEC 的 JSON 保持一致）。 */
export function toSnake(value) {
  if (Array.isArray(value)) return value.map(toSnake)
  if (value && typeof value === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(value)) out[camelToSnake(k)] = toSnake(v)
    return out
  }
  return value
}

/** 深合并：overlay 覆盖 base，数组整体替换，undefined 不覆盖。 */
export function deepMerge(base, overlay) {
  if (overlay === undefined || overlay === null) return base
  if (Array.isArray(overlay)) return overlay.slice()
  if (typeof overlay !== 'object') return overlay
  const out = base && typeof base === 'object' && !Array.isArray(base) ? { ...base } : {}
  for (const [k, v] of Object.entries(overlay)) {
    out[k] = k in out ? deepMerge(out[k], v) : toCamelDeep(v)
  }
  return out
}

function toCamelDeep(v) {
  return deepMerge({}, v)
}

/**
 * 模块开关归一（B-01 口径统一）。
 *
 * 施工单把 `modules.<模块>.enabled` 写成唯一开通落点，而基线用扁平布尔。
 * 两种写法都必须认：`{trace:{enabled:true}}`、`{trace:true}` 等价；
 * 归一后内部一律是扁平布尔，供各插件 `cfg.modules.trace === true` 直读。
 * 未识别的值（如 `enabled:'yes'`）按 false 处理，避免"看起来开了实际没开"。
 *
 * @param {object|null} modules
 * @returns {object|null}
 */
export function normalizeModules(modules) {
  if (!modules || typeof modules !== 'object') return modules
  const out = {}
  for (const [key, v] of Object.entries(modules)) {
    if (v && typeof v === 'object' && 'enabled' in v) out[key] = v.enabled === true
    else out[key] = v === true
  }
  return out
}

/**
 * 载入某插件的有效配置：基线 ← 磁盘 `config.json` ← patch 里给定的 config 块。
 * @param {'memory'|'toolrouter'|'evolve'} plugin
 * @param {object|null} diskConfig 磁盘上的 config.json（已 toCamel）
 * @param {object|null} patchConfig patch 的 config 块（camelCase）
 */
export function resolveConfig(plugin, diskConfig, patchConfig) {
  const base = DEFAULTS[plugin]
  if (!base) throw new Error(`unknown plugin: ${plugin}`)
  let merged = structuredClone(base)
  if (diskConfig) merged = deepMerge(merged, normalizeModulesDeep(diskConfig))
  if (patchConfig) merged = deepMerge(merged, normalizeModulesDeep(patchConfig))
  return merged
}

/** 只对顶层 `modules` 做归一，其余原样（避免误伤业务对象里的 enabled 字段）。 */
function normalizeModulesDeep(cfg) {
  if (!cfg || typeof cfg !== 'object' || !('modules' in cfg)) return cfg
  return { ...cfg, modules: normalizeModules(cfg.modules) }
}

// ---------------------------------------------------------------------------
// 同源参数一致性（AV-01）与版本锁
// ---------------------------------------------------------------------------

/**
 * 校验三单配置里的同源参数是否与 `SHARED_PARAMS` 一致。
 * 只查「配置里存在该键」的情况；缺键不算不一致（缺键走基线，基线已对齐）。
 * @returns {{ok:boolean, mismatches:{path:string, expected:any, actual:any}[]}}
 */
export function verifySharedParams(configs) {
  const mismatches = []
  const check = (plugin, cfg, path, expected) => {
    const parts = path.split('.')
    let cur = cfg
    for (const p of parts) {
      if (!cur || typeof cur !== 'object' || !(p in cur)) return
      cur = cur[p]
    }
    const same = Array.isArray(expected)
      ? JSON.stringify(expected) === JSON.stringify(cur)
      : expected === cur
    if (!same) mismatches.push({ path: `${plugin}.${path}`, expected, actual: cur })
  }
  const fp = [
    ['fastpath.ruleVersion', SHARED_PARAMS.fastpath_rule_version],
    ['fastpath.maxChars', SHARED_PARAMS.fastpath_max_chars],
    ['fastpath.cooldownTurns', SHARED_PARAMS.fastpath_cooldown_turns],
    ['fastpath.cooldownScope', SHARED_PARAMS.fastpath_cooldown_scope],
    ['fastpath.judgeBudgetMs', SHARED_PARAMS.fastpath_judge_budget_ms],
    ['fastpath.judgeHardTimeoutMs', SHARED_PARAMS.fastpath_judge_hard_timeout_ms],
    ['fastpath.sampleWindow', SHARED_PARAMS.fastpath_sample_window],
    ['fastpath.sessionStateTtlDays', SHARED_PARAMS.fastpath_session_state_ttl_days],
    ['fastpath.hotReloadKeepCooldown', SHARED_PARAMS.fastpath_hot_reload_keep_cooldown],
    ['fastpath.limits.toolTrigger', SHARED_PARAMS.limits_tool_trigger],
    ['fastpath.limits.toolAlias', SHARED_PARAMS.limits_tool_alias],
    ['fastpath.limits.memoryRef', SHARED_PARAMS.limits_memory_ref],
    ['fastpath.limits.negation', SHARED_PARAMS.limits_negation],
    ['fastpath.limits.categoryEach', SHARED_PARAMS.limits_category_each],
    ['fastpath.limits.total', SHARED_PARAMS.limits_total],
    ['console.undoStackSize', SHARED_PARAMS.undo_stack_size],
    ['console.roleDefault', SHARED_PARAMS.role_default],
    ['hardening.judgeDivergenceMax', SHARED_PARAMS.judge_divergence_max],
    ['hardening.caseSetSha256Check', SHARED_PARAMS.fastpath_case_set_sha256_check],
    ['hardening.subagentContractAlertRatio', SHARED_PARAMS.subagent_contract_alert_ratio],
  ]
  for (const [plugin, cfg] of Object.entries(configs ?? {})) {
    if (!cfg) continue
    for (const [path, expected] of fp) check(plugin, cfg, path, expected)
    // 高危阈值：三单落点不同，逐个查
    if (plugin === 'memory') check(plugin, cfg, 'fuse.riskHighThreshold', SHARED_PARAMS.risk_high_threshold)
    if (plugin === 'memory') check(plugin, cfg, 'fuse.grayRounds', SHARED_PARAMS.gray_rounds)
    if (plugin === 'evolve') check(plugin, cfg, 'prefs.grayRounds', SHARED_PARAMS.gray_rounds)
    if (plugin === 'toolrouter') check(plugin, cfg, 'coop.protocolVersion', SHARED_PARAMS.coop_protocol_version)
    if (plugin === 'evolve') check(plugin, cfg, 'coop.protocolVersion', SHARED_PARAMS.coop_protocol_version)
    if (plugin === 'toolrouter') check(plugin, cfg, 'coop.eventQueueCap', SHARED_PARAMS.coop_event_queue_cap)
    if (plugin === 'evolve') check(plugin, cfg, 'coop.eventQueueCap', SHARED_PARAMS.coop_event_queue_cap)
    if (plugin === 'toolrouter') check(plugin, cfg, 'embed.dim', SHARED_PARAMS.embed_dim)
    if (plugin === 'evolve') check(plugin, cfg, 'embed.dim', SHARED_PARAMS.embed_dim)
    if (plugin === 'memory') check(plugin, cfg, 'model.embedDim', SHARED_PARAMS.embed_dim)
  }
  return { ok: mismatches.length === 0, mismatches }
}

/**
 * 版本锁条目（三单共用同一份 `versions.lock`，互为只读校验对象）。
 * 关键脚本哈希（AV-14）由调用方在 `buildVersionsLock` 时传入。
 */
export function buildVersionsLock(extra = {}) {
  return {
    suite_version: '1.0.2',
    host_compat: { min: '0.2.2-rc.5', max: '0.3.x' },
    node_min: '22',
    sqlite_min: '3.34',
    vec_extension: { name: 'js-bruteforce', version: '1' },
    vec_dim: SHARED_PARAMS.embed_dim,
    // 账实一致：调用方（init/CLI）必须按**实际生效档位**传入，不能再固定写 bge-small
    embed_model: extra.embed_model ?? SHARED_PARAMS.embed_model,
    embed_provider: extra.embed_provider ?? SHARED_PARAMS.embed_provider,
    fts_tokenizer: 'trigram',
    fts_min_chars: 3,
    skill_package_format: 1,
    fastpath_rule_version: SHARED_PARAMS.fastpath_rule_version,
    fastpath_case_set: SHARED_PARAMS.fastpath_shared_cases,
    fastpath_case_set_sha256: extra.fastpath_case_set_sha256 ?? null,
    coop_protocol_version: SHARED_PARAMS.coop_protocol_version,
    risk_high_threshold: SHARED_PARAMS.risk_high_threshold,
    gray_rounds: SHARED_PARAMS.gray_rounds,
    script_hashes: extra.script_hashes ?? {},
    device_id: extra.device_id ?? null,
    locked_at: extra.locked_at ?? null,
  }
}
