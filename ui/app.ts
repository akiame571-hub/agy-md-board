import { App, applyDocumentTheme, applyHostStyleVariables, type McpUiHostContext } from "@modelcontextprotocol/ext-apps";
import { z } from "zod";
import { historyEntry, normalizeBaseUrl, parseBoardTarget, parseRoomTarget, PASTE_ID } from "../src/targets.mjs";

const app = new App({ name: "md-board", version: "2.0.0" }, {}, { autoResize: false });
const stateSchema = z.object({
  baseUrl: z.string(),
  allowedOrigins: z.array(z.string()).default([]),
  allowLoopback: z.boolean().default(false),
  history: z.array(historyEntry),
});
const panelSchema = stateSchema.extend({
  activeId: z.string().regex(PASTE_ID).nullable(),
  targetUrl: z.string(),
});
const fetchSchema = z.object({
  paste: historyEntry.pick({ id: true, title: true, model_tag: true, url: true }).extend({ content: z.string() }),
  history: z.array(historyEntry),
});
const statusSchema = z.object({ isError: z.boolean().optional() }).passthrough();
const inviteSchema = z.object({
  roomUrl: z.string(), hasWriteToken: z.boolean(), hasAdminToken: z.boolean(), writeToken: z.string().optional(),
});
const roomSchema = z.object({
  url: z.string(), revision: z.number().int(), status: z.enum(["open", "paused", "closed"]),
});

function byId<T extends HTMLElement = HTMLButtonElement>(id: string) {
  return document.getElementById(id) as T;
}

const frame = byId<HTMLIFrameElement>("board-frame");
const target = byId<HTMLInputElement>("target");
const baseInput = byId<HTMLInputElement>("base-url");
const originsInput = byId<HTMLTextAreaElement>("allowed-origins");
const loopbackInput = byId<HTMLInputElement>("allow-loopback");
const siteInput = byId<HTMLInputElement>("site-url");
const siteLoopback = byId<HTMLInputElement>("site-loopback");
const historyPanel = byId<HTMLElement>("history-panel");
const settingsPanel = byId<HTMLFormElement>("settings-panel");
const tokenPanel = byId<HTMLElement>("token-panel");
const joinRoom = byId<HTMLFormElement>("join-room");
const roomInput = byId<HTMLInputElement>("room-input");
const writeInput = byId<HTMLInputElement>("write-token");
const adminInput = byId<HTMLInputElement>("admin-token");
const attach = byId("attach");
const send = byId("send");
// The host's frame policy lasts for the lifetime of this document.
const originMeta = document.querySelector<HTMLMetaElement>('meta[name="md-board-frame-origin"]');
const allowedFrameOrigin = decodeURIComponent(originMeta?.content ?? "");
let state = stateSchema.parse({ baseUrl: "", history: [] });
let activeId: string | null = null;
let isRoom = false;
let currentUrl = "";
let toastTimer: number;
let navigation = 0;

function toast(text: string) {
  const status = byId<HTMLElement>("toast");
  status.textContent = text;
  status.hidden = false;
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => { status.hidden = true; }, 3000);
}

function showError(error: unknown) {
  toast(error instanceof Error ? error.message : "操作失败，请重试。");
}

async function callTool(name: string, args: Record<string, unknown> = {}) {
  const result = await app.callServerTool({ name, arguments: args });
  if (result.isError) {
    const message = result.content.find(block => block.type === "text");
    throw new Error(message?.text || "小黑板请求失败，请重试。");
  }
  return result.structuredContent;
}

async function openBrowser(url: string) {
  const item = parseBoardTarget(url, state);
  if (!url || url !== (item?.url ?? homeUrl())) throw new Error("请检查链接或站点设置。");
  try {
    const response = await app.request({
      // @ts-expect-error Antigravity extends the standard MCP Apps request methods.
      method: "com.google.antigravity/toggle-aux-pane",
      params: { tabType: "browserView", uri: url },
    }, statusSchema);
    if (!response.isError) return;
  } catch (error) {
    if ((error as { code?: number }).code !== -32601) throw error;
  }
  const opened = await app.openLink({ url });
  if (opened.isError) throw new Error("无法打开浏览器，请复制链接后重试。");
}

function updateActions() {
  const hostCapabilities = app.getHostCapabilities();
  byId("browser").hidden = byId("copy").hidden = !currentUrl;
  attach.hidden = isRoom || !activeId || !hostCapabilities?.updateModelContext;
  send.hidden = isRoom || !activeId || !hostCapabilities?.message;
}

function setPopover(name?: "settings" | "history" | "token") {
  tokenSession++;
  tokenPanel.hidden = name !== "token";
  byId("token").setAttribute("aria-expanded", String(!tokenPanel.hidden));
  joinRoom.reset();
  if (!tokenPanel.hidden) openTokens(tokenSession).catch(showError);
  settingsPanel.hidden = name !== "settings";
  historyPanel.hidden = name !== "history";
  byId("settings").setAttribute("aria-expanded", String(!settingsPanel.hidden));
  byId("history").setAttribute("aria-expanded", String(!historyPanel.hidden));
  if (!settingsPanel.hidden) {
    baseInput.value = state.baseUrl;
    originsInput.value = state.allowedOrigins.join("\n");
    loopbackInput.checked = state.allowLoopback;
    baseInput.focus();
    baseInput.select();
  }
  if (!historyPanel.hidden) renderHistory();
}

function navigate(url: string, id: string | null, force = false) {
  navigation++;
  byId<HTMLElement>("toast").hidden = true;
  setPopover();
  activeId = id;
  isRoom = !!id && url.endsWith(`/r/${id}`);
  target.value = isRoom ? url : id ?? "";
  const previousUrl = currentUrl;
  currentUrl = url;
  updateActions();
  const origin = url ? new URL(url).origin : "";
  const savedSite = !!state.baseUrl && origin === new URL(state.baseUrl).origin;
  const embedded = savedSite && origin === allowedFrameOrigin;
  frame.hidden = !embedded;
  byId<HTMLElement>("onboarding").hidden = !!url;
  byId<HTMLElement>("external").hidden = !url || embedded;
  if (embedded) {
    if (force || previousUrl !== url) frame.src = url;
    return;
  }
  frame.removeAttribute("src");
  if (!url) {
    siteLoopback.checked = state.allowLoopback;
    return;
  }
  byId<HTMLElement>("notice").textContent = savedSite ? "站点已保存为" : isRoom ? "此协作房来自其他站点" : "此笔记来自其他站点";
  byId<HTMLElement>("destination").textContent = savedSite ? state.baseUrl : url;
  byId<HTMLElement>("reopen").hidden = !savedSite;
}

function homeUrl(site = state.baseUrl) {
  return site ? `${site}/` : "";
}

function showPanel(data: unknown) {
  const panel = panelSchema.parse(data);
  const site = panel.baseUrl ? normalizeBaseUrl(panel.baseUrl, panel) : "";
  const item = parseBoardTarget(panel.targetUrl, panel);
  if ((item?.id ?? null) !== panel.activeId || panel.targetUrl !== (item?.url ?? homeUrl(site))) {
    throw new Error("小黑板返回了无效的链接。");
  }
  state = panel;
  navigate(panel.targetUrl, panel.activeId);
}

async function jump(input: string) {
  const request = ++navigation;
  const data = await callTool("open_md_board", { url_or_id: input });
  if (request === navigation) showPanel(data);
}

async function copyText(text: string, feedback: string) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const field = document.createElement("textarea");
    field.value = text;
    field.style.cssText = "position:fixed;left:-9999px;top:0";
    document.body.append(field);
    try {
      field.select();
      if (!document.execCommand("copy")) throw new Error("复制失败，请检查剪贴板权限。");
    } finally {
      field.remove();
    }
  }
  toast(feedback);
}

async function shareWithChat(mode: "attach" | "send") {
  if (!activeId || isRoom) return;
  const request = navigation;
  attach.disabled = send.disabled = true;
  try {
    const data = fetchSchema.parse(await callTool("app_fetch_paste", { url_or_id: currentUrl }));
    if (request !== navigation) return;
    const { paste } = data;
    if (paste.url !== currentUrl) throw new Error("站点已更改，请重新打开笔记。");
    state.history = data.history;
    const promptText = `以下是他人分享的参考资料（标题：${paste.title}，来源：${paste.model_tag.trim() || "未标注"}）：
<reference_markdown>
${paste.content}
</reference_markdown>
请阅读以上内容，准备回答我接下来的问题。`;
    if (mode === "attach") {
      const result = await app.updateModelContext({
        content: [{
          type: "text",
          text: promptText,
          _meta: { "com.google.antigravity/ui": { label: `小黑板: ${paste.title}` } },
        }],
      });
      if ("isError" in result && result.isError) throw new Error("注入对话失败，请重试。");
      toast("已附加到当前对话输入框");
    } else {
      const result = await app.sendMessage({ role: "user", content: [{ type: "text", text: promptText }] });
      if (result.isError) throw new Error("发送失败，请重试。");
      toast("已发送给对话");
    }
  } finally {
    attach.disabled = send.disabled = false;
  }
}

const dateFormat = new Intl.DateTimeFormat("zh-CN", {
  month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit",
});

function renderHistory() {
  const { history } = state;
  const list = byId<HTMLUListElement>("entries");
  list.replaceChildren();
  byId("clear").hidden = history.length === 0;
  byId<HTMLElement>("empty").hidden = history.length > 0;
  for (const item of history) {
    const template = byId<HTMLTemplateElement>("history-item");
    const row = template.content.firstElementChild!.cloneNode(true) as HTMLLIElement;
    const visit = row.querySelector<HTMLButtonElement>(".visit")!;
    const browser = row.querySelector<HTMLButtonElement>(".visit-browser")!;
    const model = row.querySelector<HTMLElement>(".model")!;
    const time = row.querySelector("time")!;
    if (item.url === currentUrl) row.setAttribute("aria-current", "page");
    row.querySelector(".note-title")!.textContent = item.title;
    row.querySelector(".action")!.textContent = item.type === "room" ? "协作房" : item.action === "shared" ? "已分享" : "已查看";
    model.textContent = item.model_tag;
    model.hidden = !item.model_tag;
    time.dateTime = new Date(item.ts).toISOString();
    time.textContent = dateFormat.format(item.ts);
    visit.title = `${item.title}\n${item.url}`;
    visit.onclick = () => jump(item.url).catch(showError);
    browser.onclick = () => openBrowser(item.url).catch(showError);
    list.append(row);
  }
}

async function refreshHistory() {
  const request = navigation;
  const latest = stateSchema.parse(await callTool("app_get_state"));
  if (request !== navigation || historyPanel.hidden) return;
  state = latest;
  renderHistory();
}

async function clearHistory() {
  state = stateSchema.parse(await callTool("app_clear_history"));
  renderHistory();
  toast("历史记录已清空");
}

async function saveSettings(input: HTMLInputElement) {
  const onboarding = input === siteInput;
  const allowLoopback = onboarding ? siteLoopback.checked : loopbackInput.checked;
  const value = normalizeBaseUrl(input.value, { allowLoopback });
  const sites = onboarding ? [] : originsInput.value.split(/[,\r\n]/).map(site => site.trim()).filter(Boolean);
  const allowedOrigins = sites.map(site => normalizeBaseUrl(site, { allowLoopback }));
  byId("connect-save").disabled = byId("save").disabled = true;
  try {
    const previous = state;
    state = stateSchema.parse(await callTool("app_set_base_url", {
      base_url: value, allowed_origins: allowedOrigins, allow_loopback: allowLoopback,
    }));
    if (state.baseUrl !== previous.baseUrl || state.allowLoopback !== previous.allowLoopback ||
        state.allowedOrigins.join("\n") !== previous.allowedOrigins.join("\n")) {
      navigate(homeUrl(), null);
    } else {
      setPopover();
    }
    if (new URL(state.baseUrl).origin === allowedFrameOrigin) toast("站点设置已保存");
  } finally {
    byId("connect-save").disabled = byId("save").disabled = false;
  }
}

let tokenSession = 0;
let roomRevision: number | undefined;

function showJoinForm() {
  byId("saved-room").hidden = true;
  joinRoom.hidden = false;
  roomInput.value = isRoom ? currentUrl : "";
  if (isRoom) writeInput.focus();
  else roomInput.focus();
}

async function getInvite(room: string) {
  const invite = inviteSchema.parse(await callTool("app_get_room_invite", { room }));
  if (invite.roomUrl !== room) throw new Error("房间地址已变更，请重新打开。");
  return invite;
}

function showRoomStatus(data: unknown) {
  const { room } = z.object({ room: roomSchema }).parse(data);
  if (room.url !== currentUrl) throw new Error("返回的房间地址不符。");
  roomRevision = room.revision;
  const label = { open: "对话中", paused: "已暂停", closed: "已永久结束" };
  byId("room-status").textContent = `房主管理 · ${label[room.status]}`;
  byId("pause-room").hidden = room.status !== "open";
  byId("resume-room").hidden = room.status !== "paused";
  byId("close-room").hidden = room.status === "closed";
}

async function refreshRoomStatus(session: number) {
  roomRevision = undefined;
  byId("room-status").textContent = "正在读取房间状态…";
  byId("pause-room").hidden = byId("resume-room").hidden = byId("close-room").hidden = true;
  try {
    const data = await callTool("read_room_messages", { room: currentUrl, limit: 1 });
    if (session === tokenSession) showRoomStatus(data);
  } catch (error) {
    if (session !== tokenSession) return;
    byId("room-status").textContent = "无法读取状态，请重新打开口令面板。";
    showError(error);
  }
}

async function openTokens(session: number) {
  byId("saved-room").hidden = byId("token-confirm").hidden = joinRoom.hidden = true;
  if (!isRoom) return showJoinForm();
  const invite = await getInvite(currentUrl);
  if (session !== tokenSession) return;
  if (!invite.hasAdminToken && !invite.hasWriteToken) return showJoinForm();
  byId("saved-room").hidden = false;
  byId("room-address").textContent = invite.roomUrl;
  byId("invite-actions").hidden = !invite.hasWriteToken;
  byId("moderator").hidden = !invite.hasAdminToken;
  if (invite.hasAdminToken) await refreshRoomStatus(session);
}

async function copyInvite(includeLink: boolean) {
  const session = tokenSession;
  const { writeToken, roomUrl } = await getInvite(currentUrl);
  if (session !== tokenSession) return;
  if (!writeToken) throw new Error("请先保存发言口令。");
  const text = includeLink ? `${roomUrl}\n发言口令：${writeToken}` : writeToken;
  await copyText(text, includeLink ? "已复制邀请，请私下发给对方" : "发言口令已复制");
}

async function saveTokens() {
  const session = tokenSession;
  const room = parseRoomTarget(roomInput.value, state).url;
  const write = writeInput.value.trim();
  const admin = adminInput.value.trim();
  if (!write && !admin) throw new Error("请填写发言口令或管理口令。");
  byId("save-token").disabled = true;
  try {
    const saved = inviteSchema.parse(await callTool("app_save_room_token", {
      room, write_token: write || undefined, admin_token: admin || undefined,
    }));
    if (session !== tokenSession) return;
    if (saved.roomUrl !== room) throw new Error("房间地址已变更，请重新打开。");
    setPopover();
    await jump(room);
    toast("房间口令已保存到本机");
  } finally {
    byId("save-token").disabled = false;
  }
}

async function changeStatus(status: "open" | "paused" | "closed") {
  const session = tokenSession;
  if (roomRevision === undefined) return;
  const expected_revision = roomRevision;
  roomRevision = undefined;
  try {
    const data = await callTool("app_update_room_status", { room: currentUrl, status, expected_revision });
    if (session !== tokenSession) return;
    showRoomStatus(data);
    if (!frame.hidden) frame.src = currentUrl;
  } catch (error) {
    if (session !== tokenSession) return;
    await refreshRoomStatus(session);
    showError(error);
  }
}

async function deleteTokens() {
  const session = tokenSession;
  await callTool("app_delete_room_token", { room: currentUrl });
  if (session !== tokenSession) return;
  setPopover();
  toast("本机口令已移除");
}

function confirmAction(remove: boolean) {
  byId("token-confirm").hidden = false;
  byId("confirm-text").textContent = remove
    ? "移除后，需重新输入口令才能发言或管理房间。"
    : "结束后，所有参与者都将无法继续发言，且无法恢复。";
  const accept = byId("accept-confirm");
  accept.textContent = remove ? "确认移除" : "确认永久结束";
  accept.onclick = () => {
    byId("token-confirm").hidden = true;
    (remove ? deleteTokens() : changeStatus("closed")).catch(showError);
  };
  byId("cancel-confirm").focus();
}

byId("token").onclick = () => setPopover(tokenPanel.hidden ? "token" : undefined);
byId("token-dismiss").onclick = () => setPopover();
byId("edit-token").onclick = showJoinForm;
byId("copy-invite").onclick = () => copyInvite(true).catch(showError);
byId("copy-write").onclick = () => copyInvite(false).catch(showError);
byId("pause-room").onclick = () => void changeStatus("paused");
byId("resume-room").onclick = () => void changeStatus("open");
byId("close-room").onclick = () => confirmAction(false);
byId("delete-token").onclick = () => confirmAction(true);
byId("cancel-confirm").onclick = () => { byId("token-confirm").hidden = true; };
roomInput.onpaste = event => {
  const text = event.clipboardData?.getData("text")?.trim() ?? "";
  const invite = /^(\S+)\r?\n发言口令[：:]\s*(\S+)$/.exec(text);
  if (!invite) return;
  event.preventDefault();
  roomInput.value = invite[1];
  writeInput.value = invite[2];
  adminInput.value = "";
  byId("save-token").focus();
};
joinRoom.onsubmit = event => {
  event.preventDefault();
  saveTokens().catch(showError);
};

byId("home").onclick = () => {
  navigate(homeUrl(), null, true);
  if (!state.baseUrl) siteInput.focus();
};
byId<HTMLFormElement>("jump").onsubmit = event => {
  event.preventDefault();
  jump(target.value.trim()).catch(showError);
};
target.onfocus = () => target.select();
byId("browser").onclick = byId("external-open").onclick = () => openBrowser(currentUrl).catch(showError);
attach.onclick = () => shareWithChat("attach").catch(showError);
send.onclick = () => shareWithChat("send").catch(showError);
byId("copy").onclick = () => copyText(currentUrl, "链接已复制").catch(showError);
byId("history").onclick = () => {
  setPopover(historyPanel.hidden ? "history" : undefined);
  if (!historyPanel.hidden) refreshHistory().catch(showError);
};
byId("clear").onclick = () => clearHistory().catch(showError);
byId("settings").onclick = () => setPopover(settingsPanel.hidden ? "settings" : undefined);
byId("cancel").onclick = () => setPopover();
byId<HTMLFormElement>("connect-site").onsubmit = event => {
  event.preventDefault();
  saveSettings(siteInput).catch(showError);
};
settingsPanel.onsubmit = event => {
  event.preventDefault();
  saveSettings(baseInput).catch(showError);
};
document.addEventListener("pointerdown", event => {
  if (!(event.target as Element).closest(".popover, [aria-controls]")) setPopover();
});
window.addEventListener("blur", () => {
  if (document.activeElement === frame) setPopover();
});
document.addEventListener("keydown", event => {
  if (event.key !== "Escape") return;
  if (!settingsPanel.hidden) byId("settings").focus();
  if (!historyPanel.hidden) byId("history").focus();
  if (!tokenPanel.hidden) byId("token").focus();
  setPopover();
});

function syncTheme(context?: Partial<McpUiHostContext>) {
  if (context?.theme) applyDocumentTheme(context.theme);
  if (context?.styles?.variables) applyHostStyleVariables(context.styles.variables);
}

app.ontoolinput = ({ arguments: args }) => {
  if (typeof args?.url_or_id === "string") target.value = args.url_or_id;
};
app.ontoolresult = result => {
  if (result.isError) {
    const message = result.content.find(block => block.type === "text");
    toast(message?.text || "无法打开小黑板。");
    return;
  }
  if (typeof result.structuredContent?.targetUrl === "string") {
    if (!tokenPanel.hidden && currentUrl === result.structuredContent.targetUrl) return;
    try {
      showPanel(result.structuredContent);
    } catch (error) {
      showError(error);
    }
  }
};
app.onhostcontextchanged = syncTheme;

async function start() {
  try {
    await app.connect();
    syncTheme(app.getHostContext());
    updateActions();
    if (navigation) return;
    const initial = stateSchema.parse(await callTool("app_get_state"));
    // A host tool result can arrive while the initial state request is in flight.
    if (navigation) return;
    if (initial.baseUrl) initial.baseUrl = normalizeBaseUrl(initial.baseUrl, initial);
    state = initial;
    navigate(homeUrl(), null);
  } catch (error) {
    if (!navigation) navigate(homeUrl(), null);
    showError(error);
  }
}

void start();
