<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/logo/mark-dark.svg">
    <img src="docs/logo/mark-light.svg" width="120" alt="Gemini Web Bridge 标志">
  </picture>
  <br>
  Gemini Web Bridge
</h1>

<p align="center">
  <a href="https://github.com/TKY-27/gemini-web-bridge/releases"><img src="https://img.shields.io/github/v/release/TKY-27/gemini-web-bridge?include_prereleases&amp;style=for-the-badge&amp;labelColor=24292f&amp;color=0969da" alt="最新版本"></a>
  <img src="https://img.shields.io/badge/%E7%8E%A9%E7%81%AB%E8%87%AA%E7%84%9A-%E5%90%8E%E6%9E%9C%E8%87%AA%E8%B4%9F-0a0a0a?style=for-the-badge&amp;labelColor=ffffff" alt="玩火自焚 后果自负">
</p>

<p align="center"><a href="README.md">English</a> · <a href="README.ja.md">日本語</a> · 简体中文</p>

在 Pi、DeepSeek Harness、Hermes、Codex CLI、OpenCode 2.x、Mistral Vibe 或 Aider 中使用 Gemini Web 模型，也可通过内置的[本地 Agent 与 MCP 服务器](docs/agent.md)直接跨本地文件、外部 CLI、Headless Blender、Browser Use (CDP)、Computer Use 与 MCP 执行多工具工作流。

本地环回网关负责将客户端请求转发至 [Gemini-Web2API](https://github.com/Mag1cFall/Gemini-Web2API/tree/v0.2.4) 等兼容 OpenAI API 的后端。客户端原有的默认模型、其他提供商配置、工具执行及权限确认均保持不变。若已有运行中的本地后端且无需安装常驻服务，请参阅[单次运行](integrations/README.md#run-once)。

## 安装

需要 Node.js 24+ 和 npm。使用 DeepSeek Harness 需要 Node.js 24.9+。

```sh
git clone https://github.com/TKY-27/gemini-web-bridge.git
cd gemini-web-bridge
```

| 平台 | 命令 | 前置条件 |
| --- | --- | --- |
| macOS / Linux | `make install` | `make` 和 `curl`。首次构建内置后端还需 Git、Go 1.27+ 和 pnpm。 |
| Windows | `node integrations/windows.mjs` | 实验性支持。请先启动本地后端，如 [Gemini-Web2API Windows 版](https://github.com/Mag1cFall/Gemini-Web2API/releases/tag/v0.2.4)。 |

在 arm64 或 x64 的 macOS 和 Linux 上，可运行 `make install PREBUILT=1` 安装[预编译后端](https://github.com/TKY-27/gemini-web-bridge/releases)，无需从源码构建。该方式需要 `tar`，无需 Go 和 pnpm；后续可用 `make update PREBUILT=1` 更新。

安装程序一次性为 `PATH` 中的 Pi、DeepSeek Harness 和 Hermes 注册 Gemini Web。Codex CLI、OpenCode、Mistral Vibe 和 Aider 通过启动命令使用，无需单独注册。安装这七种客户端中的任意一种即可安装网关。

如果找不到受支持的客户端，交互式安装程序会提示选择要安装的客户端。macOS 和 Linux 可选择 Pi、DeepSeek Harness 或 Hermes，Windows 可选择 Pi 或 DeepSeek Harness。

- **macOS / Linux**：在 macOS 上通过 `launchd`、在 Linux 上通过 `systemd` 用户服务启动本地网关。若未设置自定义 URL 且 `127.0.0.1:18007` 无服务监听，`make install` 会自动安装并启动打好补丁的本地后端。安装前可运行 [`make check`](CONTRIBUTING.md#local-checks) 执行离线测试，无需 Google 账号。
- **[Windows](integrations/README.md#windows)**：保存客户端配置并在前台运行网关。使用期间请保持该终端开启；后续使用时先启动后端，再运行 `node integrations/serve.mjs`。

### Helium Task Unlimited 插件

常规配额用完后，如果 Google 仍提供 Helium Task，此插件可让你用同一账号继续使用该模型。Google 的使用限制仍然适用。

macOS 和 Linux 版插件在 [Releases](https://github.com/TKY-27/gemini-web-bridge/releases) 中单独发布。安装主程序后，按[说明](plugins/README.md)校验适合当前平台的 ZIP 文件，将其解压到 `plugins/` 目录，然后在仓库根目录运行 `./plugins/helium-task-unlimited/install.sh`。

## 付费模型认证

安装后打开[客户端设置](http://127.0.0.1:18008/#setup)查看批量注册方式和启动命令，或打开[账号](http://127.0.0.1:18008/#account)查看导入步骤。如果更改了端口，请使用安装程序显示的地址。

`make install` 会在 `http://127.0.0.1:18007/` 启动本地 Gemini-Web2API 管理页面。未导入账号时仅提供未登录访客模型；如需使用付费模型，请按以下步骤导入账号。

### macOS / Linux

1. 如果已安装 Chrome、Chromium、Brave 或 Edge，托管的 `make install` 会使用独立配置（`~/.gemini-web-bridge/chrome-cdp`）启动 Chrome，并在交互式终端中最多等待 5 分钟登录。请在打开的窗口中登录 `https://gemini.google.com/app`。
2. 安装程序会自动导入已登录的账号，每 5 分钟运行的 keepalive 会从该 Chrome 配置刷新会话。可运行 `make keepalive` 立即重试，或运行 `make keepalive-install` 安装或修复服务，并在需要时重新打开窗口。如果 Google 退出了该配置的登录状态，请在此专用窗口重新登录。
3. 如需手动导入，请在浏览器中登录 `https://gemini.google.com/app`，打开开发者工具的 `Network` 面板并刷新页面，点击列表顶部的 `app` 请求并从 `Request Headers` 复制 `cookie` 的值，然后在 `http://127.0.0.1:18007/` 的 `导入账号` → `从 Cookie 导入` 中粘贴。
4. 在 Pi 中打开 `/model` 即可看到新模型。如果 DSH 或 Hermes 仍显示旧列表，请在任务结束后运行 `make connect` 并重启客户端。

### Windows

1. 打开本地后端管理页面 `http://127.0.0.1:8007/`，进入 `导入账号`，在 `从 Chrome 导入` 中勾选已登录的 Chrome 配置并导入。
2. 在 Pi 中打开 `/model`。如果 DSH 或 Hermes 仍显示旧列表，请按 `Ctrl+C` 停止网关，重新运行 `node integrations/windows.mjs` 并重启客户端。

运行 `node integrations/gemini-web.mjs setup` 可查看当前可用的模型 ID。仅列在 `No available account at this endpoint:` 后的模型没有分配可用账号。

会话 Cookie 等同于 Google 账号访问凭证，请勿将其粘贴到终端或客户端配置文件中。若不使用基于 Cookie 的后端，可在客户端中直接配置 [Google 官方 Gemini API 密钥](https://ai.google.dev/gemini-api/docs/api-key)。API 计费与配额独立于 Google AI 网页版订阅。

## 使用方法

重启客户端并新建对话。随时选回原有提供商即可恢复之前的配置。

| 客户端 | 如何选择 Gemini Web |
| --- | --- |
| Pi | 打开 `/model` 选择 `gemini-web-local`。Pi 直接从 `integrations/pi-extension` 加载扩展，安装后请勿移动或删除本仓库目录。 |
| DSH Web | 运行 `dsh web`，在输入框的模型菜单中选择 **Gemini Web**。 |
| Hermes | 首次使用时运行 `hermes setup`，随后在 `/model` 中选择 `gemini-web`。 |
| Codex CLI | 单次运行使用 `node integrations/gemini-web.mjs codex`，创建下方的独立配置后可用 `codex -p gemini-web` 启动。 |
| OpenCode 2.x | 使用 `node integrations/gemini-web.mjs opencode` 启动单次会话。 |
| Mistral Vibe / Aider | 通过 `node integrations/gemini-web.mjs vibe` 或 `node integrations/gemini-web.mjs aider` 启动单次会话。 |
| 内置本地 Agent | 运行 `node integrations/gemini-web.mjs agent`（或 `make agent`；附加 `--sandbox auto` 或 `--sandbox strict` 启用 macOS Seatbelt / Linux Bubblewrap 内核级沙箱隔离），即可通过 Gemini Web 模型直接调用本地文件与 CLI、Headless Blender、本地/远程 MCP、Browser Use (CDP)、Computer Use 及自定义工具清单。 |
| MCP 客户端 | 将 `node integrations/gemini-web.mjs mcp-serve` 配置为 `stdio` MCP 服务器，即可在 Gemini Desktop、Pi、Claude、Codex CLI 等客户端中挂载 Bridge 本地工具。可通过 `node integrations/gemini-web.mjs auth status`（或 `make auth`）检查会话与 Vision 多模态上传就绪状态。详见[本地 Agent 与工具平台指南](docs/agent.md)。 |

如果 Gemini 桌面应用仅共享文件夹而未连接 MCP，也可使用手动确认的 [Blender 助手](docs/blender.md)。可运行 `node integrations/gemini-web.mjs tools check` 或打开[Agent 与工具](http://127.0.0.1:18008/#agent)查看本地工具就绪状态。

若缺少预期模型，可在网关运行时执行 `node integrations/serve.mjs --doctor`。该命令不会发送推理请求，仅对比后端目录、已保存配置和网关当前提供的模型列表。

常驻网关启动后，运行 `node integrations/gemini-web.mjs codex-profile --model gemini-auto` 创建[独立配置](integrations/README.md#codex-profile)。之后使用 `codex -p gemini-web` 启动，原有 Codex 配置保持不变。

如果已知限流解除时间，DSH 最多等待两小时后重试一次。使用 `--doctor` 查看等待中的请求数和最近一次错误。

如果安装的是仅含三个文件的旧版网关，请先按[迁移指南](docs/lifecycle.md)升级。

运行 `make check-update` 检查更新。所有任务结束后，运行 [`make update`](integrations/README.md#updating-the-service) 更新本地代码和 macOS 或 Linux 上的托管服务，保留现有配置。Windows 用户请运行 `node integrations/update.mjs` 更新本地代码，然后重启网关。

更新随附的后端会保留已导入的账号信息。macOS 和 Linux 的托管安装也会刷新浏览器会话服务；如果 Google 退出了专用 Chrome 配置的登录状态，请在该窗口中重新登录。

网关会将后端的 SSE 保活信号与令牌用量原样转发给客户端，上下文压缩与恢复由各客户端自行处理。输出令牌上限与上下文窗口调整请参阅 [Long sessions](integrations/README.md#long-sessions)。

使用 `-task` 模型进行长时间编程时，建议在模型支持的情况下选择 `medium` 推理强度。如果后端未提供输出上限，默认值最多为 65,536 个令牌。在返回正文或调用工具前，推理超限会触发 `thinking_runaway` 错误。Pi 可以将较早的结果转存到私有临时文件。请参阅[阈值和关闭方式](integrations/README.md#task-safeguards)。

## 网关管理

运行 `make dashboard` 可查看进行中的请求、延迟、令牌用量和错误。[仪表板指南](docs/monitor.md)介绍了后端上报的字段，以及如何启用本地记录和离线回放。使用 [`make refresh`](docs/catalog.md) 可在线刷新模型列表。缓存模型列表的客户端可能需要单独更新配置。

- 使用 `make menubar` 构建 macOS 菜单栏应用，或配置 [Windows 后台启动](docs/platforms.md)。
- 启用备用服务前，请阅读[故障恢复与备用路由](docs/resilience.md)。请求可能包含私有代码，也可能产生额外费用。
- 参阅[工具参数校验](docs/schema.md)、[升级与卸载](docs/lifecycle.md)（macOS / Linux 使用 `make uninstall`）和[性能对比](lab/README.md)（使用 `make bench` 进行本地测试）。

## 基准测试：Neon Task

2026 年 12 月 21 日，使用同一提示词请求 `gemini-neon-task` 生成包含鹈鹕骑自行车 2D SVG 动画的独立 HTML 文件，未限制最大输出令牌数，`low` 与 `high` 推理强度各执行一次。

| Neon Task · `low` | Neon Task · `high` |
| :---: | :---: |
| ![鹈鹕在海边骑车，前车筐里装着鱼](docs/neon/neon-low.gif) | ![系着波点围巾的鹈鹕骑车经过棕榈树](docs/neon/neon-high.gif) |
| 145 s · 19,326 tokens · [PNG](docs/neon/neon-low.png) | 123 s · 15,903 tokens · [PNG](docs/neon/neon-high.png) |

`low` 和 `high` 为请求中指定的推理强度；这两次运行均未捕获上游返回的模型标签。以下日志来自另一次请求，展示了补丁后端记录的上游响应标签 `model_name` 与本地请求强度 `思考强度`，两者均不能衡量服务器实际计算量。

```text
13:02:14  上游模型标识  model_name=Neon High
13:02:17  请求完成  200  gemini-neon-task  思考强度=high
```

[测试条件与结果](docs/neon/results.json) · [日志摘录](docs/neon/response.txt) · [验证推理强度标签](integrations/README.md#checking-the-reported-thinking-level)

## 文档索引

- [本地 Agent 与工具平台指南](docs/agent.md) — 多轮 Agent 工作流、Headless Blender 生成与渲染、本地与远程 MCP、Browser Use (CDP)、Computer Use、声明式自定义 CLI 扩展与权限策略
- [客户端集成指南](integrations/README.md) — [持久化安装](integrations/README.md#persistent-install)、[单次临时运行](integrations/README.md#run-once)、[长会话配置](integrations/README.md#long-sessions)、[可选内置后端](integrations/README.md#optional-backend)及[卸载步骤](integrations/README.md#removal)
- [客户端对比实验](lab/README.md) — 使用同一缺陷修复任务与独立评分脚本对比 Pi、DSH 和 Hermes
- [贡献指南](CONTRIBUTING.md) — [本地测试](CONTRIBUTING.md#local-checks)与提交规范
- [安全与隐私](SECURITY.md) — 信任边界、本地令牌存储及漏洞报告方式

## 安全与许可

即使后端运行在本机，提示词、源代码和工具输出仍会发送至外部服务器。非官方网页集成可能因上游协议变更而失效，也可能导致账号受限。接入账号前请阅读 [SECURITY.md](SECURITY.md)。

[MIT 许可证](LICENSE) · [Gemini-Web2API v0.2.4 许可证](https://github.com/Mag1cFall/Gemini-Web2API/blob/v0.2.4/LICENSE)
