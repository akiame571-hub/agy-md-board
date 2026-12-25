import { z } from "zod";
import { createJsonFile } from "./json-file.mjs";
import { normalizeBaseUrl, PASTE_ID } from "./targets.mjs";

const LIMIT = 100;
const token = z.string().trim().min(1).max(512).regex(/^[\x21-\x7e]+$/, "口令格式无效。");
export const writeTokenInput = token.refine(value => !value.startsWith("mdba_"), "请将管理口令填入管理口令栏。");
export const adminTokenInput = token.refine(value => !value.startsWith("mdbw_"), "请将发言口令填入发言口令栏。");

const entry = z.object({
  writeToken: writeTokenInput.optional(),
  adminToken: adminTokenInput.optional(),
  updatedAt: z.number().int().nonnegative(),
});

function keyOf({ baseUrl, id }) {
  // Site access is checked by parseRoomTarget before reaching this store.
  if (!PASTE_ID.test(id) || normalizeBaseUrl(baseUrl, { allowLoopback: true }) !== baseUrl) {
    throw new Error("房间地址无效。");
  }
  return `${baseUrl}#${id}`;
}

function entries(data = {}) {
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("本机房间口令文件损坏。");
  const records = new Map();
  for (const [key, value] of Object.entries(data)) {
    const [baseUrl, id] = key.split("#");
    const parsed = entry.safeParse(value);
    if (!parsed.success || keyOf({ baseUrl, id }) !== key) throw new Error("本机房间口令文件损坏。");
    records.set(key, parsed.data);
  }
  return records;
}

export function createRoomTokenStore(directory) {
  const file = createJsonFile(directory, "room-tokens");

  // A read also moves the entry to the newest position. Keep this in the
  // same lock as writes so a concurrent delete cannot resurrect a credential.
  async function access(target, operation, tokens) {
    const key = keyOf(target);
    let selected;
    await file.update(data => {
      const records = entries(data);
      const previous = records.get(key);
      if (!previous && !tokens) return;
      records.delete(key);
      if (operation !== "delete") {
        selected = entry.parse({ ...previous, ...tokens, updatedAt: Date.now() });
        records.set(key, selected);
      }
      return Object.fromEntries([...records].slice(-LIMIT));
    });
    return selected;
  }

  return {
    save: (target, tokens) => access(target, "save", tokens),
    remove: target => access(target, "delete"),
    invite: target => access(target, "read"),
    async forPosting(target) {
      const saved = await access(target, "read");
      return saved?.writeToken;
    },
  };
}
