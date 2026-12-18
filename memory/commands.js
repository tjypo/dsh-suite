/**
 * memory 命令面：/memory、/memory-reindex
 *
 * 契约（见 docs/HOST-CONTRACTS.md 第 2 节，实测）：
 *   ctx.commands.register({ name, description, handler })
 *   handler(invocation) → { kind: 'success' | 'error', text: string }
 *
 * 本文件只 **返回** 命令定义数组，不注册，不 import 宿主工具包。
 * invocation 形状未完全取证，保守只读 args / input 两个字段。
 */
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

const OK = 'success'
const ERR = 'error'
const ok = (text) => ({ kind: OK, text: String(text) })
const fail = (text) => ({ kind: ERR, text: String(text) })

/** 显示宽度：CJK 记 2 列，保证中文表格对齐。 */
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

/** 两列表格：项目 | 值 */
function table(pairs) {
  const rows = pairs.map(([k, v]) => [String(k), String(v)])
  const w1 = Math.max(10, ...rows.map(([k]) => dw(k)))
  const sep = `${'-'.repeat(w1)}-+-${'-'.repeat(24)}`
  const out = [`${padR('项目', w1)} | 值`, sep]
  for (const [k, v] of rows) out.push(`${padR(k, w1)} | ${v}`)
  return out.join('\n')
}

/** 安全取值：任何 core 调用都不允许把命令打崩。 */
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

function bytesText(n) {
  const v = Number(n) || 0
  if (v < 1024) return `${v} B`
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`
  return `${(v / 1024 / 1024).toFixed(2)} MB`
}

/** 条目计数口径：项目约定每行必须以 "- " 开头才会被扫描。 */
function countEntries(text) {
  let n = 0
  for (const line of String(text).split('\n')) if (line.startsWith('- ')) n += 1
  return n
}

function fileStat(file) {
  const info = { path: file || '', exists: false, bytes: 0, entries: -1 }
  if (!file) return info
  try {
    const st = statSync(file)
    info.exists = true
    info.bytes = st.size
  } catch {
    return info
  }
  try {
    info.entries = countEntries(readFileSync(file, 'utf8'))
  } catch {
    info.entries = -1
  }
  return info
}

/** 四层真实路径：全部从 core 上取，取不到就留空而不是猜。 */
function layerPaths(core) {
  const p = (...seg) => call(() => core.p(...seg), '')
  const proj = call(() => core.projectDir(), '')
  return {
    L1: p('profile', 'profile.md'),
    L2: p('user', 'MEMORY.md'),
    L3: proj ? join(proj, 'project', 'MEMORY.md') : '',
    L4: call(() => core.journalPath(), ''),
  }
}

function layerRow(name, file) {
  const st = fileStat(file)
  if (!file) return [name, '路径不可解析']
  if (!st.exists) return [name, `缺失  (${st.path})`]
  const entries = st.entries < 0 ? '条目不可读' : `${st.entries} 条`
  return [name, `存在  ${bytesText(st.bytes)}  ${entries}  ${st.path}`]
}

function renderStatus(core) {
  const h = call(() => core.health(), {}) || {}
  const paths = layerPaths(core)
  const dataRoot = h.data_root ?? call(() => core.dataRoot, '') ?? ''

  const indexPath =
    dataRoot && existsSync(dataRoot) ? join(dataRoot, 'auto', 'index', 'memory.db') : ''
  const indexFile = fileStat(indexPath)

  const indexRows = h.index_rows ?? call(() => core.indexCount(), '不可读')
  const frozen =
    h.frozen === true || h.status === 'frozen'
      ? '冻结（写盘被封）'
      : h.status === 'read_only'
        ? '只读（写开关 write_enabled=false）'
        : h.status === 'ok'
          ? '可写'
          : '未知'

  const lines = [
    '【memory 状态】',
    table([
      ['数据根', dataRoot || '未知（core 未暴露 dataRoot）'],
      ['auto 根', h.root || call(() => core.root, '') || '未知'],
      ['项目域', h.domain_id || call(() => core.domainId, '') || '未知'],
      ['域模式', h.domain_mode ?? '未知'],
      ['冻结状态', frozen],
      ['冻结原因', h.frozen_reason || '无'],
      ['索引条目数', String(indexRows)],
      ['索引文件', indexFile.exists ? `${bytesText(indexFile.bytes)}  ${indexFile.path}` : '缺失'],
      ['索引代数', String(h.index_generation ?? call(() => core.generation(), '不可读'))],
      ['嵌入维度', String(h.vec_dim ?? '不可读')],
      ['日内调用', String(call(() => core.opsRecent(0)?.length, '不可读'))],
    ]),
    '',
    '【四层记忆文件】',
    table([
      layerRow('L1 全局画像', paths.L1),
      layerRow('L2 全局规则', paths.L2),
      layerRow('L3 项目约定', paths.L3),
      layerRow('L4 当日日志', paths.L4),
    ]),
  ]
  return ok(lines.join('\n'))
}

function renderSearch(core, words) {
  const query = words.join(' ').trim()
  if (!query) return fail('用法：/memory search <关键词>\n示例：/memory search 沙箱 ACL')

  let res
  try {
    res = core.retrieve({ query, limit: 8 })
  } catch (e) {
    return fail(`E_RETRIEVE: ${e?.message ?? e}`)
  }
  if (res && typeof res.then === 'function') {
    return fail('检索接口返回 Promise（异步），当前同步命令通道无法等待；请改用工具面 mem:search。')
  }

  const rows = Array.isArray(res?.rows) ? res.rows : []
  const mode = res?.mode ?? '未知'
  if (rows.length === 0) {
    return ok(
      [
        `【检索】${query}`,
        table([
          ['命中', '0 条'],
          ['模式', String(mode)],
          ['说明', '索引为空或全部低于阈值；正文改了记得先 /memory-reindex'],
        ]),
      ].join('\n'),
    )
  }

  const list = rows.map((r, i) => {
    const score = typeof r?.score === 'number' ? r.score.toFixed(3) : '-'
    const text = String(r?.text ?? r?.row?.text ?? '').replace(/\s+/g, ' ').slice(0, 88)
    return `${String(i + 1).padStart(2)}. [${score}] ${text}`
  })

  return ok([`【检索】${query}`, table([['命中', `${rows.length} 条`], ['模式', String(mode)]]), '', ...list].join('\n'))
}

function renderWrite(core, words) {
  const text = words.join(' ').trim()
  if (!text) return fail('用法：/memory write <要记住的一句话>')
  if (typeof core.captureUserStatement !== 'function') {
    return fail('当前 core 未提供 captureUserStatement，无法写入记忆。')
  }
  let res
  try {
    res = core.captureUserStatement({ text })
  } catch (e) {
    return fail(`E_WRITE: ${e?.message ?? e}`)
  }
  if (res && typeof res.then === 'function') {
    return fail('写入接口返回 Promise（异步），当前同步命令通道无法等待。')
  }
  if (res?.ok) {
    return ok(
      table([
        ['结果', '已写入'],
        ['层级', String(res.layer ?? '未知')],
        ['记忆 ID', String(res.mem_id ?? '未知')],
        ['正文', text.slice(0, 120)],
        ['提示', 'gray 观察态不参与召回，转正后再检索'],
      ]),
    )
  }
  return fail(
    table([
      ['结果', '未写入'],
      ['原因码', String(res?.code ?? 'unknown')],
      ['说明', String(res?.message ?? '被 capture 闸门拦下（长度/去重/日上限/非陈述句）')],
    ]),
  )
}

export function buildMemoryCommands({ core, cfg, log } = {}) {
  const cmd = {
    name: 'memory',
    description: 'memory 插件状态与检索：/memory [status|search <词>|write <文本>]',
    handler(invocation) {
      try {
        if (!core) return fail('memory core 未注入，命令不可用。')
        const words = parseArgs(invocation)
        const sub = (words[0] ?? 'status').toLowerCase()
        if (sub === 'status') return renderStatus(core)
        if (sub === 'search') return renderSearch(core, words.slice(1))
        if (sub === 'write') return renderWrite(core, words.slice(1))
        return fail(`未知子命令：${sub}\n用法：/memory [status|search <词>|write <文本>]`)
      } catch (e) {
        try {
          log?.error?.('[memory] command failed', e)
        } catch {}
        return fail(`E_INTERNAL: ${e?.message ?? e}`)
      }
    },
  }

  const reindex = {
    name: 'memory-reindex',
    description: '强制重建 memory 检索索引，输出耗时与条目数',
    handler(invocation) {
      const started = Date.now()
      try {
        if (!core) return fail('memory core 未注入，命令不可用。')
        if (typeof core.reindex !== 'function') return fail('当前 core 未提供 reindex()。')

        let res
        try {
          res = core.reindex()
        } catch (e) {
          return fail(`E_REINDEX: ${e?.message ?? e}`)
        }
        if (res && typeof res.then === 'function') {
          return fail('reindex 返回 Promise（异步），当前同步命令通道无法等待。')
        }

        const elapsed = Date.now() - started
        // 实测 reindex() 返回 { rows, generation }；旧版可能返回 undefined，兜底回查 indexCount。
        const rows = typeof res?.rows === 'number' ? res.rows : call(() => core.indexCount(), '不可读')
        const generation = res?.generation ?? call(() => core.generation(), '不可读')

        return ok(
          [
            '【重建索引】',
            table([
              ['耗时', `${elapsed} ms`],
              ['条目数', String(rows)],
              ['索引代数', String(generation)],
              ['结果', rows === 0 ? '0 条：正文可能为空，或四层文件都不存在' : '已重建'],
            ]),
          ].join('\n'),
        )
      } catch (e) {
        try {
          log?.error?.('[memory] reindex failed', e)
        } catch {}
        return fail(`E_INTERNAL: ${e?.message ?? e}`)
      }
    },
  }

  return [cmd, reindex]
}
