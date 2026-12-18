# dsh-portable

预装了 WebOps、Context、Better Sidebar、WorkBuddy、Grok 订阅，以及生产实例在用的 Remote、Auto Memory、Windows MCP、Meow Memory、RTK 和提权审批的 DeepSeek Harness Windows 便携版。每个解压目录用自己的 home，可以多开并互相隔离。

插件源码在同级 [dsh-webops-plugin](../dsh-webops-plugin)，DSH 源码在 `D:\dev\cli\deepseek-harness`（本机写在 `.env.local` 的 `DSH_HARNESS`）。发布附件文件名仍是 `dsh-webops-desktop-v<版本>-win-x64-portable.zip`。

日常命令仍是 `pnpm harness:build`、`pnpm package:desktop`、`pnpm portable:*`、`pnpm mi:*`。`package:desktop` 从同级插件仓读 `package.json`、`lib/` 和 `cordis.patch.yml`。现打插件 tarball 时调用插件仓的 `scripts/package-plugin-tarball.mjs`。

本机路径见 `.env.local.example`。不要提交 `.env.local`。来源提交与哈希见 [SOURCE.md](SOURCE.md)。

公开下载仍在插件仓 Release。本仓源码在 https://github.com/sdegongzuo/dsh-portable ，不推 tag。

操作入口：[打包与发版](docs/打包与发版.md)、[本机打包与验收](docs/本机打包与验收.md)、[桌面本体升级](docs/桌面本体升级.md)、[打包态对话驱动](docs/打包态对话驱动.md)。
