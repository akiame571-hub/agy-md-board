// Shared by the sidebar and the Node client. Keep address parsing browser-safe.
function classifyV4(ip) {
  const a = ip >>> 24;
  const b = (ip >>> 16) & 255;
  const c = (ip >>> 8) & 255;
  if (a === 127) return "loopback";
  if (a === 0 || a === 10 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 0 && (c === 0 || c === 2)) ||
      (a === 192 && b === 88 && c === 99) ||
      (a === 192 && b === 168) ||
      (a === 198 && (b === 18 || b === 19)) ||
      (a === 198 && b === 51 && c === 100) ||
      (a === 203 && b === 0 && c === 113)) return "blocked";
  return "public";
}

export function classifyIp(ip) {
  if (typeof ip !== "string") return "blocked";
  if (!ip.includes(":")) {
    const bytes = ip.split(".");
    if (bytes.length !== 4 || bytes.some(byte => !/^(0|[1-9]\d{0,2})$/.test(byte) || +byte > 255)) {
      return "blocked";
    }
    return classifyV4(bytes.reduce((value, byte) => value * 256 + Number(byte), 0));
  }

  const address = ip.replace(/%[\w.-]+$/, "");
  if (!/^[\da-f:.]+$/i.test(address)) return "blocked";
  // The URL parser validates IPv6 and converts embedded dotted quads into hex.
  let canonical;
  try {
    canonical = new URL("https://[" + address + "]/").hostname.slice(1, -1);
  } catch {
    return "blocked";
  }
  const [left, right = ""] = canonical.split("::");
  const head = left ? left.split(":") : [];
  const tail = right ? right.split(":") : [];
  const words = [...head, ...Array(8 - head.length - tail.length).fill("0"), ...tail];
  const value = BigInt("0x" + words.map(word => word.padStart(4, "0")).join(""));
  if (value === 1n) return "loopback";
  if (value >> 32n === 0xffffn) return classifyV4(Number(value & 0xffffffffn));
  if (value >> 125n !== 1n || value >> 112n === 0x2002n ||
      value >> 96n === 0x20010000n || value >> 80n === 0x200100020000n ||
      value >> 100n === 0x2001001n || value >> 100n === 0x2001002n ||
      value >> 96n === 0x20010db8n) return "blocked";
  return "public";
}

export function isLiteralLoopbackHost(hostname) {
  return ["localhost", "127.0.0.1", "[::1]"].includes(hostname);
}

export function validateSiteUrl(url, allowLoopback) {
  if (url.username || url.password || url.hostname.includes("*")) {
    throw new Error("站点地址不能包含账号、密码或通配符。");
  }
  const local = allowLoopback === true && isLiteralLoopbackHost(url.hostname);
  if (url.protocol !== "https:" && !(local && url.protocol === "http:")) {
    throw new Error("请使用 HTTPS 地址。仅开启本机回环调试后才可使用本机 HTTP 地址。");
  }
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (local) return;
  if (/(^|\.)localhost\.?$/.test(host) ||
      ((host.includes(":") || /^[\d.]+$/.test(host)) && classifyIp(host) !== "public")) {
    throw new Error("出于安全限制，禁止访问未授权的回环地址、内网或保留 IP 地址。");
  }
}
