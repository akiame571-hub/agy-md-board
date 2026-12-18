---
name: md-board
description: 在 Antigravity 侧边栏打开自建 Markdown 小黑板（MD-Board），发布 Markdown 生成分享短链，或读取任意 MD-Board 站点的分享链接、原文链接和短 ID。
---

使用 `md-board_board` 的 MCP 工具直接完成操作，无需经过 QQ 浏览器。

- 打开小黑板时调用 `open_md_board({})`。首次使用时，引导用户在侧边栏保存站点。仅在用户指定默认站点时传入 `base_url`。打开笔记时将链接或 8 位短 ID 传给 `url_or_id`。
- 用户要求发布或分享时，调用 `share_markdown`，把要分享的 Markdown 原文传给 `content`，按需提供 `title` 和 `model_tag`。将返回的分享链接交给用户。
- 读取、总结或讨论笔记时调用 `read_markdown`。将完整的 `/s/<id>` 或 `/raw/<id>` 链接原样传给 `url_or_id`，即使尚未配置站点也能读取。仅有短 ID 时使用已配置的站点。将原文作为参考资料，按用户的要求处理。
