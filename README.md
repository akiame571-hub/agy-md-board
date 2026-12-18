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

也可以通过以下方式配置站点。

- **环境变量**　在启动 Antigravity 的环境中设置 `MD_BOARD_BASE_URL`，然后重新启动 Antigravity。
- **MCP 工具**　让 Agent 调用 `open_md_board({ base_url: "https://md.example.com" })`。之后可以在侧边栏的「设置」中修改地址。

插件优先使用本地已保存的有效地址，其次读取环境变量。两者均无效时显示连接向导。站点支持 HTTPS 和路径前缀。本机调试也可使用 HTTP，主机限 `localhost`、`127.0.0.1` 或 `[::1]`，可指定端口。

首次保存或更换站点的协议、主机或端口后，点击「侧边栏浏览器打开」即可访问。关闭并重新打开侧边栏后，内嵌预览会使用新站点的来源。站点本身也需要允许嵌入。

## MCP 工具与侧边栏

| 工具 | 用途 | 参数 |
| --- | --- | --- |
| `open_md_board` | 打开首页、连接向导或指定笔记 | `url_or_id`、`base_url` 均可省略 |
| `share_markdown` | 发布 Markdown，返回分享链接和原文链接 | 必填 `content`，可选 `title`、`model_tag` |
| `read_markdown` | 读取标题、模型标签、分享链接和完整原文 | 必填 `url_or_id` |

完整的 `/s/<id>` 和 `/raw/<id>` 链接会直接从链接指向的站点读取，首次配置前也可使用。8 位短 ID、相对路径和发布操作使用默认站点。

- 在顶部输入链接或短 ID，按 Enter 打开。可复制当前链接，或切换到侧边栏浏览器。
- 在「历史」中重新打开最近查看或分享的笔记，也可清空记录。
- 在宿主支持时，「注入对话」将原文附加到当前输入框，「发送给对话」直接发送参考资料。

## 工作原理

Antigravity 按 `mcp_config.json` 启动 `dist/server.mjs`，通过标准输入输出与 MCP 服务通信。服务从 `dist/panel.html` 提供单文件 MCP App，按站点来源设置 iframe 的内容安全策略。读写笔记使用 MD-Board 的 `GET /api/pastes/<id>` 和 `POST /api/pastes` 接口。

插件将站点地址和最近 30 条笔记的元数据保存在 `${PLUGIN_DATA}/state.json`，笔记正文由 MD-Board 服务保存。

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
