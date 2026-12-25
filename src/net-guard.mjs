import dns from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import { classifyIp, isLiteralLoopbackHost, validateSiteUrl } from "./site-policy.mjs";

export { classifyIp };
export const MAX_RESPONSE_BYTES = 1024 * 1024;
export const MAX_REDIRECTS = 3;
const redirectStatuses = new Set([301, 302, 303, 307, 308]);
const tooLarge = "响应内容超过 1 MiB 大小限制，已中止读取。";

function hostnameOf(url) {
  return url.hostname.replace(/^\[|\]$/g, "");
}

export async function resolveAndValidateHop(url, policy, lookupFn = dns.lookup) {
  validateSiteUrl(url, policy.allowLoopback);
  const sites = [policy.baseUrl, ...(policy.allowedOrigins ?? [])].filter(Boolean);
  const origins = new Set(sites.map(site => new URL(site).origin));
  if (!origins.has(url.origin)) {
    throw new Error("出于安全限制，请求或重定向的站点来源不在允许列表中。");
  }

  const hostname = hostnameOf(url);
  const records = isIP(hostname)
    ? [{ address: hostname }]
    : await lookupFn(hostname, { all: true, verbatim: true });
  if (!Array.isArray(records) || !records.length) throw new Error("无法解析站点的 IP 地址。");
  for (const { address } of records) {
    const kind = classifyIp(address);
    if (kind === "blocked" || !isIP(address)) {
      throw new Error("出于安全限制，禁止访问内网或保留 IP 地址。");
    }
    if (kind === "loopback" && !(policy.allowLoopback === true && isLiteralLoopbackHost(url.hostname))) {
      throw new Error("出于安全限制，禁止访问未授权的本机回环地址。");
    }
    if (kind === "public" && url.protocol !== "https:") {
      throw new Error("公网地址必须使用 HTTPS。");
    }
  }
  const { address } = records[0];
  return { address, family: isIP(address) };
}

// dns.lookup has no signal option. A late result must never open a socket.
async function resolveWithSignal(url, policy, lookupFn, signal) {
  signal.throwIfAborted();
  let onAbort;
  const aborted = new Promise((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([resolveAndValidateHop(url, policy, lookupFn), aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

function request(url, pin, method, body, signal, extraHeaders) {
  const hostname = hostnameOf(url);
  const transport = url.protocol === "https:" ? https : http;
  const headers = { ...extraHeaders, Accept: "application/json", "Accept-Encoding": "identity" };
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    headers["Content-Length"] = Buffer.byteLength(body);
  }
  return new Promise((resolve, reject) => {
    const req = transport.request(url, {
      method, headers, signal,
      // A pooled socket could belong to an earlier, different DNS answer.
      agent: false,
      servername: transport === https && !isIP(hostname) ? hostname : undefined,
      lookup(_name, options, callback) {
        if (options?.all) callback(null, [pin]);
        else callback(null, pin.address, pin.family);
      },
    }, resolve);
    req.once("error", reject);
    req.end(body);
  });
}

async function readJson(res, maxBytes) {
  if (Number(res.headers["content-length"]) > maxBytes) {
    res.destroy();
    throw new Error(tooLarge);
  }
  const chunks = [];
  let received = 0;
  for await (const chunk of res) {
    received += chunk.length;
    if (received > maxBytes) {
      res.destroy();
      throw new Error(tooLarge);
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks, received).toString("utf8"));
  } catch {
    return null;
  }
}

export async function safeFetchJson(initialUrl, {
  method = "GET", body, signal, timeoutMs = 20000, maxBytes = MAX_RESPONSE_BYTES,
  maxRedirects = MAX_REDIRECTS, policy, lookupFn, extraHeaders = {},
}) {
  if (!["GET", "POST", "PATCH"].includes(method)) throw new Error("不支持的请求方法。");
  const names = Object.keys(extraHeaders).map(name => name.toLowerCase());
  if (names.some(name => ["host", "accept-encoding", "content-length", "transfer-encoding"].includes(name))) {
    throw new Error("禁止覆盖受保护的请求头。");
  }
  const authenticated = names.includes("x-room-token") || names.includes("x-room-admin-token");
  const timeout = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let url = new URL(initialUrl);
  for (let redirects = 0; ; redirects++) {
    const pin = await resolveWithSignal(url, policy, lookupFn, combined);
    combined.throwIfAborted();
    try {
      const res = await request(url, pin, method, body, combined, extraHeaders);
      if (!redirectStatuses.has(res.statusCode)) {
        const data = await readJson(res, Math.min(maxBytes, MAX_RESPONSE_BYTES));
        return { status: res.statusCode, statusText: res.statusMessage, data };
      }
      res.destroy();
      if (method !== "GET") throw new Error("发布请求不支持自动重定向，请检查配置的小黑板站点地址。");
      if (authenticated) throw new Error("携带房间口令的请求禁止重定向。");
      const location = res.headers.location;
      if (!location) throw new Error("站点重定向缺少 Location 地址。");
      if (redirects >= maxRedirects) throw new Error("站点重定向次数超过限制。");
      const next = new URL(location, url);
      if (url.protocol === "https:" && next.protocol === "http:" &&
          !(policy.allowLoopback === true && isLiteralLoopbackHost(next.hostname))) {
        throw new Error("禁止从 HTTPS 重定向到不安全的 HTTP 地址。");
      }
      // The next iteration checks the exact origin (including port) before DNS.
      url = next;
    } catch (error) {
      combined.throwIfAborted();
      throw error;
    }
  }
}
