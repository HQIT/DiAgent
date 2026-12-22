# DiAgent v0.1 待办

按 [兼容基线](2026-11-diagent-v0.1-compatibility-baseline.md) 跟踪实现、测试、评审和部署验证。依赖同一入口的功能按顺序推进，每项验收证据在完成后补齐。

运行时集成分支为 `integration/agent-runtime`，本地切换见 [运行时协作](../README.md#运行时协作)。TypeScript + DSH 是默认实现，旧镜像仅用于切换验证与回滚。

## 统一运行契约 0.2

- [x] [Service HTTP 声明](../schema/adapter.schema.json)与[文本样例](../schema/service-http.example.json)保留 Task 兼容。本轮规定 JSON 明确 stop，SSE 先 stop 再 DONE。model 可选且不授予权限。代码与设计自审后 Node 24、26 专项各 23 项通过，含错误、断流和取消。跨仓 11 组声明一致，6 组准入反例被拒。短路径容器恢复测试 112 项通过。真实镜像通道、撤权与释放另验。

- [x] 受管模型通道 `model-socket-v1`。代码评审后改为关闭转发两端再检查取消，保留直连测试。设计评审确认宿主授权、容器断网和逐轮释放。Linux 构建和 6 项定向测试通过。Docker 联验中，同一 DSH 连续完成 5 项工作，ecnu-max 经 Worker 调用，5 个独立会话，审批后工具执行一次。

- [x] [常驻工具](../tests/managed-resident.test.mjs)。每次工作重新绑定 Worker 会话，关闭旧通道后才允许首次释放。代码和设计评审补充了释放重查及工具目录变化约束。Linux 构建和 4 项定向测试通过，覆盖同进程两次 MCP 调用、监听重建和释放重查。审批、工具目录版本及动态工具凭据由 DiOS 管理。

- [x] [受管 DSH 常驻](../README.md#同一工作范围内常驻)。同范围串行复用，逐次签发回执。代码与设计评审指出的初始化取消、失败回执读取均有[定向用例](../tests/managed-resident.test.mjs)。Linux 构建及 8 项相关测试通过。DiOS 本地 Docker 联验使用真实 DSH 和固定响应模型，跨范围重启后请求不含前一范围的内容。

- [x] P1-14 [按 Attempt 释放](../README.md#按-attempt-释放)。代码与设计评审确认独立模型代理缺少退出证明，此类任务保留隔离状态。预写清理标记，删除失败且临时目录不可写时仍保留原结果，返回隔离。缺少模型刷新文件时，封存失败与重放返回同一错误，Node 24 任务容器和本地各 2 项验证通过。Linux 下 7 项定向测试通过，覆盖并发重放、跨绑定拒绝、工具通道撤除、旧释放迟到、残留和中断。常驻入口由 DiOS Worker 发起释放并裁定复用。

  构建后执行 `DIAGENT_TEST_DIOS_SDK=1 node --test --test-name-pattern="managed (DSH binds|cancel|DSH waits|release)" tests/task-result-protocol.test.mjs`。

- [x] P1-10 [按 Attempt 查询结果](../README.md#按-attempt-查询结果)。代码与设计评审发现的回执发布间隙已修复。绑定和回执原子发布，等待回执时返回原身份及 `incomplete`。Linux 下 5 项[定向测试](../tests/task-result-protocol.test.mjs)通过，覆盖原进程存活时重读、审批等待、停止待确认及失败回执。Worker 对接与最终裁决由 DiOS 承接。

  构建后执行 `DIAGENT_TEST_DIOS_SDK=1 node --test --test-name-pattern="managed (DSH binds|cancel)" tests/task-result-protocol.test.mjs`。

- [x] P0-05 [DSH 受管取消](../README.md#dsh-受管执行入口)。复用 SDK 关闭与 Task v2 结果。代码和设计评审发现的启动前误占用、超时关闭失败误记终态已修复。Linux 下 7 项[定向测试](../tests/task-result-protocol.test.mjs)通过，含真实 DSH 与 SDK 0.1.23 等待模拟审批时重复取消、停止失败及重放。实际 Worker 与 E2AG 联验见 [DiOS #81](https://github.com/HQIT/DiOS/pull/81)。

  构建后在 Linux 执行 `DIAGENT_TEST_DIOS_SDK=1 node --test --test-name-pattern="managed (DSH|cancel)" tests/task-result-protocol.test.mjs`。

- [x] P0-04 [DSH 受管执行入口](../README.md#dsh-受管执行入口)。[定向测试](../tests/task-result-protocol.test.mjs)覆盖 Attempt 去重、会话和输入冲突、回执替换、工具范围及延迟绑定。独立代码和设计评审后补齐 SDK 就绪检查、审批等待超时和完成摘要。Linux 下真实 DSH 与 SDK 0.1.23 对模拟模型和 Worker 通道完成一次授权范围内的工具调用。实际 Worker 与 E2AG 联验待取消确认补齐后进行。

  定向测试使用 `npm run build` 后执行 `DIAGENT_TEST_DIOS_SDK=1 node --test --test-name-pattern="managed DSH" tests/task-result-protocol.test.mjs`。SDK 用例需要 Linux、可用的 Unix socket 和已安装 SDK 的 Python。

- [x] P0-01 [DSH 能力声明与样例](../README.md#智能体运行时适配层)。[协议测试](../tests/task-protocol-schema.test.mjs)核对发布版本、字段、暂停条件和事件步数。独立代码及设计评审要求的默认模型和步进事件已补齐。DiOS #56、#44 跟踪执行准入。

## #13 可选 Pydantic AI 适配器

[#13](https://github.com/HQIT/DiAgent/pull/13) 已拆分关闭。[#14](https://github.com/HQIT/DiAgent/pull/14)、[#15](https://github.com/HQIT/DiAgent/pull/15)、[#16](https://github.com/HQIT/DiAgent/pull/16) 已依次合入，更名时提交为 `c91c53a`。

- [x] 13A 平台配置与授权技能。代码和设计评审后，统一使用只读配置，隐藏校验输入并限定技能文件。模板目录执行 `python -m unittest discover -s tests -p test_config.py`，3 项通过。默认 DSH 路径不变，额外技能目录挂载待联验。
- [x] 13B 任务适配核心。代码和设计评审后，先发 session，再通过 Worker 逐次调用并核验回执。使用 DiOS SDK 0.1.23（52271eb6）、TestModel 和模拟 Worker，输入 2 项、执行 9 项通过。
- [x] [13C 受管启动](../templates/pydantic-ai/README.md)。代码和设计评审后补齐通道绑定和唯一终帧，启动 4 项、执行 9 项通过。DiOS 52271eb6 与 ecnu-max 联验通过，独立测试主体批准后 1 次调用，拒绝后 0 次。

## DSH 集成分支验收

- [x] PR [#12](https://github.com/HQIT/DiAgent/pull/12) 合入当时的 `integration/dsh-runtime`，合并提交 `3f3523f`；分支从 `master` 的 `5e22fb3` 创建，保留 74 个提交历史。
- [x] HEAD `7996ed4` 的 [DSH CI](https://github.com/HQIT/DiAgent/actions/runs/47281362012) 通过：Task、Service、Control 三镜像构建及裁剪、Task、Control、Service 测试。本次未发布镜像。
- [x] 独立代码与 HLD 评审完成，未发现阻断集成分支合并的问题。[评审结论](https://github.com/HQIT/DiAgent/pull/12#issuecomment-7404761364)。
- [ ] 目标环境切换与兼容验收继续按下方既定清单推进。独立 API 的 `completed` 需结合成果校验；控制器重启时活动 broker 丢失按 `control_plane_restarted` 表达。DiOS 受管入口保持单一任务所有者。

## 控制平面分支合并与轨迹修复

- [x] 将 `origin/rewrite/dsh-v0.1`（`c7612ac`，含 PR #15）合并至控制平面分支，保留双方功能与全部测试。Task 本地脚本与 CI 的完整 Node 参数逐字一致，同时包含 loop-guard、task-trace 和既有 API 测试，control 构建/测试/发布步骤保留。

  2026-12-02 本地证据（Windows / Node 24.18.0）：`npm run build` 零错误；五个定向文件 **169 项，168 通过、1 项 Linux 专用跳过、0 失败/取消**；`npm run test:task-api` 最终 **322 项，321 通过、1 项 Unix 权限测试跳过、0 失败/取消**。控制平面显式写入原默认 100，独立 Task 默认仍为 200；已授权 HTTP 暂停模式映射为显式 `on_step_limit`，避免公共模板绕过授权或覆盖已批准暂停。三个兼容用例均先失败再通过，既有配置深比较保留并补齐显式字段，权威控制平面文档同步。

  独立代码/HLD 评审通过。实际调用者为 TaskJobs 提交/恢复、loadTaskProfile/applyOverrides 和 Docker 配置边界；在原装配位置物化策略，未增加接口、策略层或运行依赖。控制平面隔离复制清单 smoke 独立 **1/1 通过**，PR #15 的配置/schema、循环守卫及相关测试与目标分支逐文件一致。`git diff --check` 与 tracked 文件冲突标记扫描通过。原 worktree 的 Git 元数据只读，合并与提交使用项目 `.cache/pr16-integration.git` 内的独立元数据；以 Git bundle 交付，原分支引用更新待父 Agent 执行。未推送，Linux task-base/control 镜像验收由父 Agent 执行。

- [x] `TaskTrace.observe()` 在读取或删除调用关联前忽略非 append 工具结果替换事件。新增文件协议用例使用 `surfaceOp: { op: 'replace', startSeq: 17, endSeq: 17 }`，先复现多余 `tool_result`，再验证普通及显式 append 各记录一次、工具名与耗时有效、序号连续。

  最终验证（Windows / Node 24.18.0）：`npm run build` 零错误；指定五个文件 **170 项，169 通过、1 项 Linux 专用跳过、0 失败/取消**；`npm run test:task-api` **323 项，322 通过、1 项 Unix 权限测试跳过、0 失败/取消**。独立代码/HLD 评审均通过并各自复跑新用例 **1/1 通过**。实际调用链为 runDshTurn 全会话树通知 → TaskResultProtocol.observeTrace → TaskTrace.observe；进度与轨迹各自保留同等过滤，无需为单行判定增加模块或策略抽象。`git diff --check` 和 tracked 文件冲突标记扫描通过。未修改开发 `node_modules`，未推送或执行 Docker；父 Agent 仍需导入隔离提交并完成 Linux task-base/control 镜像验收。本机自动 SSH 签名引用的公钥不存在，两个隔离本地提交仅按命令关闭签名，未修改全局配置。

## 下一步 · DiOS 任务反馈与执行轨迹

- [ ] 从 DiOS 事件日志和活动总览打开同一份任务详情，按任务 ID 查到当前状态、成功结果、失败原因及本次执行已登记的产物。界面刷新后仍可查看终态。
- [ ] 复用 DSH 会话树事件，按任务保存用户可见的步骤、工具结果和子 Agent 进度。DiOS 支持运行中查看及结束后回放，状态与执行轨迹可互相定位。
- [ ] 接收 DSH `present` 声明，校验文件属于本次任务输出，再登记可下载的交付快照。用 Work Agent 各跑一条成功和失败的任务，验证成功结果和 Office 文件可下载，失败原因和已生成的部分产物可查看。

## 镜像交付

- [x] 收口 `task-base` / `service` 双纯净底座，`office-task` 作为继承完整任务能力的兼容别名。构建期裁掉 WASM Office、经运行时依赖核查可移除的 UI/实验包及 source maps；保留 SDK 协议和 CLI 启动依赖。临时 fixture 对 `pruneRuntime(rootDir)` 的逐项红绿、本地构建与全量测试、独立代码/HLD 评审均完成。CI 保留 `diagent-task:ci` / `diagent-service:ci` 测试标签及 `agent-task` / `agent-service` 发布仓库，当时的 Task 测试清单与本地脚本一致；当前三目标分工见 [控制平面](control-plane.md)。

  独立代码与 HLD 评审通过，无剩余阻塞。两路均指出跨层删除不能减少下载体积，runtime 因此使用 BuildKit 只读挂载 build，在同一 `RUN` 中复制并裁剪依赖。`pruneRuntime(rootDir)` 由 Docker 构建 CLI 与临时 fixture 共用；`runtime` 由两种入口共用，`office-task` 直接继承任务入口与标签。没有第二套裁剪策略调用者，不引入 Strategy、Factory 或注册表，避免额外接口与配置成本。静态启动依赖、生产 `ajv`、Task 测试清单完全一致及只读挂载均已复核；裁剪后 Linux 运行证据仍待补齐。

  TDD 证据（Windows / Node 24.22.1）：Office 用例对空实现先报告注册仍存在；候选 UI/实验/原生包用例先报告目录未删除；嵌套 source maps 用例先报告 map 仍存在，三轮分别实现后通过。最终 `node --test tests/prune-runtime.test.mjs` **11 项全部通过**，同时覆盖三条注册各自缺失/重复时抛错、缺失预期 WASM 包时不改 profile、保留协议包和运行文件、CLI 与 CRLF。fixture 全部位于项目 `.cache` 并由测试清理，开发 `node_modules` junction 未修改。

  首轮 `npm test` 为 189 项、170 通过、18 平台跳过，既有 Task 综合集成用例触及 120 秒上限而取消。同一用例单独重跑耗时 80.5 秒通过，没有修改实现或放宽超时；首轮超时原因未确定。

  最终 `npm test`（含 `npm run build`）运行全部 11 个测试文件：**189 项，171 通过、18 平台跳过、0 失败、0 取消**。同一 Task 综合用例在全量复验中耗时 79.9 秒通过。工作流 YAML、Compose 双目标和八个 Task 测试文件的逐字一致性检查通过，`git diff --check` 干净。Docker 专用 ignore 已放行新脚本路径，独立代码评审复核通过；历史固定提交构建示例已标明仅适用于历史目标。

- [x] 本地 Linux Docker 构建与裁剪后全量回归及基准实测完成：使用 `docker build` 构建 `diagent-task-base:slim-test` 与 `diagent-service:slim-test`（两张镜像均为 `1.43 GB`，容器内 `/app/node_modules` 为 `757 MiB`，较此前已裁 WASM 的 `chatecnu/diagent-office-runtime:0.2` 的 `2.06 GB` / `1,090 MiB` 再降 `630 MB` / `-30.6%`）。在新构建镜像内运行完整 CI 测试清单：`task-base` 9 个文件（含 `prune-runtime`）**103/103 全通过**，`service` `dsh-service.test.mjs` **77 通过、1 项非 Linux 专用跳过、0 失败**。同口径零延迟模拟模型基准实测：Service 纯文本单轮启动 P50 由 `3,967 ms` 降至 `1,588 ms`（-60.0%）、峰值 RSS 由 `385.9 MiB` 降至 `319.2 MiB`（-17.3%）；Service 5 并发 P50 由 `6,452 ms` 降至 `2,871 ms`、峰值 RSS 由 `1,792.2 MiB` 降至 `1,425.6 MiB`（-20.5%）；Task 4 步混合工具链总耗时由 `6,271 ms` 降至 `3,085 ms`（步间 `63/76/45 ms`）、峰值 RSS 由 `543.3 MiB` 降至 `469.4 MiB`。远程 CI 与 Registry 镜像发布仍由操作者执行。

- [x] 从 `d9984e4` 生成同版本 Linux amd64 task、service 参考镜像。task 回归 11 项通过。`dios-diagent-service:dsh-d9984e4` 镜像 ID 为 `sha256:1791677fceef96ac1b3deabd88e7db02da0ea5ee0360b75b7eaf6f2427186a20`，服务回归 3 项通过。
- [x] 确定发布候选的锁定依赖。DSH 统一升级至 `0.2.2-rc.3`，YAML 升级至 `2.9.1`。DSH 仍固定旧的 `undici`、`fflate` 和 MCP client，临时覆写到 `8.12.2`、`0.8.3` 和 `2.3.0`。npm 生产依赖审计由 211 项降到 0 项，Linux task 11 项和 service 3 项回归通过。后续 DSH 若采用已修复版本，移除对应覆写并复验。
- [x] 新增 DSH 双镜像发布工作流。同一源码修订构建并测试两张镜像，手动发布使用完整提交 SHA，双镜像推送成功后记录两个仓库 digest。DiOS 三种部署 Compose 均验证了独立 digest 覆写及旧默认值。
- [x] 最终候选两张镜像在隔离 DiOS 联调通过。Reviewer 同标签切换与回滚的三次任务为 `25656792552a`、`7c87a9eaf282`、`29225b0083a6`。常驻服务复用同一容器完成两次单轮请求，并将模拟模型错误登记为 `failed`。工作流已离线验证两次推送成功和第二次推送失败的摘要行为。
- [ ] 在 GitHub Actions 运行发布工作流并登记两个仓库 digest。工作流需由仓库操作者执行。
- [ ] 让目标环境分别按 digest 选择 task 和 service，走现有 [Reviewer 切换与回滚验收](2026-11-reviewer-cutover.md)，并验证常驻容器实际使用的镜像和回滚。两类镜像可独立切换，常驻服务切换还需满足下方兼容项。

## 当前工作

- [x] 修复工作区隔离与执行守卫的五项评审意见：Shell 按有效 cwd 检查当前/父目录及尾斜线 glob，跟踪简单 cd 并隔离管道和后台目录状态；循环熔断按连续有拒绝且无非拒绝工具进展的步骤计数，取消永久锁存；协议目录仅保留规范化的非空绝对路径，拒绝文案与契约文档同步。

  2026-12-02 TDD 与验收（Windows / Node **24.22.1**）：cwd、命令序列、并发步骤计数、协议路径和中性文案均先复现失败再通过。构建通过；指定五个测试文件 **383 项，381 通过、2 项 Linux 专用跳过**；`npm run test:task-api` **323 项，322 通过、1 项 Unix 权限测试跳过**，均无失败或取消。代码/HLD 双审通过；评审发现的后台作用域、OR 分支及并发顺序覆盖已修复复验。Shell 解析和循环状态留在既有 Cordis 插件，loadTaskConfig 负责路径规范化，无新公共接口或依赖。`git diff --check` 通过。未修改开发 node_modules，改动保留未暂存，未提交或推送；Linux Docker 全量验收由父 Agent 执行。

- [x] 通用任务隔离与执行守卫的实现和本地验收：协议输出默认置于协议目录，文本副本 I/O 不覆盖执行终态；Shell 保护工作区根与只读目录；循环拒绝在下一次模型请求前熔断。收尾文本写入共用私有 helper，守卫沿用 Cordis 钩子，未增加运行依赖。

  2026-12-02 历史验证（Windows / Node 24.18.0）：构建通过，六个定向文件 257 项（255 通过、2 项 Linux 专用跳过），Task API 323 项（322 通过、1 项 Unix 权限测试跳过），均无失败或取消。代码/HLD 双审通过。Linux task-base/control 容器回归仍由操作者执行，重点验证真实 Shell 删除运行目录、检查点恢复及 bwrap 工作区外协议目录只读。

- [x] 压缩事件去重、压缩阈值配置、显式步数暂停/失败与通用循环守卫。按 `observe` 文件协议、配置/schema、生成 profile 和 Cordis 工具执行钩子逐项红绿验证；未注入步数倒计时或收尾提示，未修改开发依赖目录。Linux 容器复验及提交发布由操作者执行。

  2026-12-02 验收：历史 `tool/result` 替换先复现重复 `tool_finished`，过滤非 append 后通过；无 surfaceOp 及显式 append 保持原事件。128K 模型的压缩补丁先缺失而失败，装配后验证 `0.85 / 15360`；1M headroom 封顶 65536，显式覆盖、未配置时不补丁和非法边界均通过。实际 DSH 构造器覆盖零 headroom、低比例及小窗口。Task 新字段全部可选；Task 默认步数 200，Chat 保持 100。显式 pause 沿用协议目录与本地工具安全约束，显式 fail 优先环境变量且拒绝恢复会话。请求前插件始终执行步数限制，真实 DSH 子进程验证 fail 模式上游仅收到一次请求，结果为 `failed / step_limit`。

  循环守卫逐项红绿：递增文件名且输出不变时第三次结果告警、第五次调用前拒绝；相同错误（含变化行号）第三次告警、第四次拒绝；双循环第六次结果告警、第八次调用前拒绝；正常输出中的编号/字节数递增不误报；内部嵌套委派（`execution.parent`）不双重计数或误触发双循环。不同输出/工具、Agent 隔离、关闭开关、参数排序、拒绝后保持阻断、并行不同输出及扩展窗口均有测试。每 Agent 仅保留有界哈希摘要；大于 8192 字符及非文本结果保守清空历史，避免截断采样把进展误判为相同输出。真实 DSH 工具管线验证告警进入后续模型上下文、第五次工具调用返回守卫拒绝。

  四项功能分别完成独立代码/HLD 双审，最终均通过，无剩余阻塞。评审发现并红绿修复 DSH 零 headroom 的摘要正整数约束、低触发比例与默认保留比例冲突、工具名数字后缀误合并、高告警阈值先被特殊模式阻断、内部嵌套委派双重计数以及正常输出数字归一化误报等问题。继续复用 `TaskResultProtocol.observe/open`、Task/Chat 的 `writeProfile`、`model-request` 及 Cordis pre/post 工具钩子；没有业务类型判断，也未引入策略注册表或预算管理层。并行已放行调用无法撤回、错误输出数字归一化和长/非文本跳过属于已记录的启发式边界。

  验证证据（2026-12-02）：`npm run build` 通过；Linux 容器（`chatecnu/diagent-office-runtime:0.2`）全量 12 个测试文件（含 `test:task` 新增 `tests/loop-guard.test.mjs`、`tests/prune-runtime.test.mjs` 与 `tests/dsh-service.test.mjs`）**334 通过、1 项非 Linux 平台跳过、0 失败**，其中专项 4 文件 **158/158 全部通过**（含跨进程检查点暂停/恢复与真实 DSH 工具管线循环拒绝）。`package.json` `test:task` 与 `.github/workflows/build-dsh-image.yml` 同步纳入 `tests/loop-guard.test.mjs`，`git diff --check` 干净。

- [ ] 将最小内核与双镜像两个提交整合到 `af380a2`：保留运行时加固与授权能力包，核对 CI 测试清单，完成 Windows 构建、全量回归和独立代码/HLD 评审。原 worktree 的 Git 元数据超出沙箱可写范围，先在项目内隔离副本重放并验证，原分支更新待执行。

  2026-12-01 隔离副本验收（Windows / Node 24.18.0）：在 `af380a2` 之上重放原 `599b6aa`、`cae7157`，保留两项逻辑提交。兼容默认文件能力缺少守卫的用例先报告 `false !== true`，统一 `hasFiles` 判定后通过；文件能力包与守卫使用同一判定。保留技能只读根及 8 KiB 二进制保护、宿主诊断、模型参数和请求上限，移除 `officeTools`，将 Office 检查点用例同步为拒绝，并为只读根测试显式授权 `read`。

  `npm run build` 通过；`npm test` 全部 12 个测试文件共 **268 项，250 通过、18 平台跳过、0 失败、0 取消**，其中加固契约 76 项及裁剪 fixture 11 项全部通过。Task 综合集成耗时 82.5 秒。CI YAML 解析后的 Task Node 参数与 `test:task` 逐字一致，包含 `task-runtime-hardening.test.mjs`；`git diff --check` 干净。宿主诊断、模型请求插件、模型桥和 schema 与上游逐文件一致；Dockerfile、裁剪脚本、Compose 和裁剪测试与原瘦身提交逐文件一致。

  独立代码与 HLD 评审通过；代码评审独立复跑 33 项契约测试通过，HLD 发现的退场 Office 无效断言已删除并复核。继续共用 `writeProfile`、工具名单及 `pruneRuntime(rootDir)`，不引入能力注册表、Strategy 或 Factory。原 worktree 的 Git 元数据位于相邻仓库，沙箱拒绝创建 rebase 状态；隔离副本结果通过本地 Git bundle 交付，原分支引用更新仍待操作者执行。历史临时日志按要求清理，运行中的捕获输出文件可能仍被外部进程占用。

- [x] 收紧任务工具与技能读取授权，并统一检查点本地工具名单。按配置/schema、检查点、技能路径和宿主错误边界逐项红绿验证；代码/HLD 双审及本地回归通过。Linux 容器复验、提交和推送由父 Agent 执行。

  2026-12-01 本地验收：移除额外文件变更工具及其直接依赖，锁文件与引入直接依赖前一致；检查点复用工作区工具名单。技能读取仅授权所选真实目录及私有视图，具名角色不开放整个技能根，只读根去重并容忍缺失/解析失败。宿主错误缺少 HTTP 状态时输出 `unknown`。配置/schema、三个读取工具检查点、技能隔离、只读根去重和解析异常、宿主错误均已红绿验证。Node 24.18.0 `npm.cmd run build` 通过；指定五个测试文件 99 项，95 通过、4 项 Linux 专用跳过、0 失败；`git diff --check` 通过。两路独立评审均通过；评审发现的单文件只读授权回归已补红绿测试修复，代码 reviewer 独立复跑 20 项通过，HLD reviewer 独立复跑三个可选根/单文件用例通过。保留任务级技能目录并集和路径检查/打开分步边界，不引入角色间独立文件 ACL。

- [x] 实现运行时最小内核与按授权加载的 Files、Shell、Skills、具名子 Agent 能力包，退场内置 WASM Office。Task/Chat 固定禁用 37 项插件（完整 ID 见 `src/dsh/profile.ts` 的 `sharedDisabled`），未授权时关闭相应能力包，具名委托关闭泛化 `tool-subagent`。保留约定的管理和调度基础设施，显式设置 `includeHarnessIdentity: false`；无因 Cordis 硬依赖而恢复的禁用项。配置解析拒绝 `office`，独立 HTTP 控制器对主、子角色的 `office` profile 均在启动容器前返回 500。

  2026-12-01 本地验收（Windows / Node 24.22.1）：最小 Task/Chat、文件授权、Skills 授权、子角色能力并集和旧默认兼容先见红再通过；Office 配置拒绝与子角色 HTTP profile 提前拒绝同样经过红绿。真实 DSH 验证了文件 `write → edit → read`、Skills 开关及调用、具名子 Agent、角色 MCP 隔离、纯文本推理和收尾。测试变更位于 `tests/dsh-task.test.mjs`、`tests/dsh-service.test.mjs`、`tests/standalone-task-api.test.mjs`，公共授权断言位于 `tests/profile-contract.mjs`。

  初始化回归首轮因 SDK 默认 10 秒上限失败；对照诊断显示修改前 profile 也出现 13.128 秒正常启动，精简 profile 约 9.6 秒正常启动，均无 Cordis 缺服务错误。真实 MCP 工具发现延迟 10.5 秒的用例先复现初始化超时，再在共享启动层设置 30 秒初始化上限后通过；整体超时和取消继续由调用方 signal 控制，无自动重试。独立代码与 HLD 评审均通过，已修正身份前缀精确断言并补齐子角色 HTTP 拒绝。设计继续复用 `writeProfile`、工具名单与角色资源隔离；无需引入能力注册表、Strategy 或 Factory。

  `npm run build` 通过。最终 `node --test --test-concurrency=1` 运行 `dsh-service`、`dsh-task`、`publish-event`、`task-result-protocol`、`task-tool-events`、`task-host-tools`、`task-custom-skills`、`task-protocol-schema`、`task-artifacts`、`standalone-task-api` 十个测试文件：**178 项，160 通过、18 平台跳过、0 失败**。本地日志为 ；`git diff --check` 通过。内存测量口径和后续修复仅登记在下方专节，未实现。

  改动文件：`src/dsh/profile.ts`、`src/dsh/task-runtime.ts`、`src/dsh/plugins/task-file-scope.ts`、`src/task/config.ts`、`src/task/result-protocol.ts`、`src/task-api/profiles.ts`；上述三个测试文件及 `tests/profile-contract.mjs`；`README.md`、`docs/TODO.md`、`docs/task-protocol.md`、`docs/2026-11-diagent-dsh-architecture.md`、`docs/2026-11-task-runtime-compatibility.md`。

- [x] 在 Linux 目标镜像复验本轮精简 profile：使用本地 `chatecnu/diagent-office-runtime:0.2` 镜像挂载编译后的 `dist/`、`tests/`、`schema/`、`docs/`、`workspace/` 运行 9 个核心测试文件（170 项）：**169 通过、1 项非 Linux 专用跳过、0 失败**。Windows 跳过的全部 18 项 Linux 专属用例（Service Shell 能力包/工具流/并发、root UID 65534 模型刷新、Unix socket、跨进程恢复与宿主工具）均一次通过。

- [x] 剥离 DiOS 私有路径、Token 与默认配置耦合，保留 DiOS 兼容格式。通用 MCP 支持宿主 URL、token 和 headers，旧格式接受安全 Bearer Token；模型刷新桥复用同一校验。Task 协议目录或模型 socket 默认关闭 DiOS 事件，显式开关及旧任务默认值保留。Service 支持部署监听地址、端口和单轮超时，403 文案面向通用宿主。

  2026-12-01 验收：新增 75 个参数化用例，通用 URL、headers、旧格式 JWT、事件默认值、超时和 403 均先见红再通过；Windows 校验覆盖 JWT、UUID、`sk-*`、43 字符及非法凭据，Linux 刷新集成用例已补。`npm run build` 通过；`node --test --test-concurrency=1` 运行 `test:service`、`test:task` 和 `test:task-api` 对应十个测试文件。最终按文件计 159 项：141 通过、18 平台跳过、0 失败。首轮既有取消 SSE 测试因 Windows 工作目录清理 `EBUSY` 失败，修改前 Service 也复现；仅为测试 fixture 增加有界清理重试后，Service 整文件重跑 64 通过、11 跳过，其余九文件 77 通过、7 跳过。

  两个独立 Agent 的代码与 HLD 评审均通过，补强 URL 优先于无效 `grant_id`、token 与自定义 header 合并的实际调用验证，并修正文档示例服务名。指定 Node 24.9.0 启动即返回 `0xC0000142`，验证改用本机可运行的 Node 24.22.3。README 和 Task 协议说明已同步。

- [x] 剥离 DiOS 耦合 Linux 复验：使用本地 `chatecnu/diagent-office-runtime:0.2` 镜像挂载编译后的 `dist/`、`tests/`、`schema/`、`docs/` 运行 9 个核心测试文件（152 项）：**149 通过、1 项非 Linux 专用跳过**；全部 18 项在 Windows 跳过的 Linux 专属用例（含 UID 65534 broker 的 JWT 刷新换取 UUID、Unix Socket、Service Shell/工具流/并发、跨进程检查点与宿主工具恢复）均在 Linux 容器通过。另 2 项未通过属于挂载/镜像差异（未挂 `workspace/` 致 schema 用例缺样例文件；`office-runtime` 已裁剪 SDK 内置 Office 工具，完整 `task` 目标镜像发布时由操作者补跑该条）。

- [x] 通用无界面任务运行时加固。六项逐项完成红绿测试及代码/HLD 双审，未增加任何业务专用逻辑或扩展名判断：错误翻译保留在宿主适配边界并有界透传 `statusCode`/`error_code`/`message`/`hint`；文件边界区分写/只读工具并支持只读根，文本 `read` 复用 SDK 做 8192 字节通用二进制嗅探；Task profile 关闭桌面展示/文件引用与 Harness 身份提示，新增可选 `append_output_dir_hint`；`temperature` 不再强注 `0.7`、新增可选 `model.max_tokens` 与 `task.max_parallel_tools`（保留 `agent-loop` `agents: []`）；受管模型桥文本请求上限提至 `16 MiB`（图像 `32 MiB`、宿主调用 `256 KiB`）。

  验收证据（2026-12-01）：Windows Node 24 `npm run build` 通过、新增运行时与 schema 测试 **57/57**；使用本地 `chatecnu/diagent-office-runtime:0.2` Linux 容器挂载 `dist/`、`tests/`、`schema/` 运行完整 `test:task` 9 文件（100 项）**98 通过**（含全部 57 项新增用例、跨进程检查点与宿主工具恢复、10 项 `publish_event` 及 16/32 MiB 模型桥测试；另 2 项同属 `workspace/` 未挂载与 `office-runtime` 裁剪 `tool-office` 的镜像差异）。完整 `task` 目标镜像发布与真实模型 wire 回归待操作者合并后验收。

- [x] 修复持久 Task 重建已选技能视图的 EEXIST。只复用私有目录内仍指向原授权位置的链接，拒绝根重定向、未授权条目及错误目标，不删除或覆盖未知数据。代码与 HLD 双审通过；自定义技能六项回归包含真实两个进程恢复已选镜像技能和自定义技能。完整 Task 标准名单 36 项、受影响 Chat 技能两项通过。验证使用现有镜像加编译代码，目标发布仍待验收。

- [x] 为宿主已批准的具名业务工具提供原生 DSH 桥接，使用真实调用标识与取消信号，通过受管模型代理访问宿主。显式部署开关与工具名单生效，不放开普通 MCP 或子 Agent 检查点。SDK 八项回归通过，含真实两个进程恢复已完成宿主调用、外部提交一次、401 不重试和最坏 JSON 转义。代码与 HLD 独立审查通过；宿主修复 schema 冻结和交付前未决调用核对。验证使用现有镜像加编译代码，正式服务、发布和目标部署待验收。宿主范围见 llm-agent 的 `docs/office-capability-parity.md`。
- [x] 为宿主固化的只读自定义技能包增加受管额外技能根，与已选镜像技能共同发现。配置须有部署开关、显式 skill 授权，禁止与具名子 Agent 共享。SDK 三项回归通过，含真实 DSH 读取授权技能；代码与 HLD 双审通过。宿主修复 profile 白名单、frontmatter 同名及 kebab-case、内置名字冲突、安全执行位与恢复冻结；Linux 14 项快照回归及真实 Docker 只读挂载通过。现有镜像加编译代码运行完整 Task 标准名单 33 项通过；尚未发布镜像或验证目标服务。
- [ ] 镜像 CI 已包含 `tests/task-host-tools.test.mjs` 与 `tests/task-custom-skills.test.mjs`；操作者仍需发布镜像并登记宿主工具及自定义技能能力标签。

- [x] 为一次性任务的工具开始与结束事件保留有限长、白名单字符的调用标识，保留版本和既有字段，不写入原始工具参数。现有 runtime 镜像内的 DSH 0.2.2-rc.3 加本地编译代码挂载验证三个协议用例通过，含乱序完成、标识过滤和真实跨进程暂停恢复。代码与 HLD 独立评审通过，已修复干净目录初始化和标准测试入口遗漏；代码 reviewer 在全新 cwd 独立复验两个工具用例通过。一次 HLD 复验在 DSH 初始化阶段 10 秒超时，重跑三项通过。尚未发布新镜像或验证目标部署。
- [ ] 镜像 CI 已包含 `tests/task-tool-events.test.mjs`，操作者仍需发布包含该协议的新镜像。`npm run test:task` 已纳入新测试，现有镜像依赖加编译代码挂载运行完整名单 22 项通过；宿主对旧无标识协议只兼容串行，并行明确拒绝。

- [x] 保留任务模型配置声明的图片输入能力。Linux Node 24 的 20 项一次性任务回归通过，覆盖图片声明、文本默认行为，以及托管模型桥对超过 1 MiB 的图文请求的转发。代码与设计评审确认配置解析和 DSH profile 共用现有链路，网关与任务代理的图文请求上限均为 32 MiB。已验证 DiOS 中的 `deepseek-flash` 接收普通文本和图片，Office A/B 使用包含此改动的本地镜像。

- [x] 用同一条多文档任务对照原版 Office runner 和启用图片的 DiAgent。修复托管模型桥的 413 后，DiAgent 在本地经 `deepseek-flash` 完成 PPT、Word 和 Excel 的交付，确认图文请求与归档可读。原版对照达到 35 分钟测试时限，只留下 PPT 和 Word 草稿。

- [x] 一次性任务支持可选事件、结构化终态和持久检查点。代码和设计评审验证请求前暂停、工具输出保留、授权重发、结果大小和 Unicode 边界。Linux 用固定版 DSH 和模拟模型在另一进程恢复会话，已写文件只产生一次副作用。任务和常驻服务等离线回归 55 项通过，另有一项非 Linux 平台用例在 Linux 跳过。目标部署待验证。

- [x] 历史验收：一次性 CLI 任务支持显式 `office` 授权。内置 WASM Office 已退场，此授权契约由上方运行时收口取代。此前锁定版 DSH Linux 回归验证过 Office 与自定义 Skill 共存、工具按需激活及工作区范围，隔离容器内完成过 DOCX/PPTX 新建、修改和 PDF 转换。

- [x] 历史验收：一次性任务默认配置曾加载 DSH Office Skills 和工具，Linux 回归 20 项通过，验证过 Word/PPT 生成及 PDF 转换。内置 WASM Office 已退场，Task 默认配置也禁用此能力；原生 LibreOffice 业务镜像单独提供 Office 工作流。
- [x] 常驻 Chat 接收 DiOS 下发的推理预算。DSH 在生成请求前拦截超额步骤，工具轮次复用已有插件。隔离 Docker 验证 SSE 阻塞时一步预算只发出一次生成请求。常驻回归 30 项通过、1 项按平台跳过，任务和独立 API 17 项通过。代码与设计评审已核对两种入口和预算边界。
- [x] 常驻 DSH 服务接回独立部署的旧工具目录、同步 CloudEvent、`session_id` 与会话管理。Linux Docker 常驻回归 27 项通过、1 项按平台跳过。代码和设计评审确认目录与旧工具选择共用发现规则，受管模式通过 DiOS 查询工具与管理会话，事件仍校验模型授权。
- [x] 本地 v0.1 统一验收。当前两个工作区构建 DSH task/service 和 DiOS 前端。DiAgent Linux 回归 38 项通过（1 项非 Linux 专用跳过），DiOS 后端 63 项通过。Reviewer 旧 Python、DSH、回滚三轮任务为 `65bcd0172b81`、`1344d8bb6f06`、`cddcfdc5bea9`。中间一轮运行中重启 DiOS，恢复后仍登记产物和完成事件。Chromium 在事件日志看到 `dispatched`，活动总览显示三个任务均已完成。
- [x] 统一验收覆盖常驻 A2A 镜像切换与回滚、旧 DiOS 会话续聊、受管 Chat 的 Shell、Skills、MCP、事件审批，以及独立 API 的进程重启和结果回收。常驻回滚使用兼容模式和模拟模型。另用一条合成提示验证真实 `ecnu-max` 经 DiOS 代理完成 SSE，常驻容器无供应商密钥和模型目录文件。
- [ ] 目标环境验收。在发布候选镜像 digest 后，用目标的 MCP、业务凭据和存量配置完成切换与回滚。具名 `subagents`、执行器内 `cron/interval` 和旧 checkpoint 配置仍需按存量调用核实迁移方式。
- [x] 核对本机存量配置并补齐试点步骤。DiOS 本机 SQLite 有 0 个 Agent 和 0 条订阅。旧 DiAgent 的独立任务示例配置了三个具名子 Agent。目标环境的只读盘点、两张镜像的切换与回滚步骤见 [目标环境验收](2026-11-reviewer-cutover.md)。
- [x] 验证具名子 Agent 的 DSH 迁移路径。锁定版 Linux 镜像通过两轮模拟模型验证，主 Agent 能按名委托 reviewer，子会话收到专用角色提示，主 Agent 收到子结果。仅追加 preset 时子模型仍看得到宿主工具。证据和兼容方案见 [具名子 Agent 迁移验证](research/2026-11-dsh-named-subagent-migration.md)。
- [x] DiAgent 本地 Compose 和 DiOS 开发配置统一使用 DSH 的 `task`、`service` 构建目标。两个入口均成功构建镜像，DiOS 的镜像标签和容器网络与 Compose 展开结果一致。两路评审后修复了默认任务样例和网络配置。默认样例在容器内通过解析，Linux 镜像中任务 11 项、服务 3 项测试通过。Windows 原生单轮服务测试返回 502，待单独定位。目标环境切换继续按下方验收项执行。
- [x] 支持 DiOS 下发的 `max_tool_rounds`。Windows 与 Linux 集成测试各 11 项通过，真实 DSH 对同一步的两次 MCP 调用只扣一个轮次，下一步超额调用未到达模拟工具。双评审通过。使用 AI4R Reviewer 配置脚本中的 `recursion_limit=120`、`max_tool_rounds=20`，本机 DiOS 调度 Linux 镜像成功回收模拟任务 `acc24a8df62d` 的产物。
- [x] 完成本地 AI4R Reviewer `once` 新旧镜像对照。用同一份合成草稿、仓库 Reviewer 提示词和 `ecnu-max` 顺序运行两次。旧 Python 和新 DSH 均退出 0、写出 `review.md` 和 `task_result.md`，并各在隔离 DiOS 登记一条 `ai4r.review.completed`。两份报告均指出缺少样本量、基线定义不清，最终答复均为 `changes_requested`。另用模拟模型完成五项对照，模型返回 HTTP 400 时两版均退出 1 且无新事件，重新选用旧镜像后成功。
- [x] 在本机 DiOS 用同一条 Reviewer 订阅演练一次性任务镜像切换。三轮依次为 Python `cd9c1fc296d3`、DSH `3614ed9c68b5`、回滚 Python `c7846ca71f1f`。每轮通过事件 API 提交 `ai4r.draft.submitted`，核对实际容器镜像、A2A 终态、`review.md`、DiOS 登记的 `task_result.md` 和一条 `ai4r.review.completed`。等任务完成后才重新创建 DiOS `backend` 容器，复用同一 SQLite 和工作区，Agent、订阅和已完成任务跨重启保留。演练使用模拟模型和源码重建的旧镜像。
- [ ] 在目标环境复验切换与回滚。按 [Reviewer 切换与回滚验收](2026-11-reviewer-cutover.md) 核对镜像、现有订阅和发布鉴权，分别记录旧镜像、DSH 和回滚三阶段的结果。操作步骤已整理，目标环境执行待完成。
- [x] 2026-11-16 从 Git 提交 `d9984e4` 无缓存重建 Linux amd64 验收镜像。旧本地镜像在 Docker 恢复后仍缺少文件层。重建镜像通过回归后更新 `dios-diagent-task:dsh-d9984e4`，镜像 ID 为 `sha256:ae6ee68ba74a7c30d605898d7d69d205b0e72111674e936afd315403afeee8be`。
- [x] 固定版本镜像的 Linux 一次性任务回归 11 项通过，覆盖任务输入、MCP、产物、事件发布和鉴权。诊断复现确认，测试目录若挂载为 `noexec` 并用作 `TMPDIR`，DSH 的原生绑定无法加载。去掉额外测试挂载后复验通过。
- [x] 2026-11-16 在本机隔离 DiOS 用模拟模型演练同标签切换。保持同一个 backend、数据库和 Reviewer 订阅，旧 Python 任务 `9c0c014c2e2b` 运行期间把标签指向 DSH `dsh-d9984e4`。旧容器保留原镜像并完成，新任务 `91266cc33609` 使用 DSH，恢复标签后 `75a39a889917` 使用旧镜像。按容器的实际镜像 ID 核对三轮，均完成并产生 `review.md`、`task_result.md` 和一条评审完成事件。
- [x] `publish_event` 通过本地 Linux 容器联调。DiAgent `4ec0ca3`、DiOS `f2433d9`、模拟模型、空 SQLite，无全局访问令牌。手动启动任务容器，合法事件返回 `dispatched`，非法来源被拒绝，需审批的事件返回 `approval_required`。三次运行共落库两条事件，均为合法来源，任务产物写入宿主机挂载的工作区。验收时为构建下载临时启用代理和重试，并给本地 DiOS 验收镜像补装 `sqlalchemy[asyncio]`，以满足其当前解析到的 SQLAlchemy 版本。
- [x] DiOS A2A 调度器启动 Linux 试点镜像。使用相同镜像、临时数据库及模拟模型与直连 MCP，通过 `message/send` 提交、`tasks/get` 查终态。成功用例 `f94a7feb52ea` 验证了 DiOS 生成配置、挂载共享 Skill、实际调用 Skill 和 MCP、落盘日志及登记 `task_result.md`。失败用例 `d1d5e35e5297` 模拟模型返回 HTTP 400，DiOS 登记退出码 1 和 `failed`。宿主机的 Docker Desktop 路径通过 `DIOS_HOST_WORKSPACE_ROOT` 显式映射。
- [x] 首轮直连 MCP 工具可见性已复验。早期模拟服务在处理缺少 `params` 的请求时抛错。修正响应后，延迟 `tools/list` 1.5 秒的回归在 Windows 和 Linux 均验证首个模型请求包含工具。DiOS 调度用例 `6b3fe7ab3f67` 将延迟拉到 3 秒，同样通过。双评审确认由现有 DSH 启动流程负责等待初始工具发现。
- [ ] 合入 DiOS `fix/e2ag-mcp-discovery`。DiOS `f2433d9` 在 enforce 模式下对 DSH 首发的 `server/discover` 返回 HTTP 403，模型收不到获准工具。修复在授权校验和审计后返回 JSON-RPC `-32601`，让 DSH 回退到 `initialize`。DiOS E2AG 33 项测试通过。本机用包含分支源码的 DiOS 镜像复验任务 `e72ec824b951`，首轮只显示获准的 `lookup`，越权请求返回 `MCP_TOOL_NOT_GRANTED`，任务结束后旧授权返回 `TOOL_GRANT_NOT_ACTIVE`。临时凭据文件已删除，上游只收到一次获准调用。
- [x] 接通 DiOS 限权事件凭据。独立凭据只覆盖事件目录、来源规则和手动提交，发布时按 Agent 授权核验来源与类型。接口测试覆盖 401、403 和一次获准发布，隔离 Docker 联调验证发布后的审批提示与 Agent ID 登记。
- [x] 一次性任务支持常用命名的显式 MCP 工具名单。真实 DSH 集成测试验证模型只看到所选工具，名单外的调用不会到达 MCP 服务，内置文件工具仍可见。代码与设计评审发现 DSH 的名称转换可能产生歧义，配置校验拒绝这些名称。
- [x] 兼容一次性任务的 `task.temperature`。真实 DSH 进程发出的 HTTP 请求验证缺省为 `0.7`，显式 `0` 在首轮和工具续轮均保留。Node.js 24 下 11 项测试通过，代码与设计评审通过。固定版 DSH 的请求钩子已弃用，升级 DSH 时复验该用例。
- [x] Linux 一次性任务接通旧 `shell` 工具名、参数和结果格式。用真实 DSH 验证相对工作目录、非零退出、stdout/stderr、超时与工具轮次预算。Linux 全套 11 项与 Windows 本地任务入口测试通过。代码和设计评审确认复用 DSH 执行管道，存量凭据兼容另验。
- [x] 兼容旧 Git 工作流注入的 `GIT_PLATFORM_TOKEN`。用 Linux 容器中的真实 DSH 和假凭据验证旧 `shell` 能读取部署值及 Git 业务变量，原生 Bash 和其他敏感变量继续走 DSH 默认过滤，工作区 `.env` 无法覆盖或补入该凭据。Linux 全套 11 项通过，代码和设计评审完成。

## 待推进

- [x] 常驻 Chat 接受 DiOS 随请求发送的纯文本历史。Linux 服务 HTTP 回归通过，隔离 DiOS 使用 `/api/apps/chat/completions` 连续两次请求同一会话，模拟模型核对第二次收到之前的用户/助手消息及本轮消息，角色和顺序一致。
- [ ] 用实际存量工具名验收 `task.tools`。对会被 DSH 改写或产生名称歧义的配置，需在 MCP 发现时按原始名称选择。
- [x] 一次性任务入口支持具名委托。锁定版 Linux DSH 回归覆盖 reviewer 沿用任务模型、只读角色被拒绝写入、仅子 Agent 有写权限时将报告写入任务产物目录、主 Agent 收到子结果、无工具子 Agent。代码和架构评审确认复用现有运行器和权限过滤。评审后补齐省略父工具名单的兼容，并用子 Agent 的 `tool_selection.tool_ids` 区分原生文件权限与旧 MCP 工具名单。
- [x] DiOS 下发具名子 Agent 配置。在 Agent 能力 JSON 保存独立工具名单，通过 A2A 下发私有任务配置。代码与架构评审完成。隔离 Docker 任务 `a8d83f7aff4a458e824c55f2ec2cf7bd` 中主 Agent 只获得委托和等待工具，reviewer 只获得 `write`，父子沿用同一模拟模型。reviewer 写出报告，DiOS 登记 `completed` 并收回 `task_result.md`。
- [x] 接入具名子 Agent 的独立 Skills 和 MCP。隔离 Docker 任务 `5c84c0a3f0f4402796a846620afd086a` 验证三个角色使用同一模型，主 Agent 把两个 MCP 角色的结果交给 reviewer。上游只收到各角色获准的一次调用。reviewer 加载专用 Skill 并写出附加报告，DiOS 登记主结果。重复演练模拟子角色推理失败，任务 `d40c62eca632496a8ef8114f5411c433` 的主 Agent 收到失败通知并正常收尾，两次任务的四张角色 MCP 授权都撤销。两路评审后收紧主 Shell 组合及独立 HTTP 对子角色配置的校验。
- [x] 在 DiOS 回收并展示附加 Markdown 报告。任务 `09bdd6bdcdd2458ea8619dfb57de983f` 使用本地 DSH 容器与模拟模型，验证 A2A 登记 `task_result.md` 和 `reviewer-report.md`，通过鉴权下载，并在 Chromium 的活动总览打开任务、预览并下载字节一致的报告。后端回归验证工作区后续改动、其他运行目录、链接和无效文件不会污染产物快照。两路评审完成，活动查询只取元数据和产物数，抽屉支持刷新。
- [ ] 按目标环境使用情况核对旧版子工具名单、上游会话、取消与预算耗尽时的边界。
- [ ] 核对依赖 Shell 登录环境、输出截断行为或其他业务凭据的存量任务。在目标环境用实际 Git 工作流验证鉴权。
- [x] TypeScript 常驻 HTTP 入口提供 `GET /health`。Node.js 24 实际 HTTP 测试确认返回 200 和旧版健康响应。隔离 Linux 容器用实际入口验证从容器网络地址访问端口 8000。代码和设计评审通过。
- [x] 常驻入口接通非流式、无工具单轮 Chat。用 DiOS A2A 请求形状通过实际 HTTP 和 DSH 验证角色、模型、无工具列表及 `choices[0].message.content`。
- [x] 新增 DSH 常驻服务镜像构建目标，默认构建仍为一次性任务镜像。隔离的本机 DiOS 启动并探测常驻容器，同一容器完成两次无工具 A2A 请求并登记 `reply`，模拟模型错误时登记 `failed`。代码与设计评审通过。
- [x] 复验常驻 A2A 的存量模型引用。在注册两个模型的测试库中，Agent 以模型 ID、配置名或供应商模型名保存引用，DiOS 都向 DiAgent 显式下发正确模型。模型代理相关 15 项回归通过。
- [x] 提供独立任务提交入口。外部调度器通过 HTTP 提交、轮询状态、下载产物。隔离 Docker 中未启动 DiOS，外部调用方提交文件，DSH 经模拟模型加载 Skill 并调用 MCP，宿主机 API 重启后使用原任务 ID 下载结果并确认容器已回收。独立接口 5 项通过，Linux 全套 38 项通过。双评审后修复 `created` 容器长期停在 `starting`、工作区覆盖部署配置及供应商凭据随 profile 挂载的问题。单控制器和重复提交语义见 [README](../README.md#独立任务-http-接口)。
- [x] 接通无工具文本 SSE。Linux 服务回归 7 项、共享运行时的一次性任务回归 11 项通过。隔离 DiOS 的 Chat API 两轮流式对话保持历史顺序。模型完成前可收到首段，正常完成发送 `stop` 和 `[DONE]`，首段后断流发送错误帧并阻止模型重试。文本在临时会话内使用 DSH 实验性插件记录进入 SDK 通道，升级 DSH 时复验。HTTP 写入等待 `drain`，SDK 队列的慢客户端负载待验证。
- [x] 接通在线 Chat 的 `tool_selection.tool_ids`。隔离的本机 DiOS 通过 Chat API 发起两轮流式对话，模拟模型只收到 DiOS 下发的 `shell` 和 `publish_event`。Linux 服务 13 项、Windows 平台限制 1 项、一次性任务 11 项通过。服务测试独立验证真实 Shell 执行和向模拟 DiOS 单次提交事件。
- [x] 补齐在线 Shell 的模型凭据检查。拒绝使用部署环境中的模型 key，或在切换模型目录后仍保留带 key 的工作区 `models.yaml` 的 Shell 请求。纯问答继续使用部署凭据鉴权。两个新增用例均先复现 HTTP 200 再验证 HTTP 400，Linux 常驻服务回归 15 项通过，代码和设计评审完成。
- [x] 接通常驻服务的受管推理。DiOS 保管供应商密钥，向 Chat 与常驻 A2A 发放绑定 Agent 与模型的单轮限额授权。真实 DSH Docker 容器经 DiOS 转发到模拟供应商完成 SSE、Shell 续轮和 A2A 结果登记，容器环境与工作区未下发供应商密钥或模型目录。DiAgent Linux 服务回归 16 项通过。[DiOS 草稿 PR #62](https://github.com/HQIT/DiOS/pull/62)
- [ ] 在目标环境用实际模型、MCP 和事件凭据复验常驻与一次性任务的受管推理，清理旧工作区和备份中的历史模型及 MCP 凭据，并验证回滚。
- [x] 在隔离的本地 Docker 用真实 `ecnu-max` 凭据验收一次性任务刷新。任务 `8cd5a197fbd64ae8b4f54782dc79933f` 执行一次 Shell，完成两次真实模型请求，两次请求之间成功换发令牌，并回收了预期文本。访问令牌设为 2 秒，模型凭据配置存于验收 DiOS 容器的内存文件系统。
- [x] 常驻 Chat 发送工具开始、结果、失败与事件审批提示。工具前文字使用 `reasoning_content`，DiOS 只保存正式回答。旧 Shell CLI 确认提示独立分帧，并按当前会话显示。Linux 服务 20 项、DiOS 后端 59 项和前端构建通过，覆盖客户端主动断开、并发流和会话所属 Agent 校验。代码与设计评审完成。
- [x] 受管 Chat 和常驻 A2A 装配按 Agent 分配的 Skills。隔离 Docker 联调验证文件型 Skill 的附属文件、控制台录入的 Skill 清单与未分配目录排除。目录只读挂载，随 Agent 重建更新分配。DSH 复用一次性任务的 Skill 发现逻辑。
- [x] 受管 Chat 和常驻 A2A 装配按 Agent 授权的 Streamable HTTP MCP。隔离 Docker 中模型只看到并调用获准 `lookup`，容器没有 `mcp_servers.json` 或上游 MCP 凭据。接口回归验证空工具名单、工具发现和调用过滤、上游会话 ID 绑定及轮次撤销。已绑定会话在轮次结束时有界关闭。
- [x] 盘点本机 DiOS、旧 DiAgent、DiAgent-TS 和同工作区业务代码中的旧会话调用。只找到 DiOS 的 Chat/A2A 入口使用 DiAgent Chat 接口，未发现直连旧 `/v1/sessions` 或依赖 DiAgent 自存 `session_id` 的业务代码。已补旧式 DiOS 数据记录续聊的接口回归。
- [ ] 在目标环境盘点仓库外的旧会话调用方。分别使用已有 DiOS Chat 会话和实际直连客户端复验续聊，核对服务切换时独立进程内历史的处理。
- [ ] 核实仍在使用的独立入口和配置。完成兼容验收后，将目标环境的 task 和 service 切换到 DSH，并演练按部署恢复旧镜像。

## 后续方向

- [x] 统一 Task 与 Chat 的 profile 生成。保留现有 DSH 装配和各入口的能力规则。默认 Chat 的空工具和 Skills 配置测试先失败再通过。用新旧 Linux 镜像比较两种 Task 配置，生成的补丁逐字一致。Linux 全套 39 项通过，1 项仅在非 Linux 运行，代码与设计评审完成。配置清单见 [架构设计](2026-11-diagent-dsh-architecture.md#基础与两种默认配置)。

- [x] DiOS 为受管 Chat 和常驻 A2A 保存每个 Agent 的 `capabilities.diagent_tools`，复用 DiAgent 的工具选择和轮次授权。Docker 验收覆盖同一镜像中两个 Agent 的工具差异及更新后下一轮生效，容器继续复用。DiOS 后端 67 项测试与前端构建通过。代码和设计评审后补齐 MCP 服务保存校验与控制台错误反馈。
- [x] 一次性 Task 接入按 Agent 配置工具。显式名单支持 `skill`、`mcp` 和 `publish_event`，旧 `task.tools` 继续过滤 MCP 名称。Docker 验收中，空名单任务不向模型提供工具，另一任务只提供注册的内联 Skill 与 E2AG 放行的 `lookup`，两项产物均由 DiOS 回收。启动配置进入目标容器私有目录，未写入工作区。双评审完成，DiOS 后端 69 项通过，Linux DiAgent 回归 39 项通过、1 项仅非 Linux 运行。
- [x] 一次性 Task 复用 DiOS 模型代理。Docker 验收跑通真实 DSH 的纯问答与 Skill/MCP 任务，确认模拟供应商密钥和地址未进容器，任务完成后的授权返回 401。DiOS 后端 72 项通过，覆盖错误模型、取消、启动中的取消竞争，以及已签发授权但尚未启动的容器在重启后回收。代码与设计评审完成。
- [x] 对齐受管 Task 的推理授权与任务超时，额外留 2 分钟供容器启动。双评审后补齐到期与扣减额度竞态，验证两小时任务在第 121 分 59 秒仍可推理，截止时返回 401，耗尽额度返回 429。最终模型代理 14 项回归和本地 DSH Docker 验收通过。
- [x] 受管 Task 使用独立刷新凭据换发访问令牌，并继续原 DSH 会话。DiOS 保留模型、剩余额度和任务截止，任务终态撤销授权。两个工作区的最终 Docker 验收使用 2 秒访问令牌完成纯问答、MCP 和 Shell 三项任务，共成功换发 5 次。接口验证取消后拒绝刷新，DiOS 后端 74 项通过。
- [x] 开启 Task 模型代理和刷新后，支持显式授予 `shell`、`read`、`write` 和 `edit`。Linux DSH 验收覆盖 Shell 和工作区读写，拒绝原生文件工具访问工作区外目标；Shell 继承不到刷新文件路径，DiOS 产物收集拒绝符号链接。代码和设计评审完成。文件工具的前置校验与 DSH 实际打开仍分两步。
- [ ] 补齐兼容模式一次性任务的启动恢复，并复核已分配给 Task 的 Skill 改名或删除时的行为。受管推理下已签发授权的启动窗口已有恢复覆盖。
- [ ] 评估同一次任务的多个 Agent 共用容器。届时验证子任务的上下文、工具权限、文件读写和失败处理。暂缓实现。

## 运行时内存与后续修复

### 运行时内存测量口径

- [ ] 同一时间轴采集全栈 `Gateway + Redis + 活跃沙箱` 的同时峰值，记录并发数、能力包组合、启动/推理/工具执行/收尾阶段和镜像版本。单沙箱容器峰值不能代表全栈容量。
- [ ] 读取 cgroup `memory.current`、`memory.peak`、`memory.stat`，区分 `anon` 与 `file` page cache；分别报告常驻固定基座 `anon` 和增加一个活跃任务的边际 `anon`，避免把可回收缓存当作进程常驻内存。
- [ ] 采样间隔不超过 0.5 秒，同时拆分 Gateway、Redis、任务入口、DSH、模型代理及工具子进程的 RSS，记录父子关系。容器内存与进程 RSS 分列，解释共享页及缓存造成的差异。

### 运行时后续修复

宿主诊断、只读根与二进制保护、输出提示与模型参数控制、16 MiB 文本请求上限已由运行时加固实现。剩余需求：

- [ ] 配合 `context_length` 压缩，设计面向 KV-Cache 的批量 `write/edit` 参数折叠插件，减少重复文件内容进入后续上下文；保留工具结果、错误定位和恢复语义。

## 已验证的本地基线

- TypeScript task 试点可启动固定版本的 DSH。已有测试覆盖指定 Skill、Streamable HTTP MCP、成功产物及模型失败退出。
- `npm run test:task` 在 Windows / Node 24.9 上构建成功，11 项集成测试全部通过。测试使用真实 DSH 子进程和本机模拟服务，覆盖合法事件提交一次、拒绝时零提交、HTTP 502 不重试、策略拒绝回显和专用凭据来源。
- `DIAGENT_ENABLE_DIOS_EVENTS=false` 可关闭一次性任务的 `publish_event`。红绿测试覆盖工具从模型列表移除、工作区 `.env` 无法改回启用、DiOS 零请求和非法值报错。双评审确认该开关适合在 profile 装配时处理，MCP 保持独立装配。
- `publish_event` 的代码评审发现自定义来源规则的字面方括号与 Python `fnmatch` 不兼容，已用红测复现并修复。倒序字符范围继续拒绝。另补了目录已注册且来源匹配、但来源未开放该类型时零次提交的覆盖。
- `publish_event` 的 HLD 评审确认沿用 Cordis 插件接口。后续 Chat 可直接复用插件，届时按实际调用提取公共装配逻辑，各入口仍按各自的工具选择规则启用。DiOS 负责审批、去重与派发。

## 独立任务控制平面

- [x] 控制平面生产加固：产物使用校验后的句柄并与恢复互斥，停止未完成时拒绝读取；工具账本记录参数指纹；提交支持持久幂等与上传摘要；任务列表限制响应数量；提供进程根锁、优雅退出、启动暂存回收和离线保留 CLI。新增零 npm 依赖，运行依赖保持 control 复制清单闭包，接口与运维边界统一见 [控制平面](control-plane.md)。

  2026-12-02 本地证据（Windows / Node **24.22.1**）：逐行为红绿测试覆盖缺失的句柄打开、遍历上限、停止保护、参数冲突、幂等重放、列表、根锁、暂存清理、保留策略与请求关联。独立评审发现下载错误污染状态查询、幂等冲突先触发 Docker 查询、恢复排队阻塞和 HTTP 排空前释放锁，均已处理并复验。两个陈旧锁接管者同时获锁的确定性测试先报告 2 个成功，再验证仅 1 个成功；增加短期独占恢复锁。Windows 替换锁误删及模拟 inode Number 精度碰撞先失败，根锁与产物改用 BigInt 身份校验后通过。

  最终 `npm.cmd run build` 零 TypeScript 错误；`npm.cmd run test:task-api` **383 项，382 通过、1 项 Unix chmod 测试平台跳过、0 失败、0 取消**；`node --test tests/task-api-control-runtime.test.mjs` **1/1 通过**。新增 `tests/task-api-hardening.test.mjs` **60/60 通过**，已加入 npm 定向命令与 control 镜像 CI 清单。`git diff --check` 与全部改动文件的调试输出、会话代号扫描通过。

  独立代码和 HLD 最终复审均通过，各自复跑加固与依赖闭包 **61/61 通过**。实际复用者为工具账本/提交指纹、任务列表/保留扫描和控制器/保留 CLI；未引入通用存储框架或额外设计模式。PID namespace、容器 PID 复用与接管途中崩溃残留恢复锁的人工核查边界已写入权威文档。未执行 Docker 构建、容器部署、CI、提交或推送；Linux 镜像与真实 Docker 停止、重启及挂载回归仍由操作者验收。

- [x] 容器化控制器的本地实现与验收完成：基于 `167979b` 完成 DooD bind 路径翻译、jobs/profile 命名卷子路径、启动配置互斥校验、独立 `control` 镜像、Compose 与三目标 CI。权威部署及 HTTP 契约统一见 [控制平面](control-plane.md)；README 与 AGENTS.md 已同步。开工约定为逐行为 TDD，Docker 构建、部署和发布由操作者执行。

  2026-12-02 本地证据（Windows / Node **24.22.1**）：POSIX bind 翻译先失败再通过；越界路径 6 项先报告缺少异常，再通过；目录和单文件命名卷参数先失败再通过；非法映射与输入校验先出现 39 个失败，再全部通过；真实 server CLI 的两组冲突先超时未拒绝，再在监听前退出。新增挂载文件 **57/57 通过**；独立依赖闭包 smoke **1/1 通过**，仅复制 task-api、bearer-token、task/config 和 yaml 并阻止从外部补依赖，未引入 DSH 运行依赖。

  `npm.cmd run build` 零 TypeScript 错误；最终 `npm.cmd run test:task-api` **319 项，318 通过、1 项 Unix 权限测试平台跳过、0 失败、0 取消**。代码评审发现 SSE fixture 缺少 `.cache` 初始化，已在干净 cwd 复现 ENOENT，补齐后该文件 **66/66 通过**。HLD 评审发现 Windows Compose 客户端与 Linux daemon 来源不能共用盘符路径，已分离 `DIAGENT_CONTROL_PROFILES_PATH` 与 `DIAGENT_TASK_HOST_PROFILES_DIR` 并修正文档。

  两路最终独立评审均通过，各自复跑新增文件 **58/58 通过**，无剩余实现阻塞。实际调用者为 server 环境装配、TaskJobs 的提交/恢复与 Docker 参数边界；TaskMountMapping 只保存部署数据，四个挂载复用同一套校验与生成逻辑，不增加 Strategy、Repository 或注册表。编译产物与隔离 smoke 确认 trace 类型导入已擦除，运行时仅依赖 yaml。YAML 解析、原 task/service Compose 配置逐字段一致、实际卷名与三目标 CI 清单检查通过；`git diff --check` 和全仓调试输出/会话代号扫描通过。未执行 Docker 构建、容器部署、CI、提交或推送；本轮未重跑历史 `test:task` / `npm test` 超时项。

- [x] 已实现部署模型池、私有 profile 策略、每任务 broker、协议目录、资源隔离、并发限制、健康检查和重启回收。Windows Node 24 本地构建及接口回归通过，代码/HLD 独立评审通过。停止失败的孤儿继续占槽并扫描重试，凭据不落任务磁盘；沿用 TaskDocker、TaskJobs 与 brokerFactory 边界，无额外注册表或存储抽象。

- [x] 已实现二进制 multipart 流式上传、profile 约束的请求覆盖、全会话树 Trace 与可选 Token、可续传 SSE、轨迹下载和幂等取消。Windows Node 24 的历史全量验收 **414 项，395 通过、19 平台跳过、0 失败、0 取消**；代码/HLD 评审及末轮游标、取消竞争与继承 Token 策略复核通过。当前接口回归证据见上方最新记录。

- [x] 已实现私有 Webhook、耐久幂等账本与显式授权的检查点暂停/恢复。新增宿主工具/恢复测试 **107/107 通过**，代码/HLD 独立评审通过；覆盖跨段 usage、账本重开、未知变更保护、超时/取消、凭据、重定向拒绝和镜像校验。broker 关闭等待 handler 与账本收尾，恢复新段重置流文件。当前接口回归包含这些用例。

- [ ] 历史全量本地验收的未解项：既有 `tests/dsh-task.test.mjs:431` 综合用例触及 120 秒上限。此前 `npm.cmd run test:task` 为 **371 项，363 通过、7 跳过、1 取消**，`npm.cmd test` 为 **521 项，501 通过、19 跳过、1 取消**，均 0 失败但退出码 1；不能记为全绿。该用例直接运行 task/main，不经过控制平面；原因尚未定位，未改测试时限。

- [ ] 操作者验收真实 Linux Docker 与 Windows Docker Desktop：构建 control/task-base，验证单文件 volume-subpath、原生 AF_UNIX socket 和断网任务推理、Windows profile bind/命名卷、MCP 网络、资源限制、上传字节、SSE 两种视图、下载、取消 stop/rm、暂停/恢复及重启回收。CI 在独立 control 镜像内运行控制平面测试并检查 Docker CLI，task 镜像运行 SDK Trace 回归；发布 task/service/control 三张镜像后记录 digest。本文本地检查不替代这些实测。
