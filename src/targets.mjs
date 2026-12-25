import { z } from "zod";
import { isLiteralLoopbackHost, validateSiteUrl } from "./site-policy.mjs";

export const PASTE_ID = /^[A-Za-z0-9_-]{8}$/;

export const historyEntry = z.object({
  id: z.string().regex(PASTE_ID),
  url: z.string(),
  rawUrl: z.string(),
  title: z.string(),
  model_tag: z.string(),
  type: z.enum(["paste", "room"]).default("paste"),
  action: z.enum(["viewed", "shared", "room"]),
  ts: z.number().int().nonnegative(),
});

function parseSite(input, { allowLoopback = false } = {}) {
  const authority = /^https?:\/\/([^/?#]+)/i.exec(input)?.[1];
  if (!authority || /[\s\\\x00-\x1f\x7f]/.test(input) || !URL.canParse(input)) {
    throw new Error("请输入完整的 MD-Board 站点地址。");
  }
  const url = new URL(input);
  if (authority.includes("@") || input.split(/[?#]/, 1)[0].includes("*")) {
    throw new Error("站点地址不能包含账号、密码或通配符。");
  }
  validateSiteUrl(url, allowLoopback);
  // URL canonicalizes aliases such as 127.1 and decimal IPv4 before validation.
  if (isLiteralLoopbackHost(url.hostname) && authority.toLowerCase().replace(/:\d*$/, "") !== url.hostname) {
    throw new Error("本机回环地址仅支持 localhost、127.0.0.1 或 [::1]。");
  }
  return url;
}

export function normalizeBaseUrl(value, { allowLoopback = false } = {}) {
  const url = parseSite(value, { allowLoopback });
  if (/[?#]/.test(value)) throw new Error("站点地址不能包含查询参数或片段。");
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

export const CONFIGURE_SITE = "请先在侧边栏「设置」中配置小黑板站点地址，或设置环境变量 MD_BOARD_BASE_URL。";

export function roomLinks(id, baseUrl) {
  return { id, baseUrl, origin: new URL(baseUrl).origin, url: `${baseUrl}/r/${id}`, type: "room" };
}

// A bare ID in the address bar still selects a paste. Only the room tools
// (including the invite form) interpret a bare ID as a room.
function parseTarget(input, policy, kind) {
  const text = input?.trim();
  if (!text || text === "/") return null;
  const relative = /^\/?(s|raw|r)\/([\w-]{8})\/?(?:[?#].*)?$/.exec(text);
  let route, id, baseUrl;
  if (PASTE_ID.test(text) || relative) {
    if (!policy.baseUrl) throw new Error(CONFIGURE_SITE);
    route = relative?.[1] ?? (kind === "room" ? "r" : "s");
    id = relative?.[2] ?? text;
    baseUrl = normalizeBaseUrl(policy.baseUrl, policy);
  } else {
    const parsed = parseSite(text, policy);
    const path = parsed.pathname.replace(/\/+$/, "");
    if (!path || `${parsed.origin}${path}` === policy.baseUrl) return null;
    const match = /^(.*)\/(s|raw|r)\/([\w-]{8})$/.exec(path);
    if (!match) throw new Error("请输入有效的小黑板笔记链接、协作对话房链接或 8 位短 ID。");
    baseUrl = normalizeBaseUrl(`${parsed.origin}${match[1]}`, policy);
    if (![policy.baseUrl, ...(policy.allowedOrigins ?? [])].includes(baseUrl)) {
      throw new Error("出于安全限制，仅允许访问已配置的小黑板站点。请在侧边栏「设置」中将该站点加入允许的外部站点列表，或配置 MD_BOARD_ALLOWED_ORIGINS。");
    }
    [, , route, id] = match;
  }
  if (route === "r" && kind !== "paste") return roomLinks(id, baseUrl);
  if (route !== "r" && kind !== "room") return pasteLinks(id, baseUrl);
  throw new Error(kind === "room" ? "请提供协作对话房链接或 8 位房间 ID。" : "请提供笔记链接或 8 位短 ID。");
}

export function parseBoardTarget(input, policy) {
  return parseTarget(input, policy, "board");
}

export function parsePasteTarget(input, policy) {
  return parseTarget(input, policy, "paste");
}

export function parseRoomTarget(input, policy) {
  const target = parseTarget(input, policy, "room");
  if (!target) throw new Error("请提供协作对话房链接或 8 位房间 ID。");
  return target;
}
