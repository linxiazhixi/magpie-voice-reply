// Extract human-facing assistant reply text across LLM wire protocols
// (OpenAI Responses, Anthropic Messages, OpenAI Chat Completions, Gemini,
// and Antigravity local transcript entries) and clean it for natural TTS.

function isObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function collectTextParts(parts) {
  if (typeof parts === "string") return parts;
  if (!Array.isArray(parts)) return "";
  const chunks = [];
  for (const part of parts) {
    if (typeof part === "string") {
      chunks.push(part);
      continue;
    }
    if (!isObject(part)) continue;
    // Skip thinking / reasoning / tool call blocks
    const t = String(part.type || "").toLowerCase();
    if (t === "thinking" || t === "redacted_thinking" || t === "reasoning" || t === "tool_use" || t === "tool_call" || t === "function_call") {
      continue;
    }
    if (part.thought === true) continue;
    if (typeof part.text === "string") {
      chunks.push(part.text);
    } else if (typeof part.output_text === "string") {
      chunks.push(part.output_text);
    } else if (typeof part.content === "string" && (t === "text" || t === "output_text" || t === "message" || !t)) {
      chunks.push(part.content);
    }
  }
  return chunks.join("\n").trim();
}

/**
 * Inspects a model reply object and extracts { text, hasToolCalls, protocol }.
 */
export function extractReplyPayload(rawReply, protocolHint = "") {
  if (typeof rawReply === "string") {
    return { text: rawReply.trim(), hasToolCalls: false, protocol: protocolHint || "raw" };
  }
  if (!isObject(rawReply)) {
    return { text: "", hasToolCalls: false, protocol: protocolHint || "unknown" };
  }

  // Unwrap wrapper objects such as { type: "response.completed", response: {...} }
  const reply = isObject(rawReply.response) ? rawReply.response : rawReply;

  // 1. OpenAI Responses API: reply.output[]
  if (Array.isArray(reply.output)) {
    let hasToolCalls = false;
    const messageTexts = [];
    for (const item of reply.output) {
      if (!isObject(item)) continue;
      const itemType = String(item.type || "").toLowerCase();
      if (itemType.includes("call") || itemType === "tool_use") {
        hasToolCalls = true;
        continue;
      }
      if (itemType === "reasoning" || itemType === "thinking") continue;
      if (itemType === "message" || item.role === "assistant") {
        const text = collectTextParts(item.content);
        if (text) messageTexts.push(text);
      } else if (typeof item.text === "string" && (itemType === "output_text" || itemType === "text")) {
        messageTexts.push(item.text);
      }
    }
    const joined = messageTexts.join("\n").trim() || (typeof reply.output_text === "string" ? reply.output_text.trim() : "");
    return { text: joined, hasToolCalls, protocol: protocolHint || "responses" };
  }

  // 2. OpenAI Chat Completions: reply.choices[]
  if (Array.isArray(reply.choices) && reply.choices.length > 0) {
    const first = reply.choices[0];
    const msg = isObject(first?.message) ? first.message : isObject(first?.delta) ? first.delta : null;
    const finish = String(first?.finish_reason || "").toLowerCase();
    const hasToolCalls = Boolean(
      finish === "tool_calls" ||
      finish === "function_call" ||
      (Array.isArray(msg?.tool_calls) && msg.tool_calls.length > 0) ||
      isObject(msg?.function_call)
    );
    const text = msg ? collectTextParts(msg.content) : (typeof first?.text === "string" ? first.text.trim() : "");
    return { text, hasToolCalls, protocol: protocolHint || "chat" };
  }

  // 3. Anthropic Messages API: reply.content[]
  if (Array.isArray(reply.content)) {
    const stopReason = String(reply.stop_reason || "").toLowerCase();
    const hasToolBlock = reply.content.some((b) => isObject(b) && String(b.type || "").toLowerCase() === "tool_use");
    const hasToolCalls = stopReason === "tool_use" || hasToolBlock;
    const text = collectTextParts(reply.content);
    return { text, hasToolCalls, protocol: protocolHint || "anthropic" };
  }

  // 4. Gemini API: reply.candidates[]
  if (Array.isArray(reply.candidates) && reply.candidates.length > 0) {
    const cand = reply.candidates[0];
    const parts = cand?.content?.parts;
    const hasToolCalls = Array.isArray(parts) && parts.some((p) => isObject(p) && isObject(p.functionCall));
    const text = collectTextParts(parts);
    return { text, hasToolCalls, protocol: protocolHint || "gemini" };
  }

  // 5. Generic flat text / content / output_text
  if (typeof reply.output_text === "string") {
    return { text: reply.output_text.trim(), hasToolCalls: false, protocol: protocolHint || "generic" };
  }
  if (typeof reply.text === "string") {
    return { text: reply.text.trim(), hasToolCalls: false, protocol: protocolHint || "generic" };
  }
  if (typeof reply.content === "string") {
    const hasToolCalls = Array.isArray(reply.tool_calls) && reply.tool_calls.length > 0;
    return { text: reply.content.trim(), hasToolCalls, protocol: protocolHint || "generic" };
  }

  return { text: "", hasToolCalls: false, protocol: protocolHint || "unknown" };
}

/**
 * Clean markdown, code fences, links, file paths, and noisy punctuation for natural speech.
 */
export function cleanTextForSpeech(rawText, options = {}) {
  const {
    stripCodeBlocks = true,
    stripUrls = true,
    maxChars = 240,
  } = options;

  let text = String(rawText || "");
  if (!text.trim()) return "";

  // Remove HTML comments & XML-ish tool/thinking tags if leaked
  text = text.replace(/<!--[\s\S]*?-->/g, " ");
  text = text.replace(/<(thinking|thought|analysis)>[\s\S]*?<\/\1>/gi, " ");

  if (stripCodeBlocks) {
    // Replace fenced code blocks (3 or 4 backticks)
    text = text.replace(/`{3,4}[^\n]*\n[\s\S]*?`{3,4}/g, " ");
    // Strip markdown tables separator lines
    text = text.replace(/^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*$/gm, " ");
  }

  // Convert markdown links [label](url) -> label, remove images ![alt](url)
  text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, " ");
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");

  if (stripUrls) {
    text = text.replace(/\b(?:https?|file|wss?):\/\/[^\s<>()]+/gi, " ");
    // Strip Windows/Unix absolute file paths like C:\Users\...\foo.py or /usr/local/...
    text = text.replace(/\b[A-Za-z]:\\(?:[^\s"'`<>|*?]+\\)+[^\s"'`<>|*?]+/g, " ");
  }

  // Unwrap inline code backticks but drop long code-like spans
  text = text.replace(/`([^`]+)`/g, (_, inner) => (inner.length > 42 ? " " : inner));

  // Strip Markdown formatting symbols
  text = text.replace(/^\s{0,3}#{1,6}\s+/gm, "");
  text = text.replace(/^\s*>\s?(?:\[![A-Z]+\]\s*)?/gm, "");
  text = text.replace(/^\s*[-*+]\s+/gm, "");
  text = text.replace(/^\s*\d+\.\s+/gm, "");
  text = text.replace(/(\*\*|__|\*|~~)/g, "");
  text = text.replace(/\|/g, "，");

  // Normalize whitespace and duplicate punctuation
  text = text.replace(/\r\n?/g, "\n");
  text = text.replace(/\n{2,}/g, "。");
  text = text.replace(/\n/g, " ");
  text = text.replace(/\s+/g, " ").trim();
  text = text.replace(/([。！？!?，,；;])\1+/g, "$1");
  text = text.replace(/^[。，,；;：:\-\s]+/, "").trim();

  if (!text) return "";

  const limit = Number.isInteger(maxChars) && maxChars >= 20 ? maxChars : 240;
  if (text.length <= limit) return text;

  // Prefer cutting cleanly on a sentence boundary near the limit
  const slice = text.slice(0, limit);
  const sentenceBreak = Math.max(
    slice.lastIndexOf("。"),
    slice.lastIndexOf("！"),
    slice.lastIndexOf("？"),
    slice.lastIndexOf(". "),
    slice.lastIndexOf("! "),
    slice.lastIndexOf("? ")
  );
  if (sentenceBreak >= Math.floor(limit * 0.45)) {
    return slice.slice(0, sentenceBreak + 1).trim();
  }
  const clauseBreak = Math.max(slice.lastIndexOf("，"), slice.lastIndexOf("；"), slice.lastIndexOf(", "));
  if (clauseBreak >= Math.floor(limit * 0.6)) {
    return slice.slice(0, clauseBreak).trim() + "。";
  }
  return slice.trim() + "…";
}

/**
 * Normalize agent identifiers coming from Magpie ctx.agent or external callers.
 */
export function normalizeAgentId(rawAgent) {
  const s = String(rawAgent || "").trim().toLowerCase();
  if (!s) return "";
  if (s === "codex" || s === "codex-desktop" || s === "codex-cli") return "codex";
  if (s === "claude-desktop" || s === "claude_desktop") return "claude-desktop";
  if (s === "dsh" || s === "deepseek-harness" || s === "deepseek_harness" || s === "deepseek-harness-desktop") return "dsh";
  if (s === "antigravity" || s === "antigravity-desktop" || s === "agy") return "antigravity";
  if (s === "pi-desktop" || s === "pi_desktop") return "pi-desktop";
  return s;
}
