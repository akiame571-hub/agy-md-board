import { mkdirSync, readFileSync, renameSync, rmSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";

export function createJsonFile(directory, name) {
  mkdirSync(directory, { recursive: true });
  const file = join(directory, name + ".json");
  const lock = join(directory, name + ".lock");

  function read() {
    try {
      return JSON.parse(readFileSync(file, "utf8"));
    } catch (error) {
      if (error.code === "ENOENT") return undefined;
      // JSON parser errors may contain part of a credential.
      throw new Error(`无法读取小黑板的 ${name}.json 文件。`);
    }
  }

  // Windows can mark the just-removed lock directory for deletion until
  // the last handle closes. A new mkdir then reports EPERM instead of EEXIST.
  async function retryBusy(operation) {
    for (let attempt = 0; ; attempt++) {
      try {
        return operation();
      } catch (error) {
        if (attempt >= 5 || !["EBUSY", "EPERM", "EACCES"].includes(error.code)) throw error;
        await pause(20 * (attempt + 1));
      }
    }
  }

  // Antigravity can run a separate stdio server for each conversation.
  // Only lock the short read/modify/rename step, never an HTTP request.
  async function update(change) {
    const deadline = Date.now() + 5000;
    for (;;) {
      try {
        await retryBusy(() => mkdirSync(lock));
        break;
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
        const info = await retryBusy(() => statSync(lock, { throwIfNoEntry: false }));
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
      const saved = change(read());
      if (saved === undefined) return;
      // Node's permission model disables fsync even for explicitly writable files.
      writeFileSync(temporary, JSON.stringify(saved, null, 2), { flag: "wx", mode: 0o600, flush: !process.permission });
      await retryBusy(() => renameSync(temporary, file));
      return saved;
    } catch (error) {
      rmSync(temporary, { force: true });
      throw error;
    } finally {
      await retryBusy(() => rmdirSync(lock));
    }
  }

  return { read, update };
}
