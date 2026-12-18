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
const clients = [];
let baseUrl, workDir, dataDir, client;

const api = createServer(async (request, response) => {
  const { method, url } = request;
  let body = "";
  request.setEncoding("utf8");
  for await (const chunk of request) body += chunk;
  requests.push({ method, url, body: body ? JSON.parse(body) : undefined });
  response.setHeader("Content-Type", "application/json; charset=utf-8");

  if (method === "POST" && url === "/api/pastes") {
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
  response.statusCode = 404;
  response.end(JSON.stringify({ error: "未找到该分享内容" }));
});

async function connect({ entry = join(root, "src", "server.mjs"), flags = [], site = "" } = {}) {
  const connection = new Client({ name: "md-board-tests", version: "1.0.0" });
  clients.push(connection);
  await connection.connect(new StdioClientTransport({
    command: process.execPath,
    args: [...flags, entry, "--data-dir", dataDir],
    env: { MD_BOARD_BASE_URL: site },
    cwd: dataDir,
  }));
  return connection;
}

beforeAll(async () => {
  await new Promise((resolve, reject) => {
    api.once("error", reject);
    api.listen(0, "127.0.0.1", resolve);
  });
  baseUrl = `http://localhost:${api.address().port}`;
});

beforeEach(async () => {
  workDir = await mkdtemp(join(root, ".md-board-test-"));
  dataDir = join(workDir, "data");
  await mkdir(dataDir);
  requests.length = 0;
  client = await connect();
});

afterEach(async () => {
  await Promise.all(clients.splice(0).map(connection => connection.close()));
  await rm(workDir, { recursive: true, force: true });
});

afterAll(async () => {
  await new Promise(resolve => api.close(resolve));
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
  const state = await success("app_set_base_url", { base_url: `${baseUrl}///` });
  expect(state).toEqual({ baseUrl, history: [] });
}

async function checkFrames(connection, origins) {
  const { resources } = await connection.listResources();
  const { contents } = await connection.readResource({ uri });
  expect(resources.find(item => item.uri === uri)._meta.ui.csp.frameDomains).toEqual(origins);
  expect(contents[0]._meta.ui.csp.frameDomains).toEqual(origins);
  const marker = /name="md-board-frame-origin" content="([^"]*)"/.exec(contents[0].text);
  expect(decodeURIComponent(marker[1])).toBe(origins[0] ?? "");
}

it("runs the two-file release in isolation, reads full links, then persists its first site", async () => {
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
  expect(await success("open_md_board", {}, isolated)).toMatchObject({
    configured: false, baseUrl: "", activeId: null, targetUrl: "", frameDomains: [],
  });
  await checkFrames(isolated, []);
  for (const route of ["s", "raw"]) {
    const result = await call("read_markdown", { url_or_id: `${baseUrl}/${route}/${id}?ref=chat` }, isolated);
    expect(result.isError, result.content[0]?.text).toBeFalsy();
    expect(result.content[0].text.endsWith(content)).toBe(true);
    expect(result.structuredContent).toMatchObject({ baseUrl: "", targetUrl: `${baseUrl}/s/${id}` });
  }
  expect((await persisted()).baseUrl).toBe("");
  await checkFrames(isolated, []);
  const saved = await success("app_set_base_url", { base_url: `${baseUrl}/board///` }, isolated);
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
    expect(result.content[0].text).toContain("完整的分享链接");
    expect(result.content[0].text).toContain("open_md_board");
  }
  const share = await call("share_markdown", { content });
  expect(share.isError).toBe(true);
  expect(share.content[0].text).toContain("MD_BOARD_BASE_URL");
  expect(share.content[0].text).toContain("侧边栏设置");
  expect(requests).toEqual([]);
});

it("resolves saved, environment and unconfigured sites without persisting the fallback", async () => {
  await writeFile(join(dataDir, "state.json"), JSON.stringify({ baseUrl: "file:///bad", history: [] }));
  const invalid = await connect({ site: "http://md.example.com" });
  await checkFrames(invalid, []);
  expect((await success("open_md_board", {}, invalid)).configured).toBe(false);

  const fromEnv = await connect({ site: `${baseUrl}///` });
  await checkFrames(fromEnv, [baseUrl]);
  expect((await success("read_markdown", { url_or_id: id }, fromEnv)).baseUrl).toBe(baseUrl);
  expect((await persisted()).baseUrl).toBe("");
  await success("app_set_base_url", { base_url: `${exampleSite}/notes/` }, fromEnv);
  const restarted = await connect({ site: baseUrl });
  await checkFrames(restarted, [exampleSite]);
  expect((await success("open_md_board", {}, restarted)).baseUrl).toBe(`${exampleSite}/notes`);
});

it("notifies clients and restricts list/read CSP to the exact current origin", async () => {
  let changes = 0;
  client.setNotificationHandler(ResourceListChangedNotificationSchema, () => { changes++; });
  await success("open_md_board", { base_url: `${exampleSite}:8443/md/` });
  await checkFrames(client, [`${exampleSite}:8443`]);
  await success("app_set_base_url", { base_url: "http://127.0.0.1:8000/app" });
  await checkFrames(client, ["http://127.0.0.1:8000"]);
  await success("open_md_board", { base_url: "http://[::1]:8080" });
  await checkFrames(client, ["http://[::1]:8080"]);
  expect(changes).toBe(3);
});

it("keeps a full link on its own site without changing the configured publishing site", async () => {
  const external = await success("open_md_board", { url_or_id: `${exampleSite}/raw/${id}` });
  expect(external).toMatchObject({ targetUrl: `${exampleSite}/s/${id}`, configured: false });
  await success("open_md_board", { base_url: exampleSite });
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
  expect(html).not.toMatch(/<(?:script\b[^>]*\bsrc|link\b[^>]*\bhref)\s*=/i);
});

it("advertises both Antigravity entrypoints, three panel tools and four app-only tools", async () => {
  const { tools } = await client.listTools();
  const byName = Object.fromEntries(tools.map(tool => [tool.name, tool]));
  expect(tools).toHaveLength(7);
  for (const name of ["open_md_board", "share_markdown", "read_markdown"]) {
    expect(byName[name]._meta.ui).toEqual({ resourceUri: uri });
  }
  const open = byName.open_md_board;
  expect(open._meta["com.google.antigravity/ui"].entrypoints).toEqual([
    { type: "aux_pane", title: "Markdown 小黑板", hideFloatingComposer: true },
    { type: "global", title: "Markdown 小黑板" },
  ]);
  expect(open.inputSchema.required ?? []).toEqual([]);
  for (const name of ["app_get_state", "app_set_base_url", "app_fetch_paste", "app_clear_history"]) {
    expect(byName[name]._meta.ui.visibility).toEqual(["app"]);
  }
});

it("launches with {} and offers onboarding without fetching a paste", async () => {
  const result = await call("open_md_board", {});
  expect(result.isError).toBeFalsy();
  expect(result.content[0].text).toContain("连接");
  expect(result.structuredContent).toEqual({
    baseUrl: "", targetUrl: "", activeId: null, configured: false, frameDomains: [], history: [],
  });
  expect(requests).toEqual([]);
});

it("opens share and raw paths, normalizes a saved HTTPS base, and handles homepages", async () => {
  const saved = `${exampleSite}/board`;
  await success("open_md_board", { base_url: `${saved}///` });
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
    id, url, rawUrl, title: metadata.title, model_tag: metadata.model_tag, action: "shared", ts: expect.any(Number),
  }]);
  expect(shared.structuredContent.history).toEqual(state.history);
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
  expect(await success("app_get_state")).toEqual({ baseUrl, history: [] });
});

it("keeps only 30 unique items in recency order and clears persistent history", async () => {
  await useMock();
  const ids = Array.from({ length: 32 }, (_, n) => String(n).padStart(8, "0"));
  for (const url_or_id of ids) await success("open_md_board", { url_or_id });
  const { history } = await success("open_md_board", { url_or_id: ids[8] });
  expect(history.map(item => item.id)).toEqual([ids[8], ...ids.slice(2).reverse().filter(key => key !== ids[8])]);
  expect((await persisted()).history).toEqual(history);
  expect(await success("app_clear_history")).toEqual({ baseUrl, history: [] });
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
