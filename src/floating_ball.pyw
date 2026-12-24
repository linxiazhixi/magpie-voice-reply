#!/usr/bin/env python3
"""
Magpie Voice Reply — Windows floating toggle ball with hover-up Replay button.

Managed directly by the Magpie plugin host (no Windows startup entry needed).
Features:
  - Per-Monitor DPI aware so positioning stays crisp on 125%/150%/200% displays.
  - Uses WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW | WS_EX_TOPMOST so hovering or
    clicking never steals focus from the active agent window or hides itself.
  - Automatically attaches to the bottom-right corner of whichever *checked*
    desktop agent window is currently in the foreground, and hides immediately
    when switching to an unchecked agent or other apps.
  - Reports the currently active foreground agent back to Magpie so the
    "only_foreground" multi-agent policy speaks solely for the window in focus.
  - Hovering the ball smoothly floats a compact "↻ 再读" replay button directly
    above it so missed or muted replies can be replayed with one click.
"""

import argparse
import ctypes
from ctypes import wintypes
import json
import os
import threading
import time
import urllib.request
import tkinter as tk

try:
    import psutil
except Exception:
    psutil = None


# --- Win32 setup ---
user32 = ctypes.windll.user32
GWL_EXSTYLE = -20
WS_EX_TOPMOST = 0x00000008
WS_EX_TOOLWINDOW = 0x00000080
WS_EX_NOACTIVATE = 0x08000000
SWP_NOMOVE = 0x0002
SWP_NOSIZE = 0x0001
SWP_NOACTIVATE = 0x0010
SWP_FRAMECHANGED = 0x0020
HWND_TOPMOST = -1

try:
    # DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = -4
    user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4))
except Exception:
    try:
        ctypes.windll.shcore.SetProcessDpiAwareness(2)
    except Exception:
        pass


class RECT(ctypes.Structure):
    _fields_ = [
        ("left", ctypes.c_long),
        ("top", ctypes.c_long),
        ("right", ctypes.c_long),
        ("bottom", ctypes.c_long),
    ]


def get_window_rect(hwnd):
    rect = RECT()
    if user32.GetWindowRect(hwnd, ctypes.byref(rect)):
        return rect.left, rect.top, rect.right, rect.bottom
    return None


def get_window_title(hwnd):
    length = user32.GetWindowTextLengthW(hwnd)
    if length <= 0:
        return ""
    buf = ctypes.create_unicode_buffer(length + 1)
    user32.GetWindowTextW(hwnd, buf, length + 1)
    return buf.value or ""


def get_window_pid(hwnd):
    pid = wintypes.DWORD(0)
    user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
    return int(pid.value)


def get_screen_bounds():
    w = user32.GetSystemMetrics(78)  # SM_CXVIRTUALSCREEN
    h = user32.GetSystemMetrics(79)  # SM_CYVIRTUALSCREEN
    x = user32.GetSystemMetrics(76)  # SM_XVIRTUALSCREEN
    y = user32.GetSystemMetrics(77)  # SM_YVIRTUALSCREEN
    if w <= 0 or h <= 0:
        w = user32.GetSystemMetrics(0)
        h = user32.GetSystemMetrics(1)
        x, y = 0, 0
    return x, y, x + w, y + h


def apply_noactivate_style(win):
    win.update_idletasks()
    hwnd = user32.GetParent(win.winfo_id()) or win.winfo_id()
    style = user32.GetWindowLongW(hwnd, GWL_EXSTYLE)
    new_style = style | WS_EX_TOOLWINDOW | WS_EX_TOPMOST | WS_EX_NOACTIVATE
    user32.SetWindowLongW(hwnd, GWL_EXSTYLE, new_style)
    user32.SetWindowPos(
        hwnd,
        HWND_TOPMOST,
        0,
        0,
        0,
        0,
        SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_FRAMECHANGED,
    )
    return hwnd


def draw_rounded_rect(canvas, x1, y1, x2, y2, r, **kwargs):
    pts = [
        x1 + r, y1,
        x2 - r, y1,
        x2, y1,
        x2, y1 + r,
        x2, y2 - r,
        x2, y2,
        x2 - r, y2,
        x1 + r, y2,
        x1, y2,
        x1, y2 - r,
        x1, y1 + r,
        x1, y1,
    ]
    return canvas.create_polygon(pts, smooth=True, **kwargs)


class ProcessCache:
    def __init__(self):
        self._cache = {}

    def lookup(self, pid):
        now = time.monotonic()
        entry = self._cache.get(pid)
        if entry and now - entry[2] < 30.0:
            return entry[0], entry[1]
        name, exe = "", ""
        if psutil is not None and pid > 0:
            try:
                proc = psutil.Process(pid)
                name = (proc.name() or "").lower()
                try:
                    exe = (proc.exe() or "").lower()
                except Exception:
                    exe = ""
            except Exception:
                pass
        self._cache[pid] = (name, exe, now)
        if len(self._cache) > 200:
            self._cache.clear()
        return name, exe


def match_agent_for_window(pid, proc_name, proc_exe, title, agents, require_attached=True):
    low_name = (proc_name or "").lower()
    low_exe = (proc_exe or "").lower()
    low_title = (title or "").lower()

    if any(skip in low_name for skip in ("sandbox", "cua", "crashpad", "updater", "helper")):
        return None

    for agent in agents:
        if require_attached and not agent.get("attached"):
            continue
        aid = agent.get("id", "")
        hints = [str(h).lower() for h in agent.get("processHints") or [] if h]
        for h in hints:
            if h == low_name or (len(h) >= 4 and h in low_exe):
                return agent

        if aid == "codex":
            if low_name == "codex.exe" or "openai.codex" in low_exe:
                return agent
            if low_name == "applicationframehost.exe" and "codex" in low_title:
                return agent
        elif aid == "claude-desktop":
            if low_name == "claude.exe" or "\\claude_" in low_exe or "\\claude\\claude.exe" in low_exe:
                return agent
            if low_name == "applicationframehost.exe" and low_title.startswith("claude"):
                return agent
        elif aid == "dsh":
            if low_name == "deepseek harness.exe" or "deepseek harness" in low_exe:
                return agent
        elif aid == "antigravity":
            if low_name == "antigravity.exe" or "\\antigravity\\antigravity.exe" in low_exe:
                return agent
        elif aid == "pi-desktop":
            if low_name == "pi-desktop.exe" or "\\pi-desktop\\pi-desktop.exe" in low_exe:
                return agent

    return None


class FloatingBallApp:
    TRANSPARENT_BG = "#010203"
    REPLAY_W = 78
    REPLAY_H = 30
    REPLAY_GAP = 8

    def __init__(self, base_url, token):
        self.base_url = base_url.rstrip("/")
        self.token = token
        self.own_pid = os.getpid()
        self.proc_cache = ProcessCache()

        self.state_lock = threading.Lock()
        self.state = None
        self.stop_event = threading.Event()
        self.consecutive_errors = 0

        self.active_agent = None
        self.active_rect = None
        self.visible = False
        self.last_geom = None
        self.ball_x = 0
        self.ball_y = 0
        self.pulse_step = 0
        self.menu_open = False

        # Foreground reporting throttle
        self.last_reported_fg = None
        self.last_fg_report_at = 0.0

        # Hover replay button state
        self.hover_ball = False
        self.hover_replay = False
        self.replay_visible = False
        self.replay_hide_job = None
        self.replay_anim_job = None
        self.replay_flash_until = 0.0

        # Drag state
        self.dragging = False
        self.drag_moved = False
        self.drag_start_x = 0
        self.drag_start_y = 0
        self.win_start_x = 0
        self.win_start_y = 0

        self.ball_size = 46
        self.root = tk.Tk()
        self.root.overrideredirect(True)
        self.root.attributes("-topmost", True)
        self.root.configure(bg=self.TRANSPARENT_BG)
        try:
            self.root.wm_attributes("-transparentcolor", self.TRANSPARENT_BG)
        except Exception:
            pass
        self.root.withdraw()

        self.canvas = tk.Canvas(
            self.root,
            width=self.ball_size,
            height=self.ball_size,
            bg=self.TRANSPARENT_BG,
            highlightthickness=0,
            bd=0,
            cursor="hand2",
        )
        self.canvas.pack(fill="both", expand=True)

        self.canvas.bind("<ButtonPress-1>", self.on_press)
        self.canvas.bind("<B1-Motion>", self.on_drag)
        self.canvas.bind("<ButtonRelease-1>", self.on_release)
        self.canvas.bind("<Button-3>", self.on_right_click)
        self.canvas.bind("<Double-Button-1>", self.on_double_click)
        self.canvas.bind("<Enter>", self.on_ball_enter)
        self.canvas.bind("<Leave>", self.on_ball_leave)

        # Hover-up Replay pill window
        self.replay_win = tk.Toplevel(self.root)
        self.replay_win.overrideredirect(True)
        self.replay_win.attributes("-topmost", True)
        self.replay_win.configure(bg=self.TRANSPARENT_BG)
        try:
            self.replay_win.wm_attributes("-transparentcolor", self.TRANSPARENT_BG)
        except Exception:
            pass
        self.replay_win.withdraw()

        self.replay_canvas = tk.Canvas(
            self.replay_win,
            width=self.REPLAY_W,
            height=self.REPLAY_H,
            bg=self.TRANSPARENT_BG,
            highlightthickness=0,
            bd=0,
            cursor="hand2",
        )
        self.replay_canvas.pack(fill="both", expand=True)
        self.replay_canvas.bind("<Enter>", self.on_replay_enter)
        self.replay_canvas.bind("<Leave>", self.on_replay_leave)
        self.replay_canvas.bind("<ButtonRelease-1>", self.on_replay_click)

        self.hwnd = apply_noactivate_style(self.root)
        self.replay_hwnd = apply_noactivate_style(self.replay_win)

        self.poller = threading.Thread(target=self.poll_loop, daemon=True)
        self.poller.start()

        self.root.after(120, self.tick)

    def api_call(self, path, method="GET", payload=None, timeout=2.0):
        data = None
        headers = {"Authorization": f"Bearer {self.token}"}
        if payload is not None:
            data = json.dumps(payload).encode("utf-8")
            headers["Content-Type"] = "application/json"
        req = urllib.request.Request(f"{self.base_url}{path}", data=data, headers=headers, method=method)
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return json.loads(resp.read().decode("utf-8"))

    def poll_loop(self):
        while not self.stop_event.is_set():
            try:
                data = self.api_call("/api/ball/state", method="GET", timeout=2.0)
                with self.state_lock:
                    self.state = data
                    self.consecutive_errors = 0
                if data.get("shouldExit"):
                    self.stop_event.set()
                    break
            except Exception:
                with self.state_lock:
                    self.consecutive_errors += 1
                    errs = self.consecutive_errors
                if errs >= 12:
                    self.stop_event.set()
                    break
            time.sleep(0.45)

    def send_async(self, path, payload=None):
        def worker():
            try:
                data = self.api_call(path, method="POST", payload=payload or {}, timeout=3.0)
                if isinstance(data, dict) and "agents" in data:
                    with self.state_lock:
                        self.state = data
            except Exception:
                pass

        threading.Thread(target=worker, daemon=True).start()

    def report_foreground(self, agent_id):
        now = time.monotonic()
        if agent_id != self.last_reported_fg or (now - self.last_fg_report_at) >= 2.0:
            self.last_reported_fg = agent_id
            self.last_fg_report_at = now
            self.send_async("/api/ball/foreground", {"agentId": agent_id or ""})

    def get_snapshot(self):
        with self.state_lock:
            return self.state

    def compute_position(self, rect, cfg):
        size = int(cfg.get("size", 46))
        margin_r = int(cfg.get("marginRight", 24))
        margin_b = int(cfg.get("marginBottom", 78))
        left, top, right, bottom = rect
        x = right - size - margin_r
        y = bottom - size - margin_b
        vx1, vy1, vx2, vy2 = get_screen_bounds()
        x = max(vx1 + 4, min(x, vx2 - size - 4))
        y = max(vy1 + 4, min(y, vy2 - size - 4))
        return x, y, size

    def compute_replay_target(self):
        vx1, vy1, vx2, vy2 = get_screen_bounds()
        rx = self.ball_x + (self.ball_size - self.REPLAY_W) // 2
        ry = self.ball_y - self.REPLAY_H - self.REPLAY_GAP
        if ry < vy1 + 4:
            ry = self.ball_y + self.ball_size + self.REPLAY_GAP
        rx = max(vx1 + 4, min(rx, vx2 - self.REPLAY_W - 4))
        ry = max(vy1 + 4, min(ry, vy2 - self.REPLAY_H - 4))
        return rx, ry

    def draw_replay_pill(self):
        c = self.replay_canvas
        c.delete("all")
        has_reply = bool(self.active_agent and self.active_agent.get("hasLastReply"))
        flashing = time.monotonic() < self.replay_flash_until

        if flashing:
            fill = "#0f766e"
            outline = "#5eead4"
            fg = "#ecfeff"
            label = "↻ 播报中"
        elif has_reply:
            fill = "#243632" if self.hover_replay else "#1c242b"
            outline = "#8cd8ba" if self.hover_replay else "#5aa88c"
            fg = "#ecfeff" if self.hover_replay else "#d6f5e9"
            label = "↻ 再次朗读"
        else:
            fill = "#232730"
            outline = "#4b5563"
            fg = "#8b93a5"
            label = "暂无回复"

        draw_rounded_rect(c, 2, 2, self.REPLAY_W - 2, self.REPLAY_H - 2, 13, fill=fill, outline=outline, width=1.6)
        c.create_text(
            self.REPLAY_W / 2,
            self.REPLAY_H / 2,
            text=label,
            fill=fg,
            font=("Microsoft YaHei UI", 8, "bold"),
        )

    def show_replay_popup(self):
        if not self.visible or not self.active_agent or self.dragging or self.menu_open:
            return
        self.cancel_replay_hide()
        self.draw_replay_pill()
        target_x, target_y = self.compute_replay_target()

        if self.replay_visible:
            self.replay_win.geometry(f"{self.REPLAY_W}x{self.REPLAY_H}+{target_x}+{target_y}")
            return

        self.replay_visible = True
        start_y = target_y + 10
        self.replay_win.geometry(f"{self.REPLAY_W}x{self.REPLAY_H}+{target_x}+{start_y}")
        self.replay_win.deiconify()
        self.replay_hwnd = apply_noactivate_style(self.replay_win)

        # Gentle 3-step float-up animation
        steps = [target_y + 6, target_y + 2, target_y]

        def animate(i=0):
            if not self.replay_visible:
                return
            if i < len(steps):
                self.replay_win.geometry(f"{self.REPLAY_W}x{self.REPLAY_H}+{target_x}+{steps[i]}")
                self.replay_anim_job = self.root.after(22, lambda: animate(i + 1))

        animate(0)

    def cancel_replay_hide(self):
        if self.replay_hide_job is not None:
            try:
                self.root.after_cancel(self.replay_hide_job)
            except Exception:
                pass
            self.replay_hide_job = None

    def schedule_replay_hide(self, delay_ms=360):
        self.cancel_replay_hide()

        def maybe_hide():
            self.replay_hide_job = None
            if not self.hover_ball and not self.hover_replay:
                self.hide_replay_popup()

        self.replay_hide_job = self.root.after(delay_ms, maybe_hide)

    def hide_replay_popup(self):
        self.cancel_replay_hide()
        if self.replay_anim_job is not None:
            try:
                self.root.after_cancel(self.replay_anim_job)
            except Exception:
                pass
            self.replay_anim_job = None
        if self.replay_visible:
            self.replay_win.withdraw()
            self.replay_visible = False

    def on_ball_enter(self, _event):
        self.hover_ball = True
        self.show_replay_popup()

    def on_ball_leave(self, _event):
        self.hover_ball = False
        self.schedule_replay_hide(380)

    def on_replay_enter(self, _event):
        self.hover_replay = True
        self.cancel_replay_hide()
        self.draw_replay_pill()

    def on_replay_leave(self, _event):
        self.hover_replay = False
        self.draw_replay_pill()
        self.schedule_replay_hide(300)

    def on_replay_click(self, _event):
        if not self.active_agent:
            return
        if not self.active_agent.get("hasLastReply"):
            return
        aid = self.active_agent["id"]
        self.replay_flash_until = time.monotonic() + 1.2
        self.draw_replay_pill()
        self.send_async("/api/replay", {"agentId": aid, "async": True})

    def draw_ball(self, agent, playback, size):
        if size != self.ball_size:
            self.ball_size = size
            self.canvas.configure(width=size, height=size)
        c = self.canvas
        c.delete("all")

        is_speaking_enabled = bool(agent.get("speaking"))
        is_active_audio = bool(playback.get("speaking") and playback.get("agentId") == agent.get("id"))

        pad = 3
        if is_active_audio:
            ring_color = "#5eead4" if (self.pulse_step % 2 == 0) else "#2dd4bf"
            fill_color = "#0f766e"
            icon_color = "#ecfeff"
        elif is_speaking_enabled:
            ring_color = "#8cd8ba"
            fill_color = "#1f2b29"
            icon_color = "#8cd8ba"
        else:
            ring_color = "#4b5563"
            fill_color = "#232730"
            icon_color = "#8b93a5"

        c.create_oval(pad, pad, size - pad, size - pad, fill=fill_color, outline=ring_color, width=2.2)

        cx = size * 0.44
        cy = size * 0.43
        scale = size / 46.0
        body = [
            cx - 8 * scale, cy - 3.5 * scale,
            cx - 3 * scale, cy - 3.5 * scale,
            cx + 2.5 * scale, cy - 8.5 * scale,
            cx + 2.5 * scale, cy + 8.5 * scale,
            cx - 3 * scale, cy + 3.5 * scale,
            cx - 8 * scale, cy + 3.5 * scale,
        ]
        c.create_polygon(body, fill=icon_color, outline="")

        if is_speaking_enabled:
            w1 = 4.5 * scale
            c.create_arc(
                cx + 2 * scale, cy - w1, cx + 2 * scale + 2 * w1, cy + w1,
                start=-52, extent=104, style="arc", outline=icon_color, width=max(1.5, 1.8 * scale)
            )
            if is_active_audio or self.pulse_step % 4 != 0:
                w2 = 8.0 * scale
                c.create_arc(
                    cx + 2.5 * scale, cy - w2, cx + 2.5 * scale + 2 * w2, cy + w2,
                    start=-52, extent=104, style="arc", outline=ring_color, width=max(1.3, 1.6 * scale)
                )
        else:
            c.create_line(
                cx - 9 * scale, cy + 9 * scale,
                cx + 11 * scale, cy - 9 * scale,
                fill="#f07178", width=max(2.0, 2.2 * scale), capstyle="round"
            )

        tag = str(agent.get("shortLabel") or agent.get("id", "")[:3]).upper()[:4]
        font_size = max(7, int(round(7.5 * scale)))
        c.create_text(
            size / 2,
            size * 0.77,
            text=tag,
            fill=ring_color,
            font=("Segoe UI", font_size, "bold"),
        )

    def hide(self):
        self.hide_replay_popup()
        if self.visible:
            self.root.withdraw()
            self.visible = False
            self.last_geom = None

    def show_at(self, x, y, size):
        self.ball_x = x
        self.ball_y = y
        geom = f"{size}x{size}+{x}+{y}"
        if geom != self.last_geom:
            self.root.geometry(geom)
            self.last_geom = geom
            if self.replay_visible:
                rx, ry = self.compute_replay_target()
                self.replay_win.geometry(f"{self.REPLAY_W}x{self.REPLAY_H}+{rx}+{ry}")
        if not self.visible:
            self.root.deiconify()
            self.hwnd = apply_noactivate_style(self.root)
            self.visible = True

    def tick(self):
        if self.stop_event.is_set():
            try:
                self.root.destroy()
            except Exception:
                pass
            return

        snap = self.get_snapshot()
        if not snap or not snap.get("enabled") or not snap.get("floatingBall", {}).get("enabled", True):
            self.hide()
            self.root.after(200, self.tick)
            return

        agents = snap.get("agents") or []
        playback = snap.get("playback") or {}
        fb_cfg = snap.get("floatingBall") or {}

        if not self.dragging and not self.menu_open:
            fg = user32.GetForegroundWindow()
            if fg:
                pid = get_window_pid(fg)
                if pid != self.own_pid:
                    if user32.IsWindowVisible(fg) and not user32.IsIconic(fg):
                        pname, pexe = self.proc_cache.lookup(pid)
                        title = get_window_title(fg) if pname == "applicationframehost.exe" else ""
                        # Report whichever desktop agent window is currently focused (even if unchecked)
                        any_agent = match_agent_for_window(pid, pname, pexe, title, agents, require_attached=False)
                        self.report_foreground(any_agent["id"] if any_agent else "")

                        matched = any_agent if (any_agent and any_agent.get("attached")) else None
                        if matched:
                            rect = get_window_rect(fg)
                            if rect and (rect[2] - rect[0] > 180) and (rect[3] - rect[1] > 140):
                                if self.active_agent and self.active_agent.get("id") != matched.get("id"):
                                    self.hide_replay_popup()
                                self.active_agent = matched
                                self.active_rect = rect
                                x, y, size = self.compute_position(rect, fb_cfg)
                                self.show_at(x, y, size)
                                self.pulse_step = (self.pulse_step + 1) % 8
                                self.draw_ball(matched, playback, size)
                                if self.replay_visible:
                                    self.draw_replay_pill()
                                self.root.after(150, self.tick)
                                return
                    else:
                        self.report_foreground("")
                    self.active_agent = None
                    self.active_rect = None
                    self.hide()
                elif self.active_agent:
                    fresh = next((a for a in agents if a["id"] == self.active_agent["id"]), None)
                    if fresh and fresh.get("attached"):
                        self.active_agent = fresh
                        self.report_foreground(fresh["id"])
                        self.pulse_step = (self.pulse_step + 1) % 8
                        self.draw_ball(fresh, playback, int(fb_cfg.get("size", 46)))
                        if self.replay_visible:
                            self.draw_replay_pill()
                    else:
                        self.hide()
            else:
                self.report_foreground("")
                self.hide()
        elif self.active_agent:
            fresh = next((a for a in agents if a["id"] == self.active_agent["id"]), self.active_agent)
            self.active_agent = fresh
            self.report_foreground(fresh["id"])
            self.pulse_step = (self.pulse_step + 1) % 8
            self.draw_ball(fresh, playback, int(fb_cfg.get("size", 46)))

        self.root.after(150, self.tick)

    def on_press(self, event):
        self.dragging = True
        self.drag_moved = False
        self.drag_start_x = event.x_root
        self.drag_start_y = event.y_root
        self.win_start_x = self.root.winfo_x()
        self.win_start_y = self.root.winfo_y()

    def on_drag(self, event):
        if not self.dragging:
            return
        dx = event.x_root - self.drag_start_x
        dy = event.y_root - self.drag_start_y
        if abs(dx) > 5 or abs(dy) > 5:
            self.drag_moved = True
            self.hide_replay_popup()
        if self.drag_moved:
            nx = self.win_start_x + dx
            ny = self.win_start_y + dy
            self.ball_x = nx
            self.ball_y = ny
            geom = f"{self.ball_size}x{self.ball_size}+{nx}+{ny}"
            self.root.geometry(geom)
            self.last_geom = geom

    def on_release(self, event):
        was_drag = self.drag_moved
        self.dragging = False
        self.drag_moved = False

        if was_drag and self.active_rect:
            _, _, right, bottom = self.active_rect
            margin_r = max(4, min(600, right - self.root.winfo_x() - self.ball_size))
            margin_b = max(4, min(600, bottom - self.root.winfo_y() - self.ball_size))
            self.send_async("/api/ball/offset", {"marginRight": margin_r, "marginBottom": margin_b})
            return

        if self.active_agent:
            aid = self.active_agent["id"]
            next_speaking = not bool(self.active_agent.get("speaking"))
            self.active_agent["speaking"] = next_speaking
            snap = self.get_snapshot() or {}
            self.draw_ball(self.active_agent, snap.get("playback") or {}, self.ball_size)
            self.send_async("/api/ball/toggle", {"agentId": aid, "speaking": next_speaking})

    def on_double_click(self, _event):
        self.send_async("/api/stop", {})

    def on_right_click(self, event):
        if not self.active_agent:
            return
        self.hide_replay_popup()
        snap = self.get_snapshot() or {}
        agent = self.active_agent
        aid = agent["id"]
        label = agent.get("label") or aid
        speaking = bool(agent.get("speaking"))
        has_reply = bool(agent.get("hasLastReply"))
        profiles = snap.get("profiles") or []
        active_pid = snap.get("activeProfileId") or ""

        menu = tk.Menu(self.root, tearoff=0)
        menu.add_command(label=f"当前窗口：{label}", state="disabled")
        menu.add_separator()
        menu.add_command(
            label="↻ 再次朗读上一条回复",
            state="normal" if has_reply else "disabled",
            command=lambda: self.send_async("/api/replay", {"agentId": aid, "async": True}),
        )
        menu.add_command(
            label="关闭此窗口朗读（静音）" if speaking else "开启此窗口朗读",
            command=lambda: self.send_async("/api/ball/toggle", {"agentId": aid, "speaking": not speaking}),
        )
        menu.add_command(
            label="立刻闭嘴（停止当前播报）",
            command=lambda: self.send_async("/api/stop", {}),
        )
        if profiles:
            sub = tk.Menu(menu, tearoff=0)
            for p in profiles:
                pid = p["id"]
                mark = "✓ " if pid == active_pid else "   "
                sub.add_command(
                    label=f"{mark}{p.get('name', pid)}",
                    command=lambda target_id=pid: self.send_async("/api/ball/profile", {"profileId": target_id}),
                )
            menu.add_cascade(label="切换全局 TTS 模型", menu=sub)
        menu.add_separator()
        menu.add_command(
            label=f"取消勾选 {label}（隐藏悬浮球）",
            command=lambda: self.send_async("/api/ball/toggle", {"agentId": aid, "attached": False, "speaking": False}),
        )

        self.menu_open = True
        try:
            menu.tk_popup(event.x_root, event.y_root)
        finally:
            menu.grab_release()
            self.root.after(200, lambda: setattr(self, "menu_open", False))

    def run(self):
        self.root.mainloop()


def main():
    parser = argparse.ArgumentParser(description="Magpie Voice Reply floating toggle ball")
    parser.add_argument("--url", required=True)
    parser.add_argument("--token", required=True)
    args = parser.parse_args()
    app = FloatingBallApp(args.url, args.token)
    app.run()


if __name__ == "__main__":
    main()
