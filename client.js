/*
 * DSH 全家桶 · client 半（左侧导航 + 控制面板入口）
 *
 * host 半（index.js）只负责 service 与 HTTP 路由，物理上不会往 Web 界面注册任何 UI。
 * 本文件补上 client 半：为**每个插件**注册三处入口 ——
 *   main 页（iframe 复用 host 半注册的自包含 HTML）
 *   sidebar.panellist 行（左侧导航栏入口）
 *   settings.section（控制面板里的独立入口）
 *
 * 契约照抄已可运行的 @local/dsh-connect-workbuddy：
 *   - window.__ModuleLoader__.load({ id, factory })
 *   - factory(require) 返回 { inject, apply }，ctx.slots.inject(name, cb) 本身即槽探针
 *   - main 页 key 与 sidebar.panellist 行 id 必须相同，点击侧栏行才能打开该页
 *   - settings.section 为 list 槽（需 order / id），settings.section.icon 为 single 槽（无需 order）
 *
 * 当前登记一块看板：
 *   记忆工作台   dsh-suite-memory     → /dsh-suite/memory   （五页：库 / 图谱 / 时间轴 / 治理 / 配置）
 *
 * 已摘除：工具路由看板（dsh-suite-toolrouter）—— 用户判定该看板无效，侧栏行与设置入口一并去掉。
 * toolrouter 的 host 路由与通道仍在（rescreen / 决策层不依赖界面），只是不再有界面入口；
 * 若要恢复，把下面 DASHBOARDS 里的注释块放回来即可。
 *
 * 不引入未验证的 ctx.locale API：文案直接写进组件。
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-suite',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    // main 页 key 与侧栏行 id 必须一致：侧栏行据此打开页面。
    const DASHBOARDS = [
      {
        id: 'dsh-suite-memory',
        path: '/dsh-suite/memory',
        label: '记忆工作台',
        order: 4,            // 侧栏行序
        sectionOrder: 55,    // 设置页序
        title: 'DSH 记忆工作台',
        icon: 'memory',
      },
      // 工具路由看板：已按用户要求摘除（判定为无效界面）。
      // 需要恢复时取消注释即可，槽位契约与图标仍在本文件内。
      // {
      //   id: 'dsh-suite-toolrouter',
      //   path: '/dsh-suite/toolrouter',
      //   label: '工具路由看板',
      //   order: 5,
      //   sectionOrder: 60,
      //   title: '工具路由与上下文管理 · 诊断面板',
      //   icon: 'router',
      // },
    ];

    // 反代子路径安全：相对 document.baseURI 解析，保留挂载前缀；无 document 时回退原路径。
    function resolveUiUrl(uiPath) {
      const base = globalThis.document && globalThis.document.baseURI;
      if (!base) return uiPath;
      try {
        const url = new URL(uiPath.replace(/^\/+/, ''), base);
        return url.pathname + url.search;
      } catch (e) {
        return uiPath;
      }
    }

    // 看板：iframe 复用 host 半注册的自包含 HTML，不重复实现 UI。
    function makeFrame(dash) {
      return function DashboardFrame(props) {
        const surface = props && props.surface;
        // 页面态吃满视口（看板内部自己滚动）；设置态给固定高度，避免把设置页撑成一条缝。
        const height = surface === 'settings' ? 'min(78vh, 900px)' : 'calc(100vh - 104px)';
        const minHeight = surface === 'settings' ? '560px' : '640px';
        return h('div', {
          style: { width: '100%', height: height, minHeight: minHeight, overflow: 'hidden' },
        }, h('iframe', {
          src: resolveUiUrl(dash.path),
          title: dash.title,
          style: {
            width: '100%', height: '100%', minHeight: minHeight,
            border: '0', display: 'block', background: 'transparent',
          },
        }));
      };
    }

    // 侧栏 / 设置导航图标：内联 SVG，跟随宿主给的 size 与 active 状态。
    function makeGlyph(kind) {
      return function Glyph(props) {
        const edge = props && typeof props.size === 'number' ? props.size : 16;
        const opacity = props && props.active === false ? 0.75 : 1;
        const style = { display: 'block', opacity: opacity };
        if (kind === 'memory') {
          // 四层记忆：四条横线 + 左侧层级点，末层加一个高亮点表示当前写入层。
          return h('svg', { width: edge, height: edge, viewBox: '0 0 64 64', 'aria-hidden': 'true', style: style },
            h('rect', { x: '10', y: '12', width: '44', height: '7', rx: '3.5', fill: '#7C5CE6' }),
            h('rect', { x: '10', y: '24', width: '34', height: '7', rx: '3.5', fill: '#8E7BF0' }),
            h('rect', { x: '10', y: '36', width: '40', height: '7', rx: '3.5', fill: '#A79BF5' }),
            h('rect', { x: '10', y: '48', width: '22', height: '7', rx: '3.5', fill: '#38EF7D' }),
            h('circle', { cx: '52', cy: '51.5', r: '4.5', fill: '#38EF7D' }),
          );
        }
        return h('svg', { width: edge, height: edge, viewBox: '0 0 64 64', 'aria-hidden': 'true', style: style },
          h('circle', { cx: '14', cy: '32', r: '5', fill: '#11998E' }),
          h('circle', { cx: '36', cy: '18', r: '5', fill: '#38EF7D' }),
          h('circle', { cx: '36', cy: '46', r: '5', fill: '#38EF7D' }),
          h('circle', { cx: '50', cy: '32', r: '5', fill: '#11998E' }),
          h('path', {
            d: 'M19 32 L31 18 M19 32 L31 46 M41 18 L45 32 M41 46 L45 32',
            stroke: '#11998E', 'stroke-width': '2.5', 'stroke-linecap': 'round', fill: 'none',
          }),
        );
      };
    }

    const inject = ['slots'];

    function apply(ctx) {
      try {
        const backToConversation = () => {
          try { ctx.get && ctx.get('layout') && ctx.get('layout').selectPanel && ctx.get('layout').selectPanel(null) } catch (e) {}
        };

        for (const dash of DASHBOARDS) {
          const Frame = makeFrame(dash);
          const Glyph = makeGlyph(dash.icon);

          // ① 全页：始终注册，与侧栏行开关分离（页面存在是侧栏行可点击的前提）。
          try {
            ctx.slots.inject('main', () => ctx.slots.register({
              name: 'main',
              key: dash.id,
              inject: () => ({ surface: 'page', backToConversation: backToConversation }),
            }, Frame));
          } catch (e) {
            console.error(`[dsh-suite] main 页注册失败（${dash.id}，host 服务不受影响）:`, e);
          }

          // ② 左侧导航栏入口：list 槽需 id + order；id 与 main 页 key 相同才能点开。
          try {
            ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
              name: 'sidebar.panellist',
              id: dash.id,
              order: dash.order,
              label: () => dash.label,
            }, Glyph));
          } catch (e) {
            console.error(`[dsh-suite] 侧栏导航行注册失败（${dash.id}，host 服务不受影响）:`, e);
          }

          // ③ 控制面板 / 设置里的独立入口：settings.section（list）+ settings.section.icon（single）。
          // 两者从同一 inject 回调注册，保证图标的 id 与页面 id 配对。
          try {
            ctx.slots.inject('settings.section', () => {
              const disposers = [];
              disposers.push(ctx.slots.register({
                name: 'settings.section',
                id: dash.id,
                order: dash.sectionOrder,
                label: () => dash.label,
                inject: () => ({ surface: 'settings' }),
              }, Frame));
              try {
                disposers.push(ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
                  name: 'settings.section.icon',
                  id: dash.id,
                }, Glyph)));
              } catch (e) {
                console.error(`[dsh-suite] 设置导航图标注册失败（${dash.id}，页面不受影响）:`, e);
              }
              return () => {
                for (const d of disposers) { try { d() } catch (e) {} }
              };
            });
          } catch (e) {
            console.error(`[dsh-suite] 设置入口注册失败（${dash.id}，host 服务不受影响）:`, e);
          }
        }
      } catch (e) {
        console.error('[dsh-suite] client UI 注册失败（host 服务不受影响）:', e);
      }
    }

    return { inject, apply };
  },
});