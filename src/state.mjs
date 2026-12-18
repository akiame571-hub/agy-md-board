import { mkdirSync, readFileSync, renameSync, rmSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { historyEntry, normalizeBaseUrl } from "./targets.mjs";

const HISTORY_LIMIT = 30;

function validBaseUrl(value) {
  if (typeof value !== "string" || !value.trim()) return "";
  try {
    return normalizeBaseUrl(value);
  } catch {
    return "";
  }
}

const environmentUrl = validBaseUrl(process.env.MD_BOARD_BASE_URL);

function resolved(state) {
  return { baseUrl: state.baseUrl || environmentUrl, history: state.history };
}

export function recordPaste(state, paste, action) {
  const { id, url, rawUrl } = paste;
  const previous = state.history.find(item => item.url === url);
  const entry = {
    id, url, rawUrl,
    title: paste.title || previous?.title || id,
    model_tag: paste.model_tag ?? previous?.model_tag ?? "",
    action,
    ts: Date.now(),
  };
  state.history = [entry, ...state.history.filter(item => item.id !== id)].slice(0, HISTORY_LIMIT);
}

export function createStore(directory) {
  mkdirSync(directory, { recursive: true });
  const file = join(directory, "state.json");
  const lock = join(directory, "state.lock");

  function readSaved() {
    let state;
    try {
      state = JSON.parse(readFileSync(file, "utf8"));
    } catch (error) {
      if (error.code === "ENOENT") return { baseUrl: "", history: [] };
      throw new Error(`无法读取小黑板设置：${error.message}`);
    }
    const baseUrl = validBaseUrl(state?.baseUrl);
    const history = [];
    for (const item of Array.isArray(state?.history) ? state.history : []) {
      const parsed = historyEntry.safeParse(item);
      if (!parsed.success || history.some(entry => entry.id === item.id)) continue;
      history.push(parsed.data);
      if (history.length === HISTORY_LIMIT) break;
    }
    return { baseUrl, history };
  }

  // Antigravity can run a separate stdio server for each conversation.
  // Only lock the short read/modify/rename step, never an HTTP request.
  async function update({ change, baseUrl }) {
    const deadline = Date.now() + 5000;
    for (;;) {
      try {
        mkdirSync(lock);
        break;
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
        const info = statSync(lock, { throwIfNoEntry: false });
        if (info && Date.now() - info.mtimeMs > 30000) {
          try {
            rmdirSync(lock);
          } catch (cleanupError) {
            if (cleanupError.code !== "ENOENT") throw cleanupError;
          }
        }
        if (Date.now() > deadline) throw new Error("小黑板设置正忙，请稍后重试。");
        await pause(20);
      }
    }
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      const saved = readSaved();
      if (baseUrl !== undefined) saved.baseUrl = normalizeBaseUrl(baseUrl);
      // A history update must never turn an environment fallback into a saved preference.
      const state = resolved(saved);
      change?.(state);
      saved.history = state.history;
      // Node's permission model disables fsync even for explicitly writable files.
      writeFileSync(temporary, JSON.stringify(saved, null, 2), { flag: "wx", flush: !process.permission });
      renameSync(temporary, file);
      return state;
    } finally {
      rmdirSync(lock);
      rmSync(temporary, { force: true });
    }
  }

  return { read: () => resolved(readSaved()), update };
}
