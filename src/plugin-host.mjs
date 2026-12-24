// Magpie plugin host entry point ("main": "./src/plugin-host.mjs").
// Boots the shared singleton holding persistent config, TTS engine, local
// HTTP dashboard/control server, Antigravity read-only log watcher, and
// managed Windows floating ball.

import { join } from "node:path";
import { homedir } from "node:os";
import { createVoiceStore } from "./store.mjs";
import { createVoiceEngine } from "./tts.mjs";
import { createAntigravityWatcher } from "./agy-watcher.mjs";
import { createBallManager } from "./ball-manager.mjs";
import { createVoiceServer } from "./server.mjs";

let activeHost = null;

function resolveDataDirectory(input = {}) {
  if (typeof input.directory === "string" && input.directory.trim()) {
    return input.directory.trim();
  }
  if (process.env.MAGPIE_DATA_DIR && process.env.MAGPIE_DATA_DIR.trim()) {
    return process.env.MAGPIE_DATA_DIR.trim();
  }
  if (process.env.XDG_CONFIG_HOME && process.env.XDG_CONFIG_HOME.trim()) {
    return join(process.env.XDG_CONFIG_HOME.trim(), "magpie");
  }
  return join(homedir(), ".config", "magpie");
}

export function createVoiceReplyHost(input = {}, options = {}) {
  const dataDirectory = resolveDataDirectory(input);
  let watcher = null;
  let ballManager = null;

  const store = createVoiceStore({
    dataDirectory,
    onChange() {
      watcher?.sync();
      ballManager?.sync();
    },
  });

  const engine = createVoiceEngine({ store });
  const server = createVoiceServer({
    store,
    engine,
    options,
    getWatcherStatus: () => ({ running: watcher?.isRunning?.() || false }),
    getBallStatus: () => ballManager?.status?.() || { running: false, supported: false, lastError: "" },
    onServerReady: () => {
      ballManager?.sync();
    },
  });

  watcher = createAntigravityWatcher({ store, engine });
  ballManager = createBallManager({
    store,
    getServerInfo: () => server.info(),
  });

  watcher.sync();
  ballManager.sync();

  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    watcher.stop();
    ballManager.close();
    engine.stop();
    server.close();
  }

  process.once("SIGINT", close);
  process.once("SIGTERM", close);
  process.once("exit", close);

  return {
    store,
    engine,
    server,
    watcher,
    ballManager,
    close,
  };
}

export function voiceReplyHost(input = {}, options = {}) {
  if (!activeHost) {
    activeHost = createVoiceReplyHost(input, options);
  }
  return activeHost;
}

export function resetVoiceReplyHostForTests() {
  if (activeHost) {
    activeHost.close();
    activeHost = null;
  }
}

export default {
  id: "magpie-voice-reply",
  server: async (input, options) => {
    voiceReplyHost(input, options);
    return {};
  },
};
