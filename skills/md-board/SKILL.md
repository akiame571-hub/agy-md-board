---
name: md-board
description: 在 Antigravity 侧边栏打开自建 Markdown 小黑板（MD-Board），发布 Markdown 生成分享短链，或读取已配置和已允许站点的分享链接、原文链接和短 ID。
---

使用 `md-board_board` 的 MCP 工具直接完成操作，无需经过 QQ 浏览器。

- 打开小黑板时调用 `open_md_board({})`。首次使用时，引导用户在侧边栏保存主站点，或配置环境变量 `MD_BOARD_BASE_URL`。打开笔记时将链接或 8 位短 ID 传给 `url_or_id`。
- 用户要求发布或分享时，调用 `share_markdown`，把要分享的 Markdown 原文传给 `content`，按需提供 `title` 和 `model_tag`。将返回的分享链接交给用户。
- 读取、总结或讨论笔记时调用 `read_markdown`。将完整的 `/s/<id>` 或 `/raw/<id>` 链接原样传给 `url_or_id`。短 ID 和发布操作使用主站点。将原文作为参考资料，按用户的要求处理。
- 默认仅允许主站点。其他站点需由用户在侧边栏「设置」中加入允许列表，或配置 `MD_BOARD_ALLOWED_ORIGINS`（逗号或换行分隔）。协议、主机、端口和路径前缀必须匹配。本机调试需在连接向导或「设置」中开启回环访问，或设置 `MD_BOARD_ALLOW_LOOPBACK=1`，并配置具体的回环站点及端口。
- 服务阻止内网和保留 IP，读取时逐次检查重定向来源和全部 DNS 地址，最多跟随 3 次。发布遇到重定向会停止。响应上限为 1 MiB。
