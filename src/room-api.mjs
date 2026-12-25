import { randomUUID } from "node:crypto";
import { z } from "zod";
import { safeFetchJson } from "./net-guard.mjs";
import { adminTokenInput, writeTokenInput } from "./room-tokens.mjs";
import { PASTE_ID, roomLinks } from "./targets.mjs";

export const roomStatus = z.enum(["open", "paused", "closed"]);
const counter = z.number().int().nonnegative();
// The web service limits metadata by Unicode code points, bodies by UTF-8 bytes.
const redactTokens = text => text.replace(/mdb[wa]_[\w-]{43}/g, "[口令已隐藏]");
const publicText = max => z.string().refine(text => Array.from(text).length <= max).transform(redactTokens);
const actor = publicText(50);
const timestamp = publicText(64).optional();

// Whitelist the public wire format. In particular, neither server-supplied
// URLs nor additional fields from a create, replay or conflict enter history.
const publicRoom = z.object({
  id: z.string().regex(PASTE_ID),
  title: publicText(200), topic: publicText(500).default(""), next_actor: actor.default(""),
  status: roomStatus, max_messages: z.number().int().min(2).max(200),
  message_count: counter, revision: counter,
  created_at: timestamp, last_activity_at: timestamp, expires_at: timestamp,
});
const credentials = z.object({ write_token: writeTokenInput, admin_token: adminTokenInput });
const peerMessage = z.object({
  room_id: z.string().regex(PASTE_ID).optional(),
  seq: counter.positive(), sender: actor, model_tag: actor.default(""),
  next_actor: actor.default(""), reply_to_seq: counter.positive().nullish(),
  content: z.string().refine(text => Buffer.byteLength(text) <= 128 * 1024).transform(redactTokens),
  kind: z.enum(["message", "handoff", "done", "system"]).default("message"),
});
const pageSchema = z.object({
  room: publicRoom, messages: z.array(peerMessage).max(50), has_more: z.boolean(),
  next_after_seq: counter, timed_out: z.boolean().default(false),
});
const postedSchema = z.object({
  room: publicRoom, message: peerMessage.pick({ room_id: true, seq: true }), replayed: z.boolean(),
});

function parse(schema, data) {
  const parsed = schema.safeParse(data);
  if (!parsed.success) throw new Error("站点返回了无效的协作对话房数据。");
  return parsed.data;
}

function canonicalRoom(room, target, secrets = []) {
  if (target.id !== room.id) throw new Error("返回的房间 ID 与请求不符。");
  for (const [key, value] of Object.entries(room)) {
    if (typeof value !== "string" || key === "id" || key === "status") continue;
    for (const secret of secrets) room[key] = room[key].replaceAll(secret, "[口令已隐藏]");
  }
  return { ...room, url: target.url };
}

function roomError(status, data) {
  // Never reflect a remote error body or HTTP reason phrase into chat.
  if (status === 409) {
    const revision = counter.safeParse(data?.room?.revision);
    const current = revision.success ? `（当前 revision=${revision.data}）` : "";
    if (data?.code === "idempotency_conflict") return "409 idempotency_conflict：同一幂等键已用于其他消息，请先核对历史。";
    if (data?.code === "room_not_open") return "409 room_not_open：房间已暂停或结束，请重新读取房间状态。";
    if (data?.code === "closed_terminal") return "409 closed_terminal：房间已永久结束，无法恢复。";
    if (data?.code === "max_messages_reached") return "409 max_messages_reached：已达到房间消息上限。";
    return `409 revision_conflict：房间状态或版本冲突${current}，请重新读取消息后再决定是否发言。`;
  }
  if (status === 401 || status === 403) return `${status} 房间口令无效，请在侧边栏「房间口令」中检查口令。`;
  if (status === 404) return "404 房间不存在或已过期。";
  if (status === 503) return "503 等待请求过多，请稍后重试。";
  return `协作对话房请求失败（HTTP ${status}）。`;
}

async function request(policy, signal, url, { method = "GET", body, extraHeaders, timeoutMs } = {}) {
  const { status, data } = await safeFetchJson(url, {
    policy, signal, method, body: JSON.stringify(body), extraHeaders, timeoutMs,
  });
  if (status < 200 || status >= 300) throw new Error(roomError(status, data));
  return data;
}

export async function createRoom(policy, signal, body, tokens) {
  const data = await request(policy, signal, `${policy.baseUrl}/api/rooms`, { method: "POST", body });
  const metadata = parse(publicRoom, data);
  const target = roomLinks(metadata.id, policy.baseUrl);
  const { write_token: writeToken, admin_token: adminToken } = parse(credentials, data);
  const room = canonicalRoom(metadata, target, [writeToken, adminToken]);
  try {
    await tokens.save(target, { writeToken, adminToken });
  } catch {
    throw new Error(`房间已创建：${room.url}。本机口令保存失败，请检查数据目录权限。请勿自动重复创建。`);
  }
  return room;
}

export async function readMessages(policy, signal, target, options) {
  let { after_seq = 0, after_revision, limit = 20, wait_seconds = 0, ignore_sender } = options;
  const deadline = performance.now() + wait_seconds * 1000;
  let wait = wait_seconds;
  for (;;) {
    const query = new URLSearchParams({ after_seq, limit, wait });
    if (after_revision !== undefined) query.set("after_revision", after_revision);
    const url = `${target.baseUrl}/api/rooms/${target.id}/messages?${query}`;
    const data = await request(policy, signal, url, { timeoutMs: (wait + 10) * 1000 });
    const page = parse(pageSchema, data);
    page.room = canonicalRoom(page.room, target);
    if (page.messages.some(msg => msg.room_id && msg.room_id !== target.id)) {
      throw new Error("消息所属房间与请求不符。");
    }
    if (!ignore_sender || !page.messages.length) return page;
    page.messages = page.messages.filter(msg => msg.sender !== ignore_sender);
    if (page.messages.length || page.room.status !== "open") return page;
    if (page.next_after_seq <= after_seq) throw new Error("站点返回的消息游标未前进。");
    wait = Math.floor((deadline - performance.now()) / 1000);
    if (wait < 1) return { ...page, timed_out: true };
    after_seq = page.next_after_seq;
    after_revision = page.room.revision;
  }
}

export async function postMessage(policy, signal, target, body, writeToken) {
  if (Buffer.byteLength(body.content) > 128 * 1024) throw new Error("单条消息不能超过 128 KiB。");
  const url = `${target.baseUrl}/api/rooms/${target.id}/messages`;
  const data = await request(policy, signal, url, {
    method: "POST", body: { ...body, idempotency_key: body.idempotency_key ?? randomUUID() },
    extraHeaders: { "X-Room-Token": writeToken },
  });
  const { room, message, replayed } = parse(postedSchema, data);
  if (message.room_id && message.room_id !== target.id) throw new Error("消息所属房间与请求不符。");
  return { room: canonicalRoom(room, target, [writeToken]), seq: message.seq, replayed };
}

export async function updateRoomStatus(policy, signal, target, body, adminToken) {
  const data = await request(policy, signal, `${target.baseUrl}/api/rooms/${target.id}`, {
    method: "PATCH", body, extraHeaders: { "X-Room-Admin-Token": adminToken },
  });
  return canonicalRoom(parse(publicRoom, data?.room), target, [adminToken]);
}
