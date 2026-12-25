import { createJsonFile } from "./json-file.mjs";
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

export function recordHistory(state, item, action) {
  const { id, url } = item;
  const previous = state.history.find(entry => entry.url === url);
  const entry = {
    id, url, rawUrl: item.rawUrl ?? "",
    type: action === "room" ? "room" : "paste",
    title: item.title || previous?.title || id,
    model_tag: item.model_tag ?? previous?.model_tag ?? "",
    action,
    ts: Date.now(),
  };
  state.history = [entry, ...state.history.filter(entry => entry.url !== url)].slice(0, HISTORY_LIMIT);
}

function readSaved(state) {
  // Preserve saved loopback preferences while disabled. Only resolved() enables access.
  const baseUrl = validBaseUrl(state?.baseUrl, true);
  const sites = Array.isArray(state?.allowedOrigins) ? state.allowedOrigins : [];
  const allowedOrigins = extraSites(sites.map(site => validBaseUrl(site, true)), baseUrl);
  const allowLoopback = state?.allowLoopback === true;
  const history = [];
  for (const item of Array.isArray(state?.history) ? state.history : []) {
    const parsed = historyEntry.safeParse(item);
    if (!parsed.success || history.some(entry => entry.url === item.url)) continue;
    history.push(parsed.data);
    if (history.length === HISTORY_LIMIT) break;
  }
  return { baseUrl, allowedOrigins, allowLoopback, history };
}

export function createStore(directory) {
  const file = createJsonFile(directory, "state");

  async function update({ change, policy }) {
    const saved = await file.update(data => {
      const draft = readSaved(data);
      if (policy) Object.assign(draft, savedPolicy(policy));
      // A history update must never turn an environment fallback into a saved preference.
      const state = resolved(draft);
      change?.(state);
      draft.history = state.history;
      return draft;
    });
    return resolved(saved);
  }

  return { read: () => resolved(readSaved(file.read())), update };
}
