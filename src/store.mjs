// Persistent config store for magpie-voice-reply (saved under Magpie's data dir)
// plus in-memory recent playback logs and short-window deduplication.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { homedir } from "node:os";

export const DEFAULT_AGENTS = [
  {
    id: "codex",
    label: "Codex Desktop",
    shortLabel: "CDX",
    attached: false,
    speaking: true,
    profileId: "",
    voiceOverride: "",
    ballPosition: null,
    processHints: ["codex.exe", "openai.codex"],
  },
  {
    id: "claude-desktop",
    label: "Claude Desktop",
    shortLabel: "CLD",
    attached: false,
    speaking: true,
    profileId: "",
    voiceOverride: "",
    ballPosition: null,
    processHints: ["claude.exe"],
  },
  {
    id: "dsh",
    label: "DeepSeek Harness",
    shortLabel: "DSH",
    attached: false,
    speaking: true,
    profileId: "",
    voiceOverride: "",
    ballPosition: null,
    processHints: ["deepseek harness.exe"],
  },
  {
    id: "antigravity",
    label: "Antigravity Desktop",
    shortLabel: "AGY",
    attached: false,
    speaking: true,
    profileId: "",
    voiceOverride: "",
    ballPosition: null,
    processHints: ["antigravity.exe"],
  },
  {
    id: "pi-desktop",
    label: "PI-Desktop",
    shortLabel: "PI",
    attached: false,
    speaking: true,
    profileId: "",
    voiceOverride: "",
    ballPosition: null,
    processHints: ["pi-desktop.exe"],
  },
];

export const DEFAULT_PROFILES = [
  {
    id: "fish-free",
    name: "Fish Audio（免费 s3-pro-free）",
    type: "fish",
    apiBase: "https://api.fish.audio",
    autoAppendV1: true,
    apiKey: "",
    apiKeyEnv: "FISH_API_KEY",
    model: "s3-pro-free",
    voice: "",
    format: "mp3",
    speed: 1.0,
    extraHeaders: {},
    extraBody: {},
  },
  {
    id: "openai-custom",
    name: "自定义 OpenAI 兼容 TTS（硅基流动 / 中转站等）",
    type: "openai_compat",
    apiBase: "https://api.siliconflow.cn",
    autoAppendV1: true,
    apiKey: "",
    apiKeyEnv: "TTS_API_KEY",
    model: "FunAudioLLM/CosyVoice2-0.5B",
    voice: "FunAudioLLM/CosyVoice2-0.5B:anna",
    format: "mp3",
    speed: 1.0,
    extraHeaders: {},
    extraBody: {},
  },
  {
    id: "edge-free",
    name: "Edge-TTS（微软免费内置备用）",
    type: "edge",
    voice: "zh-CN-XiaoxiaoNeural",
    rate: "+0%",
    pitch: "+0Hz",
    format: "mp3",
  },
];

export function createDefaultConfig() {
  return {
    version: 1,
    enabled: true,
    activeProfileId: "fish-free",
    fallbackProfileId: "edge-free",
    autoFallback: true,
    multiAgentMode: "only_foreground", // "only_foreground" | "queue" | "interrupt"
    announceAgentPrefix: false,
    stopOnNewMessage: "same_agent", // "same_agent" | "all" | "off"
    interruptPrevious: true,
    toolCallTurnMode: "skip", // "skip" | "speak_text"
    skipToolOnlyTurns: true,
    skipAuxiliaryRequests: true,
    stripCodeBlocks: true,
    stripUrls: true,
    maxChars: 240,
    minChars: 2,
    floatingBall: {
      enabled: true,
      marginRight: 24,
      marginBottom: 78,
      size: 46,
    },
    antigravityBrainDir: join(homedir(), ".gemini", "antigravity", "brain"),
    agents: structuredClone(DEFAULT_AGENTS),
    profiles: structuredClone(DEFAULT_PROFILES),
  };
}

function isObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

const VALID_BALL_ANCHORS = ["tl", "tr", "bl", "br"];
const VALID_INPUT_SIDES = ["right", "left", "top", "bottom"];

function sanitizeWindowAnchor(raw) {
  if (!isObject(raw)) return null;
  if (
    raw.anchor === undefined
    && Number.isFinite(Number(raw.marginRight))
    && Number.isFinite(Number(raw.marginBottom))
  ) {
    return {
      anchor: "br",
      offsetX: Math.min(4000, Math.max(-4000, Math.round(Number(raw.marginRight)))),
      offsetY: Math.min(4000, Math.max(-4000, Math.round(Number(raw.marginBottom)))),
    };
  }
  const anchor = VALID_BALL_ANCHORS.includes(raw.anchor) ? raw.anchor : "";
  if (!anchor) return null;
  const ox = Number(raw.offsetX);
  const oy = Number(raw.offsetY);
  if (!Number.isFinite(ox) || !Number.isFinite(oy)) return null;
  return {
    anchor,
    offsetX: Math.min(4000, Math.max(-4000, Math.round(ox))),
    offsetY: Math.min(4000, Math.max(-4000, Math.round(oy))),
  };
}

export function sanitizeBallPosition(raw) {
  if (!isObject(raw)) return null;
  if (raw.mode === "input") {
    const side = VALID_INPUT_SIDES.includes(raw.side) ? raw.side : "right";
    const ox = Number(raw.offsetX);
    const oy = Number(raw.offsetY);
    if (!Number.isFinite(ox) || !Number.isFinite(oy)) return null;
    const fallback = sanitizeWindowAnchor(raw.fallback);
    return {
      mode: "input",
      side,
      offsetX: Math.min(800, Math.max(-800, Math.round(ox))),
      offsetY: Math.min(800, Math.max(-800, Math.round(oy))),
      ...(fallback ? { fallback } : {}),
    };
  }
  const winPos = sanitizeWindowAnchor(raw);
  if (!winPos) return null;
  return {
    mode: "window",
    ...winPos,
  };
}

const VALID_PROFILE_TYPES = [
  "fish",
  "openai_compat",
  "openai_chat",
  "openai_responses",
  "anthropic_messages",
  "custom_http",
  "edge",
];

function sanitizeProfile(raw, fallbackIndex = 0) {
  if (!isObject(raw)) return null;
  const type = VALID_PROFILE_TYPES.includes(raw.type) ? raw.type : "openai_compat";
  const id = String(raw.id || `profile-${fallbackIndex + 1}`).trim().replace(/[^a-zA-Z0-9._-]/g, "-").slice(0, 64);
  if (!id) return null;
  const base = {
    id,
    name: String(raw.name || id).trim().slice(0, 80),
    type,
    voice: String(raw.voice ?? "").trim(),
    format: ["mp3", "wav", "opus", "pcm"].includes(raw.format) ? raw.format : "mp3",
  };
  if (type === "edge") {
    return {
      ...base,
      voice: base.voice || "zh-CN-XiaoxiaoNeural",
      rate: String(raw.rate || "+0%").trim(),
      pitch: String(raw.pitch || "+0Hz").trim(),
    };
  }
  const autoAppendV1 = raw.autoAppendV1 !== undefined ? Boolean(raw.autoAppendV1) : true;
  if (type === "custom_http") {
    return {
      ...base,
      method: String(raw.method || "POST").toUpperCase() === "GET" ? "GET" : "POST",
      apiBase: String(raw.apiBase || raw.url || "").trim(),
      autoAppendV1,
      apiKey: String(raw.apiKey ?? "").trim(),
      apiKeyEnv: String(raw.apiKeyEnv ?? "").trim(),
      model: String(raw.model ?? "").trim(),
      speed: Number.isFinite(Number(raw.speed)) ? Math.min(2.0, Math.max(0.5, Number(raw.speed))) : 1.0,
      headers: isObject(raw.headers) ? raw.headers : {},
      bodyTemplate: isObject(raw.bodyTemplate) ? raw.bodyTemplate : { text: "${text}", model: "${model}", voice: "${voice}" },
      responseType: ["binary", "json_base64", "json_url"].includes(raw.responseType) ? raw.responseType : "binary",
      responseField: String(raw.responseField || "audio").trim(),
    };
  }
  const chatTextRole = ["auto", "user", "assistant"].includes(raw.chatTextRole) ? raw.chatTextRole : "auto";
  return {
    ...base,
    apiBase: String(raw.apiBase || (type === "fish" ? "https://api.fish.audio" : "")).trim(),
    autoAppendV1,
    apiKey: String(raw.apiKey ?? "").trim(),
    apiKeyEnv: String(raw.apiKeyEnv ?? (type === "fish" ? "FISH_API_KEY" : "")).trim(),
    model: String(raw.model ?? (type === "fish" ? "s3-pro-free" : "")).trim(),
    speed: Number.isFinite(Number(raw.speed)) ? Math.min(2.0, Math.max(0.5, Number(raw.speed))) : 1.0,
    chatTextRole,
    stylePrompt: String(raw.stylePrompt ?? "").trim(),
    extraHeaders: isObject(raw.extraHeaders) ? raw.extraHeaders : {},
    extraBody: isObject(raw.extraBody) ? raw.extraBody : {},
  };
}

export function mergeWithDefaults(raw) {
  const def = createDefaultConfig();
  if (!isObject(raw)) return def;

  // Merge agents preserving known 5 desktop agents + any custom agents
  const byId = new Map();
  for (const a of def.agents) byId.set(a.id, structuredClone(a));
  if (Array.isArray(raw.agents)) {
    for (const item of raw.agents) {
      if (!isObject(item) || typeof item.id !== "string" || !item.id.trim()) continue;
      const id = item.id.trim();
      const existing = byId.get(id) || {
        id,
        label: item.label || id,
        shortLabel: String(item.shortLabel || id.slice(0, 3).toUpperCase()),
        attached: false,
        speaking: true,
        profileId: "",
        voiceOverride: "",
        ballPosition: null,
        processHints: Array.isArray(item.processHints) ? item.processHints : [],
      };
      const ballPosition = item.ballPosition === null
        ? null
        : (item.ballPosition !== undefined ? sanitizeBallPosition(item.ballPosition) : existing.ballPosition);
      byId.set(id, {
        ...existing,
        label: typeof item.label === "string" && item.label.trim() ? item.label.trim() : existing.label,
        shortLabel: typeof item.shortLabel === "string" && item.shortLabel.trim() ? item.shortLabel.trim().slice(0, 5) : existing.shortLabel,
        attached: Boolean(item.attached),
        speaking: item.speaking !== undefined ? Boolean(item.speaking) : existing.speaking,
        profileId: typeof item.profileId === "string" ? item.profileId.trim() : existing.profileId,
        voiceOverride: typeof item.voiceOverride === "string" ? item.voiceOverride.trim() : existing.voiceOverride,
        ballPosition,
        processHints: Array.isArray(item.processHints) && item.processHints.length > 0
          ? item.processHints.map((h) => String(h).trim().toLowerCase()).filter(Boolean)
          : existing.processHints,
      });
    }
  }

  let profiles = [];
  if (Array.isArray(raw.profiles) && raw.profiles.length > 0) {
    const seen = new Set();
    for (let i = 0; i < raw.profiles.length; i++) {
      const cleaned = sanitizeProfile(raw.profiles[i], i);
      if (cleaned && !seen.has(cleaned.id)) {
        seen.add(cleaned.id);
        profiles.push(cleaned);
      }
    }
  }
  if (profiles.length === 0) profiles = def.profiles;
  // Ensure an edge fallback always exists unless user explicitly kept another edge profile
  if (!profiles.some((p) => p.type === "edge")) {
    profiles.push(structuredClone(DEFAULT_PROFILES[2]));
  }

  const profileIds = new Set(profiles.map((p) => p.id));
  const activeProfileId = profileIds.has(raw.activeProfileId) ? raw.activeProfileId : profiles[0].id;
  const edgeDefault = profiles.find((p) => p.type === "edge")?.id || profiles[0].id;
  const fallbackProfileId = profileIds.has(raw.fallbackProfileId) ? raw.fallbackProfileId : edgeDefault;

  const fb = isObject(raw.floatingBall) ? raw.floatingBall : {};
  const maxChars = Number.isInteger(Number(raw.maxChars)) ? Math.min(2000, Math.max(20, Number(raw.maxChars))) : def.maxChars;
  const minChars = Number.isInteger(Number(raw.minChars)) ? Math.min(50, Math.max(1, Number(raw.minChars))) : def.minChars;

  const validMultiModes = ["only_foreground", "queue", "interrupt"];
  const multiAgentMode = validMultiModes.includes(raw.multiAgentMode) ? raw.multiAgentMode : def.multiAgentMode;

  const validStopOnNew = ["same_agent", "all", "off"];
  let stopOnNewMessage = def.stopOnNewMessage;
  if (validStopOnNew.includes(raw.stopOnNewMessage)) {
    stopOnNewMessage = raw.stopOnNewMessage;
  } else if (raw.stopOnNewMessage === false) {
    stopOnNewMessage = "off";
  } else if (raw.stopOnNewMessage === true) {
    stopOnNewMessage = "same_agent";
  }

  const validToolTurnModes = ["skip", "speak_text"];
  let toolCallTurnMode = def.toolCallTurnMode;
  if (validToolTurnModes.includes(raw.toolCallTurnMode)) {
    toolCallTurnMode = raw.toolCallTurnMode;
  } else if (raw.skipToolOnlyTurns !== undefined) {
    toolCallTurnMode = Boolean(raw.skipToolOnlyTurns) ? "skip" : "speak_text";
  }

  return {
    version: 1,
    enabled: raw.enabled !== undefined ? Boolean(raw.enabled) : def.enabled,
    activeProfileId,
    fallbackProfileId,
    autoFallback: raw.autoFallback !== undefined ? Boolean(raw.autoFallback) : def.autoFallback,
    multiAgentMode,
    announceAgentPrefix: raw.announceAgentPrefix !== undefined ? Boolean(raw.announceAgentPrefix) : def.announceAgentPrefix,
    stopOnNewMessage,
    interruptPrevious: raw.interruptPrevious !== undefined ? Boolean(raw.interruptPrevious) : def.interruptPrevious,
    toolCallTurnMode,
    skipToolOnlyTurns: toolCallTurnMode === "skip",
    skipAuxiliaryRequests: raw.skipAuxiliaryRequests !== undefined ? Boolean(raw.skipAuxiliaryRequests) : def.skipAuxiliaryRequests,
    stripCodeBlocks: raw.stripCodeBlocks !== undefined ? Boolean(raw.stripCodeBlocks) : def.stripCodeBlocks,
    stripUrls: raw.stripUrls !== undefined ? Boolean(raw.stripUrls) : def.stripUrls,
    maxChars,
    minChars,
    floatingBall: {
      enabled: fb.enabled !== undefined ? Boolean(fb.enabled) : def.floatingBall.enabled,
      marginRight: Number.isFinite(Number(fb.marginRight)) ? Math.min(600, Math.max(4, Math.round(Number(fb.marginRight)))) : def.floatingBall.marginRight,
      marginBottom: Number.isFinite(Number(fb.marginBottom)) ? Math.min(600, Math.max(4, Math.round(Number(fb.marginBottom)))) : def.floatingBall.marginBottom,
      size: Number.isFinite(Number(fb.size)) ? Math.min(72, Math.max(32, Math.round(Number(fb.size)))) : def.floatingBall.size,
    },
    antigravityBrainDir: typeof raw.antigravityBrainDir === "string" && raw.antigravityBrainDir.trim()
      ? raw.antigravityBrainDir.trim()
      : def.antigravityBrainDir,
    agents: Array.from(byId.values()),
    profiles,
  };
}

export function createVoiceStore({ dataDirectory, onChange } = {}) {
  const rootDir = dataDirectory || join(homedir(), ".config", "magpie");
  const storageDir = join(rootDir, "voice-reply");
  const configFile = join(storageDir, "config.json");

  let config = loadInitial();
  const history = []; // in-memory only (max 30 items, never grows on disk)
  const dedupeCache = new Map(); // key -> timestamp
  const lastReplies = new Map(); // agentId -> { text, at, source }
  let foregroundAgentId = "";
  let lastFocusedAgentId = "";
  let foregroundUpdatedAt = 0;
  let lastHookDebug = null;

  function loadInitial() {
    try {
      const raw = JSON.parse(readFileSync(configFile, "utf8"));
      return mergeWithDefaults(raw);
    } catch {
      return createDefaultConfig();
    }
  }

  function saveDisk(nextConfig) {
    mkdirSync(storageDir, { recursive: true });
    const tmp = `${configFile}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    writeFileSync(tmp, JSON.stringify(nextConfig, null, 2) + "\n", "utf8");
    renameSync(tmp, configFile);
  }

  function getConfig() {
    return config;
  }

  function updateConfig(patch) {
    const nextRaw = { ...config, ...patch };
    if (patch && typeof patch === "object" && "skipToolOnlyTurns" in patch && !("toolCallTurnMode" in patch)) {
      nextRaw.toolCallTurnMode = Boolean(patch.skipToolOnlyTurns) ? "skip" : "speak_text";
    }
    const merged = mergeWithDefaults(nextRaw);
    saveDisk(merged);
    config = merged;
    onChange?.(config);
    return config;
  }

  function updateAgent(agentId, patch) {
    const nextAgents = config.agents.map((a) => (a.id === agentId ? { ...a, ...patch } : a));
    return updateConfig({ agents: nextAgents });
  }

  function getAgent(agentId) {
    return config.agents.find((a) => a.id === agentId) || null;
  }

  function shouldSpeakForAgent(agentId) {
    if (!config.enabled) return false;
    const agent = getAgent(agentId);
    return Boolean(agent && agent.attached && agent.speaking);
  }

  function setForegroundAgent(agentId) {
    const clean = typeof agentId === "string" ? agentId.trim() : "";
    foregroundAgentId = clean;
    if (clean) lastFocusedAgentId = clean;
    foregroundUpdatedAt = Date.now();
  }

  function getForegroundState() {
    const fresh = foregroundUpdatedAt > 0 && (Date.now() - foregroundUpdatedAt) <= 6000;
    return {
      agentId: fresh ? foregroundAgentId : "",
      lastFocusedAgentId,
      fresh,
      updatedAt: foregroundUpdatedAt,
    };
  }

  /**
   * Decide whether an incoming automatic reply from agentId should speak aloud,
   * respecting per-agent toggles and the multi-agent concurrency policy.
   */
  function evaluateAutoSpeak(agentId) {
    if (!config.enabled) return { allow: false, reason: "plugin_disabled" };
    const agent = getAgent(agentId);
    if (!agent || !agent.attached) return { allow: false, reason: "agent_unchecked" };
    if (!agent.speaking) return { allow: false, reason: "agent_muted" };

    if (config.multiAgentMode === "only_foreground") {
      const fg = getForegroundState();
      // If user focused another agent window, silence background ones;
      // if user glanced at a non-agent app (e.g. Magpie or browser), keep allowing
      // the last focused agent so replies aren't unexpectedly muted.
      const preferred = fg.fresh ? (fg.agentId || fg.lastFocusedAgentId) : fg.lastFocusedAgentId;
      if (preferred) {
        if (preferred !== agentId) {
          return { allow: false, reason: "not_foreground", foregroundAgentId: preferred };
        }
      } else {
        const activeCount = config.agents.filter((a) => a.attached && a.speaking).length;
        if (activeCount > 1) {
          return { allow: false, reason: "foreground_unknown" };
        }
      }
    }
    return { allow: true, reason: "ok" };
  }

  function setLastReply(agentId, text, source = "") {
    if (!agentId || !text) return;
    lastReplies.set(agentId, {
      text: String(text),
      at: Date.now(),
      source: String(source || ""),
    });
  }

  function getLastReply(agentId) {
    return lastReplies.get(agentId) || null;
  }

  function getLastRepliesSummary() {
    const out = {};
    for (const [id, item] of lastReplies.entries()) {
      out[id] = {
        hasReply: Boolean(item.text),
        at: item.at,
        preview: item.text.slice(0, 60),
      };
    }
    return out;
  }

  function hasAnyAttachedAgent() {
    return Boolean(config.enabled && config.floatingBall.enabled && config.agents.some((a) => a.attached));
  }

  function resolveProfileForAgent(agentId, explicitProfileId = "") {
    const agent = getAgent(agentId);
    const wantedId = explicitProfileId || agent?.profileId || config.activeProfileId;
    const base = config.profiles.find((p) => p.id === wantedId)
      || config.profiles.find((p) => p.id === config.activeProfileId)
      || config.profiles[0];
    if (!base) return null;
    if (agent?.voiceOverride && !explicitProfileId) {
      return { ...base, voice: agent.voiceOverride };
    }
    return { ...base };
  }

  function resolveFallbackProfile() {
    if (!config.autoFallback) return null;
    return config.profiles.find((p) => p.id === config.fallbackProfileId)
      || config.profiles.find((p) => p.type === "edge")
      || null;
  }

  /**
   * Short-window deduplication so if an agent transitions between direct log
   * watching and Magpie gateway routing, the same reply is never spoken twice.
   */
  function claimDedupe(agentId, text, windowMs = 15_000) {
    const now = Date.now();
    for (const [k, ts] of dedupeCache.entries()) {
      if (now - ts > windowMs) dedupeCache.delete(k);
    }
    const norm = text.replace(/\s+/g, " ").trim().slice(0, 300);
    const digest = createHash("sha256").update(`${agentId}\0${norm}`).digest("hex").slice(0, 24);
    const prev = dedupeCache.get(digest);
    if (prev && now - prev <= windowMs) return false;
    dedupeCache.set(digest, now);
    return true;
  }

  function addHistory(entry) {
    history.unshift({
      id: randomBytes(4).toString("hex"),
      at: Date.now(),
      ...entry,
    });
    if (history.length > 30) history.length = 30;
  }

  function getHistory() {
    return history;
  }

  function setLastHookDebug(info) {
    lastHookDebug = { at: Date.now(), ...info };
  }

  function getLastHookDebug() {
    return lastHookDebug;
  }

  // Ensure initial config file exists so users can also inspect it if desired
  try {
    saveDisk(config);
  } catch {
    // Will retry on first mutation
  }

  return {
    configFile,
    getConfig,
    updateConfig,
    updateAgent,
    getAgent,
    shouldSpeakForAgent,
    setForegroundAgent,
    getForegroundState,
    evaluateAutoSpeak,
    setLastReply,
    getLastReply,
    getLastRepliesSummary,
    hasAnyAttachedAgent,
    resolveProfileForAgent,
    resolveFallbackProfile,
    claimDedupe,
    addHistory,
    getHistory,
    setLastHookDebug,
    getLastHookDebug,
  };
}
