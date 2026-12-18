# @local/dsh-suite —— DSH 全家桶

> 一个 npm 包、**三个可独立开关的 host plugin**，共享同一份 `auto/` 数据面，为 DeepSeek Harness（DSH）提供记忆、工具路由与进化引擎能力。
>
> **DSH 版本要求**：任意 DSH 版本可装（未声明 `engines.dsh`）；运行时需 DSH 自带 Electron-as-node（≥ Node 22 语义）。

| 插件 id | 包名 | SPEC | 职责 |
|---|---|---|---|
| `dsh-suite-memory` | `@local/dsh-suite/memory` | 记忆插件 v6.4 | 四层记忆存取、检索与注入、变更治理与审计、会话上下文压缩 |
| `dsh-suite-toolrouter` | `@local/dsh-suite/toolrouter` | 工具路由与上下文管理 v1.6 | 工具注册与向量化索引、两段筛选、工具清单段装配、每轮决策日志、三级误筛兜底、直通模式 |
| `dsh-suite-evolve` | `@local/dsh-suite/evolve` | 进化引擎 v1.1 | 技能注册与索引、技能匹配与正文按需加载、偏好信号采集与归纳学习、技能包导入导出 |

三个插件**并存不接管**任何已装插件（`se-mem-router` / `dsh-context` / `billion-context` / `dsh-minimal-router` 等）：只读对方的决策日志做对齐诊断，绝不写对方数据。

---

## 安装

### 方式一：从 GitHub Release 安装（推荐，无需本机构建）

到 [GitHub Releases](https://github.com/tjypo/dsh-suite/releases) 下载最新版 `dsh-suite-<version>.tgz`，然后在 DSH 的任一 profile 下执行：

```pwsh
dsh plugin add ./dsh-suite-<version>.tgz
```

### 方式二：直接从仓库安装（需要 git + pnpm）

```pwsh
dsh plugin add https://github.com/tjypo/dsh-suite.git
```

### 方式三：本地目录（开发期）

```pwsh
dsh plugin --profile desktop add ‘D:\path\to\dsh-suite’
```

**安装前请备份** `~/.dsh/profiles/<profile>/package.json` 与 `cordis.patch.yml`。
安装只追加 `dsh.profile.bundles` 一项，**不修改** profile 现有的 `cordis.patch.yml`。

### 卸载

```pwsh
dsh plugin remove @local/dsh-suite
```

---

## 配置

三个插件的 config 都在 `cordis.patch.yml` 的对应行里（patch 会**替换整行 config**，不深度合并）：

```yaml
- insert:
    - id: dsh-suite-memory
      name: '@local/dsh-suite/memory'
      config:
        dataRoot: ''                 # 空 = 运行时解析
        selfCheckOnStart: true       # P0 门禁自检，写 state/gates/ 报告
        embedMode: 'hash-bow'        # hash-bow | python-sidecar | lexical-only
        modules: { trace: false, graph: false, curator: false, compress: false }
        fastpath: { enabled: false } # P3 开通
        console: { writeEnabled: false }   # P5 开通
        approval: { gate1: true, gate2: true, gate3: true }
```

| 键 | 默认 | 说明 |
|---|---|---|
| `dataRoot` | `''` | 数据根；空则运行时解析 |
| `selfCheckOnStart` | `true` | 启动时跑 P0 自检并归档门禁报告 |
| `embedMode` | `'hash-bow'` | 向量化档位（见下方「与 SPEC 的偏离」） |
| `modules.*` | 全 `false` | 后置模块开关，由对应阶段门禁开通 |
| `fastpath.enabled` | `false` | 快答与轻任务快道，P3 开通 |
| `console.writeEnabled` | `false` | 写操作，P5 开通 |

Config 载体是 **`@deepseek-ai/schemastery`**（宿主双闸门唯一同时满足的库）；**不要**在 `package.json` 加 dependencies。

---

## 与 SPEC 的显式偏离（必读）

1. **embed 默认档位不是 SPEC 钉死的 `bge-small-zh-v1.5` onnx_cpu**，而是纯 JS `hash-bow`。
   语义召回质量低于真实 embedding，但保证零推理进程、零模型体积、无 Python 依赖。
   需按 SPEC 字面实现时把 `embedMode` 配成 `python-sidecar`（需有 Python + 已装 `se-mem-router` 的模型目录）。
2. **向量不用 `sqlite-vec`**（`node:sqlite` 无 `vec0`），改纯 JS 暴力余弦 + `vec` BLOB 列。
   维度仍钉死 512，建表语句与 SPEC 逐字一致。
3. **UI 形态**：SPEC 要求插件页 + 诊断面板 / 治理工作台 / 统一看板。本包 v1.0 采用
   **host 侧 loopback 路由 + 独立 HTML 页**（`/dsh-suite/<plugin>/`），不依赖 `dsh.client`
   插件模块系统。统一看板聚合按 evolve M-10 延后至下版。
4. **「禁止工具全量加载」无法靠注册 tool provider 实现**（宿主 `dsh-tools` 已注册 global provider，
   providers 是叠加语义）。改用 `agent.ctx.tools.restrict({ allow })` 在 agent scope 内收窄。

---

## 自测

仓库内不含 `tests/`（开发期测试保留在维护者的本地副本），发布内容的打包校验请参考 `package.json` 的 `exports` 与 `files` 清单。

---

## 硬性纪律（写代码时逐条对照）

1. 数据只写自己的根；跨插件只读对方决策日志，绝不写对方数据。
2. 新增本地推理进程数为零（默认 `hash-bow`，不启 Python）。
3. 写入只经单一通道（`WriteChannel`），一律人工确认；追加型日志除外。
4. 决策日志只追加、单行 ≤ 4000 字节、启动校验尾行完整性。
5. 快答判定位于一切动作之前，纯本地、零模型调用、≤ 50 ms（硬超时 80 ms）。
6. **所有注入段必须 `interpolate: false`**（宿主会对 `{{var}}` 严格插值，未知引用抛错导致整次组装失败）。
7. 配置变更一律走写链路（备份、哈希校验、原子替换、审计），可撤销。
8. 冻结开关生效时全部写操作返回 `E_FROZEN`。
9. 不得接管已装插件。
10. 任何 hook / 通道异常都不得阻塞主对话：全部 try/catch + WARN 降级。

---

## v1.0.2 变更（2026-12-10 · 模型通道接通）

决策层从「只有规则层」变成「规则层 + 可选真实模型通道」，默认仍是零网络。

| 项 | 变更 |
|---|---|
| 请求构造 | `makeHttpProvider` 支持 `extra` 附加字段；默认带 thinking disabled 附加字段——推理模型的思维链对「选几个工具」没有价值，只是纯延迟与纯费用（实测同一问题 11.4 s / 593 token → 1.2 s / 8 token） |
| 兼容降级 | 网关若因未知字段返回 400/422，自动剥掉附加字段重试一次，不把「厂商差异」变成硬失败 |
| 新环境变量 | `DSH_SUITE_THINKING=disabled\|default`（默认 disabled）、`DSH_SUITE_PARAMS=<JSON>`（整体覆盖附加字段） |
| `model ping` | 从「只报配置」升级为**真实往返**：打一次 `/chat/completions`，报 `ok / latencyMs / sample`，失败退出码 1；`--no-live` 保持纯配置检查 |
| CLI 缺陷 | 修复 `out()` 在 Electron-as-node 下「退出码 0 但 stdout 为空」：改为 `writeSync(1, ...)` 同步写后再退出 |
| 复筛接线 | 包默认 patch 打开 `toolrouter.rescreen.enabled`；无 key 时自动退回规则层并打 WARN，有 key 才走模型 |

**配置方式（用户级环境变量，DSH 重启后继承）**

```
DSH_SUITE_API_KEY    模型网关密钥（不配 = 全链路规则层，零网络）
DSH_SUITE_API_BASE   默认 https://api.deepseek.com/v1
DSH_SUITE_MODEL      默认 deepseek-chat
DSH_SUITE_THINKING   disabled（默认）/ default
```

**验证**：`dsh-auto model ping` 返回 `live:true, ok:true` 即通道可用。

---

## License

MIT License —— 见 [LICENSE](./LICENSE)。
