# DiAgent Zero-SDK 控制平面

本文是独立任务控制平面的权威接口与部署说明。调用者通过 HTTP 提交任务，无需安装 DSH SDK。控制平面可直接运行在 Linux Docker 宿主机，也可使用独立的 `target: control` Linux 容器，通过宿主 Docker socket 启动同级任务容器，负责策略装配、模型鉴权、状态和产物回收。DiOS 的受管执行入口及在线 Chat 服务仍使用各自的接口。

## 架构与安全边界

```text
调度器 ──Bearer HTTP──> 控制平面 ──HTTPS + 上游密钥──> 模型服务
                          │
                          ├─ 每任务 model.sock + 随机 localGrant
                          ├─ 私有 host-tool-ledger.json ──HTTP(S)──> 业务 Webhook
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
- Webhook 地址、鉴权变量名/请求头、超时、调用配额和副作用类型仅由同级私有策略提供，不写入执行配置或任务状态。账本固定在 `<jobDir>/host-tool-ledger.json`，不在可写挂载的协议目录内；账本和上游凭据均不挂载进容器。

## 容器化控制平面与 DooD 挂载

三个构建目标共用编译阶段：`task-base` 执行一次性任务，`service` 提供常驻 Chat，`control` 调度任务。`control` 独立基于 `node:24-bookworm-slim`，仅增加 `ca-certificates`、健康检查所需的 `curl` 和从 `docker:28-cli` 复制的静态 Docker CLI；不继承 `runtime`，没有 DSH 包、bubblewrap、Python 或 Git。

control 的应用复制清单为 `package.json`、`dist/task-api/`、`dist/bearer-token.js`、`dist/task/config.js`、`node_modules/yaml/`。`profiles.ts`、`inputs.ts` 对 TraceLevel 的导入及接口中的 `import(...).TraceLevel` 均在编译时擦除；运行时不会加载 `task/trace.js` 或 `@deepseek-ai/*`。构建阶段实际导入 `server.js` 并执行 `docker --version`；隔离依赖测试阻止从复制清单外解析模块。

```text
调用者 -> 127.0.0.1:8001 -> agent-control（Linux）
                              | /var/run/docker.sock
                              v
                         宿主 Docker daemon -> 同级 sandbox（task-base）
                              ^                     ^
                              |                     |
                 diagent-control-jobs 命名卷的不同子路径
                  控制器 /data/jobs      sandbox 仅挂 workspace、task.json、control
```

这是 Docker-out-of-Docker（DooD）：Docker daemon 在控制器之外运行，容器内的绝对路径并不自动成为 daemon 可见的宿主路径。Docker socket 只挂载给可信控制器，任务容器不获得它；能控制该 socket 等同获得宿主 Docker 管理权。

### 两种挂载来源

| 数据 | 宿主 bind 翻译 | 命名卷子路径 |
| --- | --- | --- |
| 任务目录 | `DIAGENT_TASK_API_ROOT=/data/jobs` + `DIAGENT_TASK_HOST_ROOT=/var/lib/diagent/jobs` | `DIAGENT_TASK_API_ROOT=/data/jobs` + `DIAGENT_TASK_JOBS_VOLUME=diagent-control-jobs` |
| Profile | `DIAGENT_TASK_PROFILES_DIR=/data/profiles` + `DIAGENT_TASK_HOST_PROFILES_DIR=/srv/diagent/profiles` | `DIAGENT_TASK_PROFILES_DIR=/data/profiles` + `DIAGENT_TASK_PROFILES_VOLUME=diagent-profiles` |

任务和 profile 可独立选择来源。两组各自互斥：同时设置 HOST_ROOT/JOBS_VOLUME 或 HOST_PROFILES_DIR/PROFILES_VOLUME 会在监听前抛出含变量名的 `TaskApiError(500, ...)`。未设置对应映射时保留原路径 bind，适合控制器直接运行在 Linux 宿主机。空字符串也算已设置，会被拒绝；禁用某项应取消该环境变量。

宿主路径必须是非空绝对路径，不含控制字符或 `..` 路径段，不能以 `-` 开头。Windows 盘符或反斜杠基路径使用 `\` 拼接，其余使用 `/`；bind 的完整 source 字段按 Docker CSV 规则转义，支持宿主基路径中的逗号与引号。映射内的每个路径必须严格位于对应控制器根目录下，根本身、同前缀的其他目录、跨盘或越界路径均拒绝；子路径段拒绝逗号、引号、控制字符和 Windows 非法名称。部署目录与其中的链接应由可信操作者管理，路径映射不提供新的文件系统沙箱。

命名卷名称必须匹配 `^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$`。Docker Engine **26+** 支持 `volume-subpath`，控制器必须挂载同一个实际卷并在启动 sandbox 前创建好目录与配置文件。传给 Docker 的参数形如：

```text
--mount type=volume,source=diagent-control-jobs,volume-subpath=<id>/workspace,target=/workspace
--mount type=volume,source=diagent-control-jobs,volume-subpath=<id>/task.json,target=/run/diagent/task.json,readonly
--mount type=volume,source=diagent-control-jobs,volume-subpath=<id>/control,target=/run/diagent/protocol
--mount type=volume,source=diagent-profiles,volume-subpath=reviewer,target=/profile,readonly
```

只挂载所需子路径，任务看不到整个 jobs 卷、其他任务、`state.json`、私有账本或同级 `reviewer.control.json`。配置单文件与目录使用同一种子路径生成规则；Docker 必须能解析这些已存在的子路径。卷名应使用 `docker volume ls` 中的真实名称，不能误用 Compose 的项目名前缀别名。仓库 Compose 显式将 `name` 固定为 `diagent-control-jobs`。Docker 的子路径与 CSV 语义见 [Volumes](https://docs.docker.com/engine/storage/volumes/)。

下游任务镜像应沿用 task-base 的空挂载目标，尤其不预置 `/run/diagent/task.json`。旧版 Engine 对预置目标文件的单文件 volume-subpath 有 copy-up 问题，见 [Moby 单文件挂载修复](https://github.com/moby/moby/pull/52546)；使用自定义镜像和旧 Engine 时须专门复验。

### Linux 与 Windows Docker Desktop

Linux 服务器可以用默认 local 命名卷，也可将 ext4 等支持 AF_UNIX 的宿主目录 bind 给控制器，再通过 HOST_ROOT 翻译。例如将 `/var/lib/diagent/jobs:/data/jobs` 挂载给控制器，同时设置 `DIAGENT_TASK_HOST_ROOT=/var/lib/diagent/jobs`，不要再设置 JOBS_VOLUME。模型 socket 由控制器在该目录创建，任务通过同一目录挂载访问，无须开放任务网络。

Windows Docker Desktop 应运行 **Linux 容器**，jobs 使用本例的默认 local 命名卷。它存储在 Docker Desktop Linux VM 的原生 Linux ext4 数据盘中，避开 Windows NTFS bind 共享层，控制器可创建真正的 AF_UNIX socket，兄弟容器通过同卷子路径访问。此保证针对 Docker Desktop 默认 local 卷，不包含自行配置的网络或 Windows bind 卷驱动；Windows Node 的命名管道不能替代该 socket。Docker Desktop 的 daemon/VM 与 bind 边界见 [Bind mounts](https://docs.docker.com/engine/storage/bind-mounts/)。

普通只读 profile、模型池文件可以继续使用 Windows bind。PowerShell 启动 Compose 时示例：

```powershell
$env:DIAGENT_CONTROL_PROFILES_PATH = 'D:/diagent/profiles'
$env:DIAGENT_TASK_HOST_PROFILES_DIR = '/run/desktop/mnt/host/d/diagent/profiles'
$env:DIAGENT_CONTROL_MODELS_CONFIG_PATH = 'D:/diagent/models.yaml'
$env:DIAGENT_TASK_API_TOKEN = '<random-visible-ascii-token>'
$env:REVIEW_MODEL_API_KEY = '<供应商令牌>'
docker compose build agent-control agent-task
docker compose up -d agent-control
```

`DIAGENT_CONTROL_PROFILES_PATH` 是 Compose 客户端使用的 bind 来源；`DIAGENT_TASK_HOST_PROFILES_DIR` 是控制器内 Linux Docker CLI 发送给 daemon 的来源，二者必须指向同一份数据。Linux 下可只设置后者，Compose 以它作为默认来源。PowerShell 下前者可为盘符路径，后者须为 daemon 可见的 POSIX 共享路径；示例采用 Docker Desktop 常见的 `/run/desktop/mnt/host/d/...`，具体路径须在目标 Desktop 后端核对，不能把 Windows 盘符直接发给 Linux daemon。也可改用已填充的 profile 命名卷避开此差异。Windows bind 路径字符串生成有单元测试；daemon 对路径、单文件子路径及 socket 的真实处理须在目标 Docker 环境验收。

使用 profile 命名卷时，可直接运行控制镜像（先由操作者将公共目录及同级私有策略填充到 `diagent-profiles` 卷）：

```sh
docker run -d --name diagent-control -p 127.0.0.1:8001:8001 \
  --mount type=bind,source=/var/run/docker.sock,target=/var/run/docker.sock \
  --mount type=volume,source=diagent-control-jobs,target=/data/jobs \
  --mount type=volume,source=diagent-profiles,target=/data/profiles,readonly \
  --mount "type=bind,source=$DIAGENT_CONTROL_MODELS_CONFIG_PATH,target=/data/models.yaml,readonly" \
  -e DIAGENT_TASK_API_HOST=0.0.0.0 -e DIAGENT_TASK_API_TOKEN \
  -e DIAGENT_TASK_API_ROOT=/data/jobs -e DIAGENT_TASK_JOBS_VOLUME=diagent-control-jobs \
  -e DIAGENT_TASK_PROFILES_DIR=/data/profiles -e DIAGENT_TASK_PROFILES_VOLUME=diagent-profiles \
  -e DIAGENT_MODELS_CONFIG_PATH=/data/models.yaml -e REVIEW_MODEL_API_KEY \
  -e DIAGENT_TASK_IMAGE=dios-diagent-task:dsh-dev dios-diagent-control:dsh-dev
```

## HTTP 端到端快速开始

以下命令在仓库根目录的 Linux/WSL Bash 中执行，调用端只需 Docker Compose、curl 和 jq。先准备示例部署文件，再替换 token 占位值及 `models.yaml` 中的供应商地址和模型名；API token 只允许可见 ASCII。profile 和模型池目录必须预先存在。原生 PowerShell 可设置上一节的环境变量并使用 `curl.exe`，JSON 参数建议从文件读取。WSL 中的 profile bind 同样要核对 daemon 实际可见的路径，不能假定另一发行版的文件路径自动共享。

```sh
mkdir -p .cache/control-demo/profiles/reviewer
export DIAGENT_TASK_HOST_PROFILES_DIR="$PWD/.cache/control-demo/profiles"
export DIAGENT_CONTROL_MODELS_CONFIG_PATH="$PWD/.cache/control-demo/models.yaml"
export DIAGENT_TASK_API_TOKEN='<random-visible-ascii-token>'
export REVIEW_MODEL_API_KEY='<供应商令牌>'
cat > "$DIAGENT_TASK_HOST_PROFILES_DIR/reviewer/agent-task.json" <<'JSON'
{"task":{"tool_selection":{"tool_ids":["read"]},"recursion_limit":100}}
JSON
cat > "$DIAGENT_TASK_HOST_PROFILES_DIR/reviewer.control.json" <<'JSON'
{"default_model":"review-model","allowed_models":["review-model"],"allow_pause_on_limit":true,"max_recursion_limit":100,"default_trace_level":"standard"}
JSON
cat > "$DIAGENT_CONTROL_MODELS_CONFIG_PATH" <<'YAML'
default_model: review-model
models:
  review-model:
    provider: openai
    model: provider-model
    base_url: https://models.example/v1
    api_key_env: REVIEW_MODEL_API_KEY
YAML
# 编辑上面的模型定义后，由操作者构建并启动。
docker compose build agent-control agent-task
docker compose up -d agent-control
export API=http://127.0.0.1:8001
curl -fsS "$API/health"
```

`agent-control` 的健康检查使用 curl；宿主只发布回环地址 8001。控制器在容器中监听 `0.0.0.0`，API root 为 `/data/jobs`，profile 为 `/data/profiles`，模型池为 `/data/models.yaml`。模型池内的 `127.0.0.1` 指向控制器容器自身；宿主模型服务应使用控制器可达的地址。Compose 预传 `REVIEW_MODEL_API_KEY`，其他 `api_key_env` 或 Webhook 鉴权变量须通过部署 override 的 `environment`/`env_file` 显式注入控制器。

JSON 提交、查询和两种实时 SSE（可在另一个终端运行对应 curl）：

```sh
JOB=$(curl -fsS -H "Authorization: Bearer $DIAGENT_TASK_API_TOKEN" \
  -H 'Content-Type: application/json' \
  --data '{"profile":"reviewer","prompt":"读取 draft.md 并给出三条修改建议","files":{"draft.md":"这是待评阅的草稿。"},"trace_level":"standard","trace_stream_tokens":true}' \
  "$API/v1/tasks" | jq -er .id)
curl -fsS -H "Authorization: Bearer $DIAGENT_TASK_API_TOKEN" "$API/v1/tasks/$JOB"
curl -fsSN -H "Authorization: Bearer $DIAGENT_TASK_API_TOKEN" \
  "$API/v1/tasks/$JOB/events?view=progress"
curl -fsSN -H "Authorization: Bearer $DIAGENT_TASK_API_TOKEN" \
  "$API/v1/tasks/$JOB/events?view=trace&after_seq=0"
# 断线时用最后一个已处理的 seq 重连。
curl -fsSN -H "Authorization: Bearer $DIAGENT_TASK_API_TOKEN" -H 'Last-Event-ID: 3' \
  "$API/v1/tasks/$JOB/events?view=trace"
curl -fsS -H "Authorization: Bearer $DIAGENT_TASK_API_TOKEN" \
  "$API/v1/tasks/$JOB/trace?download=1" -o .cache/control-demo/trace.ndjson
```

二进制 multipart 提交不改变字节；示例传入含 NUL 的文件。要让模型识别图片或 PDF，另按任务需要授权相应工具/模型能力，上传本身不会替模型解析文件。

```sh
printf '\000\001\377\200' > .cache/control-demo/upload.bin
UPLOAD_JOB=$(curl -fsS -H "Authorization: Bearer $DIAGENT_TASK_API_TOKEN" \
  -F 'payload={"profile":"reviewer","prompt":"说明处理二进制输入需要哪些信息，不要按文本读取 upload.bin","trace_level":"standard"}' \
  -F 'file=@.cache/control-demo/upload.bin;type=application/octet-stream' \
  "$API/v1/tasks" | jq -er .id)
# 对仍在运行的上传任务取消；重复执行保持同一终态，已完成时原样返回。
curl -fsS -X DELETE -H "Authorization: Bearer $DIAGENT_TASK_API_TOKEN" "$API/v1/tasks/$UPLOAD_JOB"
```

暂停/恢复使用独立任务，避免拿已取消任务恢复。示例先让一个步骤读取草稿，再于下一次模型调用前触及累计步数上限。只有查询确认 `status: paused` 且有 `checkpoint_ref` 才调用恢复；若模型已完成，则提交需要更多步骤的任务验证此分支。

```sh
PAUSE_JOB=$(curl -fsS -H "Authorization: Bearer $DIAGENT_TASK_API_TOKEN" \
  -H 'Content-Type: application/json' \
  --data '{"profile":"reviewer","prompt":"先读取 draft.md，再根据文件内容评阅","files":{"draft.md":"检查逻辑与证据。"},"tool_ids":["read"],"pause_on_limit":true,"recursion_limit":1}' \
  "$API/v1/tasks" | jq -er .id)
curl -fsSN -H "Authorization: Bearer $DIAGENT_TASK_API_TOKEN" "$API/v1/tasks/$PAUSE_JOB/events?view=progress"
curl -fsS -H "Authorization: Bearer $DIAGENT_TASK_API_TOKEN" "$API/v1/tasks/$PAUSE_JOB"
# 先归档旧段 trace；恢复会重置该段流文件及游标。
curl -fsS -H "Authorization: Bearer $DIAGENT_TASK_API_TOKEN" \
  "$API/v1/tasks/$PAUSE_JOB/trace?download=1" -o .cache/control-demo/before-resume.ndjson
curl -fsS -X POST -H "Authorization: Bearer $DIAGENT_TASK_API_TOKEN" \
  -H 'Content-Type: application/json' --data '{"recursion_limit":6,"timeout_ms":120000}' \
  "$API/v1/tasks/$PAUSE_JOB/resume"
curl -fsSN -H "Authorization: Bearer $DIAGENT_TASK_API_TOKEN" "$API/v1/tasks/$PAUSE_JOB/events?view=trace&after_seq=0"
```

当前段终态后列出并下载产物。路径由列表确定，每段 URL 编码；失败、暂停或取消同样允许下载已产生的部分产物。

```sh
ARTIFACTS=$(curl -fsS -H "Authorization: Bearer $DIAGENT_TASK_API_TOKEN" "$API/v1/tasks/$JOB/artifacts")
printf '%s\n' "$ARTIFACTS"
ARTIFACT_PATH=$(printf '%s' "$ARTIFACTS" | jq -er '.artifacts[0].path | split("/") | map(@uri) | join("/")')
curl -fsS -H "Authorization: Bearer $DIAGENT_TASK_API_TOKEN" \
  "$API/v1/tasks/$JOB/artifacts/$ARTIFACT_PATH" -o .cache/control-demo/result.bin
```

### 外部业务后端最小接入示例（零 SDK）

任意语言后端（Python / Go / Java / Node）均只需标准 HTTP 客户端，无需安装 DSH SDK 或挂载 Docker socket。以 Python（标准库或 `httpx`）接入为例：

```python
import json, urllib.parse, httpx

API = "http://127.0.0.1:8001"
HEADERS = {"Authorization": "Bearer <DIAGENT_TASK_API_TOKEN>"}

with httpx.Client(base_url=API, headers=HEADERS, timeout=None) as client:
    # 1. 提交任务（二进制文件走 multipart，纯文本可直接用 json=...）
    payload = {
        "profile": "reviewer",
        "prompt": "分析 report.pdf 并把结论写入 report_summary.md",
        "trace_level": "standard",
        "trace_stream_tokens": True,  # 需要实时打字机增量时开启；仅看步骤/工具进度时可设为 False
    }
    with open("report.pdf", "rb") as f:
        resp = client.post(
            "/v1/tasks",
            data={"payload": json.dumps(payload, ensure_ascii=False)},
            files={"file": ("report.pdf", f, "application/pdf")},
        )
    resp.raise_for_status()
    task_id = resp.json()["id"]

    # 2. 实时订阅全树执行轨迹 SSE（支持 Last-Event-ID 断线续订）
    with client.stream("GET", f"/v1/tasks/{task_id}/events", params={"view": "trace"}) as stream:
        stream.raise_for_status()
        for line in stream.iter_lines():
            if line.startswith("data: "):
                event = json.loads(line[6:])
                print(event.get("seq"), event.get("type"))

    # 3. 获取终态摘要、Token 用量与产物清单
    record = client.get(f"/v1/tasks/{task_id}").json()
    artifacts = client.get(f"/v1/tasks/{task_id}/artifacts").json()["artifacts"]
    for item in artifacts:
        encoded = "/".join(urllib.parse.quote(seg, safe="") for seg in item["path"].split("/"))
        content = client.get(f"/v1/tasks/{task_id}/artifacts/{encoded}").content
```

生产接入要点：

- **网络安全**：控制平面默认绑定 `127.0.0.1:8001`；跨主机调用须在前端部署 TLS 反向代理，并注意 API Token 仅作部署级鉴权，不提供多租户隔离。
- **多业务与专项镜像**：按业务场景在 `profiles/` 下拆分不同 Profile；需要原生 LibreOffice、专用 Python/字体环境时，基于 `task-base` 构建下游镜像并在 `<profile>.control.json` 中通过 `"image"` 指定即可并行调度。
- **按需启用高级能力**：`trace_stream_tokens`（Token 级流式）、`host_tools`（业务 Webhook 回调）与 `pause_on_limit`（断点续跑）均为显式开关，普通离线任务保持默认关闭即可获得最低开销。
- **历史清理**：控制平面不自动删除已完成任务的 `<root>/<id>/` 目录，业务方下载完产物与轨迹后应由运维策略定期清理过期目录。

## HTTP 接口

除健康检查外，请求均需 `Authorization: Bearer <DIAGENT_TASK_API_TOKEN>`。错误响应为 `{"detail":"说明"}`，响应不缓存。

| 方法与路径 | 行为 |
| --- | --- |
| `GET /health` | 无需鉴权，返回 `200 {"status":"healthy","active_tasks":0,"max_concurrency":8}`。表示进程可响应，不代表 Docker 或模型服务可用。 |
| `POST /v1/tasks` | 接受 UTF-8 JSON（最大 1 MiB）或流式 `multipart/form-data`（默认总上限 100 MiB）。返回 `202`、TaskRecord 和 `Location: /v1/tasks/{id}`；可用 `Idempotency-Key` 去重。 |
| `GET /v1/tasks?status=&profile=&limit=` | 按可选状态和 profile 过滤持久记录，limit 默认 50、最大 200，返回 tasks、total、truncated。省略不需要的参数。 |
| `GET /v1/tasks/{id}` | 刷新容器状态并返回 TaskRecord；Docker 查询临时失败返回 `503`，保留任务和并发槽位。 |
| `DELETE /v1/tasks/{id}` | 幂等取消，返回 `200` 和 TaskRecord；所有终态原样返回。 |
| `POST /v1/tasks/{id}/resume` | 恢复获准暂停且有有效检查点的任务；空体或 JSON（最大 1 MiB）均可，返回 `202`、更新的 TaskRecord 和原任务的 `Location`。 |
| `GET /v1/tasks/{id}/events?view=progress` | 实时 SSE 进度，支持游标重放与保活。`view=trace` 选择全树执行轨迹。 |
| `GET /v1/tasks/{id}/trace` | 当前已落盘轨迹的 NDJSON 快照，可过滤和下载。 |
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
  "trace_level": "standard",
  "trace_stream_tokens": false,
  "created_at": "2026-12-01T00:00:00.000Z",
  "finished_at": "2026-12-01T00:01:00.000Z",
  "exit_code": 0,
  "steps": 3,
  "summary": "已完成评阅",
  "usage": { "model_requests": 3, "prompt_tokens": 100, "completion_tokens": 50, "total_tokens": 150 }
}
```

`status` 可取 `starting`、`running`、`paused`、`completed`、`failed`、`cancelled`。后四项为当前容器段终态，容器确认停止后可列出及下载已生成的部分产物。获准暂停的任务可通过恢复端点继续执行。`trace_level`、`trace_stream_tokens` 返回生效的轨迹设置；升级前已有记录省略时视为关闭。`finished_at`、`exit_code`、`steps`、`summary`、`error_code`、`error`、`checkpoint_ref` 和 `usage` 按实际可用信息返回。`error_code` 是执行器或控制平面的稳定失败标识；控制平面透传执行器失败码，包括步数超限 `step_limit` 和循环熔断 `loop_detected`。`error` 是可读说明。`summary` 最多 4096 字符。检查点仅在调用者显式请求恢复时使用。

| HTTP 状态 | 含义 |
| --- | --- |
| `400` | 非法 JSON/multipart、未知字段、模型别名、输入文件、覆盖类型、轨迹组合、SSE view 或游标 |
| `401` | 缺少或错误的 API token |
| `403` | 请求模型、工具、预算、超时或轨迹设置超过 profile 授权 |
| `404` | profile、任务、产物或路由不存在 |
| `409` | 任务未结束或容器仍待停止时不能读产物、关闭的轨迹、恢复冲突或幂等键载荷冲突 |
| `413` | JSON/payload 超过 1 MiB 或 multipart 总字节超过配置上限（`Task upload exceeds configured size limit`） |
| `429` | 并发已满，返回 `Retry-After: 5`；拒绝前会刷新活跃任务一次，不创建新工作区或容器 |
| `500` | 部署模型、私有策略、资源、MCP 网络或 socket 配置错误，或协议文件安全校验失败 |
| `503` | Docker 状态暂不可查询，或控制器正在关闭 |

### 提交幂等与任务列表

`POST /v1/tasks` 可携带 `Idempotency-Key`，必须是单个匹配 `^[A-Za-z0-9._:-]{1,128}$` 的非空字符串，否则返回 `400 {"detail":"Invalid Idempotency-Key header"}`。不提供时每次创建独立任务。相同键和载荷重放返回原 TaskRecord、`202`、`Location: /v1/tasks/{id}` 和 `X-Idempotent-Replayed: true`，先于并发槽位检查；原任务仍存在而载荷不同则返回 `409 {"detail":"Idempotency-Key was already used with a different request payload"}`。原任务目录已被保留策略删除时，允许用该键创建新任务并替换旧索引。

指纹为归一化 TaskInput 的规范 JSON（递归排序对象键、保留数组顺序）及上传文件 `{name,size,sha256}` 清单的 SHA-256；上传摘要在流式写入时计算，清单按文件名排序，multipart boundary 不参与。模型覆盖对象包括 `api_key` 仅在内存参与哈希。索引为 `<root>/.idempotency/<sha256(key)>.json`，结构 `{version:1,key,task_id,fingerprint,created_at}`，权限 `0600`；在提交队列内紧随 state.json 保存，临时文件 sync 后原子 rename，并在索引完成后启动容器。索引不包含 prompt、上传内容或明文模型凭据。损坏索引返回 `500`，避免重复执行。

`GET /v1/tasks?status=completed&profile=reviewer&limit=50` 需要 Bearer 鉴权，返回 `200 {"tasks":[TaskRecord],"total":123,"truncated":true}`。`status` 可省略或取六种任务状态；`profile` 可省略或使用与提交相同的名称规则；`limit` 为 1–200 的整数，默认 50。未知、重复、空或非法参数返回 `400`。扫描 UUID 任务目录中的持久状态，跳过缺失/损坏目录，损坏记录向 stderr 输出不含内容的告警；不触发 Docker 状态刷新。按 `created_at` 降序、同时间按 `id` 升序返回，`total` 为过滤后的总数，`truncated` 表示响应被 limit 截断；没有分页游标。

### 请求关联与运行日志

每个 HTTP 响应（含错误、SSE 和产物）都带 `X-Request-Id`。请求提供单个匹配 `^[A-Za-z0-9_.:-]{1,128}$` 的值时复用，否则生成 UUID。错误体继续使用 `{detail:string}`。非业务异常向 stderr 写单行 JSON：`{level:"error",event:"http_error",request_id,method,status:500,error_name}`，不包含异常消息、请求体、URL 查询、API token、模型密钥或 Webhook 鉴权头。

孤儿恢复使用 `warn/reconcile_orphan` 与 `task_id`，容器清理失败使用 `warn/task_cleanup_failed` 与 `task_id`；损坏状态使用 `warn/task_state_corrupt`，损坏幂等索引使用 `warn/submission_index_corrupt`。关闭开始/完成使用 `info/control_plane_shutdown`、`signal` 和 `phase:start|complete`。日志只记录运行事实，不记录用户 prompt 或凭据。

## 二进制上传

`multipart/form-data; boundary=...` 接受带引号或不带引号的 boundary，使用 CRLF 分隔。必须且只能有一个无 filename 的 `payload` 字段，内容为 UTF-8 JSON，字段与 JSON 提交完全相同，最大 1 MiB。文件字段名为 `file` 或 `files`，可重复，最多 64 个。文件直接流式写入私有暂存目录，通过校验后重命名到任务工作区，不对二进制内容做 UTF-8 转换。总请求默认限制 100 MiB，可通过 `DIAGENT_TASK_MAX_UPLOAD_BYTES` 或嵌入选项 `TaskApiOptions.maxUploadBytes` 调整；不受 JSON 提交 1 MiB 限制。

```sh
curl -H "Authorization: Bearer $DIAGENT_TASK_API_TOKEN" \
  -F 'payload={"profile":"reviewer","prompt":"评阅 report.pdf","trace_stream_tokens":true}' \
  -F 'file=@report.pdf' http://127.0.0.1:8001/v1/tasks
```

文件名严格匹配 `^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$`，还须满足跨平台单路径段约束：禁止目录、尾部点/空格、Windows 设备名及 `output` 保留名。multipart 文件彼此及其与 JSON `files` 之间禁止大小写不敏感的重名。未知字段、重复 payload、非法 UTF-8/JSON、缺失结束边界返回 `400`；单 part 头部上限 16 KiB。所有解析、策略、容量和启动失败均清理暂存文件；鉴权先于解析，不为无授权请求创建暂存目录。

## 请求覆盖与授权上限

以下字段可同时用于 JSON 提交和 multipart 的 payload。未知字段仍返回 `400`。

| 字段 | 类型、缺省及边界 |
| --- | --- |
| `tool_ids` | 最多 64 个唯一非空字符串，可为空数组。请求只能选择 profile 授予工具的子集，永久拒绝 `office`。 |
| `recursion_limit` | 正安全整数；上限为 `min(control.max_recursion_limit, task.recursion_limit ?? 100)`，没有私有上限时使用任务上限或 100。生效上限始终写入执行配置；独立 Task 的默认 200 不改变 HTTP 入口的默认 100。 |
| `max_tool_rounds` | 正安全整数；私有策略与任务模板设置上限时取较小值，两者均未设置时可由请求给定。 |
| `timeout_ms` | 安全整数 1000–2147483647；上限依次取 `control.resources.timeout_ms`、部署默认超时、1800000。 |
| `trace_level` | `off` / `standard` / `full`；生效值依次取请求、`default_trace_level`、`standard`，不得超过 `max_trace_level`。 |
| `trace_stream_tokens` | boolean；生效值依次取请求、`default_trace_stream_tokens`、`false`，开启要求 `allow_trace_stream_tokens !== false`。 |
| `pause_on_limit` | boolean，默认 `false`。开启须有私有策略 `allow_pause_on_limit: true`、受管模型 broker 和显式本地工具名单；预算耗尽后结束当前段并保存检查点。 |

profile 配置了 `task.tool_selection.tool_ids` 时，最大工具集为该名单与私有 `host_tools` 名称的并集；省略请求名单时全部启用，请求只能选择其子集。省略工具选择的开放模板，可选择 `shell`、`read`、`read_image`、`glob`、`grep`、`write`、`edit`、`skill`、`mcp` 和私有宿主工具；选择 `skill` 须有非空 `skill_names`，选择 `mcp` 须有 `mcp_config_path`。开放模板有宿主工具时，默认显式启用全部本地工作区工具、已配置的 skill/MCP 及全部宿主工具。只把选中的宿主工具 schema 写入执行配置并交给 broker。请求收窄掉根 Agent 的 MCP 时不装配根 MCP；只有实际获准使用 MCP 的父/子角色含非空服务器配置才开启容器网络。请求不会扩大子 Agent 的工具授权。

私有策略的 `max_trace_level` 默认 `full`，`default_trace_level` 默认 `standard`，`allow_trace_stream_tokens` 默认 `true`，`default_trace_stream_tokens` 默认 `false`；`max_recursion_limit`、`max_tool_rounds` 可省略，提供时必须为正安全整数。默认 trace 等级高于最大等级、非法字段或类型均返回 `500`。默认开启 Token 仍受请求生效值与 allow 策略约束：禁止开启时返回 `403`，请求显式关闭可通过；生效等级为 off 时自动关闭继承的 Token 流。私有预算上限也约束未提供覆盖的执行配置。

类型合法但超过授权上限返回 `403`；类型错误返回 `400`。显式 `trace_stream_tokens: true` 与生效 `trace_level: off` 组合返回 `400`。请求仅把等级设为 `off` 时，即使 profile 默认开启 Token，也会自动关闭 Token 流。

## 执行轨迹与实时事件

`events.ndjson` 保留原有 v1 进度协议，仍只观察根会话的 `started`、`step_started`、`tool_started`、`tool_finished`、`finished`，字段不变。`trace.ndjson` 是独立文件，非 off 时在协议打开阶段创建。`standard` 和 `full` 均记录根与全部子 Agent 的步骤、助手结果及工具结果；`trace_stream_tokens: true` 额外装配全局 DSH 流插件，实时记录文本与推理增量。它不拦截模型请求重试，失败尝试和后续重试都可见，增量不能直接视为最终回答；应结合 `assistant_attempt`、`assistant_message`、`turn_ended` 判断。

每行结构为：

```json
{"version":1,"seq":1,"at":1733000000000,"session_id":"会话UUID","is_root":true,"type":"started","data":{"trace_level":"standard","stream_tokens":false}}
```

`seq` 是同一 trace 文件内跨会话连续递增的整数；`at` 是 Unix 毫秒时间。`session_id` 标识产生事件的 DSH 会话，`is_root` 区分根与子会话。开始/结束记录使用根会话 ID。运行时投影如下：

| type | data 与行为 |
| --- | --- |
| `started` | `trace_level, stream_tokens` |
| `turn_started` | `turn` |
| `turn_ended` | `turn, reason`，reason 保留 DSH 的结束原因对象 |
| `step_started` / `step_finished` | `turn, step` |
| `assistant_delta` | `kind: text或reasoning, text`，仅开启 Token 流时，忽略空增量 |
| `assistant_message` | `turn, step, text, reasoning, tool_calls: [{id,name,arguments}]`，可带 `usage, interrupted`；full 另含原始 `stream`，standard 不含 |
| `assistant_attempt` | `turn, step, chunks_count`，没有形成正式消息的失败/重试尝试；full 另含 `stream` |
| `tool_call` | `turn, step, call_id, tool, arguments`，参数保留模型的原始 JSON 字符串 |
| `tool_result` | `turn, step, call_id, success, output`，output 保留内容块；有匹配调用时带 `tool, duration_ms`；可带 `error`；仅 full 带 `meta` |
| `user_message` | DSH 用户消息数据；standard 中字符串受预览截断约束 |
| `system_message` | DSH 系统消息数据，仅 full 记录 |
| `finished` | `status, steps`，失败时带 `error_code` |
| `trace_truncated` | `reason: size_limit`；只出现一次，此后不再追加 trace，执行和进度协议继续 |

所有字符串先将非空且不等于 `not-needed` 的 `config.model.apiKey` 替换为 `[redacted]`，再截断。standard 单字符串最多保留 16 Ki 字符，full 最多 256 Ki 字符，超过后加 `\n...[truncated]`；这是字符限制，文件限制按 UTF-8 字节计算。standard 总文件上限 64 MiB，full 上限 128 MiB，预留最终截断标记空间。系统提示只在 full 出现，工具元数据同理。脱敏只保证精确匹配的当前模型凭据，不保证任意业务数据或其他凭据自动脱敏；开启 full 或推理增量时应按敏感任务数据管理轨迹访问与保留。

### SSE

`GET /v1/tasks/{id}/events` 的 `view` 为 `progress`（默认）或 `trace`，其他值返回 `400`。`after_seq` 为可选非负安全整数，默认 0；`Last-Event-ID` 也接受该格式，同时提供时取最大值。非法游标返回 `400`。只发送 `seq` 大于游标的完整有效 JSON 行，不发送未换行的半行；文件尚未创建时继续等待。响应头为：

```text
Content-Type: text/event-stream; charset=utf-8
Cache-Control: no-store
Connection: keep-alive
X-Accel-Buffering: no
```

事件格式为 `id: <seq>\nevent: <type>\ndata: <原始NDJSON行>\n\n`。目录监听结合 200ms 轮询追踪追加；约每 500ms 刷新任务状态。独立心跳默认每 15 秒发送 `: keepalive\n\n`，不被慢 Docker 查询阻断；输出拥塞时等待客户端消费，不堆积心跳。嵌入调用者可通过正安全整数 `TaskApiOptions.sseKeepaliveMs` 调整测试间隔，无对应 CLI 环境变量。

发现任务终态后最后排空文件，再关闭 SSE。没有观察到 `finished` 时发送无 ID 的 `task_end`，data 为 `{status,error_code?,exit_code?}`，覆盖取消、启动失败、执行器退出而未写终帧或轨迹达到容量上限等情况。本连接已发送 `finished` 时不会再合成终帧；若游标跳过了该记录，则发送 `task_end` 告知终态。客户端断开、响应关闭和控制器关闭均立即清理 watcher 与计时器。未找到任务返回 `404`；选择关闭的 trace 返回 `409`。响应开始后的读取错误会关闭连接，调用者可以持游标重新连接。

### NDJSON 快照

`GET /v1/tasks/{id}/trace?after_seq=0&download=true` 返回 `application/x-ndjson; charset=utf-8`，只包含 `seq > after_seq` 的完整有效记录，不等待后续追加。`after_seq` 同 SSE 的校验。`download=1` 或 `download=true` 设置 `Content-Disposition: attachment; filename="trace-<id>.ndjson"`。启动中尚无文件时返回 `200` 空体；关闭的 trace 返回 `409`。轨迹及进度文件必须是普通单链接文件，符号链接、硬链接、非普通文件或读取时被替换的文件拒绝：响应头发送前发现时返回 `500`，已开始响应则关闭连接；写入协议的容器仍属于部署信任域。

## 取消与部分产物

`DELETE /v1/tasks/{id}` 需要相同 Bearer 鉴权，非法 UUID 或不存在任务返回 `404`。取消与同任务状态刷新串行，等待正在启动的容器完成启动处理，防止停止先于启动；前序状态查询失败不阻断取消。

对 starting/running 任务，控制器立即撤销 broker grant、抓取 usage 并关闭 broker，然后原子写入 `status: cancelled`、`finished_at`、`error_code: cancelled`、`error: Task cancelled by caller`，同时持久化 `cleanupPending` 和 `stopPending`。接着调用 `docker stop -t 5` 与 `docker rm`。停止失败仍返回已取消记录，保留槽位并由查询、后台扫描或重启对账重试；停止成功立即释放槽位，即使移除失败仍可接收新任务。取消后的 broker 不再接受推理请求。

所有终态（completed/failed/paused/cancelled）重复取消均返回原 TaskRecord，HTTP 200，不重复停止容器。取消不删除工作区；终态且容器已停止时可通过 artifacts 接口读取已生成的普通文件。模型 usage 仍优先使用 broker 统计。取消状态不会被容器随后写入的 result.json 覆盖。

产物列表默认最多 1000 个文件、目录深度 4，并以目录项预算限制空目录或非产物文件扫描；截断结果不保证包含目录中的全部文件。符号链接和多硬链接文件被忽略。下载逐段以 lstat 拒绝目录链接，要求最终文件为普通单链接文件，再以 `O_RDONLY | O_NOFOLLOW`（平台支持时）打开，并以 fstat 核对 inode/dev、类型和 nlink；文件身份使用 BigInt 保留 NTFS 等文件系统的大整数精度。响应始终从该句柄读取，完成或失败均关闭。路径越界、链接、替换或不存在返回 `404`。

持久 `stopPending`、内存待停止标记或当前恢复中的任务禁止读取产物。容器仍待停止时，列表和下载均返回 `409 {"detail":"Artifacts are unavailable while the task container is still stopping"}`；容器停止后才开放。下载持有任务锁并在打开前再次核对状态，恢复遇到在途产物读取返回 `409`，避免下载与可写容器并行；调用者可等下载结束再恢复。

## 检查点暂停与恢复

普通任务不会启用检查点。提交 `pause_on_limit: true` 时，profile 必须配置 `allow_pause_on_limit: true`，否则返回 `403`。开启后要求显式 `tool_selection.tool_ids`（公共模板或请求 `tool_ids`），只接受 `shell/read/read_image/glob/grep/write/edit`、`skill` 及选中的宿主工具，不允许 MCP、`publish_event` 或具名子 Agent，且必须使用模型 broker。不兼容组合返回 `400`；broker 被部署选项禁用时返回 `500`。

控制平面根据已校验的 `pause_on_limit` 将执行配置的 `task.on_step_limit` 显式设为 `pause` 或 `fail`，覆盖公共模板中的同名字段。暂停模式由 HTTP 选择和私有授权共同决定，不由公共模板单独启用。

```json
{"profile":"reviewer","prompt":"查询并评阅资料","tool_ids":["read","lookup"],"recursion_limit":2,"pause_on_limit":true}
```

执行器触及步骤上限时生成 `status: paused` 和 UUID `checkpoint_ref`，当前容器回收、槽位释放，工作区及协议目录内 `dsh-home` 保留。TaskRecord 在启用时带 `pause_on_limit: true`。只有控制器登记为允许暂停且有有效检查点的任务可恢复。

恢复请求只允许 `recursion_limit`、`timeout_ms`、`model`；类型和范围与提交一致，未知字段返回 `400`。空体或 `{}` 沿用已保存的非机密选项，也重新受当前 profile 上限约束。步骤上限是同一会话的累计上限，需要继续执行时应增大到已消耗步骤之上。

```http
POST /v1/tasks/550e8400-e29b-41d4-a716-446655440000/resume
Authorization: Bearer <DIAGENT_TASK_API_TOKEN>
Content-Type: application/json

{"recursion_limit":6,"timeout_ms":120000,"model":"review-model"}
```

```http
HTTP/1.1 202 Accepted
Location: /v1/tasks/550e8400-e29b-41d4-a716-446655440000
Content-Type: application/json; charset=utf-8

{"id":"550e8400-e29b-41d4-a716-446655440000","profile":"reviewer","status":"running","pause_on_limit":true,"created_at":"2026-12-02T00:00:00.000Z","trace_level":"standard","trace_stream_tokens":false,"steps":2,"checkpoint_ref":"783e8400-e29b-41d4-a716-446655440000","usage":{"model_requests":2,"prompt_tokens":30,"completion_tokens":20,"total_tokens":50}}
```

恢复重新读取公共模板和私有策略，检查暂停权限、工具范围、预算及模型授权。原 prompt、工具收窄、轨迹选项和既有预算被保留。模型池或公共内联模型按原来源和别名重新解析；请求可按当前 `allowed_models` 或 `allow_model_override` 选择新模型。上一段使用请求覆盖对象时，调用者必须重新提供新 `model` 对象或允许的模型池别名，省略返回 `400`；控制器不会从磁盘恢复请求密钥。

开启暂停时记录有效镜像名及 Docker 解析的原始 `sha256` 镜像 ID。恢复时镜像名必须相同；已记录 ID 时，当前 ID 不同、无法解析或 inspector 不可用均返回 `409`。实际启动使用已验证 ID，避免可变标签在验证后漂移。生产 `createTaskDocker` 支持 ID 检查；嵌入式 `TaskDocker` 的可选 inspector 缺失时无法提供 ID 校验，嵌入方须保持镜像不可变。

每次恢复生成全新 broker 与 localGrant，原授权保持撤销。宿主工具账本沿用原私有文件，调用配额跨段累计；已完成调用重放原响应，结果未知的变更调用仍拒绝。broker 关闭会等待所有 handler 收尾，保证新段开启前旧账本已停止写入。`usage` 是所有执行段 broker 统计的累加值，恢复时保存上一段累计值，新段完成或取消时只加一次本段统计。

`events.ndjson` 与 `trace.ndjson` 每段重置，`seq` 从 1 开始。恢复准备时清理旧结果和流文件，随后执行器创建新段；启动窗口的 trace 快照可为空。需要保留历史的调用者应在恢复前下载快照；恢复后以 `after_seq=0` 建立新 SSE，不沿用上一段游标。检查点目录和宿主私有账本不重置。

| 恢复响应码 | 条件 |
| --- | --- |
| `400` | 非法 JSON、未知字段、类型错误、缺少覆盖模型的新授权或检查点不兼容工具组合 |
| `401` | API Bearer 鉴权失败 |
| `403` | 当前 profile 不再允许暂停、模型选择或原有预算/工具超出当前策略 |
| `404` | 非法任务 UUID 或任务不存在 |
| `409` | 非暂停状态、存在在途产物读取、无有效检查点、未允许暂停的旧任务、镜像名/ID 改变或无法验证原 ID |
| `413` | 请求体超过 1 MiB |
| `429` | 并发槽位已满 |
| `500` / `503` | 部署策略无效、账本损坏、broker 被禁用，或控制器/Docker/旧容器清理暂不可用 |

## 私有宿主工具与 Webhook 协议

业务工具只允许在 `<profiles>/<name>.control.json` 的 `host_tools` 数组中定义，最多 32 项。公共 `agent-task.json` 出现 `task.host_tools` 即返回 `500`，避免将私有策略混入可挂载目录。私有工具与非空 `subagents` 不可组合。启用工具须使用 broker；容器只收到纯 `{name,description,parameters}` schema、显式匹配的工具名单与 `DIAGENT_TASK_HOST_TOOL_BRIDGE=true`。

```json
{
  "default_model":"review-model",
  "allow_pause_on_limit":true,
  "host_tools":[{
    "name":"lookup",
    "description":"查询业务记录",
    "parameters":{"type":"object","properties":{"key":{"type":"string"}},"required":["key"]},
    "webhook_url":"https://business.example/tools/lookup",
    "auth_header_name":"Authorization",
    "auth_header_env":"BUSINESS_TOOL_AUTH",
    "timeout_ms":30000,
    "max_calls":50,
    "side_effect":"readonly"
  }]
}
```

| 工具字段 | 校验与默认值 |
| --- | --- |
| `name` | 唯一，匹配 `^[a-z][a-z0-9_]{0,63}$`，不能覆盖原生/保留工具 |
| `description` | 非空字符串，最多 4096 字符 |
| `parameters` | JSON 对象，`type: object`，序列化后最多 65536 字符 |
| `webhook_url` | HTTP/HTTPS，无内嵌用户名/密码、query 或 hash |
| `auth_header_name` | 可省略，默认 `Authorization`；1–64 字符合法 HTTP token，禁止 `host/content-length/content-type/connection/transfer-encoding/cookie`（忽略大小写） |
| `auth_header_env` | 可省略，合法变量名 `[A-Za-z_][A-Za-z0-9_]*`。调用时解析，值必须非空单行 ASCII（允许水平制表符），禁止 CR/LF。不自动添加 Bearer 前缀，变量应保存完整 header 值 |
| `timeout_ms` | 安全整数 1000–300000，默认 30000 |
| `max_calls` | 每工具跨段的不同 call_id 上限，安全整数 1–1000，默认 50 |
| `side_effect` | `readonly` / `mutating`，默认 `mutating` |

未知工具字段、错误类型、显式 `null` 均是部署配置错误，返回 `500`。保留名称为 `skill,mcp,publish_event,office,shell,read,read_image,glob,grep,write,edit,office_convert,office_render,office_recalculate,run_code,wait_agent,send_message,list_agents,interrupt_agent,spawn_agent,fork_agent`。

broker 在配置 handler 时接受同一任务 localGrant 鉴权的 `POST /tools/call`，请求最多 256 KiB；未启用则 `404`，无效授权或已撤销则 `401`。容器请求为 `{call_id,tool,arguments}`，call_id 匹配 `^[\w.:-]{1,128}$`，tool 必须已选中，arguments 必须为对象；坏 JSON/形状返回 `400 {error_code:"invalid_tool_call",message,retryable:false}`。这类调用不增加模型 usage。

控制器向固定 Webhook 单次发送 POST，不跟随重定向，也不自动重试：

```json
{"task_id":"550e8400-e29b-41d4-a716-446655440000","call_id":"native:call-1","tool":"lookup","arguments":{"key":"record-1"}}
```

请求含 `Content-Type: application/json` 和可选鉴权头，信号受请求断开、broker 撤销和工具超时限制。HTTP 200 响应须为 JSON 对象且含字符串 `result`，UTF-8 原始结果不超过 64 KiB：

```json
{"result":"记录内容"}
```

Webhook 响应流总上限为 256 KiB（含 JSON 转义开销）；超过后取消读取，返回 `502 host_tool_response_too_large`。HTTP 200 的无效 payload 返回 `502 invalid_host_tool_response`。非 200 的 4xx/5xx 保留 HTTP 状态（包括 401/403），仅透传有界 `error_code`、单行 `message`（或 detail）、`hint`（或 recovery）、boolean `retryable`；其他 HTTP 状态映射为 502。非 JSON 错误只保留最多 320 字符单行文本，默认码 `host_tool_http_error`。容器宿主工具桥不会因这些 401/403 触发模型授权刷新。

### 私有耐久幂等账本

账本固定为 `<jobDir>/host-tool-ledger.json`，权限 `0600`，父任务目录 `0700`；使用短 socket 根目录时仍保留在 jobDir。文件结构为 `{version:1,entries:{"<call_id>":{call_id,tool,arguments_sha256?,side_effect,status,started_at,finished_at?,http_status?,body?}}}`。新 started 记录始终保存规范 JSON 参数的 SHA-256 `arguments_sha256`，存在时必须为 64 位小写十六进制；旧 v1 记录可缺省，继续按已有重放语义加载。拒绝损坏 JSON、非法记录、符号链接、硬链接及非普通文件。变更通过任务内队列写 `host-tool-ledger.<uuid>.tmp`（0600），先 `FileHandle.sync()`，关闭后 rename 原子替换；必须在 started 耐久落盘后才调用 Webhook。落盘失败即停止该实例后续转发。

| 已存 call_id | 行为 |
| --- | --- |
| 不同 tool | `409 call_id_mismatch` |
| 相同 tool 但已存参数指纹不同 | 在结果重放和 readonly 重试之前返回 `409 {error_code:"call_id_arguments_mismatch",message:"call_id was already used with different arguments",retryable:false}` |
| `completed` | 原样返回已存 HTTP 状态及结果/错误，不调用 Webhook、不再消耗配额 |
| 当前进程仍在执行 | `409 tool_call_in_progress`，不自动等待或重试 |
| 中断后 `started` 且 mutating | `409 tool_outcome_unknown`，禁止重新执行；需由业务方核实远端结果 |
| 中断后 `started` 且 readonly | 允许同 call_id 再次调用，不重复计入不同调用配额 |

不同 call_id 先串行预留预算，再可并行访问 Webhook。超过配额返回 `429 host_tool_limit_exceeded`。缺失/非法凭据返回 `500 host_tool_misconfigured`，不登记 started。超时返回 `504 host_tool_timeout`，网络错误返回 `502 host_tool_unreachable`，仅 readonly 标记 retryable；客户端断开/任务取消返回 `499 host_tool_aborted` 或关闭连接。这些未知结果及响应超大均保留 started，变更操作不会在恢复后盲目重复执行。有效 200、无效 200 和有完整响应的非 200 均耐久记录 completed。

## 控制平面环境变量

直接运行时使用 Node.js 24.9 或更高版本、Docker CLI 和已构建的 Linux task 镜像；先执行 `npm run build`，再执行 `npm run task-api:dsh`。容器部署由 `control` 镜像提供 Node 和 CLI，以下变量传入控制器。

| 变量 | 默认值 / 约束 |
| --- | --- |
| `DIAGENT_TASK_API_TOKEN` | 必填，非空可见 ASCII，调度器 Bearer token |
| `DIAGENT_TASK_API_HOST` | `127.0.0.1` |
| `DIAGENT_TASK_API_PORT` | `8001`，整数 1–65535 |
| `DIAGENT_TASK_API_ROOT` | `diagent-jobs`，持久化任务根目录，建议 Linux 使用 `/var/lib/diagent/jobs` 等短绝对路径 |
| `DIAGENT_TASK_PROFILES_DIR` | `diagent-task-profiles`，部署 profile 根目录 |
| `DIAGENT_TASK_HOST_ROOT` | 无默认值；API_ROOT 对应的 daemon bind 绝对路径，与 JOBS_VOLUME 互斥 |
| `DIAGENT_TASK_JOBS_VOLUME` | 无默认值；jobs 所在实际命名卷，使用相对 API_ROOT 的 `volume-subpath`，与 HOST_ROOT 互斥 |
| `DIAGENT_TASK_HOST_PROFILES_DIR` | 无默认值；PROFILES_DIR 对应的 daemon bind 绝对路径，与 PROFILES_VOLUME 互斥 |
| `DIAGENT_TASK_PROFILES_VOLUME` | 无默认值；profiles 所在实际命名卷，使用相对 PROFILES_DIR 的只读子路径，与 HOST_PROFILES_DIR 互斥 |
| `DIAGENT_TASK_IMAGE` | 必填，本机已有的镜像名或 digest；禁止空值、空白及以 `-` 开头 |
| `DIAGENT_TASK_DOCKER_NETWORK` | 无默认值，仅非空 MCP 任务需要 |
| `DIAGENT_MODELS_CONFIG_PATH` | 可选，JSON/YAML 部署模型池路径 |
| `DIAGENT_TASK_MAX_UPLOAD_BYTES` | `104857600`（100 MiB），正安全整数，限制整个 multipart 请求，包含头部和分隔符 |
| `DIAGENT_TASK_MAX_CONCURRENCY` | `8`，正安全整数；包含启动中和运行中任务，以及未停止成功的孤儿容器 |
| `DIAGENT_TASK_DEFAULT_MEMORY` | `2g`，正数字，可带 `k/m/g` 后缀，不区分大小写 |
| `DIAGENT_TASK_DEFAULT_CPUS` | `2`，有限数且 `0 < cpus <= 128` |
| `DIAGENT_TASK_DEFAULT_PIDS_LIMIT` | `256`，安全整数 16–65536 |
| `DIAGENT_TASK_TIMEOUT_MS` | 未设置时执行器默认 1800000；部署覆盖须为安全整数 1000–2147483647 |

映射的容器根目录由入口先解析为绝对路径；嵌入调用 `createTaskDocker(image, network, defaults, mapping)` 时，显式提供绝对 `containerRoot` / `containerProfilesDir`。这两个根对应 `TaskJobs` 实际使用的目录。

| Compose 配置或动态凭据变量 | 行为 |
| --- | --- |
| `DIAGENT_CONTROL_MODELS_CONFIG_PATH` | 仅 Compose 使用，默认 `./models.yaml`，宿主已存在的模型池文件；容器内设置的仍是 **`DIAGENT_MODELS_CONFIG_PATH`**，无 TASK 前缀变体 |
| `DIAGENT_CONTROL_PROFILES_PATH` | 仅 Compose 使用的 profile bind 来源，默认取 HOST_PROFILES_DIR，再回退到 `/var/lib/diagent/profiles`；Windows 客户端路径与 daemon 路径不同时单独设置 |
| `DIAGENT_TASK_HOST_PROFILES_DIR` | Compose 默认 `/var/lib/diagent/profiles`，供同级任务挂载使用的 daemon 绝对路径；必须对应控制器内同一份 profile 数据 |
| `REVIEW_MODEL_API_KEY` | Compose 预留传入控制器的示例凭据，模型池的 `api_key_env` 引用它时才使用；无默认密钥 |
| 模型池 `api_key_env` 所指变量 | 选择该模型时读取；其他名称须自行注入控制器，未使用的模型不强制有凭据 |
| 私有工具 `auth_header_env` 所指变量 | 每次调用时读取完整鉴权 header；须自行注入控制器 |

Compose 固定 API_HOST=`0.0.0.0`、API_ROOT=`/data/jobs`、JOBS_VOLUME=`diagent-control-jobs`、PROFILES_DIR=`/data/profiles`，IMAGE 默认 `dios-diagent-task:dsh-dev`。资源、并发和上传等其余 CLI 变量使用上表默认值；需要修改时在 Compose override 的 `environment` 中配置，不会自动继承宿主同名变量。

资源优先级为私有 profile 策略、部署默认值、固定默认值。Docker 使用 `--memory`、`--cpus`、`--pids-limit`；超时通过 `DIAGENT_TASK_TIMEOUT_MS` 交给执行器。协议相关容器变量固定为：

```text
TASK_CONFIG=/run/diagent/task.json
OUTPUT_DIR=/workspace/output
TRIGGER_MODE=once
DIAGENT_ENABLE_DIOS_EVENTS=false
DIAGENT_TASK_PROTOCOL_DIR=/run/diagent/protocol
DIAGENT_TASK_MODEL_SOCKET=/run/diagent/protocol/model.sock
```

`DIAGENT_TASK_MODEL_SOCKET` 仅在启用 broker 时设置。控制平面还注入：

| 容器变量 | 含义 |
| --- | --- |
| `DIAGENT_TASK_TRACE_LEVEL` | `off` / `standard` / `full`；控制平面默认 `standard`，独立直接运行容器未设置时为 `off` |
| `DIAGENT_TASK_TRACE_STREAM_TOKENS` | `true` / `false`；默认 `false`，开启时要求 trace level 非 `off` |
| `DIAGENT_TASK_HOST_TOOL_BRIDGE` | 选中宿主工具时设置 `true`，容器只通过本地受管代理调用工具 |
| `DIAGENT_TASK_PAUSE_ON_LIMIT` | 仅获准暂停时设置 `true` |
| `DIAGENT_TASK_RESUME_SESSION` | 恢复时设置检查点 UUID，新任务不设置 |

两个轨迹变量的非法值抛 `TaskConfigError`，任务失败码为 `invalid_config`。没有向容器注入宿主环境变量或上游 API key 的入口。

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
  "allow_pause_on_limit": false,
  "max_trace_level": "full",
  "default_trace_level": "standard",
  "allow_trace_stream_tokens": true,
  "default_trace_stream_tokens": false,
  "max_recursion_limit": 100,
  "max_tool_rounds": 20,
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

任务默认在 `<root>/<id>/control/` 读写 `result.json` 和模型 socket。完成时读取 `steps`、`summary`、`error_code`、`error`、`checkpoint_ref`、`usage`。缺少结果文件时按容器退出码回收；非法 JSON、非普通单链接文件或超过 1 MiB 的结果标记 `invalid_task_result`。`exitCode === 0` 且结果为 `paused` 时返回暂停；退出成功且结果不是 `failed` 时完成，其余失败。`created` 或丢失容器均失败。HTTP 控制平面的退出码优先：只有容器退出码为 `0` 才可能登记 completed 或 paused，result.json 自报成功不能覆盖非零退出。

broker 接受经过本地授权的 `POST /v1/chat/completions`，以及配置宿主工具时的 `POST /tools/call`；其他路由 `404`，授权错误或撤销后 `401`。文本请求上限 16 MiB，图片模型为 32 MiB，超限 `413`。每个转发请求累计一次 `model_requests`；JSON 或 SSE 响应的 usage 累计 Token。SSE 立即透传且每个请求取最新累计 usage，避免重复计数。JSON 旁路解析最多保留 32 MiB，SSE 单行最多保留 1 MiB；超出时仍完整转发响应，但不能提取该 JSON 响应或 SSE 行的 usage。上游缺少可解析 usage 时 Token 保持零，因此统计不替代供应商账单；模型请求没有自动重试。非 2xx 上游错误体先收集至最多 64 KiB，再替换真实上游 api_key 的原文、URL 编码、JSON 转义及 base64/base64url 形式；跨 chunk 凭据同样脱敏，超限时取消读取并返回固定安全错误，不透传部分错误体。2xx JSON/SSE 的流式转发与计量保持上述规则。broker 存在时，以其统计覆盖容器自报 usage。

有活跃任务时控制器每 2 秒扫描一次，计时器不会阻止进程退出；为空或关闭时停止。HTTP 轮询和后台扫描合并同一任务的刷新。终态先原子落盘，再回收容器。普通已退出容器删除失败时保留待清理标记，后续轮询或启动对账重试。

启动时，控制器在监听 HTTP 前执行 `jobs.reconcile()`：

| 已存任务与 Docker 状态 | 处理 |
| --- | --- |
| `starting/running`，容器 exited/dead/created/不存在 | 读取结果、生成终态、清理容器 |
| 容器仍运行，状态标记 `usesBroker`，当前进程没有该 broker | 标记 `failed`，`error_code: control_plane_restarted`，`error: Control plane restarted while task broker was active`；停止并移除容器 |
| 容器仍运行且无需 broker | 继续追踪并占用并发槽位 |
| 终态但清理未完成 | 重试持久化的清理操作 |

运行中孤儿容器若停止失败，继续占槽并由后台扫描重试；停止成功后才释放槽位。API 服务关闭会关闭 broker 和计时器，运行容器由下次启动对账处理。此入口不恢复上游凭据或重新签发运行中任务的模型授权。

## 进程生命周期与保留策略

CLI 在启动对账前调用 `jobs.acquireLock()`，以 `wx`、权限 `0600` 创建 `<root>/.controller.lock`，保存所有权元数据。锁元数据包含 `{pid,started_at,hostname,socket}`，Linux 另存内核 `boot_id` 与 `/proc/self/stat` 的进程启动时刻 `proc_start`。POSIX 为每个持有者绑定权限 `0600` 的唯一 `.ctl-<随机值>.sock` 探针；元数据只存文件名，探测时从当前根目录解析，支持共享卷在不同容器中的不同挂载点。连接成功即拒绝启动，报 `Another control plane instance holds this task root (pid ...)`，不依赖 PID namespace；只有探针返回 ECONNREFUSED 或 ENOENT 才允许接管。权限错误、超时、无效锁和未知状态均拒绝接管。旧格式锁若有 `.controller.lock.sock` 也优先探测，否则沿用 PID 检查：PID 存活或 EPERM 拒绝，仅 ESRCH 允许接管。关闭仅删除文件身份、PID 与 started_at 均属于本实例的锁，并关闭自身唯一探针，避免关闭旧实例时删除后继实例的 socket。嵌入的 `createTaskApi` / `createTaskApiController` 不自动加锁，嵌入方若共享持久根，应显式调用 `acquireLock()` 并在监听前 `reconcile()`。

接管陈旧锁期间使用同为 `0600` 的 `.controller.lock.recovery` 独占文件保存 `{pid,started_at}`，串行化再次核对、删除与重建，防止两个接管者都获锁。正常结束会删除该文件；接管途中崩溃留下它时保守拒绝再次接管，错误提示要求操作者核实旧实例和接管进程都已停止，再移除残留恢复锁。不会自动删除恢复锁并递归抢占。

Docker 重启后即使新旧进程都为 PID 1，旧探针已无内核监听者，因此可经恢复锁安全接管；不会仅因 `pid === process.pid` 删除锁。探针路径超过 104 字节时明确拒绝启动，应缩短控制器视角的任务根目录。Windows 使用任务根派生的本地命名管道，不将其作为 Linux 可挂载 socket。没有探针的旧格式锁仍受 PID namespace 限制：如 PID 被复用，必须由操作者确认旧持有者已停止后再清理旧锁。

`jobs.reconcile()` 在监听前清理 `<root>/.uploads` 内的遗留暂存项，不跟随目录链接。此操作只用于没有上传在途的启动阶段，不能作为在线清理命令调用。

CLI 收到 SIGTERM / SIGINT 后输出关闭开始日志，停止接收 HTTP 连接并中止 SSE。最多等待 10 秒后以 `server.closeAllConnections()` 关闭遗留连接；HTTP 排空后等待提交队列、任务操作、broker handler 和工具账本收尾，释放根锁，输出完成日志并退出 `0`。计时器使用 unref，不阻止空闲进程退出；这不是 Docker 调用或上游 handler 的整体超时保证。正在运行的容器仍由下次启动对账回收。

运维可在停止控制器后运行保留策略（命令也会获取相同根锁，控制器持锁时拒绝运行）：

```sh
npm run task-api:prune -- --root /data/jobs --max-age-hours 168 --dry-run
node dist/task-api/prune.js --root /data/jobs --max-age-hours 168
```

`--root` 默认 `DIAGENT_TASK_API_ROOT || 'diagent-jobs'`；`--max-age-hours` 必填，接受非负有限数字；可选 `--include-paused` 和 `--dry-run`。只删除 completed/failed/cancelled 任务，paused 必须显式包含；要求 cleanupPending 与 stopPending 都不为 true，finished_at 合法且年龄达到阈值。活动、损坏、缺结束时间或仍待回收的记录会跳过。随后清理指向已不存在任务目录的 `.idempotency/*.json`，删除前必须验证完整索引：`version === 1`、合法 `key`（1–128 位字母数字或 `._:-`）、UUID `task_id`、64 位十六进制 `fingerprint` 和合法字符串 `created_at`；缺字段、损坏或非法索引保留。stdout 仅打印一行 `{deleted:[id],skipped,idempotencyDeleted}`；dry-run 返回预计删除项与索引数而保留文件。不会自动运行保留策略，也不处理嵌入选项 brokerSocketDir 指向的外部目录。

## 本地验证与平台限制

| 命令 | 验证范围与执行方 |
| --- | --- |
| `npm run build` | Node 24 TypeScript 编译 |
| `node --test tests/task-api-docker-dood.test.mjs` | POSIX/Windows bind 翻译、命名卷目录与单文件、越界及非法配置、真实 CLI 冲突拒绝；不启动 Docker |
| `node --test tests/task-api-control-runtime.test.mjs` | 在镜像复制清单的隔离目录导入 server；禁止从外部目录补依赖 |
| `npm run test:task-api` | 独立 API、模型 broker、multipart、SSE/取消、Webhook/恢复、挂载与依赖 smoke；另含需 DSH 的 trace 运行时测试 |
| `npm run test:task` / `npm test` | 一次性运行时回归 / 全量本地测试；需要完整开发依赖 |
| `docker compose config` | 操作者核对三种服务装配、路径、实际卷名与回环端口；输出含凭据，勿公开 |
| `docker compose build agent-control agent-task` | 操作者构建独立控制器及 sandbox；镜像内 smoke 验证导入及 Docker CLI |
| `docker run --rm --entrypoint docker dios-diagent-control:dsh-dev --version` | 操作者验证静态 CLI 可执行；不要求连接 daemon |
| `docker compose up -d agent-control` + 上述 curl 流程 | 操作者验证 Linux/Windows Docker Desktop 真实 socket、单文件挂载、上传、流、取消、恢复和产物 |
| `.github/workflows/build-dsh-image.yml` | 操作者触发：构建 task-base/service/control；task 包含 `task-trace`；control 仅运行无 SDK 的控制平面文件，检查 CLI；三张均测试成功后才可手动发布 |

CI 的 control 测试命令（挂载 `tests/` 到 `/app/tests`，不挂载宿主开发依赖或 dist）：

```sh
node --test tests/standalone-task-api.test.mjs tests/task-api-broker.test.mjs tests/task-api-multipart.test.mjs tests/task-api-stream-cancel.test.mjs tests/task-api-host-tools-resume.test.mjs tests/task-api-docker-dood.test.mjs tests/task-api-control-runtime.test.mjs tests/task-api-hardening.test.mjs
```

task 镜像覆盖 SDK 相关 trace；control 镜像只验证控制器的轨迹读取/SSE，不安装 SDK。三个 CI 测试标签为 `diagent-task:ci`、`diagent-service:ci`、`diagent-control:ci`，发布仓库为 `agent-task`、`agent-service`、`agent-control`，标签沿用 `dsh-<完整提交SHA>`。task 与 service 的 CI 文件列表按各自运行时分工，控制器测试归 control 步骤。

控制平面容器使用 Linux，包括 Windows Docker Desktop 的 Linux VM。AF_UNIX 路径在本实现限制为 104 字节，过长会明确报错；请缩短**控制器视角**的 `DIAGENT_TASK_API_ROOT`。默认 `/data/jobs/<UUID>/control/model.sock` 足够短；只更改 sandbox 内目标路径无效。

嵌入调用者也可给 `TaskJobsOptions.brokerSocketDir` 指定短根目录：每任务整个协议目录放在该根目录的 `<id>/` 下并挂载到同一个容器协议路径，`<jobDir>/control` 仍创建但不存放该任务结果。启用 HOST_ROOT 或 JOBS_VOLUME 映射时，该目录也必须位于 `containerRoot` 内，否则启动任务会被拒绝。重启必须保持相同选项，保留策略也需包含该目录。CLI 不提供该选项的环境变量。

Windows Node 的 IPC 使用 `\\.\pipe\...` 命名管道；测试以独立管道验证 broker，不将其视为 Linux 容器可挂载的 socket。普通文件路径在本机 Node 24 返回 `EACCES`，应在 Linux 环境验证真实镜像、socket 挂载、MCP 网络及容器资源限制。相关 IPC 行为见 [Node.js 官方文档](https://nodejs.org/download/release/v24.22.2/docs/api/net.html#ipc-support)。容器构建、部署和 CI 由操作者执行。
