// Lifecycle manager for the embedded Windows floating toggle ball.
// Fully managed by the Magpie plugin host — zero Windows startup entries needed.
// Automatically starts when at least one agent is attached in plugin settings,
// and exits cleanly when all agents are unchecked or Magpie shuts down.

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_PATH = join(dirname(fileURLToPath(import.meta.url)), "floating_ball.pyw");

function findPythonw() {
  const candidates = [
    process.env.MAGPIE_VOICE_PYTHONW,
    "C:\\Python314\\pythonw.exe",
    "C:\\Python313\\pythonw.exe",
    "C:\\Python312\\pythonw.exe",
    "pythonw.exe",
    "python.exe",
  ].filter(Boolean);
  for (const c of candidates) {
    if (!c.includes("\\") || existsSync(c)) return c;
  }
  return "pythonw.exe";
}

export function createBallManager({ store, getServerInfo } = {}) {
  let child = null;
  let restartTimer = null;
  let stopped = false;
  let lastError = "";

  function killChild() {
    clearTimeout(restartTimer);
    restartTimer = null;
    if (child) {
      const proc = child;
      child = null;
      try { proc.kill(); } catch {}
    }
  }

  function spawnBall() {
    if (stopped || child || process.platform !== "win32") return;
    const info = getServerInfo?.();
    if (!info || !info.port || !info.ballToken) return;
    if (!existsSync(SCRIPT_PATH)) {
      lastError = "缺少 floating_ball.pyw";
      return;
    }

    const exe = findPythonw();
    try {
      const proc = spawn(exe, [
        SCRIPT_PATH,
        "--url", `http://127.0.0.1:${info.port}`,
      ], {
        windowsHide: true,
        stdio: "ignore",
        env: {
          ...process.env,
          MAGPIE_VOICE_BALL_TOKEN: info.ballToken,
        },
      });
      child = proc;
      lastError = "";
      proc.on("error", (err) => {
        lastError = `启动悬浮球失败: ${err.message}`;
        if (child === proc) child = null;
      });
      proc.on("exit", () => {
        if (child === proc) child = null;
        if (!stopped && store.hasAnyAttachedAgent()) {
          clearTimeout(restartTimer);
          restartTimer = setTimeout(() => spawnBall(), 2500);
          restartTimer.unref?.();
        }
      });
    } catch (err) {
      lastError = `启动悬浮球异常: ${err.message}`;
      child = null;
    }
  }

  function sync() {
    if (stopped) return;
    if (store.hasAnyAttachedAgent()) {
      spawnBall();
    } else {
      killChild();
    }
  }

  function close() {
    stopped = true;
    killChild();
  }

  function status() {
    return {
      running: Boolean(child && child.exitCode === null),
      supported: process.platform === "win32",
      lastError,
    };
  }

  return {
    sync,
    close,
    status,
  };
}
