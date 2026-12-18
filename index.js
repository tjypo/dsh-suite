// DSH 全家桶 —— client 半 host 锚点（UI 入口装载锚，不承担业务）
//
// 为什么需要这一行：
//   dsh-client-modules 的 resolveMeta() 对 cordis.patch.yml 的每一行调用
//   exactPackageSpecifier(name)。对 scoped 子路径（如 @local/dsh-suite/memory）
//   它返回 undefined，locatePkgJson() 随即返回 undefined，整个 row 被跳过——
//   于是 package.json 里的 dsh.client 声明从未被扫描，client 半从未进入
//   window.__DSH_BOOT__ graph，浏览器里自然看不到侧栏/设置入口。
//
//   exactPackageSpecifier 只对 bare 包名（@local/dsh-suite，split 长度 2）
//   返回有效值。因此补一个 bare 包名的 host row 作为 client 装载锚点：
//   client-modules 会顺着它解析到本包 package.json，读到 dsh.client，
//   把 ./client.js 注册进 boot graph。三个子路径 row 仍承担全部 host 业务。
//
// 对照可运行插件：rea-workbench-cn / dsh-connect-workbuddy 均为
//   cordis.patch.yml 单行 bare 包名 + package.json 的 "." export + "./client" export。
// 本文件即那个 "." export 的目标，apply 为空操作（业务全在子路径插件里）。
export const name = 'dsh-suite-ui-anchor'

// 不需要任何宿主服务：client 半由 client-modules 通过 package.json 独立扫描装载。
export const inject = []

export function apply() {
  // 空操作：仅作为 client 装载锚点存在。
}

export default { name, inject, apply }
