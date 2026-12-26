// Multi-provider TTS engine:
//   - fish               (Fish Audio native /v1/tts)
//   - openai_compat      (OpenAI TTS /audio/speech)
//   - openai_chat        (OpenAI / MiMo / Fish /chat/completions audio output)
//   - openai_responses   (OpenAI /responses audio output)
//   - anthropic_messages (Anthropic /messages)
//   - custom_http        (Custom HTTP binary / JSON base64 / JSON URL)
//   - edge               (Built-in free Microsoft Edge-TTS fallback)
// Plus model/voice discovery endpoints and silent local playback via ffplay.

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const AUDIO_TEMP_DIR = join(tmpdir(), "magpie-voice-reply-audio");

const KNOWN_ENDPOINT_SUFFIXES = [
  "/audio/speech",
  "/chat/completions",
  "/responses",
  "/messages",
  "/tts",
  "/models",
];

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

function stripKnownSuffix(baseUrl) {
  let out = baseUrl.replace(/\/+$/, "");
  for (const suffix of KNOWN_ENDPOINT_SUFFIXES) {
    if (out.toLowerCase().endsWith(suffix)) {
      out = out.slice(0, -suffix.length).replace(/\/+$/, "");
      break;
    }
  }
  return out;
}

function hasV1Segment(urlStr) {
  try {
    const parsed = new URL(urlStr);
    return /(?:^|\/)v1(?:\/|$)/i.test(parsed.pathname);
  } catch {
    return /(?:^|\/)v1(?:\/|$)/i.test(urlStr);
  }
}

function ensurePrefixWithOptionalV1(rawBase, autoAppendV1) {
  const cleaned = stripKnownSuffix(String(rawBase || "").trim());
  if (!cleaned) return "";
  if (autoAppendV1 && !hasV1Segment(cleaned)) {
    return `${cleaned}/v1`;
  }
  return cleaned;
}

/**
 * Resolve final request URL for a profile, respecting `autoAppendV1` without
 * ever duplicating `/v1` or an already-specified endpoint path.
 */
export function resolveEndpointUrl(apiBase, type, autoAppendV1 = true, target = "tts") {
  const raw = String(apiBase || "").trim().replace(/\/+$/, "");
  if (!raw) return "";

  if (target === "models") {
    const prefix = ensurePrefixWithOptionalV1(raw, autoAppendV1);
    return prefix ? `${prefix}/models` : "";
  }

  if (type === "custom_http") {
    if (!autoAppendV1) return raw;
    try {
      const parsed = new URL(raw);
      if ((!parsed.pathname || parsed.pathname === "/") && !hasV1Segment(raw)) {
        return `${raw}/v1`;
      }
    } catch {}
    return raw;
  }

  const endpointByType = {
    fish: "/tts",
    openai_compat: "/audio/speech",
    openai_chat: "/chat/completions",
    openai_responses: "/responses",
    anthropic_messages: "/messages",
  };
  const suffix = endpointByType[type];
  if (!suffix) return raw;

  // If user already pasted the full endpoint URL (e.g. .../v1/audio/speech or .../chat/completions)
  if (raw.toLowerCase().endsWith(suffix)) {
    if (autoAppendV1 && !hasV1Segment(raw)) {
      const prefix = raw.slice(0, -suffix.length).replace(/\/+$/, "");
      return `${prefix}/v1${suffix}`;
    }
    return raw;
  }

  const prefix = ensurePrefixWithOptionalV1(raw, autoAppendV1);
  return `${prefix}${suffix}`;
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

function extFromFormat(fmt) {
  const f = String(fmt || "mp3").toLowerCase();
  if (f === "wav") return "wav";
  if (f === "opus") return "opus";
  if (f === "pcm" || f === "pcm16") return "wav";
  return "mp3";
}

function decodeBase64Audio(rawStr) {
  const cleaned = String(rawStr || "").trim().replace(/^data:audio\/([^;]+);base64,/i, "");
  if (!cleaned) return null;
  const buf = Buffer.from(cleaned, "base64");
  return buf.length >= 64 ? buf : null;
}

/**
 * Extract audio buffer or downloadable URL from Chat Completions / Responses /
 * Anthropic Messages JSON payloads.
 */
export function extractAudioFromJson(data) {
  if (!isObject(data)) return null;

  // 1. OpenAI Chat Completions / MiMo-V2.5-TTS / Fish compat
  const msg = data.choices?.[0]?.message;
  if (isObject(msg)) {
    if (isObject(msg.audio)) {
      if (typeof msg.audio.data === "string" && msg.audio.data.length > 32) {
        const buf = decodeBase64Audio(msg.audio.data);
        if (buf) return { buffer: buf, format: msg.audio.format };
      }
      if (typeof msg.audio.url === "string" && /^https?:\/\//i.test(msg.audio.url)) {
        return { url: msg.audio.url, format: msg.audio.format };
      }
    }
    if (Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (!isObject(part)) continue;
        const b64 = part.audio?.data || part.input_audio?.data || part.output_audio?.data || part.source?.data || (String(part.type || "").includes("audio") ? part.data : "");
        if (typeof b64 === "string" && b64.length > 32) {
          const buf = decodeBase64Audio(b64);
          if (buf) return { buffer: buf, format: part.audio?.format || part.format };
        }
      }
    }
    if (typeof msg.content === "string") {
      const m = msg.content.match(/data:audio\/([a-z0-9]+);base64,([A-Za-z0-9+/=\s]+)/i);
      if (m) {
        const buf = decodeBase64Audio(m[2].replace(/\s+/g, ""));
        if (buf) return { buffer: buf, format: m[1] };
      }
    }
  }

  // 2. OpenAI Responses API: output[].content[]
  if (Array.isArray(data.output)) {
    for (const item of data.output) {
      if (!isObject(item)) continue;
      if (isObject(item.audio) && typeof item.audio.data === "string") {
        const buf = decodeBase64Audio(item.audio.data);
        if (buf) return { buffer: buf, format: item.audio.format };
      }
      if (Array.isArray(item.content)) {
        for (const c of item.content) {
          if (!isObject(c)) continue;
          const b64 = c.audio?.data || c.output_audio?.data || (String(c.type || "").includes("audio") ? (c.data || c.audio) : "");
          if (typeof b64 === "string" && b64.length > 32) {
            const buf = decodeBase64Audio(b64);
            if (buf) return { buffer: buf, format: c.format || c.audio?.format };
          }
        }
      }
    }
  }

  // 3. Anthropic Messages API: content[]
  if (Array.isArray(data.content)) {
    for (const block of data.content) {
      if (!isObject(block)) continue;
      const b64 = block.audio?.data || block.source?.data || (String(block.type || "").includes("audio") ? block.data : "");
      if (typeof b64 === "string" && b64.length > 32) {
        const buf = decodeBase64Audio(b64);
        if (buf) return { buffer: buf, format: block.format || block.audio?.format };
      }
      if (typeof block.text === "string") {
        const m = block.text.match(/data:audio\/([a-z0-9]+);base64,([A-Za-z0-9+/=\s]+)/i);
        if (m) {
          const buf = decodeBase64Audio(m[2].replace(/\s+/g, ""));
          if (buf) return { buffer: buf, format: m[1] };
        }
      }
    }
  }

  // 4. Generic top-level audio fields
  const topB64 = (isObject(data.audio) ? data.audio.data : data.audio) || data.data?.audio;
  if (typeof topB64 === "string" && topB64.length > 32 && !/^https?:\/\//i.test(topB64)) {
    const buf = decodeBase64Audio(topB64);
    if (buf) return { buffer: buf, format: data.audio?.format || data.format };
  }
  const topUrl = (isObject(data.audio) ? data.audio.url : "") || data.audio_url || data.data?.audio_url;
  if (typeof topUrl === "string" && /^https?:\/\//i.test(topUrl)) {
    return { url: topUrl, format: data.format };
  }

  return null;
}

function makeAbortError(reason, fallback = "已取消") {
  if (reason instanceof Error) return reason;
  if (typeof reason === "string" && reason) return new Error(reason);
  return new Error(fallback);
}

function raceAbort(promise, signal, onAbort) {
  if (!signal) return promise;
  if (signal.aborted) {
    try { onAbort?.(); } catch {}
    return Promise.reject(makeAbortError(signal.reason));
  }
  return new Promise((resolve, reject) => {
    const handleAbort = () => {
      try { onAbort?.(); } catch {}
      reject(makeAbortError(signal.reason));
    };
    signal.addEventListener("abort", handleAbort, { once: true });
    Promise.resolve(promise).then(
      (value) => {
        signal.removeEventListener("abort", handleAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", handleAbort);
        reject(err);
      }
    );
  });
}

const TTS_TIMEOUTS = { headerTimeoutMs: 45_000, idleTimeoutMs: 20_000, totalTimeoutMs: 180_000 };
const SECONDARY_AUDIO_TIMEOUTS = { headerTimeoutMs: 30_000, idleTimeoutMs: 20_000, totalTimeoutMs: 180_000 };
const MODELS_DISCOVERY_TIMEOUTS = { headerTimeoutMs: 15_000, idleTimeoutMs: 10_000, totalTimeoutMs: 30_000 };
const FISH_VOICES_TIMEOUTS = { headerTimeoutMs: 12_000, idleTimeoutMs: 10_000, totalTimeoutMs: 25_000 };
const PROBE_VOICES_TIMEOUTS = { headerTimeoutMs: 8_000, idleTimeoutMs: 8_000, totalTimeoutMs: 15_000 };

function resolveTimeouts(defaults, overrides) {
  if (!overrides) return defaults;
  return {
    headerTimeoutMs: Number.isFinite(overrides.headerTimeoutMs) && overrides.headerTimeoutMs > 0 ? overrides.headerTimeoutMs : defaults.headerTimeoutMs,
    idleTimeoutMs: Number.isFinite(overrides.idleTimeoutMs) && overrides.idleTimeoutMs > 0 ? overrides.idleTimeoutMs : defaults.idleTimeoutMs,
    totalTimeoutMs: Number.isFinite(overrides.totalTimeoutMs) && overrides.totalTimeoutMs > 0 ? overrides.totalTimeoutMs : defaults.totalTimeoutMs,
  };
}

function cancelResponseBody(res) {
  try { res?.body?.cancel?.().catch(() => {}); } catch {}
}

export async function readResponseBufferWithIdleTimeout(res, signal, idleTimeoutMs = 20_000) {
  const effectiveIdle = Number.isFinite(idleTimeoutMs) && idleTimeoutMs > 0 ? idleTimeoutMs : 20_000;
  const bodyController = new AbortController();
  const onOuterAbort = () => bodyController.abort(signal?.reason || new Error("已取消"));
  if (signal) {
    if (signal.aborted) {
      cancelResponseBody(res);
      throw makeAbortError(signal.reason);
    }
    signal.addEventListener("abort", onOuterAbort, { once: true });
  }

  let idleTimer = null;
  const resetIdleTimer = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => bodyController.abort(new Error("响应体接收超时")), effectiveIdle);
  };

  if (!res?.body || typeof res.body.getReader !== "function") {
    resetIdleTimer();
    try {
      const ab = await raceAbort(res.arrayBuffer(), bodyController.signal, () => cancelResponseBody(res));
      return Buffer.from(ab);
    } finally {
      if (idleTimer) clearTimeout(idleTimer);
      if (signal) signal.removeEventListener("abort", onOuterAbort);
    }
  }

  const reader = res.body.getReader();
  const chunks = [];
  resetIdleTimer();
  try {
    while (true) {
      const { done, value } = await raceAbort(reader.read(), bodyController.signal, () => {
        try { reader.cancel().catch(() => {}); } catch {}
      });
      if (done) break;
      if (value && value.byteLength > 0) {
        chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
        resetIdleTimer();
      }
    }
    return Buffer.concat(chunks);
  } finally {
    if (idleTimer) clearTimeout(idleTimer);
    if (signal) signal.removeEventListener("abort", onOuterAbort);
    try { reader.releaseLock(); } catch {}
  }
}

async function readResponseText(res, signal, idleTimeoutMs) {
  const buf = await readResponseBufferWithIdleTimeout(res, signal, idleTimeoutMs);
  return buf.toString("utf8");
}

async function readResponseJson(res, signal, idleTimeoutMs) {
  const text = await readResponseText(res, signal, idleTimeoutMs);
  return JSON.parse(text);
}

async function readResponseArrayBuffer(res, signal, idleTimeoutMs) {
  return readResponseBufferWithIdleTimeout(res, signal, idleTimeoutMs);
}

async function fetchWithStagedTimeout(url, init, timeouts, externalSignal, handler) {
  const cfg = resolveTimeouts(TTS_TIMEOUTS, timeouts);
  const controller = new AbortController();
  const onAbort = () => controller.abort(externalSignal?.reason || new Error("已取消"));
  if (externalSignal) {
    if (externalSignal.aborted) {
      throw makeAbortError(externalSignal.reason);
    }
    externalSignal.addEventListener("abort", onAbort, { once: true });
  }

  const totalTimer = setTimeout(() => controller.abort(new Error("请求超时")), cfg.totalTimeoutMs);
  const headerTimer = setTimeout(() => controller.abort(new Error("等待响应头超时")), cfg.headerTimeoutMs);

  try {
    const res = await raceAbort(fetch(url, { ...init, signal: controller.signal }), controller.signal);
    clearTimeout(headerTimer);
    return await handler(res, controller.signal, cfg.idleTimeoutMs);
  } finally {
    clearTimeout(headerTimer);
    clearTimeout(totalTimer);
    if (externalSignal) externalSignal.removeEventListener("abort", onAbort);
  }
}

async function extractAudioFromResponse(res, fallbackFormat, signal, label, idleTimeoutMs = TTS_TIMEOUTS.idleTimeoutMs) {
  const ct = String(res.headers.get("content-type") || "").toLowerCase();
  if (ct.includes("application/json")) {
    const data = await readResponseJson(res, signal, idleTimeoutMs);
    const extracted = extractAudioFromJson(data);
    if (!extracted) {
      throw new Error(`${label} 返回的 JSON 中未找到音频数据（请确认所选模型支持音频输出）`);
    }
    if (extracted.buffer) {
      return { buffer: extracted.buffer, ext: extFromFormat(extracted.format || fallbackFormat) };
    }
    if (extracted.url) {
      return fetchWithStagedTimeout(
        extracted.url,
        { method: "GET" },
        { ...SECONDARY_AUDIO_TIMEOUTS, idleTimeoutMs },
        signal,
        async (aRes, aSignal, aIdle) => {
          if (!aRes.ok) {
            cancelResponseBody(aRes);
            throw new Error(`下载音频 URL 失败 HTTP ${aRes.status}`);
          }
          const buf = await readResponseArrayBuffer(aRes, aSignal, aIdle);
          if (buf.length < 64) throw new Error(`${label} 音频链接返回空数据`);
          return { buffer: buf, ext: extFromFormat(extracted.format || fallbackFormat) };
        }
      );
    }
  }
  const buf = await readResponseArrayBuffer(res, signal, idleTimeoutMs);
  if (buf.length < 128) throw new Error(`${label} 返回了空音频`);
  return { buffer: buf, ext: extFromFormat(fallbackFormat) };
}

async function synthesizeFish(profile, text, signal, timeouts) {
  const apiKey = resolveApiKey(profile);
  if (!apiKey) {
    throw new Error("Fish Audio 缺少 API Key（请在配置中填写或设置环境变量）");
  }
  const url = resolveEndpointUrl(profile.apiBase || "https://api.fish.audio", "fish", profile.autoAppendV1 !== false, "tts");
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
  return fetchWithStagedTimeout(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  }, resolveTimeouts(TTS_TIMEOUTS, timeouts), signal, async (res, combinedSignal, idleTimeoutMs) => {
    if (!res.ok) {
      const errText = (await readResponseText(res, combinedSignal, idleTimeoutMs).catch(() => "")).slice(0, 220);
      throw new Error(`Fish Audio HTTP ${res.status}: ${errText || res.statusText}`);
    }
    return extractAudioFromResponse(res, format, combinedSignal, "Fish Audio", idleTimeoutMs);
  });
}

async function synthesizeOpenAiCompat(profile, text, signal, timeouts) {
  const url = resolveEndpointUrl(profile.apiBase, "openai_compat", profile.autoAppendV1 !== false, "tts");
  if (!url) throw new Error("未填写 OpenAI TTS 的 API 地址");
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
  return fetchWithStagedTimeout(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  }, resolveTimeouts(TTS_TIMEOUTS, timeouts), signal, async (res, combinedSignal, idleTimeoutMs) => {
    if (!res.ok) {
      const errText = (await readResponseText(res, combinedSignal, idleTimeoutMs).catch(() => "")).slice(0, 220);
      throw new Error(`OpenAI TTS HTTP ${res.status}: ${errText || res.statusText}`);
    }
    return extractAudioFromResponse(res, format, combinedSignal, "OpenAI TTS", idleTimeoutMs);
  });
}

async function synthesizeOpenAiChat(profile, text, signal, timeouts) {
  const url = resolveEndpointUrl(profile.apiBase, "openai_chat", profile.autoAppendV1 !== false, "tts");
  if (!url) throw new Error("未填写 OpenAI Chat Completions 的 API 地址");
  const apiKey = resolveApiKey(profile);
  const model = (profile.model || "").trim();
  const format = profile.format || "mp3";
  const headers = {
    "Content-Type": "application/json",
    ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
    ...(isObject(profile.extraHeaders) ? profile.extraHeaders : {}),
  };

  // Detect MiMo-V2.5-TTS style (target speech goes in assistant message) vs standard OpenAI audio chat
  const roleSetting = profile.chatTextRole || "auto";
  const useAssistantRole = roleSetting === "assistant" || (roleSetting === "auto" && /mimo/i.test(model));

  const messages = useAssistantRole
    ? [
        ...(profile.stylePrompt ? [{ role: "user", content: profile.stylePrompt }] : [{ role: "user", content: "" }]),
        { role: "assistant", content: text },
      ]
    : [
        ...(profile.stylePrompt ? [{ role: "system", content: profile.stylePrompt }] : []),
        { role: "user", content: text },
      ];

  const audioObj = {
    format,
    ...(profile.voice ? { voice: profile.voice } : {}),
  };

  const body = {
    model: model || "gpt-4o-audio-preview",
    ...(useAssistantRole ? {} : { modalities: ["text", "audio"] }),
    audio: audioObj,
    messages,
    ...(isObject(profile.extraBody) ? profile.extraBody : {}),
  };

  return fetchWithStagedTimeout(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  }, resolveTimeouts(TTS_TIMEOUTS, timeouts), signal, async (res, combinedSignal, idleTimeoutMs) => {
    if (!res.ok) {
      const errText = (await readResponseText(res, combinedSignal, idleTimeoutMs).catch(() => "")).slice(0, 220);
      throw new Error(`Chat Completions TTS HTTP ${res.status}: ${errText || res.statusText}`);
    }
    return extractAudioFromResponse(res, format, combinedSignal, "Chat Completions", idleTimeoutMs);
  });
}

async function synthesizeOpenAiResponses(profile, text, signal, timeouts) {
  const url = resolveEndpointUrl(profile.apiBase, "openai_responses", profile.autoAppendV1 !== false, "tts");
  if (!url) throw new Error("未填写 OpenAI Responses 的 API 地址");
  const apiKey = resolveApiKey(profile);
  const format = profile.format || "mp3";
  const headers = {
    "Content-Type": "application/json",
    ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
    ...(isObject(profile.extraHeaders) ? profile.extraHeaders : {}),
  };
  const body = {
    model: profile.model || "gpt-4o-audio-preview",
    modalities: ["text", "audio"],
    audio: {
      format,
      ...(profile.voice ? { voice: profile.voice } : {}),
    },
    ...(profile.stylePrompt ? { instructions: profile.stylePrompt } : {}),
    input: text,
    ...(isObject(profile.extraBody) ? profile.extraBody : {}),
  };
  return fetchWithStagedTimeout(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  }, resolveTimeouts(TTS_TIMEOUTS, timeouts), signal, async (res, combinedSignal, idleTimeoutMs) => {
    if (!res.ok) {
      const errText = (await readResponseText(res, combinedSignal, idleTimeoutMs).catch(() => "")).slice(0, 220);
      throw new Error(`Responses TTS HTTP ${res.status}: ${errText || res.statusText}`);
    }
    return extractAudioFromResponse(res, format, combinedSignal, "OpenAI Responses", idleTimeoutMs);
  });
}

async function synthesizeAnthropicMessages(profile, text, signal, timeouts) {
  const url = resolveEndpointUrl(profile.apiBase, "anthropic_messages", profile.autoAppendV1 !== false, "tts");
  if (!url) throw new Error("未填写 Anthropic Messages 的 API 地址");
  const apiKey = resolveApiKey(profile);
  const format = profile.format || "mp3";
  const headers = {
    "Content-Type": "application/json",
    "anthropic-version": "2023-06-01",
    ...(apiKey ? { "x-api-key": apiKey, Authorization: `Bearer ${apiKey}` } : {}),
    ...(isObject(profile.extraHeaders) ? profile.extraHeaders : {}),
  };
  const body = {
    model: profile.model || "",
    max_tokens: 1024,
    ...(profile.stylePrompt ? { system: profile.stylePrompt } : {}),
    messages: [{ role: "user", content: text }],
    ...(profile.voice || format ? { audio: { format, ...(profile.voice ? { voice: profile.voice } : {}) } } : {}),
    ...(isObject(profile.extraBody) ? profile.extraBody : {}),
  };
  return fetchWithStagedTimeout(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  }, resolveTimeouts(TTS_TIMEOUTS, timeouts), signal, async (res, combinedSignal, idleTimeoutMs) => {
    if (!res.ok) {
      const errText = (await readResponseText(res, combinedSignal, idleTimeoutMs).catch(() => "")).slice(0, 220);
      throw new Error(`Anthropic Messages HTTP ${res.status}: ${errText || res.statusText}`);
    }
    return extractAudioFromResponse(res, format, combinedSignal, "Anthropic Messages", idleTimeoutMs);
  });
}

async function synthesizeCustomHttp(profile, text, signal, timeouts) {
  const url = resolveEndpointUrl(profile.apiBase, "custom_http", profile.autoAppendV1 !== false, "tts");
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
  const buf = await fetchWithStagedTimeout(resolvedUrl, init, resolveTimeouts(TTS_TIMEOUTS, timeouts), signal, async (res, combinedSignal, idleTimeoutMs) => {
    if (!res.ok) {
      const errText = (await readResponseText(res, combinedSignal, idleTimeoutMs).catch(() => "")).slice(0, 220);
      throw new Error(`自定义 TTS HTTP ${res.status}: ${errText || res.statusText}`);
    }
    const responseType = profile.responseType || "binary";
    if (responseType === "binary") {
      return readResponseArrayBuffer(res, combinedSignal, idleTimeoutMs);
    }
    const data = await readResponseJson(res, combinedSignal, idleTimeoutMs);
    const fieldVal = getByDotPath(data, profile.responseField || "audio");
    if (typeof fieldVal !== "string" || !fieldVal) {
      throw new Error(`自定义 TTS 响应中未找到字段 ${profile.responseField || "audio"}`);
    }
    if (responseType === "json_base64") {
      return decodeBase64Audio(fieldVal);
    }
    if (responseType === "json_url") {
      return fetchWithStagedTimeout(
        fieldVal,
        { method: "GET" },
        { ...SECONDARY_AUDIO_TIMEOUTS, idleTimeoutMs },
        combinedSignal,
        async (audioRes, aSignal, aIdle) => {
          if (!audioRes.ok) {
            cancelResponseBody(audioRes);
            throw new Error(`拉取音频 URL 失败 HTTP ${audioRes.status}`);
          }
          return readResponseArrayBuffer(audioRes, aSignal, aIdle);
        }
      );
    }
    return null;
  });
  if (!buf || buf.length < 128) throw new Error("自定义 TTS 返回了空音频");
  return { buffer: buf, ext: extFromFormat(format) };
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

export function sanitizeEdgeRate(raw) {
  const s = String(raw ?? "").trim();
  if (/^[+-]\d+%$/.test(s)) return s;
  const num = Number(s.replace(/%$/, ""));
  if (Number.isFinite(num) && s !== "") {
    const clamped = Math.max(-90, Math.min(200, Math.round(num)));
    return `${clamped >= 0 ? "+" : ""}${clamped}%`;
  }
  return "+0%";
}

export function sanitizeEdgePitch(raw) {
  const s = String(raw ?? "").trim();
  if (/^[+-]\d+Hz$/i.test(s)) return s.replace(/hz$/i, "Hz");
  const num = Number(s.replace(/hz$/i, ""));
  if (Number.isFinite(num) && s !== "") {
    const clamped = Math.max(-100, Math.min(100, Math.round(num)));
    return `${clamped >= 0 ? "+" : ""}${clamped}Hz`;
  }
  return "+0Hz";
}

export function formatPythonError(stderr) {
  const lines = String(stderr || "")
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  if (!lines.length) return "未知错误";
  // Prefer the tail lines where Python prints the actual exception class & reason
  return lines.slice(-2).join(" | ").slice(0, 260);
}

async function runEdgeTtsOnce(payload, outPath, env, signal) {
  const python = findPythonExecutable();
  const pyCode = [
    "import asyncio, json, sys, edge_tts",
    "cfg = json.loads(sys.stdin.buffer.read().decode('utf-8'))",
    "async def main():",
    "    c = edge_tts.Communicate(cfg['text'], cfg['voice'], rate=cfg['rate'], pitch=cfg['pitch'])",
    "    await c.save(cfg['out'])",
    "asyncio.run(main())",
  ].join("\n");

  await new Promise((resolve, reject) => {
    const child = spawn(python, ["-c", pyCode], {
      windowsHide: true,
      env,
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
      else reject(new Error(`Edge-TTS 退出码 ${code}: ${formatPythonError(stderr)}`));
    });
    child.stdin.write(payload, "utf8");
    child.stdin.end();
  });
}

async function synthesizeEdgeTts(profile, text, outPath, signal) {
  const payload = JSON.stringify({
    text: String(text || "").trim(),
    voice: String(profile.voice || "").trim() || "zh-CN-XiaoxiaoNeural",
    rate: sanitizeEdgeRate(profile.rate),
    pitch: sanitizeEdgePitch(profile.pitch),
    out: outPath,
  });

  const baseEnv = { ...process.env, PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8" };
  try {
    await runEdgeTtsOnce(payload, outPath, baseEnv, signal);
    return;
  } catch (firstErr) {
    if (signal?.aborted) throw firstErr;
    // Retry once; if a proxy env var was active, try direct connection on the retry
    const hasProxy = Boolean(baseEnv.HTTP_PROXY || baseEnv.HTTPS_PROXY || baseEnv.ALL_PROXY || baseEnv.http_proxy || baseEnv.https_proxy || baseEnv.all_proxy);
    const retryEnv = { ...baseEnv };
    if (hasProxy) {
      for (const k of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]) {
        delete retryEnv[k];
      }
    }
    await new Promise((r) => setTimeout(r, 300));
    if (signal?.aborted) throw firstErr;
    try {
      await runEdgeTtsOnce(payload, outPath, retryEnv, signal);
    } catch (secondErr) {
      throw new Error(`${firstErr.message}（重试后仍失败：${secondErr.message}）`);
    }
  }
}

// --- Model & Voice Discovery ---

export async function fetchModelsForProfile(profile) {
  const type = profile?.type || "openai_compat";
  if (type === "edge") {
    return {
      ok: true,
      url: "",
      models: [],
      note: "Edge-TTS 不需要模型名，请直接点击「获取音色」选择微软声音。",
    };
  }
  if (type === "fish") {
    return {
      ok: true,
      url: resolveEndpointUrl(profile.apiBase || "https://api.fish.audio", "fish", profile.autoAppendV1 !== false, "tts"),
      models: [
        { id: "s3-pro-free", name: "s3-pro-free（官方免费层 $0，推荐）" },
        { id: "s3-pro", name: "s3-pro（旗舰按量付费）" },
        { id: "s2.1-pro-free", name: "s2.1-pro-free（旧版免费层）" },
        { id: "s2.1-pro", name: "s2.1-pro（旧版按量付费）" },
        { id: "drama-3", name: "drama-3（演绎表达模型）" },
      ],
      note: "已列出 Fish Audio 原生接口可用模型（默认推荐 s3-pro-free 不扣余额）。",
    };
  }

  const url = resolveEndpointUrl(profile.apiBase, type, profile.autoAppendV1 !== false, "models");
  if (!url) throw new Error("请先填写 API 地址");
  const apiKey = resolveApiKey(profile);
  const headers = {
    ...(type === "anthropic_messages" ? { "anthropic-version": "2023-06-01" } : {}),
    ...(apiKey
      ? (type === "anthropic_messages"
          ? { "x-api-key": apiKey, Authorization: `Bearer ${apiKey}` }
          : { Authorization: `Bearer ${apiKey}` })
      : {}),
    ...(isObject(profile.extraHeaders) ? profile.extraHeaders : {}),
    ...(isObject(profile.headers) ? interpolateTemplate(profile.headers, { api_key: apiKey }) : {}),
  };

  const data = await fetchWithStagedTimeout(url, { method: "GET", headers }, MODELS_DISCOVERY_TIMEOUTS, undefined, async (res, combinedSignal, idleTimeoutMs) => {
    if (!res.ok) {
      const errText = (await readResponseText(res, combinedSignal, idleTimeoutMs).catch(() => "")).slice(0, 180);
      throw new Error(`拉取模型列表失败 HTTP ${res.status} (${url}): ${errText || res.statusText}`);
    }
    return readResponseJson(res, combinedSignal, idleTimeoutMs);
  });
  const list = Array.isArray(data?.data) ? data.data
    : Array.isArray(data?.models) ? data.models
    : Array.isArray(data) ? data
    : [];

  const seen = new Set();
  const models = [];
  for (const item of list) {
    const id = typeof item === "string" ? item : (item?.id || item?.name || "");
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const label = typeof item === "object" && item?.display_name && item.display_name !== id
      ? `${id} (${item.display_name})`
      : id;
    models.push({ id, name: label });
  }
  // Surface TTS/audio/speech models near the top while keeping all models selectable
  const isTtsLike = (m) => /(tts|speech|audio|voice|cosy|fish|kokoro|orpheus|mimo)/i.test(m.id);
  models.sort((a, b) => Number(isTtsLike(b)) - Number(isTtsLike(a)) || a.id.localeCompare(b.id));

  return {
    ok: true,
    url,
    models,
    note: models.length ? `共获取到 ${models.length} 个模型（语音相关模型已置顶）。` : "接口返回成功，但模型列表为空。",
  };
}

async function listEdgeVoicesViaPython() {
  const python = findPythonExecutable();
  const pyCode = [
    "import asyncio, json, edge_tts",
    "async def main():",
    "    vs = await edge_tts.list_voices()",
    "    out = [{'id': v['ShortName'], 'locale': v.get('Locale',''), 'gender': v.get('Gender','')} for v in vs]",
    "    print(json.dumps(out, ensure_ascii=False))",
    "asyncio.run(main())",
  ].join("\n");
  const raw = await new Promise((resolve, reject) => {
    const child = spawn(python, ["-c", pyCode], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => { try { child.kill(); } catch {} reject(new Error("获取 Edge 音色超时")); }, 15_000);
    child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
    child.on("error", (err) => { clearTimeout(timer); reject(err); });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(stdout);
      else reject(new Error(`Edge 音色获取失败: ${stderr.slice(0, 180)}`));
    });
  });
  const parsed = JSON.parse(raw);
  const rank = (loc) => (loc.startsWith("zh-CN") ? 0 : loc.startsWith("zh-") ? 1 : loc.startsWith("en-") ? 2 : loc.startsWith("ja-") ? 3 : 4);
  parsed.sort((a, b) => rank(a.locale) - rank(b.locale) || a.id.localeCompare(b.id));
  return parsed.map((v) => ({
    id: v.id,
    name: `${v.id} (${v.locale} · ${v.gender === "Female" ? "女" : v.gender === "Male" ? "男" : v.gender})`,
    group: v.locale.startsWith("zh-") ? "中文音色" : v.locale.startsWith("en-") ? "英文音色" : "其他语言",
  }));
}

export async function fetchVoicesForProfile(profile) {
  const type = profile?.type || "openai_compat";

  if (type === "edge") {
    const voices = await listEdgeVoicesViaPython();
    return {
      ok: true,
      url: "edge-tts",
      voices,
      note: `共获取到 ${voices.length} 个微软免费音色（中文音色已置顶）。`,
    };
  }

  const apiKey = resolveApiKey(profile);

  if (type === "fish") {
    let origin = "https://api.fish.audio";
    try {
      if (profile.apiBase) origin = new URL(profile.apiBase).origin;
    } catch {}
    const headers = apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
    const voices = [];
    const seen = new Set();

    // 1. User's own / cloned voices
    if (apiKey) {
      try {
        const selfJson = await fetchWithStagedTimeout(`${origin}/model?self=true&page_size=50`, { method: "GET", headers }, FISH_VOICES_TIMEOUTS, undefined, async (selfRes, combinedSignal, idleTimeoutMs) => {
          if (!selfRes.ok) {
            cancelResponseBody(selfRes);
            return null;
          }
          return readResponseJson(selfRes, combinedSignal, idleTimeoutMs);
        });
        if (selfJson) {
          const items = Array.isArray(selfJson?.items) ? selfJson.items : Array.isArray(selfJson) ? selfJson : [];
          for (const it of items) {
            const id = it?._id || it?.id;
            if (!id || seen.has(id)) continue;
            seen.add(id);
            voices.push({ id, name: `${it.title || it.name || id} [${id.slice(0, 8)}…]`, group: "我的音色" });
          }
        }
      } catch {}
    }

    // 2. Popular public voices
    try {
      const pubJson = await fetchWithStagedTimeout(`${origin}/model?page_size=25&sort_by=task_count`, { method: "GET", headers }, FISH_VOICES_TIMEOUTS, undefined, async (pubRes, combinedSignal, idleTimeoutMs) => {
        if (!pubRes.ok) {
          cancelResponseBody(pubRes);
          return null;
        }
        return readResponseJson(pubRes, combinedSignal, idleTimeoutMs);
      });
      if (pubJson) {
        const items = Array.isArray(pubJson?.items) ? pubJson.items : Array.isArray(pubJson) ? pubJson : [];
        for (const it of items) {
          const id = it?._id || it?.id;
          if (!id || seen.has(id)) continue;
          seen.add(id);
          voices.push({ id, name: `${it.title || it.name || id} [${id.slice(0, 8)}…]`, group: "热门广场音色" });
        }
      }
    } catch {}

    return {
      ok: true,
      url: `${origin}/model`,
      voices,
      note: voices.length
        ? `已拉取 ${voices.length} 个 Fish Audio 音色（含你的自建/克隆音色与热门广场音色）。`
        : "未获取到音色列表，请检查网络或 API Key，也可以直接粘贴 32 位音色 ID。",
    };
  }

  // Generic / OpenAI / SiliconFlow / MiMo voice probing + built-in presets
  const prefix = ensurePrefixWithOptionalV1(profile.apiBase, profile.autoAppendV1 !== false);
  const headers = {
    ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
    ...(type === "anthropic_messages" && apiKey ? { "x-api-key": apiKey, "anthropic-version": "2023-06-01" } : {}),
    ...(isObject(profile.extraHeaders) ? profile.extraHeaders : {}),
  };

  const voices = [];
  const seen = new Set();
  let probedUrl = "";

  if (prefix) {
    const candidatePaths = ["/audio/voice/list", "/audio/voices", "/voices"];
    for (const p of candidatePaths) {
      const target = `${prefix}${p}`;
      try {
        const data = await fetchWithStagedTimeout(target, { method: "GET", headers }, PROBE_VOICES_TIMEOUTS, undefined, async (res, combinedSignal, idleTimeoutMs) => {
          if (!res.ok) {
            cancelResponseBody(res);
            return null;
          }
          return readResponseJson(res, combinedSignal, idleTimeoutMs);
        });
        if (!data) continue;
        const items = Array.isArray(data?.result) ? data.result
          : Array.isArray(data?.voices) ? data.voices
          : Array.isArray(data?.data) ? data.data
          : Array.isArray(data) ? data
          : [];
        if (items.length > 0) {
          probedUrl = target;
          for (const it of items) {
            const id = typeof it === "string" ? it : (it?.uri || it?.voice_id || it?.id || it?.name || "");
            if (!id || seen.has(id)) continue;
            seen.add(id);
            const label = typeof it === "object"
              ? (it.customName || it.name || it.title || id)
              : id;
            voices.push({ id, name: label === id ? id : `${label} (${id})`, group: "服务端返回音色" });
          }
          break;
        }
      } catch {}
    }
  }

  // Smart preset suggestions for well-known providers whose API doesn't list built-in voices
  const baseLow = String(profile.apiBase || "").toLowerCase();
  const modelLow = String(profile.model || "").toLowerCase();
  const addPreset = (id, name, group) => {
    if (seen.has(id)) return;
    seen.add(id);
    voices.push({ id, name, group });
  };

  if (modelLow.includes("mimo") || baseLow.includes("xiaomimimo")) {
    for (const [id, desc] of [
      ["mimo_default", "mimo_default（默认）"],
      ["茉莉", "茉莉（女声）"],
      ["冰糖", "冰糖（甜美）"],
      ["苏打", "苏打（清爽）"],
      ["白桦", "白桦（沉稳）"],
      ["Mia", "Mia（英文女声）"],
      ["Chloe", "Chloe（英文女声）"],
      ["Milo", "Milo（英文男声）"],
      ["Dean", "Dean（英文男声）"],
    ]) addPreset(id, desc, "MiMo 预置音色");
  } else if (baseLow.includes("siliconflow") || modelLow.includes("cosyvoice") || modelLow.includes("moondream") || modelLow.includes("index")) {
    const m = profile.model || "FunAudioLLM/CosyVoice2-0.5B";
    for (const [v, desc] of [
      ["alex", "alex（沉稳男声）"],
      ["benjamin", "benjamin（低沉男声）"],
      ["charles", "charles（磁性男声）"],
      ["david", "david（欢快男声）"],
      ["anna", "anna（沉稳女声）"],
      ["bella", "bella（激情女声）"],
      ["claire", "claire（温柔女声）"],
      ["diana", "diana（欢快女声）"],
    ]) addPreset(`${m}:${v}`, desc, "硅基流动预置音色");
  } else if (voices.length === 0) {
    for (const v of ["alloy", "ash", "ballad", "coral", "echo", "fable", "nova", "onyx", "sage", "shimmer", "verse"]) {
      addPreset(v, v, "OpenAI 常见预置音色");
    }
  }

  return {
    ok: true,
    url: probedUrl || prefix,
    voices,
    note: probedUrl
      ? `已从 ${probedUrl} 拉取音色，并附加常用预置音色供选择。`
      : "该服务商未提供公开音色列表接口，已为你列出匹配的预置音色（也可直接手填自定义音色 ID）。",
  };
}

export async function synthesizeToFile(profile, text, signal, timeouts) {
  mkdirSync(AUDIO_TEMP_DIR, { recursive: true });
  const id = randomBytes(6).toString("hex");
  if (profile.type === "edge") {
    const filePath = join(AUDIO_TEMP_DIR, `edge-${id}.mp3`);
    await synthesizeEdgeTts(profile, text, filePath, signal);
    return filePath;
  }
  let result;
  if (profile.type === "fish") {
    result = await synthesizeFish(profile, text, signal, timeouts);
  } else if (profile.type === "openai_chat") {
    result = await synthesizeOpenAiChat(profile, text, signal, timeouts);
  } else if (profile.type === "openai_responses") {
    result = await synthesizeOpenAiResponses(profile, text, signal, timeouts);
  } else if (profile.type === "anthropic_messages") {
    result = await synthesizeAnthropicMessages(profile, text, signal, timeouts);
  } else if (profile.type === "custom_http") {
    result = await synthesizeCustomHttp(profile, text, signal, timeouts);
  } else {
    result = await synthesizeOpenAiCompat(profile, text, signal, timeouts);
  }
  const filePath = join(AUDIO_TEMP_DIR, `tts-${id}.${result.ext}`);
  writeFileSync(filePath, result.buffer);
  return filePath;
}

export function createVoiceEngine({ store, onStateChange, synthesize = synthesizeToFile, playFile } = {}) {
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
    for (const item of queue) item.resolve?.({ ok: false, aborted: true });
    queue = [];
    killCurrentPlayback();
  }

  function stopAgent(agentId) {
    if (!agentId) return;
    const kept = [];
    for (const item of queue) {
      if (item.agentId === agentId) {
        item.resolve?.({ ok: false, aborted: true });
      } else {
        kept.push(item);
      }
    }
    queue = kept;
    if (activeJob && activeJob.agentId === agentId) {
      killCurrentPlayback();
    } else {
      notify();
    }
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
      let settled = false;
      const done = (fn, arg) => {
        if (settled) return;
        settled = true;
        job.controller.signal.removeEventListener("abort", onAbort);
        fn(arg);
      };
      const child = spawn(ffplay, ["-nodisp", "-autoexit", "-loglevel", "quiet", filePath], {
        windowsHide: true,
        stdio: "ignore",
      });
      job.playerProcess = child;
      const onAbort = () => {
        try { child.kill(); } catch {}
        done(resolve);
      };
      if (job.controller.signal.aborted) return onAbort();
      job.controller.signal.addEventListener("abort", onAbort, { once: true });

      child.on("error", async () => {
        if (settled) return;
        job.controller.signal.removeEventListener("abort", onAbort);
        if (job.controller.signal.aborted) return done(resolve);
        try {
          await playWithPowerShell(filePath, job);
          done(resolve);
        } catch (err) {
          done(reject, err);
        }
      });
      child.on("close", (code, sig) => {
        if (job.controller.signal.aborted) return done(resolve);
        if (code === 0) return done(resolve);
        done(reject, new Error(`ffplay 播放失败，退出码 ${code ?? sig ?? "unknown"}`));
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
      let settled = false;
      const done = (fn, arg) => {
        if (settled) return;
        settled = true;
        job.controller.signal.removeEventListener("abort", onAbort);
        fn(arg);
      };
      const child = spawn("powershell.exe", ["-NoProfile", "-WindowStyle", "Hidden", "-Command", ps], {
        windowsHide: true,
        stdio: "ignore",
      });
      job.playerProcess = child;
      const onAbort = () => {
        try { child.kill(); } catch {}
        done(resolve);
      };
      if (job.controller.signal.aborted) return onAbort();
      job.controller.signal.addEventListener("abort", onAbort, { once: true });
      child.on("error", (err) => done(reject, err));
      child.on("close", (code, sig) => {
        if (job.controller.signal.aborted) return done(resolve);
        if (code === 0) return done(resolve);
        done(reject, new Error(`PowerShell 播放失败，退出码 ${code ?? sig ?? "unknown"}`));
      });
    });
  }

  const playFileFn = playFile || playAudioFile;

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
        job.filePath = await synthesize(primary, task.text, controller.signal);
      } catch (primaryErr) {
        if (controller.signal.aborted) throw primaryErr;
        const fallback = store.resolveFallbackProfile();
        if (fallback && fallback.id !== primary.id) {
          fallbackReason = primaryErr?.message || String(primaryErr);
          usedProfile = fallback;
          job.filePath = await synthesize(fallback, task.text, controller.signal);
        } else {
          throw primaryErr;
        }
      }

      if (controller.signal.aborted || !job.filePath) {
        return { ok: false, aborted: controller.signal.aborted };
      }

      await playFileFn(job.filePath, job);

      if (controller.signal.aborted) {
        return { ok: false, aborted: true };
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
          voice: usedProfile.voice || "默认",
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
    const shouldInterruptAll = force || cfg.multiAgentMode === "interrupt";
    if (shouldInterruptAll) {
      stop();
    } else if (cfg.interruptPrevious) {
      // Interrupt only the same agent's active/queued playback without disturbing other agents
      stopAgent(agentId);
    }

    return new Promise((resolve) => {
      queue.push({ agentId, text: clean, profileId, source, resolve });
      drainQueue();
    });
  }

  return {
    speak,
    stop,
    stopAgent,
    getPlaybackStatus,
  };
}
