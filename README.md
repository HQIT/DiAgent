# DiAgent

DiAgent 在隔离的 Docker 容器中运行基于 TypeScript + DeepSeek Harness（DSH）的智能体执行引擎，提供三张职责清晰的分层镜像与标准 HTTP/SSE 接口，供多套下游业务系统复用。迁移与验收进度见 [v0.1 待办](docs/TODO.md)。

## 外部项目如何接入（场景选型）

### 1. 三张核心镜像

| 镜像目标（`docker/agent-task-dsh/Dockerfile`） | Compose 服务 | 职责 | 依赖特征 |
| --- | --- | --- | --- |
| `control` | `agent-control` | **零接入包任务控制平面**（HTTP + SSE 调度、模型代理、轨迹流、宿主工具 Webhook、断点续跑） | 轻量（Node 24 + `yaml` + 静态 Docker CLI，**不含 DSH / Python / bubblewrap**） |
| `task-base`（别名 `office-task`） | `agent-task` | **纯净一次性任务执行底座**（最小内核 + 按授权按需加载 Files / Shell / Skills / Subagents） | 裁剪了内置 WASM Office、桌面/遥测与重型字体，默认 `--network none` 断网沙箱 |
| `service` | `agent-service` | **常驻在线对话服务**（OpenAI 兼容 `POST /v1/chat/completions` + SSE） | 与 `task-base` 共用已裁剪的最小运行层 |

### 2. 按场景选择接入方式

| 业务场景 | 推荐接入模式 | 调用方依赖 | 权威文档 |
| --- | --- | --- | --- |
| **绝大多数外部项目 / 任意语言后端（Python / Go / Java / TS）调用后台沙箱长任务**（代码、数据分析、文档生成、深度检索、带文件输入/产物输出） | **零接入包控制平面（推荐）**：部署 `agent-control` + `task-base`，业务方仅调 HTTP + SSE | **零 SDK、零 Docker 权限**，仅需 Bearer Token 与 HTTP 客户端 | [控制平面权威文档](docs/control-plane.md)（唯一事实源） |
| **Web Chat / 在线多轮对话**（同步流式回答 + 可选 `shell`/`skill`/`mcp` 工具） | **常驻对话服务**：部署 `agent-service`，按 OpenAI 兼容格式调用 `POST /v1/chat/completions` | 标准 OpenAI HTTP/SSE 客户端 | [TypeScript / DSH 常驻服务试点](#typescript--dsh-常驻服务试点) |
| **平台级自研容器调度器**（如 DiOS，需自行管理容器生命周期、事件审批流、租户配额与模型网关） | **直连执行底座**：调度方直接启动 `task-base` 容器并挂载 `DIAGENT_TASK_PROTOCOL_DIR` 与 `AF_UNIX` 模型桥 | 宿主机 Docker 调度权 + 模型代理 | [Task 协议](docs/task-protocol.md) · [运行时兼容性](docs/2026-11-task-runtime-compatibility.md) |

### 3. 外部项目接入控制平面的 4 个步骤

1. **配置模型池与 Profile**：在宿主机准备 `models.yaml`（模型凭据通过 `api_key_env` 注入控制平面内存，绝不进容器）和 `profiles/<name>/agent-task.json`（公开提示词/Skills/工具白名单）+ 同级 `profiles/<name>.control.json`（私有镜像、资源上限、模型白名单、Trace 策略与可选 `host_tools` Webhook）。
2. **启动控制平面**：执行 `docker compose build agent-control agent-task && docker compose up -d agent-control`，访问 `GET http://127.0.0.1:8001/health` 确认就绪（Linux 与 Windows Docker Desktop 均原生支持 `AF_UNIX` 断网沙箱）。
3. **提交任务并消费实时进度 / Trace**：
   - `POST /v1/tasks` 支持 `application/json`（文本文件）或 `multipart/form-data`（二进制文件流式上传，默认上限 100 MiB），可在 Profile 上限内按次收窄 `tool_ids`、预算或切换 `trace_level`（`off`/`standard`/`full`）与 `trace_stream_tokens`（步骤级 + 可选 Token 级流式增量）。
   - 订阅 `GET /v1/tasks/{id}/events?view=progress|trace`（SSE，支持 `Last-Event-ID` 断线续订）或拉取 `GET /v1/tasks/{id}/trace` 事后回放；需要中止时调用幂等 `DELETE /v1/tasks/{id}`。
4. **回收结果与产物**：轮询或等待终态后读取 `GET /v1/tasks/{id}`（含 `steps`、`summary`、`error_code`、`usage`），经 `GET /v1/tasks/{id}/artifacts` 与 `/artifacts/{path}` 下载产物文件。

> 完整接口字段、错误码、Webhook 幂等账本、断点续跑与部署细节统一以 [docs/control-plane.md](docs/control-plane.md) 为准。

### 4. 扩展下游专项镜像（如 Office / 科研 / 浏览器）

公共 `task-base` 刻意保持最小纯净底座（内置 WASM Office 已退场）。需要原生 LibreOffice、字体或专属工具链的业务，在下游仓库基于 `task-base` 分层派生即可：

```dockerfile
FROM <registry>/agent-task:<tag>
RUN apt-get update \
    && apt-get install -y --no-install-recommends libreoffice fonts-noto-cjk \
    && rm -rf /var/lib/apt/lists/*
```

构建后无需修改控制平面代码，只需在对应业务的 `profiles/<name>.control.json` 中设置 `"image": "<你的专项镜像>"`，同一套 `agent-control` 即可同时调度通用 `task-base` 与多个专项业务镜像。

---

其它架构与发布参考：[架构设计](docs/2026-11-diagent-dsh-architecture.md#基础与两种默认配置) · [镜像发布与 Reviewer 验收](docs/2026-11-reviewer-cutover.md)。

## Task 结果协议

调度器可设置 `DIAGENT_TASK_PROTOCOL_DIR`，把一次性任务的运行事件写入 `events.ndjson`，并原子发布 `result.json`。结果含协议版本、终态、步数和可选产物清单。产物路径相对于工作区。协议不影响未设置该环境变量时的原有 CLI 文本输出。字段定义、环境变量和兼容矩阵见 [Task 协议](docs/task-protocol.md) 与 [运行时兼容性说明](docs/2026-11-task-runtime-compatibility.md)。

本地工具任务可通过 `task.on_step_limit: "pause"` 或 `DIAGENT_TASK_PAUSE_ON_LIMIT=true` 启用检查点。仍需 `DIAGENT_TASK_PROTOCOL_DIR`、工作区内的输出目录及本地工具授权；普通 MCP、事件提交和具名子 Agent 不支持该暂停路径。达到步数上限时，Task 在下一次模型请求前停止并返回 `paused` 和 `checkpoint_ref`。调度器须保留同一协议目录及任务工作区，并确保两段不会并发执行。批准后使用原镜像和模型，在相同目录下带 `DIAGENT_TASK_RESUME_SESSION` 启动下一段。该机制从已保存的对话和工具结果继续处理，外部进程不属于检查点范围。显式 `task.on_step_limit: "fail"` 优先于环境变量，超限返回 `failed / step_limit`，与恢复会话同时配置时报配置错误；省略该字段保留原环境变量行为。

受管任务可显式设置 `DIAGENT_TASK_HOST_TOOL_BRIDGE=true`，通过 `task.host_tools` 声明具名业务工具的 `name`、`description` 和原始参数 JSON Schema `parameters`，并在 `task.tool_selection.tool_ids` 中逐项批准。该入口要求受管模型入口（Unix socket 或刷新路径）和回环地址的任务代理。原生插件通过代理的 `POST /tools/call` 转发真实 `call_id`、`tool`、`arguments`，传递取消信号，不自动重试业务调用。模型及外部服务凭据由隔离代理或宿主保管，不写入工具 schema。

开启宿主工具检查点意味着调用调度器负责持久收据和外部副作用核对：同一调用恢复使用原结果，未知完成状态不能自动重提，发布或保存安全暂停前须停止所有未结算调用。SDK 不替宿主完成此事务判断，普通 MCP、事件提交和具名子 Agent 仍不允许使用该检查点路径。

宿主固化的只读技能快照可通过 `task.extra_skill_roots` 增补当前镜像的已选技能根，须同时设置 `DIAGENT_TASK_CUSTOM_SKILLS=true` 并显式批准 `skill`，不能与具名子 Agent 共用。宿主须按 profile 白名单固化包，校验 frontmatter 名称与授权目录一致，使用小写 kebab-case，拒绝与内置技能重名，并在恢复时核对原内容与安全权限。额外根须只读挂载；任务文件不能自行开放新的宿主目录。

恢复已选技能时会核验并复用原私有链接视图。根目录被替换成链接、出现未授权条目或链接真实目标变化时拒绝启动，不删除或覆盖无法核对的文件；宿主仍负责保持检查点原授权和只读快照。


## TypeScript / DSH 常驻服务试点

使用 Node.js 24.9 或更高版本。执行 `npm run build` 后运行 `npm run service:dsh`，服务在端口 `8000` 提供 `GET /health`，响应为 `{"status":"healthy"}`。执行 `npm run test:service` 验证 HTTP 契约。

`DIAGENT_SERVICE_HOST` 默认 `0.0.0.0`，`DIAGENT_SERVICE_PORT` 默认 `8000`（允许 1..65535 的整数）。`DIAGENT_CHAT_TIMEOUT_MS` 设置单轮 Chat 超时，默认 `290000` 毫秒，允许 1..2147483647 的安全整数；非法超时在创建服务时同步报错，非法端口在入口监听前报错。

`POST /v1/chat/completions` 默认返回 JSON，文本在 `choices[0].message.content` 中。设置 `stream: true` 后，通过 SSE 的 `choices[0].delta.content` 逐段返回文本，成功时发送 `finish_reason: "stop"` 和 `[DONE]`。首段发出后模型出错时，SSE 发送含 `error` 的数据帧并结束，DiOS 沿用其部分文本保存行为。

多轮请求由调用方在 `messages` 中按顺序传入可选的开头系统消息、历史 `user` / `assistant` 文本和本轮 `user` 文本。DiOS 会从数据库组装历史。模型从 `LLM_MODELS_CONFIG_PATH` 指定的 YAML 加载，工作区由 `AGENT_WORKSPACE` 指定。请求可指定模型，也可使用部署配置的默认模型或唯一已配置模型。省略系统消息时使用 `AGENT_SYSTEM_PROMPT`。

DiOS 配置的 `capabilities.reasoning` 会通过 `custom_fields.reasoning` 下发到 Chat。`recursion_limit` 默认 100，DSH 在发送生成请求前拦截超额 Chat 步骤，即使 SSE 客户端暂停读取也会生效。`max_tool_rounds` 限制发起工具调用的模型步骤，同一步中的多个调用共用一次额度。超额工具调用会在执行前被拒绝，该轮仍可完成回答。两个预算都接受 JavaScript 安全整数范围内的正整数。旧 `reasoning.middleware` 字段可随请求保留，DSH 按部署的 profile 选择插件。

DiOS 启用受管模型时，容器配置改用 `DIAGENT_MODEL_PROXY_URL` 和 `DIAGENT_MODEL_PROXY_AGENT_ID`。调用方在每轮请求指定 `model`，通过 `X-DiAgent-Model-Grant` 传递短期凭据，可用 `X-DiAgent-Model-Context-Length` 传递模型上下文长度。DiAgent 先向代理的 `POST /grants/check` 核验模型和容器自身的 Agent ID，再调用 OpenAI 兼容的 `/chat/completions`。工作区无需模型目录，供应商密钥由调用方的调度服务保管。仍需从挂载中移除旧凭据文件。独立部署可继续使用本地模型目录。

在线请求通过 `tool_selection.tool_ids` 选择 `shell`（Linux 镜像）、`publish_event` 和 `skill`。省略或传空列表时使用纯问答。`shell` 使用 DSH 的工作区写入策略。启用 `shell` 的请求在模型目录、工作区遗留的 `models.yaml`、`LLM_OPENAI_API_KEY` 或 `OPENAI_API_KEY` 内发现模型 API 凭据时会被拒绝。纯问答仍可使用这些部署凭据。`publish_event` 使用部署配置的 `DIOS_API` 和事件专用凭据，并遵循 `DIAGENT_ENABLE_DIOS_EVENTS`。启用 `skill` 时，DSH 从 `SKILLS_DIR` 发现 `DIAGENT_SKILL_NAMES` JSON 数组指定的 Skills。受管模式由 DiOS 注入这两项，并逐目录只读挂载。

DiOS 在受管 Chat 和常驻 A2A 中按 Agent 分配将 `mcp` 放入 `tool_selection.tool_ids`。DiAgent 校验轮次授权后，通过 DiOS 网关装配获准的 Streamable HTTP MCP。网关筛选工具发现与调用，供应商凭据留在 DiOS。Tool selection 为空时保持纯问答。常驻网关按轮次绑定上游会话，到期或结束后撤销授权，并尝试关闭已绑定的上游会话。常驻网关不开放独立的 MCP GET SSE。

其他宿主可在可信模型代理的 `/grants/check` 响应中返回 `mcp_servers: { "ledger": { "url": "https://host/mcp", "token": "optional-token", "headers": { "X-Host": "tenant-a" } } }`，服务名使用 1..32 位字母、数字、下划线或连字符。URL 必须为无用户信息的 HTTP(S) 地址；token 遵循[任务模型凭据规则](docs/task-protocol.md#模型入口)，headers 必须为字符串值的纯对象，header 名非空且无 CR/LF，同时提供 token 和任意大小写的 Authorization header 会被拒绝。通用格式支持任意合法模型代理路径，例如 `/llm/v1`。省略 URL 时继续接受 DiOS 的 `{grant_id, token}`，由模型代理的 `/api/internal/model-proxy/v1` 路径定位 MCP 网关，token 同样接受 JWT 等安全 Bearer Token。

带工具的 SSE 使用 `event: tool_call` 发送工具开始、结束或失败。如果 DiOS 把已发布事件置为待审批，发送 `event: event_approval` 及 `event_id`。启用工具时，模型每步结束后发送该步文本，附带工具调用的步将文本置于 `delta.reasoning_content`。纯问答仍逐段发送。

### 旧常驻接口

独立常驻服务在同一信任域内兼容以下调用，底层由同一个 DSH 执行器完成推理。

| 旧接口 | TypeScript 服务的行为 |
| --- | --- |
| `POST /v1/events` | 接收 CloudEvent，等待单轮执行结束，返回 `status: "processed"`、`event_id` 和 `response`。独立服务使用部署模型，受管容器需要 `X-DiAgent-Model-Grant` 和对应的 `?model=`（或部署模型默认值）。DiOS 的业务事件入口仍负责路由和任务状态。 |
| `GET /v1/tools` | 读取部署的 Streamable HTTP MCP 配置 `MCP_CONFIG_PATH`，默认 `configs/mcp_servers.json`。返回 `{tools,total}`，原始工具名可填入 Chat 的 `tool_selection.tool_ids`。目录省略和内置名冲突、跨服务同名或无法无损映射为 DSH 名称的工具。 |
| `POST /v1/chat/completions` 的 `session_id` | 同一独立服务进程内拼接历史，流式或非流式成功完成后保存本轮。省略 ID 时由调用方管理历史。 |
| `GET /v1/sessions`、`GET/DELETE /v1/sessions/{id}` | 列出、读取或删除进程内的旧会话。会话重启后清空，默认闲置 24 小时过期，每会话最多保存 50 条消息，沿用 `SESSION_TTL` 和 `MAX_HISTORY_MESSAGES`。 |

在受管容器中，使用 DiOS 的 Chat 会话 API 和 Registry MCP 工具目录。目录读取独立于运行时轮次授权，避免提前占用同一轮 MCP 会话。独立服务的旧会话和 MCP 工具目录沿用可信调用方边界。若部署 MCP 文件含连接 headers、URL 用户信息或查询参数，独立服务拒绝启用 Shell。旧 stdio/SSE MCP 配置需要迁移为 Streamable HTTP。

本机可用 `docker compose build agent-service` 构建常驻镜像。DiOS 开发配置通过 `DIOS_DIAGENT_SERVICE_IMAGE` 选择 `dios-diagent-service:dsh-dev`，并挂载工作区和模型配置。

独立启动常驻服务时，先在 `workspace/models.yaml` 配置模型目录。该 YAML 使用下方示例 `models` 对象的内容作为顶层结构，包含 `default_model` 和模型定义。凭据通过本机环境变量 `LLM_OPENAI_API_KEY` 注入。`docker compose up --build agent-service` 在 `127.0.0.1:8000` 提供本地调试入口。

## TypeScript / DSH 一次性任务试点

使用 Node.js 24.9 或更高版本。安装锁定依赖后，执行使用本机模拟模型、MCP 和 DiOS 的集成测试。

```powershell
npm ci --ignore-scripts
npm run test:task
```

本地运行时，先执行 `npm run build`，设置 `TASK_CONFIG` 指向一次性任务的 JSON/YAML 文件，再执行 `npm run task:dsh`。用 `docker compose build agent-task` 构建 `dios-diagent-task:dsh-dev`。三个 Compose 服务共用 `docker/agent-task-dsh/Dockerfile`：`agent-task` / `agent-service` / `agent-control` 分别构建 `task-base` / `service` / `control`，镜像名分别为 `dios-diagent-task:dsh-dev`、`dios-diagent-service:dsh-dev`、`dios-diagent-control:dsh-dev`。task 与 service 共用已裁剪的 `runtime`，不含中文字体或 Python Office venv；control 独立基于 Node 24，仅带控制器、yaml、Docker CLI 和 curl，不含 DSH、bubblewrap、Python 或 Git。旧 `task` 目标已移除；`office-task` 是 `task-base` 的轻量兼容别名，继承任务入口、权限为 `0700` 的 `/run/diagent` 和完整能力标签。原生 LibreOffice 及业务字体由下游业务镜像安装。

`task-base` 与 `office-task` 声明以下 `org.hqit.diagent.*` 标签，值均为 `1`：`task-tool-selection`、`task-model-refresh`、`model-socket`、`task-subagents`、`task-subagent-resources`、`host-tools`、`custom-skills`。

构建期 `docker/agent-task-dsh/prune-runtime.mjs` 精确移除 SDK 的 `office-kit`、`tool-office`、`skill-office` 注册及 WASM Office 包，保留协议依赖 `dsh-office-kit`。它还删除 `dsh-client-ui-*`、`dsh-web-frontend`、`dsh-web-app`、`dsh-experimental-*`、`dsh-cua*`、`dsh-acp-app`、`dsh-plugin-market`、`dsh-deepseek-chat-import`，顶层 `sherpa-onnx*`、`node-pty`，以及 `@deepseek-ai` 下递归的 `*.map`。运行文件和非白名单包保留。runtime 使用 BuildKit 只读挂载 build 的依赖，在同一个 `RUN` 层中复制并裁剪，避免被删内容留在镜像下层。注册不满足单次匹配或必需 Office 包缺失时构建立刻失败；依赖升级时需重新核查启动链路，详见 [运行时兼容性](docs/2026-11-task-runtime-compatibility.md)。

本地全量验证使用 `npm test`，包含构建、Task、Service、独立 API 和裁剪脚本测试。单独验证裁剪使用 `node --test tests/prune-runtime.test.mjs`，只修改 `.cache` 内的临时 fixture；不要在开发用的 `node_modules` junction 上执行裁剪 CLI。CI 的 Task 镜像覆盖运行时与 `task-trace`，只读挂载 `tests/`、`schema/`、`workspace/`；control 镜像独立运行控制平面测试及 Docker CLI 检查，裁剪脚本测试单独挂载脚本目录。真实 Linux 镜像构建和容器回归由操作者执行。

试点支持 OpenAI-compatible 模型、指定 Skills 与 Streamable HTTP MCP，保留配置的结果文件名和任务退出码。一次性任务的每轮模型请求仅在配置 `task.temperature` 时发送温度，范围为 0–2，允许显式 `0`；省略时由模型提供方决定。具名子 Agent 的存量配置、独立触发器及 Chat/SSE 按兼容基线验收。 [v0.1 兼容基线](docs/2026-11-diagent-v0.1-compatibility-baseline.md)

Task profile 关闭桌面展示和文件引用提示，不注入 Harness 身份。`task.append_output_dir_hint` 默认 `true`，为主 Agent 和具名子 Agent 追加工作区内的运行产物目录；设为 `false` 或运行目录位于工作区外时省略，由调用方约定可写产物位置。

配置绝对路径 `DIAGENT_TASK_PROTOCOL_DIR` 且省略 `OUTPUT_DIR` / `task.output_dir` 时，日志和结果文本默认写入该目录的 `run-task/`，协议文件与可写工作区分离。显式输出设置优先；协议模式只接受工作区严格子目录或协议目录及其子目录。工作区外的运行目录不登记 `artifacts`。Linux Shell 的 bwrap 保持工作区和 `/tmp` 可写、其余路径只读；协议目录应部署在工作区外。任务删除运行目录后，入口会重建文本目录；文本副本 I/O 失败只报告诊断，不改变协议记录的执行状态与步数。独立 HTTP 控制器仍显式使用 `/workspace/output` 以兼容产物回收。

### 独立任务 HTTP 接口

独立任务控制平面的架构、DooD 挂载、Linux / Windows Docker Desktop 部署、完整 curl 流程和环境变量统一以 [控制平面文档](docs/control-plane.md) 为准。操作者使用 `docker compose build agent-control agent-task` 构建容器方案；本地运行需要 Node.js 24 和 Docker CLI，构建与定向验证使用 `npm run build` 和 `npm run test:task-api`。

启用 DiOS 的一次性任务受管推理后，DiOS 负责供应商鉴权，并在容器私有配置中提供 OpenAI 兼容代理地址和短期任务凭据。DiAgent 沿用现有 `models` 配置读取它。独立调度器可按上文为 profile 配置自己的模型网关。

一次性任务的 `task.tools` 使用 MCP 服务公布的原始工具名。省略时使用所有已发现的 MCP 工具，空数组关闭 MCP，非空数组从任务启动时发现的工具中选取。文件等内置工具仍按任务配置提供。非空名单要求服务名和工具名能唯一转换成 DSH 工具名，存在歧义或需归一化的配置会报错。DiOS 网关仍负责上游工具授权。

`task.tool_selection` 接受形如 `{"tool_ids":["skill","mcp"]}` 的对象，可选择 `skill`、`mcp` 和 `publish_event`。显式 `{"tool_ids":[]}` 关闭主 Agent 的常规工具，任务入口仍保存文本结果和日志。配置具名子 Agent 时，主 Agent 仍可委托给这些子 Agent。省略该字段沿用兼容默认值。选择 `skill` 时填写 `task.skill_names`。选择 `mcp` 时提供 MCP 配置，`task.tools` 若为非空名单会进一步过滤实际工具名。选择 `publish_event` 时需启用部署侧的事件开关。Task 镜像以 `org.hqit.diagent.task-tool-selection=1` 标明支持此契约。

内置 WASM Office 已退场，`task.tool_selection.tool_ids` 中的 `office` 会返回配置错误，独立任务 HTTP 控制器也会在启动容器前返回 500。Office 业务应使用纯净 `task-base` 加原生 LibreOffice 的业务镜像，并分别授权 `skill`、`shell` 和文件工具。此处只定义迁移方向，不提供该业务镜像。

对支持图片输入的模型，在 `models.models.<模型别名>` 设置 `"input_modalities": ["text", "image"]`。省略该字段时，DSH 按原有规则解析模型输入能力。

可选的 `models.models.<模型别名>.max_tokens` 为正安全整数，用于模型最大输出和 DSH 压缩时的完成 Token 预留。省略时保留 SDK 默认行为。受管模型桥接受最多 16 MiB 文本请求或 32 MiB 图片路由请求；宿主工具调用上限仍为 256 KiB。

配置了模型 `context_length` 或 `task.compaction` 时，`compaction-basic` 使用 `thresholdRatio: 0.85`，默认 headroom 为窗口的 12% 向下取整、最多 65536 tokens。128000 窗口对应 15360 headroom，比例触发点为 108800 tokens；DSH 还会扣除模型完成 Token 预留，因此实际压力点可能更低。`task.compaction` 可单独覆盖 `auto`（布尔）、`threshold_ratio`（0.1–0.98）及 `headroom_tokens`（非负安全整数，允许 0）。无窗口时，未显式指定的 headroom 沿用 SDK 默认值；两个配置都省略时不修改压缩插件。零 headroom 时单独保留正数摘要输出上限，低阈值时缩小保留比例，以满足 DSH 初始化约束。压缩替换历史工具结果不再登记为新的 `tool_finished`。

Task 与 Chat 共用最小 DSH 内核，关闭桌面提示、遥测、内置 WASM Office、Web/PTC/团队/目标及外部账号插件，`system-prompt` 显式关闭 harness 身份前缀。文件、Shell、Skills 和子 Agent 插件仅在相应授权存在时加载。Task 合并主 Agent 与具名子 Agent 的文件及 Skills 需求；具名子 Agent 只通过 `delegate_<name>` 委托。Chat 当前只开放获准的 Shell 与 Skills，不开放文件和子 Agent 工具。省略 Task 工具名单保留文件、Skills 与泛化子 Agent 的兼容默认值；Shell 仍要求 Linux。

DSH 初始化包含插件装配及首轮工具发现，等待上限为 30 秒；Task 和 Chat 各自的整体超时与取消可更早终止初始化。


开启 DiOS 的任务模型代理（Unix socket 或刷新路径）后，可显式授予 `shell`、`read`、`read_image`、`glob`、`grep`、`write` 和 `edit`。文件写入和编辑的路径限于工作区；读取、图片读取和搜索的输入可来自工作区、获准的技能目录、`extra_skill_roots` 或 `task.read_only_paths` 声明的只读根。主任务获准 `skill` 时才加入技能目录；指定 `skill_names` 时只开放所选技能子目录及其私有视图，不开放同级其他技能。具名子 Agent 只加入显式选择的角色技能子目录。只读根会去重，不存在或无法解析的可选根不会阻断其他有效根。`read_only_paths` 为非空路径字符串数组，相对路径按 workspace 解析；只开放容器内已存在的挂载，不创建挂载或扩大 Shell 权限。符号链接按规范化后的实际路径检查。原生 `read` 最多探测前 8192 字节，通过 NUL、通用文件签名和控制字节比例拒绝二进制内容，不按扩展名判断；`read_image` 不做文本内容检查。路径校验与实际打开仍是分步操作。写入及 Shell 由 DSH 使用工作区写入策略执行。Shell 可读取和修改沙箱允许的文件。刷新凭据由独立 UID 的本地进程读取，引导文件在 DSH 启动前销毁。此模式使用带 `org.hqit.diagent.task-model-refresh=1` 的 Linux 镜像和默认非特权 Docker 配置。

`task.subagents` 可配置具名子 Agent。每项填写唯一的 `name`、供主 Agent 选择时参考的 `description`、子 Agent 的 `prompt` 和 `tool_selection.tool_ids`。空工具名单只启用子 Agent 的文本推理。选择 `read`、`write` 或 `edit` 时需开启受管模型入口（Unix socket 或刷新路径）。

```json
{
  "name": "reviewer",
  "description": "评审现有报告",
  "prompt": "指出证据不足的结论",
  "tool_selection": { "tool_ids": ["read"] }
}
```

上述子 Agent 为主 Agent 提供 `delegate_reviewer`。reviewer 使用任务已选的模型，能读取工作区文件，评审回答回到主 Agent。DiOS 受管任务通过 `capabilities.subagents` 下发相同格式，需要带 `org.hqit.diagent.task-subagents=1` 的 Task 镜像。

子 Agent 可以在 `tool_ids` 中选择 `skill` 并用 `skill_names` 指定名单。独立任务文件可用 `skills_dir` 指定目录，省略时从任务 Skill 目录解析名称。启用子 Agent 的 Skill 后，主 Agent 的 Skill 也按明确配置的 `skill_names` 发现。子 Agent 也可以选择 `mcp` 并指定自己的 Streamable HTTP `mcp_config_path`。此时主 Agent 需显式配置 `tool_selection`，且不能带有 Shell。独立 HTTP 入口从部署目录解析父子各自的 Skill 和 MCP 资产，并要求无凭据的网关配置。DiOS 负责为受管任务生成连接地址和工具授权，按角色下发。旧版子 Agent 的 `tools` 名单需要分别迁移到新的工具授权。

任务内可通过 `publish_event` 向 DiOS 提交事件。插件先检查事件目录和来源规则，每次工具调用最多提交一次，且不会重试。部署环境用 `DIOS_API` 指定 DiOS 地址，默认 `http://backend:8000`。插件可从任务容器环境读取专用于事件 API 的 `DIAGENT_EVENT_ACCESS_TOKEN`，以 Bearer 形式发送。全局令牌 `DIOS_ACCESS_TOKEN` 只配置在 DiOS backend。启用该鉴权的环境需要先接通限权事件凭据或可信网关，并验证实际注入和发布行为。

独立部署时，在启动 DiAgent 的环境设置 `DIAGENT_ENABLE_DIOS_EVENTS=false`，模型的工具列表中就不会出现 `publish_event`。该变量只接受 `true` 和 `false`，其他值会在任务启动时报告配置错误。省略时默认启用，以兼容现有 DiOS 任务。

可选的 `task.max_tool_rounds` 为正整数。模型在同一步尝试一个或多个工具调用时，共用一个轮次额度。超额的调用会在执行前被拒绝，模型仍可根据已有结果完成回答。模型若持续尝试，任务仍受 `task.recursion_limit` 和运行超时限制。

可选的 `task.max_parallel_tools` 为 1–128 的整数，限制每个 Agent 单批工具调用的并发数。省略时使用 DSH 默认值；具名子 Agent 分别遵循同一上限。

Task 的 `task.recursion_limit` 缺省为 200，调用方可显式设置更紧的上限。步数限制仅保护运行循环，不注入剩余步数或收尾提示；超限在额外模型请求发出前执行失败或检查点暂停。

Task 默认开启通用 `diagent-loop-guard`，每个 Agent 独立保留最近至少 16 条顶层工具执行摘要（忽略内部嵌套委派调用）。参数按 JSON 键排序、折叠连续数字；输出去首尾空白，仅对错误输出折叠数字以保留正常批处理中的编号/计数进展，工具名称保持原样。相同规范化调用和相同输出连续出现时，第三次结果附加循环告警，第五次调用前拒绝；相同错误第三次告警、第四次拒绝；交替双循环第三个完整周期告警、第四个周期的最后一次调用前拒绝。不同工具、参数或有意义的输出变化会打断相应连续模式。拒绝只阻止该工具模式，模型仍可换方法继续。

可选 `task.loop_guard` 接受 `enabled`（默认 `true`）、`warn_threshold`（整数 2–127，默认 3）和 `block_threshold`（整数 3–128；普通重复默认 5，错误和双循环默认 4）。显式阈值适用于全部模式，双循环按完整周期计；告警数必须小于阻断数。只调高告警阈值时，错误和双循环的默认阻断数至少为告警数加一。窗口按阻断阈值扩展，最多 256 条哈希摘要；`{"enabled":false}` 完全关闭。检测依据已完成的结果，已并行放行的调用不会撤回。超过 8192 字符或含非文本块的结果保守重置历史，避免局部采样误判；错误输出中只含数字的变化视为同一错误。该启发式保护不替代步数、超时或工具配额。

`task.loop_guard.max_consecutive_denies` 为整数 1–128，默认 6，按 Agent 统计连续有循环守卫拒绝且没有非拒绝工具进展的步骤。同一步多个拒绝只计一次；任一未被循环守卫拒绝的顶层工具完成都会重置计数，与并发完成顺序无关，嵌套委派不重置。连续无进展拒绝步骤达到阈值后，在下一次模型请求前熔断，任务以 `failed / loop_detected` 结束，检查点模式也不会暂停。

Linux 一次性任务提供旧名 `shell(command, cwd?, timeout?)`。相对工作目录以任务工作区为起点，超时单位为秒，默认 300 秒、最长 1800 秒。命令由 DSH Bash 前台执行，返回旧版的 `exit_code`、`stdout` 和 `stderr` 文本。命令使用 DSH 的非登录 Bash、权限策略、环境变量过滤和输出截尾规则。依赖登录环境或特定输出截断行为的存量调用仍须验证。

有 Shell 的 Task 默认装配 `diagent-shell-guard`；`task.shell_guard: {"enabled":false}` 可关闭。它检查顶层 `shell` / `bash` 中直接调用的 `rm`，阻止递归删除工作区根、其祖先，以及删除授权只读根或协议目录。相对目标按有效 cwd 解析，跟踪简单字面量 `cd` / `builtin cd`；管道中的 cd 不影响父 cwd，后台列表使用局部 cwd。该跟踪不模拟任意条件分支或 cd 的实际执行结果；OR 路径超过 16 个候选时保守拒绝删除。`.`、`*`、`./*`、`$PWD` 等宽泛目标及其尾斜线变体按当前目录检查，`..` / `../*` 按父目录检查，因此 `/tmp/build` 或工作区临时子目录中的清理可放行；`/` 与 `/*` 的递归删除始终拒绝。检查处理引号、转义、命令分隔与常见执行前缀；除这些确定性目标外，不执行变量、通配或脚本求值。动态脚本和符号链接的访问边界仍由内核沙箱承担。

旧 Git 工作流可通过容器环境注入 `GIT_PLATFORM_TOKEN`。DiAgent 仅在兼容 `shell` 委派的 Bash 调用中显式注入该值。任务工作区的 `.env` 无法为它提供值。执行的脚本应避免把凭据写入输出或文件。

## 旧版 Python 功能参考

- **多模型支持**: 支持 Ollama、vLLM、OpenAI 及兼容 API 的 LLM 提供商
- **MCP 集成**: 通过 langchain-mcp-adapters 连接外部工具服务器（支持 stdio、http 等协议）
- **DeepAgents 能力**: 集成规划、文件系统操作、子 Agent 委托等高级能力
- **Skills 系统**: 支持加载自定义技能模板（SKILL.md）
- **子 Agent 架构**: 支持配置多个专业子 Agent，主 Agent 按需委托任务
- **多触发方式**: 支持 once（单次）/ schedule（定时）/ interval（周期）执行
- **Docker 部署**: 开箱即用的容器化执行，无需本地环境配置

## 快速开始

### 1. 准备配置文件

使用 `workspace/agent-task.dsh.json` 的 ECNU 模型示例，并在本地环境配置 `LLM_OPENAI_API_KEY`。也可以修改该文件以使用自己的 OpenAI 兼容模型。

```json
{
  "models": {
    "default_model": "your-model",
    "models": {
      "your-model": {
        "provider": "openai",
        "model": "gpt-4o",
        "base_url": "https://api.openai.com/v1"
      }
    }
  },
  "task": {
    "task": "你的任务描述",
    "model": "your-model",
    "workspace": "/workspace"
  }
}
```

### 2. 构建 Docker 镜像

```bash
docker compose build agent-task
```

### 3. 运行任务

```bash
docker run --rm \
  -v $(pwd)/workspace:/workspace \
  -e TASK_CONFIG=/workspace/agent-task.dsh.json \
  -e LLM_OPENAI_API_KEY \
  -e OUTPUT_DIR=/workspace/output \
  dios-diagent-task:dsh-dev
```

或使用 docker-compose：

```bash
docker compose up --build agent-task
```

## 配置文件详解

配置文件为 JSON 或 YAML 格式，包含 `models` 和 `task` 两个主要部分。

### models 配置

定义可用的 LLM 模型。

```json
{
  "models": {
    "default_model": "ecnu-max",
    "models": {
      "ecnu-max": {
        "provider": "openai",
        "model": "ecnu-max",
        "base_url": "https://chat.ecnu.edu.cn/open/api/v1",
        "api_key": "sk-xxx",
        "display_name": "ECNU Max",
        "context_length": 128000
      }
    }
  }
}
```

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `default_model` | string | 是 | 默认使用的模型 ID |
| `models` | object | 是 | 模型配置字典，key 为模型 ID |
| `models.<id>.provider` | string | 是 | 提供商：`openai` / `ollama` / `vllm` |
| `models.<id>.model` | string | 是 | 实际模型名称 |
| `models.<id>.base_url` | string | 是 | API 端点 URL |
| `models.<id>.api_key` | string | 否 | API 密钥 |
| `models.<id>.display_name` | string | 否 | 显示名称 |
| `models.<id>.context_length` | number | 否 | 上下文长度 |
| `models.<id>.max_tokens` | integer | 否 | 最大输出及压缩预留 Token，正安全整数 |

### task 配置

定义要执行的任务。

```json
{
  "task": {
    "task": "帮我写一篇关于人工智能的论文",
    "model": "ecnu-max",
    "temperature": 0.7,
    "system_prompt": "你是一个专业的学术助手...",
    "workspace": "/workspace",
    "skills_dir": "skills",
    "skill_names": ["paper-structure", "experiment-design"],
    "mcp_config_path": "mcp_servers.json",
    "tools": [],
    "output": {
      "log_file": "task.log",
      "result_file": "task_result.md"
    },
    "output_dir": "output",
    "trigger": {
      "mode": "once"
    },
    "recursion_limit": 100,
    "subagents": []
  }
}
```

#### 基本字段

| 字段 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| `task` | string | 是 | - | 任务描述，作为用户消息传给 Agent |
| `model` | string | 否 | `default_model` | 使用的模型 ID |
| `temperature` | number | 否 | 模型提供方默认值 | 显式设置时发送生成温度 (0-2) |
| `append_output_dir_hint` | boolean | 否 | `true` | 是否向主 Agent 和子 Agent 追加产物目录提示 |
| `max_parallel_tools` | integer | 否 | DSH 默认值 | 每个 Agent 单批工具并发上限 (1-128) |
| `system_prompt` | string | 否 | 内置提示词 | 自定义系统提示词 |
| `recursion_limit` | number | 否 | Task `200` | Agent 递归/步数上限；Chat 默认仍为 100 |
| `on_step_limit` | string | 否 | 环境变量行为 | Task 超限 `fail` 或 `pause`，显式值优先 |
| `compaction` | object | 否 | 按模型窗口缩放 | Task 自动压缩、触发比例及 Token 预留，见上方说明 |
| `loop_guard` | object | 否 | 启用 | Task 通用工具循环保护及告警/阻断/连续拒绝熔断阈值，见上方说明 |
| `shell_guard` | object | 否 | 有 Shell 时启用 | 仅接受布尔 `enabled`，通用破坏性删除 gate |

#### 工作区配置

| 字段 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| `workspace` | string | 否 | `workspace` | 工作区根目录（容器内路径，如 `/workspace`） |
| `skills_dir` | string | 否 | `skills` | Skills 目录名（相对 workspace） |
| `read_only_paths` | array | 否 | `[]` | 额外只读路径；相对路径按 workspace 解析 |
| `skill_names` | array | 否 | `[]` | 启用的技能列表，空表示启用全部 |
| `mcp_config_path` | string | 否 | `""` | MCP 配置文件路径（相对 workspace），空表示不使用 MCP |
| `tools` | array | 否 | 省略 | MCP 工具原始名称列表。省略启用全部，空数组关闭 MCP 工具 |

#### 输出配置

| 字段 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| `output.log_file` | string | 否 | `task.log` | 执行日志文件名 |
| `output.result_file` | string | 否 | `task_result.txt` | 最终结果文件名 |
| `output_dir` | string | 否 | 协议目录，否则当前目录 | 输出目录（相对 workspace）；`OUTPUT_DIR` 优先 |

#### 触发配置

| 字段 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| `trigger.mode` | string | 否 | `once` | 触发模式：`once` / `schedule` / `interval` |
| `trigger.cron` | string | 否 | - | Cron 表达式（mode=schedule 时使用） |
| `trigger.interval_seconds` | number | 否 | - | 执行间隔秒数（mode=interval 时使用） |

### subagents 配置

定义可供主 Agent 调用的子 Agent。

```json
{
  "subagents": [
    {
      "name": "researcher",
      "description": "联网调研与文献资料收集",
      "prompt": "你是论文调研人员，专门负责联网搜索与资料收集...",
      "tools": [],
      "model": "ecnu-max",
      "mcp_config_path": "mcp_servers.json",
      "skills_dir": "skills",
      "skill_names": []
    }
  ]
}
```

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `name` | string | 是 | 子 Agent 名称（用于调用标识） |
| `description` | string | 是 | 描述（供主 Agent 决策是否调用） |
| `prompt` | string | 是 | 子 Agent 的系统提示词 |
| `tools` | array | 否 | 可用工具列表，空表示与主 Agent 一致 |
| `model` | string | 否 | 使用的模型，空表示与主 Agent 一致 |
| `mcp_config_path` | string | 否 | 独立的 MCP 配置路径 |
| `skills_dir` | string | 否 | Skills 目录 |
| `skill_names` | array | 否 | 启用的技能列表 |

### MCP 配置

MCP（Model Context Protocol）服务器配置文件，用于连接外部工具。

创建 `workspace/mcp_servers.json`：

```json
{
  "web-search": {
    "transport": "http",
    "url": "https://your-mcp-server/mcp",
    "headers": {
      "Authorization": "Bearer your_api_key"
    }
  }
}
```

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `transport` | string | 是 | 传输协议：`stdio` / `http` / `sse` / `websocket` |
| `url` | string | 是* | HTTP/SSE/WebSocket 类型的服务器 URL |
| `command` | string | 是* | stdio 类型的启动命令 |
| `args` | array | 否 | stdio 类型的命令参数 |
| `cwd` | string | 否 | stdio 类型的工作目录 |
| `headers` | object | 否 | HTTP 请求头 |

## Docker 运行

### 环境变量

| 变量 | 必填 | 默认值 | 说明 |
|------|------|--------|------|
| `TASK_CONFIG` | 是 | - | 任务配置文件路径（容器内路径） |
| `OUTPUT_DIR` | 否 | 配置中的 `output_dir` | 输出目录覆盖 |
| `TRIGGER_MODE` | 否 | 配置中的 `trigger.mode` | 触发模式覆盖 |
| `CRON` | 否 | 配置中的 `trigger.cron` | Cron 表达式覆盖 |
| `INTERVAL_SECONDS` | 否 | 配置中的 `trigger.interval_seconds` | 间隔秒数覆盖 |
| `DIAGENT_TASK_MODEL_SOCKET` | 否 | - | 宿主提供的受管模型 Unix socket；设置后无需 refresh 文件即可启用 shell/文件/宿主工具 |
| `DIAGENT_TASK_MODEL_REFRESH_PATH` | 否 | - | 受管模型刷新凭据文件；可与 socket 同时使用 |
| `DIAGENT_TASK_PROTOCOL_DIR` | 否 | - | 写入 `events.ndjson`、`result.json` 和检查点的控制目录 |
| `DIAGENT_TASK_HOST_TOOL_BRIDGE` | 否 | `false` | 允许 `task.host_tools` 受管宿主工具入口 |
| `DIAGENT_TASK_CUSTOM_SKILLS` | 否 | `false` | 允许 `task.extra_skill_roots` 只读技能快照 |

### 使用 docker run

```bash
# 单次执行
docker run --rm \
  -v $(pwd)/workspace:/workspace \
  -e TASK_CONFIG=/workspace/agent-task.json \
  agent-task:latest

# 指定输出目录
docker run --rm \
  -v $(pwd)/workspace:/workspace \
  -e TASK_CONFIG=/workspace/agent-task.json \
  -e OUTPUT_DIR=/workspace/output \
  agent-task:latest

# 定时执行（每天 9 点）
docker run -d \
  -v $(pwd)/workspace:/workspace \
  -e TASK_CONFIG=/workspace/agent-task.json \
  -e TRIGGER_MODE=schedule \
  -e CRON="0 9 * * *" \
  agent-task:latest

# 周期执行（每小时）
docker run -d \
  -v $(pwd)/workspace:/workspace \
  -e TASK_CONFIG=/workspace/agent-task.json \
  -e TRIGGER_MODE=interval \
  -e INTERVAL_SECONDS=3600 \
  agent-task:latest
```

### 使用 docker-compose

```yaml
version: '3.8'

services:
  agent-task:
    build:
      context: .
      dockerfile: docker/agent-task/Dockerfile
    volumes:
      - ./workspace:/workspace
    environment:
      - TASK_CONFIG=/workspace/agent-task.json
```

```bash
docker-compose up --build
```

## 项目结构

```
DiAgent/
├── app/
│   ├── config.py            # 配置管理
│   ├── core/                 # Agent 核心
│   │   ├── agent.py          # AgentService
│   │   ├── preprocessor.py   # 请求预处理
│   │   └── response_formatter.py
│   ├── llm/                  # LLM 适配器
│   │   ├── factory.py        # LLM 工厂
│   │   ├── ollama_adapter.py
│   │   ├── vllm_adapter.py
│   │   └── openai_adapter.py
│   ├── mcp/                  # MCP 客户端
│   │   ├── client.py         # MCPClientManager
│   │   └── tool_registry.py
│   ├── middleware/           # 中间件
│   │   └── custom_middlewares.py
│   └── task/                 # 任务模式
│       ├── entrypoint.py     # 入口
│       ├── runner.py         # 任务执行器
│       ├── config_schema.py  # 配置 Schema
│       └── triggers.py       # 触发器
├── workspace/                # 工作区（挂载到容器）
│   ├── agent-task.json       # 任务配置
│   ├── mcp_servers.json      # MCP 配置
│   ├── skills/               # 技能目录
│   │   └── */SKILL.md
│   └── output/               # 任务输出
├── docker/
│   └── agent-task/
│       └── Dockerfile
├── docker-compose.yml
├── requirements.txt
└── README.md
```

## Skills 系统

Skills 是预定义的技能模板，Agent 执行任务时可以参考。每个技能是一个目录，包含 `SKILL.md` 文件。

```
workspace/skills/
├── paper-review/
│   └── SKILL.md          # 论文审阅技能
├── experiment-design/
│   └── SKILL.md          # 实验设计技能
└── paper-structure/
    └── SKILL.md          # 论文结构技能
```

在配置中通过 `skill_names` 指定要启用的技能：

```json
{
  "task": {
    "skill_names": ["paper-structure", "experiment-design"]
  }
}
```

## 完整配置示例

```json
{
  "models": {
    "default_model": "ecnu-max",
    "models": {
      "ecnu-max": {
        "provider": "openai",
        "model": "ecnu-max",
        "base_url": "https://chat.ecnu.edu.cn/open/api/v1",
        "api_key": "sk-xxx",
        "context_length": 128000
      }
    }
  },
  "task": {
    "task": "帮我写一篇关于图像加密的论文",
    "model": "ecnu-max",
    "temperature": 0.7,
    "system_prompt": "你是论文编写项目的协调者...",
    "workspace": "/workspace",
    "skills_dir": "skills",
    "mcp_config_path": "",
    "output": {
      "log_file": "task.log",
      "result_file": "task_result.md"
    },
    "output_dir": "output",
    "trigger": {
      "mode": "once"
    },
    "recursion_limit": 100,
    "subagents": [
      {
        "name": "researcher",
        "description": "联网调研与文献资料收集",
        "prompt": "你是论文调研人员...",
        "model": "ecnu-max",
        "mcp_config_path": "mcp_servers.json"
      },
      {
        "name": "writer",
        "description": "论文撰写与修改",
        "prompt": "你是论文编写者...",
        "model": "ecnu-max",
        "skill_names": ["paper-structure", "experiment-design"]
      },
      {
        "name": "reviewer",
        "description": "论文审核",
        "prompt": "你是论文审核员...",
        "model": "ecnu-max",
        "skill_names": ["paper-review"]
      }
    ]
  }
}
```

## License

MIT
