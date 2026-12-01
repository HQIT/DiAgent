# Task 运行时兼容性说明（2026-11）

本文给其他以 DiAgent 为底座的调度器/镜像项目看，说明本轮 Task 运行时改动的兼容边界。

2026-12 兼容性更新：内置 WASM `office` 授权已退场，Task 配置与独立 HTTP profile 均拒绝它。下文关于 Office 的授权条件仅为历史记录；原生 LibreOffice 业务镜像应分别授权 `skill`、`shell` 和文件工具。当前能力装配规则见 [README](../README.md#独立任务-http-接口)。

## 当前状态

- 镜像只在本地构建，尚未推送任何 registry。
- 当前 ChatECNU 网关未上生产；本文不涉及线上部署。
- 通用任务构建目标为 `task-base`，常驻入口为 `service`；两者共享裁剪后的纯净 `runtime`。旧的重型 `task` 目标已移除。`office-task` 是 `FROM task-base` 的兼容别名，继承完整任务入口、`/run/diagent` 和七项能力标签，原生 LibreOffice 与字体由业务镜像提供。

本地验证镜像：

```text
diagent-office-runtime:verify-t5
chatecnu/diagent-office:verify-t5
```

## 改动与兼容性

| 改动 | 对其他项目的影响 | 需要做什么 |
| --- | --- | --- |
| 新增受管模型 Unix socket | 纯增量。原有 HTTP `base_url` + `DIAGENT_TASK_MODEL_REFRESH_PATH` 路径保留 | 不需要改动；想用 socket 时设置 `DIAGENT_TASK_MODEL_SOCKET` |
| 受管模型与 refresh 解耦 | `shell`、文件、Office、宿主工具改为按“socket 或 refresh”判断 | 原来只传 refresh 的调用方式不变；不再需要伪造 refresh 文件 |
| `result.json` v2 | 新增 `error_code`，保留 v1 `error` 字段；退出码仍为 0/1/2 | 新代码优先读 `error_code ?? error`；旧代码继续读 `error` 即可 |
| 配置失败也写 `result.json` | 调度器能拿到 `invalid_config`，不再只能看 stderr/退出码 | 建议先读结果文件，再回退退出码 |
| 通用 skill 事件 | `skill` 名从参数解析，不再写死 `office-*` | 使用 `skill` 字段的消费方无需改；可收到任意合法 skill 名 |
| 递归产物清单 | `artifacts` 可包含 `output/run-task` 子目录文件 | 按相对路径处理，不要假设只有一层 |
| `task-base` / `service` 构建目标 | 双纯净底座共享运行时，不预装中文字体或 Python Office venv；Compose 服务名、默认镜像名和发布仓库名保留 | 使用 `target: task-base` 或 `service`；现有 `target: office-task` 可继续使用，删除下游重复裁剪脚本 |
| Task schema/协议文档 | 纯文档和测试，不改变运行时行为 | 可参考 `docs/task-protocol.md` 和 `schema/*.json` |

## 对其他 DiAgent 项目的最小检查清单

1. 仍使用 `TASK_CONFIG` 和 `DIAGENT_TASK_MODEL_REFRESH_PATH`：不需要改。
2. 解析 `result.json`：允许 `version: 1|2`，优先 `error_code`。
3. 构建原生 Office 任务镜像：以 `task-base` 或兼容别名 `office-task` 为基础，安装业务所需的原生 LibreOffice、字体和 Python 包；不要在产品仓库里直接改 `node_modules`。
4. 自定义镜像标签：当前 ChatECNU 网关要求 `org.hqit.diagent.model-socket=1`；其他宿主仍可使用自己的 refresh/run.mjs 模式。
5. 自定义技能：继续走 `DIAGENT_TASK_CUSTOM_SKILLS=true` + `task.extra_skill_roots`，无变化。

## 构建期裁剪与依赖边界

完整删除清单及七项能力标签见 [README](../README.md#typescript--dsh-一次性任务试点)。裁剪函数只用于独立安装树，测试使用项目内临时 fixture，不修改开发用 junction。

锁定的 DSH `0.2.2-rc.3` 静态核查依据：

- `dsh/lib/bin.js` 动态进入 CLI，`profile-boot-*.js` 通过 `dsh-app-boot` 与 `dsh-official-bundles` 选择 profile；`dsh-official-bundles/lib/index.js` 的 `sdk` 模板只装配 `dsh-base` 和 `dsh-sdk-app`。Web/ACP 和实验 bundle 是其他 profile 或可选配置中的包名字符串，不是 CLI 的顶层 import。
- `dsh-base/cordis.patch.yml` 和 `dsh-sdk-app/cordis.patch.yml` 不注册候选 UI/实验包。保留模块的服务端 `lib` 运行文件未发现对这些候选包的直接 import/re-export/require；部分保留包的浏览器 `client.js` 引用 UI 包，该浏览器资源不属于 SDK 启动链路。`dsh-client-connection`、`dsh-client-modules`、`dsh-plugin-manager` 等非候选基础设施保留。
- `dsh-app-boot/lib/index.js` 的 `collectInstallationScopePackages` 在安装依赖目录缺失时跳过该项；裁掉未加载的可选包不会单因安装清单扫描而阻止 SDK 启动。
- `dsh-sdk-client/lib/index.js` 使用 SDK 协议与 Session，Office remote 协议依赖的 `dsh-office-kit` 保留；只移除 Office 的 SDK 注册、技能/工具实现和 LibreOffice WASM 后端。
- `dsh-subprocess-local/lib/index.js` 的 `createLazyRequire("node-pty", import.meta.url)` 仅在 `spawnTerminal()` 中调用，普通进程通过 `spawn()` 管道执行；非 PTY Shell 不要求原生终端包。`sherpa-onnx-node` 由实验语音包 `dsh-experimental-speech-to-text-sensevoice/lib/worker.js` 加载，随实验包一并裁掉。
- `ajv` 虽也列于本项目开发依赖，但 `dsh-app-boot` 的生产依赖仍提供它；CI 中 schema 测试可使用生产树。CI Task 测试清单与 `package.json` 的 `test:task` 一致。

本地验证只能证明 fixture 裁剪行为和未裁剪开发树的功能回归；裁剪后 `dsh --profile sdk`、Linux Shell、socket/UID 隔离及容器全量回归仍需由操作者构建 Linux 镜像验证。更新依赖时必须复核这些静态边界并运行镜像回归。

## 回滚

- 运行时回滚点：`3440411`（schema/事件改动前）或 `b761f8e`（本轮改动前）。
- 镜像回滚点：保留切换前本地镜像 tag 即可；本轮没有推送远端。
- 网关侧回滚：父仓库子模块指回旧 commit，即可恢复旧 `run.mjs + model-refresh.json` 兼容分支。

## 不在本文范围

- 生产镜像推送、registry 配置、网关重启。
- ChatECNU 的 OSS、Redis 续跑、SSE 和任务中心字段。
- 其他项目的业务提示词、交付格式和部署拓扑。
