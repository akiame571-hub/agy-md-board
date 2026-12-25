import { createServer, request as httpRequest } from "node:http";
import https from "node:https";
import { afterEach, describe, expect, it, vi } from "vitest";
import { classifyIp, resolveAndValidateHop, safeFetchJson, MAX_REDIRECTS, MAX_RESPONSE_BYTES } from "../src/net-guard.mjs";
import { normalizeBaseUrl } from "../src/targets.mjs";

const site = "https://md.example.com";
const policy = { baseUrl: site, allowedOrigins: [], allowLoopback: false };
const local = { allowLoopback: true };
const records = (...addresses) => addresses.map(address => ({ address, family: address.includes(":") ? 6 : 4 }));

describe("classifyIp", () => {
  it("recognizes the entire IPv4 loopback range and IPv6 loopback", () => {
    for (const ip of ["127.0.0.0", "127.1.2.3", "127.255.255.255", "::1", "0:0:0:0:0:0:0:1", "::1%lo0"]) {
      expect(classifyIp(ip), ip).toBe("loopback");
    }
  });

  it("blocks private, shared, link-local, documentation, relay, benchmark and reserved IPv4", () => {
    for (const ip of [
      "0.0.0.0", "0.255.255.255", "10.255.255.255", "100.64.0.0", "100.127.255.255",
      "169.254.169.254", "172.16.0.0", "172.31.255.255", "192.0.0.9", "192.0.2.1", "192.88.99.1",
      "192.168.0.1", "198.18.0.1", "198.19.255.255", "198.51.100.7", "203.0.113.255",
      "224.0.0.0", "239.255.255.255", "240.0.0.0", "255.255.255.255",
    ]) expect(classifyIp(ip), ip).toBe("blocked");
  });

  it("rejects IPv6 special-use ranges including NAT64, Teredo, 6to4 and both ORCHID ranges", () => {
    for (const ip of [
      "::", "::2", "::127.0.0.1", "::ffff:0:8.8.8.8", "64:ff9b::8.8.8.8", "64:ff9b:1::1", "100::1",
      "1fff::1", "2001:0:abcd::1", "2001:2::1", "2001:10::", "2001:1f:ffff::1", "2001:20::", "2001:2f::1",
      "2001:DB8::1", "2002:0808:0808::1", "4000::1", "fc00::1", "fdff::2", "fe80::1%eth0",
      "febf::1", "fec0::1", "ff02::1",
    ]) expect(classifyIp(ip), ip).toBe("blocked");
  });

  it("classifies mapped IPv4 in dotted, hexadecimal and expanded IPv6 form", () => {
    for (const [ip, expected] of [
      ["::ffff:127.0.0.1", "loopback"], ["::FFFF:7f00:1", "loopback"], ["0:0:0:0:0:ffff:7fff:ffff", "loopback"],
      ["::ffff:10.0.0.1", "blocked"], ["::ffff:a9fe:a9fe", "blocked"], ["::ffff:100.64.0.1", "blocked"],
      ["::ffff:8.8.8.8", "public"], ["::ffff:808:808", "public"],
    ]) expect(classifyIp(ip), ip).toBe(expected);
  });

  it("allows public unicast and preserves both sides of prefix boundaries", () => {
    for (const ip of [
      "1.1.1.1", "8.8.8.8", "100.63.255.255", "100.128.0.0", "172.15.255.255", "172.32.0.0",
      "192.0.1.1", "198.17.255.255", "198.20.0.0", "223.255.255.255", "2000::1", "2001:2:1::1",
      "2001:30::1", "2001:4860:4860::8888", "2606:4700:4700::1111", "3fff:1:2:3:4:5:6:7",
    ]) expect(classifyIp(ip), ip).toBe("public");
  });

  it("fails closed on malformed addresses", () => {
    for (const ip of [
      null, 123, "", "example.com", "1.2.3", "1.2.3.256", "01.2.3.4", "8.8.8.8 ", "1.2.3.4:80",
      "2001::1::2", "2001:1:2:3:4:5:6", "2001:1:2:3:4:5:6:7:8", "2001:fffff::", "2001:::1",
      "2001:dbx::", "::ffff:008.8.8.8", "2001::1%", "2001::1%lo%lo", "[::1]",
    ]) expect(classifyIp(ip), String(ip)).toBe("blocked");
  });
});

describe("site policy", () => {
  it("normalizes HTTPS sites and rejects ambiguous authorities, credentials and invalid base paths", () => {
    expect(normalizeBaseUrl("HTTPS://MD.Example.com:443/prefix///")).toBe(site + "/prefix");
    for (const input of [
      "http://md.example.com", "https://*.example.com", "https://%2a.example.com", "https://user@md.example.com",
      "https://@md.example.com", site + "/p*th", site + "?", site + "#", site + "\\path", " " + site, site + " ",
      site + "/a b", site + "/a\nb", "https:///md.example.com", "https://md.example.com:65536",
    ]) expect(() => normalizeBaseUrl(input, local), input).toThrow();
  });

  it("requires explicit opt-in and literal loopback hostnames even for HTTPS", () => {
    for (const host of ["localhost", "127.0.0.1", "[::1]"]) {
      for (const protocol of ["http", "https"]) {
        const url = `${protocol}://${host}:3020`;
        expect(() => normalizeBaseUrl(url)).toThrow();
        expect(normalizeBaseUrl(url, local)).toBe(url);
      }
    }
    for (const host of [
      "localhost.", "foo.localhost", "foo.localhost.", "127.1", "127.0.0.2", "2130706433", "0x7f000001",
      "0.0.0.0", "[::]", "[::ffff:127.0.0.1]", "10.0.0.1", "100.64.1.2", "169.254.169.254",
      "192.168.0.1", "[fc00::1]", "[fe80::1]", "[::ffff:192.168.1.1]", "[64:ff9b::1]",
    ]) {
      expect(() => normalizeBaseUrl("https://" + host), host).toThrow();
      expect(() => normalizeBaseUrl("https://" + host, local), host).toThrow();
      expect(() => normalizeBaseUrl("http://" + host, local), host).toThrow();
    }
  });
});

describe("resolveAndValidateHop", () => {
  it("validates every address and returns one exact pin in resolver order", async () => {
    const answers = records("2606:4700:4700::1111", "8.8.8.8");
    const lookup = vi.fn(async () => answers);
    const pin = await resolveAndValidateHop(new URL(site + "/other"), { ...policy, baseUrl: site + "/board" }, lookup);
    expect(pin).toEqual(answers[0]);
    expect(lookup).toHaveBeenCalledWith("md.example.com", { all: true, verbatim: true });
  });

  it("rejects empty, invalid, private and mixed DNS results", async () => {
    for (const addresses of [[], ["bad"], ["10.0.0.1"], ["169.254.169.254"], ["8.8.8.8", "fd00::1"], ["1.1.1.1", "192.168.1.1"]]) {
      await expect(resolveAndValidateHop(new URL(site), policy, async () => records(...addresses))).rejects.toThrow();
    }
  });

  it("blocks DNS rebinding to loopback on ordinary domains even with opt-in", async () => {
    for (const ip of ["127.0.0.1", "::1", "::ffff:127.0.0.1", "::ffff:7f00:1"]) {
      const lookup = async () => records("8.8.8.8", ip);
      await expect(resolveAndValidateHop(new URL(site), { ...policy, ...local }, lookup)).rejects.toThrow(/回环/);
    }
  });

  it("refuses unknown origins, credentials, unsupported protocols and unlisted ports before DNS", async () => {
    const lookup = vi.fn();
    for (const url of ["https://other.example.com", "https://user:pw@md.example.com", "https://*.example.com", "file:///bad", "http://md.example.com"]) {
      await expect(resolveAndValidateHop(new URL(url), policy, lookup)).rejects.toThrow();
    }
    const localhost = new URL("http://localhost:5387");
    await expect(resolveAndValidateHop(localhost, { ...local, baseUrl: "http://localhost:3000" }, lookup)).rejects.toThrow(/允许列表/);
    expect(lookup).not.toHaveBeenCalled();
  });

  it("never permits public DNS records over HTTP, even for localhost", async () => {
    const url = new URL("http://localhost:3000");
    await expect(resolveAndValidateHop(url, { ...local, baseUrl: url.href }, async () => records("8.8.8.8"))).rejects.toThrow(/HTTPS/);
  });

  it("skips DNS for literals, enforces loopback opt-in and always denies reserved IPs", async () => {
    const lookup = vi.fn();
    for (const host of ["127.0.0.1", "[::1]"]) {
      const url = new URL("https://" + host);
      await expect(resolveAndValidateHop(url, { baseUrl: url.href }, lookup)).rejects.toThrow();
      expect(await resolveAndValidateHop(url, { ...local, baseUrl: url.href }, lookup)).toEqual(records(host.replace(/[\[\]]/g, ""))[0]);
    }
    for (const host of ["10.0.0.1", "[fd00::1]", "[::ffff:a9fe:a9fe]"]) {
      const url = new URL("https://" + host);
      await expect(resolveAndValidateHop(url, { ...local, baseUrl: url.href }, lookup)).rejects.toThrow();
    }
    expect(lookup).not.toHaveBeenCalled();
  });
});

const servers = [];
async function listen(handler) {
  const server = createServer(handler);
  servers.push(server);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return "http://127.0.0.1:" + server.address().port;
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(servers.splice(0).map(server => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  })));
});

function get(url, options = {}) {
  return safeFetchJson(url, { policy: { baseUrl: url, ...local }, ...options });
}

describe("safeFetchJson", () => {
  it("sets Host, SNI and both lookup callback forms to the validated address without socket reuse", async () => {
    const lookup = vi.fn(async () => records("8.8.8.8"));
    const request = vi.spyOn(https, "request").mockImplementation((url, options) => {
      expect(url.hostname).toBe("md.example.com");
      expect(options.servername).toBe(url.hostname);
      expect(options.agent).toBe(false);
      const callback = vi.fn();
      options.lookup(url.hostname, { all: true }, callback);
      expect(callback).toHaveBeenCalledWith(null, records("8.8.8.8"));
      options.lookup(url.hostname, {}, callback);
      expect(callback).toHaveBeenCalledWith(null, "8.8.8.8", 4);
      throw new Error("pin verified");
    });
    await expect(safeFetchJson(site, { policy, lookupFn: lookup })).rejects.toThrow("pin verified");
    expect(request).toHaveBeenCalledOnce();
    expect(lookup).toHaveBeenCalledOnce();
  });

  it.each([301, 302, 303, 307, 308])("follows an allowed %i manually, repeating DNS and dropping the redirect body", async status => {
    const paths = [];
    const origin = await listen((req, res) => {
      paths.push(req.url);
      if (req.url === "/ok") return res.end(JSON.stringify(req.headers));
      res.writeHead(status, { Location: "./ok" });
      res.write("unfinished redirect");
    });
    const url = origin.replace("127.0.0.1", "localhost");
    const lookup = vi.fn(async () => records("127.0.0.1"));
    const result = await get(url, { lookupFn: lookup });
    expect(result).toMatchObject({
      status: 200, statusText: "OK",
      data: { host: new URL(url).host, accept: "application/json", "accept-encoding": "identity" },
    });
    expect(paths).toEqual(["/", "/ok"]);
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  it("rejects a redirect to an unlisted external origin before DNS", async () => {
    const lookupFn = vi.fn();
    const url = await listen((req, res) => res.writeHead(302, { Location: site }).end());
    await expect(get(url, { lookupFn })).rejects.toThrow(/允许列表/);
    expect(lookupFn).not.toHaveBeenCalled();
  });

  it("permits an HTTPS downgrade only to an opted-in, explicitly listed loopback origin", async () => {
    const destination = vi.fn((req, res) => res.end("true"));
    const loopback = await listen(destination);
    let location = "http://other.example.com";
    const redirect = await listen((req, res) => res.writeHead(302, { Location: location }).end());
    // Serve the first hop locally while retaining the HTTPS URL for redirect decisions.
    vi.spyOn(https, "request").mockImplementation((_url, options, callback) => httpRequest(redirect, options, callback));
    const fetchRedirect = (allowLoopback, allowedOrigins) => safeFetchJson(site, {
      policy: { baseUrl: site, allowLoopback, allowedOrigins },
      lookupFn: async () => records("8.8.8.8"),
    });
    await expect(fetchRedirect(true, [location])).rejects.toThrow(/HTTPS/);
    location = loopback;
    await expect(fetchRedirect(false, [loopback])).rejects.toThrow(/HTTPS/);
    await expect(fetchRedirect(true, [])).rejects.toThrow(/允许列表/);
    expect(destination).not.toHaveBeenCalled();
    expect((await fetchRedirect(true, [loopback])).data).toBe(true);
    expect(destination).toHaveBeenCalledOnce();
  });

  it("blocks a different loopback port and allows it only after explicit listing", async () => {
    const hit = vi.fn((req, res) => res.end("true"));
    const other = await listen(hit);
    const baseUrl = await listen((req, res) => res.writeHead(302, { Location: other }).end());
    await expect(get(baseUrl)).rejects.toThrow(/允许列表/);
    expect(hit).not.toHaveBeenCalled();
    const result = await get(baseUrl, { policy: { ...local, baseUrl, allowedOrigins: [other] } });
    expect(result.data).toBe(true);
    expect(hit).toHaveBeenCalledOnce();
  });

  it("revalidates a changed DNS answer before a same-origin redirect", async () => {
    const origin = await listen((req, res) => res.writeHead(302, { Location: "/next" }).end());
    const lookupFn = vi.fn().mockResolvedValueOnce(records("127.0.0.1")).mockResolvedValueOnce(records("10.0.0.1"));
    await expect(get(origin.replace("127.0.0.1", "localhost"), { lookupFn })).rejects.toThrow(/内网/);
    expect(lookupFn).toHaveBeenCalledTimes(2);
  });

  it("rejects a listed redirect destination resolving to a private IP", async () => {
    const baseUrl = await listen((req, res) => res.writeHead(302, { Location: site }).end());
    const lookupFn = vi.fn(async () => records("169.254.169.254"));
    await expect(get(baseUrl, { policy: { ...local, baseUrl, allowedOrigins: [site] }, lookupFn })).rejects.toThrow(/内网/);
    expect(lookupFn).toHaveBeenCalledOnce();
  });

  it("follows at most three redirects and rejects missing Location", async () => {
    const paths = [];
    const url = await listen((req, res) => {
      paths.push(req.url);
      if (req.url === "/empty") return res.writeHead(302).end();
      if (req.url === "/0") return res.end("true");
      res.writeHead(302, { Location: "/" + (Number(req.url.slice(1)) - 1) }).end();
    });
    expect(MAX_REDIRECTS).toBe(3);
    expect((await get(url + "/3")).data).toBe(true);
    await expect(get(url + "/4")).rejects.toThrow(/次数/);
    expect(paths).toEqual(["/3", "/2", "/1", "/0", "/4", "/3", "/2", "/1"]);
    await expect(get(url + "/empty")).rejects.toThrow(/Location/);
  });

  it("sets JSON byte length and never replays a POST even on the same origin", async () => {
    const body = JSON.stringify({ text: "原文" });
    const requests = [];
    const url = await listen((req, res) => {
      requests.push({ method: req.method, headers: req.headers });
      res.writeHead(307, { Location: "/copy" }).end();
    });
    await expect(get(url, { method: "POST", body })).rejects.toThrow(/发布请求不支持自动重定向/);
    expect(requests).toMatchObject([{ method: "POST", headers: {
      "content-type": "application/json", "content-length": String(Buffer.byteLength(body)),
    } }]);
  });

  it.each(["content-length", "chunked"])("destroys an unfinished oversized %s response immediately", async mode => {
    expect(MAX_RESPONSE_BYTES).toBe(1024 * 1024);
    const closed = Promise.withResolvers();
    const url = await listen((req, res) => {
      res.once("close", closed.resolve);
      if (mode === "content-length") {
        res.writeHead(200, { "Content-Length": MAX_RESPONSE_BYTES + 1 });
        res.flushHeaders();
      } else {
        res.write(Buffer.alloc(MAX_RESPONSE_BYTES));
        res.write("!");
      }
    });
    await expect(get(url)).rejects.toThrow("响应内容超过 1 MiB 大小限制，已中止读取。");
    await closed.promise;
  });

  it("accepts the exact byte limit and returns null for invalid JSON, retaining HTTP errors", async () => {
    const url = await listen((req, res) => {
      if (req.url === "/error") return res.writeHead(502).end("<html>");
      res.end("true" + " ".repeat(MAX_RESPONSE_BYTES - 4));
    });
    expect((await get(url)).data).toBe(true);
    expect(await get(url + "/error")).toEqual({ status: 502, statusText: "Bad Gateway", data: null });
  });

  it("aborts pending DNS and never opens a socket after cancellation", async () => {
    const controller = new AbortController();
    const lookup = Promise.withResolvers();
    const request = vi.spyOn(https, "request");
    const result = safeFetchJson(site, { policy, signal: controller.signal, lookupFn: () => lookup.promise });
    controller.abort(new Error("cancelled"));
    await expect(result).rejects.toThrow("cancelled");
    lookup.resolve(records("8.8.8.8"));
    await new Promise(resolve => setImmediate(resolve));
    expect(request).not.toHaveBeenCalled();
  });

  it("closes a streaming socket on caller abort and times out a stalled response", async () => {
    const started = Promise.withResolvers();
    const closed = Promise.withResolvers();
    const url = await listen((req, res) => {
      res.once("close", closed.resolve);
      res.write("{");
      started.resolve();
    });
    const controller = new AbortController();
    const result = get(url, { signal: controller.signal });
    await started.promise;
    controller.abort(new Error("cancelled"));
    await expect(result).rejects.toThrow("cancelled");
    await closed.promise;
    await expect(get(url, { timeoutMs: 100 })).rejects.toMatchObject({ name: "TimeoutError" });
  });
});
