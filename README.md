# dsh-webops-desktop

DeepSeek Harness 的 Windows 便携包装配仓。插件源码在同级 [dsh-webops-plugin](../dsh-webops-plugin)，DSH 源码在 `D:\dev\cli\deepseek-harness`（本机写在 `.env.local` 的 `DSH_HARNESS`）。

日常命令仍是 `pnpm harness:build`、`pnpm package:desktop`、`pnpm portable:*`、`pnpm mi:*`。`package:desktop` 从同级插件仓读 `package.json`、`lib/` 和 `cordis.patch.yml`。现打插件 tarball 时调用插件仓的 `scripts/package-plugin-tarball.mjs`。

本机路径见 `.env.local.example`。不要提交 `.env.local`。来源提交与哈希见 [SOURCE.md](SOURCE.md)。

公开下载仍在插件仓 Release。本仓不推 tag，也没有 GitHub 远端。
