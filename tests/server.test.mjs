import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ResourceListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";

const root = fileURLToPath(new URL("../", import.meta.url));
const uri = "ui://md-board/panel.html";
const mimeType = "text/html;profile=mcp-app";
const exampleSite = "https://md.example.com";
const id = "I4evADb8";
const content = "  # 标题\r\n\r\n```js\nconsole.log('小黑板')  \n```\n\n$E=mc^2$\n\n";
const metadata = { id, title: "测试笔记", model_tag: "Gemini", created_at: "2026-12-18 12:34:56" };
const largeContent = "大".repeat(175000) + "\n";
const requests = [];
const otherRequests = [];
const clients = [];
const fresh = { baseUrl: "", allowedOrigins: [], allowLoopback: false, history: [] };
const readers = ["read_markdown", "app_fetch_paste", "open_md_board"];
let baseUrl, otherUrl, workDir, dataDir, client;

const otherApi = createServer((request, response) => {
  otherRequests.push({ method: request.method, url: request.url });
  response.end(JSON.stringify({ ...metadata, content: "external" }));
});

const api = createServer(async (request, response) => {
  const { method, url } = request;
  let body = "";
  request.setEncoding("utf8");
  for await (const chunk of request) body += chunk;
  requests.push({ method, url, body: body ? JSON.parse(body) : undefined });
  response.setHeader("Content-Type", "application/json; charset=utf-8");

  if (method === "POST" && url === "/api/pastes") {
    if (JSON.parse(body).title === "redirect") {
      return response.writeHead(307, { Location: otherUrl + "/api/pastes" }).end();
    }
    response.statusCode = 201;
    return response.end(JSON.stringify({ ...metadata, url: `/s/${id}` }));
  }
  if (method === "GET" && url === `/api/pastes/${id}`) {
    return response.end(JSON.stringify({ ...metadata, content, views: 7 }));
  }
  if (url === "/api/pastes/abc_123-") {
    response.writeHead(302, { Location: "/redirected" });
    return response.end();
  }
  if (url === "/redirected") {
    return response.end(JSON.stringify({ ...metadata, id: "abc_123-", content: largeContent, views: 1 }));
  }
  if (url === "/api/pastes/redir002") {
    return response.writeHead(302, { Location: otherUrl + "/api/pastes/" + id }).end();
  }
  if (url === "/api/pastes/fixed001" || url === "/api/pastes/chunk001") {
    const json = JSON.stringify({ id: url.slice(-8), content: "大".repeat(350000) });
    if (url.endsWith("fixed001")) response.setHeader("Content-Length", Buffer.byteLength(json));
    else response.write(json.slice(0, 16));
    return response.end(url.endsWith("fixed001") ? json : json.slice(16));
  }
  response.statusCode = 404;
  response.end(JSON.stringify({ error: "未找到该分享内容" }));
});

async function connect({ entry = join(root, "src", "server.mjs"), flags = [], site = "", loopback = "", origins = "" } = {}) {
  const connection = new Client({ name: "md-board-tests", version: "1.1.0" });
  clients.push(connection);
  await connection.connect(new StdioClientTransport({
    command: process.execPath,
    args: [...flags, entry, "--data-dir", dataDir],
    env: { MD_BOARD_BASE_URL: site, MD_BOARD_ALLOW_LOOPBACK: loopback, MD_BOARD_ALLOWED_ORIGINS: origins },
    cwd: dataDir,
  }));
  return connection;
}

beforeAll(async () => {
  await Promise.all([api, otherApi].map(server => new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  })));
  baseUrl = `http://127.0.0.1:${api.address().port}`;
  otherUrl = `http://127.0.0.1:${otherApi.address().port}`;
});

beforeEach(async () => {
  workDir = await mkdtemp(join(root, ".md-board-test-"));
  dataDir = join(workDir, "data");
  await mkdir(dataDir);
  requests.length = 0;
  otherRequests.length = 0;
  client = await connect();
});

afterEach(async () => {
  await Promise.all(clients.splice(0).map(connection => connection.close()));
  await rm(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

afterAll(async () => {
  await Promise.all([api, otherApi].map(server => new Promise(resolve => server.close(resolve))));
});

function call(name, args = {}, connection = client) {
  return connection.callTool({ name, arguments: args });
}

async function success(name, args, connection) {
  const result = await call(name, args, connection);
  expect(result.isError, result.content[0]?.text).toBeFalsy();
  return result.structuredContent;
}

async function persisted() {
  return JSON.parse(await readFile(join(dataDir, "state.json"), "utf8"));
}

async function useMock() {
  const state = await success("app_set_base_url", { base_url: `${baseUrl}///`, allow_loopback: true });
  expect(state).toEqual({ ...fresh, baseUrl, allowLoopback: true });
}

async function denied(name, args, pattern, connection) {
  const result = await call(name, args, connection);
  expect(result.isError, name).toBe(true);
  if (pattern) expect(result.content[0].text).toMatch(pattern);
}

async function checkFrames(connection, origins) {
  const { resources } = await connection.listResources();
  const { contents } = await connection.readResource({ uri });
  expect(resources.find(item => item.uri === uri)._meta.ui.csp.frameDomains).toEqual(origins);
  expect(contents[0]._meta.ui.csp.frameDomains).toEqual(origins);
  const marker = /name="md-board-frame-origin" content="([^"]*)"/.exec(contents[0].text);
  expect(decodeURIComponent(marker[1])).toBe(origins[0] ?? "");
}

it("runs the two-file release in isolation and enforces policy before and after onboarding", async () => {
  const release = join(workDir, "release");
  const dist = join(release, "dist");
  await mkdir(dist, { recursive: true });
  for (const file of ["server.mjs", "panel.html"]) {
    await copyFile(join(root, "dist", file), join(dist, file));
  }
  expect(await readdir(release)).toEqual(["dist"]);
  expect((await readdir(dist)).sort()).toEqual(["panel.html", "server.mjs"]);
  // Also block resolution through the parent workspace's node_modules.
  const flags = [
    process.allowedNodeEnvironmentFlags.has("--permission") ? "--permission" : "--experimental-permission",
    `--allow-fs-read=${workDir}`,
    `--allow-fs-write=${dataDir}`,
  ];
  if (process.allowedNodeEnvironmentFlags.has("--allow-net")) flags.push("--allow-net");
  const isolated = await connect({ entry: join(dist, "server.mjs"), flags });
  expect(isolated.getServerVersion().version).toBe("2.0.0");
  expect(await success("open_md_board", {}, isolated)).toMatchObject({
    configured: false, baseUrl: "", activeId: null, targetUrl: "", frameDomains: [],
  });
  await checkFrames(isolated, []);
  await denied("read_markdown", { url_or_id: `${baseUrl}/s/${id}` }, /回环/, isolated);
  await denied("open_md_board", { base_url: exampleSite }, /base_url/, isolated);
  expect(await readdir(dataDir)).toEqual([]);
  await success("app_set_base_url", { base_url: baseUrl, allow_loopback: true }, isolated);
  await denied("read_markdown", { url_or_id: "redir002" }, /允许列表/, isolated);
  await denied("app_fetch_paste", { url_or_id: "chunk001" }, /1 MiB/, isolated);
  expect(otherRequests).toEqual([]);
  for (const route of ["s", "raw"]) {
    const result = await call("read_markdown", { url_or_id: `${baseUrl}/${route}/${id}?ref=chat` }, isolated);
    expect(result.isError, result.content[0]?.text).toBeFalsy();
    expect(result.content[0].text.endsWith(content)).toBe(true);
    expect(result.structuredContent).toMatchObject({ baseUrl, targetUrl: `${baseUrl}/s/${id}` });
  }
  expect((await persisted()).baseUrl).toBe(baseUrl);
  await checkFrames(isolated, [baseUrl]);
  const saved = await success("app_set_base_url", { base_url: `${baseUrl}/board///`, allow_loopback: true }, isolated);
  expect(saved.baseUrl).toBe(`${baseUrl}/board`);
  expect(await persisted()).toEqual(saved);
  await checkFrames(isolated, [baseUrl]);
  expect(await success("open_md_board", {}, isolated)).toMatchObject({
    configured: true, targetUrl: `${baseUrl}/board/`, frameDomains: [baseUrl],
  });
});

it("offers actionable configuration errors for short IDs and publishing", async () => {
  for (const url_or_id of [id, `/raw/${id}`]) {
    const result = await call("read_markdown", { url_or_id });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("MD_BOARD_BASE_URL");
    expect(result.content[0].text).not.toContain("open_md_board");
  }
  const share = await call("share_markdown", { content });
  expect(share.isError).toBe(true);
  expect(share.content[0].text).toContain("MD_BOARD_BASE_URL");
  expect(share.content[0].text).toContain("侧边栏「设置」");
  expect(requests).toEqual([]);
});

it("resolves saved, environment and unconfigured sites without persisting the fallback", async () => {
  await writeFile(join(dataDir, "state.json"), JSON.stringify({ baseUrl: "file:///bad", history: [] }));
  const invalid = await connect({ site: "http://md.example.com" });
  await checkFrames(invalid, []);
  expect((await success("open_md_board", {}, invalid)).configured).toBe(false);

  const fromEnv = await connect({ site: `${baseUrl}///`, loopback: "YeS" });
  await checkFrames(fromEnv, [baseUrl]);
  expect((await success("read_markdown", { url_or_id: id }, fromEnv)).baseUrl).toBe(baseUrl);
  expect(await persisted()).toMatchObject({ baseUrl: "", allowedOrigins: [], allowLoopback: false });
  await success("app_set_base_url", { base_url: `${exampleSite}/notes/` }, fromEnv);
  const restarted = await connect({ site: baseUrl });
  await checkFrames(restarted, [exampleSite]);
  expect((await success("open_md_board", {}, restarted)).baseUrl).toBe(`${exampleSite}/notes`);
});

it("notifies clients and restricts list/read CSP to the exact current origin", async () => {
  let changes = 0;
  client.setNotificationHandler(ResourceListChangedNotificationSchema, () => { changes++; });
  await success("app_set_base_url", { base_url: `${exampleSite}:8443/md/`, allowed_origins: ["https://other.example.com"] });
  await checkFrames(client, [`${exampleSite}:8443`]);
  await success("app_set_base_url", { base_url: "http://127.0.0.1:8000/app", allow_loopback: true });
  await checkFrames(client, ["http://127.0.0.1:8000"]);
  await success("app_set_base_url", { base_url: "http://[::1]:8080", allow_loopback: true });
  await checkFrames(client, ["http://[::1]:8080"]);
  expect(changes).toBe(3);
});

it("keeps a full link on its own site without changing the configured publishing site", async () => {
  await success("app_set_base_url", { base_url: exampleSite, allowed_origins: [baseUrl], allow_loopback: true });
  const external = await success("open_md_board", { url_or_id: `${exampleSite}/raw/${id}` });
  expect(external).toMatchObject({ targetUrl: `${exampleSite}/s/${id}`, configured: true });
  const url = `${baseUrl}/s/${id}`;
  const read = await success("read_markdown", { url_or_id: url });
  expect(read).toMatchObject({ baseUrl: exampleSite, targetUrl: url });
  expect((await success("app_fetch_paste", { url_or_id: url })).paste.content).toBe(content);
  expect((await persisted()).baseUrl).toBe(exampleSite);
  await checkFrames(client, [exampleSite]);
});

it("lists and reads the self-contained MCP App with its iframe permissions", async () => {
  const { resources } = await client.listResources();
  const { contents } = await client.readResource({ uri });
  for (const resource of [resources.find(entry => entry.uri === uri), contents[0]]) {
    expect(resource).toMatchObject({
      uri, mimeType,
      _meta: { ui: { prefersBorder: false, csp: { frameDomains: [] } } },
    });
  }
  const html = contents[0].text;
  expect(html).toBe(await readFile(join(root, "dist", "panel.html"), "utf8"));
  expect(Buffer.byteLength(html)).toBeLessThan(500_000);
  expect(html).toContain('id="board-frame"');
  expect(html).toContain("连接你的 Markdown 小黑板");
  expect(html).toContain('placeholder="https://md.example.com"');
  expect(html).toContain('<textarea id="allowed-origins" rows="2"');
  for (const input of ["allow-loopback", "site-loopback"]) {
    expect(html).toContain(`<input id="${input}" type="checkbox">`);
  }
  expect(html).not.toMatch(/<(?:script\b[^>]*\bsrc|link\b[^>]*\bhref)\s*=/i);
});

it("advertises both Antigravity entrypoints and preserves the seven original tools", async () => {
  const { tools } = await client.listTools();
  const byName = Object.fromEntries(tools.map(tool => [tool.name, tool]));
  expect(tools).toHaveLength(15);
  for (const name of ["open_md_board", "share_markdown", "read_markdown"]) {
    expect(byName[name]._meta.ui).toEqual({ resourceUri: uri });
  }
  const open = byName.open_md_board;
  expect(open._meta["com.google.antigravity/ui"].entrypoints).toEqual([
    { type: "aux_pane", title: "Markdown 小黑板", hideFloatingComposer: true },
    { type: "global", title: "Markdown 小黑板" },
  ]);
  expect(open.inputSchema.required ?? []).toEqual([]);
  expect(Object.keys(open.inputSchema.properties)).toEqual(["url_or_id"]);
  expect(open.description).not.toContain("base_url");
  expect(Object.keys(byName.app_set_base_url.inputSchema.properties).sort()).toEqual(["allow_loopback", "allowed_origins", "base_url"]);
  for (const name of ["app_get_state", "app_set_base_url", "app_fetch_paste", "app_clear_history"]) {
    expect(byName[name]._meta.ui.visibility).toEqual(["app"]);
  }
});

it("launches with {} and offers onboarding without fetching a paste", async () => {
  const result = await call("open_md_board", {});
  expect(result.isError).toBeFalsy();
  expect(result.content[0].text).toContain("连接");
  expect(result.structuredContent).toEqual({
    ...fresh, targetUrl: "", activeId: null, configured: false, frameDomains: [],
  });
  expect(requests).toEqual([]);
});

it("loads v1.0.0 preferences and history without rewriting the file on read", async () => {
  const old = {
    baseUrl: exampleSite,
    history: [{
      id, title: "旧版笔记", url: `${exampleSite}/s/${id}`, rawUrl: `${exampleSite}/raw/${id}`,
      model_tag: "", action: "shared", ts: 12345,
    }],
  };
  await writeFile(join(dataDir, "state.json"), JSON.stringify(old));
  const restarted = await connect();
  const loaded = { ...fresh, ...old, history: [{ ...old.history[0], type: "paste" }] };
  expect(await success("app_get_state", {}, restarted)).toEqual(loaded);
  expect(await success("open_md_board", {}, restarted)).toMatchObject(loaded);
  expect(await persisted()).toEqual(old);
  await checkFrames(restarted, [exampleSite]);
});

it("prevents model-supplied settings from changing state, CSP or the next publish destination", async () => {
  await useMock();
  const original = await persisted();
  for (const args of [
    { base_url: exampleSite }, { base_url: otherUrl, url_or_id: id },
    { allowed_origins: [otherUrl] }, { allow_loopback: true },
  ]) await denied("open_md_board", args);
  expect(await persisted()).toEqual(original);
  await checkFrames(client, [baseUrl]);
  expect((await success("share_markdown", { content })).targetUrl).toBe(`${baseUrl}/s/${id}`);
  expect(requests.map(request => request.method)).toEqual(["POST"]);
  expect(otherRequests).toEqual([]);
});

it("denies external and loopback paste URLs by default across every entry point", async () => {
  expect(await success("app_get_state")).toEqual(fresh);
  for (const tool of readers) {
    await denied(tool, { url_or_id: `${exampleSite}/s/${id}` }, /MD_BOARD_ALLOWED_ORIGINS/);
    for (const site of [baseUrl, "https://localhost", "https://[::1]", "https://169.254.169.254"]) {
      await denied(tool, { url_or_id: `${site}/raw/${id}` }, /回环|内网/);
    }
  }
  for (const site of [baseUrl, "https://127.0.0.1", "https://test.localhost"]) {
    await denied("app_set_base_url", { base_url: site }, /回环/);
    await denied("app_set_base_url", { base_url: exampleSite, allowed_origins: [site] }, /回环/);
  }
  const disabled = await connect({ site: baseUrl, origins: otherUrl, loopback: "false" });
  expect(await success("app_get_state", {}, disabled)).toEqual(fresh);
  expect(await readdir(dataDir)).toEqual([]);
  expect(requests).toEqual([]);
  expect(otherRequests).toEqual([]);
});

it("matches exact protocols, hostnames, ports and reverse-proxy prefixes", async () => {
  const primary = `${exampleSite}:8443/notes`;
  const extra = `${exampleSite}/public`;
  await success("app_set_base_url", { base_url: primary, allowed_origins: [extra] });
  for (const tool of readers) {
    for (const site of [
      exampleSite, `${exampleSite}/notes`, `${exampleSite}:8443`, `${primary}/extra`, `${primary}2`,
      `${extra}/other`, "https://md.example.com.other.example.com:8443/notes", "http://md.example.com:8443/notes",
    ]) await denied(tool, { url_or_id: `${site}/s/${id}` }, /MD_BOARD_ALLOWED_ORIGINS|HTTPS/);
  }
  expect((await persisted()).history).toEqual([]);
  const opened = await success("open_md_board", { url_or_id: `${extra}/raw/${id}` });
  expect(opened).toMatchObject({ baseUrl: primary, targetUrl: `${extra}/s/${id}` });
  await checkFrames(client, [`${exampleSite}:8443`]);
});

it.each(["saved", "environment"])("allows only the configured loopback port (%s), directly and after 302", async mode => {
  const connection = mode === "saved" ? client : await connect({ site: baseUrl, loopback: "1" });
  if (mode === "saved") await useMock();
  expect(await success("app_get_state", {}, connection)).toEqual({ ...fresh, baseUrl, allowLoopback: true });
  for (const tool of readers) {
    await denied(tool, { url_or_id: `${otherUrl}/s/${id}` }, /MD_BOARD_ALLOWED_ORIGINS/, connection);
    await denied(tool, { url_or_id: `${baseUrl.replace("127.0.0.1", "localhost")}/s/${id}` }, /MD_BOARD_ALLOWED_ORIGINS/, connection);
  }
  for (const tool of ["app_fetch_paste", "read_markdown"]) {
    await denied(tool, { url_or_id: "redir002" }, /允许列表/, connection);
  }
  expect((await success("app_get_state", {}, connection)).history).toEqual([]);
  expect((await success("read_markdown", { url_or_id: id }, connection)).targetUrl).toBe(`${baseUrl}/s/${id}`);
  expect(requests.map(req => req.url)).toEqual(["/api/pastes/redir002", "/api/pastes/redir002", "/api/pastes/" + id]);
  expect(otherRequests).toEqual([]);
});

it.each(["saved", "environment"])("reads a listed second site without moving the publishing target (%s)", async mode => {
  const connection = mode === "saved" ? client : await connect({
    site: baseUrl, loopback: "TrUe", origins: ` ${otherUrl}/, ${baseUrl}\n${otherUrl}\r\nhttps://10.0.0.1,invalid`,
  });
  if (mode === "saved") {
    await success("app_set_base_url", {
      base_url: baseUrl, allow_loopback: true, allowed_origins: [otherUrl + "/", baseUrl, otherUrl],
    });
  }
  const config = { baseUrl, allowLoopback: true, allowedOrigins: [otherUrl] };
  expect(await success("app_get_state", {}, connection)).toEqual({ ...config, history: [] });
  const url_or_id = `${otherUrl}/s/${id}`;
  for (const tool of readers) {
    await denied(tool, { url_or_id: `${exampleSite}/s/${id}` }, /MD_BOARD_ALLOWED_ORIGINS/, connection);
    const result = await success(tool, { url_or_id }, connection);
    if (tool === "app_fetch_paste") expect(result.paste.content).toBe("external");
    else expect(result).toMatchObject({ ...config, targetUrl: url_or_id });
  }
  const shared = await success("share_markdown", { content }, connection);
  expect(shared).toMatchObject({ ...config, targetUrl: `${baseUrl}/s/${id}` });
  expect(otherRequests.map(req => req.method)).toEqual(["GET", "GET"]);
  expect(requests.map(req => req.method)).toEqual(["POST"]);
  await checkFrames(connection, [baseUrl]);
  await success("app_clear_history", {}, connection);
  expect(await persisted()).toEqual(mode === "saved" ? { ...config, history: [] } : fresh);
});

it("unions saved and environment sites without persisting environment values on history writes", async () => {
  const saved = await success("app_set_base_url", { base_url: exampleSite, allowed_origins: ["https://extra.example.com"] });
  const connection = await connect({
    site: otherUrl, loopback: "1", origins: `${baseUrl}\n${exampleSite},https://extra.example.com/`,
  });
  const effective = { ...saved, allowLoopback: true, allowedOrigins: [...saved.allowedOrigins, baseUrl] };
  expect(await success("app_get_state", {}, connection)).toEqual(effective);
  await success("read_markdown", { url_or_id: `${baseUrl}/raw/${id}` }, connection);
  expect(await persisted()).toEqual({ ...saved, history: [expect.objectContaining({ id })] });
  await success("app_clear_history", {}, connection);
  expect(await persisted()).toEqual(saved);
  expect(await success("app_get_state")).toEqual(saved);
});

it("validates the full settings change atomically and revokes access to prior history targets", async () => {
  const config = { base_url: baseUrl, allow_loopback: true, allowed_origins: [otherUrl] };
  await success("app_set_base_url", config);
  const url_or_id = `${otherUrl}/s/${id}`;
  await success("open_md_board", { url_or_id });
  const original = await persisted();
  for (const blocked of ["https://10.0.0.1", "https://[fc00::1]", "https://169.254.169.254", "https://192.168.1.1"]) {
    await denied("app_set_base_url", { ...config, base_url: blocked });
    await denied("app_set_base_url", { ...config, base_url: exampleSite, allowed_origins: [baseUrl, blocked] });
  }
  expect(await persisted()).toEqual(original);
  expect(await readdir(dataDir)).toEqual(["state.json"]);
  await checkFrames(client, [baseUrl]);
  await success("app_set_base_url", { ...config, allowed_origins: [] });
  for (const tool of readers) await denied(tool, { url_or_id }, /MD_BOARD_ALLOWED_ORIGINS/);
  expect(otherRequests).toEqual([]);
});

it("refuses to follow publishing redirects to an explicitly allowed read site", async () => {
  await success("app_set_base_url", { base_url: baseUrl, allow_loopback: true, allowed_origins: [otherUrl] });
  await denied("share_markdown", { content, title: "redirect" }, /发布请求不支持自动重定向/);
  expect(requests).toHaveLength(1);
  expect(otherRequests).toEqual([]);
  expect((await persisted()).history).toEqual([]);
});

it.each(["fixed001", "chunk001"])("rejects oversized JSON (%s) without adding history and recovers", async url_or_id => {
  await useMock();
  for (const tool of ["read_markdown", "app_fetch_paste"]) {
    await denied(tool, { url_or_id }, /响应内容超过 1 MiB/);
  }
  expect((await persisted()).history).toEqual([]);
  expect((await success("app_fetch_paste", { url_or_id: id })).paste.content).toBe(content);
});

it("opens share and raw paths, normalizes a saved HTTPS base, and handles homepages", async () => {
  const saved = `${exampleSite}/board`;
  await success("app_set_base_url", { base_url: `${saved}///` });
  for (const url_or_id of [`/s/${id}`, `/raw/${id}`, `${saved}/s/${id}/?ref=chat#top`, `${saved}/raw/${id}`]) {
    const opened = await success("open_md_board", { url_or_id });
    expect(opened).toMatchObject({ baseUrl: saved, targetUrl: `${saved}/s/${id}`, activeId: id });
    expect(opened.history).toHaveLength(1);
    expect(opened.history[0].action).toBe("viewed");
  }
  for (const url_or_id of ["", "/", `${saved}/`, exampleSite]) {
    expect(await success("open_md_board", { url_or_id })).toMatchObject({
      activeId: null, targetUrl: `${saved}/`,
    });
  }
  expect((await persisted()).baseUrl).toBe(saved);
});

it("sends the exact source once and saves share metadata and both canonical links", async () => {
  await useMock();
  const fields = { content, title: metadata.title, model_tag: metadata.model_tag };
  const shared = await call("share_markdown", fields);
  const url = `${baseUrl}/s/${id}`;
  const rawUrl = `${baseUrl}/raw/${id}`;
  expect(requests).toEqual([{ method: "POST", url: "/api/pastes", body: fields }]);
  expect(shared.content[0].text).toContain(url);
  expect(shared.content[0].text).toContain(rawUrl);
  expect(shared.structuredContent).toMatchObject({
    baseUrl, targetUrl: url, activeId: id, activePaste: { ...metadata, url, rawUrl },
  });
  const state = await persisted();
  expect(state.history).toEqual([{
    id, url, rawUrl, type: "paste", title: metadata.title, model_tag: metadata.model_tag, action: "shared", ts: expect.any(Number),
  }]);
  expect(shared.structuredContent.history, shared.content[0].text).toEqual(state.history);
  expect(await success("app_get_state")).toEqual(state);
});

it("rejects empty and whitespace-only shares before making a request", async () => {
  await useMock();
  for (const value of ["", "   \t\r\n"]) {
    expect((await call("share_markdown", { content: value })).isError).toBe(true);
  }
  expect(requests).toEqual([]);
});

it("reads full links, raw paths and bare IDs with verbatim Markdown", async () => {
  await useMock();
  const inputs = [`${baseUrl}/s/${id}`, id, `${baseUrl}/raw/${id}`, `/raw/${id}`];
  for (const url_or_id of inputs) {
    const read = await call("read_markdown", { url_or_id });
    expect(read.isError).toBeFalsy();
    const url = `${baseUrl}/s/${id}`;
    const text = read.content[0].text;
    expect(text).toContain(metadata.title);
    expect(text).toContain(metadata.model_tag);
    expect(text).toContain(url);
    expect(text.endsWith(content)).toBe(true);
    expect(read.structuredContent).toMatchObject({
      baseUrl, activeId: id, targetUrl: url,
      activePaste: { ...metadata, views: 7, url, rawUrl: `${baseUrl}/raw/${id}` },
    });
    expect(read.structuredContent.activePaste).not.toHaveProperty("content");
  }
  expect(requests.map(request => request.url)).toEqual(inputs.map(() => `/api/pastes/${id}`));
  expect((await persisted()).history).toHaveLength(1);
});

it("follows a redirect and includes a large document only once in CallToolResult", async () => {
  await useMock();
  const read = await call("read_markdown", { url_or_id: "abc_123-" });
  expect(read.content[0].text.endsWith(largeContent)).toBe(true);
  expect(read.structuredContent.activePaste).not.toHaveProperty("content");
  expect(Buffer.byteLength(JSON.stringify(read))).toBeLessThan(1024 * 1024);
  expect(requests.map(request => request.url)).toEqual(["/api/pastes/abc_123-", "/redirected"]);
});

it("fetches a full paste for chat and preserves its metadata on subsequent quick opens", async () => {
  await useMock();
  const fetched = await success("app_fetch_paste", { url_or_id: id });
  expect(fetched.paste).toEqual({
    ...metadata, content, views: 7, url: `${baseUrl}/s/${id}`, rawUrl: `${baseUrl}/raw/${id}`,
  });
  expect(fetched.history).toEqual((await persisted()).history);
  const opened = await success("open_md_board", { url_or_id: id });
  expect(opened.history).toHaveLength(1);
  expect(opened.history[0]).toMatchObject({ title: metadata.title, model_tag: metadata.model_tag, action: "viewed" });
  expect(requests).toHaveLength(1);
});

it("validates site changes, keeps invalid input out of state, and loads settings after restart", async () => {
  await useMock();
  for (const base_url of ["javascript:alert(1)", "file:///secret", "http://md.example.com", "https://user:pass@md.example.com", "https://*.example.com", "https://md.example.com:*", ""]) {
    expect((await call("app_set_base_url", { base_url })).isError).toBe(true);
  }
  expect((await call("open_md_board", { base_url: exampleSite, url_or_id: "bad" })).isError).toBe(true);
  expect((await persisted()).baseUrl).toBe(baseUrl);
  await client.close();
  clients.pop();
  client = await connect();
  expect(await success("app_get_state")).toEqual({ ...fresh, baseUrl, allowLoopback: true });
});

it("keeps only 30 unique items in recency order and clears persistent history", async () => {
  await useMock();
  const ids = Array.from({ length: 32 }, (_, n) => String(n).padStart(8, "0"));
  for (const url_or_id of ids) await success("open_md_board", { url_or_id });
  const { history } = await success("open_md_board", { url_or_id: ids[8] });
  expect(history.map(item => item.id)).toEqual([ids[8], ...ids.slice(2).reverse().filter(key => key !== ids[8])]);
  expect((await persisted()).history).toEqual(history);
  expect(await success("app_clear_history")).toEqual({ ...fresh, baseUrl, allowLoopback: true });
  expect((await persisted()).history).toEqual([]);
  expect(await readdir(dataDir)).toEqual(["state.json"]);
});

it("merges simultaneous updates from two stdio clients sharing a data directory", async () => {
  await useMock();
  const another = await connect();
  const ids = Array.from({ length: 16 }, (_, n) => `note${String(n).padStart(4, "0")}`);
  await Promise.all(ids.map((url_or_id, index) =>
    success("open_md_board", { url_or_id }, index % 2 ? client : another)));
  expect((await persisted()).history.map(item => item.id).sort()).toEqual(ids);
});

it("reports malformed links and service errors without recording failed reads", async () => {
  await useMock();
  for (const url_or_id of ["/", "bad", "javascript:alert(1)", `http://md.example.com/s/${id}`, `${exampleSite}/other/${id}`]) {
    expect((await call("read_markdown", { url_or_id })).isError).toBe(true);
  }
  const missing = await call("app_fetch_paste", { url_or_id: "notFound" });
  expect(missing.isError).toBe(true);
  expect(missing.content[0].text).toContain("未找到该分享内容");
  expect(requests).toHaveLength(1);
  expect((await persisted()).history).toEqual([]);
});
