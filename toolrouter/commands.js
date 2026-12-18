/**
 * toolrouter 命令面：/router、/router-explain
 *
 * 契约（见 docs/HOST-CONTRACTS.md 第 2 节，实测）：
 *   ctx.commands.register({ name, description, handler })
 *   handler(invocation) → { kind: 'success' | 'error', text: string }
 *
 * 本文件只 **返回** 命令定义数组，不注册，不 import 宿主工具包。
 */
import { readJsonlSync } from '../shared/fsx.js'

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

function ymOf(ms) {
  const d = new Date(Number(ms) || Date.now())
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
}

/** 读本月 + 上月决策日志（api.js#readDecisionRows 的同款口径）。 */
function readDecisionRows(core) {
  const out = []
  const now = Date.now()
  const prevD = new Date(now)
  prevD.setMonth(prevD.getMonth() - 1)
  for (const ym of [ymOf(now), ymOf(prevD.getTime())]) {
    const file = call(() => core.p('metrics', `decisions_${ym}.jsonl`), '')
    if (!file) continue
    try {
      const { rows } = readJsonlSync(file)
      for (const r of rows) if (r && typeof r === 'object') out.push(r)
    } catch {
      /* 文件不存在或损坏都跳过，命令不因此失败 */
    }
  }
  out.sort((a, b) => Number(a?.ts ?? 0) - Number(b?.ts ?? 0))
  return out
}

/** 当前生效模式：core 没有 mode 字段，从 cfg + passThrough 推导。 */
function resolveMode(core, cfg, h) {
  const pt = h?.passThrough
  if (pt?.enabled === true || pt?.state === 'enabled') return 'pass-through（全量直通）'
  const rm = cfg?.rescreen?.mode
  const dm = cfg?.domain?.defaultMode
  if (typeof rm === 'string' && rm) return `rescreen=${rm}${dm ? ` / domain=${dm}` : ''}`
  if (typeof dm === 'string' && dm) return `domain=${dm}`
  return '未配置（走默认）'
}

function restrictText(r) {
  if (!r || typeof r !== 'object') return '无'
  const mode = r.mode ?? '未知'
  const applied = Array.isArray(r.applied) ? r.applied.length : Number(r.applied_n ?? 0) || 0
  const rejected = Array.isArray(r.rejected) ? r.rejected.length : 0
  return `${mode}（applied ${applied} / rejected ${rejected}）`
}

function ctxSrcText(r) {
  const src = r?.restrict?.diag?.ctx_src
  return src === null || src === undefined ? '不可用（restrict 未成功）' : String(src)
}

function renderRouter(core, cfg) {
  const h = call(() => core.health(), {}) || {}
  const rows = readDecisionRows(core)
  const last = rows.length ? rows[rows.length - 1] : null

  const registry = h.registry ?? call(() => core.cards?.size, '不可读')
  const indexRows = h.indexRows ?? '不可读'

  const allows = rows.filter((r) => r?.restrict?.mode === 'allow' || r?.restrict?.mode === 'allow-empty')
  const denies = rows.filter((r) => r?.restrict?.mode === 'deny-all')
  const softs = rows.filter((r) => r?.restrict?.mode === 'soft')
  const fails = rows.filter((r) => r?.restrict?.mode === 'failed')

  const appliedN = allows.reduce((n, r) => n + (Array.isArray(r?.restrict?.applied) ? r.restrict.applied.length : 0), 0)

  return ok(
    [
      '【toolrouter 状态】',
      table([
        ['当前模式', resolveMode(core, cfg, h)],
        ['注册表条数', String(registry)],
        ['索引行数', String(indexRows)],
        ['决策日志行数', `${rows.length} 行（本月+上月）`],
        ['最近 allow', `${allows.length} 条（累计放行 ${appliedN} 个工具）`],
        ['最近 deny', `${denies.length} 条`],
        ['最近 soft', `${softs.length} 条`],
        ['最近 failed', `${fails.length} 条`],
        ['restrict.mode 最近值', last ? String(last?.restrict?.mode ?? '无') : '无决策记录'],
        ['ctx_src', last ? ctxSrcText(last) : '无决策记录'],
        ['fastpath', h.fastpathEnabled === true ? `开启（规则 ${h.fastpathRuleVersion ?? '?'}）` : '关闭'],
        ['冻结', h.frozen === true ? '是' : '否'],
        ['降级次数', String(h.degradedTotal ?? 0)],
      ]),
    ].join('\n'),
  )
}

function renderExplain(core, back = 1) {
  const rows = readDecisionRows(core)
  if (!rows.length) {
    return ok(
      table([
        ['结果', '暂无决策日志'],
        ['说明', '本插件尚未在 metrics 目录写出 decisions_YYYY-MM.jsonl'],
      ]),
    )
  }
  // back=1 取最近一条，back=2 取倒数第二条，越界则钳到最早一条。
  const idx = Math.max(0, rows.length - Math.max(1, Math.trunc(back)))
  const r = rows[idx]
  const st = r.restrict ?? {}
  const diag = st.diag ?? {}
  const probe = Array.isArray(diag.probe) && diag.probe.length
    ? diag.probe.map((p) => `${p.src}=${p.n}${p.err ? `(${p.err})` : ''}`).join(' ')
    : '无'

  const ts = Number(r.ts ?? 0)
  const when = ts ? new Date(ts).toISOString().replace('T', ' ').slice(0, 19) : '未知'

  const lines = [
    '【最近一条决策】',
    table([
      ['时间', when],
      ['turn_id', String(r.turn_id ?? '无')],
      ['agent', String(r.agent ?? '无')],
      ['lane', String(r.lane ?? '无')],
      ['问题摘要', String(r.question ?? r.query_digest ?? '无').slice(0, 60)],
      ['候选数', String(r.candidates ?? '无')],
      ['最终集合', String(Array.isArray(r.final_set) ? r.final_set.length : (r.final_set ?? '无'))],
      ['过滤数', String(Array.isArray(r.filtered) ? r.filtered.length : (r.filtered ?? '无'))],
      ['restrict.mode', String(st.mode ?? '无')],
      ['restrict 放行', String(Array.isArray(st.applied) ? st.applied.length : 0)],
      ['restrict 拒绝', String(Array.isArray(st.rejected) ? st.rejected.length : 0)],
      ['diag.want_n', String(diag.want_n ?? '无')],
      ['diag.restrictable_n', String(diag.restrictable_n ?? '无')],
      ['diag.ctx_src', String(diag.ctx_src ?? '不可用')],
      ['diag.probe', probe],
      ['预算', `${r.budget_used ?? '?'} / ${r.budget_cap ?? '?'}`],
      ['工具调用数', String(Array.isArray(r.tool_calls) ? r.tool_calls.length : (r.tool_calls ?? '无'))],
      ['降级', String(r.degrade ?? '无')],
      ['直通', String(r.pass_through ?? '无')],
    ]),
  ]
  if (Array.isArray(st.applied) && st.applied.length) {
    lines.push('', '【本轮放行的工具】', ...st.applied.slice(0, 20).map((n, i) => `${String(i + 1).padStart(2)}. ${n}`))
  }
  return ok(lines.join('\n'))
}

export function buildRouterCommands({ core, cfg, log } = {}) {
  const router = {
    name: 'router',
    description: 'toolrouter 状态：模式、注册表条数、最近放行/拒绝、restrict.mode、ctx_src',
    handler(invocation) {
      try {
        if (!core) return fail('toolrouter core 未注入，命令不可用。')
        return renderRouter(core, cfg)
      } catch (e) {
        try {
          log?.error?.('[toolrouter] router command failed', e)
        } catch {}
        return fail(`E_INTERNAL: ${e?.message ?? e}`)
      }
    },
  }

  const explain = {
    name: 'router-explain',
    description: '打印最近一条路由决策的关键字段与放行清单',
    handler(invocation) {
      try {
        if (!core) return fail('toolrouter core 未注入，命令不可用。')
        const words = parseArgs(invocation)
        // 允许 /router-explain <n> 回看倒数第 n 条，默认最近一条。
        const back = Number(words[0])
        return renderExplain(core, Number.isFinite(back) && back > 0 ? back : 1)
      } catch (e) {
        try {
          log?.error?.('[toolrouter] router-explain failed', e)
        } catch {}
        return fail(`E_INTERNAL: ${e?.message ?? e}`)
      }
    },
  }

  return [router, explain]
}
