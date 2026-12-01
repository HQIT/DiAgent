# DiAgent Zero-SDK 控制平面

本文是独立任务控制平面的权威接口与部署说明。调用者通过 HTTP 提交任务，无需安装 DSH SDK。控制平面运行在 Docker 宿主机，负责策略装配、模型鉴权、任务容器、状态和产物回收。DiOS 的受管执行入口及在线 Chat 服务仍使用各自的接口。

## 架构与安全边界

```text
调度器 ──Bearer HTTP──> 控制平面 ──HTTPS + 上游密钥──> 模型服务
                          │
                          ├─ 每任务 model.sock + 随机 localGrant
                          └─ Docker 容器（默认 network=none）
                               /workspace               可写输入与产物
                               /profile                 只读公共资产
                               /run/diagent/task.json   只读执行配置
                               /run/diagent/protocol    可写协议与模型 socket
```

- 上游 API key 只保存在控制平面内存中。模型池使用环境变量取密钥，请求覆盖中的密钥也不写入 `task.json`、`state.json`、容器环境或工作区。broker 固定转发到已选模型，并拒绝上游重定向。
- 每次运行生成独立的 `randomUUID()` 本地授权，只将这个 `localGrant` 写入任务配置。任务配置中的模型地址固定为 `http://127.0.0.1/v1`；容器内既有模型桥通过 socket 访问宿主 broker。另一任务的授权不可使用当前 socket；任务结束或控制器关闭会撤销授权并中止上游请求。
- 每个任务的协议目录权限为 `0700`，Unix socket 为 `0600`。任务配置和状态文件为 `0600`，状态通过临时文件重命名原子替换。状态根目录只允许一个控制器进程使用。
- 任务默认 `--network none`，并固定 `--security-opt no-new-privileges`。仅当父或子 Agent 的 MCP 配置实际含非空服务对象时启用部署网络；空 `{}` 不需要网络。有 MCP 服务但未设置 `DIAGENT_TASK_DOCKER_NETWORK` 时提交返回 `500`。
- `<profiles>/<name>/` 的所有文件都允许容器读取。私有策略放在其同级 `<profiles>/<name>.control.json`，不挂载进容器。如果公共目录内出现名为 `control.json` 的文件，提交会以 `500` 拒绝。公共模型配置拒绝 `api_key`，MCP 拒绝请求头、URL 凭据、查询参数和旧传输类型。
- API 服务面向同一部署信任域的调度器；跨主机使用 TLS 反向代理。API token 不提供租户级隔离或按调用者授权。

## HTTP 接口

除健康检查外，请求均需 `Authorization: Bearer <DIAGENT_TASK_API_TOKEN>`。错误响应为 `{"detail":"说明"}`，响应不缓存。

| 方法与路径 | 行为 |
| --- | --- |
| `GET /health` | 无需鉴权，返回 `200 {"status":"healthy","active_tasks":0,"max_concurrency":8}`。表示进程可响应，不代表 Docker 或模型服务可用。 |
| `POST /v1/tasks` | 接受 UTF-8 JSON，最大 1 MiB。返回 `202`、TaskRecord 和 `Location: /v1/tasks/{id}`。每次提交产生新任务，不做幂等去重。 |
| `GET /v1/tasks/{id}` | 刷新容器状态并返回 TaskRecord；Docker 查询临时失败返回 `503`，保留任务和并发槽位。 |
| `GET /v1/tasks/{id}/artifacts` | 当前容器段结束后返回 `{"artifacts":[{"path":"run-task/result.txt","size":123}]}`；运行中返回 `409`。 |
| `GET /v1/tasks/{id}/artifacts/{path}` | 下载产物，路径各段需 URL 编码。只允许 `output/run-*` 内普通单链接文件；符号链接、硬链接和路径越界返回 `404`。 |

提交示例：

```json
{
  "profile": "reviewer",
  "prompt": "评阅 draft.md",
  "files": { "draft.md": "正文" },
  "model": "review-model"
}
```

`profile` 是 1–64 字符的小写字母、数字、下划线或连字符名称，以字母或数字开头。`prompt` 不能为空。`files` 可省略，只允许工作区根目录的 UTF-8 文本文件，禁止目录、大小写重名和 `output` 保留名。未知字段（包括 `image`）返回 `400`。

`model` 可省略，或为 1–128 字符的别名（`^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$`），也可在私有策略允许时传入覆盖对象：

```json
{
  "provider": "openai",
  "model": "provider-model",
  "base_url": "https://models.example/v1",
  "api_key": "request-scoped-bearer-token",
  "context_length": 65536,
  "max_tokens": 4096,
  "input_modalities": ["text", "image"]
}
```

覆盖对象的 `provider` 默认 `openai`，也允许 `vllm`。别名固定为 `override`。`api_key` 可省略，提供时必须是安全且非空的 Bearer token。模型名非空；地址必须为无用户信息、查询参数、片段的 HTTP(S) URL。Token 上限与上下文长度为正安全整数；输入能力必须包含 `text`，只可附加 `image`。

TaskRecord 示例：

```json
{
  "id": "550e8400-e29b-41d4-a716-446655440000",
  "profile": "reviewer",
  "status": "completed",
  "created_at": "2026-12-01T00:00:00.000Z",
  "finished_at": "2026-12-01T00:01:00.000Z",
  "exit_code": 0,
  "steps": 3,
  "summary": "已完成评阅",
  "usage": { "model_requests": 3, "prompt_tokens": 100, "completion_tokens": 50, "total_tokens": 150 }
}
```

`status` 可取 `starting`、`running`、`paused`、`completed`、`failed`、`cancelled`。后四项为当前容器段终态；当前 API 不提供取消或恢复端点。`finished_at`、`exit_code`、`steps`、`summary`、`error_code`、`error`、`checkpoint_ref` 和 `usage` 按实际可用信息返回。`error_code` 是执行器或控制平面的稳定失败标识，`error` 是可读说明。`summary` 最多 4096 字符。检查点引用仅保存，不在此入口自动续跑。

| HTTP 状态 | 含义 |
| --- | --- |
| `400` | 非法 JSON、模型字段、未知字段、模型别名或输入文件 |
| `401` | 缺少或错误的 API token |
| `403` | profile 禁止模型覆盖，或请求别名不在允许列表 |
| `404` | profile、任务、产物或路由不存在 |
| `409` | 当前任务段尚未结束，不能读取产物 |
| `413` | 提交超过 1 MiB |
| `429` | 并发已满，返回 `Retry-After: 5`；拒绝前会刷新活跃任务一次，不创建新工作区或容器 |
| `500` | 部署模型、私有策略、资源、MCP 网络或 socket 配置错误 |
| `503` | Docker 状态暂不可查询，或控制器正在关闭 |

## 控制平面环境变量

使用 Node.js 24.9 或更高版本，宿主须有 Docker CLI 和已构建的 Linux task 镜像。先执行 `npm run build`，再执行 `npm run task-api:dsh`。

| 变量 | 默认值 / 约束 |
| --- | --- |
| `DIAGENT_TASK_API_TOKEN` | 必填，非空可见 ASCII，调度器 Bearer token |
| `DIAGENT_TASK_API_HOST` | `127.0.0.1` |
| `DIAGENT_TASK_API_PORT` | `8001`，整数 1–65535 |
| `DIAGENT_TASK_API_ROOT` | `diagent-jobs`，持久化任务根目录，建议 Linux 使用 `/var/lib/diagent/jobs` 等短绝对路径 |
| `DIAGENT_TASK_PROFILES_DIR` | `diagent-task-profiles`，部署 profile 根目录 |
| `DIAGENT_TASK_IMAGE` | 必填，本机已有的镜像名或 digest；禁止空值、空白及以 `-` 开头 |
| `DIAGENT_TASK_DOCKER_NETWORK` | 无默认值，仅非空 MCP 任务需要 |
| `DIAGENT_MODELS_CONFIG_PATH` | 可选，JSON/YAML 部署模型池路径 |
| `DIAGENT_TASK_MAX_CONCURRENCY` | `8`，正安全整数；包含启动中和运行中任务，以及未停止成功的孤儿容器 |
| `DIAGENT_TASK_DEFAULT_MEMORY` | `2g`，正数字，可带 `k/m/g` 后缀，不区分大小写 |
| `DIAGENT_TASK_DEFAULT_CPUS` | `2`，有限数且 `0 < cpus <= 128` |
| `DIAGENT_TASK_DEFAULT_PIDS_LIMIT` | `256`，安全整数 16–65536 |
| `DIAGENT_TASK_TIMEOUT_MS` | 未设置时执行器默认 1800000；部署覆盖须为安全整数 1000–2147483647 |

资源优先级为私有 profile 策略、部署默认值、固定默认值。Docker 使用 `--memory`、`--cpus`、`--pids-limit`；超时通过 `DIAGENT_TASK_TIMEOUT_MS` 交给执行器。协议相关容器变量固定为：

```text
TASK_CONFIG=/run/diagent/task.json
OUTPUT_DIR=/workspace/output
TRIGGER_MODE=once
DIAGENT_ENABLE_DIOS_EVENTS=false
DIAGENT_TASK_PROTOCOL_DIR=/run/diagent/protocol
DIAGENT_TASK_MODEL_SOCKET=/run/diagent/protocol/model.sock
```

最后一个变量仅在启用 broker 时设置。没有向容器注入宿主环境变量或上游 API key 的入口。

## 部署模型池

`models.yaml` 示例（JSON 使用相同结构）：

```yaml
default_model: review-model
models:
  review-model:
    provider: openai
    model: provider-model
    base_url: https://models.example/v1
    api_key_env: REVIEW_MODEL_API_KEY
    context_length: 65536
    max_tokens: 4096
    input_modalities: [text, image]
  local-model:
    provider: vllm
    model: deployed-model
    base_url: http://127.0.0.1:8080/v1
```

模型池拒绝明文 `api_key`，密钥来源只能是 `api_key_env`。变量名须匹配 `[A-Za-z_][A-Za-z0-9_]*`。未使用的模型缺少环境凭据不会阻止启动；选中后若变量缺失或不符合安全 Bearer token 格式，提交返回 `500`。无鉴权上游可省略 `api_key_env`。URL、能力和数值约束与请求覆盖相同，池内 `provider` 必填。模型定义中的未知字段拒绝加载。

## Profile 公共资产与私有策略

```text
profiles/
  reviewer.control.json     # 控制器私有，不挂载
  reviewer/
    agent-task.json         # 公共任务模板
    mcp.json                # 可选，空对象不启用网络
    skills/                 # 可选
```

公共 `agent-task.json` 可以仅含：

```json
{
  "task": {
    "system_prompt": "评阅提交的文稿并给出修改建议。",
    "tool_selection": { "tool_ids": ["read"] }
  }
}
```

私有 `reviewer.control.json` 可省略；字段如下，任何未知字段都会使提交返回 `500`：

```json
{
  "image": "dios-diagent-task:dsh-dev",
  "default_model": "review-model",
  "allowed_models": ["review-model", "local-model"],
  "allow_model_override": false,
  "resources": { "memory": "2g", "cpus": 2, "pids_limit": 256, "timeout_ms": 1800000 }
}
```

所有字段均可省略。`allow_model_override` 默认为 `false`；`allowed_models` 约束请求显式选择的别名，省略表示不限制，空数组禁止请求选择任何别名；它不限制部署默认模型，也不替代覆盖对象的独立授权。资源取值约束同环境变量。

模型选择按以下顺序：

1. 请求覆盖对象，要求 `allow_model_override: true`。
2. 请求别名，先检查 `allowed_models`，再解析部署模型池。
3. 私有策略 `default_model`，从部署模型池解析。
4. 公共 `agent-task.json.models.default_model`：池中有同名模型时使用池，否则使用公共内联模型。内联模型禁止 `api_key`，仍校验网关地址。
5. 模型池 `default_model`。
6. 均未配置则拒绝提交，说明为 `No model configured for task profile`。

选定别名保留在任务配置的 `models.default_model`，父和具名子 Agent 的显式模型引用统一为该别名。含有效模型名的真实运行使用 broker。仅含网关地址、缺少模型名称的历史模板保留无 broker 的兼容装配，便于旧状态和测试 fixture 读取；部署真实任务应补齐 `provider` 与 `model`，这类不完整模板不作为可执行模型配置保证。

MCP 配置是以服务器名为键的 JSON 对象，每项要求 Streamable HTTP `transport` 和无鉴权材料的 `url`。父子 MCP 和 Skills 相对路径均限制在公共 profile 内。子 Agent 含 MCP 配置时，父 Agent 必须显式选择工具且不能包含 Shell。

## 协议、计量与回收

任务默认在 `<root>/<id>/control/` 读写 `result.json` 和模型 socket。完成时读取 `steps`、`summary`、`error_code`、`error`、`checkpoint_ref`、`usage`。缺少结果文件时按容器退出码回收；非法 JSON、非普通单链接文件或超过 1 MiB 的结果标记 `invalid_task_result`。`exitCode === 0` 且结果为 `paused` 时返回暂停；退出成功且结果不是 `failed` 时完成，其余失败。`created` 或丢失容器均失败。

broker 只接受经过本地授权的 `POST /v1/chat/completions`，其他路由 `404`，授权错误或撤销后 `401`。文本请求上限 16 MiB，图片模型为 32 MiB，超限 `413`。每个转发请求累计一次 `model_requests`；JSON 或 SSE 响应的 usage 累计 Token。SSE 立即透传且每个请求取最新累计 usage，避免重复计数。JSON 旁路解析最多保留 32 MiB，SSE 单行最多保留 1 MiB；超出时仍完整转发响应，但不能提取该 JSON 响应或 SSE 行的 usage。上游缺少可解析 usage 时 Token 保持零，因此统计不替代供应商账单；模型请求没有自动重试。broker 存在时，以其统计覆盖容器自报 usage。

有活跃任务时控制器每 2 秒扫描一次，计时器不会阻止进程退出；为空或关闭时停止。HTTP 轮询和后台扫描合并同一任务的刷新。终态先原子落盘，再回收容器。普通已退出容器删除失败时保留待清理标记，后续轮询或启动对账重试。

启动时，控制器在监听 HTTP 前执行 `jobs.reconcile()`：

| 已存任务与 Docker 状态 | 处理 |
| --- | --- |
| `starting/running`，容器 exited/dead/created/不存在 | 读取结果、生成终态、清理容器 |
| 容器仍运行，状态标记 `usesBroker`，当前进程没有该 broker | 标记 `failed`，`error_code: control_plane_restarted`，`error: Control plane restarted while task broker was active`；停止并移除容器 |
| 容器仍运行且无需 broker | 继续追踪并占用并发槽位 |
| 终态但清理未完成 | 重试持久化的清理操作 |

运行中孤儿容器若停止失败，继续占槽并由后台扫描重试；停止成功后才释放槽位。API 服务关闭会关闭 broker 和计时器，运行容器由下次启动对账处理。此入口不恢复上游凭据或重新签发运行中任务的模型授权。

## 本地验证与平台限制

```text
npm run build
node --test tests/standalone-task-api.test.mjs tests/task-api-broker.test.mjs
npm run test:task
npm test
```

控制平面容器部署使用 Linux 宿主或 Linux VM 内运行的控制器。AF_UNIX 路径在本实现限制为 104 字节，过长会明确报错；请缩短 `DIAGENT_TASK_API_ROOT`，不能通过更换容器内路径解决宿主 socket 长度。

嵌入调用者也可给 `TaskJobsOptions.brokerSocketDir` 指定短根目录：每任务整个协议目录放在该根目录的 `<id>/` 下并挂载到同一个容器协议路径，`<jobDir>/control` 仍创建但不存放该任务结果。重启必须保持相同选项，保留策略也需包含该目录。CLI 不提供该选项的环境变量。

Windows Node 的 IPC 使用 `\\.\pipe\...` 命名管道；测试以独立管道验证 broker，不将其视为 Linux 容器可挂载的 socket。普通文件路径在本机 Node 24 返回 `EACCES`，应在 Linux 环境验证真实镜像、socket 挂载、MCP 网络及容器资源限制。相关 IPC 行为见 [Node.js 官方文档](https://nodejs.org/download/release/v24.22.2/docs/api/net.html#ipc-support)。容器构建、部署和 CI 由操作者执行。
