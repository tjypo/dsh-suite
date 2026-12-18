// @local/dsh-suite · evolve 工具定义（只构造并返回普通对象数组，本文件不注册任何东西）
//
// 硬约束（docs/HOST-CONTRACTS.md §0/§1，实测取证，不许推测）：
//   ① 不得 import @deepseek-ai/dsh-tools —— 本仓未安装该包，一 import 必 MODULE_NOT_FOUND。
//   ② execute 必须 async 且**只返回 string**（宿主在 output.render 之前按 output.schema 校验）。
//   ③ parameters 用宿主自有的扁平写法：顶层是 name → 字段描述映射。
//   ④ 写类工具（evolve_absorb）在 console.writeEnabled / write_enabled 为 false 或 frozen 为 true 时
//      必须返回结构化错误串，绝不抛异常。
//   ⑤ 每个 execute 整体 try/catch，异常统一降级成 "E_INTERNAL: " + message。
//
// 真实 core 方法（evolve/core.js 逐行读过，不是猜的）：
//   · async score(text, opts={}) @595 → { candidates:[{skill_id,score,vec,rule_match,tier_bonus,demoted}],
//                                        filtered:[{skill_id,reason}], scanned:number }
//                                    opts 支持 { domainId }（不传则不过滤域）
//   · async putSkill(skill, body) @785 —— 第一参必须是**完整 skill 对象**（#normalizeSkill @291 归一），
//                                    skill_id 不会被补，调用方必须自己生成；返回归一后的 skill 副本
//   · nextSkillId() @572 → 'SK-0001' 形式；getSkill(id) @425；listSkills() @430；loadBody(id) @713
//   · rebuildIndex() @383；decisionLogFile() @1022；health() @1096

import { createHash } from 'node:crypto'

/** 冻结时的统一措辞（与 shared/audit.js 的 E_FROZEN 同口径）。 */
const E_FROZEN = 'E_FROZEN: 写通道已冻结（console.write_enabled=false）'

/** 渲染兜底：execute 已保证返回 string，这里只是不让非 string 把 render 打炸。 */
function toText(v) {
  return typeof v === 'string' ? v : JSON.stringify(v, null, 2)
}

function oneLine(s, n = 160) {
  const t = String(s ?? '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim()
  return t.length > n ? t.slice(0, n) + '…' : t
}

function isWriteEnabled(cfg) {
  const c = cfg?.console ?? {}
  const v = c.writeEnabled ?? c.write_enabled ?? cfg?.writeEnabled ?? cfg?.write_enabled
  return v === true
}

function isFrozen(core, cfg) {
  try {
    if (cfg?.console?.frozen === true || cfg?.frozen === true) return true
    if (typeof core?.isFrozen === 'function') return core.isFrozen() === true
    if (typeof core?.frozen === 'function') return core.frozen() === true
    if (core?.frozen === true) return true
  } catch {
    /* 冻结判定失败按未冻结处理：真正写盘那一步仍各有自己的 try/catch */
  }
  return false
}

/** trigger 的短哈希（8 位 hex），用在自生成 skill_id 里。 */
function shortHash(s) {
  try {
    return createHash('sha256').update(String(s ?? '')).digest('hex').slice(0, 8)
  } catch {
    return '00000000'
  }
}

/** 自生成 skill_id：'ev-' + base36 时间戳 + trigger 短哈希（不依赖 core 补 id）。 */
function genSkillId(trigger) {
  const ts = Date.now().toString(36)
  return `ev-${ts}-${shortHash(trigger)}`
}

export function buildEvolveTools({ core, cfg, log } = {}) {
  const c = core ?? {}
  const logger = log ?? { warn() {}, info() {}, error() {} }

  return [
    {
      name: 'evolve_recall',
      description: '按问题文本召回已沉淀的技能（向量 + 规则词面双路打分），返回候选技能与分数、以及未入选原因。',
      parameters: {
        text: { type: 'string', required: true, description: '问题或触发文本，必填' },
        limit: { type: 'integer', description: '返回条数上限，1–20，默认 5' },
      },
      output: {
        schema: { type: 'string' },
        render: (value) => (typeof value === 'string' ? value : JSON.stringify(value, null, 2)),
      },
      execute: async (args) => {
        try {
          const text = String(args?.text ?? '').trim()
          if (!text) return 'E_ARGS: text 不能为空'
          if (typeof c.score !== 'function') return 'E_INTERNAL: core.score 不可用'
          const rawLimit = Number(args?.limit ?? 5)
          const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.trunc(rawLimit), 1), 20) : 5

          // score 是 async；不传 domainId 则不过滤域（core 的既有契约）。
          const res = await c.score(text)
          const cands = Array.isArray(res?.candidates) ? res.candidates : []
          const filtered = Array.isArray(res?.filtered) ? res.filtered : []

          const items = cands.slice(0, limit).map((r) => {
            const card = typeof c.getSkill === 'function' ? c.getSkill(r?.skill_id) : null
            return {
              skill_id: String(r?.skill_id ?? ''),
              score: Math.round(Number(r?.score ?? 0) * 1e4) / 1e4,
              name: String(card?.name ?? ''),
              trigger: oneLine(card?.trigger_desc ?? '', 80),
              status: String(card?.status ?? ''),
            }
          })

          const head = [
            `evolve_recall: "${oneLine(text, 60)}"`,
            `候选 ${items.length} 条 / 参与打分 ${cands.length} 条 / 被过滤 ${filtered.length} 条（scanned=${Number(res?.scanned ?? 0)}）`,
          ]
          if (!items.length) {
            head.push('（无候选：技能需 status=active 且已重建向量索引才可能被召回，gray 技能一律不参与召回）')
          }
          const body = items.map(
            (it) => `- [${it.skill_id}] (${it.score}${it.status ? ' · ' + it.status : ''}) ${it.name || '(未命名)'}｜触发：${it.trigger}`,
          )
          const why = filtered
            .slice(0, 10)
            .map((f) => `- [${String(f?.skill_id ?? '')}] ${String(f?.reason ?? '')}`)
          return [...head, ...body, ...(why.length ? ['', '未入选：', ...why] : [])].join('\n')
        } catch (e) {
          return 'E_INTERNAL: ' + (e?.message ?? String(e))
        }
      },
    },

    {
      name: 'evolve_absorb',
      description: '把一段可复用做法沉淀成技能卡（status=gray 观察态，先不参与召回），正文写入 bodies 并重建技能索引。',
      parameters: {
        trigger: { type: 'string', required: true, description: '触发描述：什么问题/场景下该用这条技能，必填' },
        body: { type: 'string', required: true, description: '技能正文：做法步骤与判据，必填' },
      },
      output: {
        schema: { type: 'string' },
        render: (value) => (typeof value === 'string' ? value : JSON.stringify(value, null, 2)),
      },
      execute: async (args) => {
        try {
          // 硬要求：先过两道写闸门，失败只返回错误串，绝不抛。
          if (!isWriteEnabled(cfg) || isFrozen(c, cfg)) return E_FROZEN

          const trigger = String(args?.trigger ?? '').trim()
          const body = String(args?.body ?? '').trim()
          if (!trigger) return 'E_ARGS: trigger 不能为空'
          if (!body) return 'E_ARGS: body 不能为空'
          if (typeof c.putSkill !== 'function') return 'E_INTERNAL: core.putSkill 不可用'

          // skill_id 必须自己生成（core 的 #normalizeSkill 只做 String()，不会补号）。
          const skill_id = genSkillId(trigger)
          // putSkill 的第一参必须是完整 skill 对象；缺省字段 core 会归一，但这里显式给全。
          const skillObj = {
            skill_id,
            name: oneLine(trigger, 40),
            source: 'manual',
            domain_id: '',
            trigger_desc: trigger,
            pinned: false,
            enabled: true,
            risk_level: 0,
            status: 'gray', // 硬要求：观察态，先不参与召回
            use_count_30d: 0,
            hit_count_30d: 0,
            body_tokens: 0,
            demoted: 0,
            negative_count: 0,
          }

          const saved = await c.putSkill(skillObj, body)

          // 索引重建：putSkill 内部已写 skill 表一行，这里再兜一次全量重建，保证 vec 落库。
          let rebuild = null
          if (typeof c.rebuildIndex === 'function') {
            try {
              rebuild = await c.rebuildIndex()
            } catch (e) {
              logger.warn?.('[dsh-suite-evolve] rebuildIndex 失败（技能卡已落盘）', e?.message)
              rebuild = { error: String(e?.message ?? e) }
            }
          }
          return toText({
            ok: true,
            skill_id: String(saved?.skill_id ?? skill_id),
            status: String(saved?.status ?? 'gray'),
            hash: String(saved?.hash ?? ''),
            body_tokens: Number(saved?.body_tokens ?? 0),
            indexed: typeof c.indexHasSkill === 'function' ? c.indexHasSkill(skill_id) : null,
            rebuild: rebuild ?? null,
            note: 'gray 观察态：不参与召回，需转成 active 后才会被打分命中',
          })
        } catch (e) {
          return 'E_INTERNAL: ' + (e?.message ?? String(e))
        }
      },
    },
  ]
}

export default buildEvolveTools
