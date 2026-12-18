import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { createStore, recordPaste } from "./state.mjs";
import { parsePasteTarget, pasteLinks, PASTE_ID } from "./targets.mjs";

const { values } = parseArgs({ options: { "data-dir": { type: "string" } } });
const store = createStore(values["data-dir"] || process.env.PLUGIN_DATA ||
  join(homedir(), ".gemini", "antigravity", "plugin_data", "md-board"));

const server = new McpServer({ name: "md-board", version: "1.0.0" });
const APP_URI = "ui://md-board/panel.html";
const mimeType = "text/html;profile=mcp-app";
const panel = { ui: { resourceUri: APP_URI } };
const appOnly = { ui: { visibility: ["app"] } };

function frameDomains(baseUrl) {
  return baseUrl ? [new URL(baseUrl).origin] : [];
}

function resourceMeta(baseUrl) {
  return { ui: { prefersBorder: false, csp: { frameDomains: frameDomains(baseUrl) } } };
}

const registration = {
  title: "Markdown 小黑板",
  mimeType,
  _meta: resourceMeta(store.read().baseUrl),
};

server.registerResource("md-board-panel", APP_URI, registration, async () => {
  const source = process.env.MD_BOARD_APP_HTML || new URL("../dist/panel.html", import.meta.url);
  const html = typeof source === "string" && source.trimStart().startsWith("<")
    ? source : await readFile(source, "utf8");
  const meta = resourceMeta(store.read().baseUrl);
  registration._meta = meta;
  // Freeze the exact CSP snapshot in this response, even if settings change before ui/initialize.
  const origin = meta.ui.csp.frameDomains[0] ?? "";
  const text = html.replace('name="md-board-frame-origin" content=""',
    `name="md-board-frame-origin" content="${encodeURIComponent(origin)}"`);
  return { contents: [{ uri: APP_URI, mimeType, text, _meta: meta }] };
});

async function updateSite(baseUrl, change) {
  const state = await store.update({ baseUrl, change });
  if (baseUrl !== undefined) {
    registration._meta = resourceMeta(state.baseUrl);
    try {
      server.sendResourceListChanged();
    } catch {
      // The next connection will read the saved metadata even if this transport closed.
    }
  }
  return state;
}

function result(structuredContent, text) {
  return { content: text ? [{ type: "text", text }] : [], structuredContent };
}

const targetInput = z.string().trim().min(1).describe("小黑板分享链接、原文链接或 8 位短 ID");
const baseInput = z.string().describe("自建 MD-Board 站点的 HTTPS 地址，或本机 HTTP 地址");
const pasteMetadata = z.object({
  id: z.string().regex(PASTE_ID),
  title: z.string().optional(),
  model_tag: z.string().optional(),
  created_at: z.string().optional(),
});
const pasteDocument = pasteMetadata.extend({
  content: z.string(),
  views: z.number().nonnegative().optional(),
});

async function requestPaste(baseUrl, path, schema, signal, body) {
  const options = {
    signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]),
    headers: { Accept: "application/json" },
  };
  if (body) {
    options.method = "POST";
    options.headers["Content-Type"] = "application/json";
    options.body = JSON.stringify(body);
  }
  const response = await fetch(`${baseUrl}/api/pastes${path}`, options);
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    const message = typeof data?.error === "string" ? data.error : response.statusText;
    throw new Error(`小黑板请求失败（${response.status}）：${message}`);
  }
  const parsed = schema.safeParse(data);
  if (!parsed.success) throw new Error("小黑板返回了无效的笔记数据，请检查站点地址。");
  const { id, title, model_tag, created_at, ...fields } = parsed.data;
  const { url, rawUrl } = pasteLinks(id, baseUrl);
  return {
    id, title: title || body?.title || id, model_tag: model_tag ?? body?.model_tag ?? "",
    url, rawUrl, created_at: created_at ?? null, ...fields,
  };
}

async function fetchPaste(input, signal) {
  const { baseUrl } = store.read();
  const target = parsePasteTarget(input, baseUrl);
  if (!target) throw new Error("请提供笔记链接或 8 位短 ID。");
  const paste = await requestPaste(target.baseUrl, `/${target.id}`, pasteDocument, signal);
  if (paste.id !== target.id) throw new Error("返回的笔记 ID 与请求不符。");
  const { history } = await store.update({ change: state => recordPaste(state, paste, "viewed") });
  return { baseUrl, paste, history };
}

server.registerTool("open_md_board", {
  title: "打开 Markdown 小黑板",
  description: "在 Antigravity 侧边栏打开小黑板首页或指定笔记。仅在用户要求更改默认站点时设置 base_url。",
  inputSchema: {
    url_or_id: z.string().optional().describe("笔记链接或 8 位短 ID，留空打开首页"),
    base_url: baseInput.optional(),
  },
  _meta: {
    ...panel,
    "com.google.antigravity/ui": {
      entrypoints: [
        { type: "aux_pane", title: "Markdown 小黑板", hideFloatingComposer: true },
        { type: "global", title: "Markdown 小黑板" },
      ],
    },
  },
}, async ({ url_or_id, base_url }) => {
  let target;
  const state = base_url === undefined && !url_or_id?.trim() ? store.read() :
    await updateSite(base_url, draft => {
      target = parsePasteTarget(url_or_id, draft.baseUrl);
      if (target) recordPaste(draft, target, "viewed");
    });
  const configured = Boolean(state.baseUrl);
  const targetUrl = target?.url ?? (configured ? `${state.baseUrl}/` : "");
  return result({
    ...state, configured, targetUrl, activeId: target?.id ?? null, frameDomains: frameDomains(state.baseUrl),
  }, targetUrl ? `已打开 Markdown 小黑板：${targetUrl}` : "请在侧边栏连接你的 MD-Board 站点。");
});

server.registerTool("share_markdown", {
  title: "分享 Markdown",
  description: "将 Markdown 原文发布到小黑板，返回分享短链和原文链接。",
  inputSchema: {
    content: z.string().regex(/\S/, "内容不能为空").describe("待分享的 Markdown 原文"),
    title: z.string().optional(),
    model_tag: z.string().optional(),
  },
  _meta: panel,
}, async ({ content, title = "", model_tag = "" }, { signal }) => {
  const { baseUrl } = store.read();
  if (!baseUrl) {
    throw new Error('请先在侧边栏设置中配置 MD-Board 站点地址，也可调用 open_md_board({ base_url: "https://your-domain" }) 或设置环境变量 MD_BOARD_BASE_URL。');
  }
  const paste = await requestPaste(baseUrl, "", pasteMetadata, signal, { title, model_tag, content });
  const summary = `分享链接：${paste.url}\n原文链接：${paste.rawUrl}`;
  let history;
  try {
    ({ history } = await store.update({ change: state => recordPaste(state, paste, "shared") }));
  } catch (error) {
    // The POST already succeeded. Preserve its URL so a retry won't create a duplicate.
    return result({ baseUrl, targetUrl: paste.url, activeId: paste.id, activePaste: paste, history: [] },
      `${summary}\n历史记录保存失败：${error.message}`);
  }
  return result({ baseUrl, targetUrl: paste.url, activeId: paste.id, activePaste: paste, history }, summary);
});

server.registerTool("read_markdown", {
  title: "读取 Markdown",
  description: "直接读取任意 MD-Board 完整链接的 Markdown 原文。短 ID 使用已配置的站点。",
  inputSchema: { url_or_id: targetInput },
  _meta: panel,
}, async ({ url_or_id }, { signal }) => {
  const { baseUrl, paste, history } = await fetchPaste(url_or_id, signal);
  const { content, ...activePaste } = paste;
  const text = `# ${paste.title}\n\n来源：${paste.model_tag || "未标注"}\n分享链接：${paste.url}\n\n${content}`;
  return result({ baseUrl, targetUrl: paste.url, activeId: paste.id, activePaste, history }, text);
});

server.registerTool("app_get_state", {
  title: "获取小黑板设置与历史", inputSchema: {}, _meta: appOnly,
}, () => result(store.read()));

server.registerTool("app_set_base_url", {
  title: "保存小黑板站点", inputSchema: { base_url: baseInput }, _meta: appOnly,
}, async ({ base_url }) => result(await updateSite(base_url)));

server.registerTool("app_fetch_paste", {
  title: "获取笔记原文", inputSchema: { url_or_id: targetInput }, _meta: appOnly,
}, async ({ url_or_id }, { signal }) => {
  const { paste, history } = await fetchPaste(url_or_id, signal);
  return result({ paste, history });
});

server.registerTool("app_clear_history", {
  title: "清空小黑板历史", inputSchema: {}, _meta: appOnly,
}, async () => result(await store.update({ change: state => { state.history = []; } })));

await server.connect(new StdioServerTransport());
