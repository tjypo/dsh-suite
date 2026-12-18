/**
 * 存储层 —— node:sqlite + 纯 JS 暴力余弦 + FTS5 trigram + LIKE 兜底。
 *
 * 宿主实测事实（探针 1/2/3，2026-12-08）：
 *   - Node 24.21.0 / Electron 44.7.0，内置 SQLite 3.53.4，`node:sqlite` 可用（DatabaseSync）
 *   - `vec0` 虚拟表 **不可用**（`no such module: vec0`）；`db.loadExtension` / `db.enableLoadExtension`
 *     都是 function —— 未来可加载 sqlite-vec 扩展，本版不依赖
 *   - FTS5 **trigram 只命中 ≥3 字**（2 字 / 1 字全 0）→ 中文 2 字查询必须加 LIKE 兜底，
 *     否则记忆 SPEC §14 的 2 字用例会假失败
 *   - FTS5 **外部内容表必须配 AFTER INSERT/DELETE/UPDATE 三触发器**，否则写入不进索引
 *     （探针 2 的 0 行是缺触发器自伤，不是 trigram 结论）
 *   - `bm25()` 返回**负值**，越小越相关 → 归一化必须取绝对值
 *   - BLOB 读回是 **Uint8Array**（不是 Buffer），512 维 Float32 往返误差 0
 *   - `PRAGMA journal_mode=WAL` 在文件库生效（内存库恒为 memory，属预期）
 *
 * 裁定 D-02（向量检索）：用户已定「纯 JS 暴力余弦 + BLOB」。向量以 Float32Array 存 BLOB，
 * 检索时全表读出算余弦。三单规模（记忆条目、技能卡、工具卡）都在万级以内，
 * 单次全表 512 维余弦在 Node 里是毫秒级；超阈值时退化为「FTS/LIKE 召回候选 → 仅对候选算余弦」。
 */
import { DatabaseSync } from 'node:sqlite'
import { ensureDirSync } from './fsx.js'
import path from 'node:path'

/** 向量维度 —— 三单统一（bge-small-zh-v1.5 输出 512 维），写入版本锁。 */
export const VEC_DIM = 512

/** PRAGMA 钉死（toolrouter §2.3 / 记忆 §12 storage.sqlite_pragma）。 */
const PRAGMAS = ['journal_mode = WAL', 'synchronous = FULL', 'foreign_keys = ON', 'busy_timeout = 5000']

/**
 * 打开一个库并施加 PRAGMA。
 * @param {string} file 绝对路径（`:memory:` 允许，用于自测）
 * @returns {DatabaseSync}
 */
export function openDb(file) {
  if (file !== ':memory:') ensureDirSync(path.dirname(file))
  const db = new DatabaseSync(file)
  for (const p of PRAGMAS) {
    try {
      db.exec(`PRAGMA ${p}`)
    } catch {
      /* 内存库上 WAL 不生效属预期 */
    }
  }
  return db
}

/**
 * 建表语句 —— 逐字对齐三单 SPEC。
 * @param {'memory'|'toolrouter'|'evolve'} kind
 */
export function schemaSql(kind) {
  if (kind === 'memory') {
    // 记忆 SPEC §5.6
    return `
CREATE TABLE IF NOT EXISTS mem(
  mem_id TEXT PRIMARY KEY,
  domain_id TEXT,
  layer TEXT,
  scope TEXT,
  text TEXT,
  tags TEXT,
  created_at INTEGER,
  updated_at INTEGER,
  status TEXT,
  risk_profile INTEGER,
  hash TEXT,
  producer_agent_id TEXT,
  source_tag TEXT,
  success_rate REAL,
  cost_time_ms INTEGER,
  token_cost INTEGER,
  protect_mark INTEGER,
  gray_round INTEGER,
  vec BLOB
);
CREATE VIRTUAL TABLE IF NOT EXISTS mem_fts USING fts5(
  text, content='mem', content_rowid='rowid', tokenize='trigram'
);
CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT);
CREATE TRIGGER IF NOT EXISTS mem_ai AFTER INSERT ON mem BEGIN
  INSERT INTO mem_fts(rowid, text) VALUES (new.rowid, new.text);
END;
CREATE TRIGGER IF NOT EXISTS mem_ad AFTER DELETE ON mem BEGIN
  INSERT INTO mem_fts(mem_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
END;
CREATE TRIGGER IF NOT EXISTS mem_au AFTER UPDATE ON mem BEGIN
  INSERT INTO mem_fts(mem_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
  INSERT INTO mem_fts(rowid, text) VALUES (new.rowid, new.text);
END;
`
  }
  if (kind === 'toolrouter') {
    // 工具路由 SPEC §3.3
    return `
CREATE TABLE IF NOT EXISTS tool(
  tool_id TEXT PRIMARY KEY,
  name TEXT,
  source TEXT,
  desc_short TEXT,
  pinned INTEGER,
  enabled INTEGER,
  risk_level INTEGER,
  use_count_30d INTEGER,
  hit_count_30d INTEGER,
  token_cost INTEGER,
  status TEXT,
  probe_rank INTEGER,
  hash TEXT,
  vec BLOB
);
CREATE VIRTUAL TABLE IF NOT EXISTS tool_fts USING fts5(
  name, desc_short, content='tool', content_rowid='rowid', tokenize='trigram'
);
CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT);
CREATE TRIGGER IF NOT EXISTS tool_ai AFTER INSERT ON tool BEGIN
  INSERT INTO tool_fts(rowid, name, desc_short) VALUES (new.rowid, new.name, new.desc_short);
END;
CREATE TRIGGER IF NOT EXISTS tool_ad AFTER DELETE ON tool BEGIN
  INSERT INTO tool_fts(tool_fts, rowid, name, desc_short) VALUES ('delete', old.rowid, old.name, old.desc_short);
END;
CREATE TRIGGER IF NOT EXISTS tool_au AFTER UPDATE ON tool BEGIN
  INSERT INTO tool_fts(tool_fts, rowid, name, desc_short) VALUES ('delete', old.rowid, old.name, old.desc_short);
  INSERT INTO tool_fts(rowid, name, desc_short) VALUES (new.rowid, new.name, new.desc_short);
END;
`
  }
  // 进化 SPEC §5.4（技能与偏好共用一库分表）
  return `
CREATE TABLE IF NOT EXISTS skill(
  skill_id TEXT PRIMARY KEY,
  name TEXT,
  source TEXT,
  domain_id TEXT,
  trigger_desc TEXT,
  pinned INTEGER,
  enabled INTEGER,
  risk_level INTEGER,
  status TEXT,
  use_count_30d INTEGER,
  hit_count_30d INTEGER,
  body_tokens INTEGER,
  last_reinforced INTEGER,
  hash TEXT,
  vec BLOB
);
CREATE VIRTUAL TABLE IF NOT EXISTS skill_fts USING fts5(
  name, trigger_desc, content='skill', content_rowid='rowid', tokenize='trigram'
);
CREATE TRIGGER IF NOT EXISTS skill_ai AFTER INSERT ON skill BEGIN
  INSERT INTO skill_fts(rowid, name, trigger_desc) VALUES (new.rowid, new.name, new.trigger_desc);
END;
CREATE TRIGGER IF NOT EXISTS skill_ad AFTER DELETE ON skill BEGIN
  INSERT INTO skill_fts(skill_fts, rowid, name, trigger_desc) VALUES ('delete', old.rowid, old.name, old.trigger_desc);
END;
CREATE TRIGGER IF NOT EXISTS skill_au AFTER UPDATE ON skill BEGIN
  INSERT INTO skill_fts(skill_fts, rowid, name, trigger_desc) VALUES ('delete', old.rowid, old.name, old.trigger_desc);
  INSERT INTO skill_fts(rowid, name, trigger_desc) VALUES (new.rowid, new.name, new.trigger_desc);
END;
CREATE TABLE IF NOT EXISTS pref(
  pref_id TEXT PRIMARY KEY,
  scope TEXT,
  domain_id TEXT,
  type TEXT,
  text TEXT,
  origin_signal TEXT,
  confidence REAL,
  status TEXT,
  last_reinforced INTEGER,
  hash TEXT
);
CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT);
`
}

/**
 * 老库迁移（幂等）：把 `domain_id` 列补到缺列的表上。
 *
 * 为什么需要：P1-3 之前 `skill` / `pref` 建表语句里没有 `domain_id`，域隔离只活在
 * `registry/*.json` 的内存对象上，索引侧按域查属于假查询。已存在的 `db.sqlite` 是
 * `CREATE TABLE IF NOT EXISTS` 建出来的——光改建表语句**不会**给老表补列，必须 ALTER。
 *
 * 只在进化库（`skill` / `pref` 仅存在于该库）上跑：memory 与 toolrouter 库没有这两张表，
 * 硬 ALTER 会因「表不存在」抛错。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} kind
 */
function migrateDomainId(db, kind) {
  if (kind === 'memory' || kind === 'toolrouter') return
  for (const table of ['skill', 'pref']) {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((r) => String(r.name))
    // 表不存在时 PRAGMA 返回空数组；此时建表语句已负责建对，无需 ALTER。
    if (!cols.length) continue
    if (!cols.includes('domain_id')) db.exec(`ALTER TABLE ${table} ADD COLUMN domain_id TEXT`)
  }
}

/** 建表（幂等），并补齐老库缺失的 `domain_id` 列。 */
export function initSchema(db, kind) {
  db.exec(schemaSql(kind))
  migrateDomainId(db, kind)
}

// ---------------------------------------------------------------------------
// 向量：Float32Array ⇄ BLOB（探针 2 实证：读回是 Uint8Array）
// ---------------------------------------------------------------------------

/** Float32Array → 可写入 BLOB 的 ArrayBuffer 视图。 */
export function vecToBlob(vec) {
  const f = vec instanceof Float32Array ? vec : Float32Array.from(vec)
  return Buffer.from(f.buffer, f.byteOffset, f.byteLength)
}

/** BLOB（Uint8Array | Buffer | ArrayBuffer）→ Float32Array。 */
export function blobToVec(blob) {
  if (!blob) return null
  let u8
  if (blob instanceof Uint8Array) u8 = blob
  else if (blob instanceof ArrayBuffer) u8 = new Uint8Array(blob)
  else if (ArrayBuffer.isView(blob)) u8 = new Uint8Array(blob.buffer, blob.byteOffset, blob.byteLength)
  else return null
  // 对齐到 4 字节边界再取 Float32 视图（BLOB 视图可能未对齐）
  const copy = new Uint8Array(u8.byteLength)
  copy.set(u8)
  return new Float32Array(copy.buffer, 0, Math.floor(copy.byteLength / 4))
}

/** 余弦相似度；任一侧为空或长度不等或零范数 → 0。 */
export function cosine(a, b) {
  if (!a || !b || a.length !== b.length) return 0
  let dot = 0
  let na = 0
  let nb = 0
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i]
    na += a[i] * a[i]
    nb += b[i] * b[i]
  }
  if (na === 0 || nb === 0) return 0
  return dot / Math.sqrt(na * nb)
}

/** 归一化到单位长度（写入前做，余弦更快也更稳）。 */
export function normalize(vec) {
  const out = new Float32Array(vec.length)
  let n = 0
  for (let i = 0; i < vec.length; i++) n += vec[i] * vec[i]
  if (n === 0) return out
  const inv = 1 / Math.sqrt(n)
  for (let i = 0; i < vec.length; i++) out[i] = vec[i] * inv
  return out
}

// ---------------------------------------------------------------------------
// 全文检索：trigram（≥3 字） + LIKE 兜底（1–2 字）
// ---------------------------------------------------------------------------

/** 去空白与标点后的有效字符数（快答判定也用同一口径）。 */
export function effectiveChars(text) {
  return String(text ?? '').replace(/[\s\p{P}\p{S}]/gu, '').length
}

/**
 * 把查询切成三元组片段，返回可直接拼进 FTS5 MATCH 的 OR 表达式片段数组。
 * 只保留有效字符（去空白与标点），每片段用双引号包裹以转义 FTS 语法。
 */
export function trigramTokens(raw, max = 16) {
  const clean = String(raw ?? '').replace(/[\s\p{P}\p{S}]+/gu, '')
  const chars = Array.from(clean)
  const out = []
  const seen = new Set()
  for (let i = 0; i + 3 <= chars.length && out.length < max; i++) {
    const g = chars.slice(i, i + 3).join('')
    if (seen.has(g)) continue
    seen.add(g)
    out.push(`"${g.replace(/"/g, '""')}"`)
  }
  return out
}

/**
 * FTS 查询串：trigram 需要 ≥3 字，否则用 LIKE。
 * @returns {{mode:'fts'|'like'|'none', fts?:string, like?:string}}
 */
export function planTextQuery(raw) {
  const q = String(raw ?? '').trim()
  if (!q) return { mode: 'none' }
  const eff = effectiveChars(q)
  // 去掉空白与标点后没有有效字符 → 视为空查询（纯标点串不是检索意图）
  if (eff === 0) return { mode: 'none' }
  if (eff >= 3) {
    // trigram 分词器下，整句短语只有在原文连续出现时才命中，自然问句必然零召回。
    // 改为「查询的有效字符切成三元组，OR 起来」：只要原文与查询共享任意一个三字片段就进候选，
    // 再由 bm25 + 向量 + 时间衰减共同排序。碎片上限 16（防长句把 MATCH 撑爆）。
    const grams = trigramTokens(q)
    if (!grams.length) return { mode: 'none' }
    return { mode: 'fts', fts: grams.join(' OR ') }
  }
  // 1–2 字：trigram 无法命中，退 LIKE。转义 LIKE 的 % 与 _。
  const like = q.replace(/[\\%_]/g, (c) => '\\' + c)
  return { mode: 'like', like: `%${like}%` }
}

/**
 * 文本召回。返回 `[{rowid, bm25}]`，bm25 已归一化到 0–1（越大越相关）。
 * FTS 路径用 `bm25()`（负值，取绝对值后按最大值归一）；LIKE 路径给固定 0.5。
 * @param {DatabaseSync} db
 * @param {string} ftsTable  例如 'mem_fts'
 * @param {string} mainTable 例如 'mem'
 * @param {string[]} textCols 例如 ['text']
 * @param {string} query
 * @param {{limit?:number, where?:string, params?:any[]}} [opts]
 *   `where/params`：额外过滤条件（P0-4 加，形状与 vecRecall 一致）。
 *   过滤里引用的列必须属于 **mainTable**（如 `domain_id`）—— FTS 表是外部内容表，
 *   只有 text 列，域/状态这类元数据必须 JOIN 回主表才用得上。
 *
 * 关于 limit 的语义（P0-4 特别注意）：`limit` 是**过滤后**的返回上限，
 * 但 SQL 里 LIMIT 作用在过滤后的结果集上，所以 SQL 的 LIMIT 只能是「上限」的
 * 宽松放大值 —— 过滤条件命中的行数天然 ≤ 总行数，这里不需要额外放大。
 * 真正要注意的是：**不要**把过滤条件写成「把不想要的行排除」那种否定式，
 * 否则被排除的行连排名的机会都没有，调用方也就看不到「为什么被挡」。
 * 需要可解释性时，用正向条件收窄 + 让调用方自己对被排除行做判定。
 */
export function textRecall(db, ftsTable, mainTable, textCols, query, opts = {}) {
  const limit = opts.limit ?? 50
  // 过滤片段用括号包住：调用方写 `a = ? OR b = ?` 也不会打乱 MATCH / LIKE 的结合顺序。
  const extra = opts.where ? ` AND (${opts.where})` : ''
  const extraParams = Array.isArray(opts.params) ? opts.params : []
  const plan = planTextQuery(query)
  if (plan.mode === 'none') return { rows: [], mode: 'none' }

  if (plan.mode === 'fts') {
    // FTS 表是 `content='<mainTable>'` 的外部内容表，只有 text 列：
    // 带过滤时必须 JOIN 回主表，否则 SQL 直接报 no such column。
    const join = opts.where ? ` JOIN ${mainTable} ON ${mainTable}.rowid = ${ftsTable}.rowid` : ''
    const sql = `SELECT ${ftsTable}.rowid AS rowid, bm25(${ftsTable}) AS s FROM ${ftsTable}${join}
                 WHERE ${ftsTable} MATCH ?${extra} ORDER BY s LIMIT ?`
    let raw
    try {
      raw = db.prepare(sql).all(plan.fts, ...extraParams, limit)
    } catch {
      return { rows: [], mode: 'fts', failed: true }
    }
    if (!raw.length) return { rows: [], mode: 'fts' }
    // bm25 是负值、越小越相关 → 取绝对值后按最大值归一到 0–1
    const abs = raw.map((r) => Math.abs(Number(r.s) || 0))
    const max = Math.max(...abs, 1e-9)
    return { rows: raw.map((r, i) => ({ rowid: Number(r.rowid), bm25: abs[i] / max })), mode: 'fts' }
  }

  // LIKE 兜底（1–2 字）
  const where = textCols.map((c) => `${mainTable}.${c} LIKE ? ESCAPE '\\'`).join(' OR ')
  const args = textCols.map(() => plan.like)
  const sql = `SELECT rowid AS rowid FROM ${mainTable} WHERE (${where})${extra} LIMIT ?`
  let raw
  try {
    raw = db.prepare(sql).all(...args, ...extraParams, limit)
  } catch {
    return { rows: [], mode: 'like', failed: true }
  }
  return { rows: raw.map((r) => ({ rowid: Number(r.rowid), bm25: 0.5 })), mode: 'like' }
}

// ---------------------------------------------------------------------------
// 向量召回：纯 JS 暴力余弦
// ---------------------------------------------------------------------------

/**
 * 对一张表全量算余弦并取 top-K。
 * @param {DatabaseSync} db
 * @param {string} table
 * @param {string} idCol
 * @param {Float32Array} queryVec 必须已归一化
 * @param {{limit?:number, where?:string, params?:any[]}} [opts]
 * @returns {{rows:{id:string, score:number}[], scanned:number}}
 */
export function vecRecall(db, table, idCol, queryVec, opts = {}) {
  if (!queryVec) return { rows: [], scanned: 0 }
  const limit = opts.limit ?? 12
  const where = opts.where ? ` WHERE ${opts.where}` : ''
  const sql = `SELECT ${idCol} AS id, vec FROM ${table}${where}`
  let raw
  try {
    raw = db.prepare(sql).all(...(opts.params ?? []))
  } catch {
    return { rows: [], scanned: 0 }
  }
  const scored = []
  for (const r of raw) {
    const v = blobToVec(r.vec)
    if (!v || v.length !== queryVec.length) continue
    scored.push({ id: String(r.id), score: cosine(queryVec, v) })
  }
  scored.sort((a, b) => b.score - a.score)
  return { rows: scored.slice(0, limit), scanned: raw.length }
}

/** meta 读写。 */
export function metaGet(db, k) {
  const r = db.prepare('SELECT v FROM meta WHERE k = ?').get(k)
  return r ? r.v : null
}
export function metaSet(db, k, v) {
  db.prepare('INSERT INTO meta(k, v) VALUES(?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run(k, String(v))
}

/** 大批量删改后的空闲窗口 VACUUM（toolrouter §2.2）。 */
export function vacuum(db) {
  try {
    db.exec('VACUUM')
    return true
  } catch {
    return false
  }
}
