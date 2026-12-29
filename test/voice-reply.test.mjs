import { describe, test, expect, afterEach } from "bun:test";
import { appendFileSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  cleanTextForSpeech,
  extractReplyPayload,
  isAuxiliaryRequest,
  isAuxiliaryRequestBody,
  isRealUserMessageRequest,
  normalizeAgentId,
} from "../src/text-extractor.mjs";
import { createVoiceStore } from "../src/store.mjs";
import { createVoiceHooks } from "../src/hooks.mjs";
import { createAntigravityWatcher } from "../src/agy-watcher.mjs";
import { createVoiceServer } from "../src/server.mjs";
import {
  createVoiceEngine,
  fetchModelsForProfile,
  fetchVoicesForProfile,
  formatPythonError,
  resolveEndpointUrl,
  sanitizeEdgePitch,
  sanitizeEdgeRate,
  synthesizeToFile,
} from "../src/tts.mjs";

const tempDirs = [];
function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), "magpie-voice-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

describe("text-extractor", () => {
  test("extracts OpenAI Responses text and detects tool calls", () => {
    const toolOnly = extractReplyPayload({
      output: [
        { type: "reasoning", summary: [{ text: "secret" }] },
        { type: "function_call", name: "run_cmd", arguments: "{}" },
      ],
    }, "responses");
    expect(toolOnly.hasToolCalls).toBe(true);
    expect(toolOnly.text).toBe("");

    const finalReply = extractReplyPayload({
      output: [
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "任务已经全部完成。" }] },
      ],
    }, "responses");
    expect(finalReply.hasToolCalls).toBe(false);
    expect(finalReply.text).toBe("任务已经全部完成。");
  });

  test("extracts Anthropic Messages while ignoring thinking blocks", () => {
    const res = extractReplyPayload({
      stop_reason: "end_turn",
      content: [
        { type: "thinking", thinking: "internal reasoning" },
        { type: "text", text: "你好，Claude 已准备好。" },
      ],
    }, "anthropic");
    expect(res.hasToolCalls).toBe(false);
    expect(res.text).toBe("你好，Claude 已准备好。");
  });

  test("extracts OpenAI Chat Completions and Gemini responses", () => {
    const chat = extractReplyPayload({
      choices: [{ finish_reason: "stop", message: { role: "assistant", content: "DeepSeek 回答完毕。" } }],
    }, "chat");
    expect(chat.hasToolCalls).toBe(false);
    expect(chat.text).toBe("DeepSeek 回答完毕。");

    const gem = extractReplyPayload({
      candidates: [{ content: { parts: [{ thought: true, text: "hmm" }, { text: "Gemini 回复成功。" }] } }],
    }, "gemini");
    expect(gem.hasToolCalls).toBe(false);
    expect(gem.text).toBe("Gemini 回复成功。");
  });

  test("cleans markdown, code fences, URLs, Windows paths, and truncates cleanly", () => {
    const raw = [
      "## 任务完成",
      "我修改了 C:\\Users\\35397\\Desktop\\app.py 并访问了 https://example.com/a/b。",
      "```python\nprint('should be removed')\n```",
      "详情见 [文档链接](https://docs.fish.audio/guide)。",
    ].join("\n");
    const cleaned = cleanTextForSpeech(raw, { maxChars: 100 });
    expect(cleaned).not.toContain("print(");
    expect(cleaned).not.toContain("https://");
    expect(cleaned).not.toContain("C:\\Users");
    expect(cleaned).toContain("文档链接");
  });

  test("filters background auxiliary requests without dropping normal chat", () => {
    expect(isAuxiliaryRequest({}, '{"isNewTopic": false, "title": "Voice Chat"}', {})).toBe(true);
    expect(isAuxiliaryRequest({}, "<title>大狗叫</title>\n<branch>claude/da-gou-jiao</branch>", {})).toBe(true);
    expect(isAuxiliaryRequest({}, "Short Title", {
      request: { max_tokens: 32, system: "Generate a concise title for this conversation." },
    })).toBe(true);
    // Claude Code prompt suggestion appended at the tail of conversation history
    const suggestionReq = {
      model: "claude-haiku-5-5",
      messages: [
        { role: "user", content: "大狗叫" },
        { role: "assistant", content: "🐕 汪汪！怎么了？" },
        { role: "user", content: "[SUGGESTION MODE: Suggest what the user might naturally type next into Claude Code.]" },
      ],
    };
    expect(isAuxiliaryRequestBody(suggestionReq)).toBe(true);
    expect(isRealUserMessageRequest(suggestionReq)).toBe(false);

    // Claude Desktop session title + branch generator prompt
    const titleBranchReq = {
      system: "You are coming up with a succinct title and git branch name for a coding session. Wrap the title in <title> tags.",
      messages: [{ role: "user", content: "<description>大狗叫</description>" }],
    };
    expect(isAuxiliaryRequestBody(titleBranchReq)).toBe(true);

    // Tool result continuation should not count as a new human message
    expect(isRealUserMessageRequest({
      messages: [
        { role: "user", content: "帮我查一下文件" },
        { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "read" }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] },
      ],
    })).toBe(false);

    // Genuine new user message should return true
    expect(isRealUserMessageRequest({
      messages: [
        { role: "user", content: "大狗叫" },
        { role: "assistant", content: "汪汪" },
        { role: "user", content: "换个话题" },
      ],
    })).toBe(true);

    expect(isAuxiliaryRequest({}, "你好，我已经帮你改好了。", {
      request: { max_tokens: 4096, system: "You are a helpful coding assistant." },
    })).toBe(false);
  });

  test("normalizes known desktop agent IDs", () => {
    expect(normalizeAgentId("codex")).toBe("codex");
    expect(normalizeAgentId("claude-desktop")).toBe("claude-desktop");
    expect(normalizeAgentId("DeepSeek-Harness")).toBe("dsh");
    expect(normalizeAgentId("antigravity")).toBe("antigravity");
    expect(normalizeAgentId("pi-desktop")).toBe("pi-desktop");
  });
});

describe("store & per-agent gating & deduplication", () => {
  test("only checked + speaking agent is allowed to speak, and deduplicates overlapping sources", () => {
    const dir = makeTempDir();
    const store = createVoiceStore({ dataDirectory: dir });
    expect(store.hasAnyAttachedAgent()).toBe(false);
    expect(store.shouldSpeakForAgent("codex")).toBe(false);
    expect(store.shouldSpeakForAgent("claude-desktop")).toBe(false);

    // Attach codex only, leave claude-desktop unchecked
    store.updateAgent("codex", { attached: true, speaking: true });
    expect(store.hasAnyAttachedAgent()).toBe(true);
    expect(store.shouldSpeakForAgent("codex")).toBe(true);
    expect(store.shouldSpeakForAgent("claude-desktop")).toBe(false);

    // Mute codex via floating ball while keeping it attached
    store.updateAgent("codex", { speaking: false });
    expect(store.hasAnyAttachedAgent()).toBe(true);
    expect(store.shouldSpeakForAgent("codex")).toBe(false);

    // Deduplication prevents double speech across gateway + log watcher
    expect(store.claimDedupe("antigravity", "同一句话")).toBe(true);
    expect(store.claimDedupe("antigravity", "同一句话")).toBe(false);

    // Glancing at a non-agent window (e.g. Magpie/browser) keeps allowing the last focused agent
    store.updateAgent("codex", { attached: true, speaking: true });
    store.updateAgent("claude-desktop", { attached: true, speaking: true });
    store.setForegroundAgent("codex");
    store.setForegroundAgent("");
    expect(store.evaluateAutoSpeak("codex").allow).toBe(true);
    expect(store.evaluateAutoSpeak("claude-desktop").allow).toBe(false);
  });
});

describe("hooks.onResponse", () => {
  test("speaks only for attached+speaking agents and skips tool-only replies", async () => {
    const dir = makeTempDir();
    const store = createVoiceStore({ dataDirectory: dir });
    store.updateAgent("codex", { attached: true, speaking: true });

    const spoken = [];
    let stopAllCalls = 0;
    const stoppedAgents = [];
    const fakeHost = {
      store,
      engine: {
        getPlaybackStatus: () => ({ speaking: true, agentId: "antigravity", queued: 0 }),
        stop: () => { stopAllCalls++; },
        stopAgent: (aid) => { stoppedAgents.push(aid); },
        speak: async (arg) => {
          spoken.push(arg);
          return { ok: true };
        },
      },
    };
    const hooks = createVoiceHooks(() => fakeHost);
    expect(typeof hooks.onRequest).toBe("function");
    expect(await hooks.onRequest({ model: "test" }, {})).toBeUndefined();

    // Prompt suggestion background request must NOT stop current speech and must be skipped in onResponse via ctx.state
    const sugCtx = { agent: "codex", protocol: "anthropic", success: true, state: {} };
    expect(await hooks.onRequest({
      messages: [
        { role: "user", content: "大狗叫" },
        { role: "assistant", content: "汪汪" },
        { role: "user", content: "[SUGGESTION MODE: Suggest what the user might naturally type next into Claude Code.]" },
      ],
    }, sugCtx)).toBeUndefined();
    expect(stopAllCalls).toBe(0);
    expect(stoppedAgents).toEqual([]);
    expect(sugCtx.state.isAuxRequest).toBe(true);
    await hooks.onResponse(
      { stop_reason: "end_turn", content: [{ type: "text", text: "我想要一只狗" }] },
      sugCtx
    );
    expect(spoken.length).toBe(0);

    // Default stopOnNewMessage="same_agent": sending a new message in codex calls stopAgent("codex") without stopping antigravity
    const newMsgCtx = { agent: "codex", protocol: "anthropic", state: {} };
    await hooks.onRequest({ messages: [{ role: "user", content: "下一题" }] }, newMsgCtx);
    expect(stopAllCalls).toBe(0);
    expect(stoppedAgents).toEqual(["codex"]);
    expect(newMsgCtx.state.isAuxRequest).toBe(false);

    // stopOnNewMessage="all": sending a new message stops all agents globally
    store.updateConfig({ stopOnNewMessage: "all" });
    await hooks.onRequest({ messages: [{ role: "user", content: "全部停" }] }, { agent: "codex", state: {} });
    expect(stopAllCalls).toBe(1);
    expect(stoppedAgents).toEqual(["codex"]);

    // stopOnNewMessage="off": sending a new message stops nothing
    store.updateConfig({ stopOnNewMessage: "off" });
    await hooks.onRequest({ messages: [{ role: "user", content: "继续读" }] }, { agent: "codex", state: {} });
    expect(stopAllCalls).toBe(1);
    expect(stoppedAgents).toEqual(["codex"]);

    // Legacy boolean compatibility: false -> "off", true -> "same_agent"
    store.updateConfig({ stopOnNewMessage: true });
    expect(store.getConfig().stopOnNewMessage).toBe("same_agent");
    store.updateConfig({ stopOnNewMessage: false });
    expect(store.getConfig().stopOnNewMessage).toBe("off");
    store.updateConfig({ stopOnNewMessage: "same_agent" });

    // Unchecked claude-desktop should not speak
    await hooks.onResponse(
      { stop_reason: "end_turn", content: [{ type: "text", text: "不该朗读" }] },
      { agent: "claude-desktop", protocol: "anthropic", success: true }
    );
    expect(spoken.length).toBe(0);

    // Auxiliary JSON title response from a checked agent should be ignored
    await hooks.onResponse(
      { output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: '{"title":"Auto Title"}' }] }] },
      { agent: "codex", protocol: "responses", success: true }
    );
    expect(spoken.length).toBe(0);

    // Checked codex tool-only turn should be skipped
    await hooks.onResponse(
      { output: [{ type: "function_call", name: "shell" }] },
      { agent: "codex", protocol: "responses", success: true }
    );
    expect(spoken.length).toBe(0);

    // Multi-agent only_foreground policy: both codex & claude-desktop attached,
    // only foreground window speaks aloud while background window caches lastReply for replay.
    store.updateAgent("claude-desktop", { attached: true, speaking: true });
    store.setForegroundAgent("codex");

    await hooks.onResponse(
      { stop_reason: "end_turn", content: [{ type: "text", text: "后台 Claude 的回复先留档。" }] },
      { agent: "claude-desktop", protocol: "anthropic", success: true }
    );
    expect(spoken.length).toBe(0);
    expect(store.getLastReply("claude-desktop")?.text).toBe("后台 Claude 的回复先留档。");

    // Checked foreground codex final text turn should speak
    await hooks.onResponse(
      { output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "测试全部通过！" }] }] },
      { agent: "codex", protocol: "responses", success: true }
    );
    expect(spoken.length).toBe(1);
    expect(spoken[0].agentId).toBe("codex");
    expect(spoken[0].text).toBe("测试全部通过！");
  });
});

describe("antigravity read-only transcript watcher", () => {
  test("ignores historical lines and handles atomic in-place RUNNING -> DONE rewrites", async () => {
    const dir = makeTempDir();
    const brain = join(dir, "brain");
    const logDir = join(brain, "conv-1", ".system_generated", "logs");
    mkdirSync(logDir, { recursive: true });
    const logFile = join(logDir, "transcript.jsonl");
    const historyLine = JSON.stringify({ step_index: 5, type: "PLANNER_RESPONSE", status: "DONE", content: "历史消息不应朗读" }) + "\n";
    writeFileSync(logFile, historyLine, "utf8");

    const store = createVoiceStore({ dataDirectory: dir });
    store.updateConfig({ antigravityBrainDir: brain });
    store.updateAgent("antigravity", { attached: true, speaking: true });
    store.setForegroundAgent("antigravity");

    const spoken = [];
    const watcher = createAntigravityWatcher({
      store,
      engine: { speak: async (arg) => { spoken.push(arg); return { ok: true }; } },
      pollMs: 60,
    });
    watcher.sync();

    await new Promise((r) => setTimeout(r, 120));
    expect(spoken.length).toBe(0);

    // Simulate Antigravity writing a big RUNNING entry first, then rewriting the file smaller as DONE
    const runningLine = JSON.stringify({
      step_index: 6,
      type: "PLANNER_RESPONSE",
      status: "RUNNING",
      thinking: "x".repeat(3000),
      content: "正在生成中",
    }) + "\n";
    writeFileSync(logFile, historyLine + runningLine, "utf8");
    await new Promise((r) => setTimeout(r, 120));
    expect(spoken.length).toBe(0);

    const doneLine = JSON.stringify({
      step_index: 6,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      content: "整文件重写后依然精准朗读。",
    }) + "\n";
    writeFileSync(logFile, historyLine + doneLine, "utf8");

    await new Promise((r) => setTimeout(r, 180));
    watcher.stop();
    expect(spoken.length).toBe(1);
    expect(spoken[0].agentId).toBe("antigravity");
    expect(spoken[0].text).toBe("整文件重写后依然精准朗读。");
    expect(store.getLastReply("antigravity")?.text).toBe("整文件重写后依然精准朗读。");
  });
});

describe("server API & custom TTS synthesis", () => {
  test("dashboard server authenticates tokens, tracks foreground, and replays muted agent", async () => {
    const dir = makeTempDir();
    const store = createVoiceStore({ dataDirectory: dir });
    store.updateAgent("codex", { attached: true, speaking: true });
    store.setLastReply("codex", "上次没听清的那句话。", "gateway:responses");

    const replayed = [];
    const engine = {
      stop: () => {},
      getPlaybackStatus: () => ({ speaking: false, agentId: "", queued: 0 }),
      speak: async (arg) => {
        replayed.push(arg);
        return { ok: true };
      },
    };
    const srv = createVoiceServer({ store, engine, options: { panelPort: 0 } });
    try {
      const { port, uiToken, ballToken } = srv.info();
      expect(port).toBeGreaterThan(0);

      // Unauthenticated request rejected
      const unauth = await fetch(`http://127.0.0.1:${port}/api/ball/state`);
      expect(unauth.status).toBe(403);

      // Floating ball reports foreground agent
      const fgRes = await fetch(`http://127.0.0.1:${port}/api/ball/foreground`, {
        method: "POST",
        headers: { Authorization: `Bearer ${ballToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ agentId: "codex" }),
      });
      expect(fgRes.status).toBe(200);
      expect(store.getForegroundState().agentId).toBe("codex");

      // Ball toggles codex speaking -> false
      const toggled = await fetch(`http://127.0.0.1:${port}/api/ball/toggle`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${ballToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ agentId: "codex", speaking: false }),
      });
      expect(toggled.status).toBe(200);
      const ballJson = await toggled.json();
      expect(ballJson.agents.find((a) => a.id === "codex").speaking).toBe(false);
      expect(ballJson.agents.find((a) => a.id === "codex").hasLastReply).toBe(true);

      // Even while muted, clicking Replay on the hover pill replays the last reply
      const rep = await fetch(`http://127.0.0.1:${port}/api/replay`, {
        method: "POST",
        headers: { Authorization: `Bearer ${ballToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ agentId: "codex" }),
      });
      expect(rep.status).toBe(200);
      expect(replayed.length).toBe(1);
      expect(replayed[0].force).toBe(true);
      expect(replayed[0].text).toBe("上次没听清的那句话。");

      // Dashboard reads the synced state
      const dash = await fetch(`http://127.0.0.1:${port}/api/state`, {
        headers: { Authorization: `Bearer ${uiToken}` },
      });
      expect(dash.status).toBe(200);
      const dashJson = await dash.json();
      expect(dashJson.config.agents.find((a) => a.id === "codex").speaking).toBe(false);
      expect(dashJson.lastReplies.codex.hasReply).toBe(true);

      // Per-agent independent floating ball positions (window mode + input-box dock mode)
      const pos1 = await fetch(`http://127.0.0.1:${port}/api/ball/offset`, {
        method: "POST",
        headers: { Authorization: `Bearer ${ballToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ agentId: "codex", ballPosition: { anchor: "tl", offsetX: 342, offsetY: 128 } }),
      });
      expect(pos1.status).toBe(200);
      const pos1Json = await pos1.json();
      expect(pos1Json.agents.find((a) => a.id === "codex").ballPosition).toEqual({ mode: "window", anchor: "tl", offsetX: 342, offsetY: 128 });
      expect(pos1Json.agents.find((a) => a.id === "claude-desktop").ballPosition).toBeNull();

      const pos2 = await fetch(`http://127.0.0.1:${port}/api/ball/offset`, {
        method: "POST",
        headers: { Authorization: `Bearer ${ballToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          agentId: "claude-desktop",
          ballPosition: { mode: "input", side: "right", offsetX: 14, offsetY: 0, fallback: { anchor: "br", offsetX: 24, offsetY: 78 } },
        }),
      });
      expect(pos2.status).toBe(200);
      const pos2Json = await pos2.json();
      expect(pos2Json.agents.find((a) => a.id === "codex").ballPosition).toEqual({ mode: "window", anchor: "tl", offsetX: 342, offsetY: 128 });
      expect(pos2Json.agents.find((a) => a.id === "claude-desktop").ballPosition).toEqual({
        mode: "input",
        side: "right",
        offsetX: 14,
        offsetY: 0,
        fallback: { anchor: "br", offsetX: 24, offsetY: 78 },
      });

      // Reset single agent ball position without affecting other agents
      const rst1 = await fetch(`http://127.0.0.1:${port}/api/ball/offset`, {
        method: "POST",
        headers: { Authorization: `Bearer ${ballToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ agentId: "codex", reset: true }),
      });
      expect(rst1.status).toBe(200);
      const rst1Json = await rst1.json();
      expect(rst1Json.agents.find((a) => a.id === "codex").ballPosition).toBeNull();
      expect(rst1Json.agents.find((a) => a.id === "claude-desktop").ballPosition.mode).toBe("input");

      // Reload from disk verifies persistence
      const reloaded = createVoiceStore({ dataDirectory: dir });
      expect(reloaded.getAgent("codex").ballPosition).toBeNull();
      expect(reloaded.getAgent("claude-desktop").ballPosition).toEqual({
        mode: "input",
        side: "right",
        offsetX: 14,
        offsetY: 0,
        fallback: { anchor: "br", offsetX: 24, offsetY: 78 },
      });
    } finally {
      srv.close();
    }
  });

  test("synthesizes via mock Fish Audio, OpenAI-compat, and custom HTTP json_base64", async () => {
    const fakeMp3 = Buffer.alloc(256, 0x55);
    const mock = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/v1/tts") {
          expect(req.headers.get("model")).toBe("s3-pro-free");
          expect(req.headers.get("authorization")).toBe("Bearer test-key");
          const body = await req.json();
          expect(body.reference_id).toBe("voice-123");
          return new Response(fakeMp3, { status: 200 });
        }
        if (url.pathname === "/v1/audio/speech") {
          const body = await req.json();
          expect(body.input).toBe("测试兼容接口");
          return new Response(fakeMp3, { status: 200 });
        }
        if (url.pathname === "/custom") {
          return Response.json({ data: { audio: fakeMp3.toString("base64") } });
        }
        return new Response("not found", { status: 404 });
      },
    });
    try {
      const base = `http://127.0.0.1:${mock.port}`;
      const f1 = await synthesizeToFile({
        type: "fish",
        apiBase: `${base}/v1/tts`,
        apiKey: "test-key",
        model: "s3-pro-free",
        voice: "voice-123",
        format: "mp3",
      }, "你好");
      expect(f1.endsWith(".mp3")).toBe(true);
      rmSync(f1, { force: true });

      const f2 = await synthesizeToFile({
        type: "openai_compat",
        apiBase: `${base}/v1`,
        apiKey: "k2",
        model: "my-model",
        voice: "anna",
        format: "mp3",
      }, "测试兼容接口");
      expect(f2.endsWith(".mp3")).toBe(true);
      rmSync(f2, { force: true });

      const f3 = await synthesizeToFile({
        type: "custom_http",
        method: "POST",
        apiBase: `${base}/custom`,
        apiKey: "k3",
        model: "m3",
        voice: "v3",
        headers: { Authorization: "Bearer ${api_key}" },
        bodyTemplate: { prompt: "${text}", speaker: "${voice}" },
        responseType: "json_base64",
        responseField: "data.audio",
        format: "mp3",
      }, "测试自定义协议");
      expect(f3.endsWith(".mp3")).toBe(true);
      rmSync(f3, { force: true });
    } finally {
      mock.stop(true);
    }
  });

  test("resolves /v1 automatically without duplicating and supports disabling autoAppendV1", () => {
    expect(resolveEndpointUrl("https://api.example.com", "openai_compat", true, "tts"))
      .toBe("https://api.example.com/v1/audio/speech");
    expect(resolveEndpointUrl("https://api.example.com/v1", "openai_compat", true, "tts"))
      .toBe("https://api.example.com/v1/audio/speech");
    expect(resolveEndpointUrl("https://api.fish.audio/compat/v1", "openai_chat", true, "tts"))
      .toBe("https://api.fish.audio/compat/v1/chat/completions");
    expect(resolveEndpointUrl("https://api.siliconflow.cn/v1/audio/speech", "openai_compat", true, "tts"))
      .toBe("https://api.siliconflow.cn/v1/audio/speech");
    expect(resolveEndpointUrl("https://api.siliconflow.cn/v1/audio/speech", "openai_compat", true, "models"))
      .toBe("https://api.siliconflow.cn/v1/models");
    expect(resolveEndpointUrl("https://api.example.com/api/v4", "openai_chat", false, "tts"))
      .toBe("https://api.example.com/api/v4/chat/completions");
    expect(resolveEndpointUrl("https://api.example.com", "openai_responses", true, "tts"))
      .toBe("https://api.example.com/v1/responses");
    expect(resolveEndpointUrl("https://api.example.com", "anthropic_messages", true, "tts"))
      .toBe("https://api.example.com/v1/messages");

    expect(sanitizeEdgeRate("")).toBe("+0%");
    expect(sanitizeEdgeRate("15")).toBe("+15%");
    expect(sanitizeEdgeRate("-20%")).toBe("-20%");
    expect(sanitizeEdgePitch("")).toBe("+0Hz");
    expect(sanitizeEdgePitch("5hz")).toBe("+5Hz");
    expect(formatPythonError("Traceback (most recent call last):\n  File \"<string>\", line 6\nValueError: Invalid rate"))
      .toContain("ValueError: Invalid rate");
  });

  test("supports chat/completions (MiMo & OpenAI), responses, anthropic messages, and model/voice fetching", async () => {
    const fakeWav = Buffer.alloc(256, 0x44);
    const fakeB64 = fakeWav.toString("base64");
    const mock = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/v1/models") {
          return Response.json({
            data: [{ id: "gpt-5" }, { id: "mimo-v2.5-tts" }, { id: "tts-1" }],
          });
        }
        if (url.pathname === "/v1/audio/voice/list") {
          return Response.json({
            result: [{ uri: "custom:alice", customName: "Alice自定义" }],
          });
        }
        if (url.pathname === "/v1/chat/completions") {
          const body = await req.json();
          if (body.model === "mimo-v2.5-tts") {
            expect(body.messages.at(-1).role).toBe("assistant");
            expect(body.messages.at(-1).content).toBe("你好小米");
          } else {
            expect(body.messages.at(-1).role).toBe("user");
            expect(body.modalities).toEqual(["text", "audio"]);
          }
          return Response.json({
            choices: [{ message: { audio: { data: fakeB64, format: "wav" } } }],
          });
        }
        if (url.pathname === "/v1/responses") {
          return Response.json({
            output: [{ type: "message", content: [{ type: "output_audio", audio: { data: fakeB64, format: "mp3" } }] }],
          });
        }
        if (url.pathname === "/v1/messages") {
          expect(req.headers.get("x-api-key")).toBe("ant-key");
          expect(req.headers.get("anthropic-version")).toBe("2023-06-01");
          return Response.json({
            content: [{ type: "audio", source: { type: "base64", data: fakeB64 }, format: "mp3" }],
          });
        }
        return new Response("not found", { status: 404 });
      },
    });
    try {
      const base = `http://127.0.0.1:${mock.port}`;

      // Model discovery puts TTS models first
      const mRes = await fetchModelsForProfile({ type: "openai_chat", apiBase: base, autoAppendV1: true, apiKey: "k" });
      expect(mRes.ok).toBe(true);
      expect(mRes.models[0].id).toBe("mimo-v2.5-tts");

      // Voice discovery reads server endpoint
      const vRes = await fetchVoicesForProfile({ type: "openai_compat", apiBase: base, autoAppendV1: true, apiKey: "k" });
      expect(vRes.ok).toBe(true);
      expect(vRes.voices[0].id).toBe("custom:alice");

      // MiMo assistant-role chat/completions synthesis
      const fMimo = await synthesizeToFile({
        type: "openai_chat",
        apiBase: base,
        autoAppendV1: true,
        apiKey: "k",
        model: "mimo-v2.5-tts",
        voice: "茉莉",
        format: "wav",
      }, "你好小米");
      expect(fMimo.endsWith(".wav")).toBe(true);
      rmSync(fMimo, { force: true });

      // OpenAI Responses synthesis
      const fResp = await synthesizeToFile({
        type: "openai_responses",
        apiBase: base,
        autoAppendV1: true,
        apiKey: "k",
        model: "gpt-4o-audio-preview",
        voice: "alloy",
        format: "mp3",
      }, "测试 Responses");
      expect(fResp.endsWith(".mp3")).toBe(true);
      rmSync(fResp, { force: true });

      // Anthropic Messages synthesis
      const fAnt = await synthesizeToFile({
        type: "anthropic_messages",
        apiBase: base,
        autoAppendV1: true,
        apiKey: "ant-key",
        model: "claude-audio",
        format: "mp3",
      }, "测试 Messages");
      expect(fAnt.endsWith(".mp3")).toBe(true);
      rmSync(fAnt, { force: true });
    } finally {
      mock.stop(true);
    }
  });

  test("Fix 1A: ignores historical new transcript while speaking fresh brand-new session reply", async () => {
    const dir = makeTempDir();
    const brain = join(dir, "brain");
    mkdirSync(brain, { recursive: true });

    const store = createVoiceStore({ dataDirectory: dir });
    store.updateConfig({ antigravityBrainDir: brain });
    store.updateAgent("antigravity", { attached: true, speaking: true });
    store.setForegroundAgent("antigravity");

    const spoken = [];
    const stoppedAgents = [];
    const watcher = createAntigravityWatcher({
      store,
      engine: {
        speak: async (arg) => { spoken.push(arg); return { ok: true }; },
        stopAgent: (aid) => { stoppedAgents.push(aid); },
      },
      pollMs: 50,
    });
    watcher.sync();
    await new Promise((r) => setTimeout(r, 90));

    // Historical session added AFTER startup (old created_at) must neither speak nor trigger stopOnNewMessage
    const oldLogDir = join(brain, "conv-old", ".system_generated", "logs");
    mkdirSync(oldLogDir, { recursive: true });
    const oldLog = join(oldLogDir, "transcript.jsonl");
    const oldTs = new Date(Date.now() - 10 * 60_000).toISOString();
    const oldLine1 = JSON.stringify({ step_index: 1, type: "USER_INPUT", status: "DONE", created_at: oldTs, content: "旧问题" }) + "\n";
    const oldLine2 = JSON.stringify({ step_index: 2, type: "PLANNER_RESPONSE", status: "DONE", created_at: oldTs, content: "旧历史回复绝不能朗读" }) + "\n";
    writeFileSync(oldLog, oldLine1 + oldLine2, "utf8");
    await new Promise((r) => setTimeout(r, 140));
    expect(spoken.length).toBe(0);
    expect(stoppedAgents.length).toBe(0);

    // Subsequent genuinely new reply appended to that same session SHOULD be spoken
    const nowTs = new Date().toISOString();
    appendFileSync(oldLog, JSON.stringify({ step_index: 3, type: "PLANNER_RESPONSE", status: "DONE", created_at: nowTs, content: "这是恢复后的新回复。" }) + "\n", "utf8");
    await new Promise((r) => setTimeout(r, 140));
    expect(spoken.length).toBe(1);
    expect(spoken[0].text).toBe("这是恢复后的新回复。");

    // Brand-new session created AFTER startup with fresh timestamps SHOULD speak its fast first reply
    const freshLogDir = join(brain, "conv-fresh", ".system_generated", "logs");
    mkdirSync(freshLogDir, { recursive: true });
    const freshLog = join(freshLogDir, "transcript.jsonl");
    const freshTs = new Date().toISOString();
    writeFileSync(
      freshLog,
      JSON.stringify({ step_index: 0, type: "USER_INPUT", status: "DONE", created_at: freshTs, content: "你好" }) + "\n" +
      JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", created_at: freshTs, content: "你好，这是新会话首条快速回复。" }) + "\n",
      "utf8"
    );
    await new Promise((r) => setTimeout(r, 140));
    watcher.stop();
    expect(spoken.length).toBe(2);
    expect(spoken[1].text).toBe("你好，这是新会话首条快速回复。");
  });

  test("Fix 2: recognizes OpenAI Responses string input as user message and detects aux string input", () => {
    expect(isRealUserMessageRequest({ model: "gpt-5", input: "你好，帮我查一下" })).toBe(true);
    expect(isRealUserMessageRequest({ model: "gpt-5", input: "   " })).toBe(false);
    expect(isAuxiliaryRequestBody({ model: "gpt-5", input: "[SUGGESTION MODE: Suggest what the user might naturally type next into Claude Code.]" })).toBe(true);
    expect(isRealUserMessageRequest({ model: "gpt-5", input: "[SUGGESTION MODE: Suggest what the user might naturally type next into Claude Code.]" })).toBe(false);
  });

  test("Fix 3: toolCallTurnMode toggles between skipping and speaking text+tool turns while keeping pure tool turns silent", async () => {
    const dir = makeTempDir();
    const brain = join(dir, "brain");
    mkdirSync(brain, { recursive: true });
    const store = createVoiceStore({ dataDirectory: dir });
    store.updateConfig({ antigravityBrainDir: brain });
    store.updateAgent("codex", { attached: true, speaking: true });
    store.updateAgent("antigravity", { attached: true, speaking: true });
    store.setForegroundAgent("codex");

    // Default mode is "skip" (quiet)
    expect(store.getConfig().toolCallTurnMode).toBe("skip");
    expect(store.getConfig().skipToolOnlyTurns).toBe(true);

    // Legacy boolean patch maps cleanly to toolCallTurnMode
    store.updateConfig({ skipToolOnlyTurns: false });
    expect(store.getConfig().toolCallTurnMode).toBe("speak_text");
    expect(store.getConfig().skipToolOnlyTurns).toBe(false);
    store.updateConfig({ skipToolOnlyTurns: true });
    expect(store.getConfig().toolCallTurnMode).toBe("skip");

    const spoken = [];
    const hooks = createVoiceHooks(() => ({
      store,
      engine: {
        getPlaybackStatus: () => ({ speaking: false, agentId: "", queued: 0 }),
        speak: async (arg) => { spoken.push(arg); return { ok: true }; },
      },
    }));

    const textAndToolReply = {
      stop_reason: "tool_use",
      content: [
        { type: "text", text: "我先帮你看一下代码。" },
        { type: "tool_use", id: "t1", name: "read_file", input: {} },
      ],
    };
    const pureToolReply = {
      stop_reason: "tool_use",
      content: [{ type: "tool_use", id: "t2", name: "read_file", input: {} }],
    };

    // Quiet mode skips text+tool turn
    await hooks.onResponse(textAndToolReply, { agent: "codex", protocol: "anthropic", success: true });
    expect(spoken.length).toBe(0);

    // Process broadcast mode speaks text+tool text, but keeps pure tool turn silent
    store.updateConfig({ toolCallTurnMode: "speak_text" });
    await hooks.onResponse(pureToolReply, { agent: "codex", protocol: "anthropic", success: true });
    expect(spoken.length).toBe(0);
    await hooks.onResponse(textAndToolReply, { agent: "codex", protocol: "anthropic", success: true });
    expect(spoken.length).toBe(1);
    expect(spoken[0].text).toBe("我先帮你看一下代码。");

    // Verify agy-watcher respects toolCallTurnMode too
    store.setForegroundAgent("antigravity");
    const logDir = join(brain, "conv-tool", ".system_generated", "logs");
    mkdirSync(logDir, { recursive: true });
    const logFile = join(logDir, "transcript.jsonl");
    const baseTs = new Date(Date.now() - 60_000).toISOString();
    writeFileSync(logFile, JSON.stringify({ step_index: 0, type: "USER_INPUT", status: "DONE", created_at: baseTs, content: "查文件" }) + "\n", "utf8");
    const watcher = createAntigravityWatcher({
      store,
      engine: { speak: async (arg) => { spoken.push(arg); return { ok: true }; } },
      pollMs: 50,
    });
    watcher.sync();
    await new Promise((r) => setTimeout(r, 80));

    const tsNow = new Date().toISOString();
    appendFileSync(
      logFile,
      JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", created_at: tsNow, content: "正在读取日志。", tool_calls: [{ name: "read_file" }] }) + "\n",
      "utf8"
    );
    await new Promise((r) => setTimeout(r, 150));
    expect(spoken.length).toBe(2);
    expect(spoken[1].agentId).toBe("antigravity");
    expect(spoken[1].text).toBe("正在读取日志。");

    store.updateConfig({ toolCallTurnMode: "skip" });
    appendFileSync(
      logFile,
      JSON.stringify({ step_index: 2, type: "PLANNER_RESPONSE", status: "DONE", created_at: new Date().toISOString(), content: "安静模式下不该念。", tool_calls: [{ name: "read_file" }] }) + "\n",
      "utf8"
    );
    await new Promise((r) => setTimeout(r, 150));
    watcher.stop();
    expect(spoken.length).toBe(2);
  });

  test("Fix 4: staged timeouts allow slow continuous streams while timing out stalled bodies and honoring abort", async () => {
    // 4a: Slow continuous stream succeeds because each chunk resets idle timeout
    const slowStreamServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch() {
        await new Promise((r) => setTimeout(r, 80));
        const stream = new ReadableStream({
          async start(controller) {
            for (let i = 0; i < 6; i++) {
              await new Promise((r) => setTimeout(r, 50));
              controller.enqueue(new Uint8Array(32).fill(i + 1));
            }
            controller.close();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "Content-Type": "audio/mpeg" },
        });
      },
    });
    try {
      const f = await synthesizeToFile({
        type: "openai_compat",
        apiBase: `http://127.0.0.1:${slowStreamServer.port}/v1`,
        apiKey: "k",
        model: "tts-1",
        voice: "alloy",
        format: "mp3",
      }, "流式慢传输测试", undefined, { headerTimeoutMs: 200, idleTimeoutMs: 150, totalTimeoutMs: 2000 });
      expect(f.endsWith(".mp3")).toBe(true);
      rmSync(f, { force: true });
    } finally {
      slowStreamServer.stop(true);
    }

    // 4b: Mid-body stall times out promptly with idleTimeoutMs
    const stallServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array([0x01, 0x02, 0x03]));
            // Intentionally keep body open without closing
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "Content-Type": "audio/mpeg" },
        });
      },
    });
    try {
      const startedIdle = Date.now();
      let idleErr = null;
      try {
        await synthesizeToFile({
          type: "openai_compat",
          apiBase: `http://127.0.0.1:${stallServer.port}/v1`,
          apiKey: "k",
          model: "tts-1",
          voice: "alloy",
          format: "mp3",
        }, "空闲超时测试", undefined, { headerTimeoutMs: 500, idleTimeoutMs: 120, totalTimeoutMs: 2000 });
      } catch (err) {
        idleErr = err;
      }
      expect(idleErr).not.toBeNull();
      expect(String(idleErr?.message || idleErr)).toContain("响应体接收超时");
      expect(Date.now() - startedIdle).toBeLessThan(1000);

      // 4c: External abort cancels immediately during body stall
      const ac = new AbortController();
      const started = Date.now();
      const timer = setTimeout(() => ac.abort(new Error("user_stop")), 120);
      let caught = null;
      try {
        await synthesizeToFile({
          type: "openai_compat",
          apiBase: `http://127.0.0.1:${stallServer.port}/v1`,
          apiKey: "k",
          model: "tts-1",
          voice: "alloy",
          format: "mp3",
        }, "卡住测试", ac.signal);
      } catch (err) {
        caught = err;
      } finally {
        clearTimeout(timer);
      }
      const elapsed = Date.now() - started;
      expect(caught).not.toBeNull();
      expect(elapsed).toBeLessThan(1500);
    } finally {
      stallServer.stop(true);
    }
  });

  test("Fix 5: stopped playback is marked aborted (not ok) and non-zero player exit is recorded as error", async () => {
    const dir = makeTempDir();
    const store = createVoiceStore({ dataDirectory: dir });
    store.updateAgent("codex", { attached: true, speaking: true });

    // 5a: Stopped mid-playback must return aborted and NOT add "ok" history
    const tempFile = join(dir, "dummy.mp3");
    writeFileSync(tempFile, Buffer.alloc(16, 1));
    let signalPlaybackStarted;
    const playbackStarted = new Promise((r) => { signalPlaybackStarted = r; });

    const abortEngine = createVoiceEngine({
      store,
      synthesize: async () => tempFile,
      playFile: async (_filePath, job) => {
        signalPlaybackStarted();
        await new Promise((resolve) => {
          const t = setTimeout(resolve, 5000);
          job.controller.signal.addEventListener("abort", () => {
            clearTimeout(t);
            resolve();
          }, { once: true });
        });
      },
    });

    const p = abortEngine.speak({ agentId: "codex", text: "播放中被停止", source: "test", force: true });
    await playbackStarted;
    abortEngine.stop();
    const abortRes = await p;
    expect(abortRes.ok).toBe(false);
    expect(abortRes.aborted).toBe(true);
    expect(store.getHistory().length).toBe(0);

    // 5b: Real playAudioFile failing with non-zero exit code records error history
    const prevFfplay = process.env.MAGPIE_VOICE_FFPLAY;
    const tempFile2 = join(dir, "dummy2.mp3");
    writeFileSync(tempFile2, Buffer.alloc(16, 2));
    // python.exe rejects "-nodisp" immediately with exit code 2
    const failingExe = "C:\\Python314\\python.exe";
    process.env.MAGPIE_VOICE_FFPLAY = failingExe;
    try {
      const failEngine = createVoiceEngine({
        store,
        synthesize: async () => tempFile2,
      });
      const failRes = await failEngine.speak({ agentId: "codex", text: "播放异常退出", source: "test", force: true });
      expect(failRes.ok).toBe(false);
      expect(failRes.aborted).toBe(false);
      expect(store.getHistory().length).toBe(1);
      expect(store.getHistory()[0].status).toBe("error");
      expect(store.getHistory()[0].error).toContain("退出码");
    } finally {
      if (prevFfplay === undefined) delete process.env.MAGPIE_VOICE_FFPLAY;
      else process.env.MAGPIE_VOICE_FFPLAY = prevFfplay;
    }
  });

  test("Fix 6: restricts ballToken to ball/stop/replay endpoints and strips state from ball replay", async () => {
    const dir = makeTempDir();
    const store = createVoiceStore({ dataDirectory: dir });
    store.updateAgent("codex", { attached: true, speaking: true });
    store.updateConfig({
      profiles: [
        ...store.getConfig().profiles,
        { id: "secret-p", name: "Secret", type: "openai_compat", apiBase: "https://example.com", apiKey: "sk-super-secret", model: "tts-1", voice: "alloy" },
      ],
    });
    store.setLastReply("codex", "可重播文本", "gateway:responses");

    const engine = {
      stop: () => {},
      getPlaybackStatus: () => ({ speaking: false, agentId: "", queued: 0 }),
      speak: async () => ({ ok: true, profileId: "secret-p" }),
    };
    const srv = createVoiceServer({ store, engine, options: { panelPort: 0 } });
    try {
      const { port, uiToken, ballToken } = srv.info();
      const base = `http://127.0.0.1:${port}`;
      const ballHeaders = { Authorization: `Bearer ${ballToken}`, "Content-Type": "application/json" };
      const uiHeaders = { Authorization: `Bearer ${uiToken}`, "Content-Type": "application/json" };

      // Forbidden for ballToken
      for (const [method, path, body] of [
        ["GET", "/api/state"],
        ["PUT", "/api/config", { enabled: false }],
        ["POST", "/api/agents/codex", { speaking: false }],
        ["POST", "/api/profiles/models", { profile: { type: "edge" } }],
        ["POST", "/api/profiles/voices", { profile: { type: "edge" } }],
        ["POST", "/api/test", { text: "hi" }],
        ["POST", "/api/speak", { text: "hi" }],
      ]) {
        const res = await fetch(`${base}${path}`, {
          method,
          headers: ballHeaders,
          ...(body ? { body: JSON.stringify(body) } : {}),
        });
        expect(res.status).toBe(403);
      }

      // Allowed for ballToken, without leaking full state or API keys
      expect((await fetch(`${base}/api/ball/state`, { headers: ballHeaders })).status).toBe(200);
      expect((await fetch(`${base}/api/stop`, { method: "POST", headers: ballHeaders })).status).toBe(200);
      const ballReplay = await fetch(`${base}/api/replay`, {
        method: "POST",
        headers: ballHeaders,
        body: JSON.stringify({ agentId: "codex" }),
      });
      expect(ballReplay.status).toBe(200);
      const ballReplayText = await ballReplay.text();
      expect(ballReplayText).not.toContain("sk-super-secret");
      expect(JSON.parse(ballReplayText).state).toBeUndefined();

      // uiToken still has full access including state in replay
      expect((await fetch(`${base}/api/state`, { headers: uiHeaders })).status).toBe(200);
      const uiReplay = await fetch(`${base}/api/replay`, {
        method: "POST",
        headers: uiHeaders,
        body: JSON.stringify({ agentId: "codex" }),
      });
      expect(uiReplay.status).toBe(200);
      expect(JSON.parse(await uiReplay.text()).state).toBeDefined();
    } finally {
      srv.close();
    }
  });

  test("pick_chat_input_rect shows only on chat pages and rejects marketplace/settings/search/offscreen inputs", () => {
    const pyScript = [
      "import json, sys",
      "with open(sys.argv[1], 'r', encoding='utf-8') as f:",
      "    src = f.read()",
      "ns = {}",
      "exec(src[:src.index('class FloatingBallApp')], ns)",
      "pick = ns['pick_chat_input_rect']",
      "win = (0, 0, 3072, 1836)",
      "scale = 1.75",
      "cases = {",
      "    'dsh_chat': pick([(50004, '搜索会话', '', 'GAkraW_searchInput', '搜索会话', 0, (368, 826, 377, 863)), (50004, '发消息或创建任务, / 调用指令, @ 文件或对话', '', 'GRgSLq_input', '', 0, (1198, 1615, 2369, 1680))], win, scale),",
      "    'dsh_market': pick([(50004, '搜索会话', '', 'GAkraW_searchInput', '搜索会话', 0, (368, 826, 377, 863)), (50004, '搜索插件', '', 'searchInput', '', 0, (400, 300, 1800, 370))], win, scale),",
      "    'agy_chat': pick([(50003, '消息输入框', '', 'max-h-[300px] rounded-md cursor-text', '', 0, (880, 1520, 2194, 1592))], win, scale),",
      "    'agy_market': pick([(50004, '搜索插件...', '', 'search-box', '', 0, (320, 400, 2400, 470))], win, scale),",
      "    'codex_chat': pick([(50004, '和 Codex 一起工作', '', 'ProseMirror', '', 0, (1136, 1670, 2384, 1740))], win, scale),",
      "    'claude_new_center': pick([(50004, '提示', '', '', '', 0, (840, 920, 2230, 1020))], win, scale),",
      "    'claude_active_bottom': pick([(50004, '提示', '', '', '', 0, (840, 1640, 2230, 1720))], win, scale),",
      "    'settings_inputs': pick([(50004, 'API Key', '', '', '', 0, (900, 900, 2100, 970)), (50004, 'Proxy URL', '', '', '', 0, (900, 1100, 2100, 1170)), (50004, '搜索设置', '', '', '', 0, (900, 1300, 2100, 1370)), (50004, '筛选模型', '', '', '', 0, (900, 1500, 2100, 1570))], win, scale),",
      "    'offscreen_chat': pick([(50004, '发消息或创建任务', '', 'GRgSLq_input', '', 1, (1198, 1615, 2369, 1680))], win, scale),",
      "    'unnamed_bottom_composer': pick([(50004, '', '', '', '', 0, (950, 1620, 2000, 1690))], win, scale),",
      "}",
      "print(json.dumps({k: (list(v) if v else None) for k, v in cases.items()}))",
    ].join("\n");
    const proc = Bun.spawnSync(["python", "-c", pyScript, join(import.meta.dir, "..", "src", "floating_ball.pyw")]);
    expect(proc.exitCode).toBe(0);
    const out = JSON.parse(new TextDecoder().decode(proc.stdout).trim());
    expect(out.dsh_chat).toEqual([1198, 1615, 2369, 1680]);
    expect(out.dsh_market).toBeNull();
    expect(out.agy_chat).toEqual([880, 1520, 2194, 1592]);
    expect(out.agy_market).toBeNull();
    expect(out.codex_chat).toEqual([1136, 1670, 2384, 1740]);
    expect(out.claude_new_center).toEqual([840, 920, 2230, 1020]);
    expect(out.claude_active_bottom).toEqual([840, 1640, 2230, 1720]);
    expect(out.settings_inputs).toBeNull();
    expect(out.offscreen_chat).toBeNull();
    expect(out.unnamed_bottom_composer).toEqual([950, 1620, 2000, 1690]);
  });
});
