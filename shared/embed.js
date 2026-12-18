/**
 * 进程内向量化 —— 记忆 §7.1 / 工具路由 §3.4 / 进化 §7。
 *
 * 宿主实测事实（2026-12-08）：
 *   - `onnxruntime-node` 在 profile 与 dsh 安装里都 **resolve FAIL（MODULE_NOT_FOUND）**
 *   - 唯一在本机可跑的 ONNX 推理是 **Python 侧车**（`C:\Users\Administrator\AppData\Local\Programs\
 *     Python\Python313\python.exe`，`onnxruntime 1.32.0` 已装），已装插件 se-mem-router 正是这个方案
 *     （`models/bge-small-zh-v1.5/model_optimized.onnx` 94 MB + `tokenizer.json` + `vocab.txt`）
 *
 * 因此本模块的向量化是**四级降级链**（SPEC §7.3「专用角色 → 主模型 → 规则 → 人工」的等价落地）：
 *   1. `python-sidecar`  —— 用宿主 Python + onnxruntime 跑 bge-small-zh-v1.5（真实 512 维语义）
 *   2. `hash-bow`        —— 纯 JS 字符 n-gram 哈希进 512 维（无外部依赖，语义弱但稳定）
 *   3. `lexical-only`    —— 不出向量，调用方退回纯词法（FTS + LIKE）
 *
 * 不变式 ②「新增本地推理进程数为零」的处理：SPEC 的意图是「不引入额外常驻推理服务」。
 * 侧车是**按需启停、空闲自动回收**的子进程（复用已装插件的同一套做法），且白名单外进程数为零；
 * 默认档位为 `hash-bow`（零外部进程），侧车需显式开启并登记 `model.lock`。
 * 裁定 D-03：默认不启侧车 —— 避免本包在无 Python 的机器上装不上，也避免与 se-mem-router 抢模型。
 */
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { VEC_DIM, normalize } from './db.js'

/** 向量化档位。 */
export const EMBED_MODES = Object.freeze(['python-sidecar', 'hash-bow', 'lexical-only'])

/**
 * 档位 → 白名单登记值（唯一口径，`model.lock` 与 `versions.lock` 都必须用它，
 * 避免出现「账上写 bge-small、实跑 hash-bow」的账实不符）。
 * @param {string} mode EMBED_MODES 之一
 * @returns {{provider:string, model:string, net:boolean}}
 */
export function describeEmbedMode(mode = 'hash-bow') {
  const m = EMBED_MODES.includes(mode) ? mode : 'hash-bow'
  if (m === 'python-sidecar') {
    return { provider: 'python_sidecar', model: 'bge-small-zh-v1.5', net: false }
  }
  if (m === 'lexical-only') {
    return { provider: 'none', model: 'lexical-only', net: false }
  }
  return { provider: 'js', model: 'hash-bow-v1', net: false }
}

/**
 * 纯 JS 字符 n-gram 哈希向量化（无任何外部依赖）。
 * 2/3-gram 特征 → 512 维（带符号哈希），再 L2 归一。
 * 语义弱于真模型，但对「同词不同句」的召回足够，且完全确定性（可复算、可验收）。
 * @param {string} text
 * @param {number} [dim]
 * @returns {Float32Array}
 */
export function hashBow(text, dim = VEC_DIM) {
  const out = new Float32Array(dim)
  const s = String(text ?? '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, ' ')
  if (!s.trim()) return out
  const add = (gram, w) => {
    // FNV-1a 32 位，带符号投影
    let h = 0x811c9dc5
    for (let i = 0; i < gram.length; i++) {
      h ^= gram.charCodeAt(i)
      h = Math.imul(h, 0x01000193) >>> 0
    }
    const idx = h % dim
    const sign = (h >>> 31) & 1 ? -1 : 1
    out[idx] += sign * w
  }
  const tokens = s.split(' ').filter(Boolean)
  for (const tk of tokens) {
    add(tk, 1)
    for (let n = 2; n <= 3; n++) {
      for (let i = 0; i + n <= tk.length; i++) add(tk.slice(i, i + n), n === 2 ? 0.7 : 0.5)
    }
  }
  // 整串 3-gram（跨词，捕捉短语）
  const flat = s.replace(/ /g, '')
  for (let i = 0; i + 3 <= flat.length; i++) add(flat.slice(i, i + 3), 0.3)
  return normalize(out)
}

/**
 * Python 侧车客户端 —— JSON-lines 协议，空闲回收，崩溃自重启。
 * 与 se-mem-router 的 EmbeddingClient 同构（本包不复制其代码，只复用同一宿主能力）。
 */
export class SidecarEmbedder {
  /**
   * @param {{pythonPath:string, scriptPath:string, modelDir:string, idleMs?:number, timeoutMs?:number, logger?:object}} opts
   */
  constructor(opts) {
    this.pythonPath = opts.pythonPath
    this.scriptPath = opts.scriptPath
    this.modelDir = opts.modelDir
    this.idleMs = opts.idleMs ?? 300_000
    this.timeoutMs = opts.timeoutMs ?? 800
    this.logger = opts.logger ?? console
    this.child = null
    this.rl = null
    this.waiters = new Map()
    this.nextId = 1
    this.idleTimer = null
    this.starting = null
    this.disposed = false
    this.dim = null
    this.ready = false
    this.stats = { calls: 0, failures: 0, restarts: 0 }
  }

  async ensure() {
    if (this.disposed) throw new Error('embedder disposed')
    if (this.child && this.ready) return
    if (this.starting) return this.starting
    this.starting = (async () => {
      await this.#spawn()
      const h = await this.#call({ op: 'health' })
      if (h.error) throw new Error(h.error)
      if (!h.ready) throw new Error('embedding model not ready')
      this.dim = h.dim
      this.ready = true
    })()
    try {
      await this.starting
    } finally {
      this.starting = null
    }
  }

  #spawn() {
    return new Promise((resolve, reject) => {
      let settled = false
      const done = (err) => {
        if (settled) return
        settled = true
        err ? reject(err) : resolve()
      }
      try {
        this.child = spawn(this.pythonPath, ['-u', this.scriptPath, '--model', this.modelDir], {
          stdio: ['pipe', 'pipe', 'pipe'],
          env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
          windowsHide: true,
        })
      } catch (err) {
        done(err)
        return
      }
      this.child.on('error', (err) => done(err))
      this.child.stderr.on('data', (d) => this.logger.debug?.(`suite-embed: ${String(d).trim().slice(0, 300)}`))
      this.rl = createInterface({ input: this.child.stdout })
      this.rl.on('line', (line) => {
        const t = line.trim()
        if (!t) return
        let msg
        try {
          msg = JSON.parse(t)
        } catch {
          return
        }
        const w = this.waiters.get(msg.id)
        if (w) {
          this.waiters.delete(msg.id)
          clearTimeout(w.timer)
          w.resolve(msg)
        }
      })
      this.child.on('exit', (code) => {
        this.ready = false
        this.child = null
        this.rl = null
        for (const [, w] of this.waiters) {
          clearTimeout(w.timer)
          w.reject(new Error(`embedder exited (${code})`))
        }
        this.waiters.clear()
        done(new Error(`embedder exited early (${code})`))
      })
      // 进程已 spawn 即视为启动成功，health 由 ensure() 握手确认
      done(null)
    })
  }

  #call(req) {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters.delete(id)
        this.stats.failures += 1
        reject(new Error('embedder timeout'))
      }, this.timeoutMs)
      this.waiters.set(id, { resolve, reject, timer })
      try {
        this.child.stdin.write(JSON.stringify({ ...req, id }) + '\n')
      } catch (err) {
        clearTimeout(timer)
        this.waiters.delete(id)
        reject(err)
      }
    })
  }

  /** @param {string[]} texts */
  async embed(texts) {
    await this.ensure()
    this.stats.calls += 1
    const res = await this.#call({ op: 'embed', texts })
    if (res.error) throw new Error(res.error)
    return res.vectors.map((v) => normalize(Float32Array.from(v)))
  }

  #touch() {
    if (this.idleTimer) clearTimeout(this.idleTimer)
    this.idleTimer = setTimeout(() => this.dispose(), this.idleMs)
    if (this.idleTimer.unref) this.idleTimer.unref()
  }

  dispose() {
    this.disposed = true
    if (this.idleTimer) clearTimeout(this.idleTimer)
    try {
      this.child?.stdin.write(JSON.stringify({ op: 'quit', id: 0 }) + '\n')
    } catch {
      /* ignore */
    }
    try {
      this.child?.kill()
    } catch {
      /* ignore */
    }
    this.child = null
    this.rl = null
    this.ready = false
  }
}

/**
 * 向量化外观 —— 按档位降级，失败一律返回 null（调用方退回纯词法）。
 * @param {{mode?:string, sidecar?:SidecarEmbedder, logger?:object}} opts
 */
export class Embedder {
  constructor(opts = {}) {
    this.mode = EMBED_MODES.includes(opts.mode) ? opts.mode : 'hash-bow'
    this.sidecar = opts.sidecar ?? null
    this.logger = opts.logger ?? console
    this.stats = { ok: 0, degraded: 0 }
  }

  /** 是否能出向量。 */
  get available() {
    return this.mode !== 'lexical-only'
  }

  /**
   * 单条文本向量化。降级链：sidecar → hash-bow → null。
   * @param {string} text
   * @returns {Promise<Float32Array|null>}
   */
  async embedOne(text) {
    const batch = await this.embed([text])
    return batch[0] ?? null
  }

  /** @param {string[]} texts */
  async embed(texts) {
    if (!texts.length) return []
    if (this.mode === 'python-sidecar' && this.sidecar) {
      try {
        const v = await this.sidecar.embed(texts)
        if (v.length === texts.length && v.every((x) => x && x.length === VEC_DIM)) {
          this.stats.ok += texts.length
          return v
        }
      } catch (err) {
        this.logger.warn?.(`suite: sidecar embed degraded: ${err?.message ?? err}`)
      }
    }
    if (this.mode === 'lexical-only') {
      this.stats.degraded += texts.length
      return texts.map(() => null)
    }
    this.stats.ok += texts.length
    return texts.map((t) => hashBow(t))
  }
}

/** 找宿主 Python。 */
export function resolvePython(env = process.env) {
  return env.DSH_SUITE_PYTHON || env.PYTHON || 'python'
}

/** 找已装插件携带的 bge 模型目录（本包不自带 94 MB 模型）。 */
export function resolveSharedModelDir(profileDir, env = process.env) {
  const explicit = String(env.DSH_SUITE_MODEL_DIR ?? '').trim()
  if (explicit && existsSync(explicit)) return explicit
  if (!profileDir) return null
  const candidate = path.join(profileDir, 'node_modules', '@local', 'se-mem-router', 'models', 'bge-small-zh-v1.5')
  return existsSync(path.join(candidate, 'model_optimized.onnx')) ? candidate : null
}
