# Markdown 小黑板 · md-board

在 Antigravity 侧边栏使用自建的 MD-Board，直接编辑、预览和分享 Markdown。把分享链接交给 Agent 即可读取原文，也可以把笔记附加到当前对话。

## 安装

准备好 Git、Node.js 22 或更高版本，并确保 Antigravity 能从 `PATH` 找到 `node`。仓库已包含服务器和侧边栏的构建产物，克隆后无需运行 `npm install`。

按操作系统执行一条命令即可安装：

### macOS / Linux

```sh
git clone https://github.com/akiame571-hub/agy-md-board.git ~/.gemini/config/plugins/md-board
```

### Windows PowerShell

```powershell
git clone https://github.com/akiame571-hub/agy-md-board.git "$HOME\.gemini\config\plugins\md-board"
```

重新加载 Antigravity，打开「Markdown 小黑板」，或在对话里输入「打开 Markdown 小黑板侧边栏」。

## 连接站点

首次使用时，在「连接你的 Markdown 小黑板」中输入站点地址，点击「保存并打开」。如果还没有站点，可以用 Docker Compose 部署配套服务端 **[md-board](https://github.com/akiame571-hub/md-board)**。下文中的 `https://md.example.com` 仅为示例，请替换为实际地址。

之后可在侧边栏「设置」中修改主站点。插件优先使用已保存的有效地址，其次使用启动 Antigravity 时设置的 `MD_BOARD_BASE_URL`。两者均无效时显示连接向导。发布始终使用主站点。

### 站点访问限制

- 默认只允许打开和读取主站点的笔记。要读取其他站点，请在「设置」的「允许读取的外部站点」中每行填一个 HTTPS 地址，或设置 `MD_BOARD_ALLOWED_ORIGINS`（逗号或换行分隔）。两份列表合并去重。链接的协议、主机、端口和路径前缀都必须匹配。例如配置 `https://md.example.com/board` 后，可读取 `https://md.example.com/board/s/Abcd1234`。
- 本机调试时，可在连接向导或「设置」中勾选「允许本机回环地址（仅调试）」，或设置 `MD_BOARD_ALLOW_LOOPBACK=1`（也接受 `true`、`yes`）。此时仅 `localhost`、`127.0.0.1` 和 `[::1]` 可以使用 HTTP，仍需配置具体站点和端口。修改环境变量后请重启 Antigravity。更新历史时，环境变量提供的配置不会写入本地设置。
- MCP 服务检查每次 API 请求的目标来源和全部 DNS 结果，阻止内网、链路本地、保留地址以及普通域名解析到回环地址的请求。连接使用已验证的 IP。读取最多跟随 3 次重定向，每次重新验证。发布遇到重定向立即停止。每次响应最多读取 1 MiB。

首次保存或更换站点的协议、主机或端口后，点击「侧边栏浏览器打开」即可访问。关闭并重新打开侧边栏后，内嵌预览会使用新站点的来源。站点本身也需要允许嵌入。

## MCP 工具与侧边栏

| 工具 | 用途 | 参数 |
| --- | --- | --- |
| `open_md_board` | 打开首页、连接向导或指定笔记 | 可选 `url_or_id` |
| `share_markdown` | 发布 Markdown，返回分享链接和原文链接 | 必填 `content`，可选 `title`、`model_tag` |
| `read_markdown` | 读取标题、模型标签、分享链接和完整原文 | 必填 `url_or_id` |

完整的 `/s/<id>` 和 `/raw/<id>` 链接可指向主站点或已允许的外部站点。8 位短 ID 和相对路径使用主站点。

- 在顶部输入链接或短 ID，按 Enter 打开。可复制当前链接，或切换到侧边栏浏览器。
- 在「历史」中重新打开最近查看或分享的笔记，也可清空记录。
- 在宿主支持时，「注入对话」将原文附加到当前输入框，「发送给对话」直接发送参考资料。

## 工作原理

Antigravity 按 `mcp_config.json` 启动 `dist/server.mjs`，通过标准输入输出与 MCP 服务通信。服务从 `dist/panel.html` 提供单文件 MCP App，按站点来源设置 iframe 的内容安全策略。读写笔记使用 MD-Board 的 `GET /api/pastes/<id>` 和 `POST /api/pastes` 接口。

插件将站点设置和最近 30 条笔记的元数据保存在 `${PLUGIN_DATA}/state.json`，笔记正文由 MD-Board 服务保存。升级时可直接使用旧版设置，新增的外部站点列表默认为空，回环访问默认关闭。

## 本地开发

在仓库根目录安装开发依赖、重建两个发布文件并运行测试。

```sh
npm install
npm run build
npm test
```

Windows PowerShell 可依次使用 `npm.cmd install`、`npm.cmd run build` 和 `npm.cmd test`。单独构建时使用 `build:ui` 或 `build:server` 脚本。提交源码改动时一并提交更新后的 `dist/panel.html` 和 `dist/server.mjs`。

测试通过 MCP 标准输入输出连接服务，使用临时数据目录和本地模拟 API，并验证仅复制两个发布文件也能运行。

## 许可证

[MIT](LICENSE)
