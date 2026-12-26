// Local HTTP server (127.0.0.1) serving Magpie's embedded Voice Reply panel
// and the private sync API for the plugin-managed floating toggle ball.

import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { sanitizeBallPosition } from "./store.mjs";
import { cleanTextForSpeech, normalizeAgentId } from "./text-extractor.mjs";
import { fetchModelsForProfile, fetchVoicesForProfile } from "./tts.mjs";

const UI_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "ui");
const DEFAULT_PORT = 3488;

export function createVoiceServer({
  store,
  engine,
  options = {},
  getWatcherStatus,
  getBallStatus,
  onServerReady,
  retryDelayMs = 1000,
} = {}) {
  const port = Number.isInteger(options.panelPort) && options.panelPort >= 0 && options.panelPort < 65536
    ? options.panelPort
    : DEFAULT_PORT;

  const uiToken = randomBytes(32).toString("hex");
  const ballToken = randomBytes(32).toString("hex");
  let bunServer = null;
  let retryTimer = null;
  let closed = false;
  let lastError = null;

  function makeSecurityHeaders(request, url, extra = {}) {
    const headers = {
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Content-Security-Policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; frame-ancestors *",
      ...extra,
    };
    const origin = request.headers.get("origin");
    if (origin && (origin === "null" || origin === url.origin)) {
      headers["Access-Control-Allow-Origin"] = origin;
      headers["Vary"] = "Origin";
      headers["Access-Control-Allow-Methods"] = "GET, POST, PUT, DELETE, OPTIONS";
      headers["Access-Control-Allow-Headers"] = "Authorization, Content-Type";
      headers["Access-Control-Expose-Headers"] = "X-Magpie-Session-Expired";
    }
    return headers;
  }

  function hasValidToken(request, expected) {
    return request.headers.get("authorization") === `Bearer ${expected}`;
  }

  function hasAnyValidToken(request) {
    return hasValidToken(request, uiToken) || hasValidToken(request, ballToken);
  }

  function buildFullState() {
    return {
      config: store.getConfig(),
      configFile: store.configFile,
      playback: engine.getPlaybackStatus(),
      foreground: store.getForegroundState(),
      lastReplies: store.getLastRepliesSummary(),
      ball: getBallStatus?.() || { running: false, supported: false, lastError: "" },
      antigravityWatcher: getWatcherStatus?.() || { running: false },
      history: store.getHistory(),
      lastHookDebug: store.getLastHookDebug(),
      port: bunServer?.port || port,
    };
  }

  function buildBallState() {
    const cfg = store.getConfig();
    return {
      shouldExit: !store.hasAnyAttachedAgent(),
      enabled: cfg.enabled,
      multiAgentMode: cfg.multiAgentMode,
      activeProfileId: cfg.activeProfileId,
      floatingBall: cfg.floatingBall,
      playback: engine.getPlaybackStatus(),
      agents: cfg.agents.map((a) => {
        const last = store.getLastReply(a.id);
        return {
          id: a.id,
          label: a.label,
          shortLabel: a.shortLabel,
          attached: a.attached,
          speaking: a.speaking,
          ballPosition: a.ballPosition || null,
          hasLastReply: Boolean(last?.text),
          lastReplyPreview: last?.text ? last.text.slice(0, 60) : "",
          processHints: a.processHints,
        };
      }),
      profiles: cfg.profiles.map((p) => ({
        id: p.id,
        name: p.name,
        type: p.type,
      })),
    };
  }

  async function handleRequest(request) {
    const url = new URL(request.url);
    const activePort = bunServer?.port || port;
    const hostHeader = request.headers.get("host");
    if (hostHeader !== `127.0.0.1:${activePort}` && hostHeader !== `localhost:${activePort}`) {
      return new Response("Forbidden", { status: 403 });
    }

    const origin = request.headers.get("origin");
    if (origin && origin !== "null" && origin !== url.origin) {
      return new Response("Forbidden", { status: 403 });
    }

    const headers = makeSecurityHeaders(request, url);
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers });
    }

    // Main embedded dashboard HTML
    if (url.pathname === "/" && request.method === "GET") {
      const html = (await Bun.file(join(UI_ROOT, "dashboard.html")).text())
        .replace("__SESSION_TOKEN__", uiToken);
      return new Response(html, {
        headers: { ...headers, "Content-Type": "text/html; charset=utf-8" },
      });
    }

    // Floating ball private endpoints
    if (url.pathname === "/api/ball/state" && request.method === "GET") {
      if (!hasAnyValidToken(request)) return new Response("Forbidden", { status: 403, headers });
      return Response.json(buildBallState(), { headers });
    }

    if (url.pathname === "/api/ball/toggle" && request.method === "POST") {
      if (!hasAnyValidToken(request)) return new Response("Forbidden", { status: 403, headers });
      const body = await request.json().catch(() => ({}));
      const agentId = normalizeAgentId(body.agentId);
      const agent = store.getAgent(agentId);
      if (!agent) return Response.json({ error: "未知 Agent" }, { status: 404, headers });
      const nextSpeaking = typeof body.speaking === "boolean" ? body.speaking : !agent.speaking;
      const patch = { speaking: nextSpeaking };
      if (typeof body.attached === "boolean") patch.attached = body.attached;
      store.updateAgent(agentId, patch);
      if (!nextSpeaking) {
        if (typeof engine.stopAgent === "function") engine.stopAgent(agentId);
        else if (engine.getPlaybackStatus().agentId === agentId) engine.stop();
      }
      return Response.json(buildBallState(), { headers });
    }

    if (url.pathname === "/api/ball/profile" && request.method === "POST") {
      if (!hasAnyValidToken(request)) return new Response("Forbidden", { status: 403, headers });
      const body = await request.json().catch(() => ({}));
      if (typeof body.profileId === "string" && body.profileId.trim()) {
        store.updateConfig({ activeProfileId: body.profileId.trim() });
      }
      return Response.json(buildBallState(), { headers });
    }

    if (url.pathname === "/api/ball/foreground" && request.method === "POST") {
      if (!hasAnyValidToken(request)) return new Response("Forbidden", { status: 403, headers });
      const body = await request.json().catch(() => ({}));
      const raw = typeof body.agentId === "string" ? body.agentId.trim() : "";
      store.setForegroundAgent(raw ? normalizeAgentId(raw) : "");
      return Response.json({ ok: true }, { headers });
    }

    if (url.pathname === "/api/ball/offset" && request.method === "POST") {
      if (!hasAnyValidToken(request)) return new Response("Forbidden", { status: 403, headers });
      const body = await request.json().catch(() => ({}));
      const rawAgentId = typeof body.agentId === "string" ? body.agentId.trim() : "";
      if (rawAgentId) {
        const agentId = normalizeAgentId(rawAgentId);
        if (!store.getAgent(agentId)) {
          return Response.json({ error: "未知 Agent" }, { status: 404, headers });
        }
        if (body.reset === true || body.ballPosition === null) {
          store.updateAgent(agentId, { ballPosition: null });
        } else {
          const nextPos = sanitizeBallPosition(body.ballPosition ?? body);
          if (!nextPos) {
            return Response.json({ error: "无效的悬浮球位置" }, { status: 400, headers });
          }
          store.updateAgent(agentId, { ballPosition: nextPos });
        }
        return Response.json(buildBallState(), { headers });
      }
      if (body.resetAll === true) {
        const nextAgents = store.getConfig().agents.map((a) => ({ ...a, ballPosition: null }));
        store.updateConfig({ agents: nextAgents });
        return Response.json(buildBallState(), { headers });
      }
      const cur = store.getConfig().floatingBall;
      store.updateConfig({
        floatingBall: {
          ...cur,
          ...(Number.isFinite(Number(body.marginRight)) ? { marginRight: Math.round(Number(body.marginRight)) } : {}),
          ...(Number.isFinite(Number(body.marginBottom)) ? { marginBottom: Math.round(Number(body.marginBottom)) } : {}),
        },
      });
      return Response.json(buildBallState(), { headers });
    }

    // Dashboard & ball-safe shared controls (ballToken allowed only on /api/ball/*, /api/stop, /api/replay)
    if (url.pathname === "/api/stop" && request.method === "POST") {
      if (!hasAnyValidToken(request)) return new Response("Forbidden", { status: 403, headers });
      engine.stop();
      return Response.json({ ok: true, playback: engine.getPlaybackStatus() }, { headers });
    }

    if (url.pathname === "/api/replay" && request.method === "POST") {
      if (!hasAnyValidToken(request)) return new Response("Forbidden", { status: 403, headers });
      const body = await request.json().catch(() => ({}));
      const agentId = normalizeAgentId(body.agentId || body.agent || "");
      const last = agentId ? store.getLastReply(agentId) : null;
      if (!last || !last.text) {
        return Response.json({ ok: false, error: "该窗口暂无可重播的回复记录" }, { status: 404, headers });
      }
      if (body.async === true) {
        engine.speak({
          agentId,
          text: last.text,
          source: "replay",
          force: true,
        }).catch(() => {});
        return Response.json({ ok: true, queued: true, preview: last.text.slice(0, 60) }, { headers });
      }
      const result = await engine.speak({
        agentId,
        text: last.text,
        source: "replay",
        force: true,
      });
      if (hasValidToken(request, uiToken)) {
        return Response.json({ ...result, state: buildFullState() }, { headers });
      }
      return Response.json({ ...result }, { headers });
    }

    // Dashboard & control endpoints (UI token strictly required)
    if (url.pathname.startsWith("/api/")) {
      if (!hasValidToken(request, uiToken)) {
        return new Response("Forbidden", {
          status: 403,
          headers: { ...headers, "X-Magpie-Session-Expired": "1" },
        });
      }

      if (url.pathname === "/api/state" && request.method === "GET") {
        return Response.json(buildFullState(), { headers });
      }

      if (url.pathname === "/api/config" && request.method === "PUT") {
        const body = await request.json().catch(() => null);
        if (!body || typeof body !== "object") {
          return Response.json({ error: "无效的配置 JSON" }, { status: 400, headers });
        }
        store.updateConfig(body);
        return Response.json(buildFullState(), { headers });
      }

      const agentMatch = /^\/api\/agents\/([^/]+)$/.exec(url.pathname);
      if (agentMatch && request.method === "POST") {
        const agentId = normalizeAgentId(decodeURIComponent(agentMatch[1]));
        if (!store.getAgent(agentId)) {
          return Response.json({ error: "未知 Agent" }, { status: 404, headers });
        }
        const body = await request.json().catch(() => ({}));
        const patch = {};
        if (typeof body.attached === "boolean") patch.attached = body.attached;
        if (typeof body.speaking === "boolean") patch.speaking = body.speaking;
        if (typeof body.profileId === "string") patch.profileId = body.profileId;
        if (typeof body.voiceOverride === "string") patch.voiceOverride = body.voiceOverride;
        if (body.ballPosition === null) {
          patch.ballPosition = null;
        } else if (body.ballPosition !== undefined) {
          const cleanPos = sanitizeBallPosition(body.ballPosition);
          if (cleanPos) patch.ballPosition = cleanPos;
        }
        store.updateAgent(agentId, patch);
        if (patch.attached === false || patch.speaking === false) {
          if (typeof engine.stopAgent === "function") engine.stopAgent(agentId);
          else if (engine.getPlaybackStatus().agentId === agentId) engine.stop();
        }
        return Response.json(buildFullState(), { headers });
      }

      if (url.pathname === "/api/profiles/models" && request.method === "POST") {
        const body = await request.json().catch(() => ({}));
        try {
          const result = await fetchModelsForProfile(body.profile || body);
          return Response.json(result, { headers });
        } catch (err) {
          return Response.json({ ok: false, error: err?.message || String(err) }, { status: 400, headers });
        }
      }

      if (url.pathname === "/api/profiles/voices" && request.method === "POST") {
        const body = await request.json().catch(() => ({}));
        try {
          const result = await fetchVoicesForProfile(body.profile || body);
          return Response.json(result, { headers });
        } catch (err) {
          return Response.json({ ok: false, error: err?.message || String(err) }, { status: 400, headers });
        }
      }

      if (url.pathname === "/api/test" && request.method === "POST") {
        const body = await request.json().catch(() => ({}));
        const text = String(body.text || "你好，我是 Magpie 语音播报测试，当前配置运行正常。").trim();
        const profileId = typeof body.profileId === "string" ? body.profileId.trim() : "";
        const agentId = typeof body.agentId === "string" && body.agentId.trim() ? normalizeAgentId(body.agentId) : "test";
        const result = await engine.speak({
          agentId,
          text,
          profileId,
          source: "manual-test",
          force: true,
        });
        return Response.json({ ...result, state: buildFullState() }, { headers });
      }

      if (url.pathname === "/api/speak" && request.method === "POST") {
        const body = await request.json().catch(() => ({}));
        const agentId = normalizeAgentId(body.agent || body.agentId || "test");
        const cfg = store.getConfig();
        const cleaned = cleanTextForSpeech(String(body.text || ""), {
          stripCodeBlocks: cfg.stripCodeBlocks,
          stripUrls: cfg.stripUrls,
          maxChars: cfg.maxChars,
        });
        if (!cleaned) return Response.json({ ok: false, skipped: true, reason: "empty" }, { headers });
        const result = await engine.speak({
          agentId,
          text: cleaned,
          profileId: typeof body.profileId === "string" ? body.profileId : "",
          source: "api",
          force: Boolean(body.force),
        });
        return Response.json(result, { headers });
      }

      return Response.json({ error: "Not found" }, { status: 404, headers });
    }

    return new Response("Not found", { status: 404, headers });
  }

  function start() {
    if (closed || bunServer) return;
    try {
      bunServer = Bun.serve({
        hostname: "127.0.0.1",
        port,
        fetch: handleRequest,
      });
      lastError = null;
      onServerReady?.();
    } catch (err) {
      lastError = String(err);
      retryTimer = setTimeout(start, retryDelayMs);
      retryTimer.unref?.();
    }
  }

  function close() {
    closed = true;
    clearTimeout(retryTimer);
    retryTimer = null;
    try { bunServer?.stop(true); } catch {}
    bunServer = null;
  }

  function info() {
    return {
      port: bunServer?.port || 0,
      uiToken,
      ballToken,
      error: lastError,
    };
  }

  start();

  return {
    info,
    close,
    get server() {
      return bunServer;
    },
  };
}
