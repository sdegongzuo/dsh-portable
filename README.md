# dsh-portable

预装了 WebOps、Context、Better Sidebar、WorkBuddy，以及生产实例在用的 Remote、Auto Memory、Windows MCP、Meow Memory、RTK 和提权审批的 DeepSeek Harness Windows 便携版。每个解压目录用自己的 home，可以多开并互相隔离。

**系统环境要求**：便携版不再内置 Node.js / Python / pnpm 运行时，目标机器必须先把 `node`、`python`、`pnpm` 放到 `PATH`，并为 Office 工作流安装 `python -m pip install openpyxl python-docx python-pptx Pillow lxml XlsxWriter pypdf numpy pandas`。详见 [安装说明的「系统环境前置要求」](docs/portable-install.md#零系统环境前置要求重要)。脚本直接使用系统 `python` / `node` / `pnpm`，普通 HTTP/JSON 任务使用 `run_code` 自带 `fetch`；不提供随包运行时或依赖探测工具。

插件源码在同级 [dsh-webops-plugin](../dsh-webops-plugin)，DSH 源码在 `D:\dev\cli\deepseek-harness`（本机写在 `.env.local` 的 `DSH_HARNESS`）。发布附件文件名仍是 `dsh-webops-desktop-v<版本>-win-x64-portable.zip`。

日常命令仍是 `pnpm harness:build`、`pnpm package:desktop`、`pnpm portable:*`、`pnpm mi:*`。`package:desktop` 从同级插件仓读 `package.json`、`lib/` 和 `cordis.patch.yml`。现打插件 tarball 时调用插件仓的 `scripts/package-plugin-tarball.mjs`。

本机路径见 `.env.local.example`。不要提交 `.env.local`。来源提交与哈希见 [SOURCE.md](SOURCE.md)。

公开下载仍在插件仓 Release。本仓源码在 https://github.com/sdegongzuo/dsh-portable ，不推 tag。

操作入口：[打包与发版](docs/打包与发版.md)、[本机打包与验收](docs/本机打包与验收.md)、[桌面本体升级](docs/桌面本体升级.md)、[打包态对话驱动](docs/打包态对话驱动.md)。
