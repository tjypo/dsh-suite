/**
 * 三插件注入段 order 的**唯一**分配表。
 *
 * 为什么要共享：宿主按 order **升序**拼接 context（见 `dsh/docs/subsystems/system-prompt.md:85`
 * "Contexts are joined in ascending order"）。三个插件若各自挑一个数字，相对顺序就是
 * 碰运气——本包先前正是如此（memory 6100/6200/6300、toolrouter 6400/6450、
 * evolve 6500/6600），结果**工具清单段排到了画像段之后**，直接违反 SPEC 的七段顺序。
 *
 * SPEC 七段顺序（工具路由 §7.1「不得调换」，记忆 §9.2 同源）：
 *   1 系统提示          宿主
 *   2 工具清单（按名排序） toolrouter   ← 本包唯一装配的段
 *   3 画像与全局规则     memory
 *   4 项目约定          memory
 *   5 检索注入          memory（evolve 的两个子块在此区域内追加，见下）
 *   6 对话窗口          宿主 / memory 口径
 *   7 最近若干轮原文      宿主 / memory 口径
 *
 * 本包三插件全部用 `ctx.systemPrompt.context()`，即第 2–5 段都在**同一个升序列表**里，
 * 所以我们能且必须控制的是这四段之间的相对顺序；第 1 段是宿主 section、
 * 第 6–7 段是宿主保留历史，都在我们的列表之外。
 *
 * 进化引擎 §8.1 注入位主形态（`before_retrieval`）：两个子块追加于**检索注入内容之前**、
 * 紧随项目约定段之后；降级一（`after_retrieval`）追加于检索注入内容**之后**。
 * 因此 skills/prefs 必须落在 `memory.project` 与 `memory.retrieved` **之间**，
 * 降级一时由 `evolve/ctx.js` 的 `place()` 在段内自行处理，不改 order。
 *
 * 目录兜底段（`toolrouter.catalog`）是 SPEC §6.6 第三级兜底的**独立例外段**，
 * 「临时附加于工具段之后」，故紧随工具段。
 *
 * 全部落在 6000–6900 区间：宿主已占 CONTEXT_ORDERS 100–210、SECTION_ORDERS -1000–10200，
 * 且 `getContextOrder()` 只认宿主白名单键名（未知键返回 undefined → 抛 TypeError），
 * 所以插件**必须**用自己的数值。
 */

/** 工具清单段（SPEC 七段之第 2 段）。 */
export const ORDER_TOOLS = 6100
/** 目录兜底段：独立例外段，紧随工具段。 */
export const ORDER_CATALOG = 6150
/** 画像与全局规则（第 3 段，稳定前缀块）。 */
export const ORDER_PROFILE = 6200
/** 项目约定（第 4 段，稳定前缀块）。 */
export const ORDER_PROJECT = 6300
/** 进化引擎技能索引子块（第 5 段区域内，检索注入内容之前）。 */
export const ORDER_SKILLS = 6400
/** 进化引擎偏好摘要子块（紧随技能索引子块）。 */
export const ORDER_PREFS = 6450
/** 检索注入（第 5 段，可变后段）。 */
export const ORDER_RETRIEVED = 6500

/** 三个插件的 ORDERS 汇总，便于一处核对与测试断言。 */
export const ORDERS = Object.freeze({
  toolrouter: Object.freeze({ tools: ORDER_TOOLS, catalog: ORDER_CATALOG }),
  memory: Object.freeze({ profile: ORDER_PROFILE, project: ORDER_PROJECT, retrieved: ORDER_RETRIEVED }),
  evolve: Object.freeze({ skills: ORDER_SKILLS, prefs: ORDER_PREFS }),
})
