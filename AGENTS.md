# DiAgent 开发约定

- 开工前读取 `C:/Users/zewan/.agents/AGENTS.md` 和本轮涉及的加载地图条目。
- 一次推进一个已确认的工作项。开工和收尾时更新 [v0.1 待办](docs/TODO.md)，记录验收证据、评审决定和待验证项。
- 功能和修复使用 TDD。先约定调用接口与验收行为，写一个会因该行为缺失而失败的测试并运行，再实现到通过。每轮只推进一个行为。完成后运行受影响测试。
- 每项功能通过测试后，委派两个独立子 Agent。代码评审核对契约、异常和测试。高层设计（HLD）评审核对模块职责、可复用逻辑和设计模式的适用性，并指出具体调用者及引入成本。处理发现并复验后记录结论。
- 本地任务构建与验证命令见 [README](README.md#typescript--dsh-一次性任务试点)。容器部署和 CI 由操作者执行。
- 常驻服务启动与验证命令见 [README](README.md#typescript--dsh-常驻服务试点)。
- 修改独立任务 API、DooD 挂载、profile 装配或容器状态回收时，按权威 [控制平面文档](docs/control-plane.md) 核对部署边界、环境变量和运行回归。定向验证使用 `npm run test:task-api`；control 运行依赖只允许复制清单内模块，类型导入以编译产物为准。
- 操作者构建三类镜像使用 `docker compose build agent-task agent-service agent-control`，目标分别为 `task-base` / `service` / `control`；`office-task` 仅为任务兼容别名。task/service 继承裁剪后的 runtime，control 独立基于 Node 24。能力标签与构建裁剪边界见 [README](README.md#typescript--dsh-一次性任务试点)。DiOS 的开发配置继续使用 task/service 的 `dsh-dev` 镜像。
- 裁剪脚本只在构建期独立安装目录执行；本地使用 `node --test tests/prune-runtime.test.mjs` 验证临时 fixture，禁止对开发用 `node_modules` junction 执行。全量本地验收使用 `npm test`。
