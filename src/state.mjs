import { mkdirSync, readFileSync, renameSync, rmSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { historyEntry, normalizeBaseUrl } from "./targets.mjs";

const HISTORY_LIMIT = 30;

function validBaseUrl(value, allowLoopback) {
  if (typeof value !== "string" || !value) return "";
  try {
    return normalizeBaseUrl(value, { allowLoopback });
  } catch {
    return "";
  }
}

const envAllowLoopback = /^(1|true|yes)$/i.test(process.env.MD_BOARD_ALLOW_LOOPBACK?.trim() ?? "");
const envSites = (process.env.MD_BOARD_ALLOWED_ORIGINS ?? "").split(/[,\r\n]/).map(site => site.trim());

function extraSites(sites, baseUrl) {
  return [...new Set(sites.filter(site => site && site !== baseUrl))];
}

function resolved(state) {
  const allowLoopback = state.allowLoopback || envAllowLoopback;
  const baseUrl = validBaseUrl(state.baseUrl, allowLoopback) ||
    validBaseUrl(process.env.MD_BOARD_BASE_URL, allowLoopback);
  const sites = [...state.allowedOrigins, ...envSites].map(site => validBaseUrl(site, allowLoopback));
  return { baseUrl, allowedOrigins: extraSites(sites, baseUrl), allowLoopback, history: state.history };
}

function savedPolicy({ baseUrl, allowedOrigins = [], allowLoopback = false }) {
  const options = { allowLoopback: allowLoopback || envAllowLoopback };
  const primary = normalizeBaseUrl(baseUrl, options);
  const sites = allowedOrigins.map(site => normalizeBaseUrl(site, options));
  return { baseUrl: primary, allowedOrigins: extraSites(sites, primary), allowLoopback };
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

  async function releaseLock() {
    // Windows file watchers can briefly hold a handle after the atomic rename.
    for (let attempt = 0; ; attempt++) {
      try {
        rmdirSync(lock);
        return;
      } catch (error) {
        if (attempt >= 5 || !["EBUSY", "EPERM", "EACCES"].includes(error.code)) throw error;
        await pause(20 * (attempt + 1));
      }
    }
  }

  function readSaved() {
    let state;
    try {
      state = JSON.parse(readFileSync(file, "utf8"));
    } catch (error) {
      if (error.code === "ENOENT") return { baseUrl: "", allowedOrigins: [], allowLoopback: false, history: [] };
      throw new Error(`无法读取小黑板设置：${error.message}`);
    }
    // Preserve saved loopback preferences while disabled. Only resolved() enables access.
    const baseUrl = validBaseUrl(state?.baseUrl, true);
    const sites = Array.isArray(state?.allowedOrigins) ? state.allowedOrigins : [];
    const allowedOrigins = extraSites(sites.map(site => validBaseUrl(site, true)), baseUrl);
    const allowLoopback = state?.allowLoopback === true;
    const history = [];
    for (const item of Array.isArray(state?.history) ? state.history : []) {
      const parsed = historyEntry.safeParse(item);
      if (!parsed.success || history.some(entry => entry.id === item.id)) continue;
      history.push(parsed.data);
      if (history.length === HISTORY_LIMIT) break;
    }
    return { baseUrl, allowedOrigins, allowLoopback, history };
  }

  // Antigravity can run a separate stdio server for each conversation.
  // Only lock the short read/modify/rename step, never an HTTP request.
  async function update({ change, policy }) {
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
      if (policy) Object.assign(saved, savedPolicy(policy));
      // A history update must never turn an environment fallback into a saved preference.
      const state = resolved(saved);
      change?.(state);
      saved.history = state.history;
      // Node's permission model disables fsync even for explicitly writable files.
      writeFileSync(temporary, JSON.stringify(saved, null, 2), { flag: "wx", flush: !process.permission });
      renameSync(temporary, file);
      return state;
    } catch (error) {
      rmSync(temporary, { force: true });
      throw error;
    } finally {
      await releaseLock();
    }
  }

  return { read: () => resolved(readSaved()), update };
}
