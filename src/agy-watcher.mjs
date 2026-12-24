// Read-only incremental tail watcher for Antigravity Desktop's native session
// transcript.jsonl files. Only runs while Antigravity is attached in plugin
// settings; never writes to Antigravity files and never replays historical turns.

import { openSync, readSync, closeSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { cleanTextForSpeech } from "./text-extractor.mjs";

export function createAntigravityWatcher({ store, engine, pollMs = 900 } = {}) {
  const offsets = new Map(); // filePath -> byte offset
  const remainders = new Map(); // filePath -> partial trailing line
  let timer = null;
  let initialized = false;

  function listTranscriptFiles(brainDir) {
    const files = [];
    let entries;
    try {
      entries = readdirSync(brainDir, { withFileTypes: true });
    } catch {
      return files;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const p = join(brainDir, entry.name, ".system_generated", "logs", "transcript.jsonl");
      try {
        const st = statSync(p);
        if (st.isFile()) files.push({ path: p, size: st.size, mtimeMs: st.mtimeMs });
      } catch {
        // Session dir without transcript yet
      }
    }
    return files;
  }

  function readIncremental(filePath, size) {
    const prev = offsets.get(filePath);
    if (prev === undefined) {
      // Newly discovered file: if already initialized, start from 0 for brand-new
      // small sessions; during startup snapshot, jump to end so we never replay old chats.
      if (!initialized || size > 4096) {
        offsets.set(filePath, size);
        remainders.set(filePath, "");
        return [];
      }
      offsets.set(filePath, 0);
      remainders.set(filePath, "");
    }
    const start = offsets.get(filePath) || 0;
    if (size < start) {
      offsets.set(filePath, size);
      remainders.set(filePath, "");
      return [];
    }
    if (size === start) return [];

    const toRead = Math.min(size - start, 256 * 1024);
    const buf = Buffer.allocUnsafe(toRead);
    let bytesRead = 0;
    let fd;
    try {
      fd = openSync(filePath, "r");
      bytesRead = readSync(fd, buf, 0, toRead, start);
    } catch {
      return [];
    } finally {
      if (fd !== undefined) {
        try { closeSync(fd); } catch {}
      }
    }
    offsets.set(filePath, start + bytesRead);
    const combined = (remainders.get(filePath) || "") + buf.subarray(0, bytesRead).toString("utf8");
    const lines = combined.split(/\r?\n/);
    remainders.set(filePath, lines.pop() || "");
    return lines.filter((l) => l.trim().length > 0);
  }

  function handleTranscriptLine(line) {
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      return;
    }
    if (!record || record.type !== "PLANNER_RESPONSE" || record.status !== "DONE") return;
    const cfg = store.getConfig();
    const hasTools = Array.isArray(record.tool_calls) && record.tool_calls.length > 0;
    if (cfg.skipToolOnlyTurns && hasTools) return;
    if (typeof record.content !== "string" || !record.content.trim()) return;

    const cleaned = cleanTextForSpeech(record.content, {
      stripCodeBlocks: cfg.stripCodeBlocks,
      stripUrls: cfg.stripUrls,
      maxChars: cfg.maxChars,
    });
    if (!cleaned || cleaned.length < cfg.minChars) return;
    if (!store.shouldSpeakForAgent("antigravity")) return;
    if (!store.claimDedupe("antigravity", cleaned)) return;

    engine.speak({
      agentId: "antigravity",
      text: cleaned,
      source: "antigravity-log",
    }).catch(() => {});
  }

  function scanOnce() {
    const cfg = store.getConfig();
    const agy = store.getAgent("antigravity");
    if (!cfg.enabled || !agy?.attached) {
      stop();
      return;
    }
    const files = listTranscriptFiles(cfg.antigravityBrainDir);
    const seen = new Set();
    for (const f of files) {
      seen.add(f.path);
      const newLines = readIncremental(f.path, f.size);
      for (const line of newLines) handleTranscriptLine(line);
    }
    // Clean up deleted sessions from offset map
    for (const key of offsets.keys()) {
      if (!seen.has(key)) {
        offsets.delete(key);
        remainders.delete(key);
      }
    }
    initialized = true;
  }

  function start() {
    if (timer) return;
    initialized = false;
    offsets.clear();
    remainders.clear();
    scanOnce();
    timer = setInterval(scanOnce, pollMs);
    timer.unref?.();
  }

  function stop() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    initialized = false;
    offsets.clear();
    remainders.clear();
  }

  function sync() {
    const cfg = store.getConfig();
    const agy = store.getAgent("antigravity");
    if (cfg.enabled && agy?.attached) start();
    else stop();
  }

  return {
    sync,
    stop,
    isRunning: () => Boolean(timer),
  };
}
