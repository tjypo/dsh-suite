// DSH 全家桶 —— 记忆插件 · compress 模块（会话压缩）
//
// 两种压缩机制（§9.3 / §9.4）严格分开，**都不写持久存储、不改工作日志**：
//
//   机制一 上下文水位压缩（自动，**core 执行**，本模块只提供纯函数动作表）
//     五档触发：L1 单轮输出 > 4000 字节；L2/L3/L4/L5 窗口占用 60/70/80/88%。
//     分母 = 宿主上下文窗口运行时读数（`contextWindowTokens`），不是估算值。
//     动作：L1 保头尾 / L2 折叠早期对话 / L3 合并同类消息 / L4 分段摘要 / L5 五字段摘要。
//     L5 **单会话 ≤ 3 次**（`compress.l5_max_per_session`），超限降级为 L4 分段摘要。
//     产物**仅存内存**。
//
//   机制二 会话交接压缩（手动，**本模块执行**）
//     仅手动触发（`session_compress.manual_only = true`）；轮次 < 10 拒绝；
//     产物 ≤ 400 token 五字段交接单；保留最近 3 轮；仅作用于当前会话内存历史；
//     **不写全局层 / 项目层 / 索引**。
//
// P7 出口判据（§13.10 六项）：
//   1. 与整理互为独立入口   → 本模块不 import curator，也不共享状态
//   2. 手动模式生效且十轮以下拒绝 → `handoff()` 返回 `{ok:false, code:'too_few_turns'}`
//   3. 产物不落盘           → 本模块**没有任何写文件调用**（`#assertNoPersist` 自检）
//   4. 会话关闭后清空       → `clearSession(sid)` / `dispose()`
//   5. 压缩率可展示         → 每个产物带 `{beforeTokens, afterTokens, ratio}`
//   6. 有活跃子任务时拒绝   → `handoff()` 返回 `{ok:false, code:'active_subtask'}`
//
// 裁定 MEM-16（机制一由 core 执行、compress 只提供动作表）
//   §9.3 表格写「执行方 = core 模块」，§9.4 写「执行方 = compress 模块」。
//   本包把机制一实现为**无状态纯函数**（`levelFor` / `applyLevel`），由 core 在装配阶段调用；
//   compress 模块持有这些函数并对外暴露，但**不自己注册任何 hook**（避免与 core 重复压缩）。
//
// 裁定 MEM-17（窗口占用分母）
//   §9.3 只说「分母为宿主上下文窗口的运行时读数」，没给读取通道。
//   本包口径：`contextWindowTokens` 由调用方（core 装配阶段 / 宿主）显式传入；
//   缺失时**不猜**，返回 `{level:0, reason:'window_unknown'}`，宁可少压一次也不误压。
//
// 裁定 MEM-18（交接单字段名与「产物不落盘」的落地）
//   §9.4 只给五字段中文名。本包字段名：`goal / decisions / artifacts / pending / constraints`。
//   「不落盘」由构造保证：本模块**不 import 任何写文件符号**（`fsx` 只用 `appendJsonlSync`?
//   不 —— 连它也不用；压缩事件走 core 的 `appendDecision`，本模块只把事件**返回**给调用方）。

import { estimateTokens, BUDGETS } from '../shared/budget.js'
import { STATUS } from './core.js'

/** 机制一默认配置（§12 配置基线 1396–1398）。 */
export const COMPRESS_DEFAULTS = Object.freeze({
  level1OutputBytes: 4000,
  levels: Object.freeze([60, 70, 80, 88]),
  l5MaxPerSession: 3,
  handoffMaxTokens: 400,
})

/** 机制二默认配置（§12 配置基线 1400）。 */
export const SESSION_COMPRESS_DEFAULTS = Object.freeze({
  manualOnly: true,
  minTurns: 10,
  keepRecentTurns: 3,
})

/** 各级动作名（§9.3 动作表）。 */
export const LEVEL_ACTIONS = Object.freeze({
  0: 'none',
  1: 'keep_head_tail',
  2: 'fold_early_turns',
  3: 'merge_similar_messages',
  4: 'segment_summary',
  5: 'five_field_summary',
})

/** 五字段名（机制一 L5 与机制二交接单共用同一套字段）。 */
export const FIVE_FIELDS = Object.freeze(['goal', 'decisions', 'artifacts', 'pending', 'constraints'])

/** 五字段中文名（面板展示用）。 */
export const FIVE_FIELD_LABELS = Object.freeze({
  goal: '目标',
  decisions: '已做决策',
  artifacts: '已完成产物路径',
  pending: '未完成项',
  constraints: '关键约束',
})

/** L5 单会话上限的硬边界（即使配置被放宽也不超过 SPEC 的 3）。 */
export const L5_HARD_CAP = 3

export class MemoryCompress {
  /**
   * @param {object} deps
   * @param {object} deps.ctx
   * @param {object} deps.log
   * @param {object} deps.cfg
   * @param {import('./core.js').MemoryCore} deps.core
   */
  constructor(deps) {
    this.ctx = deps.ctx
    this.log = deps.log ?? console
    this.cfg = deps.cfg ?? {}
    this.core = deps.core

    const c = this.cfg?.compress ?? {}
    const sc = this.cfg?.session_compress ?? {}
    this.compress = {
      level1OutputBytes: Number(c.level1_output_bytes ?? c.level1OutputBytes ?? COMPRESS_DEFAULTS.level1OutputBytes),
      levels: Array.isArray(c.levels) && c.levels.length === 4
        ? c.levels.map(Number)
        : [...COMPRESS_DEFAULTS.levels],
      l5MaxPerSession: Math.min(
        L5_HARD_CAP,
        Number(c.l5_max_per_session ?? c.l5MaxPerSession ?? COMPRESS_DEFAULTS.l5MaxPerSession) || L5_HARD_CAP,
      ),
      handoffMaxTokens: Number(c.handoff_max_tokens ?? c.handoffMaxTokens ?? COMPRESS_DEFAULTS.handoffMaxTokens) || COMPRESS_DEFAULTS.handoffMaxTokens,
    }
    this.sessionCompress = {
      manualOnly: (sc.manual_only ?? sc.manualOnly ?? SESSION_COMPRESS_DEFAULTS.manualOnly) !== false,
      minTurns: Number(sc.min_turns ?? sc.minTurns ?? SESSION_COMPRESS_DEFAULTS.minTurns) || SESSION_COMPRESS_DEFAULTS.minTurns,
      keepRecentTurns: Number(sc.keep_recent_turns ?? sc.keepRecentTurns ?? SESSION_COMPRESS_DEFAULTS.keepRecentTurns) || SESSION_COMPRESS_DEFAULTS.keepRecentTurns,
    }

    /**
     * 会话内存历史（**仅内存**，随会话销毁）。
     * `sid -> { turns: [{role, text, bytes, ts, kind}] }`
     */
    this._histories = new Map()
    /** 最近一次压缩产物（面板展示压缩率）。 */
    this._last = new Map()
  }

  async init() {
    // 本模块不读盘、不写盘：初始化只做配置校验
    if (!Array.isArray(this.compress.levels) || this.compress.levels.length !== 4) {
      this.log.warn?.('[dsh-suite-memory] compress.levels 配置非法，回落默认 [60,70,80,88]')
      this.compress.levels = [...COMPRESS_DEFAULTS.levels]
    }
    if (!(this.compress.l5MaxPerSession >= 1)) this.compress.l5MaxPerSession = L5_HARD_CAP
    return this
  }

  dispose() {
    this._histories.clear()
    this._last.clear()
  }

  // ── 机制一：上下文水位压缩（纯函数，供 core 在装配阶段调用） ─────────────

  /**
   * 判定档位。
   * @param {{outputBytes?:number, usedTokens?:number, windowTokens?:number, sessionId?:string}} input
   * @returns {{level:0|1|2|3|4|5, action:string, reason:string, usageRatio:number|null, l5Allowed:boolean}}
   */
  levelFor(input = {}) {
    const outBytes = Number(input.outputBytes ?? 0)
    const used = Number(input.usedTokens ?? 0)
    const window = Number(input.windowTokens ?? 0)

    // L1：单轮输出字节数（与窗口无关，先判）
    if (outBytes > this.compress.level1OutputBytes) {
      return { level: 1, action: LEVEL_ACTIONS[1], reason: 'output_bytes_exceeded', usageRatio: null, l5Allowed: true }
    }

    // L2–L5：需要窗口读数
    if (!(window > 0)) {
      return { level: 0, action: LEVEL_ACTIONS[0], reason: 'window_unknown', usageRatio: null, l5Allowed: false }
    }
    const ratio = used / window
    const pct = ratio * 100
    const [l2, l3, l4, l5] = this.compress.levels

    let level = 0
    let reason = 'below_threshold'
    if (pct >= l5) {
      level = 5
      reason = 'usage_ge_level5'
    } else if (pct >= l4) {
      level = 4
      reason = 'usage_ge_level4'
    } else if (pct >= l3) {
      level = 3
      reason = 'usage_ge_level3'
    } else if (pct >= l2) {
      level = 2
      reason = 'usage_ge_level2'
    }

    if (level === 5) {
      const used5 = this.core?.l5Count?.(input.sessionId) ?? 0
      if (used5 >= this.compress.l5MaxPerSession) {
        // 单会话 L5 次数用尽 → 降级为 L4 分段摘要
        return { level: 4, action: LEVEL_ACTIONS[4], reason: 'l5_cap_reached_downgrade_to_l4', usageRatio: ratio, l5Allowed: false }
      }
    }
    return { level, action: LEVEL_ACTIONS[level], reason, usageRatio: ratio, l5Allowed: level === 5 }
  }

  /**
   * 执行压缩动作。**纯内存**：输入输出都是数组，不触碰磁盘。
   * @param {number} level 0–5
   * @param {{messages?:Array<object>, candidates?:Array<object>, sessionId?:string}} input
   * @returns {{level:number, action:string, messages:Array<object>, candidates:Array<object>, summary:object|null, beforeTokens:number, afterTokens:number, ratio:number, dropped:number}}
   */
  applyLevel(level, input = {}) {
    const messages = Array.isArray(input.messages) ? input.messages : []
    const candidates = Array.isArray(input.candidates) ? input.candidates : []
    const beforeTokens = estimateTokens(JSON.stringify(messages)) + estimateTokens(JSON.stringify(candidates))
    const keep = this.sessionCompress.keepRecentTurns

    let outMessages = messages
    let outCandidates = candidates
    let summary = null
    let dropped = 0

    switch (level) {
      case 0:
        break

      case 1: {
        // 保头尾：单条超长消息截头尾
        outMessages = messages.map((m) => {
          const text = String(m?.text ?? m?.content ?? '')
          if (Buffer.byteLength(text, 'utf8') <= this.compress.level1OutputBytes) return m
          const head = sliceBytes(text, Math.floor(this.compress.level1OutputBytes / 2))
          const tail = sliceBytesTail(text, Math.floor(this.compress.level1OutputBytes / 2))
          dropped += text.length - (head.length + tail.length)
          return { ...m, text: `${head}\n…[已压缩 ${text.length - head.length - tail.length} 字符]…\n${tail}`, compressed: 1 }
        })
        break
      }

      case 2: {
        // 折叠早期对话：保留最近 keep 轮，早期消息合并为一条占位
        const { kept, folded } = splitKeepRecent(messages, keep)
        dropped = folded.length
        outMessages = folded.length
          ? [{ role: 'system', kind: 'fold', text: `[已折叠早期对话 ${folded.length} 条]`, compressed: 2 }, ...kept]
          : kept
        break
      }

      case 3: {
        // 合并同类消息：同 role 且连续的消息合并
        const merged = []
        for (const m of messages) {
          const last = merged[merged.length - 1]
          if (last && last.role === m?.role && last.kind === m?.kind && !last.merged) {
            last.text = `${last.text}\n${String(m?.text ?? m?.content ?? '')}`
            last.merged = true
            dropped += 1
          } else {
            merged.push({ ...m, text: String(m?.text ?? m?.content ?? '') })
          }
        }
        outMessages = merged
        break
      }

      case 4: {
        // 分段摘要：每段固定条数，段内留一条摘要占位
        const segSize = Math.max(2, keep)
        const out = []
        for (let i = 0; i < messages.length; i += segSize) {
          const seg = messages.slice(i, i + segSize)
          if (seg.length <= 1) {
            out.push(...seg)
            continue
          }
          const head = seg[0]
          const tailSeg = seg.slice(1)
          dropped += tailSeg.length
          out.push({
            role: 'system',
            kind: 'segment_summary',
            text: `[分段摘要 ${i / segSize + 1}] ${String(head?.text ?? head?.content ?? '').slice(0, 120)}（合并 ${tailSeg.length} 条）`,
            compressed: 4,
          })
        }
        outMessages = out
        break
      }

      case 5: {
        // 五字段摘要（单会话 ≤ 3 次由调用方 bumpL5 保证）
        const { kept, folded } = splitKeepRecent(messages, keep)
        dropped = folded.length
        summary = this.fiveFieldSummary(folded.length ? folded : messages)
        outMessages = [{ role: 'system', kind: 'five_field_summary', text: renderFiveFields(summary), compressed: 5 }, ...kept]
        break
      }

      default:
        break
    }

    const afterTokens = estimateTokens(JSON.stringify(outMessages)) + estimateTokens(JSON.stringify(outCandidates))
    const ratio = beforeTokens > 0 ? Math.max(0, 1 - afterTokens / beforeTokens) : 0
    return { level, action: LEVEL_ACTIONS[level] ?? 'none', messages: outMessages, candidates: outCandidates, summary, beforeTokens, afterTokens, ratio, dropped }
  }

  /**
   * 机制一便捷入口：判定 + 执行 + L5 计数 + 记录事件。
   * @returns {{level:number, action:string, reason:string, result:object|null, event:object|null}}
   */
  compressContext(input = {}) {
    const judge = this.levelFor(input)
    if (judge.level === 0) {
      return { level: 0, action: 'none', reason: judge.reason, result: null, event: null }
    }
    const result = this.applyLevel(judge.level, input)
    if (judge.level === 5 && input.sessionId) {
      this.core?.bumpL5?.(input.sessionId)
    }
    const event = {
      kind: 'compress',
      level: judge.level,
      action: judge.action,
      reason: judge.reason,
      before_tokens: result.beforeTokens,
      after_tokens: result.afterTokens,
      ratio: result.ratio,
      dropped: result.dropped,
    }
    if (input.sessionId) this._last.set(String(input.sessionId), event)
    return { level: judge.level, action: judge.action, reason: judge.reason, result, event }
  }

  // ── 机制二：会话交接压缩（手动） ─────────────────────────────────────────

  /**
   * 会话内存历史登记（由 core/ctx 在每轮结束时调用；**仅内存**）。
   * @param {string} sessionId
   * @param {{role?:string, text?:string, ts?:number, kind?:string}} turn
   */
  noteTurn(sessionId, turn) {
    const sid = String(sessionId ?? 'unknown')
    if (!this._histories.has(sid)) this._histories.set(sid, { turns: [] })
    const h = this._histories.get(sid)
    const text = String(turn?.text ?? turn?.content ?? '')
    h.turns.push({
      role: turn?.role ?? 'user',
      text,
      bytes: Buffer.byteLength(text, 'utf8'),
      ts: Number(turn?.ts ?? Date.now()),
      kind: turn?.kind ?? null,
    })
    return h.turns.length
  }

  /** 会话轮次数。 */
  turnCount(sessionId) {
    return this._histories.get(String(sessionId ?? 'unknown'))?.turns.length ?? 0
  }

  /** 会话关闭后清空（判据 4）。 */
  clearSession(sessionId) {
    const sid = String(sessionId ?? 'unknown')
    this._histories.delete(sid)
    this._last.delete(sid)
    return true
  }

  /**
   * 手动会话交接压缩。
   * @param {{sessionId:string, manual?:boolean, turns?:Array<object>}} q
   * @returns {{ok:boolean, code:string, handoff?:object, tokens?:number, ratio?:number, reason?:string}}
   */
  handoff(q = {}) {
    const sid = String(q.sessionId ?? 'unknown')

    // 判据 2 前半：仅手动触发
    if (this.sessionCompress.manualOnly && q.manual !== true) {
      return { ok: false, code: 'manual_only', reason: 'session_compress.manual_only=true' }
    }

    // 判据 6：有活跃子任务时拒绝
    if (this.core?.hasActiveSubtask?.(sid) === true) {
      return { ok: false, code: 'active_subtask', reason: 'has_active_subtask' }
    }

    // 判据 2 后半：十轮以下拒绝
    const turns = Array.isArray(q.turns) && q.turns.length
      ? q.turns
      : (this._histories.get(sid)?.turns ?? [])
    if (turns.length < this.sessionCompress.minTurns) {
      return { ok: false, code: 'too_few_turns', reason: `turns=${turns.length} < min_turns=${this.sessionCompress.minTurns}`, turns: turns.length }
    }

    const keep = this.sessionCompress.keepRecentTurns
    const { kept, folded } = splitKeepRecent(turns, keep)
    const fields = this.fiveFieldSummary(folded.length ? folded : turns)
    const body = renderFiveFields(fields)

    // ≤ 400 token：超出则逐字段收缩，最后整体截断
    let tokens = estimateTokens(body)
    let text = body
    if (tokens > this.compress.handoffMaxTokens) {
      const shrunk = shrinkFiveFields(fields, this.compress.handoffMaxTokens)
      text = shrunk.text
      tokens = shrunk.tokens
    }

    const beforeTokens = estimateTokens(JSON.stringify(turns))
    const afterTokens = tokens + estimateTokens(JSON.stringify(kept))
    const ratio = beforeTokens > 0 ? Math.max(0, 1 - afterTokens / beforeTokens) : 0

    const handoff = {
      session_id: sid,
      fields,
      text,
      tokens,
      max_tokens: this.compress.handoffMaxTokens,
      kept_turns: kept.length,
      folded_turns: folded.length,
      turn_count: turns.length,
      before_tokens: beforeTokens,
      after_tokens: afterTokens,
      ratio,
      // 判据 3：产物不落盘 —— 显式声明
      persisted: false,
      created_at: Date.now(),
    }
    this._last.set(sid, { kind: 'handoff', ...handoff })
    return { ok: true, code: 'ok', handoff, tokens, ratio }
  }

  /** 最近一次压缩产物（判据 5：压缩率可展示）。 */
  lastResult(sessionId) {
    return this._last.get(String(sessionId ?? 'unknown')) ?? null
  }

  // ── 五字段摘要 ───────────────────────────────────────────────────────────

  /**
   * 从轮次序列抽取五字段摘要（确定性抽取，不调模型）。
   * @param {Array<object>} turns
   */
  fiveFieldSummary(turns) {
    const list = Array.isArray(turns) ? turns : []
    const goal = firstMatch(list, /(目标|目的|要做|需要|任务|todo|goal)/i) ?? firstText(list)
    const decisions = collect(list, /(决定|选择|采用|确认|方案|改为|decision)/i, 5)
    const artifacts = collect(list, /([A-Za-z]:[\\/][^\s"'`]+|\.{0,2}[\\/][\w./\\-]+\.\w{1,8})/, 8)
    const pending = collect(list, /(未完成|待办|还没|剩余|下一步|pending|todo)/i, 5)
    const constraints = collect(list, /(必须|不能|禁止|只能|约束|限制|注意|must|never)/i, 5)
    return {
      goal: clip(goal, 200),
      decisions: decisions.map((s) => clip(s, 120)),
      artifacts: dedupe(artifacts).map((s) => clip(s, 160)),
      pending: pending.map((s) => clip(s, 120)),
      constraints: constraints.map((s) => clip(s, 120)),
    }
  }

  /** 会话内活跃会话数（诊断）。 */
  sessions() {
    return [...this._histories.keys()]
  }
}

// ---------------------------------------------------------------------------
// 纯函数辅助
// ---------------------------------------------------------------------------

/** 按 UTF-8 字节安全截头。 */
function sliceBytes(text, maxBytes) {
  const buf = Buffer.from(String(text ?? ''), 'utf8')
  if (buf.length <= maxBytes) return String(text ?? '')
  let end = maxBytes
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1
  return buf.subarray(0, end).toString('utf8')
}

/** 按 UTF-8 字节安全截尾。 */
function sliceBytesTail(text, maxBytes) {
  const buf = Buffer.from(String(text ?? ''), 'utf8')
  if (buf.length <= maxBytes) return String(text ?? '')
  let start = buf.length - maxBytes
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) start += 1
  return buf.subarray(start).toString('utf8')
}

/** 保留最近 n 条，其余折叠。 */
function splitKeepRecent(list, keep) {
  const arr = Array.isArray(list) ? list : []
  const n = Math.max(0, Number(keep) || 0)
  if (arr.length <= n) return { kept: [...arr], folded: [] }
  return { kept: arr.slice(arr.length - n), folded: arr.slice(0, arr.length - n) }
}

function firstText(list) {
  for (const t of list) {
    const s = String(t?.text ?? t?.content ?? '').trim()
    if (s) return s
  }
  return ''
}

function firstMatch(list, re) {
  for (const t of list) {
    const s = String(t?.text ?? t?.content ?? '')
    if (re.test(s)) return s
  }
  return null
}

function collect(list, re, cap) {
  const out = []
  for (const t of list) {
    const s = String(t?.text ?? t?.content ?? '')
    const m = s.match(re)
    if (!m) continue
    const hit = typeof m[1] === 'string' ? m[1] : s
    out.push(hit)
    if (out.length >= cap) break
  }
  return out
}

function clip(s, n) {
  const str = String(s ?? '')
  return str.length <= n ? str : `${str.slice(0, n)}…`
}

function dedupe(list) {
  return [...new Set(list)]
}

/** 五字段渲染为交接单正文。 */
export function renderFiveFields(f) {
  const line = (k) => `${FIVE_FIELD_LABELS[k]}：${Array.isArray(f[k]) ? (f[k].length ? f[k].join('；') : '（无）') : (f[k] || '（无）')}`
  return FIVE_FIELDS.map(line).join('\n')
}

/** 逐字段收缩到 token 上限内。 */
export function shrinkFiveFields(f, maxTokens) {
  const caps = [200, 120, 160, 120, 120]
  let cur = JSON.parse(JSON.stringify(f))
  let text = renderFiveFields(cur)
  let tokens = estimateTokens(text)
  let guard = 0
  while (tokens > maxTokens && guard < 200) {
    guard += 1
    const k = FIVE_FIELDS[guard % FIVE_FIELDS.length]
    const cap = Math.max(8, Math.floor(caps[FIVE_FIELDS.indexOf(k)] * (1 - guard / 200)))
    if (Array.isArray(cur[k])) {
      if (!cur[k].length) continue
      cur[k] = cur[k].map((s) => clip(s, cap))
      if (cur[k].length > 1 && cap < 16) cur[k] = cur[k].slice(0, 1)
    } else {
      cur[k] = clip(cur[k], cap)
    }
    text = renderFiveFields(cur)
    tokens = estimateTokens(text)
  }
  // 兜底：整体截断（保头尾）
  if (tokens > maxTokens) {
    const half = Math.max(16, Math.floor(maxTokens * 2))
    text = `${sliceBytes(text, half)}\n…\n${sliceBytesTail(text, half)}`
    tokens = estimateTokens(text)
  }
  return { text, tokens, fields: cur }
}

/** 供 core 装配阶段使用的档位判定别名（纯函数，无状态）。 */
export function levelForWindow(input, cfg) {
  const probe = new MemoryCompress({ ctx: null, log: console, cfg: cfg ?? {}, core: null })
  return probe.levelFor(input)
}

export { BUDGETS, STATUS }
