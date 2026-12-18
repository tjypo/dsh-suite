// DSH 全家桶 —— 预测预判（L3）与配置建议（L4）
//
// 设计前提：**预测只读**。它只影响"候选顺序"和"面板提示"，不参与注入决定。
// 落错也只是排序不优，不会让模型拿不到工具 —— 所以可以默认开启，不用等 7 天数据。
// 需要数据校准的阈值（候选宽度 K）归 L2-2.3 的 adaptive 管，两者不混。
//
// L4 的"自治"在这里只做到**建议 + 双签要求**：不给写配置的能力。理由见 advise() 注释。

/** 问句类型线索：只看句式与动作词，不做语义模型。 */
const CHAT_HINTS = ['你好', '谢谢', '是什么', '为什么', '区别', '怎么理解', '讲讲', '聊聊', '评估一下', '你觉得']
const READ_HINTS = ['查看', '读取', '看一下', '看看', '搜索', '搜一下', '查一下', '查询', '找出', '列出', '统计', '分析', '对比', '检查']
const WRITE_HINTS = ['写入', '修改', '改成', '创建', '新建', '生成', '保存', '删除', '删掉', '移动', '重命名', '安装', '配置', '部署', '提交', '运行', '执行']
const SEARCH_HINTS = ['搜', '找资料', '检索', '网上', '资料', '新闻', '最新']

const count = (q, list) => list.reduce((n, w) => (q.includes(w) ? n + 1 : n), 0)

/**
 * 问题预分类（L3-3.1）。
 *
 * 输出 lane 是"这一轮大概要干什么"，供预热与面板展示；不决定注入。
 * `confidence` 只用于 UI 上的"把握度"，低于 0.3 一律当 unknown 处理，
 * 避免把闲聊误标成写操作。
 */
export function classifyQuestion(question) {
  const q = String(question ?? '')
  if (!q.trim()) return { lane: 'empty', kinds: [], confidence: 0, hits: 0 }
  const chat = count(q, CHAT_HINTS)
  const read = count(q, READ_HINTS)
  const write = count(q, WRITE_HINTS)
  const search = count(q, SEARCH_HINTS)
  const total = chat + read + write + search
  const kinds = []
  if (read) kinds.push('read')
  if (write) kinds.push('write')
  if (search) kinds.push('search')
  if (chat) kinds.push('chat')
  let lane = 'unknown'
  if (write) lane = 'act'
  else if (read || search) lane = 'lookup'
  else if (chat) lane = 'chat'
  const confidence = total ? Math.min(1, Math.round((Math.max(chat, read, write, search) / total) * 100) / 100) : 0
  if (confidence < 0.3 && lane !== 'act') lane = 'unknown'
  return { lane, kinds, confidence, hits: total, scores: { chat, read, write, search } }
}

/**
 * 工具热度（L3-3.2）。
 *
 * 只有 30 天窗口计数可用（表里没有逐日时间序列），所以"趋势"用
 * 命中率（hit/use）代替增长斜率：装得多、用得少说明它只是被注入了没被选。
 * 输出归一化到 0..1，供预取排序做权重，不参与打分公式。
 */
export function hotnessOf(card) {
  const use = Number(card?.use_count_30d ?? 0) || 0
  const hit = Number(card?.hit_count_30d ?? 0) || 0
  if (!use && !hit) return 0
  const selectRate = use > 0 ? Math.min(1, hit / use) : 0
  const volume = Math.log2(1 + use) / 6 // use≈60 时到 1
  return Math.max(0, Math.min(1, Math.round((volume * 0.7 + selectRate * 0.3) * 1000) / 1000))
}

/**
 * 预取与预热（L3-3.3 / 3.4）。
 *
 * 把候选按「类型匹配 + 热度 + 原始分数」重排，取 topN 作为下一轮预热集合。
 * 只换顺序，不改成员 —— 成员由筛选器决定，这是不越界的底线。
 */
export function buildPrefetch({ question, candidates, cards, limit = 6 } = {}) {
  const cls = classifyQuestion(question)
  const byName = cards instanceof Map ? cards : new Map((cards ?? []).map((c) => [c.name, c]))
  const wantWrite = cls.kinds.includes('write')
  const wantRead = cls.kinds.includes('read') || cls.kinds.includes('search')
  const scored = (candidates ?? []).map((c) => {
    const card = byName.get(c.name) ?? c
    const hot = hotnessOf(card)
    const risk = Number(card?.risk_level ?? 0) || 0
    // 写操作与高危工具在只读型问句里降权：预热不该把"删库"排在第一位
    let kindFit = 0.5
    if (wantWrite) kindFit = risk >= 70 ? 0.5 : 1
    else if (wantRead) kindFit = risk >= 70 ? 0.1 : 1
    const base = Number(c.score ?? 0) || 0
    return {
      name: c.name,
      tool_id: c.tool_id,
      score: Math.round((base * 0.5 + hot * 0.3 + kindFit * 0.2) * 1000) / 1000,
    }
  })
  scored.sort((a, b) => b.score - a.score || String(a.name).localeCompare(String(b.name)))
  const picked = scored.slice(0, Math.max(0, Number(limit) || 0))
  return {
    lane: cls.lane,
    kinds: cls.kinds,
    confidence: cls.confidence,
    names: picked.map((x) => x.name),
    scores: picked,
    // 预热只服务下一轮排序；本轮注入成员不受影响
    note: 'prefetch 只换顺序不改成员',
  }
}

/**
 * 配置建议（L4 建议模式）。
 *
 * 为什么不做"自动改配置"：配置改动一旦出错影响的是**之后所有轮次**，而工具路由
 * 没有"用错配置"的即时信号 —— 要等到某轮候选明显不对才发现。那时已经积累了
 * 一批错决策，且没有撤销栈可退。所以这里只产出带 `requires: 'double_sign'` 的
 * 建议条目，改动由人执行。
 */
export function advise({ cfg, health, adaptive, decisions } = {}) {
  const out = []
  const push = (item) => out.push({ requires: 'double_sign', ...item })
  const c = cfg ?? {}
  const screen = c.screen ?? {}
  const rescreen = c.rescreen ?? {}

  if (rescreen.protocol !== 'index') {
    push({
      id: 'rescreen.protocol',
      level: 'warn',
      title: '复筛仍在用 id 协议',
      why: 'id 协议要求模型复述完整 tool_id，一个字符不对整轮判废；index 协议只回序号。',
      action: 'rescreen.protocol 改为 index',
    })
  }
  if (Number(screen.builtinRiskCap?.mutating ?? 70) >= 70) {
    push({
      id: 'screen.builtinRiskCap.mutating',
      level: 'info',
      title: '写类内置工具会触发高危确认',
      why: 'mutating=70 表示 pwsh/write/edit 按真实定级，超过阈值即需确认；改 40 可免确认但等于绕闸门。',
      action: '无需动作；仅在确认风暴影响使用时再评估',
    })
  }
  if (screen.adaptive?.enabled !== true) {
    push({
      id: 'screen.adaptive.enabled',
      level: 'info',
      title: '候选宽度自适应未开启',
      why: '关闭时 K 恒为配置值，空集率高也不会自动收窄。',
      action: 'screen.adaptive.enabled 改为 true',
    })
  }
  if (Number(screen.keywordLearn?.minHits ?? 3) < 2) {
    push({
      id: 'screen.keywordLearn.minHits',
      level: 'warn',
      title: '词表学习门槛过低',
      why: 'minHits<2 意味着一次共现就能进 `_auto`，会把偶发提问固化成关键词。',
      action: 'screen.keywordLearn.minHits 保持 ≥3',
    })
  }
  const sample = Number(decisions?.sample ?? 0)
  const need = Number(adaptive?.sampleMin ?? 20)
  if (sample > 0 && sample < need) {
    push({
      id: 'adaptive.sample',
      level: 'info',
      title: `自适应样本不足（${sample}/${need}）`,
      why: '样本不足时按设计不动，K 沿用基线；这是正确行为，不是故障。',
      action: '继续积累复筛记录后再看 digest',
    })
  }
  if (health?.frozen === true) {
    push({
      id: 'memory.frozen',
      level: 'warn',
      title: '记忆写入通道处于冻结',
      why: 'health.frozen 为真时所有写通道拒写，只读可用。',
      action: '在面板治理页解冻，或检查 singlelock 持有者',
    })
  }
  return out
}