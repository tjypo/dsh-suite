/**
 * 宿主能力面对接层（lead 独占文件）
 *
 * 一个函数把「工具 / 命令 / 技能 / 设置 / 事件」五个面接进宿主，
 * 每个面独立 try/catch：任何一个面失败只禁用该面，绝不拖垮插件主链路。
 *
 * 契约依据：docs/HOST-CONTRACTS.md（实测，不许推测）
 *
 * 设计要点：整体 async。子模块用 `await import()` 而非 `.then()`，
 * 保证返回时 faces 计数与 errors 已终态 —— 否则验收脚本读到的永远是 0，
 * 又会造成「测试全绿但功能未知」的老问题。
 */

const TOOL_BUILDERS = {
  memory: 'buildMemoryTools',
  toolrouter: 'buildRouterTools',
  evolve: 'buildEvolveTools',
}

const CMD_BUILDERS = {
  memory: 'buildMemoryCommands',
  toolrouter: 'buildRouterCommands',
  evolve: 'buildEvolveCommands',
}

/**
 * @param {object} o
 * @param {object} o.ctx      宿主 ctx
 * @param {object} o.log      插件 logger
 * @param {string} o.plugin   'memory' | 'toolrouter' | 'evolve'
 * @param {object} o.core     对应插件 core
 * @param {object} o.cfg      已 resolve 的配置
 * @param {object} [o.api]    api 实例（部分命令要读）
 * @param {object} [o.schema] 该插件的 Config（Schemastery），用于设置面注册
 * @param {Function} [o.dispose] 注册清理器
 * @returns {Promise<{ faces: object, errors: string[] }>}
 */
export async function wireHostFaces({ ctx, log, plugin, core, cfg, api, schema, dispose }) {
  const faces = {
    tools: 0,
    commands: 0,
    skills: false,
    settings: false,
    hooks: false,
  }
  const errors = []
  const addDispose = typeof dispose === 'function' ? dispose : () => {}

  const fail = (label, e) => {
    const msg = `${label}: ${e?.message ?? e}`
    errors.push(msg)
    log?.warn?.(`[dsh-suite-${plugin}] ${msg}`)
  }

  // 软取服务：ctx.get 优先，其次直接属性（宿主两种写法都出现过）
  const service = (name) => {
    try {
      const viaGet = typeof ctx?.get === 'function' ? ctx.get(name) : undefined
      return viaGet ?? ctx?.[name]
    } catch {
      return ctx?.[name]
    }
  }

  // ── 1. 工具面 ─────────────────────────────────────────────────────────────
  {
    const svc = service('tools')
    if (!svc || typeof svc.register !== 'function') {
      errors.push('tools: 宿主未提供 tools 服务')
    } else if (!TOOL_BUILDERS[plugin]) {
      errors.push(`tools: 未知插件 ${plugin}`)
    } else {
      try {
        const mod = await import(`../${plugin}/tools.js`)
        const build = mod[TOOL_BUILDERS[plugin]] ?? mod.default?.[TOOL_BUILDERS[plugin]]
        if (typeof build !== 'function') {
          throw new Error(`tools.js 未导出 ${TOOL_BUILDERS[plugin]}`)
        }
        const defs = build({ core, cfg, log, api })
        if (!Array.isArray(defs)) throw new Error('build 返回的不是数组')
        for (const def of defs) {
          // 不传 guidance：本仓自有 systemPrompt 段，避免与宿主 tool: 段撞名重复注入
          const clean = { ...def }
          delete clean.guidance
          if (typeof ctx?.effect === 'function') ctx.effect(() => svc.register(clean))
          else svc.register(clean)
          faces.tools += 1
        }
        log?.info?.(`[dsh-suite-${plugin}] 工具面就绪 ${faces.tools} 个`)
      } catch (e) {
        fail('tools', e)
      }
    }
  }

  // ── 2. 命令面 ─────────────────────────────────────────────────────────────
  {
    const svc = service('commands')
    if (!svc || typeof svc.register !== 'function') {
      errors.push('commands: 宿主未提供 commands 服务')
    } else if (!CMD_BUILDERS[plugin]) {
      errors.push(`commands: 未知插件 ${plugin}`)
    } else {
      try {
        const mod = await import(`../${plugin}/commands.js`)
        const build = mod[CMD_BUILDERS[plugin]] ?? mod.default?.[CMD_BUILDERS[plugin]]
        if (typeof build !== 'function') {
          throw new Error(`commands.js 未导出 ${CMD_BUILDERS[plugin]}`)
        }
        const defs = build({ core, cfg, log, api })
        if (!Array.isArray(defs)) throw new Error('build 返回的不是数组')
        for (const def of defs) {
          try {
            svc.register(def)
            faces.commands += 1
          } catch (e) {
            errors.push(`commands(${def?.name}): ${e?.message ?? e}`)
          }
        }
        log?.info?.(`[dsh-suite-${plugin}] 命令面就绪 ${faces.commands} 个`)
      } catch (e) {
        fail('commands', e)
      }
    }
  }

  // ── 3. 技能面（仅 evolve）──────────────────────────────────────────────────
  if (plugin === 'evolve') {
    const svc = service('skills')
    if (!svc || typeof svc.registerProvider !== 'function') {
      errors.push('skills: 宿主未提供 skills 服务')
    } else {
      try {
        const mod = await import('../evolve/skill-provider.js')
        const make = mod.createSkillProvider
        if (typeof make !== 'function') throw new Error('skill-provider.js 未导出 createSkillProvider')
        const r = svc.registerProvider(make({ core, cfg, log }))
        if (typeof r === 'function') addDispose(r)
        faces.skills = true
        log?.info?.('[dsh-suite-evolve] 技能面就绪')
      } catch (e) {
        fail('skills', e)
      }
    }
  }

  // ── 4. 设置面（软取 settings，失败不写进顶层 inject）───────────────────────
  {
    if (!schema) {
      errors.push('settings: 未提供 Config schema')
    } else if (typeof ctx?.inject !== 'function') {
      errors.push('settings: 宿主未提供 ctx.inject')
    } else {
      try {
        ctx.inject(['settings'], (sctx) => {
          try {
            const scope = sctx.settings.register(plugin, schema, { base: cfg })
            faces.settings = true
            // watch 不保证存在，必须守卫
            if (typeof scope?.watch === 'function') {
              const d = scope.watch(() => {
                log?.info?.(`[dsh-suite-${plugin}] 设置已变更，下次会话生效`)
              })
              if (typeof d === 'function') addDispose(d)
            }
            return null
          } catch (e) {
            fail('settings(register)', e)
            return null
          }
        })
      } catch (e) {
        fail('settings', e)
      }
    }
  }

  // ── 5. 事件面 ─────────────────────────────────────────────────────────────
  {
    try {
      const mod = await import('./host-hooks.js')
      const install = mod.installHostHooks
      if (typeof install !== 'function') throw new Error('host-hooks.js 未导出 installHostHooks')
      const r = install({ ctx, log, plugin, core, cfg })
      if (typeof r?.dispose === 'function') addDispose(r.dispose)
      faces.hooks = true
      log?.info?.(`[dsh-suite-${plugin}] 事件面就绪`)
    } catch (e) {
      fail('hooks', e)
    }
  }

  if (errors.length) {
    log?.warn?.(`[dsh-suite-${plugin}] 能力面降级 ${errors.length} 项`, errors)
  }

  return { faces, errors }
}

export default { wireHostFaces }
