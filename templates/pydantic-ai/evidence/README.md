# 双入口镜像验收 · 2026-12-15

按[样例命令](../README.md#本地验收)构建并取得本地 Docker image ID。Task 和 Service 都直接使用下表 ID 启动。测试镜像未发布，重建时需要重新取值。

| 项目 | 实测值 |
| --- | --- |
| 目标平台 | Linux/arm64，Python 3.12.16 |
| Docker image ID | `sha256:99cac22eb195211970b984b833d1dfa510bd85ba094d1f372f9a4c8ba41176b6` |
| 基础镜像 | `python:3.12-slim@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016` |
| SDK | [DiOS ec93881 的源码](https://github.com/HQIT/DiOS/tree/ec93881b8f556b5124d97acbcb02df5dac65380e/sdk/python) 构建的 0.1.23 wheel，SHA-256 为 `9bc6c9893e95e5368bc6d37ac2703027d6cba509b31bd87989fe506a236f0646` |
| 运行依赖 | Pydantic AI Slim 2.81.0、AG-UI Protocol 1.0.0、MCP 2.3.0、OpenAI 3.69.1、Anthropic 2.21.0，完整版本见[依赖清单](../requirements.txt) |
| 复验 | 构建期 `pip check` 通过，容器内 19 项单测全部通过，`python3 tests/smoke.py "$image"` 返回 `PASS` |

## 如何读实测数据

[OpenAI Chat Completions](openai.jsonl) 与 [Anthropic Messages](anthropic.jsonl) 各保存一轮独立的合成测试结果。每行是一个 JSON 对象，首行记录镜像身份。Task 的 `frames` 按 stdout 顺序保留完整帧。Service 的 `body` 和 `sse` 保存客户端请求与收到的事件流，`stop-now` 仅保存断开前收到的部分。每个文件末尾按 `mode` 和 `provider_request` 保存启用工具时模型端收到的请求正文，不包含认证头。各轮 ID 和时间戳不固定。

| 条件 | 两种模型协议上的结果 |
| --- | --- |
| Task 无工具和 Skill | 一次模型调用，10 tokens，输出与摘要一致，退出码 0 |
| Task 选中工具与 Skill | 首次模型请求仅含 Skill 描述。按需读取正文，工具调用经历 ready、目录查询、请求、推进与成功核验。三次模型调用合计 30 tokens，结果为 `Checked sample-1.`，附工具返回摘要 |
| Task 非法配置或缺通道 | 覆盖模型或凭据的尝试被拒绝。启用工具但未提供通道时拒绝执行。只发 session 和 error，非零退出 |
| Service 无工具或启用工具 | 两段文本增量，单个成功终态。模型能读到选中的 Skill 内容，客户端未收到加载工具或其回执。网关额外列出的工具未交给模型 |
| 跨实例历史 | 从首轮实际 SSE 组装工具调用、回执和答案，另一容器接收完整历史及新问题，只发起一次模型请求，无重复工具调用 |
| Service 异常 | 请求试图改写平台设置时 HTTP 400，未调用模型。上游异常以脱敏的 RUN_ERROR 结束 |
| 并发与中断 | 同实例第二条流在第一条流暂停期间完成，客户端随后关闭第一条流，模拟模型端在 6 秒检查窗口内观察到断开。没有把主动中断记为成功 |

本次只覆盖容器内的协议互操作。Worker 套接字对端模拟了审批及回执，未执行真实 E2AG 授权。Service 网关使用隔离网络中的测试替身，未证明生产网关逐轮授权、撤权或外部操作回滚。未向真实模型发送数据，未验证其他 CPU 架构。

## 现有入口回归

使用 `ce6e112` 的干净源码及新增样例目录运行 DSH 全套测试。macOS 上将源码目录直接绑定到容器 `/app` 时，989 项中 909 通过、79 失败、1 跳过。失败日志包括 29 项 socket 权限变更返回 EINVAL 和 15 项模型 socket 绑定错误。改用容器原生文件系统运行后，988 项通过、0 失败、1 项非 Linux 专用测试跳过。使用下列命令复查，`SOURCE` 指向干净的 DiAgent 源码根目录。

```bash
docker run --rm --platform linux/arm64 -v "$SOURCE:/src:ro" -w /app \
  node:24-bookworm-slim sh -ec \
  'cp -R /src/. /app/ && npm ci --no-audit --no-fund --ignore-scripts && npm test'
```

## 独立复核

- 代码复核已确认执行时限、用量和错误分类、实际工具回执校验、SDK wheel 隔离及子任务工具边界。设计复核确认两个入口复用装配函数，执行协议分别由 Task 和 Service 处理。加载 Skill 的中间步骤保持私有，客户端回传的历史不构成授权。
- 本次复核在 Linux/arm64 重新执行 19 项测试与两个模拟模型端点的烟测，均通过。另在独立的 Linux/amd64 环境，使用相同的 SDK wheel、源文件和依赖清单构建。镜像 ID 为 `sha256:1916a85d47271e77db41c9367cc15d9b8bb37bfe58bf3516c3a01e05c22100ee`，[19 项单测通过](linux-amd64.txt)。不同体系结构的本地镜像 ID 不相同。
- 这些结果只支持隔离样例。verify_required 能核实同一会话中存在匹配工具与参数的成功记录，不能独自证明同样参数执行的独立次数。实际接入还需以业务回执和下游计数复核。并发测试未验证生产授权、带工具的共享用户隔离或下游副作用撤回。
