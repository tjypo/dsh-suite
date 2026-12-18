// DSH 全家桶 —— 思考强度判定（W5 / B-ADAPT 运行时版）
//
// 背景：离线回放（871 会话）证明 18% 的步吃掉 57% 的思考量，且爆表步 80% 落在
// 长任务后半段 —— 是"状态漂移"，不是任务变难。结论是长尾可以降档，但开头、
// 出错后、以及改动落盘的步必须保持高档。
//
// 本模块只做**判定**，不做执行：结果落盘给 provider 读（B 增强），provider 读不到
// 时自己用 messages 算一遍（A 打底）。两条路算的是同一套规则，所以结果应当一致；
// 不一致说明其中一边的消息解析出了偏差，正好互相校验。
//
// 纪律：纯函数、不抛异常、不读写文件。

/** 宿主可选的档位，按升级序。`off` 不列 —— 灵犀上游关不掉思考。 */
export const THINKING_LEVELS = Object.freeze(['minimal', 'low', 'medium', 'high', 'xhigh', 'max'])

/**
 * 灵犀上游的实测档位长度是**非单调**的：
 *   medium 3,315 < low 9,758 < high 21,133 < max 29,824
 * 所以"低档"不等于"省"。这里的判定只产出 medium / high 两档，避开这个陷阱。
 */
const SAFE_LEVELS = new Set(['medium', 'high'])

/**
 * 契约类工具：一旦判错，代价落在磁盘、权限或外部系统上，不可用"再想一次"挽回。
 * 注意 pwsh 不在内 —— 它占全部调用的 74%，把它算契约等于全步高档，回放里正是
 * 这一条让 82% 的步被误保护、降档收益只剩 -4.3%。
 */
const CONTRACT_PATTERNS = [
  /^write$/u, /^edit$/u, /^apply_patch$/u,
  /^plugin_manager$/u, /^plugin_market$/u, /^present$/u,
  /^team_task_(create|update|finalize)$/u,
  /(^|__)(delete|remove|uninstall|install|publish|deploy|reset)(_|$)/iu,
  /_write$/u, /_append$/u, /_edit$/u,
]

/** 只读探查类：这类步的下一步几乎总是继续读，降档最安全。 */
const READONLY_PATTERNS = [
  /^read$/u, /^grep$/u, /^glob$/u, /^find_files$/u,
  /^mcp__filesystem__(read|list|get|search|directory)/u,
  /^(search|recall|query|inspect|status|list)_/u,
]

export function isContractTool(name) {
  if (typeof name !== 'string' || name.length === 0) return false
  return CONTRACT_PATTERNS.some((re) => re.test(name))
}

export function isReadOnlyTool(name) {
  if (typeof name !== 'string' || name.length === 0) return false
  return READONLY_PATTERNS.some((re) => re.test(name))
}

/**
 * 从消息历史里取判定所需的事实。
 *
 * 约定（宿主 ContentBlock）：`role` 为 user/assistant/tool；assistant 的 `content`
 * 里 `type:'tool-call'` 带 `name`；tool 消息层可能有 `isError`。
 *
 * `turnStep` 用"最后一个 user 消息之后出现了几个 assistant"来算 —— 上游是无状态
 * 的，每次都要传全历史，所以这是唯一能确定轮内步数的办法。
 *
 * @param {Array} messages
 * @returns {{turnStep:number, lastTool:string, lastFailed:boolean, tailReadonly:boolean}}
 */
export function analyzeMessages(messages) {
  const empty = { turnStep: 0, lastTool: '', lastFailed: false, tailReadonly: false }
  if (!Array.isArray(messages) || messages.length === 0) return empty

  let lastUserIndex = -1
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i] && messages[i].role === 'user') { lastUserIndex = i; break }
  }

  let turnStep = 0
  let lastTool = ''
  let lastFailed = false
  let tailReadonly = false

  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (!message || typeof message !== 'object') continue

    if (i > lastUserIndex && message.role === 'assistant') turnStep += 1

    // 最近一次工具失败：tool 消息的 isError，或内容块上的 isError。
    if (!lastFailed && message.role === 'tool') {
      if (message.isError === true) lastFailed = true
      else if (Array.isArray(message.content)) {
        for (const block of message.content) {
          if (block && block.isError === true) { lastFailed = true; break }
        }
      }
    }

    // 最近一次工具名：assistant 内容块里的 tool-call，倒序取第一个。
    if (lastTool === '' && message.role === 'assistant' && Array.isArray(message.content)) {
      for (let k = message.content.length - 1; k >= 0; k--) {
        const block = message.content[k]
        if (block && block.type === 'tool-call' && typeof block.name === 'string' && block.name.length > 0) {
          lastTool = block.name
          break
        }
      }
    }

    if (lastTool !== '' && lastFailed) break
  }

  tailReadonly = lastTool !== '' && isReadOnlyTool(lastTool) && !isContractTool(lastTool)
  return { turnStep, lastTool, lastFailed, tailReadonly }
}

/**
 * 判定这一轮该用哪档。
 *
 * 优先级（高到低）：
 *   1. 契约类工具        → high  （判错不可挽回）
 *   2. 上一步失败        → high  （需要重新规划）
 *   3. 本轮前 2 步       → high  （任务刚刚开始，方向还没定）
 *   4. 轮内步数 > 长尾阈 → medium（状态漂移区，回放里 70% 的步落在这里）
 *   5. 只读探查          → medium
 *   6. 其余              → medium
 *
 * @param {object} input
 * @param {number} [input.turnStep]
 * @param {string} [input.lastTool]
 * @param {boolean} [input.lastFailed]
 * @param {string} [input.lane] toolrouter 车道：act / lookup / chat / unknown
 * @param {number} [input.longtailAt] 长尾阈值，默认 20（回放扫描里收益在此饱和）
 * @returns {{effort:string, why:string, rule:string}}
 */
export function decideEffort(input = {}) {
  const turnStep = Number(input.turnStep)
  const lastTool = typeof input.lastTool === 'string' ? input.lastTool : ''
  const lastFailed = input.lastFailed === true
  const lane = typeof input.lane === 'string' ? input.lane : 'unknown'
  const rawLongtail = Number(input.longtailAt)
  const longtailAt = Number.isFinite(rawLongtail) && rawLongtail > 0 ? rawLongtail : 20

  const pick = (effort, rule, why) => ({
    effort: SAFE_LEVELS.has(effort) ? effort : 'high',
    rule,
    why,
  })

  if (isContractTool(lastTool)) return pick('high', 'contract', `契约类工具 ${lastTool}，判错不可挽回`)
  if (lastFailed) return pick('high', 'recover', '上一步工具失败，需要重新规划')
  // turnStep 是"已完成的 assistant 步数"，当前正在走的是第 turnStep+1 步。
  if (Number.isFinite(turnStep) && turnStep <= 2) {
    return pick('high', 'turn-start', `本轮第 ${turnStep + 1} 步，方向未定`)
  }
  if (Number.isFinite(turnStep) && turnStep > longtailAt) {
    return pick('medium', 'longtail', `本轮第 ${turnStep + 1} 步，超过长尾阈值 ${longtailAt}，处于状态漂移区`)
  }
  if (isReadOnlyTool(lastTool)) return pick('medium', 'readonly', `只读探查 ${lastTool}，降档安全`)
  if (lane === 'chat') return pick('medium', 'chat', '闲聊车道（注意：minimal 实测比 medium 更长，不选它）')
  return pick('medium', 'default', '常规执行步')
}