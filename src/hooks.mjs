// Magpie async gateway hook (magpie.hooks).
// Runs in Bun after a model reply completes (best-effort, non-blocking,
// never mutates the request or response sent to the agent).

import { voiceReplyHost } from "./plugin-host.mjs";
import {
  cleanTextForSpeech,
  extractReplyPayload,
  isAuxiliaryRequest,
  isAuxiliaryRequestBody,
  isRealUserMessageRequest,
  normalizeAgentId,
} from "./text-extractor.mjs";

export function createVoiceHooks(getHost = voiceReplyHost) {
  return {
    // Magpie requires magpie.hooks to export onRequest so the hook participates
    // in the request run and receives the decoded reply in onResponse.
    // We inspect the request read-only here (storing auxiliary flags in ctx.state
    // and optionally stopping ongoing TTS when the user sends a new prompt),
    // while returning undefined so original request bytes stay untouched.
    async onRequest(body, ctx = {}) {
      try {
        ctx.state ||= {};
        const isAux = isAuxiliaryRequestBody(body);
        ctx.state.isAuxRequest = isAux;

        if (!isAux) {
          const host = getHost({}, ctx.options || {});
          const cfg = host?.store?.getConfig();
          const stopMode = cfg?.stopOnNewMessage;
          if (cfg?.enabled && stopMode && stopMode !== "off") {
            const rawAgent = ctx.agent || ctx.caller?.agent || "";
            const agentId = normalizeAgentId(rawAgent);
            const agent = agentId ? host.store.getAgent(agentId) : null;
            if (agent?.attached && isRealUserMessageRequest(body)) {
              if (stopMode === "all") {
                const pb = host.engine.getPlaybackStatus?.();
                if (!pb || pb.speaking || pb.queued > 0) {
                  host.engine.stop?.();
                }
              } else {
                // "same_agent": stop only the agent receiving the new user prompt, leaving others speaking
                if (typeof host.engine.stopAgent === "function") {
                  host.engine.stopAgent(agentId);
                } else {
                  const pb = host.engine.getPlaybackStatus?.();
                  if (pb?.speaking && pb.agentId === agentId) {
                    host.engine.stop?.();
                  }
                }
              }
            }
          }
        }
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
        const cfg = host.store.getConfig();
        const auxiliary = cfg.skipAuxiliaryRequests
          ? isAuxiliaryRequest(reply, extracted.text, ctx)
          : false;

        host.store.setLastHookDebug({
          rawAgent,
          agentId,
          protocol: ctx.protocol || extracted.protocol,
          model: ctx.model || "",
          hasToolCalls: extracted.hasToolCalls,
          auxiliary,
          textLength: extracted.text.length,
          replyKeys: reply && typeof reply === "object" ? Object.keys(reply).slice(0, 12) : [typeof reply],
        });

        if (!agentId || !cfg.enabled) return;
        const agent = host.store.getAgent(agentId);
        if (!agent || !agent.attached) return;
        const skipToolTurns = cfg.toolCallTurnMode ? cfg.toolCallTurnMode === "skip" : Boolean(cfg.skipToolOnlyTurns);
        if (skipToolTurns && extracted.hasToolCalls) return;
        if (auxiliary) return;

        const cleaned = cleanTextForSpeech(extracted.text, {
          stripCodeBlocks: cfg.stripCodeBlocks,
          stripUrls: cfg.stripUrls,
          maxChars: cfg.maxChars,
        });
        if (!cleaned || cleaned.length < cfg.minChars) return;

        // Always cache the latest clean reply for this agent so the floating
        // ball's "Replay" button works even if the window was muted or in background.
        const source = `gateway:${ctx.protocol || extracted.protocol || "unknown"}`;
        host.store.setLastReply(agentId, cleaned, source);

        const decision = host.store.evaluateAutoSpeak(agentId);
        if (!decision.allow) {
          if (decision.reason === "not_foreground") {
            host.store.addHistory({
              agentId,
              source,
              status: "skipped",
              profileName: "后台窗口未自动朗读（可点悬浮球重播）",
              preview: cleaned.slice(0, 80),
            });
          }
          return;
        }
        if (!host.store.claimDedupe(agentId, cleaned)) return;

        let textToSpeak = cleaned;
        if (cfg.multiAgentMode === "queue" && cfg.announceAgentPrefix && agent.label) {
          const shortName = agent.label.replace(/\s*Desktop$/i, "").trim();
          textToSpeak = `${shortName}说：${cleaned}`;
        }

        // Fire-and-forget so we never stall Magpie's hook teardown
        host.engine.speak({
          agentId,
          text: textToSpeak,
          source,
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
