/**
 * evolve 命令面：/evolve、/evolve-recall
 *
 * 契约（见 docs/HOST-CONTRACTS.md 第 2 节，实测）：
 *   ctx.commands.register({ name, description, handler })
 *   handler(invocation) → { kind: 'success' | 'error', text: string }
 *
 * 本文件只 **返回** 命令定义数组，不注册，不 import 宿主工具包。
 *
 * 分档口径（仓内真实字面量只有 active/gray/disabled，见 evolve/core.js EV-04）：
 *   green = active 且 enabled   —— 正常参与召回
 *   gray  = status==='gray'     —— 观察态，不参与召回（gray_not_recalled）
 *   red   = disabled 或其他    —— 停用
 */
const OK = 'success'
const ERR = 'error'
const ok = (text) => ({ kind: OK, text: String(text) })
const fail = (text) => ({ kind: ERR, text: String(text) })

function dw(s) {
  let n = 0
  for (const ch of String(s)) {
    const c = ch.codePointAt(0)
    const wide =
      (c >= 0x1100 && c <= 0x115f) ||
      (c >= 0x2e80 && c <= 0xa4cf) ||
      (c >= 0xac00 && c <= 0xd7a3) ||
      (c >= 0xf900 && c <= 0xfaff) ||
      (c >= 0xfe30 && c <= 0xfe6f) ||
      (c >= 0xff00 && c <= 0xff60) ||
      (c >= 0xffe0 && c <= 0xffe6)
    n += wide ? 2 : 1
  }
  return n
}

function padR(s, n) {
  const str = String(s)
  return str + ' '.repeat(Math.max(0, n - dw(str)))
}

function table(pairs) {
  const rows = pairs.map(([k, v]) => [String(k), String(v)])
  const w1 = Math.max(10, ...rows.map(([k]) => dw(k)))
  const sep = `${'-'.repeat(w1)}-+-${'-'.repeat(24)}`
  const out = [`${padR('项目', w1)} | 值`, sep]
  for (const [k, v] of rows) out.push(`${padR(k, w1)} | ${v}`)
  return out.join('\n')
}

function call(fn, dflt) {
  try {
    const v = fn()
    return v === undefined || v === null ? dflt : v
  } catch {
    return dflt
  }
}

function parseArgs(invocation) {
  const raw = invocation?.args ?? invocation?.input ?? ''
  return String(raw).trim().split(/\s+/).filter(Boolean)
}

function isEnabled(s) {
  return s?.enabled !== false && s?.enabled !== 0
}

function bucketOf(s) {
  const st = String(s?.status ?? '').toLowerCase()
  if (st === 'gray') return 'gray'
  if (st === 'disabled') return 'red'
  if (st === 'active' || st === '') return isEnabled(s) ? 'green' : 'red'
  return 'red'
}

function countBuckets(list) {
  const bag = { green: 0, gray: 0, red: 0 }
  for (const s of list) bag[bucketOf(s)] += 1
  return bag
}

function renderEvolve(core) {
  const h = call(() => core.health(), {}) || {}
  const skills = call(() => core.listSkills(), []) || []
  const prefs = call(() => core.listPrefs(), []) || []
  const idxIds = call(() => core.listIndexIds(), []) || []

  const sk = countBuckets(skills)
  const pf = countBuckets(prefs)

  const idxSet = new Set(idxIds)
  const activeIds = skills.filter((s) => bucketOf(s) === 'green').map((s) => String(s?.skill_id ?? ''))
  const missing = activeIds.filter((id) => id && !idxSet.has(id))
  const orphan = [...idxSet].filter((id) => !skills.some((s) => String(s?.skill_id) === String(id)))

  const vecNote =
    idxIds.length === 0
      ? '0（未建索引：召回只剩 rule_match，最高 0.25 < sLocalMin 0.4）'
      : missing.length
        ? `${idxIds.length}（缺 ${missing.length} 个非 gray 技能）`
        : `${idxIds.length}（覆盖完整）`

  return ok(
    [
      '【evolve 状态】',
      table([
        ['数据根', String(h.root ?? call(() => core.root, '') ?? '未知')],
        ['技能总数', String(skills.length || h.skills || 0)],
        ['  绿色 active', `${sk.green} 个（参与召回）`],
        ['  灰色 gray', `${sk.gray} 个（观察态，不召回）`],
        ['  红色 red', `${sk.red} 个（停用/异常）`],
        ['偏好总数', String(prefs.length || h.prefs || 0)],
        ['  绿色 active', `${pf.green} 个`],
        ['  灰色 gray', `${pf.gray} 个`],
        ['  红色 red', `${pf.red} 个`],
        ['向量索引条数', vecNote],
        ['固定技能', (h.pinned ?? []).length ? h.pinned.join(', ') : '无'],
        ['规则版本', String(h.ruleVersion ?? '不可读')],
        ['待办', String(h.todos ?? 0)],
      ]),
      '',
      orphan.length ? `注意：索引里有 ${orphan.length} 条已不存在的技能（${orphan.slice(0, 5).join(', ')}），建议 /evolve 后重建索引。` : '',
    ]
      .filter(Boolean)
      .join('\n'),
  )
}

async function renderRecall(core, words) {
  const query = words.join(' ').trim()
  if (!query) return fail('用法：/evolve-recall <一段任务描述>\n示例：/evolve-recall 给插件加设置页入口')

  if (typeof core.score !== 'function') return fail('当前 core 未提供 score()，无法现场打分。')

  let res
  try {
    // 实测 score() 是 async，命令通道支持 await，这里等它。
    res = await core.score(query)
  } catch (e) {
    return fail(`E_SCORE: ${e?.message ?? e}`)
  }

  const cands = Array.isArray(res?.candidates) ? res.candidates.slice() : []
  cands.sort((a, b) => Number(b?.score ?? 0) - Number(a?.score ?? 0))
  const top = cands.slice(0, 5)
  const filtered = Array.isArray(res?.filtered) ? res.filtered : []
  const scanned = Number(res?.scanned ?? '?')

  const names = new Map()
  for (const s of call(() => core.listSkills(), []) || []) {
    names.set(String(s?.skill_id ?? ''), String(s?.name ?? s?.trigger_desc ?? ''))
  }

  if (!top.length) {
    return ok(
      [
        `【召回打分】${query}`,
        table([
          ['扫描技能', String(scanned)],
          ['通过阈值', '0 个'],
          ['被过滤', String(filtered.length)],
          ['说明', '无候选：多为索引为空或全部低于 sLocalMin；先重建索引再看'],
        ]),
      ].join('\n'),
    )
  }

  const lines = top.map((c, i) => {
    const id = String(c?.skill_id ?? '')
    const label = names.get(id) || id
    const score = Number(c?.score ?? 0).toFixed(3)
    const vec = Number(c?.vec ?? 0).toFixed(3)
    const rule = Number(c?.rule_match ?? 0).toFixed(2)
    const tier = Number(c?.tier_bonus ?? 0).toFixed(2)
    const dem = c?.demoted ? ' [降权×0.5]' : ''
    return `${String(i + 1).padStart(2)}. [${score}] ${id}  ${label.slice(0, 34)}  (vec ${vec} / rule ${rule} / tier ${tier})${dem}`
  })

  const out = [
    `【召回打分】${query}`,
    table([
      ['扫描技能', String(scanned)],
      ['通过阈值', `${cands.length} 个`],
      ['被过滤', String(filtered.length)],
      ['展示', `前 ${top.length} 个`],
    ]),
    '',
    '排名 | 分数 | 技能 | 分量',
    ...lines,
  ]

  if (filtered.length) {
    const byReason = new Map()
    for (const f of filtered) {
      const k = String(f?.reason ?? 'unknown')
      byReason.set(k, (byReason.get(k) ?? 0) + 1)
    }
    out.push('', '【过滤原因】', ...[...byReason.entries()].map(([k, n]) => `${k}: ${n} 个`))
  }

  return ok(out.join('\n'))
}

export function buildEvolveCommands({ core, cfg, log } = {}) {
  const evolve = {
    name: 'evolve',
    description: 'evolve 状态：技能/偏好分档计数（green/gray/red）与向量索引条数',
    handler(invocation) {
      try {
        if (!core) return fail('evolve core 未注入，命令不可用。')
        return renderEvolve(core)
      } catch (e) {
        try {
          log?.error?.('[evolve] command failed', e)
        } catch {}
        return fail(`E_INTERNAL: ${e?.message ?? e}`)
      }
    },
  }

  const recall = {
    name: 'evolve-recall',
    description: '现场跑一次技能召回打分，列出 top5 与分数：/evolve-recall <文本>',
    async handler(invocation) {
      try {
        if (!core) return fail('evolve core 未注入，命令不可用。')
        return await renderRecall(core, parseArgs(invocation))
      } catch (e) {
        try {
          log?.error?.('[evolve] recall failed', e)
        } catch {}
        return fail(`E_INTERNAL: ${e?.message ?? e}`)
      }
    },
  }

  return [evolve, recall]
}
