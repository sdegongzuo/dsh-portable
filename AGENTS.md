# dsh-portable 维护入口

DSH 自身和外部 Agent 在本仓维护 Windows 桌面便携版。按任务查下表，操作步骤、命令和验收标准以链接文档为准。

## 先定位改动归属

- 先看 `git status -sb` 和目标文件的已有改动。跨仓操作时逐仓检查，保留其他任务的改动。
- 桌面本体源码由本机 `.env.local` 的 `DSH_HARNESS` 定位，配置见 [.env.local.example](.env.local.example)。在上游核对实现，将便携版需要保留的本体改动写入[桌面补丁](docs/harness-desktop-build.patch)。不要把安装目录当作源码仓库，也不要只改本机上游工作区。
- 启动器、打包脚本和随包适配在本仓维护。WebOps 插件本身的改动、测试和版本管理在同级 `dsh-webops-plugin` 仓库完成。仓库分工见 [README](README.md)。

## 按任务查阅

修改桌面补丁、测试或工作流，以及执行构建、验收或发布前，先读[验证与发版规则](docs/agent-rules/验证与发版.md)。

| 任务 | 阅读入口 |
|---|---|
| 给本体打补丁、升级 DSH、适配上游变更 | 升级上游版本先加载项目 skill `upgrade-dsh-upstream` 按最短流程执行，不要先查文档或会话历史；补丁职责与细节见[桌面本体升级](docs/桌面本体升级.md) §1–4。核对[桌面构建](.github/workflows/release-desktop.yml)和[完整便携包](.github/workflows/release.yml)的 `HARNESS_REF`，逐段确认补丁仍有必要且适用于目标版本。 |
| 调整运行时、profile、随包插件或界面 | [打包机制参考](docs/打包机制参考.md) §1–6、§9–10。按改动对象定位实际构建入口。 |
| 本机构建、更新固定测试实例、验证候选包 | [本机打包与验收](docs/本机打包与验收.md)。涉及实例复用时，先核对[本地多实例测试方案](docs/本地多实例测试方案.md)的已实现范围。 |
| 更新正式实例（`D:\app\dsh`） | 加载项目 skill `update-production-instance`，按其中最短流程直接运行 [scripts/update-production-instance.ps1](scripts/update-production-instance.ps1)；不要先查文档或会话历史。说明与教训见[本机打包与验收](docs/本机打包与验收.md) §7。 |
| 更新固定测试实例（`D:\dsh-build\portable-test`） | 加载项目 skill `update-test-instance`，使用 [scripts/update-test-instance.ps1](scripts/update-test-instance.ps1)；若当前会话就在该实例内，把命令交给用户从独立终端执行。说明与教训见[本机打包与验收](docs/本机打包与验收.md) §8。 |
| 验证模型提示、工具调用或桌面交互 | [打包态对话驱动](docs/打包态对话驱动.md)。用桌面客户端的新会话核对实际行为。 |
| 发布或安装 | [打包与发版](docs/打包与发版.md)、[安装说明](docs/portable-install.md)。 |

## 自维护与交付

固定测试实例正常退出从独立终端在本仓执行 `pnpm portable:stop`。默认读取 `DSH_PORTABLE_TEST_DIR`，指定其他已授权目录用 `--dir <绝对路径>`。命令核验主进程与 CDP 归属，等目标目录内进程全部退出才返回 0。失败时先核对目标窗口的「应用 → 退出」。多实例用 `pnpm mi:stop --instance <id>`。

DSH 给自身打补丁时，先区分承载当前会话的实例、固定测试实例和待升级实例。不要从一个实例的会话停启另一个实例。需要替换正在运行的客户端时，从独立终端操作，保留用户数据和会话。
更新正式实例只动 `D:\app\dsh`；当前会话通常承载于 `D:\dsh-build\portable-test`。替换生产客户端用项目 skill 的脚本，不要再从文档和会话历史重新推导流程。

交付时分别说明源码或补丁改动、实际验证结果、运行实例是否已更新。列出未验证项及原因。
