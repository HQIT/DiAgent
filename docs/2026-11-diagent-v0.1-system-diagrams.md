# DiAgent v0.1 系统图：控制平面、任务与在线对话

本文用于查看已实现的 DiAgent 运行边界、调用链和状态契约，图与表按 `rewrite/dsh-v0.1 @ af9b884` 核对，更新于 2026-12-03。六张图的 PlantUML 源文件与 SVG 一同维护。

接口与部署以 [控制平面](control-plane.md) 为准，容器输入、文件协议和退出语义以 [Task 协议](task-protocol.md) 为准；接入选型与本地命令见 [README](../README.md)，共享装配背景见 [DSH 架构说明](2026-11-diagent-dsh-architecture.md)。本次为源码与本地绘图核验，不替代真实 Docker、DiOS 或上游服务联调。

## 1. 系统黑盒：三种接入与三张镜像

![控制平面、DiOS 与三张分层镜像](diagent-v0.1-diagrams/01-system.svg)

| 接入方式 | 实际入口与职责 | 镜像目标 / Compose 服务 |
| --- | --- | --- |
| 外部业务后端提交长任务 | Bearer HTTP/SSE 提交、查状态、取轨迹、下载、恢复与取消；调用方无需 SDK 或 Docker 权限 | `control` / `agent-control` 调度 `task-base` / `agent-task` |
| DiOS / 在线调用方发起对话 | OpenAI 兼容 `POST /v1/chat/completions`，返回 JSON 或 SSE；受管模式先核验本轮模型授权 | `service` / `agent-service` |
| DiOS / 自有容器调度器直接派发 | 调度方自行管理容器、授权与结果回收，传入 `TASK_CONFIG` 和 `DIAGENT_TASK_PROTOCOL_DIR`；可用 `DIAGENT_TASK_MODEL_SOCKET` 对接受管模型桥 | 直接启动 `task-base`，使用同一 Task 协议 |

`control` 独立基于 Node 24，运行依赖为控制器复制清单、`yaml`、Docker CLI 和系统证书 / curl，不继承 DSH runtime。`task-base` 与 `service` 继承同一裁剪后的 runtime；构建期移除 WASM Office 注册与实现、UI / 实验包及 source maps，保留 SDK 协议所需的 `dsh-office-kit`。`office-task` 仅是 `task-base` 兼容别名。专项 Office、科研或浏览器工具链由下游基于 `task-base` 派生。

控制平面通过 Docker-out-of-Docker（DooD）管理同级任务容器。Docker socket 只交给可信控制器，任务只挂自身的工作区、公共 profile、配置和协议子路径；支持 daemon 可见的宿主 bind 路径翻译或命名卷 `volume-subpath`。Windows Docker Desktop 使用 Linux 容器和原生 local jobs 卷承载 AF_UNIX socket，具体约束见 [DooD 挂载](control-plane.md#容器化控制平面与-dood-挂载)。

默认任务是 `--network none` 隔离容器，模型与 `host_tools` 经每任务 `model.sock` 和临时 `localGrant` 访问控制器。上游模型密钥、Webhook 地址 / 鉴权及私有账本不进入任务挂载。父或子 Agent 实际启用非空 MCP 配置时才选择 `DIAGENT_TASK_DOCKER_NETWORK`，网络访问范围由部署方限制；Streamable HTTP MCP 的上游凭据留在网关。service 的受管模型与 MCP 连接走其部署网络。

[SVG](diagent-v0.1-diagrams/01-system.svg) · [PlantUML](diagent-v0.1-diagrams/01-system.puml) · [镜像构建与裁剪](../docker/agent-task-dsh/Dockerfile)

## 2. 内部组件与共享装配

![DiAgent 内部组件与分层架构](diagent-v0.1-diagrams/02-components.svg)

| 边界 / 模块 | 实现位置与职责 |
| --- | --- |
| 控制器 HTTP / SSE | `src/task-api/server.ts` 路由、Bearer 和请求关联；`stream.ts` 续传 SSE / 轨迹快照；`multipart.ts` 二进制流式上传；`artifacts.ts` 安全句柄下载 |
| 任务编排与持久化 | `jobs.ts` 的 `TaskJobs` 管槽位、提交 / 恢复、终态和回收；`idempotency.ts` 持久提交指纹；`root-lock.ts` 的 `TaskRootLock` 约束任务根独占；`prune.ts` 离线保留清理 |
| 部署策略与模型池 | `profiles.ts` 读取公共 `<name>/agent-task.json` 和同级私有 `<name>.control.json`；`models.ts` 的 `ModelPool` 解析模型与环境凭据 |
| 每任务 broker 与宿主工具 | `broker.ts` 提供 AF_UNIX 模型 / 工具通道、授权撤销和 usage；`host-tools.ts` 的 `HostToolLedger` 在私有 `0600` 账本中以 fsync + rename 保存调用与参数指纹 |
| Docker 适配 | `docker.ts` 的 `TaskDocker` 使用 Docker CLI，生成挂载、网络与资源参数，启动、检查、停止和移除容器 |
| Task 入口 | `src/task/main.ts`、`config.ts`、`model-bridge.ts`、`result-protocol.ts`、`trace.ts` 管配置、模型桥、运行文件协议和退出码 |
| Service 入口 | `src/service/server.ts`、`chat.ts`、`chat-tool-events.ts` 管 Chat 和 SSE；`legacy-event.ts`、`legacy-sessions.ts`、`legacy-tools.ts` 保留兼容入口 |
| 共享 DSH 运行模块 | `src/dsh/profile.ts` 的 `writeTaskProfile` / `writeChatProfile` 生成补丁；`task-runtime.ts` 的 `runDshTask` / `runDshTurn` 管 SDK、会话树和收尾；受管 Task 通过 `task-child.ts` 限制子进程能力 |

官方 TS SDK 通过 stdio JSON-RPC 管理独立 DSH 子进程。内核保留 `llm-pi-ai`、`system-prompt`、`agent-loop`、`compaction-basic` 以及会话、存储、权限等基础设施；`profile.ts` 的 `sharedDisabled` 固定禁用 37 项内置插件，Files / Shell / Skills / MCP / Subagents 另按授权装配。`system-prompt` 关闭 Harness 身份前缀。

| DiAgent 插件 ID | 装配条件与职责 |
| --- | --- |
| `diagent-model-request` | Task / Chat 传递温度并在模型请求前限制步数 |
| `diagent-tool-selection` / `diagent-mcp-tool-selection` | 显式授权、具名角色及旧 MCP 名单的可见性过滤 |
| `diagent-tool-round-limit` | 设置 `max_tool_rounds` 时限制发起工具调用的模型步骤 |
| `diagent-task-file-scope` | Task 有文件工具需求时限制工作区写入与获准只读根 |
| `diagent-legacy-shell` / `diagent-shell-guard` | 前者适配旧 Shell；后者在有 Shell 的 Task 中默认检查直接 `rm` 的受保护目标，可配置关闭 |
| `diagent-loop-guard` | Task 默认启用重复 / 错误 / 双循环保护；连续无进展拒绝步骤达阈值时熔断，可配置关闭 |
| `diagent-host-tools` | 宿主授权工具经模型桥调用 `/tools/call` |
| `diagent-task-trace-stream` | Task 开启 Token trace 时记录全树文本 / 推理增量 |
| `diagent-task-agent-resources` | 具名子 Agent 的独立 Skill / MCP 资源装配 |
| `diagent-publish-event` | 启用且获准时注册 `publish_event`，详见图 5 |
| `diagent-chat-history` / `diagent-chat-stream` | Chat 有历史时注入历史；纯问答流式请求桥接文本增量 |

具名子 Agent 以 `delegate_<name>` 调用，使用任务模型及各自的工具 / Skills / MCP；关闭泛化 `tool-subagent`。省略 Task 工具名单保留兼容默认，显式空名单关闭主 Agent 常规工具，但已配置的具名委托仍可用。Chat 不装配文件和子 Agent 能力。

[SVG](diagent-v0.1-diagrams/02-components.svg) · [PlantUML](diagent-v0.1-diagrams/02-components.puml) · [装配源码](../src/dsh/profile.ts)

## 3. 一次性任务：控制平面与隔离协议

![一次性任务完整链路](diagent-v0.1-diagrams/03-task-sequence.svg)

`POST /v1/tasks` 接受 JSON 或二进制 multipart，按 profile 的私有上限校验模型、工具、预算、trace 和暂停授权。可选 `Idempotency-Key` 对规范输入与上传字节摘要去重：相同载荷返回原任务及 `X-Idempotent-Replayed: true`，不同载荷且原任务仍存在则返回 409。创建任务返回 202 和 `Location`。

执行容器读取 `TASK_CONFIG=/run/diagent/task.json`，协议目录为 `/run/diagent/protocol`，模型 socket 为该目录下的 `model.sock`。控制器显式设置 `OUTPUT_DIR=/workspace/output`，文本副本位于 `run-task/`；调度器直接使用协议且未指定输出根时，默认文本目录则在协议目录内。交付物需写入工作区。任务不包含供应商模型密钥，模型桥将本地 HTTP 请求转到宿主 AF_UNIX broker。

`host_tools` 只由私有策略定义。容器只获得选中工具的 schema；broker 经 `call_id`、参数指纹和预算检查，先耐久登记 `started` 再单次调用 Webhook。已完成调用重放保存结果，中断后结果未知的变更调用拒绝自动重放。宿主工具与具名子 Agent 不可组合。

| 控制平面接口（均以 `/v1/tasks` 为根） | 当前行为 |
| --- | --- |
| `POST /v1/tasks` | JSON / multipart 提交，可选幂等键；私有策略约束覆盖；并发满返回 429 |
| `GET /v1/tasks`、`GET /v1/tasks/{id}` | 有界列表与状态查询；按可用信息返回 steps、summary、error_code、usage 等 |
| `GET /v1/tasks/{id}/events?view=progress` | SSE 根会话进度，来自 `events.ndjson` |
| `GET /v1/tasks/{id}/events?view=trace` | SSE 全会话树轨迹，来自 `trace.ndjson`；trace 关闭时 409 |
| `GET /v1/tasks/{id}/trace` | NDJSON 完整行快照，支持 `after_seq` 与 `download=1` |
| `GET /v1/tasks/{id}/artifacts`、`/artifacts/{path}` | 当前段终态且容器已停止时列出 / 下载部分产物；读取与恢复互斥 |
| `POST /v1/tasks/{id}/resume` | 已获准的 paused 任务续跑；重新检查策略、模型、镜像名与 ID、槽位与在途下载 |
| `DELETE /v1/tasks/{id}` | 幂等取消；撤销 broker 后记录 cancelled，再停止与移除容器 |

SSE 支持 `Last-Event-ID` / `after_seq`，仅发送完整有效 NDJSON 行，终态排空后关闭；没有发送 `finished` 时合成 `task_end`。Trace 有 `off / standard / full` 等级和可选文本 / 推理 Token 增量；进度与 trace 都忽略历史工具结果的非 append 替换。恢复会重置两份流及游标，需先归档旧段，再从新段 `after_seq=0` 订阅。

[SVG](diagent-v0.1-diagrams/03-task-sequence.svg) · [PlantUML](diagent-v0.1-diagrams/03-task-sequence.puml) · [控制平面契约](control-plane.md) · [Task 协议](task-protocol.md)

## 4. 常驻 Chat、受管推理与 SSE

![常驻对话服务、受管代理与 SSE](diagent-v0.1-diagrams/04-chat-sequence.svg)

调用方每轮提交完整文本 `messages`、`model`、`tool_selection.tool_ids` 和可选 `stream`；预算放在 `custom_fields.reasoning.recursion_limit`（默认 100）及 `max_tool_rounds`。受管模式通过 `X-DiAgent-Model-Grant` 下发单轮授权，可用 `X-DiAgent-Model-Context-Length` 下发窗口大小。

代理地址来自 `DIAGENT_MODEL_PROXY_URL`，容器身份来自 `DIAGENT_MODEL_PROXY_AGENT_ID`。启动模型和工具前，服务向代理的 `POST /grants/check` 发送 `{agent_id,model}` 核验授权。204 表示无需 MCP 配置；200 可带 `mcp_servers`。通用服务器配置支持 URL、可选 token / headers；DiOS 兼容格式为 `grant_id / token`，据代理路径定位 MCP 网关。模型继续请求部署代理的 `/chat/completions`，供应商凭据留在代理侧。

`writeChatProfile` 装配最小内核、`model-request` 和 `tool-selection`，按授权加载 Shell / Skills / MCP / `publish_event`，按需加载历史、纯文本流及工具轮次限制插件。Shell 请求会检查本地与遗留工作区中的模型凭据和独立 MCP 凭据，发现后拒绝执行。

| 输出 | 映射 |
| --- | --- |
| 纯问答 SSE | 逐段 `chat.completion.chunk`，文本放在 `delta.content` |
| 启用工具的 SSE | 按模型步骤发送文本；带工具调用步骤的文字进入 `delta.reasoning_content` |
| `event: tool_call` | `tool_call_start / tool_call_end / tool_call_error`，携带调用 ID、工具名及有界预览 |
| `event: event_approval` | `publish_event` 返回 `approval_required` 且事件 ID 合法时发送 |
| DiOS CLI `pending_hil` | Shell 工具结果供 DiOS 消费并映射为 `hil`；与事件 API 的审批提示分别处理 |
| 成功 / 失败 | 成功以 `finish_reason: "stop"` 和 `[DONE]` 结束；非流式返回 completion JSON。已开流失败发 `data: {error}`，未开流失败返回 HTTP 错误 |

常驻容器复用 HTTP 服务，每轮创建并回收 DSH 子进程；断连或整体超时取消本轮执行。独立部署仍支持本地模型目录、旧 `/v1/events`、`/v1/tools` 和进程内 `/v1/sessions` 兼容入口；受管模式拒绝旧会话和工具目录接口，历史与目录由宿主管理。详见 [README 常驻服务](../README.md#typescript--dsh-常驻服务试点)。

[SVG](diagent-v0.1-diagrams/04-chat-sequence.svg) · [PlantUML](diagent-v0.1-diagrams/04-chat-sequence.puml) · [Chat 实现](../src/service/chat.ts)

## 5. 业务事件发布与 DiOS 路由

![publish_event 插件与 DiOS 路由](diagent-v0.1-diagrams/05-event-sequence.svg)

`diagent-publish-event` 注册 `publish_event(event_type,source,subject?,data?)`。Task 在协议 / socket 模式下默认关闭 `DIAGENT_ENABLE_DIOS_EVENTS`；显式 true / false 优先，旧非协议 Task 省略开关时保留开启的兼容默认。显式工具名单须包含 `publish_event`；Chat 同样按工具授权并遵循部署开关。控制平面启动的任务固定设置该开关为 false。

插件使用 `DIOS_API` 和专用 `DIAGENT_EVENT_ACCESS_TOKEN`，以 Bearer 调用 DiOS；不读取全局 `DIOS_ACCESS_TOKEN`。它先 `GET /api/os/events/catalog`，再 `GET /api/os/connectors/source-patterns`，校验事件已注册、来源规则匹配且该来源允许该类型。检查通过才单次 `POST /api/os/events/manual`；目录请求 20 秒、发布请求 30 秒，均禁止重定向且不自动重试。

| 结果 | 插件 / 调用方行为 |
| --- | --- |
| 本地目录 / 来源检查拒绝 | 返回 `[publish_event rejected]`，不提交事件 |
| `dispatched` | 返回 `ok:true`、事件 ID、状态和匹配信息；目标任务由 DiOS 单独跟踪 |
| `approval_required` | 保留状态与事件 ID；Chat 可发 `event_approval` |
| `denied / failed` | 返回 `ok:false`，错误有界并遮盖事件凭据 |
| 其他字符串状态 / 请求异常 | 其他状态原样保留，非 denied / failed 时 ok 为 true；HTTP、网络、JSON 错误返回 `[publish_event failed]`，取消向 DSH 传播 |

事件审批、订阅匹配、去重及后续调度由 DiOS 决定。该插件返回发布结果，不等待目标 Agent 的最终产物。

[SVG](diagent-v0.1-diagrams/05-event-sequence.svg) · [PlantUML](diagent-v0.1-diagrams/05-event-sequence.puml) · [插件实现](../src/dsh/plugins/publish-event.ts)

## 6. 控制平面生命周期与容器退出

![任务全生命周期状态机](diagent-v0.1-diagrams/06-task-lifecycle.svg)

六种 `TaskRecord.status` 为 `starting / running / paused / completed / failed / cancelled`。后四种结束当前容器段，paused 可恢复。`result.json` 只表达执行器的 `completed / paused / failed`，取消与容器回收由控制器管理。

| 路径 | 实现条件与副作用 |
| --- | --- |
| 新提交 → starting → running | 校验并预留槽位，保存状态；Docker 启动成功后写 running |
| starting → failed | 启动失败，或对账发现 created / 缺失容器；丢失 broker 的运行孤儿也失败 |
| running → completed | 正常协议为 exit 0 + result completed；实现还保留 exit 0 且结果状态不是 failed / paused（包括缺少文件）的兼容兜底 |
| running → paused | 正常路径为获准 `pause_on_limit`、达到步数上限、exit 0、result paused，并生成 UUID `checkpoint_ref`；撤销 broker、回收当前容器、释放槽位 |
| paused → starting → running | `POST /resume` 要求有效检查点、原暂停授权、当前策略与预算、模型和镜像检查通过且无在途产物读取；新 localGrant，沿用工作区、dsh-home 和私有工具账本 |
| running → failed | 步数、循环熔断、超时、配置 / 模型执行错误、非零退出等；控制器重启丢失活动 broker 时为 `control_plane_restarted` 并停止孤儿容器 |
| starting / running → cancelled | DELETE 等待启动处理完成，撤销并关闭 broker，再原子保存 cancelled 与回收标志，执行 `docker stop -t 5` / `rm` |
| 已结束段 → 保留清理 | 离线 `npm run task-api:prune`，按年龄删除 completed / failed / cancelled；paused 需 `--include-paused`；共享根锁且跳过 stopPending / cleanupPending |

恢复内部会先保存 starting，不能省略这次持久状态转换。状态收集 `TaskJobs.#finish` 按退出码与结果状态接纳 paused，恢复时才进一步验证暂停授权和检查点；starting 在对账时若容器已退出，也会使用同一终态收集逻辑，可能直接结束为 completed / paused。

`loop_detected` 表示按 Agent 统计的连续有循环守卫拒绝且没有非拒绝工具进展的步骤达到阈值；下一次模型请求前失败，检查点模式也不暂停。工具轮次限制则可拒绝超额工具并让模型继续回答。

| Task 进程退出码 | 文件协议语义 |
| --- | --- |
| 0 | completed 或 paused |
| 1 | 执行失败，如 step_limit、loop_detected、timeout、interrupted、engine_error |
| 2 | 配置错误 invalid_config |

控制器要求退出码 0 才接纳完成或暂停，协议失败码透传为 `error_code`。日志 / 最终答案文本副本 I/O 失败仅诊断，不改变真实执行终态。

正常段结束撤销 broker 并尝试移除容器；取消和重启孤儿先停止再移除。停止失败保留 `stopPending`、继续占槽并禁止产物读取；停止成功后释放槽位，即使 `rm` 失败仍保留 `cleanupPending` 供查询、后台扫描或重启对账重试。终态重复 DELETE 返回原记录，包含 paused，不覆盖已完成结果。恢复沿用宿主工具账本与跨段配额，usage 跨段累计；原流文件和游标不沿用。

保留 CLI 必须在控制器停止后获取同一个 `TaskRootLock`，只删到期且无待停止 / 回收标志的记录，并清理指向已不存在任务的幂等索引。图中最终符号表示记录被删，不是额外任务状态。

[SVG](diagent-v0.1-diagrams/06-task-lifecycle.svg) · [PlantUML](diagent-v0.1-diagrams/06-task-lifecycle.puml) · [任务编排](../src/task-api/jobs.ts) · [离线保留](../src/task-api/prune.ts)

## 本地重绘与核验

在仓库根目录执行：

```powershell
java -jar .cache/plantuml.jar -tsvg -charset UTF-8 docs/diagent-v0.1-diagrams/*.puml
git diff --check
```

组件 / 系统 / 状态图使用 Smetana，无需 Graphviz dot。SVG 应能作为 XML 解析，具有非零尺寸与 viewBox，不包含 PlantUML 错误画面，并逐张检查文字、分组和箭头布局。源文件保留统一的 Microsoft YaHei 字体、浅色填充和无阴影样式。
