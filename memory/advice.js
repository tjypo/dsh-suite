// DSH 全家桶 —— L4 配置建议的「双签」落地（D-43）
//
// 背景（用户拍板口径）：L4 自治只做到「建议 + 双签」，不开无确认的自动改配置。
// 本轮把这条路补成闭环：从「只提示」变成「人签 + 机签 → 写配置 → 进撤销栈」。
//
// 双签 = 人签 + 机签：
//   · 人签：面板点「签名」，记 { by:'user', role, at } 到 state/advice.json
//   · 机签：apply 时由代码现场复算（路径在白名单 / 文件当前值仍是人看到的那一份 /
//           proposed 合法 / 没冻结 / 写开关开着），通过即记为 { by:'system' }
// 两签齐备才落盘；落盘走 WriteChannel，写前备份，可由 opsUndo 原样退回。
//
// 白名单故意只有三条，且都落在「只影响排序与复筛时机」的开关上：
// 改错最坏是候选排序不优，不会让模型拿不到工具，也不会绕开高危确认。
// `screen.builtinRiskCap.mutating` 明确**不在**白名单——改它等于拆高危闸门。

export const ADVICE_FILE = ['toolrouter', 'config.json']

/**
 * 可执行建议白名单：建议 id → 目标路径 / 建议值 / 校验规则。
 * 不在表里的建议只展示，不可签不可执行。
 */
export const ADVICE_WRITABLE = Object.freeze({
  'screen.adaptive.enabled': {
    path: ['screen', 'adaptive', 'enabled'],
    proposed: true,
    kind: 'boolean',
    why: '候选宽度自适应关闭时 K 恒为配置值，空集率再高也不会自动收窄。',
  },
  'screen.keywordLearn.minHits': {
    path: ['screen', 'keywordLearn', 'minHits'],
    proposed: 3,
    kind: 'int',
    min: 2,
    max: 10,
  },
  'rescreen.protocol': {
    path: ['rescreen', 'protocol'],
    proposed: 'index',
    kind: 'enum',
    allow: ['index', 'id'],
    why: 'id 协议要求模型复述完整 tool_id，错一个字符整轮判废；index 只回序号。',
  },
})

/** 安全读路径，缺失返回 undefined（不建对象）。 */
export function getPath(obj, path) {
  let cur = obj
  for (const k of path) {
    if (cur === null || typeof cur !== 'object') return undefined
    cur = cur[k]
  }
  return cur
}

/** 安全写路径，沿路补 `{}`。只用于 plain object。 */
export function setPath(obj, path, value) {
  let cur = obj
  for (let i = 0; i < path.length - 1; i += 1) {
    const k = path[i]
    if (cur[k] === null || typeof cur[k] !== 'object') cur[k] = {}
    cur = cur[k]
  }
  cur[path[path.length - 1]] = value
  return obj
}

/** 建议值是否合法（只认类型与范围，不做语义判断）。 */
export function validProposed(spec, value) {
  if (!spec) return false
  if (spec.kind === 'boolean') return typeof value === 'boolean'
  if (spec.kind === 'int') return Number.isInteger(value) && value >= (spec.min ?? 0) && value <= (spec.max ?? 1e9)
  if (spec.kind === 'enum') return typeof value === 'string' && (spec.allow ?? []).includes(value)
  return false
}

/**
 * 生成建议清单（纯函数，不碰磁盘）。
 *
 * 只覆盖「能从配置里读出现值、且能判断好坏」的条目；像 `memory.frozen`、
 * `adaptive.sample` 这类状态提示也一并列出，但 `executable:false`，
 * 面板上只展示不提供签名按钮。
 */
export function buildAdvice({ routerCfg, memoryCfg, health } = {}) {
  const rc = routerCfg ?? {}
  const items = []
  const add = (item) => items.push({ requires: 'double_sign', executable: false, ...item })

  add({
    id: 'screen.adaptive.enabled',
    level: 'info',
    title: '候选宽度自适应未开启',
    why: ADVICE_WRITABLE['screen.adaptive.enabled'].why,
    action: 'screen.adaptive.enabled 改为 true',
    executable: true,
    path: 'screen.adaptive.enabled',
    proposed: true,
    current: getPath(rc, ['screen', 'adaptive', 'enabled']) ?? false,
  })

  const minHits = getPath(rc, ['screen', 'keywordLearn', 'minHits']) ?? 3
  add({
    id: 'screen.keywordLearn.minHits',
    level: Number(minHits) < 2 ? 'warn' : 'ok',
    title: `词表学习门槛 ${minHits}`,
    why: 'minHits<2 意味着一次共现就能进 `_auto`，会把偶发提问固化成关键词。',
    action: '保持 ≥3（当前值已达标时无需改动）',
    executable: Number(minHits) < 3,
    path: 'screen.keywordLearn.minHits',
    proposed: 3,
    current: minHits,
  })

  const protocol = getPath(rc, ['rescreen', 'protocol']) ?? 'index'
  add({
    id: 'rescreen.protocol',
    level: protocol === 'id' ? 'warn' : 'ok',
    title: `复筛协议 ${protocol}`,
    why: ADVICE_WRITABLE['rescreen.protocol'].why,
    action: 'rescreen.protocol 改为 index',
    executable: protocol !== 'index',
    path: 'rescreen.protocol',
    proposed: 'index',
    current: protocol,
  })

  const mutating = getPath(rc, ['screen', 'builtinRiskCap', 'mutating']) ?? 70
  add({
    id: 'screen.builtinRiskCap.mutating',
    level: 'info',
    title: `写类内置工具高危线 ${mutating}`,
    why: 'mutating=70 表示 pwsh/write/edit 按真实定级；改 40 可免确认，但等于绕开高危闸门。',
    action: '不在可执行白名单：需要改请手工改配置并重跑契约',
    executable: false,
    path: 'screen.builtinRiskCap.mutating',
    proposed: null,
    current: mutating,
  })

  if (health?.frozen === true) {
    add({
      id: 'memory.frozen',
      level: 'warn',
      title: '记忆写入通道处于冻结',
      why: 'health.frozen 为真时所有写通道拒写，只读可用。',
      action: '在治理页解冻，或检查 singlelock 持有者',
      executable: false,
      current: true,
    })
  }

  const ap = memoryCfg?.fuse?.autoPromote ?? {}
  add({
    id: 'fuse.autoPromote',
    level: ap.enabled === false ? 'warn' : 'ok',
    title: `自动晋升 ${ap.enabled === false ? '关闭' : '开启'}`,
    why: '自动晋升只对「灰度轮次达标 + 无冲突 + 风险低于阈值」的条目生效，且每次上限 3 条，全部进撤销栈。',
    action: '在治理页点「跑一次自动晋升」；关闭请改 fuse.autoPromote.enabled',
    executable: false,
    current: { enabled: ap.enabled !== false, minGrayRounds: ap.minGrayRounds ?? 5, riskBelow: ap.riskBelow ?? 70 },
  })

  return items
}