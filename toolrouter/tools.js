// @local/dsh-suite · toolrouter 工具定义（只构造并返回普通对象数组，本文件不注册任何东西）
//
// 硬约束（docs/HOST-CONTRACTS.md §0/§1，实测取证，不许推测）：
//   ① 不得 import @deepseek-ai/dsh-tools —— 本仓未安装该包，一 import 必 MODULE_NOT_FOUND。
//   ② execute 必须 async 且**只返回 string**（宿主在 output.render 之前按 output.schema 校验）。
//   ③ parameters 用宿主自有的扁平写法：顶层是 name → 字段描述映射。
//   ④ 写类工具在写开关关闭或冻结时返回 E_FROZEN；本文件目前全是只读工具，仍保留统一样式。
//   ⑤ 每个 execute 整体 try/catch，异常统一降级成 "E_INTERNAL: " + message。
//
// 真实 core 字段 / 方法（toolrouter/core.js 逐行读过，不是猜的）：
//   · this.cards   @118 Map(tool_id → 卡)，this.byName @120 Map(name → 全卡)
//   · this.sessions @135 Map(sessionId → SessionState)，this.turnState @137 Map(sessionId → 轮内态)
//     ⚠ sessionState(sid)/turnStateOf(sid) 会创建默认状态（有副作用），只读场景一律直接读 Map。
//   · decisionLogFile(nowMs=this.now()) @1994 → <root>/metrics/decisions_<YYYY-MM>.jsonl
//   · p(...segs) @168；health() @2488；now() @107（deps 注入）；frozen() @106（deps 注入）
//   · 决策行字段：turn_id / agent / session_id / ts / final_set[] / restrict:{mode,applied[]}
//                 / rescreen{called,confidence,tokens_in,...} / filtered[{tool_id,name,reason}] / compensation

import { existsSync, readFileSync } from 'node:fs'

/** 渲染兜底：execute 已保证返回 string，这里只是不让非 string 把 render 打炸。 */
function toText(v) {
  return typeof v === 'string' ? v : JSON.stringify(v, null, 2)
}

function oneLine(s, n = 120) {
  const t = String(s ?? '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim()
  return t.length > n ? t.slice(0, n) + '…' : t
}

/** 安全取当前时间（core 可能注入 now，也可能没有）。 */
function nowOf(core) {
  try {
    if (typeof core?.now === 'function') {
      const n = Number(core.now())
      if (Number.isFinite(n) && n > 0) return n
    }
  } catch {
    /* 回退 Date.now() */
  }
  return Date.now()
}

/** 决策日志文件路径：优先用 core 的算子，其次按 core.p() 拼。 */
function decisionFileOf(core, nowMs) {
  try {
    if (typeof core?.decisionLogFile === 'function') return core.decisionLogFile(nowMs)
    if (typeof core?.p === 'function') {
      const d = new Date(nowMs)
      const ym = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
      return core.p('metrics', `decisions_${ym}.jsonl`)
    }
  } catch {
    /* 落到 null */
  }
  return null
}

/** 读 jsonl（尾部 window 行），坏行跳过。 */
function readJsonlTail(file, window = 400) {
  if (!file || !existsSync(file)) return { rows: [], bad: 0, file }
  let raw = ''
  try {
    raw = readFileSync(file, 'utf8')
  } catch {
    return { rows: [], bad: 0, file }
  }
  const lines = raw.split('\n').filter((l) => l.trim())
  const tail = lines.slice(Math.max(0, lines.length - window))
  const rows = []
  let bad = 0
  for (const l of tail) {
    try {
      rows.push(JSON.parse(l))
    } catch {
      bad += 1
    }
  }
  return { rows, bad, file, total: lines.length }
}

/** 注册表统计（只读；Map 缺失时给 null 而不是抛）。 */
function registryStats(core) {
  const cards = core?.cards instanceof Map ? [...core.cards.values()] : Array.isArray(core?.cards) ? core.cards : null
  if (!cards) return null
  const bySource = {}
  const byStatus = {}
  let high = 0
  let disabled = 0
  for (const c of cards) {
    const src = String(c?.source ?? 'unknown')
    bySource[src] = (bySource[src] ?? 0) + 1
    const st = String(c?.status ?? 'unknown')
    byStatus[st] = (byStatus[st] ?? 0) + 1
    if (Number(c?.risk_level ?? 0) >= 70) high += 1
    if (c?.enabled === false || st === 'disabled') disabled += 1
  }
  return { total: cards.length, bySource, byStatus, highRisk: high, disabled }
}

export function buildRouterTools({ core, cfg, log } = {}) {
  const c = core ?? {}
  const logger = log ?? { warn() {}, info() {}, error() {} }

  return [
    {
      name: 'router_explain',
      description: '解释工具路由的当前状态：注册表规模与分源统计、会话轮内态、以及该会话最近的决策日志行（收窄模式/复筛/最终工具集）。',
      parameters: {
        session_id: { type: 'string', description: '会话 id；留空则只给注册表与最近一条决策行' },
      },
      output: {
        schema: { type: 'string' },
        render: (value) => (typeof value === 'string' ? value : JSON.stringify(value, null, 2)),
      },
      execute: async (args) => {
        try {
          const sid = String(args?.session_id ?? '').trim()
          const nowMs = nowOf(c)
          const out = [`router_explain${sid ? `: session ${sid}` : ''}`]

          // ── ① 注册表 ──────────────────────────────────────────────
          const reg = registryStats(c)
          if (reg) {
            const src = Object.entries(reg.bySource).map(([k, v]) => `${k}=${v}`).join(' / ')
            const st = Object.entries(reg.byStatus).map(([k, v]) => `${k}=${v}`).join(' / ')
            out.push(`注册表：${reg.total} 张卡（${src || 'n/a'}；状态 ${st || 'n/a'}；高危 ${reg.highRisk}；停用 ${reg.disabled}）`)
          } else {
            out.push('注册表：core.cards 不可用（未加载或字段形态变化），跳过统计')
          }

          // ── ② health（若可用） ────────────────────────────────────
          try {
            if (typeof c.health === 'function') {
              const h = c.health() ?? {}
              const bits = []
              if (h.indexRows !== undefined) bits.push(`indexRows=${h.indexRows}`)
              if (h.fastpathEnabled !== undefined) bits.push(`fastpath=${h.fastpathEnabled}`)
              if (h.rescreenFrozen !== undefined) bits.push(`rescreenFrozen=${h.rescreenFrozen}`)
              if (h.embedMode !== undefined) bits.push(`embed=${h.embedMode}`)
              if (h.degraded !== undefined) bits.push(`degraded=${h.degraded}`)
              if (h.passThrough !== undefined) bits.push(`passThrough=${h.passThrough}`)
              if (bits.length) out.push(`health：${bits.join(' · ')}`)
            }
          } catch (e) {
            out.push(`health：读取失败（${oneLine(e?.message ?? e, 80)}）`)
          }

          // ── ③ 会话轮内态（只读，不调用会创建状态的 sessionState()） ──
          if (sid) {
            const st = c.turnState instanceof Map ? c.turnState.get(sid) : null
            const ss = c.sessions instanceof Map ? c.sessions.get(sid) : null
            if (!st && !ss) {
              out.push('会话态：该 session_id 无内存态（进程重启后归零，或 id 不属于本进程）')
            } else {
              const sticky = st?.sticky?.mode ?? ss?.sticky?.mode ?? 'n/a'
              const prev = Array.isArray(st?.prevFinalSet) ? st.prevFinalSet : []
              out.push(`会话态：sticky=${String(sticky)}，上一轮终集 ${prev.length} 个${prev.length ? '（' + prev.slice(0, 12).join(', ') + '）' : ''}`)
              if (st?.rescreenCallsThisTurn !== undefined) out.push(`本轮复筛已用：${Number(st.rescreenCallsThisTurn)}`)
              if (Array.isArray(st?.learned) && st.learned.length) out.push(`本轮学习并入：${st.learned.slice(0, 10).join(', ')}`)
            }
          }

          // ── ④ 决策日志（当月 + 上月） ──────────────────────────────
          const files = []
          const d = new Date(nowMs)
          for (let i = 0; i < 2; i += 1) {
            const dd = new Date(d.getFullYear(), d.getMonth() - i, 1)
            files.push(decisionFileOf(c, dd.getTime()))
          }
          const all = []
          for (const f of files) {
            const r = readJsonlTail(f, 400)
            if (r.bad) logger.warn?.('[dsh-suite-toolrouter] 决策日志有坏行', f, r.bad)
            for (const row of r.rows) all.push(row)
          }
          if (!all.length) {
            out.push('决策日志：本月与上月均无记录（或 metrics/decisions_*.jsonl 不存在）')
          } else {
            const scoped = sid ? all.filter((r) => String(r?.session_id ?? '') === sid) : all
            const picked = (scoped.length ? scoped : all).slice(-5).reverse()
            if (sid && !scoped.length) out.push('决策日志：该会话无记录，以下退化为最近全局 5 行')
            out.push(`决策日志：共 ${all.length} 行${sid ? `（该会话 ${scoped.length} 行）` : ''}，最近 ${picked.length} 行：`)
            for (const r of picked) {
              const fin = Array.isArray(r?.final_set) ? r.final_set : []
              const rm = String(r?.restrict?.mode ?? 'n/a')
              const applied = Array.isArray(r?.restrict?.applied) ? r.restrict.applied.length : 0
              const rs = r?.rescreen?.called === true ? `复筛called(conf=${r.rescreen?.confidence ?? 'n/a'})` : '复筛no'
              const comp = r?.compensation === true ? ' [补偿行]' : ''
              const filteredN = Array.isArray(r?.filtered) ? r.filtered.length : 0
              out.push(
                `- [turn ${String(r?.turn_id ?? '?')}] restrict=${rm}(applied=${applied}) 终集=${fin.length} 过滤=${filteredN} ${rs}${comp}`,
              )
              if (fin.length) out.push(`  注入：${fin.slice(0, 12).join(', ')}${fin.length > 12 ? ' …' : ''}`)
            }
          }

          out.push('提示：注册表由宿主工具视图自动发现填充；restrict.mode=skip-empty 表示可限制名单为空而跳过收窄。')
          return out.join('\n')
        } catch (e) {
          return 'E_INTERNAL: ' + (e?.message ?? String(e))
        }
      },
    },
  ]
}

export default buildRouterTools
