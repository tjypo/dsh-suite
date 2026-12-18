/**
 * 极简 JSON Schema 校验器（不引依赖，覆盖 config.schema.json 用到的子集）。
 *
 * 支持：type / required / properties / additionalProperties / enum / oneOf / anyOf /
 *       items / minimum / maximum / minLength / pattern / const / $ref（仅 #/$defs/xxx）。
 *
 * 不支持（本包不用的）：allOf、if-then、patternProperties、dependencies。
 * 任何不支持的组合一律「跳过该校验」，宁漏不误报——schema 只做 P0 门禁的护栏，
 * 真正的强校验仍在宿主 Schemastery 的 Config 上。
 */

function resolveRef(ref, root) {
  if (typeof ref !== 'string' || !ref.startsWith('#/')) return null
  const parts = ref.slice(2).split('/')
  let cur = root
  for (const p of parts) {
    if (!cur || typeof cur !== 'object') return null
    cur = cur[p]
  }
  return cur ?? null
}

function typeOf(v) {
  if (v === null) return 'null'
  if (Array.isArray(v)) return 'array'
  if (Number.isInteger(v)) return 'integer'
  return typeof v
}

function matchesType(v, t) {
  const a = typeOf(v)
  if (t === 'number') return a === 'number' || a === 'integer'
  if (t === 'integer') return a === 'integer'
  return a === t
}

/**
 * 校验一个实例。
 * @param {any} value
 * @param {object} schema
 * @param {object} [root] schema 根（用于 $ref）
 * @param {string} [at] 当前路径（报错定位）
 * @returns {{ok:boolean, errors:{path:string, message:string}[]}}
 */
export function validateSchema(value, schema, root = schema, at = '$') {
  const errors = []
  const err = (path, message) => errors.push({ path, message })
  if (!schema || typeof schema !== 'object') return { ok: true, errors }

  if (schema.$ref) {
    const target = resolveRef(schema.$ref, root)
    if (target) return validateSchema(value, target, root, at)
    return { ok: true, errors }
  }

  if (schema.oneOf || schema.anyOf) {
    const list = schema.oneOf ?? schema.anyOf
    const results = list.map((s) => validateSchema(value, s, root, at))
    const passes = results.filter((r) => r.ok).length
    const need = schema.oneOf ? 1 : 1
    if (passes < need) {
      // 取最接近的分支错误信息，便于定位
      const best = results.sort((a, b) => a.errors.length - b.errors.length)[0]
      for (const e of best?.errors ?? []) errors.push(e)
      if (!results.some((r) => r.ok)) err(at, `不满足 ${schema.oneOf ? 'oneOf' : 'anyOf'} 任一分支`)
    }
    return { ok: errors.length === 0, errors }
  }

  if (schema.const !== undefined && value !== schema.const) {
    err(at, `必须是常量 ${JSON.stringify(schema.const)}`)
  }

  if (schema.type) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type]
    if (!types.some((t) => matchesType(value, t))) {
      err(at, `类型应为 ${types.join('|')}，实际 ${typeOf(value)}`)
      return { ok: false, errors }
    }
  }

  if (schema.enum && !schema.enum.some((x) => x === value)) {
    err(at, `取值必须是 ${schema.enum.map((x) => JSON.stringify(x)).join(' / ')} 之一`)
  }

  if (typeof value === 'string') {
    if (Number.isFinite(schema.minLength) && value.length < schema.minLength) {
      err(at, `长度不得小于 ${schema.minLength}`)
    }
    if (typeof schema.pattern === 'string') {
      try {
        if (!new RegExp(schema.pattern).test(value)) err(at, `不匹配模式 ${schema.pattern}`)
      } catch {
        /* 非法正则在 schema 侧即错误，这里不追究实例 */
      }
    }
  }

  if (typeof value === 'number') {
    if (Number.isFinite(schema.minimum) && value < schema.minimum) err(at, `不得小于 ${schema.minimum}`)
    if (Number.isFinite(schema.maximum) && value > schema.maximum) err(at, `不得大于 ${schema.maximum}`)
  }

  if (Array.isArray(value) && schema.items) {
    value.forEach((v, i) => {
      const r = validateSchema(v, schema.items, root, `${at}[${i}]`)
      for (const e of r.errors) errors.push(e)
    })
  }

  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const props = schema.properties ?? {}
    for (const key of schema.required ?? []) {
      if (!(key in value)) err(`${at}.${key}`, '缺少必填键')
    }
    for (const [key, sub] of Object.entries(props)) {
      if (!(key in value)) continue
      const r = validateSchema(value[key], sub, root, `${at}.${key}`)
      for (const e of r.errors) errors.push(e)
    }
    if (schema.additionalProperties !== undefined && schema.additionalProperties !== true) {
      const extra = Object.keys(value).filter((k) => !(k in props))
      if (schema.additionalProperties === false) {
        for (const k of extra) err(`${at}.${k}`, '不允许的额外键')
      } else if (typeof schema.additionalProperties === 'object') {
        for (const k of extra) {
          const r = validateSchema(value[k], schema.additionalProperties, root, `${at}.${k}`)
          for (const e of r.errors) errors.push(e)
        }
      }
    }
  }

  return { ok: errors.length === 0, errors }
}

/**
 * 校验某插件的磁盘配置（`config.json`，snake_case）是否符合随包交付的 `config.schema.json`。
 * @param {'memory'|'toolrouter'|'evolve'} plugin
 * @param {any} config
 * @param {object} schemaDoc 已解析的 config.schema.json
 */
export function validatePluginConfig(plugin, config, schemaDoc) {
  const defs = schemaDoc?.$defs ?? {}
  const sub = defs[plugin]
  if (!sub) return { ok: false, errors: [{ path: '$', message: `schema 缺少 $defs.${plugin}` }] }
  return validateSchema(config ?? {}, sub, schemaDoc, '$')
}

export default { validateSchema, validatePluginConfig }