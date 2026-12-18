// @local/dsh-suite · memory 工具定义（只构造并返回普通对象数组，本文件不注册任何东西）
//
// 硬约束（docs/HOST-CONTRACTS.md §0/§1，实测取证，不许推测）：
//   ① 不得 import @deepseek-ai/dsh-tools —— 本仓未安装该包，一 import 必 MODULE_NOT_FOUND；
//      工具一律手写普通对象。
//   ② execute 必须 async 且**只返回 string**：宿主在 output.render 之前按 output.schema 校验，
//      返回对象/数组/undefined/null 会让工具整体失败。
//   ③ parameters 用宿主自有的扁平写法：顶层是 name → 字段描述映射，
//      不是 { type:'object', properties:{...} }。
//   ④ 写类工具在 console.writeEnabled=false 或 frozen 为真时返回 E_FROZEN 错误串，绝不抛。
//   ⑤ 每个 execute 整体 try/catch，异常统一降级成 "E_INTERNAL: " + message。
//
// 真实签名（memory/core.js、memory/api.js 逐行读过，不是猜的）：
//   · core.retrieve(req) @857 同步，req={query,limit,includeCrossDomain?,turnId?}
//       → { rows:[{id,score,text,row,parts}], filtered:[], budget:{used,cap}, mode }
//   · core.reindex() @1081 同步，无参 → { rows, generation }
//   · api.apply(a, c={}) @616 async  ★唯一合法写入口★
//       a = { action, target, content?, confirmLevel, layer?, opId?, expectedHash?, sessionId? }
//       confirmLevel 必填门槛（api.js:627-629 given<need → E_CONFIRM）：
//         edit/split/mark_observe/unmark_observe/deprecate/restore/protect = 1
//         delete/quarantine/merge/batch/arbitrate/promote = 2
//       content 是纯正文：api.buildContent(:1130) 自己包成
//         `- [时间] #scope:x 正文 #src:turn-N`，调用方不要加 "- " 前缀、不要加 #scope。
//       返回 { op_id, action, target, file, hash, prev_hash, bytes, confirm_level_needed }
//   · api 上没有 append/appendEntry —— 不要再走那条路，也不要自己写 fs。
//   · core.isFrozen() @291 同步 → wc.frozen === true；api.wc.frozen 是布尔。

/** 冻结时的统一措辞（与 shared/errors.js 的 E_FROZEN 同口径）。 */
const E_FROZEN = 'E_FROZEN: 写通道已冻结（console.write_enabled=false）'

const LAYER_SET = new Set(['L1', 'L2', 'L3', 'L4'])
/** confirmLevel 需取 2 的动作（memory/api.js CONFIRM_MATRIX @45）。 */
const NEED2 = new Set(['delete', 'quarantine', 'merge', 'batch', 'arbitrate', 'promote'])
/** 已知可安全转成字符串返回的宿主业务错误码（shared/errors.js 已登记，不新增码）。 */
const SAFE_CODES = new Set([
  'E_FROZEN', 'E_CONFIRM', 'E_SCHEMA', 'E_NOT_FOUND', 'E_PERM',
  'E_FILE_CHANGED', 'E_LOCKED', 'E_DISABLED', 'E_BACKUP_FAIL',
])

/** 渲染兜底：execute 已保证返回 string，这里只是不让非 string 把 render 打炸。 */
function toText(v) {
  return typeof v === 'string' ? v : JSON.stringify(v, null, 2)
}

function isWriteEnabled(cfg) {
  const c = cfg?.console ?? {}
  const v = c.writeEnabled ?? c.write_enabled ?? cfg?.writeEnabled ?? cfg?.write_enabled
  return v === true
}

function isFrozen(core, cfg, api) {
  try {
    if (cfg?.console?.frozen === true || cfg?.frozen === true) return true
    if (api?.wc?.frozen === true) return true // WriteChannel.frozen（memory/index.js:183 setFrozen）
    if (typeof api?.frozen === 'function' && api.frozen() === true) return true
    if (typeof core?.isFrozen === 'function') return core.isFrozen() === true // memory/core.js:291
    if (typeof core?.frozen === 'function') return core.frozen() === true // 注入式取值器
    if (core?.frozen === true) return true
  } catch {
    /* 冻结判定失败按未冻结处理：api.apply 内部 WriteChannel 还有自己的冻结闸门 */
  }
  return false
}

/** layers 入参：'L1,L3' / 'L1 L3' / 'l1' 都吃，未知层忽略；空 → null（全部层）。 */
function parseLayers(v) {
  const raw = String(v ?? '').trim()
  if (!raw) return null
  const out = new Set()
  for (const t of raw.split(/[\s,;|/]+/)) {
    const L = t.trim().toUpperCase()
    if (LAYER_SET.has(L)) out.add(L)
  }
  return out.size ? out : null
}

/** 单行化 + 截断，保证表格一行一条。 */
function oneLine(s, n = 160) {
  const t = String(s ?? '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim()
  return t.length > n ? t.slice(0, n) + '…' : t
}

export function buildMemoryTools({ core, cfg, log, api } = {}) {
  const c = core ?? {}
  const a = api ?? c?.api ?? {}
  const logger = log ?? { warn() {}, info() {}, error() {} }

  return [
    {
      name: 'memory_search',
      description: '检索四层记忆（L1 全局画像 / L2 全局规则 / L3 项目约定 / L4 工作日志），返回按相关度排序的条目清单。',
      parameters: {
        query: { type: 'string', required: true, description: '检索词（自然语言或关键词），必填' },
        layers: { type: 'string', description: '只保留指定层，逗号分隔，如 "L1,L3"；留空表示全部层' },
        limit: { type: 'integer', description: '返回条数上限，1–50，默认 10' },
      },
      output: {
        schema: { type: 'string' },
        render: (value) => (typeof value === 'string' ? value : JSON.stringify(value, null, 2)),
      },
      execute: async (args) => {
        try {
          const query = String(args?.query ?? '').trim()
          if (!query) return 'E_ARGS: query 不能为空'
          if (typeof c.retrieve !== 'function') return 'E_INTERNAL: core.retrieve 不可用'
          const rawLimit = Number(args?.limit ?? 10)
          const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.trunc(rawLimit), 1), 50) : 10
          const want = parseLayers(args?.layers)

          // retrieve 是同步方法；await 一个非 Promise 值同样安全，兼容将来改成 async。
          const res = await c.retrieve({ query, limit })
          const rows = Array.isArray(res?.rows) ? res.rows : []
          const items = []
          for (const r of rows) {
            const row = r?.row ?? {}
            const layer = String(row?.layer ?? '')
            if (want && !want.has(layer)) continue
            items.push({
              id: String(r?.id ?? row?.mem_id ?? ''),
              layer,
              score: Math.round(Number(r?.score ?? 0) * 1e4) / 1e4,
              text: oneLine(row?.text ?? r?.text ?? '', 160),
            })
            if (items.length >= limit) break
          }

          // 人类可读表格（每行 `- [mem_id] 文本摘要`），不要 JSON.stringify 整个对象。
          const head = [
            `memory_search: "${query}"`,
            `命中 ${items.length} 条 / 候选 ${rows.length} 条（mode=${String(res?.mode ?? '')}，` +
              `filtered=${Array.isArray(res?.filtered) ? res.filtered.length : 0}，` +
              `budget=${Number(res?.budget?.used ?? 0)}/${Number(res?.budget?.cap ?? 0)}，` +
              `layers=${want ? [...want].join(',') : 'all'}）`,
          ]
          if (!items.length) {
            head.push('（无命中：索引是派生数据，改过正文文件请先跑 memory_reindex）')
          }
          const body = items.map(
            (it) => `- [${it.id || it.layer}] (${it.layer || '?'} · ${it.score}) ${it.text}`,
          )
          return [...head, ...body].join('\n')
        } catch (e) {
          return 'E_INTERNAL: ' + (e?.message ?? String(e))
        }
      },
    },

    {
      name: 'memory_write',
      description: '经 api.apply 对记忆条目做受控写入（edit/protect/deprecate/restore 等）。content 由 api 自动包装，不要传 "- " 前缀或 #scope；写开关关闭或冻结时返回 E_FROZEN。',
      parameters: {
        target: { type: 'string', required: true, description: 'mem_id 或数据根内的相对路径（含 / 或 \\ 时按路径处理）' },
        text: { type: 'string', required: true, description: '条目纯正文；不要带 "- " 前缀，也不要带 #scope（api 内部自动包装）。留空表示沿用原正文，适合 protect/deprecate/restore' },
        action: { type: 'string', description: '动作，默认 edit；支持 edit/protect/deprecate/restore/mark_observe/unmark_observe/delete/quarantine/merge/batch/arbitrate/promote' },
        confirmLevel: { type: 'integer', description: '审批档位；默认按 action 自动取 1 或 2（delete/quarantine/merge/batch/arbitrate/promote 取 2）' },
      },
      output: {
        schema: { type: 'string' },
        render: (value) => (typeof value === 'string' ? value : JSON.stringify(value, null, 2)),
      },
      execute: async (args) => {
        try {
          // ① 写闸门：写开关必须显式为 true；冻结探测函数 / api.wc.frozen 任一为真即 E_FROZEN。
          if (!isWriteEnabled(cfg) || isFrozen(c, cfg, a)) return E_FROZEN

          const target = String(args?.target ?? args?.id ?? '').trim()
          if (!target) return 'E_SCHEMA: 需要 target（mem_id 或数据根内相对路径）'
          if (typeof a.apply !== 'function') return 'E_SCHEMA: api.apply 不可用（写通道未注入）'

          const action = String(args?.action ?? 'edit').trim() || 'edit'
          const rawLevel = Number(args?.confirmLevel)
          const confirmLevel = Number.isFinite(rawLevel) ? rawLevel : (NEED2.has(action) ? 2 : 1)
          // content 只传纯正文；api.buildContent(memory/api.js:1130) 自己包 "- [时间] #scope:x ... #src:turn-N"。
          const res = await a.apply({ action, target, content: String(args?.text ?? ''), confirmLevel })

          return [
            '已写入',
            `- 操作号：${res?.op_id ?? '-'}`,
            `- 文件：${res?.file ?? res?.l2_file ?? '-'}`,
            `- 动作：${res?.action ?? action}`,
            `- 新哈希：${res?.hash ?? '-'}`,
          ].join('\n')
        } catch (e) {
          const code = String(e?.code ?? '')
          if (code === 'E_FROZEN') return E_FROZEN
          if (SAFE_CODES.has(code)) {
            const detail = e?.details ? ` ${JSON.stringify(e.details)}` : ''
            return `${code}: ${String(e?.message ?? '')}${detail}`
          }
          return 'E_INTERNAL: ' + (e?.message ?? String(e))
        }
      },
    },

    {
      name: 'memory_reindex',
      description: '重建记忆检索索引（正文文件是真相源，索引是派生数据；改完正文必须重建，否则召回为空）。',
      parameters: {},
      deferLoading: true,
      output: {
        schema: { type: 'string' },
        render: (value) => (typeof value === 'string' ? value : JSON.stringify(value, null, 2)),
      },
      execute: async () => {
        try {
          if (typeof c.reindex !== 'function') return 'E_INTERNAL: core.reindex 不可用'
          // reindex() 同步且内部已 try/catch（memory/core.js:1081-1186），失败也返回 {rows:0,...}。
          const res = await c.reindex()
          const rows = Number(res?.rows ?? 0)
          const generation = Number(res?.generation ?? 0)
          const indexRows = typeof c.indexCount === 'function' ? Number(c.indexCount() ?? 0) : null
          return toText({
            ok: true,
            rows,
            generation,
            index_rows: indexRows,
            note: rows > 0 ? '索引已重建' : '重建返回 0 行（正文可能为空，或索引暂不可写）',
          })
        } catch (e) {
          return 'E_INTERNAL: ' + (e?.message ?? String(e))
        }
      },
    },
  ]
}

export default buildMemoryTools
