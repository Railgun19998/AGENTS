# 项目执行环境验收（2026-11-29）

本轮新增项目独立选择本机、Conda、Docker 环境。配置与环境选择使用原项目 KV；执行包和授权存储环境快照，schema 保持 14。不修改正式项目的环境选择，不安装 Conda 包或 Docker，不创建 / 启停用户容器。

## 实现与使用

1. 展开项目，进入“执行环境”，刷新列表并选择所需环境，点击“保存执行环境”。Conda 发现 PATH、CONDA_EXE、常见安装位置和用户 Conda 环境登记；Docker 读取现有运行容器，只列出精确绑定当前项目文件夹的 Linux 容器。
2. 准备执行时冻结环境到执行包和授权；执行确认显示环境。后续修改项目设置不改变旧包，旧任务恢复仍使用原环境。环境缺失或容器变化不改用本机。
3. Codex / Claude / agy 通过 Conda 激活启动或 `docker exec` 在容器内启动。Docker 原生 CLI 及登录需事先在容器内准备；本机账号、凭据与代理不会自动复制到容器。DSH / API 模型连接在本机，文件工具使用本机项目，`run_command` 进入 Conda 或 Docker；禁止用原始宿主 shell 绕过选择。
4. Docker 仅接收完整容器 ID，启动时核对运行状态、平台、项目精确挂载、权限和网络；拒绝特权或额外宿主 bind / 命名卷。要求 `sh`、`setsid` 和可写 `/tmp`。未授权网络要求 `network=none`；只读要求只读根及挂载，允许 `/tmp` tmpfs。取消通过本调用独有的进程组标记清理，不停止容器。Conda 沿用原受限命令执行；环境选择本身不提供完整读取隔离。

## 已验证

- 首组相关回归：8 个文件、107 项通过，覆盖新设置页面及现有项目、原生执行、API/DSH 工具、CLI 协议。
- 真实 Conda：使用 `node --experimental-transform-types scripts/verify-project-environment.mjs` 在 `.cache/environment-workspaces/live-csi1uK/` 创建隔离脚本和 JSON。基础环境 `E:\Ancona`、环境 `E:\Ancona\envs\concrete-recipe-app` 分别经启动封装与共用 DSH `run_command` 执行，四次 `sys.executable`、`sys.prefix`、`CONDA_PREFIX` 与工作目录均符合选择；详情为该目录 `evidence.json`。没有调用模型。首次验证发现 Conda 24.7 不支持新版本文档示例的 `--` 分隔，已修正并实际复验。
- 最终相关回归：13 个文件、153 项通过，涵盖项目环境、UI、集群授权、API、原生运行时及文档索引。随后补充输入拒绝用例和容器输入断开处理，受影响的 4 个文件、22 项通过；不同批次不相加。类型检查、本机构建和插件构建通过。未重跑仓库全量，不据此宣称既有 Windows 基线问题已修复。
- 最终构建的隔离服务：`.cache/environment-built/live-YshxF1/evidence.json` 记录发现本机 5 个 Conda 环境、保存指定环境、重启后值保持，以及服务网页与构建 SHA-256 一致。隔离服务已关闭，没有推理调用。
- 正式本机服务已在确认空闲、在线备份后更新。首页为 200，新环境路由对不存在项目返回预期 403，服务网页与构建哈希一致；正式库当前没有项目，所以没有为验收创建正式项目或修改环境设置。更新前后原库 20 张表逐表内容哈希及项目密钥文件哈希均一致。备份为 `.cache/project-environment-host-backup-1795933320634.sqlite`，复核为 `.cache/project-environment-host-evidence.json`。

## 尚未验证与保留限制

本机没有 Docker 可执行入口，未安装 Docker，未做真实容器、实际容器内进程退出、文件挂载或模型账号验收。Docker 仅完成受控协议、进程参数、挂载 / 权限拒绝与进程组清理调用测试。真实 Codex / Claude / agy 的 Conda 模型会话也未调用；真实 Conda 证明的是执行启动封装及共用工具的解释器选择。

命令默认 60 秒、最多 120 秒，不开放后台执行；长训练、自动创建环境、自动构建镜像、Windows 容器未在本轮实现。网络和只读策略沿用批准范围，正式交付与 LAN 仍待完成。本轮使用隔离数据库及目录验证，不将历史全量检查算作当前通过。

协议依据：[Conda run](https://docs.conda.io/projects/conda/en/stable/commands/run.html)、[Docker exec](https://docs.docker.com/reference/cli/docker/container/exec/)。本机 Conda 24.7 的参数差异以实际执行为准。
