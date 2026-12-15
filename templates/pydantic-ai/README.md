# 用一张镜像运行 Worker 任务和 AG-UI 服务

这个独立样例演示同一个 Pydantic AI Agent 如何接收 DiOS Worker 任务，或在一次 HTTP 请求内完成一轮流式对话。现有 DSH Dockerfile、Compose 和任务控制器保持原有入口。两个进程各自消费平台提供的配置，样例不创建任务、分配身份或管理容器。

## 本地验收

需要 Bash、Python 3.12、pip、启用 BuildKit 的 Docker，以及含提交 `ec93881b8f556b5124d97acbcb02df5dac65380e` 的 DiOS 仓库。在本目录设置 `DIOS_REPO` 指向该仓库。脚本从指定 Git 对象导出 `sdk/python`，构建 `dios-sdk` 0.1.23 wheel。Python 依赖见 [requirements.txt](requirements.txt)。

```bash
./build.sh "$DIOS_REPO"
image=$(docker image inspect diagent-pydantic:local --format '{{.Id}}')
docker image inspect "$image" --format '{{.Id}} {{.Os}}/{{.Architecture}}'
docker run --rm --network none --read-only --tmpfs /tmp \
  -v "$PWD/tests:/app/tests:ro" "$image" python -m unittest discover -s tests
python3 tests/smoke.py "$image"
```

默认从包索引安装锁定依赖。如果已为目标平台下载这批 wheel，可把 `WHEELHOUSE` 指向该目录，容器安装阶段将禁用包索引。生成 SDK wheel 的主机仍需可用的构建依赖。可通过 `PYTHON` 选择构建解释器，`IMAGE` 设置本地标签。

[烟测](tests/smoke.py) 创建 Docker 内部网络、具名卷和临时配置，结束时移除。本机无需开放端口或提供真实凭据。测试用随机值核对两种模型请求的认证头，仅打印合成请求和回执。模型、Worker 工具通道和托管网关使用[协议替身](tests/fixture.py)，镜像中的 SDK、MCP 客户端、模型循环和 AG-UI 适配器使用实际实现。成功时末行是 `PASS`。[实测记录](evidence/README.md)列出覆盖范围和未验项目。

## 交给平台启动

同一镜像 ID 的两种命令如下。容器默认用户为 `10001:10001`，可使用只读根文件系统和可写的临时目录 `/tmp`。Service 是默认命令，Worker 传入完整的 Task 命令。

| 模式 | 命令 | 输入与结果 |
| --- | --- | --- |
| Task | `python -m dual_agent task` | `DIOS_WORK_INPUT` → stdout JSONL 与进程退出状态 |
| Service | `python -m dual_agent service` | 端口 8000，`GET /health` 与 `POST /v1/runs` |

平台只读挂载 `/opt/dios/agent.json` 和只含模型凭据文本的 `/run/secrets/model_key`。凭据需允许容器用户读取。下例地址由隔离测试网络提供。

```json
{
  "provider": "openai",
  "model": "demo",
  "base_url": "http://mock:8080/v1",
  "tools": [],
  "skills": []
}
```

- OpenAI 模式调用 Chat Completions。Anthropic 模式使用 `"provider": "anthropic"`，模拟地址为 `http://mock:8080`，客户端补上 `/v1/messages`。生产网络、端点与凭据由部署方管理。
- Task 启用 `"tools": ["tool-a"]` 时，平台须注入 `DIOS_TOOL_SOCKET` 并给会话授予对应工具。模型只能看到所选工具与通道目录的交集。工具列表仅限定允许范围，可不调用或只用部分工具。模板把实际调用的工具名和参数交回通道的 `verify_required` 校验。缺通道或实际调用未通过核验时失败。子任务命令不适用普通工具核验流程，配置中拒绝 `dios_task_submit`、`dios_task_get` 和 `dios_task_list`。
- Service 的隔离测试在选择工具时还指定 `"tool_gateway": "http://mock:8080/mcp"`，只由平台装配受控网关。URL 字段本身无法证明网关已执行授权。平台须限制网络出口，禁止把网关指向未经授权的外部 MCP。**在逐轮身份、授权与撤权经过真实平台验证前，生产 Service 应保持工具为空，禁止对外直接开放此样例。**
- `"skills": ["check"]` 按目录名选择只读挂载的 `/opt/dios/skills/check/SKILL.md`。使用 UTF-8，单文件上限 64 KiB。初始提示只含名称与描述，模型通过 `load_skill` 按需读取正文。加载工具使用 Pydantic AI 的私有可见性，直接调用与回执均不发送给客户端，也不接受客户端在历史中提供该调用。模型仍会读到正文，请勿把秘密写入 Skill。模板不执行 Skill 脚本。空列表不注册加载工具。

```markdown
---
name: check
description: Check a sample
---
Compare the returned identifier with the requested identifier.
```

## Task 的一次执行

支持任务控制台的 `{"goal":"Use tool-a to check sample-1.","sample":{"id":"sample-1"}}` 或简单的 `{"prompt":"Check sample-1."}`。两种输入互斥，遵守 SDK 的 16 KiB 输入上限。样例数据只作为用户内容。模型、凭据、工具及 Skill 不从任务中装配。

1. 输出并刷新唯一的 `session`。启用工具时等待 Worker 确认会话，再启动 SDK 的 `dios_sdk.mcp` 子进程。子进程的 stdio 只传 MCP。
2. 模型运行结束、证据核验完成后，依次输出 `output`、`usage` 和 `result`。后两帧沿用原 session ID。正常退出码为 0。`summary` 与答案一致，`evidence` 保存工具返回文本的 SHA-256。没有调用外部工具时仅保存输出摘要，可检查传输一致性，不能证明外部事实。
3. 失败时输出 `error` 并非零退出。非法输入产生 `RESULT_FORMAT_INVALID`，证据不足产生 `EVIDENCE_INSUFFICIENT`。模型限流、模型超时和本轮超时分别报告 `PROVIDER_RATE_LIMITED`、`PROVIDER_TIMEOUT`、`PROCESS_DEADLINE_EXCEEDED`。其余未分类异常使用 `AGENT_EXECUTION_REJECTED`。已发生的模型用量在核验失败时仍会报告，无法确认完整用量时使用 `quality=invalid` 和空值对象。涉及副作用的 Profile 应关闭重放，设 `replay_safe=false` 和 `max_attempts=1`。消费方仍须检查退出状态、帧完整性、会话及证据。

## Service 的一轮对话

健康检查返回 HTTP 200 和 `{"status":"ok"}`，只确认进程已加载配置。以下 JSON 提交到 `POST /v1/runs`，响应为 `text/event-stream`。这是样例的路由约定。

```json
{
  "threadId": "thread",
  "runId": "first",
  "messages": [{"role": "user", "id": "question", "content": "Check sample-1."}],
  "tools": [],
  "state": {},
  "context": [],
  "forwardedProps": {}
}
```

请求最大 256 KiB。客户端每轮提交完整文本历史和新的 user 消息。按顺序配对 assistant 的 `toolCalls` 与 tool 的 `toolCallId`，所有工具结果返回后再提交 assistant 答案。历史仅提供上下文，不授予执行权限。不同实例可接收后续轮次，无需共享会话缓存。多模态、客户端工具、system/developer 指令和非空转发配置均不在此样例范围。

非法请求在开流前返回 HTTP 400 和 `{"error":"invalid_request"}`。正常流从 `RUN_STARTED` 到 `RUN_FINISHED`，包含文本增量及适用的工具事件。流内异常以脱敏的 `RUN_ERROR` 结束。客户端断开当前连接会中断该流，不提供独立停止接口。退出后已经完成的外部操作不会自动回滚。

Task 与 Service 各有 120 秒执行预算。Service 从接收请求体开始计时，读入超时返回 HTTP 408。流内超时按流内异常结束。每轮模型请求上限为 8 次，工具调用上限为 16 次。两个入口分别创建 OpenTelemetry span，记录 session ID 或 run ID，未配置导出器。
