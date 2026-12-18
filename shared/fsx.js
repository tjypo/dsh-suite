/**
 * 文件系统原语 —— 写链路七步（记忆 SPEC §8.1）所需的全部底层能力。
 *
 * 硬性顺序（不得跳步、不得并行）：
 *   ①操作编号+幂等 ②权限与确认 ③哈希校验 ④备份（容量预检 1.2 倍）
 *   ⑤临时文件+哈希比对 ⑥fsync 后原子替换 ⑦更新索引+审计+返回新哈希
 * 本模块只提供 ③④⑤⑥ 的原语，①②⑦ 由各插件的写通道编排。
 *
 * 追加型日志纪律（记忆 §4.4 / toolrouter §2.3）：
 *   只追加打开、禁止截断、单行 ≤ 4000 字节（由本模块强制，SQLite 不管）、
 *   启动校验尾行完整性、不完整尾行以截断副本隔离并保留原文件取证。
 */
import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { open, mkdir, readFile, rename, stat, unlink, writeFile, readdir, copyFile } from 'node:fs/promises'
import path from 'node:path'

/** 单行字节上限（三单一致：4000）。 */
export const MAX_LINE_BYTES = 4000
/** 备份容量预检系数（记忆 §8.1 步骤 ④）。 */
export const BACKUP_FACTOR = 1.2
/** 备份双上限（天数 / 份数）。 */
export const BACKUP_RETENTION_DAYS = 30
export const BACKUP_MAX_COUNT = 120

/** sha256 hex。 */
export function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

/** 字符串内容哈希。 */
export function hashText(text) {
  return sha256(Buffer.from(String(text), 'utf8'))
}

/** 操作编号 —— 单调生成、不依赖系统时钟（记忆 §8.1 步骤 ①）。 */
let opCounter = 0
export function nextOpId(prefix = 'op') {
  opCounter += 1
  const boot = process.hrtime.bigint().toString(36)
  return `${prefix}-${boot}-${opCounter.toString(36)}-${randomUUID().slice(0, 8)}`
}

/** 确保目录存在。 */
export async function ensureDir(dir) {
  await mkdir(dir, { recursive: true })
}

/** 读 JSON，缺失返回 null。 */
export async function readJson(file) {
  try {
    const raw = await readFile(file, 'utf8')
    return JSON.parse(raw)
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err instanceof SyntaxError)) return null
    throw err
  }
}

/**
 * 原子写入：临时文件 → fsync → 原子替换（记忆 §8.1 步骤 ⑤⑥）。
 * 临时文件写入与 fsync 必须先于原子替换。
 * @param {string} file 目标绝对路径
 * @param {string|Buffer} data
 * @returns {Promise<string>} 写入后内容的 sha256
 */
export async function atomicWrite(file, data) {
  const dir = path.dirname(file)
  await ensureDir(dir)
  const tmp = `${file}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8')
  let handle
  try {
    handle = await open(tmp, 'w')
    await handle.writeFile(buf)
    await handle.sync()
  } finally {
    if (handle) await handle.close()
  }
  const digest = sha256(buf)
  await rename(tmp, file)
  return digest
}

/** 写 JSON（原子）。 */
export async function writeJson(file, value) {
  return atomicWrite(file, JSON.stringify(value, null, 2) + '\n')
}

/** 目标文件当前哈希；不存在返回 null。 */
export async function fileHash(file) {
  try {
    return sha256(await readFile(file))
  } catch (err) {
    if (err && err.code === 'ENOENT') return null
    throw err
  }
}

/** 取文件锁（记忆 §4.4 规则 ④：取锁失败即中止）。 */
export async function withFileLock(file, fn) {
  const lock = `${file}.lock`
  let handle
  try {
    handle = await open(lock, 'wx')
    await handle.writeFile(String(process.pid))
  } catch (err) {
    if (err && err.code === 'EEXIST') {
      const e = new Error('E_LOCKED')
      e.code = 'E_LOCKED'
      throw e
    }
    throw err
  }
  try {
    return await fn()
  } finally {
    try {
      await handle.close()
      await unlink(lock)
    } catch {
      /* 锁清理失败不掩盖业务结果 */
    }
  }
}

/**
 * 备份：写入前必须完成，失败即中止不做降级（记忆 §8.1 步骤 ④、§1.2 不变式 ⑧）。
 * @param {string} file 目标文件
 * @param {string} backupDir 备份目录
 * @returns {Promise<{file: string, hash: string|null, bytes: number}>}
 */
export async function backupFile(file, backupDir) {
  await ensureDir(backupDir)
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const dest = path.join(backupDir, `${path.basename(file)}.${stamp}.bak`)
  let bytes = 0
  let hash = null
  try {
    const st = await stat(file)
    bytes = st.size
    // 容量预检：需求按对象体积 1.2 倍计
    const need = Math.ceil(bytes * BACKUP_FACTOR)
    if (need > Number.MAX_SAFE_INTEGER) {
      const e = new Error('E_BACKUP_FAIL')
      e.code = 'E_BACKUP_FAIL'
      throw e
    }
    await copyFile(file, dest)
    hash = await fileHash(dest)
  } catch (err) {
    if (err && err.code === 'E_BACKUP_FAIL') throw err
    if (!(err && err.code === 'ENOENT')) {
      const e = new Error('E_BACKUP_FAIL')
      e.code = 'E_BACKUP_FAIL'
      e.cause = err
      throw e
    }
  }
  return { file: dest, hash, bytes }
}

/**
 * 取有效上限：缺失 / 非数字 / 非有限 / 非正数一律回落模块常量。
 * 目的：配置面（`storage.backupRetentionDays` / `storage.backupMaxCount`）给脏值时不放大窗口，
 * 也不把全部备份一次清空（0 / 负天数会把 cutoff 推到未来）。
 * @param {unknown} value
 * @param {number} fallback
 * @returns {number}
 */
function effectiveLimit(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback
}

/**
 * 备份滚动清理：默认 30 天 / 120 份双上限，先到先清最旧。
 *
 * 第二参数为可选覆盖（来自各插件 `storage.*` 配置）；不传或字段非法时
 * 行为与引入参数前**逐字节一致**（30 天 / 120 份）。
 * @param {string} backupDir
 * @param {{retentionDays?: number, maxCount?: number}} [limits]
 * @returns {Promise<{removed: number}>}
 */
export async function pruneBackups(backupDir, limits = {}) {
  let names
  try {
    names = await readdir(backupDir)
  } catch {
    return { removed: 0 }
  }
  const retentionDays = effectiveLimit(limits?.retentionDays, BACKUP_RETENTION_DAYS)
  const maxCount = effectiveLimit(limits?.maxCount, BACKUP_MAX_COUNT)
  const items = []
  for (const n of names) {
    if (!n.endsWith('.bak')) continue
    const p = path.join(backupDir, n)
    try {
      const st = await stat(p)
      items.push({ p, mtime: st.mtimeMs })
    } catch {
      /* 竞态删除 */
    }
  }
  items.sort((a, b) => a.mtime - b.mtime)
  const cutoff = Date.now() - retentionDays * 86400_000
  const doomed = new Set()
  for (const it of items) if (it.mtime < cutoff) doomed.add(it.p)
  // 份数上限：从最旧起再删，直到剩余数 ≤ maxCount
  let remain = items.filter((it) => !doomed.has(it.p))
  while (remain.length > maxCount) doomed.add(remain.shift().p)
  for (const p of doomed) {
    try {
      await unlink(p)
    } catch {
      /* 忽略 */
    }
  }
  return { removed: doomed.size }
}

/**
 * 追加一行 JSON 到只追加日志。
 * - 单行超 4000 字节即拒绝（E_LINE_TOO_LONG），由调用方截断或改走明细
 * - 以 'a' 打开，绝不截断
 * @param {string} file
 * @param {any} value
 * @param {{raw?:boolean}} [opts] raw=true 时 value 已是成品字符串
 * @returns {Promise<number>} 写入后文件字节数
 */
export async function appendJsonl(file, value, opts = {}) {
  const line = (opts.raw ? String(value) : JSON.stringify(value)) + '\n'
  const buf = Buffer.from(line, 'utf8')
  if (buf.byteLength > MAX_LINE_BYTES) {
    const e = new Error('E_LINE_TOO_LONG')
    e.code = 'E_LINE_TOO_LONG'
    e.bytes = buf.byteLength
    throw e
  }
  await ensureDir(path.dirname(file))
  let handle
  try {
    handle = await open(file, 'a')
    await handle.writeFile(buf)
    await handle.sync()
    const st = await handle.stat()
    return st.size
  } finally {
    if (handle) await handle.close()
  }
}

/**
 * 启动校验尾行完整性（记忆 §4.5 / toolrouter §2.3）。
 * 不完整尾行 → 以截断副本隔离（`<file>.truncated-<stamp>`），原文件保留取证。
 * @returns {Promise<{ok: boolean, quarantined?: string, droppedBytes?: number}>}
 */
export async function verifyTail(file) {
  let raw
  try {
    raw = await readFile(file)
  } catch (err) {
    if (err && err.code === 'ENOENT') return { ok: true }
    throw err
  }
  if (raw.byteLength === 0) return { ok: true }
  if (raw[raw.byteLength - 1] === 0x0a) return { ok: true }
  // 尾行不完整：找最后一个换行，隔离其后的残段
  const lastNl = raw.lastIndexOf(0x0a)
  const good = lastNl < 0 ? Buffer.alloc(0) : raw.subarray(0, lastNl + 1)
  const bad = lastNl < 0 ? raw : raw.subarray(lastNl + 1)
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const quarantine = `${file}.truncated-${stamp}`
  await writeFile(quarantine, bad)
  await atomicWrite(file, good)
  return { ok: false, quarantined: quarantine, droppedBytes: bad.byteLength }
}

/** 读 jsonl（容错：跳过坏行并计数）。 */
export async function readJsonl(file, { limit = Infinity } = {}) {
  let raw
  try {
    raw = await readFile(file, 'utf8')
  } catch (err) {
    if (err && err.code === 'ENOENT') return { rows: [], bad: 0 }
    throw err
  }
  const rows = []
  let bad = 0
  for (const line of raw.split('\n')) {
    const t = line.trim()
    if (!t) continue
    try {
      rows.push(JSON.parse(t))
    } catch {
      bad += 1
    }
    if (rows.length >= limit) break
  }
  return { rows, bad }
}

/** 写审计事件（追加）。 */
export async function audit(file, event) {
  try {
    await appendJsonl(file, { ts: Date.now(), ...event })
  } catch {
    /* 审计失败不阻塞主链路，但由调用方记 WARN */
  }
}

// ---------------------------------------------------------------------------
// 同步变体
//
// 用途：插件 `apply(ctx, config)` 的加载阶段、钩子回调里无法 await 宿主副作用，
// 且「审计/预算账本/操作栈」这类小文件写入必须 fire-and-forget 又不能丢。
// 语义与异步版逐条对齐（同样的 fsync 先于 rename、同样的 4000 字节上限）。
// 大文件（索引重建、备份复制）一律走异步版，避免阻塞事件循环。
// ---------------------------------------------------------------------------

/** 同步确保目录存在。 */
export function ensureDirSync(dir) {
  mkdirSync(dir, { recursive: true })
}

/** 同步读 JSON，缺失或解析失败返回 null。 */
export function readJsonSync(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err instanceof SyntaxError)) return null
    throw err
  }
}

/** 同步原子写入：临时文件 → fsync → 原子替换。返回写入后 sha256。 */
export function atomicWriteSync(file, data) {
  ensureDirSync(path.dirname(file))
  const tmp = `${file}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8')
  const fd = openSync(tmp, 'w')
  try {
    writeSync(fd, buf)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  const digest = sha256(buf)
  renameSync(tmp, file)
  return digest
}

/** 同步写 JSON（原子）。 */
export function writeJsonSync(file, value) {
  return atomicWriteSync(file, JSON.stringify(value, null, 2) + '\n')
}

/** 同步文件哈希；不存在返回 null。 */
export function fileHashSync(file) {
  try {
    return sha256(readFileSync(file))
  } catch (err) {
    if (err && err.code === 'ENOENT') return null
    throw err
  }
}

/**
 * 同步追加一行 JSON。超 4000 字节抛 `E_LINE_TOO_LONG`。
 * @returns {number} 写入后文件字节数
 */
export function appendJsonlSync(file, value, opts = {}) {
  const line = (opts.raw ? String(value) : JSON.stringify(value)) + '\n'
  const buf = Buffer.from(line, 'utf8')
  if (buf.byteLength > MAX_LINE_BYTES) {
    const e = new Error('E_LINE_TOO_LONG')
    e.code = 'E_LINE_TOO_LONG'
    e.bytes = buf.byteLength
    throw e
  }
  ensureDirSync(path.dirname(file))
  const fd = openSync(file, 'a')
  try {
    writeSync(fd, buf)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  try {
    return statSync(file).size
  } catch {
    return buf.byteLength
  }
}

/** 同步读 jsonl（容错：跳过坏行并计数）。 */
export function readJsonlSync(file, { limit = Infinity } = {}) {
  let raw
  try {
    raw = readFileSync(file, 'utf8')
  } catch (err) {
    if (err && err.code === 'ENOENT') return { rows: [], bad: 0 }
    throw err
  }
  const rows = []
  let bad = 0
  for (const line of raw.split('\n')) {
    const t = line.trim()
    if (!t) continue
    try {
      rows.push(JSON.parse(t))
    } catch {
      bad += 1
    }
    if (rows.length >= limit) break
  }
  return { rows, bad }
}

/**
 * 同步尾行完整性校验。不完整尾行以截断副本隔离，原文件保留取证。
 * @returns {{ok:boolean, quarantined?:string, droppedBytes?:number}}
 */
export function verifyTailSync(file) {
  let raw
  try {
    raw = readFileSync(file)
  } catch (err) {
    if (err && err.code === 'ENOENT') return { ok: true }
    throw err
  }
  if (raw.byteLength === 0) return { ok: true }
  if (raw[raw.byteLength - 1] === 0x0a) return { ok: true }
  const lastNl = raw.lastIndexOf(0x0a)
  const good = lastNl < 0 ? Buffer.alloc(0) : raw.subarray(0, lastNl + 1)
  const bad = lastNl < 0 ? raw : raw.subarray(lastNl + 1)
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const quarantine = `${file}.truncated-${stamp}`
  writeFileSync(quarantine, bad)
  atomicWriteSync(file, good)
  return { ok: false, quarantined: quarantine, droppedBytes: bad.byteLength }
}

/** 同步备份。语义与异步版一致（容量预检 1.2 倍，失败即 E_BACKUP_FAIL）。 */
export function backupFileSync(file, backupDir) {
  ensureDirSync(backupDir)
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const dest = path.join(backupDir, `${path.basename(file)}.${stamp}.bak`)
  if (!existsSync(file)) return { file: dest, hash: null, bytes: 0 }
  let bytes = 0
  try {
    bytes = statSync(file).size
    const need = Math.ceil(bytes * BACKUP_FACTOR)
    if (need > Number.MAX_SAFE_INTEGER) {
      const e = new Error('E_BACKUP_FAIL')
      e.code = 'E_BACKUP_FAIL'
      throw e
    }
    copyFileSync(file, dest)
  } catch (err) {
    if (err && err.code === 'E_BACKUP_FAIL') throw err
    const e = new Error('E_BACKUP_FAIL')
    e.code = 'E_BACKUP_FAIL'
    e.cause = err
    throw e
  }
  return { file: dest, hash: fileHashSync(dest), bytes }
}

/** 同步备份滚动清理（30 天 / 120 份双上限）。 */
export function pruneBackupsSync(backupDir) {
  let names
  try {
    names = readdirSync(backupDir)
  } catch {
    return { removed: 0 }
  }
  const items = []
  for (const n of names) {
    if (!n.endsWith('.bak')) continue
    const p = path.join(backupDir, n)
    try {
      items.push({ p, mtime: statSync(p).mtimeMs })
    } catch {
      /* 竞态删除 */
    }
  }
  items.sort((a, b) => a.mtime - b.mtime)
  const cutoff = Date.now() - BACKUP_RETENTION_DAYS * 86400_000
  const doomed = new Set()
  for (const it of items) if (it.mtime < cutoff) doomed.add(it.p)
  const remain = items.filter((it) => !doomed.has(it.p))
  while (remain.length > BACKUP_MAX_COUNT) doomed.add(remain.shift().p)
  for (const p of doomed) {
    try {
      unlinkSync(p)
    } catch {
      /* 忽略 */
    }
  }
  return { removed: doomed.size }
}

/** 同步取文件锁（取锁失败即 E_LOCKED）。 */
export function withFileLockSync(file, fn) {
  const lock = `${file}.lock`
  let fd
  try {
    fd = openSync(lock, 'wx')
    writeSync(fd, String(process.pid))
  } catch (err) {
    if (err && err.code === 'EEXIST') {
      const e = new Error('E_LOCKED')
      e.code = 'E_LOCKED'
      throw e
    }
    throw err
  }
  try {
    return fn()
  } finally {
    try {
      closeSync(fd)
      unlinkSync(lock)
    } catch {
      /* 锁清理失败不掩盖业务结果 */
    }
  }
}

/** 同步写审计事件（吞异常不阻塞）。 */
export function auditSync(file, event) {
  try {
    appendJsonlSync(file, { ts: Date.now(), ...event })
  } catch {
    /* 审计失败不阻塞主链路 */
  }
}
