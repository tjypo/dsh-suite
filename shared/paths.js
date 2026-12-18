/**
 * 数据根与路径解析 —— 唯一真源。
 *
 * SPEC §3.2 要求「运行时通过宿主接口获取，不得硬编码，实现层不得自行拼接路径字符串」。
 * 宿主里没有 `app.getPath('userData')` 这条通道（插件跑在 Cordis 上下文里，不是 Electron 主进程），
 * 因此本模块的解析顺序为：
 *   1. 插件 config 的 `dataRoot`（显式覆盖，测试与迁移用）
 *   2. 环境变量 `DSH_SUITE_DATA_ROOT`（测试与 CI 用）
 *   3. 三平台用户数据目录（Electron `app.getPath('userData')` 的等价落点）
 *        Windows  %APPDATA%\DeepSeek Harness
 *        macOS    ~/Library/Application Support/DeepSeek Harness
 *        Linux    ~/.config/DeepSeek Harness
 *
 * 裁定 D-01：SPEC 写「DeepSeek Harness」，实测本机 `%APPDATA%\DeepSeek Harness` 与
 * `%APPDATA%\DSH Desktop` 都不存在（Electron 桌面端实际用的是 `$DSH_HOME`）。
 * 因此在 1/2/3 之外加第 4 档：落到 `<DSH_HOME>/suite` —— 已被 26 个已装插件验证过的
 * 宿主约定落点（`~/.dsh/plugins-data/*`、`~/.dsh/<plugin>/*`）。三单 SPEC 的
 * 「`<userData>/auto/`」一律映射为 `<dataRoot>/auto/`，三插件共享同一个 `auto/`。
 */
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'

/** 已建目录清单 —— 初始化脚本（SPEC §4.6）用，避免重复 mkdir。 */
export const SUITE_DIRS = Object.freeze([
  'auto',
  'auto/profile',
  'auto/user',
  'auto/domains',
  'auto/registry',
  'auto/registry/schemas',
  'auto/registry/policy',
  'auto/metrics',
  'auto/samples',
  'auto/samples/archive',
  'auto/index',
  'auto/state',
  'auto/state/gates',
  'auto/state/curator',
  'auto/state/session',
  'auto/installers',
  'auto/toolrouter',
  'auto/toolrouter/registry',
  'auto/toolrouter/registry/cards',
  'auto/toolrouter/registry/policy',
  'auto/toolrouter/index',
  'auto/toolrouter/metrics',
  'auto/toolrouter/coop',
  'auto/toolrouter/coop/archive',
  'auto/toolrouter/coop/calib',
  'auto/toolrouter/coop/calib/archive',
  'auto/toolrouter/coop/joint',
  'auto/toolrouter/samples',
  'auto/toolrouter/state',
  'auto/toolrouter/state/gates',
  'auto/toolrouter/state/session',
  'auto/toolrouter/backup',
  'auto/toolrouter/installers',
  'auto/toolrouter/diagnostics',
  'auto/evolution',
  'auto/evolution/registry',
  'auto/evolution/registry/bodies',
  'auto/evolution/registry/packages',
  'auto/evolution/registry/policy',
  'auto/evolution/index',
  'auto/evolution/metrics',
  'auto/evolution/signals',
  'auto/evolution/calib',
  'auto/evolution/calib/archive',
  'auto/evolution/state',
  'auto/evolution/state/gates',
  'auto/evolution/state/session',
  'auto/evolution/backup',
  'auto/evolution/installers',
  'auto/evolution/diagnostics',
  'auto/evolution/tests',
  'projects',
  'backups',
])

/** 初始化时必须存在的基线文件（SPEC §4.6 动作 ④：不覆盖既有内容）。 */
export const BASELINE_FILES = Object.freeze([
  'auto/config.json',
  'auto/profile/profile.md',
  'auto/user/MEMORY.md',
  'auto/domains/domain-meta.json',
  'auto/budgets.json',
  'auto/relations.json',
  'auto/registry/tools.json',
  'auto/registry/archive.json',
  'auto/registry/policy/fastpath.json',
  'auto/state/model.lock',
  'auto/state/versions.lock',
  'auto/toolrouter/config.json',
  'auto/toolrouter/registry/tools.json',
  'auto/toolrouter/registry/probe_queries.json',
  'auto/toolrouter/registry/policy/pins.json',
  'auto/toolrouter/registry/policy/disable.json',
  'auto/toolrouter/registry/policy/keywords.json',
  'auto/toolrouter/registry/policy/fastpath.json',
  'auto/toolrouter/state/model.lock',
  'auto/toolrouter/state/versions.lock',
  'auto/evolution/config.json',
  'auto/evolution/registry/skills.json',
  'auto/evolution/registry/prefs.json',
  'auto/evolution/registry/policy/precip.json',
  'auto/evolution/state/model.lock',
  'auto/evolution/state/versions.lock',
])

/**
 * 解析数据根。
 * @param {string} [configured] 插件 config.dataRoot
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string} 绝对路径
 */
export function resolveDataRoot(configured, env = process.env) {
  const explicit = String(configured ?? '').trim()
  if (explicit) return path.resolve(explicit)

  const fromEnv = String(env.DSH_SUITE_DATA_ROOT ?? '').trim()
  if (fromEnv) return path.resolve(fromEnv)

  // 第 3 档：三平台用户数据目录（SPEC §3.2 的字面落点）
  const platformRoot = platformUserData(env)
  if (platformRoot) return platformRoot

  // 第 4 档：宿主约定落点 $DSH_HOME/suite
  const dshHome = String(env.DSH_HOME ?? '').trim() || path.join(homedir(), '.dsh')
  return path.join(dshHome, 'suite')
}

function platformUserData(env) {
  if (process.platform === 'win32') {
    const appData = String(env.APPDATA ?? '').trim()
    if (!appData) return null
    const candidate = path.join(appData, 'DeepSeek Harness')
    // 只在目录已存在时采用 —— 本机实测该目录不存在，硬用会造出一个与宿主无关的孤儿树。
    return existsSyncSafe(candidate) ? candidate : null
  }
  if (process.platform === 'darwin') {
    const candidate = path.join(homedir(), 'Library', 'Application Support', 'DeepSeek Harness')
    return existsSyncSafe(candidate) ? candidate : null
  }
  const xdg = String(env.XDG_CONFIG_HOME ?? '').trim()
  const base = xdg || path.join(homedir(), '.config')
  const candidate = path.join(base, 'DeepSeek Harness')
  return existsSyncSafe(candidate) ? candidate : null
}

function existsSyncSafe(p) {
  try {
    return existsSync(p)
  } catch {
    return false
  }
}

/**
 * 数据根下某个 SPEC 相对路径的绝对落点。
 * 全部路径拼接只允许走这一个函数（SPEC §3.2「实现层不得自行拼接路径字符串」）。
 * @param {string} dataRoot
 * @param {...string} segments
 * @returns {string}
 */
export function suitePath(dataRoot, ...segments) {
  return path.join(dataRoot, ...segments)
}

/** 三插件的 `auto/` 子根。 */
export function autoRoot(dataRoot) {
  return path.join(dataRoot, 'auto')
}

/** 项目层根：`<dataRoot>/projects/<project_id>/.dsh-auto`。 */
export function projectRoot(dataRoot, projectId) {
  return path.join(dataRoot, 'projects', String(projectId), '.dsh-auto')
}

/** 项目层目录清单（记忆 SPEC §4.2）。 */
export const PROJECT_DIRS = Object.freeze([
  'project',
  'journal',
  'archive',
  'quarantine',
  'index',
  'backup',
  'state',
  'state/session',
  'metrics',
])

/**
 * 域标识（项目 id）生成 —— 记忆 SPEC §5.4「域默认与项目一一对应」。
 * 由工作区绝对路径派生，小写字母/数字/下划线，稳定且可读。
 * 与 se-mem-router 的 domainIdFor 同算法，便于两套记忆共存时对齐。
 * @param {string} workspacePath
 * @returns {string}
 */
export function domainIdFor(workspacePath) {
  const norm = String(workspacePath ?? '')
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
    .toLowerCase()
  let h = 0
  for (let i = 0; i < norm.length; i++) h = (h * 31 + norm.charCodeAt(i)) >>> 0
  return 'p_' + h.toString(36)
}

/** 全局域标识。 */
export const GLOBAL_DOMAIN = 'g'
