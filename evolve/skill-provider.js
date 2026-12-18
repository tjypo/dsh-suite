/**
 * evolve → 宿主技能目录（SkillProvider）
 *
 * 契约依据（实测）：`@deepseek-ai/dsh-feishu/src/skills.ts` 的 FeishuSkillProvider
 *   - `list(): Promise<SkillCandidate[]>`，Candidate = { name, description, invocation,
 *     provider, source, rank, locator, resourceBase? }
 *   - `get(): Promise<SkillDefinition>`，Definition = Candidate 去掉 rank/locator + content
 *   - `@deepseek-ai/dsh-skills` 的 `registerProvider((control) => provider)`，
 *     `control.invalidate()` 让宿主重新 list
 *
 * 只暴露「可用」技能：status==='green' && enabled && 正文哈希校验通过。
 * gray 是观察态（项目约定 gray_not_recalled），不进目录；哈希不符说明正文被改过，
 * 宁可不暴露也不给模型喂脏内容。
 */

/** 技能名只允许 [a-z0-9-]，否则宿主 isSkillName 会拒。 */
function toSkillName(raw, fallbackId) {
  const s = String(raw ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
  if (/^[a-z0-9][a-z0-9-]*$/.test(s)) return s
  const id = String(fallbackId ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
  return /^[a-z0-9][a-z0-9-]*$/.test(id) ? id : 'evolve-skill'
}

/** 打包技能的 rank（对齐 dshmarket 的 BUNDLED_SKILL_RANK = 600）。 */
const BUNDLED_SKILL_RANK = 600

/**
 * @param {object} o
 * @param {object} o.core  EvolveCore
 * @param {object} o.cfg   已 resolve 配置
 * @param {object} o.log   logger
 * @returns {(control: { invalidate?: Function }) => object} registerProvider 要的工厂
 */
export function createSkillProvider({ core, cfg, log }) {
  return (control) => {
    const invalidate = typeof control?.invalidate === 'function' ? control.invalidate : () => {}
    /** 本轮 list 选中的候选，get() 时据此取正文（宿主会先 list 再 get）。 */
    let listed = []

    const eligible = () => {
      let all = []
      try {
        all = core.listSkills?.() ?? []
      } catch (e) {
        log?.warn?.('[dsh-suite-evolve] 技能目录 listSkills 失败', e?.message)
        return []
      }
      return all.filter((s) => s.enabled !== false && String(s.status) === 'green')
    }

    return {
      name: 'evolve',

      async list() {
        const out = []
        listed = []
        for (const s of eligible()) {
          // 正文读取顺带做哈希校验：脏正文不暴露
          let loaded
          try {
            loaded = core.loadBody?.(s.skill_id)
          } catch (e) {
            log?.warn?.(`[dsh-suite-evolve] 技能 ${s.skill_id} 正文读取失败`, e?.message)
            continue
          }
          if (!loaded?.ok) {
            log?.warn?.(`[dsh-suite-evolve] 技能 ${s.skill_id} 未进目录：${loaded?.reason ?? 'unknown'}`)
            continue
          }
          const name = toSkillName(s.name, s.skill_id)
          const candidate = {
            name,
            description: String(s.trigger_desc || s.name || 'evolve 沉淀的技能').slice(0, 500),
            invocation: { modelInvocable: true, userInvocable: false },
            provider: 'evolve',
            source: 'bundled',
            rank: BUNDLED_SKILL_RANK,
            locator: String(s.skill_id),
          }
          listed.push({ candidate, body: loaded.body, skill: s })
          out.push(candidate)
        }
        return out
      },

      async get() {
        // 宿主无参调用时取第一个；有参则按 locator(=skill_id) 或 name 匹配
        const arg = arguments.length > 0 ? arguments[0] : undefined
        const key = typeof arg === 'string' ? arg : (arg?.locator ?? arg?.name ?? undefined)
        let hit
        if (key !== undefined && key !== null) {
          hit = listed.find((x) => x.candidate.locator === String(key) || x.candidate.name === String(key))
        }
        if (!hit) hit = listed[0]
        if (!hit) throw new Error('evolve: 没有可加载的技能')
        const { rank: _rank, locator: _locator, ...summary } = hit.candidate
        return { ...summary, content: String(hit.body ?? '') }
      },

      /** 注册表变更后让宿主重新 list（本插件写完技能时调用）。 */
      relist() {
        try { invalidate() } catch { /* 宿主未提供则不重列 */ }
      },
    }
  }
}

export default { createSkillProvider }
