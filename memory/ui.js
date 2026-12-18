// DSH 全家桶 —— 记忆插件 · 界面
//
// 形态：host loopback + 独立 HTML（裁定记录里「第四条显式偏离」）。
//   - `webServer.register({ kind: 'prefix', path: '/dsh-suite/memory/', handler })` 直接回静态 HTML；
//   - 页面只通过 `fetch('/api/dsh-suite/mem/<channel>')` 走 loopback 通道（通道本身已做
//     loopback/cookie fail-closed 校验，页面不碰文件系统）；
//   - 渲染层不得直接访问文件系统（§6.4 ④）——本模块只在 Node 侧读包内 `ui/index.html`。
//
// 纪律：`webServer` 缺失只 WARN，返回空 dispose（主链路不受影响）。
// `registerUi` 必须返回**可被 `await` 的**值（index.js 写 `dispose(await registerUi({...}))`），
// 所以本模块是 async 函数。

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { isTrustedRequest } from '../shared/web.js'
import { CHANNELS } from './api.js'

/** 页面路由前缀。 */
export const UI_PREFIX = '/dsh-suite/memory'

/** 包内 UI 目录（用 import.meta.url 定位，不猜 profile 路径）。 */
const HERE = path.dirname(fileURLToPath(import.meta.url))

/** 通道列表（页面用来渲染导航）。 */
const CHANNEL_LIST = CHANNELS

/**
 * 注册界面。
 * @param {object} deps
 * @param {object} deps.ctx
 * @param {object} deps.log
 * @param {object} [deps.webServer]
 * @param {import('./core.js').MemoryCore} deps.core
 * @param {import('./api.js').MemoryApi} deps.api
 * @param {object} deps.cfg
 * @param {string} deps.domainId
 * @returns {Promise<()=>void>} dispose
 */
export async function registerUi({ ctx, log, webServer, core, api, cfg, domainId } = {}) {
  const noop = () => {}
  if (!webServer) {
    log?.warn?.('[dsh-suite-memory] webServer 不可用，界面不注册（主链路不受影响）')
    return noop
  }

  const disposers = []
  try {
    const html = readUiHtml(log)

    // ① 页面本体
    const pagePath = UI_PREFIX
    const disposePage = webServer.register({
      kind: 'exact',
      path: pagePath,
      handler: (req, res) => {
        try {
          const trust = isTrustedRequest(req)
          if (!trust.ok) {
            res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' })
            res.end('forbidden')
            return
          }
          const body = html()
          res.writeHead(200, {
            'content-type': 'text/html; charset=utf-8',
            'cache-control': 'no-store',
            'content-length': Buffer.byteLength(body),
          })
          res.end(body)
        } catch (e) {
          log?.warn?.('[dsh-suite-memory] UI page 异常', e?.message)
          try {
            res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
            res.end('internal error')
          } catch {
            /* 响应已发出 */
          }
        }
      },
    })
    disposers.push(disposePage)

    // ② 静态前缀（icon / 未来资源）
    const disposePrefix = webServer.register({
      kind: 'prefix',
      path: UI_PREFIX + '/',
      handler: (req, res) => {
        try {
          const trust = isTrustedRequest(req)
          if (!trust.ok) {
            res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' })
            res.end('forbidden')
            return
          }
          res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
          res.end('not found')
        } catch {
          /* ignore */
        }
      },
    })
    disposers.push(disposePrefix)
  } catch (e) {
    log?.warn?.('[dsh-suite-memory] UI 注册失败（主链路不受影响）', e?.message)
    return noop
  }

  log?.info?.('[dsh-suite-memory] 界面就绪', { path: UI_PREFIX, channels: CHANNEL_LIST.length, domain: domainId })

  return () => {
    for (const d of disposers.splice(0)) {
      try {
        d?.()
      } catch {
        /* ignore */
      }
    }
  }
}

// ---------------------------------------------------------------------------

/** 读包内 `ui/index.html`；读不到时回退到内联最小页（保证页面可达）。 */
function readUiHtml(log) {
  let cached = null
  const file = path.join(HERE, 'ui', 'index.html')
  return () => {
    if (cached !== null) return cached
    try {
      cached = readFileSync(file, 'utf8')
      if (cached.trim()) return cached
    } catch (e) {
      log?.warn?.('[dsh-suite-memory] ui/index.html 读取失败，回退内联最小页', e?.message)
    }
    cached = FALLBACK_HTML
    return cached
  }
}

const FALLBACK_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>DSH 记忆</title>
<style>body{font:14px/1.6 system-ui,sans-serif;margin:24px;color:#222}
table{border-collapse:collapse;width:100%}td,th{border:1px solid #ddd;padding:6px 8px;text-align:left}
button:disabled{opacity:.4}</style></head>
<body><h1>DSH 记忆（最小回退页）</h1>
<p>通道：<code id="ch"></code></p>
<div id="out">加载中…</div>
<script>
const CH=${JSON.stringify(CHANNEL_LIST)};
document.getElementById('ch').textContent=CH.join(' / ');
fetch('/api/dsh-suite/mem/health').then(r=>r.json())
 .then(j=>{document.getElementById('out').textContent=JSON.stringify(j,null,2)})
 .catch(e=>{document.getElementById('out').textContent='读取失败：'+e.message});
</script></body></html>
`
