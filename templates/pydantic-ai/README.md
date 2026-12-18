# Pydantic AI 受管任务

可选的一次性任务适配器。DiOS Worker 通过 JSONL v1 启动进程，E2AG 管理执行授权、审批与工具派发。默认 DSH、常驻服务和前端协议保持独立。

## 运行条件

- 在独立 Python 3.12 镜像内安装 requirements-task.txt 和 DiOS 提供的 dios-sdk 0.1.23 wheel，将 dual_agent 放入工作目录。Worker 命令为 `python -Bu -m dual_agent.managed`。
- Worker 的受管配置固定镜像、模型配置文件摘要、凭据版本和网络出口。仅允许批准的 HTTPS OpenAI 兼容网关。模型名以网关请求别名为准，实际路由由网关管理。
- 只读挂载 `/opt/dios/agent.json`，将文件原始字节的 SHA-256 十六进制值写入 launch.environment 的 `DIAGENT_CONFIG_SHA256`。通过 Worker 的 secret_refs 和 tool_channel.worker_secret_refs 将已授权凭据只读挂载到 `/run/secrets/model_key`。技能目录为 `/opt/dios/skills`。
- 入口要求 Worker 注入运行、尝试标识和工具通道，绑定会话后才调用模型。暂不支持无工具通道的配置。工具清单只选用已授权别名，勿为建立通道额外授予权限。

```json
{"provider":"openai","model":"approved-model","base_url":"https://gateway.example.org/v1","tools":["repository_search"]}
```

任务只接收 `{"prompt":"…"}` 或 `{"goal":"…","sample":{}}`。模型、凭据和网关均由受管配置提供。审批拒绝返回 TOOL_APPROVAL_DENIED，不生成成功结果。
