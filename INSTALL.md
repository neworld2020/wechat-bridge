# 在 macOS 上安装 YunGuo（云果）

在自己的 Mac 上打开 Codex，发一句话就可以开始。

> 请从 https://github.com/neworld2020/wechat-bridge 安装云果。按仓库的 INSTALL.md 运行安装和自检，打开微信配对页，需要协作时再登录 WANDS。

## 使用前准备

- 目前支持 Apple 芯片和 Intel 64 位 Mac，使用当前 macOS 图形登录用户和默认的 `~/.codex`。每位同学使用自己的微信、Codex 和可选的 WANDS 个人账号。请只在私人电脑上配对自己的微信，微信会话能在本机 Codex 权限内发起操作。
- 这个 GitHub 仓库是私有的。需要仓库读取权限和已认证的 Git 或 GitHub CLI。也可以从 GitHub 下载 ZIP，解压后直接把目录交给 Codex。GitHub 权限与 WANDS 身份相互独立。
- Codex 需要已登录，支持 App Server 的项目接口。安装器会查找 ChatGPT 或 Codex 桌面应用内置的程序及 PATH 上的 `codex`。如有多份安装，可以在运行前设置 `YUNGUO_CODEX_BIN` 指向指定程序的绝对路径。
- 首次安装需要联网。优先复用带 npm 和 SQLite 的 Node.js 22.14 或以上版本。缺少兼容环境时，安装器会把 [Node.js 24.24.0](https://nodejs.org/en/blog/release/v24.24.0) 下载到个人云果目录，按处理器架构校验 SHA256 后使用。无需 sudo 或 Homebrew。

## 给安装 Agent 的流程

1. 使用已获准访问的 GitHub 账号将 main 分支克隆到新的临时目录，或使用用户提供的完整源码。不要覆盖已有工作目录。已有克隆请先核对来源、分支及本地修改。若无法读取仓库，请说明缺少 GitHub 访问权限，无需用户发送令牌。
2. 在仓库根目录运行 `bash ./install.sh install --json`。使用已有线上中转，不部署服务器。安装器检查 Codex 登录、只读项目查询、本机端口与现有安装。它使用锁文件安装依赖，关闭 npm 生命周期脚本。安装前无需手工执行 npm 命令。
3. 查看返回的 `ok`、`action` 和 `message`。若 `needsPairing` 为真，说明服务已经运行，等待用户在本机页面用微信扫码。若未自动打开，提供 [本机配对页](http://127.0.0.1:17326/)。不要把二维码、登录链接、密码或凭据复制到聊天中。
4. 运行 `bash ./install.sh doctor --json`。仅当 `wechat` 为 `online` 时报告微信在线。`connecting` 表示正在同步，`unpaired` 表示尚未配对。`wands` 为 `disconnected` 不影响普通聊天。若用户暂未扫码，说明安装成功、微信待连接即可。验证不需要发出微信消息或调用付费模型。
5. 重新加载技能或新开 Codex 对话后即可发现 `yunguo-collaboration`。微信会话会自动加载协作工具。首次查团队成员或调用共享技能时，云果才会引导本人登录 WANDS。安装不会发布本地技能、开启 Bark 或修改 Codex 的全局授权。

退出仓库目录后服务仍可运行。后续告诉 Codex「检查云果」或「把云果升级到最新版」时，可再次取得最新源码并使用下方命令。

| 意图 | 仓库根目录下的操作 | 结果 |
| --- | --- | --- |
| 安装或修复 | `bash ./install.sh` | 当前版本健康时复用，未配对才打开收件箱 |
| 检查 | `bash ./install.sh doctor` | 核对 Codex、服务、技能、启动项和版本，不会重新配对 |
| 升级 | `bash ./install.sh upgrade` | 用当前目录的代码升级，保留账号、消息、Bark 和发布记录 |
| 卸载 | `bash ./install.sh uninstall` | 停止托管服务，移除安装器的启动项和技能，保留用户数据与私有 Node.js |

所有命令都可加 `--json` 供 Agent 读取，`--no-open` 可禁止自动打开浏览器。升级命令不自行拉取代码。卸载不替用户撤销已经发布的共享，若要撤销，请在卸载前通过工作 Agent 暂停发布。

## 升级和恢复

云果先安装到独立版本目录，再切换服务并检查实际运行版本。启动失败时尝试恢复之前的服务和技能。首次接管由旧版收件箱脚本启动的服务，请使用 `upgrade`，保持原安装目录可访问并确认没有进行中的任务。原有技能与旧版本匹配时会备份，卸载时恢复。没有由安装器管理的服务时，卸载不会接管或停止其他程序。

| 提示 | 如何继续 |
| --- | --- |
| `CODEX_MISSING`、`CODEX_LOGIN`、`CODEX_INCOMPATIBLE` | 找到兼容的 Codex，或让本人在 Mac 上完成登录，再运行安装 |
| `NODE_DOWNLOAD`、`DEPENDENCIES` | 检查到 nodejs.org、npm 仓库的网络访问及剩余空间，再重试 |
| `PORT_IN_USE`、`CONFLICT` | 查看 17326 端口占用、已有启动项和同名技能，不要自动杀进程或删除用户改动 |
| `BUSY`、`LOCKED` | 当前有任务、配对或安装正在进行，等处理结束再重试 |
| `START_FAILED`、`ROLLBACK` | 检查 macOS 后台项目权限，按返回提示核实原服务和备份，切勿重置账号 |

## 本机位置

- 服务只监听 `127.0.0.1:17326`。当前用户的登录启动项为 `~/Library/LaunchAgents/hk.yunguo.web.plist`，登录 Mac 后启动，关闭浏览器不会中止服务。休眠或关机期间无法接收请求。
- 版本目录位于 `~/Library/Application Support/YunGuo/installer/`。运行中的版本和上一个托管版本分别保存。需要时另在 `tools/` 下保存 Node.js。
- 桌面协作技能位于 `~/.codex/skills/yunguo-collaboration/`。本机数据目录包含敏感凭据，请勿上传、发送给他人或提交 Git。
