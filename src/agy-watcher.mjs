// Read-only tail watcher for Antigravity Desktop's native session transcript.jsonl.
// Tracks monotonic `step_index` over the last 64 KB whenever a file's mtime/size
// changes, so in-place updates or atomic rewrites by Antigravity never break offsets
// or drop long replies with thinking blocks. Never writes to Antigravity files.

import { openSync, readSync, closeSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { cleanTextForSpeech } from "./text-extractor.mjs";

const TAIL_BYTES = 64 * 1024;

export function createAntigravityWatcher({ store, engine, pollMs = 700, freshNewFileWindowMs = 15_000, now = () => Date.now() } = {}) {
  // filePath -> { size, mtimeMs, maxStepIndex, maxUserStep }
  const tracked = new Map();
  let timer = null;
  let initialized = false;

  function parseRecordTimestampMs(r) {
    const raw = r?.created_at || r?.timestamp || r?.updated_at;
    if (typeof raw === "number" && Number.isFinite(raw)) return raw;
    if (typeof raw !== "string" || !raw.trim()) return Number.NaN;
    const ms = Date.parse(raw);
    return Number.isFinite(ms) ? ms : Number.NaN;
  }

  function isHistoricalNewFile(file, records, nowMs) {
    if (file.size > TAIL_BYTES) return true;
    const cutoff = nowMs - freshNewFileWindowMs;
    const timestamps = [];
    let latestDoneTs = Number.NaN;
    let userCount = 0;
    let doneReplyCount = 0;
    for (const r of records) {
      const ts = parseRecordTimestampMs(r);
      if (Number.isFinite(ts)) timestamps.push(ts);
      if (r.type === "USER_INPUT") userCount++;
      if (r.type === "PLANNER_RESPONSE" && r.status === "DONE") {
        doneReplyCount++;
        if (Number.isFinite(ts) && (!Number.isFinite(latestDoneTs) || ts > latestDoneTs)) {
          latestDoneTs = ts;
        }
      }
    }
    if (timestamps.length > 0) {
      if (Math.min(...timestamps) < cutoff) return true;
      if (doneReplyCount > 0 && Number.isFinite(latestDoneTs) && latestDoneTs < cutoff) return true;
      return false;
    }
    if (nowMs - file.mtimeMs > freshNewFileWindowMs) return true;
    if (userCount >= 2 || doneReplyCount >= 2) return true;
    return false;
  }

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

  function readTailRecords(filePath, size) {
    if (size <= 0) return [];
    const start = Math.max(0, size - TAIL_BYTES);
    const toRead = size - start;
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
    const text = buf.subarray(0, bytesRead).toString("utf8");
    const lines = text.split(/\r?\n/);
    // If we sliced into the middle of the file, drop the likely-partial first line
    if (start > 0 && lines.length > 0) {
      lines.shift();
    }
    const records = [];
    for (const line of lines) {
      const s = line.trim();
      if (!s) continue;
      try {
        const obj = JSON.parse(s);
        if (obj && typeof obj === "object") records.push(obj);
      } catch {
        // Ignore partial trailing line while being written
      }
    }
    return records;
  }

  function processFile(file) {
    const prev = tracked.get(file.path);
    if (prev && prev.size === file.size && prev.mtimeMs === file.mtimeMs) {
      return;
    }

    const records = readTailRecords(file.path, file.size);
    let maxStep = prev ? prev.maxStepIndex : -1;
    let maxUserStep = prev ? prev.maxUserStep : -1;

    // On initial snapshot (startup) or when a newly discovered transcript file
    // already holds historical records (e.g. branched/imported/restored session),
    // only record existing step_index baselines and never replay history or
    // trigger stopOnNewMessage. Brand-new sessions with only fresh records within
    // freshNewFileWindowMs proceed normally so fast first replies are still spoken.
    if (!prev && (!initialized || isHistoricalNewFile(file, records, now()))) {
      for (const r of records) {
        if (Number.isSafeInteger(r.step_index)) {
          if ((!r.status || r.status === "DONE") && r.step_index > maxStep) {
            maxStep = r.step_index;
          }
          if (r.type === "USER_INPUT" && r.step_index > maxUserStep) {
            maxUserStep = r.step_index;
          }
        }
      }
      tracked.set(file.path, { size: file.size, mtimeMs: file.mtimeMs, maxStepIndex: maxStep, maxUserStep });
      return;
    }

    const cfg = store.getConfig();
    const skipToolTurns = cfg.toolCallTurnMode ? cfg.toolCallTurnMode === "skip" : Boolean(cfg.skipToolOnlyTurns);
    const freshReplies = [];
    let sawNewUserInput = false;

    for (const r of records) {
      const idx = Number.isSafeInteger(r.step_index) ? r.step_index : -1;
      if (r.type === "USER_INPUT" && idx > maxUserStep) {
        maxUserStep = idx;
        sawNewUserInput = true;
      }
      if (idx <= maxStep) continue;

      // Only advance maxStep past completed steps so a RUNNING step will be
      // picked up once Antigravity flips its status to DONE.
      if (r.status === "DONE") {
        maxStep = idx;
      }

      if (r.type !== "PLANNER_RESPONSE" || r.status !== "DONE") continue;
      const hasTools = Array.isArray(r.tool_calls) && r.tool_calls.length > 0;
      if (skipToolTurns && hasTools) continue;
      if (typeof r.content !== "string" || !r.content.trim()) continue;

      const cleaned = cleanTextForSpeech(r.content, {
        stripCodeBlocks: cfg.stripCodeBlocks,
        stripUrls: cfg.stripUrls,
        maxChars: cfg.maxChars,
      });
      if (!cleaned || cleaned.length < cfg.minChars) continue;
      freshReplies.push(cleaned);
    }

    tracked.set(file.path, { size: file.size, mtimeMs: file.mtimeMs, maxStepIndex: maxStep, maxUserStep });

    if (sawNewUserInput && cfg.stopOnNewMessage && cfg.stopOnNewMessage !== "off" && freshReplies.length === 0) {
      if (cfg.stopOnNewMessage === "all") {
        engine.stop?.();
      } else if (typeof engine.stopAgent === "function") {
        engine.stopAgent("antigravity");
      } else if (engine.getPlaybackStatus?.().agentId === "antigravity") {
        engine.stop?.();
      }
    }

    if (freshReplies.length === 0) return;
    // Speak the newest completed reply from this scan
    const latest = freshReplies[freshReplies.length - 1];
    store.setLastReply("antigravity", latest, "antigravity-log");

    const decision = store.evaluateAutoSpeak("antigravity");
    if (!decision.allow) {
      if (decision.reason === "not_foreground") {
        store.addHistory({
          agentId: "antigravity",
          source: "antigravity-log",
          status: "skipped",
          profileName: "后台窗口未自动朗读（可点悬浮球重播）",
          preview: latest.slice(0, 80),
        });
      }
      return;
    }
    if (!store.claimDedupe("antigravity", latest)) return;

    let textToSpeak = latest;
    const agyAgent = store.getAgent("antigravity");
    if (cfg.multiAgentMode === "queue" && cfg.announceAgentPrefix && agyAgent?.label) {
      const shortName = agyAgent.label.replace(/\s*Desktop$/i, "").trim();
      textToSpeak = `${shortName}说：${latest}`;
    }

    engine.speak({
      agentId: "antigravity",
      text: textToSpeak,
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
      processFile(f);
    }
    for (const key of tracked.keys()) {
      if (!seen.has(key)) tracked.delete(key);
    }
    initialized = true;
  }

  function start() {
    if (timer) return;
    initialized = false;
    tracked.clear();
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
    tracked.clear();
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
