import { describe, test, expect, afterEach } from "bun:test";
import { appendFileSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { cleanTextForSpeech, extractReplyPayload, normalizeAgentId } from "../src/text-extractor.mjs";
import { createVoiceStore } from "../src/store.mjs";
import { createVoiceHooks } from "../src/hooks.mjs";
import { createAntigravityWatcher } from "../src/agy-watcher.mjs";
import { createVoiceServer } from "../src/server.mjs";
import { synthesizeToFile } from "../src/tts.mjs";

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
  });
});

describe("hooks.onResponse", () => {
  test("speaks only for attached+speaking agents and skips tool-only replies", async () => {
    const dir = makeTempDir();
    const store = createVoiceStore({ dataDirectory: dir });
    store.updateAgent("codex", { attached: true, speaking: true });

    const spoken = [];
    const fakeHost = {
      store,
      engine: {
        speak: async (arg) => {
          spoken.push(arg);
          return { ok: true };
        },
      },
    };
    const hooks = createVoiceHooks(() => fakeHost);
    expect(typeof hooks.onRequest).toBe("function");
    expect(await hooks.onRequest({ model: "test" }, {})).toBeUndefined();

    // Unchecked claude-desktop should not speak
    await hooks.onResponse(
      { stop_reason: "end_turn", content: [{ type: "text", text: "不该朗读" }] },
      { agent: "claude-desktop", protocol: "anthropic", success: true }
    );
    expect(spoken.length).toBe(0);

    // Checked codex tool-only turn should be skipped
    await hooks.onResponse(
      { output: [{ type: "function_call", name: "shell" }] },
      { agent: "codex", protocol: "responses", success: true }
    );
    expect(spoken.length).toBe(0);

    // Checked codex final text turn should speak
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
  test("ignores historical lines and speaks newly appended PLANNER_RESPONSE only", async () => {
    const dir = makeTempDir();
    const brain = join(dir, "brain");
    const logDir = join(brain, "conv-1", ".system_generated", "logs");
    mkdirSync(logDir, { recursive: true });
    const logFile = join(logDir, "transcript.jsonl");
    writeFileSync(
      logFile,
      JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", content: "历史消息不应朗读" }) + "\n",
      "utf8"
    );

    const store = createVoiceStore({ dataDirectory: dir });
    store.updateConfig({ antigravityBrainDir: brain });
    store.updateAgent("antigravity", { attached: true, speaking: true });

    const spoken = [];
    const watcher = createAntigravityWatcher({
      store,
      engine: { speak: async (arg) => { spoken.push(arg); return { ok: true }; } },
      pollMs: 60,
    });
    watcher.sync();

    // Wait briefly — historical line must NOT trigger speech
    await new Promise((r) => setTimeout(r, 120));
    expect(spoken.length).toBe(0);

    // Append a tool-call response (ignored) and a final response (spoken)
    appendFileSync(
      logFile,
      JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [{ name: "read_file" }] }) + "\n" +
      JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", content: "新回复应该立刻朗读。" }) + "\n",
      "utf8"
    );

    await new Promise((r) => setTimeout(r, 200));
    watcher.stop();
    expect(spoken.length).toBe(1);
    expect(spoken[0].agentId).toBe("antigravity");
    expect(spoken[0].text).toBe("新回复应该立刻朗读。");
  });
});

describe("server API & custom TTS synthesis", () => {
  test("dashboard server authenticates tokens and syncs ball toggle state", async () => {
    const dir = makeTempDir();
    const store = createVoiceStore({ dataDirectory: dir });
    store.updateAgent("codex", { attached: true, speaking: true });
    const engine = {
      stop: () => {},
      getPlaybackStatus: () => ({ speaking: false, agentId: "", queued: 0 }),
      speak: async () => ({ ok: true }),
    };
    const srv = createVoiceServer({ store, engine, options: { panelPort: 0 } });
    try {
      const { port, uiToken, ballToken } = srv.info();
      expect(port).toBeGreaterThan(0);

      // Unauthenticated request rejected
      const unauth = await fetch(`http://127.0.0.1:${port}/api/ball/state`);
      expect(unauth.status).toBe(403);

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

      // Dashboard reads the synced state
      const dash = await fetch(`http://127.0.0.1:${port}/api/state`, {
        headers: { Authorization: `Bearer ${uiToken}` },
      });
      expect(dash.status).toBe(200);
      const dashJson = await dash.json();
      expect(dashJson.config.agents.find((a) => a.id === "codex").speaking).toBe(false);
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
});
