#!/usr/bin/env python3
"""
Magpie Voice Reply — Windows floating toggle ball with matching circular Replay button.

Managed directly by the Magpie plugin host (no Windows startup entry needed).
Features:
  - Per-Monitor DPI aware with exact physical pixel sizing and negative-pixel
    Tkinter fonts so icons and text stay crisp and never clip at 125%/150%/200% scaling.
  - Uses WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW | WS_EX_TOPMOST so hovering or
    clicking never steals focus from the active agent window or hides itself.
  - Automatically attaches to the bottom-right corner of whichever *checked*
    desktop agent window is currently in the foreground, and hides immediately
    when switching to an unchecked agent or other apps.
  - Reports the currently active foreground agent back to Magpie so the
    "only_foreground" multi-agent policy speaks solely for the window in focus.
  - Hovering the ball smoothly floats a matching circular vector Replay button
    centered directly above it so missed or muted replies can be replayed with one click.
"""

import argparse
import ctypes
from ctypes import wintypes
import json
import math
import os
import threading
import time
import urllib.request
import uuid
import tkinter as tk

try:
    import psutil
except Exception:
    psutil = None


# --- Win32 setup ---
user32 = ctypes.windll.user32
ole32 = ctypes.windll.ole32
oleaut32 = ctypes.windll.oleaut32
GWL_STYLE = -16
GWL_EXSTYLE = -20
GW_OWNER = 4
WS_THICKFRAME = 0x00040000
WS_CAPTION = 0x00C00000
WS_EX_TOPMOST = 0x00000008
WS_EX_TOOLWINDOW = 0x00000080
WS_EX_NOACTIVATE = 0x08000000
SWP_NOMOVE = 0x0002
SWP_NOSIZE = 0x0001
SWP_NOACTIVATE = 0x0010
SWP_FRAMECHANGED = 0x0020
HWND_TOPMOST = -1

NON_MAIN_WINDOW_CLASSES = {
    "#32768",  # Win32 popup menu (tray / context menu)
    "#32770",  # Dialog box
    "tooltips_class32",
    "notifyiconoverflowwindow",
    "shell_traywnd",
    "shell_secondarytraywnd",
    "windows.ui.core.corewindow",
    "traynotifywnd",
}

CHAT_NAME_KEYWORDS = (
    "message", "prompt", "chat", "ask", "composer", "reply", "codex", "claude",
    "输入", "提示", "消息", "描述", "提问", "发送", "命令", "任务", "对话",
    "一起工作", "聊聊", "发消息",
)
CHAT_CLASS_KEYWORDS = (
    "prosemirror", "composer", "chat-input", "chat_input", "chatinput",
    "message-input", "message_input", "prompt-input", "prompt_input", "chat-editor",
)
NON_CHAT_INPUT_KEYWORDS = (
    "search", "filter", "find", "query", "lookup",
    "搜索", "查找", "筛选", "过滤",
    "插件", "plugin", "market", "extension", "skill", "mcp",
    "setting", "设置", "config", "配置",
    "api key", "apikey", "token", "secret", "password", "密码", "密钥",
    "url", "endpoint", "proxy", "代理", "address", "地址",
    "email", "邮箱", "phone", "手机", "username", "用户名", "login", "登录",
    "rename", "重命名", "title", "标题", "branch", "分支", "model", "模型", "voice", "音色",
)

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


def get_window_dpi_scale(hwnd):
    try:
        dpi = user32.GetDpiForWindow(hwnd)
        if dpi and dpi >= 72:
            return max(1.0, min(3.0, dpi / 96.0))
    except Exception:
        pass
    try:
        dpi = user32.GetDpiForSystem()
        if dpi and dpi >= 72:
            return max(1.0, min(3.0, dpi / 96.0))
    except Exception:
        pass
    return 1.0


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


def get_window_class(hwnd):
    buf = ctypes.create_unicode_buffer(256)
    n = user32.GetClassNameW(hwnd, buf, 256)
    return (buf.value[:n] if n > 0 else "") or ""


def is_main_agent_window(hwnd, rect, dpi_scale=1.0):
    """Filter out taskbar/tray right-click menus, tooltips, popovers, and tiny helper windows
    so the floating ball never jumps to the taskbar when right-clicking a tray icon."""
    if not hwnd or not rect:
        return False
    cls = get_window_class(hwnd).lower()
    if cls in NON_MAIN_WINDOW_CLASSES:
        return False
    exstyle = user32.GetWindowLongW(hwnd, GWL_EXSTYLE)
    if exstyle & WS_EX_TOOLWINDOW:
        return False
    scale = max(1.0, float(dpi_scale or 1.0))
    lw = (rect[2] - rect[0]) / scale
    lh = (rect[3] - rect[1]) / scale
    if lw < 360 or lh < 260:
        return False
    owner = user32.GetWindow(hwnd, GW_OWNER)
    if owner:
        style = user32.GetWindowLongW(hwnd, GWL_STYLE)
        if not (style & WS_THICKFRAME) and not (style & WS_CAPTION):
            return False
    return True


def rect_point_distance(rect, px, py):
    l, t, r, b = rect
    dx = (l - px) if px < l else ((px - r) if px > r else 0.0)
    dy = (t - py) if py < t else ((py - b) if py > b else 0.0)
    return math.hypot(dx, dy)


def pick_chat_input_rect(candidates, win_rect, dpi_scale=1.0):
    """Select the primary chat composer input box from UIA Edit/ComboBox candidates.

    Strictly rejects search bars, plugin marketplace / settings inputs, left-sidebar
    filters, top-area controls, and offscreen elements so the floating ball only
    appears on genuine chat/conversation pages.
    """
    if not candidates or not win_rect:
        return None
    wl, wt, wr, wb = win_rect
    scale = max(1.0, float(dpi_scale or 1.0))
    win_w = max(1.0, float(wr - wl))
    win_h = max(1.0, float(wb - wt))

    best_score = -1e9
    best_rect = None
    for cand in candidates:
        if len(cand) >= 7:
            ct, name, automation_id, class_name, help_text, offscreen, r = cand[:7]
        else:
            ct, name, r = cand[:3]
            automation_id, class_name, help_text, offscreen = "", "", "", 0

        if offscreen:
            continue
        l, t, right, b = r
        # Must sit visibly inside the target window
        if right <= wl + 8 or l >= wr - 8 or b <= wt + 8 or t >= wb - 8:
            continue
        lw = (right - l) / scale
        lh = (b - t) / scale
        if lw < 200 or lh < 18 or lh > 460:
            continue

        cy_ratio = (((t + b) * 0.5) - wt) / win_h
        right_ratio = (right - wl) / win_w
        # Reject top-area search/header boxes (e.g. plugin market search) and left-sidebar filters
        if cy_ratio < 0.36 or right_ratio < 0.32:
            continue

        meta_text = f"{name or ''} {automation_id or ''} {class_name or ''} {help_text or ''}".lower()
        if any(k in meta_text for k in NON_CHAT_INPUT_KEYWORDS):
            continue

        name_text = f"{name or ''} {help_text or ''}".lower()
        class_text = f"{class_name or ''} {automation_id or ''}".lower()
        name_hit = any(k in name_text for k in CHAT_NAME_KEYWORDS)
        class_hit = any(k in class_text for k in CHAT_CLASS_KEYWORDS)
        bottom_wide_edit = (ct == 50004 and lw >= 300 and cy_ratio >= 0.72)

        if not (name_hit or class_hit or bottom_wide_edit):
            continue
        # ComboBox (50003, e.g. Antigravity's contenteditable composer) must positively match chat keywords
        if ct == 50003 and not (name_hit or class_hit):
            continue

        score = 0.0
        if name_hit:
            score += 45.0
        if class_hit:
            score += 40.0
        if ct == 50004:
            score += 30.0
        score += min(35.0, lw / 18.0)
        score += min(20.0, cy_ratio * 20.0)
        if score > best_score:
            best_score = score
            best_rect = (l, t, right, b)
    return best_rect


class _GUID(ctypes.Structure):
    _fields_ = [
        ("Data1", wintypes.DWORD),
        ("Data2", wintypes.WORD),
        ("Data3", wintypes.WORD),
        ("Data4", ctypes.c_ubyte * 8),
    ]


class _VARIANT(ctypes.Structure):
    _fields_ = [
        ("vt", wintypes.WORD),
        ("r1", wintypes.WORD),
        ("r2", wintypes.WORD),
        ("r3", wintypes.WORD),
        ("val", ctypes.c_longlong),
        ("pad", ctypes.c_longlong),
    ]


def _make_guid(guid_str):
    return _GUID.from_buffer_copy(uuid.UUID(guid_str).bytes_le)


def _vcall(obj, idx, restype, *argtypes):
    vtbl = ctypes.cast(ctypes.cast(obj, ctypes.POINTER(ctypes.c_void_p))[0], ctypes.POINTER(ctypes.c_void_p))
    return ctypes.WINFUNCTYPE(restype, ctypes.c_void_p, *argtypes)(vtbl[idx])


def _com_release(obj):
    if obj and getattr(obj, "value", None):
        try:
            _vcall(obj, 2, wintypes.ULONG)(obj)
        except Exception:
            pass
        obj.value = None


class UIAInputTracker:
    """Background COM/UIAutomation tracker that locates the active agent window's
    chat input box without ever blocking the Tkinter UI thread."""

    CLSID_CUIAutomation = _make_guid("{ff48dba4-60ef-4201-aa87-54103eef594e}")
    IID_IUIAutomation = _make_guid("{30cbe57d-d9d0-452a-ab13-7ac5ac4825ee}")

    def __init__(self, stop_event):
        self.stop_event = stop_event
        self._lock = threading.Lock()
        self._wake = threading.Event()
        self._target = None  # (hwnd, win_rect, dpi_scale, fast_mode)
        self._cache = {}  # hwnd -> (input_rect_or_none, updated_at, last_valid_rect, last_valid_at)
        self._thread = threading.Thread(target=self._run, daemon=True)
        self._thread.start()

    def set_target(self, hwnd, win_rect, dpi_scale, fast_mode=False):
        wake_now = False
        with self._lock:
            prev = self._target
            self._target = (hwnd, win_rect, dpi_scale, fast_mode) if hwnd and win_rect else None
            if hwnd and (not prev or prev[0] != hwnd or prev[1] != win_rect or (fast_mode and not prev[3])):
                wake_now = True
        if wake_now:
            self._wake.set()

    def get_input_state(self, hwnd, grace_sec=0.5):
        if not hwnd:
            return None, False
        now = time.monotonic()
        with self._lock:
            entry = self._cache.get(hwnd)
            if not entry:
                return None, False
            cur_rect, _updated_at, last_valid, last_valid_at = entry
            if cur_rect is not None:
                return cur_rect, True
            if last_valid is not None and (now - last_valid_at) <= grace_sec:
                return last_valid, True
            return None, True

    def get_input_rect(self, hwnd, grace_sec=0.5):
        return self.get_input_state(hwnd, grace_sec=grace_sec)[0]

    def _run(self):
        co_inited = False
        uia = ctypes.c_void_p()
        c_edit = ctypes.c_void_p()
        c_combo = ctypes.c_void_p()
        c_or = ctypes.c_void_p()
        try:
            hr = ole32.CoInitializeEx(None, 0)  # COINIT_MULTITHREADED
            co_inited = hr in (0, 1)
            hr = ole32.CoCreateInstance(
                ctypes.byref(self.CLSID_CUIAutomation),
                None,
                1,  # CLSCTX_INPROC_SERVER
                ctypes.byref(self.IID_IUIAutomation),
                ctypes.byref(uia),
            )
            if hr != 0 or not uia.value:
                return

            create_prop = _vcall(uia, 23, ctypes.c_long, ctypes.c_int, _VARIANT, ctypes.POINTER(ctypes.c_void_p))
            create_or = _vcall(uia, 28, ctypes.c_long, ctypes.c_void_p, ctypes.c_void_p, ctypes.POINTER(ctypes.c_void_p))
            elem_from_hwnd = _vcall(uia, 6, ctypes.c_long, wintypes.HWND, ctypes.POINTER(ctypes.c_void_p))

            v_edit = _VARIANT(); v_edit.vt = 3; v_edit.val = 50004  # UIA_EditControlTypeId
            v_combo = _VARIANT(); v_combo.vt = 3; v_combo.val = 50003  # UIA_ComboBoxControlTypeId
            if create_prop(uia, 30003, v_edit, ctypes.byref(c_edit)) != 0 or not c_edit.value:
                return
            if create_prop(uia, 30003, v_combo, ctypes.byref(c_combo)) != 0 or not c_combo.value:
                return
            if create_or(uia, c_edit, c_combo, ctypes.byref(c_or)) != 0 or not c_or.value:
                return

            while not self.stop_event.is_set():
                with self._lock:
                    target = self._target
                if not target:
                    self._wake.wait(0.4)
                    self._wake.clear()
                    continue

                hwnd, win_rect, dpi_scale, fast_mode = target
                found = self._query_hwnd(elem_from_hwnd, uia, c_or, hwnd, win_rect, dpi_scale)
                now = time.monotonic()
                with self._lock:
                    prev_entry = self._cache.get(hwnd)
                    last_valid = found if found is not None else (prev_entry[2] if prev_entry else None)
                    last_valid_at = now if found is not None else (prev_entry[3] if prev_entry else 0.0)
                    self._cache[hwnd] = (found, now, last_valid, last_valid_at)
                    if len(self._cache) > 32:
                        self._cache = {hwnd: self._cache[hwnd]}

                wait_s = 0.22 if fast_mode else 0.35
                self._wake.wait(wait_s)
                self._wake.clear()
        except Exception:
            pass
        finally:
            _com_release(c_or)
            _com_release(c_combo)
            _com_release(c_edit)
            _com_release(uia)
            if co_inited:
                try:
                    ole32.CoUninitialize()
                except Exception:
                    pass

    def _query_hwnd(self, elem_from_hwnd, uia, cond, hwnd, win_rect, dpi_scale):
        el = ctypes.c_void_p()
        arr = ctypes.c_void_p()
        try:
            if elem_from_hwnd(uia, hwnd, ctypes.byref(el)) != 0 or not el.value:
                return None
            find_all = _vcall(el, 6, ctypes.c_long, ctypes.c_int, ctypes.c_void_p, ctypes.POINTER(ctypes.c_void_p))
            if find_all(el, 4, cond, ctypes.byref(arr)) != 0 or not arr.value:  # TreeScope_Descendants = 4
                return None
            length = ctypes.c_int(0)
            if _vcall(arr, 3, ctypes.c_long, ctypes.POINTER(ctypes.c_int))(arr, ctypes.byref(length)) != 0:
                return None
            count = min(int(length.value), 64)
            if count <= 0:
                return None
            get_el = _vcall(arr, 4, ctypes.c_long, ctypes.c_int, ctypes.POINTER(ctypes.c_void_p))

            def read_bstr(el_ptr, vtbl_idx):
                b = ctypes.c_void_p()
                _vcall(el_ptr, vtbl_idx, ctypes.c_long, ctypes.POINTER(ctypes.c_void_p))(el_ptr, ctypes.byref(b))
                text = ctypes.wstring_at(b.value) if b.value else ""
                if b.value:
                    oleaut32.SysFreeString(b)
                return text

            candidates = []
            for i in range(count):
                item = ctypes.c_void_p()
                try:
                    if get_el(arr, i, ctypes.byref(item)) != 0 or not item.value:
                        continue
                    ct = ctypes.c_int(0)
                    _vcall(item, 21, ctypes.c_long, ctypes.POINTER(ctypes.c_int))(item, ctypes.byref(ct))
                    off = ctypes.c_int(0)
                    _vcall(item, 35, ctypes.c_long, ctypes.POINTER(ctypes.c_int))(item, ctypes.byref(off))
                    rc = wintypes.RECT()
                    if _vcall(item, 43, ctypes.c_long, ctypes.POINTER(wintypes.RECT))(item, ctypes.byref(rc)) != 0:
                        continue
                    nm = read_bstr(item, 23)
                    aid = read_bstr(item, 29)
                    cls = read_bstr(item, 30)
                    ht = read_bstr(item, 31)
                    candidates.append((int(ct.value), nm, aid, cls, ht, int(off.value), (rc.left, rc.top, rc.right, rc.bottom)))
                finally:
                    _com_release(item)
            return pick_chat_input_rect(candidates, win_rect, dpi_scale)
        except Exception:
            return None
        finally:
            _com_release(arr)
            _com_release(el)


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
        self.active_hwnd = None
        self.active_rect = None
        self.dpi_scale = 1.0
        self.visible = False
        self.last_geom = None
        self.ball_x = 0
        self.ball_y = 0
        self.pulse_step = 0
        self.last_ball_render_key = None
        self.menu_open = False
        self.drag_near_input = False
        # Optimistic per-agent position overrides so releasing a drag never snaps back before poll sync
        self.local_positions = {}
        self.uia_tracker = UIAInputTracker(self.stop_event)

        # Foreground reporting throttle
        self.last_reported_fg = None
        self.last_fg_report_at = 0.0

        # Hover circular Replay button state (Option A: matching circle centered directly above ball)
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

        self.phys_ball_size = 50
        self.replay_size = 44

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
            width=self.phys_ball_size,
            height=self.phys_ball_size,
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

        # Matching circular Replay button floating centered directly above the main ball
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
            width=self.replay_size,
            height=self.replay_size,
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

    def get_effective_ball_position(self, agent):
        if not agent:
            return None
        aid = agent.get("id")
        if aid and aid in self.local_positions:
            pos, expire_at = self.local_positions[aid]
            if time.monotonic() < expire_at:
                return pos
            self.local_positions.pop(aid, None)
        pos = agent.get("ballPosition")
        return pos if isinstance(pos, dict) else None

    def capture_window_position(self, rect, bx, by, size, dpi_scale):
        """Record exact drag drop coordinates relative to the nearest quadrant corner
        without snapping or moving the ball."""
        left, top, right, bottom = rect
        scale = max(1.0, float(dpi_scale or 1.0))
        cx = bx + size * 0.5
        cy = by + size * 0.5
        mid_x = (left + right) * 0.5
        mid_y = (top + bottom) * 0.5

        horiz = "l" if cx <= mid_x else "r"
        vert = "t" if cy <= mid_y else "b"
        anchor = vert + horiz  # "tl" | "tr" | "bl" | "br"

        if horiz == "l":
            ox = int(round((bx - left) / scale))
        else:
            ox = int(round((right - bx - size) / scale))

        if vert == "t":
            oy = int(round((by - top) / scale))
        else:
            oy = int(round((bottom - by - size) / scale))

        ox = max(-4000, min(4000, ox))
        oy = max(-4000, min(4000, oy))
        return {"mode": "window", "anchor": anchor, "offsetX": ox, "offsetY": oy}

    def capture_input_position(self, input_rect, win_rect, bx, by, size, dpi_scale):
        """Record position relative to the detected chat input box so the ball automatically
        follows when the input box moves (e.g., from center on new-chat to bottom in active chat)."""
        il, it, ir, ib = input_rect
        scale = max(1.0, float(dpi_scale or 1.0))
        cx = bx + size * 0.5
        cy = by + size * 0.5
        icx = (il + ir) * 0.5
        icy = (it + ib) * 0.5

        if cx >= ir - 16 * scale:
            side = "right"
            ox = int(round((bx - ir) / scale))
            oy = int(round((cy - icy) / scale))
        elif cx <= il + 16 * scale:
            side = "left"
            ox = int(round((il - (bx + size)) / scale))
            oy = int(round((cy - icy) / scale))
        elif cy < it:
            side = "top"
            ox = int(round((cx - icx) / scale))
            oy = int(round((it - (by + size)) / scale))
        else:
            side = "bottom"
            ox = int(round((cx - icx) / scale))
            oy = int(round((by - ib) / scale))

        ox = max(-800, min(800, ox))
        oy = max(-800, min(800, oy))
        fb = self.capture_window_position(win_rect, bx, by, size, scale)
        return {
            "mode": "input",
            "side": side,
            "offsetX": ox,
            "offsetY": oy,
            "fallback": {"anchor": fb["anchor"], "offsetX": fb["offsetX"], "offsetY": fb["offsetY"]},
        }

    def capture_position(self, rect, bx, by, size, dpi_scale, input_rect=None):
        scale = max(1.0, float(dpi_scale or 1.0))
        if input_rect is not None:
            cx = bx + size * 0.5
            cy = by + size * 0.5
            if rect_point_distance(input_rect, cx, cy) / scale <= 115.0:
                return self.capture_input_position(input_rect, rect, bx, by, size, scale)
        return self.capture_window_position(rect, bx, by, size, scale)

    def _compute_window_xy(self, rect, win_pos, size, dpi_scale):
        left, top, right, bottom = rect
        anchor = win_pos["anchor"]
        ox = int(round(int(win_pos.get("offsetX", 0)) * dpi_scale))
        oy = int(round(int(win_pos.get("offsetY", 0)) * dpi_scale))
        x = (left + ox) if anchor[1] == "l" else (right - size - ox)
        y = (top + oy) if anchor[0] == "t" else (bottom - size - oy)
        return x, y

    def compute_position(self, rect, cfg, agent, dpi_scale, input_rect=None):
        logical_size = int(cfg.get("size", 46))
        size = max(36, int(round(logical_size * dpi_scale)))
        left, top, right, bottom = rect
        pos = self.get_effective_ball_position(agent)

        if isinstance(pos, dict) and pos.get("mode") == "input":
            if input_rect is not None:
                il, it, ir, ib = input_rect
                icx = (il + ir) * 0.5
                icy = (it + ib) * 0.5
                ox = int(round(int(pos.get("offsetX", 14)) * dpi_scale))
                oy = int(round(int(pos.get("offsetY", 0)) * dpi_scale))
                side = pos.get("side") or "right"
                if side == "left":
                    x = il - size - ox
                    y = int(round(icy + oy - size * 0.5))
                elif side == "top":
                    x = int(round(icx + ox - size * 0.5))
                    y = it - size - oy
                elif side == "bottom":
                    x = int(round(icx + ox - size * 0.5))
                    y = ib + oy
                else:
                    x = ir + ox
                    y = int(round(icy + oy - size * 0.5))
                # Keep cleanly within the window vertical bounds when an input shrinks near bottom
                y = max(top + 4, min(y, bottom - size - 6))
            elif isinstance(pos.get("fallback"), dict) and pos["fallback"].get("anchor") in ("tl", "tr", "bl", "br"):
                x, y = self._compute_window_xy(rect, pos["fallback"], size, dpi_scale)
            else:
                margin_r = int(round(int(cfg.get("marginRight", 24)) * dpi_scale))
                margin_b = int(round(int(cfg.get("marginBottom", 78)) * dpi_scale))
                x = right - size - margin_r
                y = bottom - size - margin_b
        elif isinstance(pos, dict) and pos.get("anchor") in ("tl", "tr", "bl", "br"):
            x, y = self._compute_window_xy(rect, pos, size, dpi_scale)
        else:
            margin_r = int(round(int(cfg.get("marginRight", 24)) * dpi_scale))
            margin_b = int(round(int(cfg.get("marginBottom", 78)) * dpi_scale))
            x = right - size - margin_r
            y = bottom - size - margin_b

        vx1, vy1, vx2, vy2 = get_screen_bounds()
        x = max(vx1, min(x, vx2 - size))
        y = max(vy1, min(y, vy2 - size))
        return x, y, size

    def compute_replay_target(self):
        rsize = max(32, int(round(self.phys_ball_size * 0.88)))
        gap = max(6, int(round(7 * self.dpi_scale)))
        vx1, vy1, vx2, vy2 = get_screen_bounds()
        # Because rsize <= phys_ball_size, centering directly above the main ball
        # stays perfectly aligned with the ball center even near screen edges.
        rx = self.ball_x + (self.phys_ball_size - rsize) // 2
        ry = self.ball_y - rsize - gap
        if ry < vy1 + 4:
            ry = self.ball_y + self.phys_ball_size + gap
        rx = max(vx1 + 4, min(rx, vx2 - rsize - 4))
        ry = max(vy1 + 4, min(ry, vy2 - rsize - 4))
        return rx, ry, rsize

    def draw_replay_circle(self, rsize):
        if rsize != self.replay_size:
            self.replay_size = rsize
            self.replay_canvas.configure(width=rsize, height=rsize)
        c = self.replay_canvas
        c.delete("all")

        has_reply = bool(self.active_agent and self.active_agent.get("hasLastReply"))
        flashing = time.monotonic() < self.replay_flash_until

        if flashing:
            fill = "#1d4ed8"
            outline = "#bfdbfe"
            icon_color = "#eff6ff"
            label = "播中"
        elif has_reply:
            fill = "#213654" if self.hover_replay else "#1a2639"
            outline = "#93c5fd" if self.hover_replay else "#60a5fa"
            icon_color = "#eff6ff" if self.hover_replay else "#93c5fd"
            label = "重播"
        else:
            fill = "#232730"
            outline = "#4b5563"
            icon_color = "#8b93a5"
            label = "暂无"

        pad = max(2, int(round(rsize * 0.06)))
        stroke_outer = max(1.8, rsize * 0.045)
        c.create_oval(pad, pad, rsize - pad, rsize - pad, fill=fill, outline=outline, width=stroke_outer)

        # Vector circular replay arrow matching the main ball's clean stroke style
        cx = rsize * 0.5
        cy = rsize * 0.39
        rad = rsize * 0.175
        line_w = max(1.8, rsize * 0.055)
        # Draw a ~270-degree arc (from 55 deg counter-clockwise to 325 deg)
        c.create_arc(
            cx - rad, cy - rad, cx + rad, cy + rad,
            start=50, extent=275, style="arc", outline=icon_color, width=line_w
        )
        # Arrowhead at the top-right end of the arc (angle ~ 50 deg, pointing clockwise-down-right)
        ang = math.radians(50)
        tip_x = cx + rad * math.cos(ang) + rsize * 0.03
        tip_y = cy - rad * math.sin(ang) + rsize * 0.02
        ah = rsize * 0.095
        arrow_pts = [
            tip_x, tip_y,
            tip_x - ah * 1.05, tip_y - ah * 0.15,
            tip_x - ah * 0.15, tip_y - ah * 1.05,
        ]
        c.create_polygon(arrow_pts, fill=icon_color, outline="")

        # Crisp negative-pixel font centered inside the lower half of the circle
        font_px = -max(9, int(round(rsize * 0.215)))
        c.create_text(
            rsize * 0.5,
            rsize * 0.74,
            text=label,
            fill=outline if has_reply or flashing else icon_color,
            font=("Microsoft YaHei UI", font_px, "bold"),
        )

    def show_replay_popup(self):
        if not self.visible or not self.active_agent or self.dragging or self.menu_open:
            return
        self.cancel_replay_hide()
        target_x, target_y, rsize = self.compute_replay_target()
        self.draw_replay_circle(rsize)

        if self.replay_visible:
            self.replay_win.geometry(f"{rsize}x{rsize}+{target_x}+{target_y}")
            return

        self.replay_visible = True
        offset = max(6, int(round(8 * self.dpi_scale)))
        self.replay_win.geometry(f"{rsize}x{rsize}+{target_x}+{target_y + offset}")
        self.replay_win.deiconify()
        self.replay_hwnd = apply_noactivate_style(self.replay_win)

        steps = [target_y + int(offset * 0.55), target_y + int(offset * 0.2), target_y]

        def animate(i=0):
            if not self.replay_visible:
                return
            if i < len(steps):
                self.replay_win.geometry(f"{rsize}x{rsize}+{target_x}+{steps[i]}")
                self.replay_anim_job = self.root.after(22, lambda: animate(i + 1))

        animate(0)

    def cancel_replay_hide(self):
        if self.replay_hide_job is not None:
            try:
                self.root.after_cancel(self.replay_hide_job)
            except Exception:
                pass
            self.replay_hide_job = None

    def schedule_replay_hide(self, delay_ms=380):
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
        self.schedule_replay_hide(400)

    def on_replay_enter(self, _event):
        self.hover_replay = True
        self.cancel_replay_hide()
        self.draw_replay_circle(self.replay_size)

    def on_replay_leave(self, _event):
        self.hover_replay = False
        self.draw_replay_circle(self.replay_size)
        self.schedule_replay_hide(300)

    def on_replay_click(self, _event):
        if not self.active_agent:
            return
        if not self.active_agent.get("hasLastReply"):
            return
        aid = self.active_agent["id"]
        self.replay_flash_until = time.monotonic() + 1.2
        self.draw_replay_circle(self.replay_size)
        self.send_async("/api/replay", {"agentId": aid, "async": True})

    def draw_ball(self, agent, playback, size):
        is_speaking_enabled = bool(agent.get("speaking"))
        is_active_audio = bool(playback.get("speaking") and playback.get("agentId") == agent.get("id"))
        tag = str(agent.get("shortLabel") or agent.get("id", "")[:3]).upper()[:4]
        anim_phase = (self.pulse_step % 6) if is_active_audio else 0

        render_key = (agent.get("id"), is_speaking_enabled, is_active_audio, anim_phase, size, tag, self.drag_near_input)
        if render_key == self.last_ball_render_key:
            return
        self.last_ball_render_key = render_key

        if size != self.phys_ball_size:
            self.phys_ball_size = size
            self.canvas.configure(width=size, height=size)
        c = self.canvas
        c.delete("all")

        pad = max(2, int(round(size * 0.055)))
        stroke_outer = max(2.0, size * 0.045)
        if self.drag_near_input:
            ring_color = "#60a5fa"
            fill_color = "#1a2639"
            icon_color = "#93c5fd"
        elif is_active_audio:
            ring_color = "#5eead4" if (anim_phase % 2 == 0) else "#2dd4bf"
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

        c.create_oval(pad, pad, size - pad, size - pad, fill=fill_color, outline=ring_color, width=stroke_outer)

        # Speaker vector cleanly centered in upper-middle half
        cx = size * 0.44
        cy = size * 0.40
        scale = size / 54.0
        body = [
            cx - 8.5 * scale, cy - 3.6 * scale,
            cx - 3.2 * scale, cy - 3.6 * scale,
            cx + 2.6 * scale, cy - 8.6 * scale,
            cx + 2.6 * scale, cy + 8.6 * scale,
            cx - 3.2 * scale, cy + 3.6 * scale,
            cx - 8.5 * scale, cy + 3.6 * scale,
        ]
        c.create_polygon(body, fill=icon_color, outline="")

        if is_active_audio:
            # Animate sound waves ONLY while this agent is actively speaking
            wave_step = anim_phase % 3
            w1 = 4.6 * scale
            c.create_arc(
                cx + 2.2 * scale, cy - w1, cx + 2.2 * scale + 2 * w1, cy + w1,
                start=-52, extent=104, style="arc",
                outline=icon_color,
                width=max(1.8, (2.2 if wave_step == 0 else 1.9) * scale),
            )
            if wave_step >= 1:
                w2 = 8.2 * scale
                c.create_arc(
                    cx + 2.6 * scale, cy - w2, cx + 2.6 * scale + 2 * w2, cy + w2,
                    start=-52, extent=104, style="arc",
                    outline="#ecfeff" if wave_step == 2 else ring_color,
                    width=max(1.6, (2.1 if wave_step == 2 else 1.7) * scale),
                )
        elif is_speaking_enabled:
            # Completely static when idle (enabled, not currently speaking)
            w1 = 4.6 * scale
            c.create_arc(
                cx + 2.2 * scale, cy - w1, cx + 2.2 * scale + 2 * w1, cy + w1,
                start=-52, extent=104, style="arc", outline=icon_color, width=max(1.6, 1.9 * scale)
            )
            w2 = 8.2 * scale
            c.create_arc(
                cx + 2.6 * scale, cy - w2, cx + 2.6 * scale + 2 * w2, cy + w2,
                start=-52, extent=104, style="arc", outline=ring_color, width=max(1.4, 1.7 * scale)
            )
        else:
            c.create_line(
                cx - 9.2 * scale, cy + 8.8 * scale,
                cx + 10.8 * scale, cy - 8.8 * scale,
                fill="#f07178", width=max(2.0, 2.3 * scale), capstyle="round"
            )

        # Negative pixel font size keeps the agent badge neatly inside the circle at any DPI
        font_px = -max(9, int(round(size * 0.19)))
        c.create_text(
            size * 0.5,
            size * 0.75,
            text=tag,
            fill=ring_color,
            font=("Segoe UI", font_px, "bold"),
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
        self.phys_ball_size = size
        geom = f"{size}x{size}+{x}+{y}"
        if geom != self.last_geom:
            self.root.geometry(geom)
            self.last_geom = geom
            if self.replay_visible:
                rx, ry, rsize = self.compute_replay_target()
                self.replay_win.geometry(f"{rsize}x{rsize}+{rx}+{ry}")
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
                        any_agent = match_agent_for_window(pid, pname, pexe, title, agents, require_attached=False)
                        self.report_foreground(any_agent["id"] if any_agent else "")

                        matched = any_agent if (any_agent and any_agent.get("attached")) else None
                        if matched:
                            rect = get_window_rect(fg)
                            dpi = get_window_dpi_scale(fg)
                            if rect and is_main_agent_window(fg, rect, dpi):
                                if self.active_agent and self.active_agent.get("id") != matched.get("id"):
                                    self.hide_replay_popup()
                                self.dpi_scale = dpi
                                self.active_agent = matched
                                self.active_hwnd = fg
                                self.active_rect = rect
                                pos_cfg = self.get_effective_ball_position(matched)
                                fast_uia = bool(isinstance(pos_cfg, dict) and pos_cfg.get("mode") == "input")
                                self.uia_tracker.set_target(fg, rect, dpi, fast_mode=fast_uia)
                                input_rect, _has_scanned = self.uia_tracker.get_input_state(fg, grace_sec=0.5)
                                if input_rect is None:
                                    # Not on a chat/conversation page (e.g. plugins marketplace / settings / search view):
                                    # keep tracking foreground state, but hide the floating ball completely.
                                    self.hide()
                                    self.active_agent = matched
                                    self.active_hwnd = fg
                                    self.active_rect = rect
                                    self.dpi_scale = dpi
                                    self.root.after(150, self.tick)
                                    return
                                x, y, size = self.compute_position(rect, fb_cfg, matched, self.dpi_scale, input_rect=input_rect)
                                self.show_at(x, y, size)
                                if playback.get("speaking") and playback.get("agentId") == matched.get("id"):
                                    self.pulse_step = (self.pulse_step + 1) % 6
                                else:
                                    self.pulse_step = 0
                                self.draw_ball(matched, playback, size)
                                if self.replay_visible:
                                    _, _, rsize = self.compute_replay_target()
                                    self.draw_replay_circle(rsize)
                                self.root.after(150, self.tick)
                                return
                            # Foreground belongs to an agent process, but it is a tray context menu / popup / tiny helper.
                            # Keep ball steady if its main window is still visible; otherwise hide instead of jumping to taskbar.
                            if (
                                self.visible
                                and self.active_agent
                                and self.active_agent.get("id") == matched.get("id")
                                and self.active_hwnd
                                and user32.IsWindow(self.active_hwnd)
                                and user32.IsWindowVisible(self.active_hwnd)
                                and not user32.IsIconic(self.active_hwnd)
                            ):
                                if playback.get("speaking") and playback.get("agentId") == matched.get("id"):
                                    self.pulse_step = (self.pulse_step + 1) % 6
                                else:
                                    self.pulse_step = 0
                                self.draw_ball(matched, playback, self.phys_ball_size)
                                self.root.after(150, self.tick)
                                return
                    else:
                        self.report_foreground("")
                    self.uia_tracker.set_target(None, None, 1.0, False)
                    self.active_agent = None
                    self.active_hwnd = None
                    self.active_rect = None
                    self.hide()
                elif self.active_agent:
                    fresh = next((a for a in agents if a["id"] == self.active_agent["id"]), None)
                    if fresh and fresh.get("attached"):
                        self.active_agent = fresh
                        self.report_foreground(fresh["id"])
                        if playback.get("speaking") and playback.get("agentId") == fresh.get("id"):
                            self.pulse_step = (self.pulse_step + 1) % 6
                        else:
                            self.pulse_step = 0
                        self.draw_ball(fresh, playback, self.phys_ball_size)
                        if self.replay_visible:
                            self.draw_replay_circle(self.replay_size)
                    else:
                        self.hide()
            else:
                self.report_foreground("")
                self.hide()
        elif self.active_agent:
            fresh = next((a for a in agents if a["id"] == self.active_agent["id"]), self.active_agent)
            self.active_agent = fresh
            self.report_foreground(fresh["id"])
            if playback.get("speaking") and playback.get("agentId") == fresh.get("id"):
                self.pulse_step = (self.pulse_step + 1) % 6
            else:
                self.pulse_step = 0
            self.draw_ball(fresh, playback, self.phys_ball_size)

        self.root.after(150, self.tick)

    def on_press(self, event):
        self.dragging = True
        self.drag_moved = False
        self.drag_near_input = False
        self.drag_start_x = event.x_root
        self.drag_start_y = event.y_root
        self.win_start_x = self.root.winfo_x()
        self.win_start_y = self.root.winfo_y()
        if self.active_hwnd and self.active_rect:
            self.uia_tracker.set_target(self.active_hwnd, self.active_rect, self.dpi_scale, fast_mode=True)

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
            geom = f"{self.phys_ball_size}x{self.phys_ball_size}+{nx}+{ny}"
            self.root.geometry(geom)
            self.last_geom = geom
            input_rect = self.uia_tracker.get_input_rect(self.active_hwnd) if self.active_hwnd else None
            near = False
            if input_rect is not None:
                cx = nx + self.phys_ball_size * 0.5
                cy = ny + self.phys_ball_size * 0.5
                near = (rect_point_distance(input_rect, cx, cy) / max(1.0, self.dpi_scale)) <= 115.0
            if near != self.drag_near_input:
                self.drag_near_input = near
                if self.active_agent:
                    snap = self.get_snapshot() or {}
                    self.draw_ball(self.active_agent, snap.get("playback") or {}, self.phys_ball_size)

    def on_release(self, event):
        was_drag = self.drag_moved
        self.dragging = False
        self.drag_moved = False
        was_near = self.drag_near_input
        self.drag_near_input = False
        if was_near and self.active_agent:
            snap = self.get_snapshot() or {}
            self.draw_ball(self.active_agent, snap.get("playback") or {}, self.phys_ball_size)

        if was_drag and self.active_rect and self.active_agent:
            aid = self.active_agent["id"]
            bx = self.root.winfo_x()
            by = self.root.winfo_y()
            self.ball_x = bx
            self.ball_y = by
            input_rect = self.uia_tracker.get_input_rect(self.active_hwnd) if self.active_hwnd else None
            pos = self.capture_position(self.active_rect, bx, by, self.phys_ball_size, self.dpi_scale, input_rect=input_rect)
            self.local_positions[aid] = (pos, time.monotonic() + 2.5)
            self.active_agent["ballPosition"] = pos
            self.send_async("/api/ball/offset", {"agentId": aid, "ballPosition": pos})
            return

        if self.active_agent:
            aid = self.active_agent["id"]
            next_speaking = not bool(self.active_agent.get("speaking"))
            self.active_agent["speaking"] = next_speaking
            snap = self.get_snapshot() or {}
            self.draw_ball(self.active_agent, snap.get("playback") or {}, self.phys_ball_size)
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
            label="再次朗读上一条回复",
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
        cur_pos = self.get_effective_ball_position(agent)
        has_custom_pos = cur_pos is not None
        is_input_docked = isinstance(cur_pos, dict) and cur_pos.get("mode") == "input"
        cur_input_rect = self.uia_tracker.get_input_rect(self.active_hwnd) if self.active_hwnd else None

        def do_dock_input():
            fb = self.capture_window_position(self.active_rect, self.ball_x, self.ball_y, self.phys_ball_size, self.dpi_scale) if self.active_rect else {"anchor": "br", "offsetX": 24, "offsetY": 78}
            new_pos = {
                "mode": "input",
                "side": "right",
                "offsetX": 14,
                "offsetY": 0,
                "fallback": {"anchor": fb["anchor"], "offsetX": fb["offsetX"], "offsetY": fb["offsetY"]},
            }
            self.local_positions[aid] = (new_pos, time.monotonic() + 2.5)
            if self.active_agent and self.active_agent.get("id") == aid:
                self.active_agent["ballPosition"] = new_pos
            if self.active_hwnd and self.active_rect:
                self.uia_tracker.set_target(self.active_hwnd, self.active_rect, self.dpi_scale, fast_mode=True)
            self.send_async("/api/ball/offset", {"agentId": aid, "ballPosition": new_pos})

        def do_undock_input():
            if not self.active_rect:
                return
            win_pos = self.capture_window_position(self.active_rect, self.ball_x, self.ball_y, self.phys_ball_size, self.dpi_scale)
            self.local_positions[aid] = (win_pos, time.monotonic() + 2.5)
            if self.active_agent and self.active_agent.get("id") == aid:
                self.active_agent["ballPosition"] = win_pos
            self.send_async("/api/ball/offset", {"agentId": aid, "ballPosition": win_pos})

        def do_reset_pos():
            self.local_positions[aid] = (None, time.monotonic() + 2.5)
            if self.active_agent and self.active_agent.get("id") == aid:
                self.active_agent["ballPosition"] = None
            self.send_async("/api/ball/offset", {"agentId": aid, "reset": True})

        if is_input_docked:
            menu.add_command(
                label="✓ 已吸附输入框（点击改为固定窗口位置）",
                command=do_undock_input,
            )
        else:
            menu.add_command(
                label="吸附到输入框右侧（自动跟随）" if cur_input_rect else "吸附到输入框右侧（当前窗口未检测到输入框）",
                state="normal" if cur_input_rect else "disabled",
                command=do_dock_input,
            )

        menu.add_command(
            label="重置此窗口悬浮球位置",
            state="normal" if has_custom_pos else "disabled",
            command=do_reset_pos,
        )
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
    parser.add_argument("--token", default="")
    args = parser.parse_args()
    token = os.environ.pop("MAGPIE_VOICE_BALL_TOKEN", "") or args.token
    if not token:
        raise SystemExit("Missing MAGPIE_VOICE_BALL_TOKEN")
    app = FloatingBallApp(args.url, token)
    app.run()


if __name__ == "__main__":
    main()
