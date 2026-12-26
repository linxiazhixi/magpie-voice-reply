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

function sampleLongText(str, maxSide = 700) {
  if (typeof str !== "string" || !str) return "";
  if (str.length <= maxSide * 2) return str;
  return `${str.slice(0, maxSide)}\n${str.slice(-maxSide)}`;
}

const AUX_PROMPT_PATTERNS = [
  /\[suggestion\s+mode\s*:/i,
  /suggest\s+what\s+the\s+user\s+might\s+naturally\s+type\s+next/i,
  /you\s+are\s+coming\s+up\s+with\s+a\s+succinct\s+title\s+and\s+git\s+branch\s+name/i,
  /wrap\s+the\s+title\s+in\s+<title>/i,
  /wrap\s+it\s+in\s+<branch>/i,
  /please\s+generate\s+a\s+title\s+and\s+branch\s+name\s+for\s+this\s+session/i,
  /generate\s+(?:a\s+)?(?:very\s+)?(?:brief|short|concise|succinct)\s+title/i,
  /write\s+(?:a\s+)?(?:short|concise|brief|\d+\s*-\s*\d+\s+word)\s+title/i,
  /title\s+for\s+this\s+(?:conversation|session)/i,
  /conversation\s+title/i,
  /isnewtopic/i,
  /new\s+conversation\s+topic/i,
  /suggest\s+(?:a\s+)?(?:follow[- ]up|next\s+prompt|reply)/i,
  /prompt\s+suggestion/i,
  /extract\s+(?:any\s+)?file\s+paths/i,
  /your\s+task\s+is\s+to\s+create\s+a\s+detailed\s+summary\s+of\s+the\s+conversation\s+so\s+far/i,
  /before\s+providing\s+your\s+final\s+summary,\s+wrap\s+your\s+analysis\s+in\s+<analysis>/i,
  /summarize\s+this\s+(?:conversation|coding\s+session)\s+in\s+\d+\s+words/i,
  /quota\s+check/i,
  /health\s*check/i,
];

const INTERNAL_XML_ONLY_RE = /^(?:\s*<(title|branch|summary|topic|suggestion|category|label|tags?)>[\s\S]*?<\/\1>\s*)+$/i;

/**
 * Inspect a request payload (typically in hooks.onRequest) to identify internal
 * background helper calls (title/branch generators, input-box prompt suggestions,
 * topic detectors, context compaction summaries, warmup probes).
 */
export function isAuxiliaryRequestBody(req) {
  if (!isObject(req)) return false;

  const clientMeta = isObject(req.client_metadata) ? req.client_metadata : isObject(req.metadata) ? req.metadata : null;
  const reqKind = String(clientMeta?.request_kind || req.request_kind || "").toLowerCase();
  if (reqKind && reqKind !== "turn" && reqKind !== "chat" && reqKind !== "message") {
    return true;
  }

  const maxTokens = Number(req.max_tokens ?? req.max_output_tokens ?? req.max_completion_tokens ?? 0);

  const promptSamples = [];
  if (typeof req.instructions === "string") promptSamples.push(sampleLongText(req.instructions, 700));
  if (typeof req.system === "string") {
    promptSamples.push(sampleLongText(req.system, 700));
  } else if (Array.isArray(req.system)) {
    const sysBlocks = req.system.length <= 5
      ? req.system
      : [...req.system.slice(0, 3), ...req.system.slice(-2)];
    for (const block of sysBlocks) {
      if (typeof block === "string") promptSamples.push(sampleLongText(block, 500));
      else if (isObject(block) && typeof block.text === "string") promptSamples.push(sampleLongText(block.text, 500));
    }
  }

  // Inspect both the start AND the tail of messages/input because Claude Code
  // places [SUGGESTION MODE: ...] and /compact prompts at the end to reuse cache.
  if (typeof req.input === "string" && req.input.trim()) {
    promptSamples.push(sampleLongText(req.input, 700));
  }
  const msgList = Array.isArray(req.messages) ? req.messages : Array.isArray(req.input) ? req.input : [];
  if (msgList.length > 0) {
    const indices = new Set();
    for (let i = 0; i < Math.min(2, msgList.length); i++) indices.add(i);
    for (let i = Math.max(0, msgList.length - 2); i < msgList.length; i++) indices.add(i);
    for (const idx of indices) {
      const m = msgList[idx];
      if (!isObject(m)) continue;
      const role = String(m.role || "").toLowerCase();
      const isTail = idx >= msgList.length - 2;
      if (role === "system" || role === "developer" || msgList.length === 1 || (isTail && role === "user")) {
        const text = collectTextParts(m.content);
        if (text) promptSamples.push(sampleLongText(text, 600));
      }
    }
  }

  const sample = promptSamples.join("\n");
  if (sample) {
    if (AUX_PROMPT_PATTERNS.some((re) => re.test(sample))) {
      return true;
    }
    if (maxTokens > 0 && maxTokens <= 64 && /(title|summary|topic|classify|suggestion|branch|json|warmup|ping)/i.test(sample)) {
      return true;
    }
  }

  return false;
}

/**
 * Determine whether an outgoing gateway request represents a genuine new user
 * message (as opposed to an auxiliary background call or an automatic tool
 * result continuation turn), used to stop ongoing TTS when the user sends a
 * new prompt.
 */
export function isRealUserMessageRequest(req) {
  if (!isObject(req)) return false;
  if (isAuxiliaryRequestBody(req)) return false;

  if (typeof req.input === "string") {
    return req.input.trim().length > 0;
  }

  const msgList = Array.isArray(req.messages) ? req.messages : Array.isArray(req.input) ? req.input : [];
  if (msgList.length === 0) return false;

  const last = msgList[msgList.length - 1];
  if (!isObject(last)) return false;
  const itemType = String(last.type || "").toLowerCase();
  if (itemType === "function_call_output" || itemType === "tool_result") return false;
  if (itemType === "input_text" && typeof last.text === "string") {
    return last.text.trim().length > 0;
  }

  const role = String(last.role || "").toLowerCase();
  if (role !== "user") return false;

  if (typeof last.content === "string") {
    return last.content.trim().length > 0;
  }
  if (Array.isArray(last.content)) {
    // Ignore pure tool_result continuation messages
    const hasHumanBlock = last.content.some((b) => {
      if (typeof b === "string") return b.trim().length > 0;
      if (!isObject(b)) return false;
      const t = String(b.type || "").toLowerCase();
      if (t === "tool_result" || t === "function_call_output") return false;
      if (t === "image" || t === "input_image" || t === "document" || t === "input_file") return true;
      const txt = typeof b.text === "string" ? b.text : typeof b.input_text === "string" ? b.input_text : "";
      return txt.trim().length > 0;
    });
    return hasHumanBlock;
  }
  return false;
}

/**
 * Detect background/internal helper calls (title/branch generation, topic
 * detection, input-box prompt suggestions, compaction summaries, warmup probes,
 * pure-JSON or internal-XML structured outputs).
 */
export function isAuxiliaryRequest(rawReply, extractedText, ctx = {}) {
  if (ctx?.state?.isAuxRequest === true) return true;

  const trimmed = String(extractedText || "").trim();
  if (!trimmed) return false;

  // 1. Entire assistant reply is a bare JSON object/array (title, topic-switch, etc.)
  if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object") return true;
    } catch {
      // Not valid JSON, treat as normal text
    }
  }

  // 2. Entire assistant reply consists solely of internal metadata XML tags
  //    e.g. "<title>大狗叫</title>\n<branch>claude/da-gou-jiao</branch>"
  if (INTERNAL_XML_ONLY_RE.test(trimmed)) {
    return true;
  }

  // 3. Fallback inspection of ctx.request if onRequest did not populate ctx.state
  let req = null;
  try {
    req = ctx?.request;
  } catch {
    req = null;
  }
  return isAuxiliaryRequestBody(req);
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
