/**
 * 写链路 + 操作栈 + 撤销 —— 记忆 §8.1/§8.4、工具路由不变式 ⑩、进化不变式 ④。
 *
 * 写链路七步（固定顺序，不得跳步或并行）：
 *   ① 生成操作编号并校验幂等（同一编号仅生效一次；编号单调生成不依赖系统时钟）
 *   ② 校验角色权限与确认等级（不足 → E_PERM / E_CONFIRM）
 *   ③ 校验目标文件当前哈希与记录一致（不一致 → E_FILE_CHANGED 并中止）
 *   ④ 生成备份与元信息文件（失败 → E_BACKUP_FAIL；容量预检按对象体积 1.2 倍）
 *   ⑤ 写入临时文件并计算哈希比对（不符 → 中止）
 *   ⑥ 刷盘后原子替换目标（临时文件写入与 fsync 先于原子替换）
 *   ⑦ 更新索引与代数、写入决策日志与审计、返回新哈希
 *
 * 撤销（记忆 §8.4）：前置=目标文件当前哈希须等于该次操作的**写入后**哈希，否则拒绝并提示先回滚；
 * 撤销栈保留 50 步；回滚须校验快照存在且元信息哈希可复算，完成后重建索引；
 * 追加型日志（工作日志、决策日志、审计）以**补偿记录**方式记账撤销，不回滚原文。
 */
import { existsSync, readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import {
  nextOpId,
  fileHash,
  backupFile,
  pruneBackups,
  atomicWrite,
  appendJsonlSync,
  readJsonSync,
  writeJsonSync,
  sha256,
} from './fsx.js'
import { suiteError, roleAtLeast, confirmLevelFor } from './errors.js'

/** 撤销栈保留步数（三单一致）。 */
export const UNDO_STACK_SIZE = 50

/** 追加型文件（撤销走补偿记录，不回滚原文）。 */
const APPEND_ONLY = /\.(jsonl|log)$/i

/**
 * 操作栈 + 写通道。
 * @param {object} opts
 * @param {string} opts.opsFile 绝对路径 `state/ops.jsonl`（操作栈，撤销用）
 * @param {string} opts.auditFile 绝对路径 `metrics/console_audit.jsonl`
 * @param {string} opts.backupDir 绝对路径 `backup/`
 * @param {string} [opts.role]
 * @param {boolean} [opts.writeEnabled]
 * @param {number} [opts.backupRetentionDays] 备份保留天数（缺省/非法 → fsx 的 30 天常量）
 * @param {number} [opts.backupMaxCount] 备份份数上限（缺省/非法 → fsx 的 120 份常量）
 * @param {(event:object)=>void} [opts.onAudit]
 * @param {(op:object)=>Promise<void>} [opts.onReindex] 回滚/写入后重建索引钩子
 * @param {object} [opts.logger]
 */
export class WriteChannel {
  constructor(opts) {
    this.opsFile = opts.opsFile ?? opts.ops
    this.auditFile = opts.auditFile ?? opts.audit
    this.backupDir = opts.backupDir ?? opts.backup
    if (!this.opsFile || !this.auditFile || !this.backupDir) {
      throw new Error('WriteChannel requires opsFile/auditFile/backupDir (or ops/audit/backup)')
    }
    // 备份双上限覆盖值：原样保存，由 fsx.pruneBackups 做合法性回落（保持单一回落点）
    this.backupRetentionDays = opts.backupRetentionDays
    this.backupMaxCount = opts.backupMaxCount
    this.role = opts.role ?? 'editor'
    this.writeEnabled = opts.writeEnabled ?? false
    this.onAudit = opts.onAudit
    this.onReindex = opts.onReindex
    this.logger = opts.logger ?? console
    this.frozen = false
    /** 冻结原因（诊断用：'second_instance:held' / 'not_writable' / 'sync_takeover:…'） */
    this.frozenReason = ''
    /** @type {Set<string>} 已生效的操作编号（幂等） */
    this.applied = new Set()
    this.#loadOps()
  }

  #loadOps() {
    try {
      if (!existsSync(this.opsFile)) return
      const raw = readFileSync(this.opsFile, 'utf8')
      for (const line of raw.split('\n')) {
        const t = line.trim()
        if (!t) continue
        try {
          const op = JSON.parse(t)
          if (op.opId && op.state === 'applied') this.applied.add(op.opId)
        } catch {
          /* 残行由 fsx.verifyTail 处置 */
        }
      }
    } catch {
      /* 操作栈读失败不阻塞加载，但撤销能力降级 */
      this.logger.warn?.('suite: ops stack unreadable; undo degraded')
    }
  }

  /** 冻结开关：触发后全部写操作返回 E_FROZEN。 */
  setFrozen(v, reason = null) {
    this.frozen = v === true
    this.frozenReason = this.frozen ? String(reason ?? '') : ''
    this.#audit({ event: this.frozen ? 'freeze_on' : 'freeze_off', reason })
  }

  #audit(event) {
    try {
      appendJsonlSync(this.auditFile, { ts: Date.now(), ...event })
    } catch {
      /* 审计失败不阻断 */
    }
    this.onAudit?.(event)
  }

  #pushOp(op) {
    try {
      appendJsonlSync(this.opsFile, op)
    } catch (err) {
      this.logger.warn?.(`suite: ops stack append failed: ${err?.message ?? err}`)
    }
  }

  /**
   * 执行一次写操作（七步）。
   *
   * @param {object} req
   * @param {string} req.action 动作名（用于确认矩阵与审计）
   * @param {string} req.target 目标文件绝对路径
   * @param {string|Buffer} req.content 写入内容
   * @param {string} [req.opId] 调用方可指定（幂等）；缺省自动生成
   * @param {string} [req.expectedHash] 步骤③期望的当前哈希；缺省跳过校验
   * @param {number} [req.confirmLevel] 调用方给出的确认级别
   * @param {{minRole?:'viewer'|'editor'|'admin', isWrite?:boolean, matrix?:object}} [req.perm]
   * @param {object} [req.meta] 附加元信息（写入 ops 栈，供撤销与回放）
   * @param {(prev:string|null, next:string)=>Promise<void>|void} [req.afterWrite] 步骤⑦业务后置（如重建索引）
   * @returns {Promise<{ok:true, opId:string, hash:string, bytes:number, prevHash:string|null}>}
   */
  async write(req) {
    if (!this.writeEnabled) {
      throw suiteError('E_FROZEN', { reason: 'console.write_enabled=false', target: req.target })
    }
    if (this.frozen) throw suiteError('E_FROZEN', { target: req.target })

    // ① 操作编号 + 幂等
    const opId = req.opId ?? nextOpId('op')
    if (this.applied.has(opId)) {
      throw suiteError('E_SCHEMA', { reason: 'duplicate_op_id', opId })
    }

    // ② 角色权限 + 确认等级
    const minRole = req.perm?.minRole ?? 'editor'
    if (!roleAtLeast(this.role, minRole)) {
      throw suiteError('E_PERM', { role: this.role, need: minRole, action: req.action })
    }
    const need = confirmLevelFor(req.action, req.perm?.matrix, true)
    const given = Number(req.confirmLevel ?? 0)
    if (given < need) {
      throw suiteError('E_CONFIRM', { action: req.action, given, need })
    }

    // ③ 目标文件当前哈希校验
    const prevHash = existsSync(req.target) ? await fileHash(req.target) : null
    if (req.expectedHash !== undefined && req.expectedHash !== prevHash) {
      throw suiteError('E_FILE_CHANGED', { target: req.target, expected: req.expectedHash, actual: prevHash })
    }

    // ④ 备份（容量预检 1.2 倍；失败即中止不做降级）
    const backup = await backupFile(req.target, this.backupDir)
    // ④' 备份滚动清理（30 天 / 120 份双上限，先到先清最旧）。
    // 实盘缺陷：pruneBackups 曾是死代码（全仓无生产调用），备份目录只增不删 ——
    // 每次写都落一份 .bak，长期运行会把磁盘吃满，最后以 E_BACKUP_FAIL 反噬写链路。
    // 清理失败不影响本次写入（备份已成功落盘，清理只是空间回收），只记日志。
    try {
      await pruneBackups(this.backupDir, {
        retentionDays: this.backupRetentionDays,
        maxCount: this.backupMaxCount,
      })
    } catch (err) {
      this.logger.warn?.(`suite: prune backups failed: ${err?.message ?? err}`)
    }

    // ⑤ 临时文件写入 + 哈希比对；⑥ fsync 先于原子替换（atomicWrite 内部保证）
    const data = Buffer.isBuffer(req.content) ? req.content : Buffer.from(String(req.content), 'utf8')
    const wantHash = sha256(data)
    const newHash = await atomicWrite(req.target, data)
    if (newHash !== wantHash) {
      throw suiteError('E_INTERNAL', { reason: 'temp_hash_mismatch', want: wantHash, got: newHash })
    }

    // ⑦ 更新索引/代数、写决策日志与审计、返回新哈希
    if (req.afterWrite) await req.afterWrite(prevHash, newHash)

    const op = {
      opId,
      action: req.action,
      target: req.target,
      prevHash,
      hash: newHash,
      bytes: data.byteLength,
      backup: backup.file ?? null,
      appendOnly: APPEND_ONLY.test(req.target),
      role: this.role,
      confirmLevel: given,
      ts: Date.now(),
      state: 'applied',
      meta: req.meta ?? null,
    }
    this.applied.add(opId)
    this.#pushOp(op)
    this.#audit({ event: 'write', opId, action: req.action, target: req.target, prevHash, hash: newHash })
    this.#pruneStack()
    return { ok: true, opId, hash: newHash, bytes: data.byteLength, prevHash }
  }

  /**
   * 追加型写入（工作日志 / 决策日志 / 审计）—— 不走备份与原子替换，
   * 撤销时以补偿记录记账，不回滚原文。
   */
  async append(req) {
    if (!this.writeEnabled) throw suiteError('E_FROZEN', { reason: 'console.write_enabled=false' })
    if (this.frozen) throw suiteError('E_FROZEN', { target: req.target })
    const opId = req.opId ?? nextOpId('app')
    if (this.applied.has(opId)) throw suiteError('E_SCHEMA', { reason: 'duplicate_op_id', opId })
    const minRole = req.perm?.minRole ?? 'editor'
    if (!roleAtLeast(this.role, minRole)) throw suiteError('E_PERM', { role: this.role, need: minRole })
    const need = confirmLevelFor(req.action, req.perm?.matrix, true)
    if (Number(req.confirmLevel ?? 0) < need) {
      throw suiteError('E_CONFIRM', { action: req.action, need })
    }
    const line = typeof req.line === 'string' ? req.line : JSON.stringify(req.line)
    const bytes = appendJsonlSync(req.target, req.line, { raw: typeof req.line === 'string' })
    this.applied.add(opId)
    this.#pushOp({
      opId,
      action: req.action,
      target: req.target,
      appendOnly: true,
      bytes,
      role: this.role,
      ts: Date.now(),
      state: 'applied',
      meta: req.meta ?? null,
    })
    this.#audit({ event: 'append', opId, action: req.action, target: req.target, bytes })
    return { ok: true, opId, bytes }
  }

  /**
   * 撤销一步。
   * 前置：目标文件当前哈希须等于该次操作的写入后哈希，否则拒绝并提示先回滚。
   * 追加型：写补偿记录，不回滚原文。
   */
  async undo(opId) {
    if (!this.writeEnabled) throw suiteError('E_FROZEN', { reason: 'console.write_enabled=false' })
    if (this.frozen) throw suiteError('E_FROZEN', { opId })

    const op = this.#findOp(opId)
    if (!op) throw suiteError('E_NOT_FOUND', { opId })
    if (op.state === 'undone') throw suiteError('E_SCHEMA', { reason: 'already_undone', opId })

    if (op.appendOnly) {
      // 补偿记录：不回滚原文
      const comp = appendJsonlSync(this.auditFile, {
        ts: Date.now(),
        event: 'undo_append_compensation',
        opId,
        target: op.target,
        note: 'append-only log; original lines preserved',
      })
      this.#pushOp({ ...op, state: 'undone', undoneAt: Date.now(), compensationBytes: comp })
      this.#audit({ event: 'undo', opId, mode: 'compensation' })
      return { ok: true, opId, mode: 'compensation' }
    }

    // 非追加型：校验当前哈希 == 写入后哈希
    const current = existsSync(op.target) ? await fileHash(op.target) : null
    if (current !== op.hash) {
      throw suiteError('E_FILE_CHANGED', {
        reason: 'undo_precondition_failed',
        opId,
        expected: op.hash,
        actual: current,
        hint: '请先回滚到该操作之前的状态',
      })
    }
    if (!op.backup || !existsSync(op.backup)) {
      throw suiteError('E_BACKUP_FAIL', { reason: 'backup_missing', opId, backup: op.backup })
    }
    const snapshot = await readFile(op.backup)
    const snapshotHash = sha256(snapshot)
    if (op.prevHash !== null && snapshotHash !== op.prevHash) {
      throw suiteError('E_FILE_CHANGED', { reason: 'snapshot_hash_unreproducible', opId, snapshotHash, prevHash: op.prevHash })
    }
    const restored = await atomicWrite(op.target, snapshot)
    if (this.onReindex) await this.onReindex(op)

    this.#pushOp({ ...op, state: 'undone', undoneAt: Date.now(), restoredHash: restored })
    this.#audit({ event: 'undo', opId, mode: 'restore', restoredHash: restored })
    return { ok: true, opId, mode: 'restore', hash: restored }
  }

  /** 最近 N 步（`mem:opsRecent` / `tr:opsUndo` 列表）。 */
  recent(n = 50) {
    const raw = safeReadSync(this.opsFile)
    const rows = []
    for (const line of raw.split('\n')) {
      const t = line.trim()
      if (!t) continue
      try {
        rows.push(JSON.parse(t))
      } catch {
        /* 残行跳过 */
      }
    }
    return rows.slice(-Math.max(1, Math.min(n, UNDO_STACK_SIZE)))
  }

  #findOp(opId) {
    for (const op of this.recent(UNDO_STACK_SIZE * 4).reverse()) {
      if (op.opId === opId) return op
    }
    return null
  }

  #pruneStack() {
    // ops.jsonl 是追加型，物理不删；只保证 recent() 窗口不超过 50 步
    // （SPEC §4.3「保留 50 步」指撤销可用窗口，不是文件大小）
  }
}

function safeReadSync(file) {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return ''
  }
}

/**
 * 操作栈落点工具。返回的键名同时兼容 `WriteChannel` 的两套命名。
 */
export function opsPaths(root) {
  const ops = path.join(root, 'state', 'ops.jsonl')
  const audit = path.join(root, 'metrics', 'console_audit.jsonl')
  const backup = path.join(root, 'backup')
  return { ops, audit, backup, opsFile: ops, auditFile: audit, backupDir: backup }
}

/** 读 config.digest（全部可经写链路修改文件的内容哈希汇总）。 */
export function readDigest(file) {
  return readJsonSync(file) ?? {}
}

/** 写 config.digest。 */
export function writeDigest(file, digest) {
  return writeJsonSync(file, digest)
}

/**
 * 校验 config.digest：启动与每日首次巡检执行，任一不符即判外部修改。
 * @param {string} digestFile
 * @param {Record<string,string>} digest
 * @returns {Promise<{ok:boolean, mismatches:{file:string, expected:string, actual:string|null}[]}>}
 */
export async function verifyDigest(digestFile, digest = readDigest(digestFile)) {
  const mismatches = []
  for (const [file, expected] of Object.entries(digest ?? {})) {
    const actual = existsSync(file) ? await fileHash(file) : null
    if (actual !== expected) mismatches.push({ file, expected, actual })
  }
  return { ok: mismatches.length === 0, mismatches }
}
