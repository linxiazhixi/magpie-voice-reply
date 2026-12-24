// Magpie async gateway hook (magpie.hooks).
// Runs in Bun after a model reply completes (best-effort, non-blocking,
// never mutates the response sent to the agent).

import { voiceReplyHost } from "./plugin-host.mjs";
import { cleanTextForSpeech, extractReplyPayload, normalizeAgentId } from "./text-extractor.mjs";

export function createVoiceHooks(getHost = voiceReplyHost) {
  return {
    // Magpie requires magpie.hooks to export onRequest so the hook participates
    // in the request run and receives the decoded reply in onResponse.
    // Returning undefined keeps the original request bytes untouched with zero overhead.
    async onRequest(_body, ctx = {}) {
      try {
        ctx.report?.("skipped");
      } catch {}
      return undefined;
    },
    async onResponse(reply, ctx = {}) {
      try {
        if (ctx.success === false) return;
        const host = getHost({}, ctx.options || {});
        if (!host) return;

        const rawAgent = ctx.agent || ctx.caller?.agent || "";
        const agentId = normalizeAgentId(rawAgent);
        const extracted = extractReplyPayload(reply, ctx.protocol || "");

        host.store.setLastHookDebug({
          rawAgent,
          agentId,
          protocol: ctx.protocol || extracted.protocol,
          model: ctx.model || "",
          hasToolCalls: extracted.hasToolCalls,
          textLength: extracted.text.length,
          replyKeys: reply && typeof reply === "object" ? Object.keys(reply).slice(0, 12) : [typeof reply],
        });

        if (!agentId) return;
        const cfg = host.store.getConfig();
        if (!cfg.enabled) return;
        if (!host.store.shouldSpeakForAgent(agentId)) return;
        if (cfg.skipToolOnlyTurns && extracted.hasToolCalls) return;

        const cleaned = cleanTextForSpeech(extracted.text, {
          stripCodeBlocks: cfg.stripCodeBlocks,
          stripUrls: cfg.stripUrls,
          maxChars: cfg.maxChars,
        });
        if (!cleaned || cleaned.length < cfg.minChars) return;
        if (!host.store.claimDedupe(agentId, cleaned)) return;

        // Fire-and-forget so we never stall Magpie's hook teardown
        host.engine.speak({
          agentId,
          text: cleaned,
          source: `gateway:${ctx.protocol || extracted.protocol || "unknown"}`,
        }).catch(() => {});
      } catch (err) {
        console.warn(`[magpie-voice-reply] onResponse error: ${err?.message || err}`);
      }
    },
  };
}

const hooks = createVoiceHooks();
export const onRequest = hooks.onRequest;
export const onResponse = hooks.onResponse;
