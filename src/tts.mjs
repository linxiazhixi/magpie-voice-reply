// Multi-provider TTS engine (Fish Audio native, OpenAI-compatible, Custom HTTP,
// and built-in free Edge-TTS fallback) + silent local playback via ffplay.

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const AUDIO_TEMP_DIR = join(tmpdir(), "magpie-voice-reply-audio");

function isObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

export function resolveApiKey(profile) {
  if (!profile) return "";
  if (typeof profile.apiKey === "string" && profile.apiKey.trim()) {
    return profile.apiKey.trim();
  }
  if (typeof profile.apiKeyEnv === "string" && profile.apiKeyEnv.trim()) {
    const val = process.env[profile.apiKeyEnv.trim()];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return "";
}

function interpolateTemplate(node, vars) {
  if (typeof node === "string") {
    return node.replace(/\$\{(text|model|voice|api_key|format|speed)\}/g, (_, key) => {
      const val = vars[key];
      return val === undefined || val === null ? "" : String(val);
    });
  }
  if (Array.isArray(node)) {
    return node.map((item) => interpolateTemplate(item, vars));
  }
  if (isObject(node)) {
    const out = {};
    for (const [k, v] of Object.entries(node)) {
      out[k] = interpolateTemplate(v, vars);
    }
    return out;
  }
  return node;
}

function getByDotPath(obj, dotPath) {
  if (!dotPath) return undefined;
  const parts = String(dotPath).split(".").filter(Boolean);
  let cur = obj;
  for (const part of parts) {
    if (cur === null || cur === undefined) return undefined;
    cur = cur[part];
  }
  return cur;
}

function normalizeOpenAiSpeechUrl(rawBase) {
  const trimmed = String(rawBase || "").trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  if (/\/audio\/speech$/i.test(trimmed)) return trimmed;
  if (/\/v1$/i.test(trimmed)) return `${trimmed}/audio/speech`;
  return trimmed;
}

async function fetchWithTimeout(url, init, timeoutMs = 25_000, signal) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("请求超时")), timeoutMs);
  const onAbort = () => controller.abort(signal?.reason || new Error("已取消"));
  if (signal) {
    if (signal.aborted) {
      clearTimeout(timer);
      throw new Error("已取消");
    }
    signal.addEventListener("abort", onAbort, { once: true });
  }
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener("abort", onAbort);
  }
}

async function synthesizeFish(profile, text, signal) {
  const apiKey = resolveApiKey(profile);
  if (!apiKey) {
    throw new Error("Fish Audio 缺少 API Key（请在配置中填写或设置环境变量）");
  }
  const url = (profile.apiBase || "https://api.fish.audio/v1/tts").trim();
  const model = (profile.model || "s3-pro-free").trim();
  const format = profile.format || "mp3";
  const body = {
    text,
    format,
    ...(profile.voice ? { reference_id: profile.voice } : {}),
    ...(profile.speed && Number(profile.speed) !== 1 ? { prosody: { speed: Number(profile.speed) } } : {}),
    ...(isObject(profile.extraBody) ? profile.extraBody : {}),
  };
  const headers = {
    Authorization: `Bearer ${apiKey}`,
    "Content-Type": "application/json",
    model,
    ...(isObject(profile.extraHeaders) ? profile.extraHeaders : {}),
  };
  const res = await fetchWithTimeout(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  }, 25_000, signal);
  if (!res.ok) {
    const errText = (await res.text().catch(() => "")).slice(0, 200);
    throw new Error(`Fish Audio HTTP ${res.status}: ${errText || res.statusText}`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length < 128) throw new Error("Fish Audio 返回了空音频");
  return { buffer: buf, ext: format === "wav" ? "wav" : format === "opus" ? "opus" : "mp3" };
}

async function synthesizeOpenAiCompat(profile, text, signal) {
  const url = normalizeOpenAiSpeechUrl(profile.apiBase);
  if (!url) throw new Error("未填写 OpenAI 兼容 TTS 的 API 地址");
  const apiKey = resolveApiKey(profile);
  const format = profile.format || "mp3";
  const headers = {
    "Content-Type": "application/json",
    ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
    ...(isObject(profile.extraHeaders) ? profile.extraHeaders : {}),
  };
  const body = {
    model: profile.model || "tts-1",
    input: text,
    voice: profile.voice ?? "",
    response_format: format,
    ...(profile.speed ? { speed: Number(profile.speed) } : {}),
    ...(isObject(profile.extraBody) ? profile.extraBody : {}),
  };
  const res = await fetchWithTimeout(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  }, 25_000, signal);
  if (!res.ok) {
    const errText = (await res.text().catch(() => "")).slice(0, 200);
    throw new Error(`OpenAI 兼容 TTS HTTP ${res.status}: ${errText || res.statusText}`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length < 128) throw new Error("TTS 接口返回了空音频");
  return { buffer: buf, ext: format === "wav" ? "wav" : format === "opus" ? "opus" : "mp3" };
}

async function synthesizeCustomHttp(profile, text, signal) {
  const url = String(profile.apiBase || "").trim();
  if (!url) throw new Error("自定义 HTTP TTS 未填写请求 URL");
  const apiKey = resolveApiKey(profile);
  const format = profile.format || "mp3";
  const vars = {
    text,
    model: profile.model || "",
    voice: profile.voice || "",
    api_key: apiKey,
    format,
    speed: profile.speed || 1.0,
  };
  const method = profile.method === "GET" ? "GET" : "POST";
  const resolvedUrl = interpolateTemplate(url, vars);
  const headers = interpolateTemplate(isObject(profile.headers) ? profile.headers : {}, vars);
  const init = { method, headers };
  if (method !== "GET") {
    if (!Object.keys(headers).some((k) => k.toLowerCase() === "content-type")) {
      headers["Content-Type"] = "application/json";
    }
    const payload = interpolateTemplate(
      isObject(profile.bodyTemplate) ? profile.bodyTemplate : { text: "${text}", model: "${model}", voice: "${voice}" },
      vars
    );
    init.body = JSON.stringify(payload);
  }
  const res = await fetchWithTimeout(resolvedUrl, init, 25_000, signal);
  if (!res.ok) {
    const errText = (await res.text().catch(() => "")).slice(0, 200);
    throw new Error(`自定义 TTS HTTP ${res.status}: ${errText || res.statusText}`);
  }
  const responseType = profile.responseType || "binary";
  let buf;
  if (responseType === "binary") {
    buf = Buffer.from(await res.arrayBuffer());
  } else {
    const data = await res.json();
    const fieldVal = getByDotPath(data, profile.responseField || "audio");
    if (typeof fieldVal !== "string" || !fieldVal) {
      throw new Error(`自定义 TTS 响应中未找到字段 ${profile.responseField || "audio"}`);
    }
    if (responseType === "json_base64") {
      const cleaned = fieldVal.replace(/^data:audio\/[^;]+;base64,/, "");
      buf = Buffer.from(cleaned, "base64");
    } else if (responseType === "json_url") {
      const audioRes = await fetchWithTimeout(fieldVal, { method: "GET" }, 25_000, signal);
      if (!audioRes.ok) throw new Error(`拉取音频 URL 失败 HTTP ${audioRes.status}`);
      buf = Buffer.from(await audioRes.arrayBuffer());
    }
  }
  if (!buf || buf.length < 128) throw new Error("自定义 TTS 返回了空音频");
  return { buffer: buf, ext: format === "wav" ? "wav" : format === "opus" ? "opus" : "mp3" };
}

function findPythonExecutable() {
  const candidates = [
    process.env.MAGPIE_VOICE_PYTHON,
    "C:\\Python314\\python.exe",
    "C:\\Python313\\python.exe",
    "C:\\Python312\\python.exe",
    "python",
  ].filter(Boolean);
  for (const c of candidates) {
    if (c === "python" || existsSync(c)) return c;
  }
  return "python";
}

function findFfplayExecutable() {
  if (process.env.MAGPIE_VOICE_FFPLAY && existsSync(process.env.MAGPIE_VOICE_FFPLAY)) {
    return process.env.MAGPIE_VOICE_FFPLAY;
  }
  return "ffplay";
}

async function synthesizeEdgeTts(profile, text, outPath, signal) {
  const python = findPythonExecutable();
  const payload = JSON.stringify({
    text,
    voice: profile.voice || "zh-CN-XiaoxiaoNeural",
    rate: profile.rate || "+0%",
    pitch: profile.pitch || "+0Hz",
    out: outPath,
  });
  const pyCode = [
    "import asyncio, json, sys, edge_tts",
    "cfg = json.loads(sys.stdin.read())",
    "async def main():",
    "    c = edge_tts.Communicate(cfg['text'], cfg['voice'], rate=cfg['rate'], pitch=cfg['pitch'])",
    "    await c.save(cfg['out'])",
    "asyncio.run(main())",
  ].join("\n");

  await new Promise((resolve, reject) => {
    const child = spawn(python, ["-c", pyCode], {
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stderr = "";
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      reject(new Error("Edge-TTS 合成超时"));
    }, 25_000);
    const onAbort = () => {
      clearTimeout(timer);
      try { child.kill(); } catch {}
      reject(new Error("已取消"));
    };
    if (signal) {
      if (signal.aborted) return onAbort();
      signal.addEventListener("abort", onAbort, { once: true });
    }
    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
    child.on("error", (err) => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
      reject(new Error(`启动 Python edge-tts 失败: ${err.message}`));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
      if (code === 0 && existsSync(outPath)) resolve();
      else reject(new Error(`Edge-TTS 退出码 ${code}: ${stderr.trim().slice(0, 220)}`));
    });
    child.stdin.write(payload);
    child.stdin.end();
  });
}

export async function synthesizeToFile(profile, text, signal) {
  mkdirSync(AUDIO_TEMP_DIR, { recursive: true });
  const id = randomBytes(6).toString("hex");
  if (profile.type === "edge") {
    const filePath = join(AUDIO_TEMP_DIR, `edge-${id}.mp3`);
    await synthesizeEdgeTts(profile, text, filePath, signal);
    return filePath;
  }
  let result;
  if (profile.type === "fish") {
    result = await synthesizeFish(profile, text, signal);
  } else if (profile.type === "custom_http") {
    result = await synthesizeCustomHttp(profile, text, signal);
  } else {
    result = await synthesizeOpenAiCompat(profile, text, signal);
  }
  const filePath = join(AUDIO_TEMP_DIR, `tts-${id}.${result.ext}`);
  writeFileSync(filePath, result.buffer);
  return filePath;
}

export function createVoiceEngine({ store, onStateChange } = {}) {
  let activeJob = null; // { id, agentId, controller, playerProcess, filePath }
  let queue = [];
  let processing = false;

  function notify() {
    onStateChange?.(getPlaybackStatus());
  }

  function cleanupFile(filePath) {
    if (!filePath) return;
    try { unlinkSync(filePath); } catch {}
  }

  function killCurrentPlayback() {
    if (!activeJob) return;
    try { activeJob.controller.abort(new Error("interrupted")); } catch {}
    if (activeJob.playerProcess) {
      try { activeJob.playerProcess.kill(); } catch {}
    }
    cleanupFile(activeJob.filePath);
    activeJob = null;
    notify();
  }

  function stop() {
    queue = [];
    killCurrentPlayback();
  }

  function getPlaybackStatus() {
    return {
      speaking: Boolean(activeJob),
      agentId: activeJob?.agentId || "",
      queued: queue.length,
    };
  }

  async function playAudioFile(filePath, job) {
    const ffplay = findFfplayExecutable();
    await new Promise((resolve, reject) => {
      const child = spawn(ffplay, ["-nodisp", "-autoexit", "-loglevel", "quiet", filePath], {
        windowsHide: true,
        stdio: "ignore",
      });
      job.playerProcess = child;
      const onAbort = () => {
        try { child.kill(); } catch {}
        resolve();
      };
      if (job.controller.signal.aborted) return onAbort();
      job.controller.signal.addEventListener("abort", onAbort, { once: true });

      child.on("error", async () => {
        // Fallback to PowerShell MediaPlayer if ffplay is unavailable on PATH
        job.controller.signal.removeEventListener("abort", onAbort);
        if (job.controller.signal.aborted) return resolve();
        try {
          await playWithPowerShell(filePath, job);
          resolve();
        } catch (err) {
          reject(err);
        }
      });
      child.on("close", () => {
        job.controller.signal.removeEventListener("abort", onAbort);
        resolve();
      });
    });
  }

  async function playWithPowerShell(filePath, job) {
    const escaped = filePath.replace(/'/g, "''");
    const ps = [
      "Add-Type -AssemblyName presentationCore",
      "$p = New-Object System.Windows.Media.MediaPlayer",
      `$p.Open([Uri]'${escaped}')`,
      "$p.Play()",
      "Start-Sleep -Milliseconds 300",
      "$wait = 0",
      "while (-not $p.NaturalDuration.HasTimeSpan -and $wait -lt 30) { Start-Sleep -Milliseconds 100; $wait++ }",
      "if ($p.NaturalDuration.HasTimeSpan) { Start-Sleep -Milliseconds ([int]$p.NaturalDuration.TimeSpan.TotalMilliseconds + 250) } else { Start-Sleep -Seconds 3 }",
      "$p.Close()",
    ].join("; ");

    await new Promise((resolve, reject) => {
      const child = spawn("powershell.exe", ["-NoProfile", "-WindowStyle", "Hidden", "-Command", ps], {
        windowsHide: true,
        stdio: "ignore",
      });
      job.playerProcess = child;
      const onAbort = () => {
        try { child.kill(); } catch {}
        resolve();
      };
      if (job.controller.signal.aborted) return onAbort();
      job.controller.signal.addEventListener("abort", onAbort, { once: true });
      child.on("error", (err) => {
        job.controller.signal.removeEventListener("abort", onAbort);
        reject(err);
      });
      child.on("close", () => {
        job.controller.signal.removeEventListener("abort", onAbort);
        resolve();
      });
    });
  }

  async function runOne(task) {
    const controller = new AbortController();
    const job = {
      id: randomBytes(4).toString("hex"),
      agentId: task.agentId,
      controller,
      playerProcess: null,
      filePath: "",
    };
    activeJob = job;
    notify();

    const primary = store.resolveProfileForAgent(task.agentId, task.profileId);
    if (!primary) {
      store.addHistory({
        agentId: task.agentId,
        source: task.source,
        status: "error",
        profileName: "无可用配置",
        preview: task.text.slice(0, 60),
        error: "没有找到可用的 TTS 配置",
      });
      activeJob = null;
      notify();
      return { ok: false, error: "没有找到可用的 TTS 配置" };
    }

    let usedProfile = primary;
    let fallbackReason = "";
    try {
      try {
        job.filePath = await synthesizeToFile(primary, task.text, controller.signal);
      } catch (primaryErr) {
        if (controller.signal.aborted) throw primaryErr;
        const fallback = store.resolveFallbackProfile();
        if (fallback && fallback.id !== primary.id) {
          fallbackReason = primaryErr?.message || String(primaryErr);
          usedProfile = fallback;
          job.filePath = await synthesizeToFile(fallback, task.text, controller.signal);
        } else {
          throw primaryErr;
        }
      }

      if (!controller.signal.aborted && job.filePath) {
        await playAudioFile(job.filePath, job);
      }

      store.addHistory({
        agentId: task.agentId,
        source: task.source,
        status: fallbackReason ? "fallback" : "ok",
        profileId: usedProfile.id,
        profileName: usedProfile.name,
        voice: usedProfile.voice || "默认",
        preview: task.text.slice(0, 80),
        fallbackReason,
      });
      return { ok: true, profileId: usedProfile.id, fallbackReason };
    } catch (err) {
      const aborted = controller.signal.aborted;
      if (!aborted) {
        store.addHistory({
          agentId: task.agentId,
          source: task.source,
          status: "error",
          profileId: usedProfile.id,
          profileName: usedProfile.name,
          preview: task.text.slice(0, 80),
          error: err?.message || String(err),
        });
      }
      return { ok: false, aborted, error: err?.message || String(err) };
    } finally {
      cleanupFile(job.filePath);
      if (activeJob?.id === job.id) {
        activeJob = null;
        notify();
      }
    }
  }

  async function drainQueue() {
    if (processing) return;
    processing = true;
    try {
      while (queue.length > 0) {
        const next = queue.shift();
        const res = await runOne(next);
        next.resolve?.(res);
      }
    } finally {
      processing = false;
    }
  }

  function speak({ agentId = "test", text, profileId = "", source = "hook", force = false } = {}) {
    const clean = String(text || "").trim();
    if (!clean) return Promise.resolve({ ok: false, error: "待朗读文本为空" });

    if (!force && !store.shouldSpeakForAgent(agentId)) {
      return Promise.resolve({ ok: false, skipped: true, reason: "agent_disabled" });
    }

    const cfg = store.getConfig();
    const shouldInterrupt = force || cfg.multiAgentMode === "interrupt" || (cfg.multiAgentMode === "only_foreground" && cfg.interruptPrevious);
    if (shouldInterrupt) {
      // Drop pending older items and stop current playback immediately
      for (const item of queue) item.resolve?.({ ok: false, aborted: true });
      queue = [];
      killCurrentPlayback();
    }

    return new Promise((resolve) => {
      queue.push({ agentId, text: clean, profileId, source, resolve });
      drainQueue();
    });
  }

  return {
    speak,
    stop,
    getPlaybackStatus,
  };
}
