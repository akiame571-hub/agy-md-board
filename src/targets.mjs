import { z } from "zod";

export const PASTE_ID = /^[A-Za-z0-9_-]{8}$/;

export const historyEntry = z.object({
  id: z.string().regex(PASTE_ID),
  url: z.string(),
  rawUrl: z.string(),
  title: z.string(),
  model_tag: z.string(),
  action: z.enum(["viewed", "shared"]),
  ts: z.number().int().nonnegative(),
});

function parseSite(input) {
  if (!/^https?:\/\/[^/]/i.test(input) || /[\s\\]/.test(input) || !URL.canParse(input)) {
    throw new Error("请输入完整的 MD-Board 站点地址。");
  }
  const url = new URL(input);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !loopback) {
    throw new Error("请使用 HTTPS 地址。仅本机回环地址允许使用 HTTP。");
  }
  if (url.username || url.password || url.hostname.includes("*")) {
    throw new Error("站点地址不能包含账号、密码或通配符。");
  }
  return url;
}

export function normalizeBaseUrl(value) {
  const input = value.trim();
  const url = parseSite(input);
  if (/[?#]/.test(input)) throw new Error("站点地址不能包含查询参数或片段。");
  return url.href.replace(/\/+$/, "");
}

export function pasteLinks(id, baseUrl) {
  return {
    id, baseUrl,
    origin: new URL(baseUrl).origin,
    url: `${baseUrl}/s/${id}`,
    rawUrl: `${baseUrl}/raw/${id}`,
  };
}

export function parsePasteTarget(input, fallbackBaseUrl = "") {
  const text = input?.trim();
  if (!text || text === "/") return null;
  const relative = /^\/?(?:s|raw)\/([\w-]{8})\/?(?:[?#].*)?$/.exec(text);
  if (PASTE_ID.test(text) || relative) {
    if (!fallbackBaseUrl) {
      throw new Error('请传入完整的分享链接，或先在侧边栏设置中配置站点，也可调用 open_md_board({ base_url: "https://your-domain" })。');
    }
    return pasteLinks(relative?.[1] ?? text, normalizeBaseUrl(fallbackBaseUrl));
  }

  const parsed = parseSite(text);
  const path = parsed.pathname.replace(/\/+$/, "");
  if (!path || `${parsed.origin}${path}` === fallbackBaseUrl) return null;
  const match = /^(.*)\/(?:s|raw)\/([\w-]{8})$/.exec(path);
  if (!match) throw new Error("请输入有效的小黑板分享链接、原文链接或 8 位短 ID。");
  // A complete paste link selects its own deployment, including a reverse-proxy prefix.
  return pasteLinks(match[2], normalizeBaseUrl(`${parsed.origin}${match[1]}`));
}
