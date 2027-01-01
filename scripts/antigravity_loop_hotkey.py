"""Windows-native foreground-scoped hotkey daemon for launching autonomous-loop in Antigravity.

Zero third-party dependencies (standard library + Win32 user32/kernel32 via ctypes).
Designed to run silently under pythonw.exe with no console window and zero global
keyboard hooks (WH_KEYBOARD_LL): hotkeys are dynamically registered via RegisterHotKey
ONLY while Antigravity.exe is the active foreground window, and unregistered immediately
on foreground loss via SetWinEventHook(EVENT_SYSTEM_FOREGROUND) plus periodic 2s reconcile.

All timed hotkey stages (modifier release wait, paste settle, optional Enter, clipboard
restore) execute via a non-blocking Win32 WM_TIMER state machine so WndProc never blocks
foreground events or WM_CLOSE shutdown.
"""

from __future__ import annotations

import argparse
import ctypes
import ctypes.wintypes as wt
import datetime as dt
from enum import Enum
import hashlib
import json
import os
from pathlib import Path
import sys
import threading
import time
from typing import Callable, Dict, List, Optional, Protocol, Sequence, Tuple

DEFAULT_TARGET_PROCESS = "Antigravity.exe"
DEFAULT_FILL_PROMPT = (
    "启用 autonomous-loop 自动迭代推进当前任务"
    "（先 Stage 0 核验并冻结目标契约，外发/部署留人工确认）："
)
DEFAULT_SEND_PROMPT = (
    "启用 autonomous-loop 自动迭代推进当前任务"
    "（先 Stage 0 核验并冻结目标契约，外发/部署留人工确认）。"
)

HOTKEY_ID_FILL = 1
HOTKEY_ID_SEND = 2
TIMER_ID_RECONCILE = 1
TIMER_ID_JOB = 2

# Win32 constants
MOD_ALT = 0x0001
MOD_CONTROL = 0x0002
MOD_NOREPEAT = 0x4000

VK_RETURN = 0x0D
VK_SHIFT = 0x10
VK_CONTROL = 0x11
VK_MENU = 0x12
VK_L = 0x4C
VK_V = 0x56
VK_LWIN = 0x5B
VK_RWIN = 0x5C
VK_LSHIFT = 0xA0
VK_RSHIFT = 0xA1
VK_LCONTROL = 0xA2
VK_RCONTROL = 0xA3
VK_LMENU = 0xA4
VK_RMENU = 0xA5

MODIFIER_VKS: Tuple[int, ...] = (
    VK_MENU,
    VK_LMENU,
    VK_RMENU,
    VK_CONTROL,
    VK_LCONTROL,
    VK_RCONTROL,
    VK_SHIFT,
    VK_LSHIFT,
    VK_RSHIFT,
    VK_LWIN,
    VK_RWIN,
)
RELEASE_WATCH_VKS: Tuple[int, ...] = MODIFIER_VKS + (VK_L,)

WM_DESTROY = 0x0002
WM_CLOSE = 0x0010
WM_TIMER = 0x0113
WM_HOTKEY = 0x0312

EVENT_SYSTEM_FOREGROUND = 0x0003
EVENT_SYSTEM_MINIMIZESTART = 0x0016
WINEVENT_OUTOFCONTEXT = 0x0000
WINEVENT_SKIPOWNPROCESS = 0x0002

PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
ERROR_NO_MORE_FILES = 18
ERROR_ALREADY_EXISTS = 183
TH32CS_SNAPPROCESS = 0x00000002
INVALID_HANDLE_VALUE = ctypes.c_void_p(-1).value
STD_INPUT_HANDLE = wt.DWORD(-10).value
FILE_TYPE_PIPE = 0x0003
MAX_PATH = 260

INPUT_KEYBOARD = 1
KEYEVENTF_KEYUP = 0x0002
KEYEVENTF_UNICODE = 0x0004

GMEM_MOVEABLE = 0x0002
CF_TEXT = 1
CF_BITMAP = 2
CF_OEMTEXT = 7
CF_DIB = 8
CF_PALETTE = 9
CF_UNICODETEXT = 13
CF_HDROP = 15
CF_LOCALE = 16
CF_DIBV5 = 17

SAFE_STANDARD_CLIPBOARD_FORMATS = frozenset(
    {
        CF_TEXT,
        CF_OEMTEXT,
        CF_DIB,
        CF_UNICODETEXT,
        CF_HDROP,
        CF_LOCALE,
        CF_DIBV5,
    }
)
SAFE_NAMED_CLIPBOARD_FORMATS = (
    "HTML Format",
    "Rich Text Format",
    "PNG",
    "text/html",
    "vscode-editor-data",
    "UniformResourceLocator",
    "UniformResourceLocatorW",
)
IGNORABLE_CLIPBOARD_METADATA_NAMES = (
    "CanIncludeInClipboardHistory",
    "ExcludeClipboardContentFromMonitorProcessing",
    "CanUploadToCloudClipboard",
    "Clipboard Viewer Ignore",
    "Chromium internal source RFH token",
    "Chromium internal source URL",
    "Chromium Web Custom MIME Data Format",
    "org.chromium.web-custom-data",
)
MAX_CLIPBOARD_FORMAT_BYTES = 32 * 1024 * 1024
MAX_CLIPBOARD_TOTAL_BYTES = 64 * 1024 * 1024
MAX_LOG_BYTES = 256 * 1024

# 64-bit safe Win32 aliases
WPARAM = ctypes.c_size_t
LPARAM = ctypes.c_ssize_t
LRESULT = ctypes.c_ssize_t
ULONG_PTR = ctypes.c_size_t
HWINEVENTHOOK = wt.HANDLE


class MOUSEINPUT(ctypes.Structure):
    _fields_ = [
        ("dx", wt.LONG),
        ("dy", wt.LONG),
        ("mouseData", wt.DWORD),
        ("dwFlags", wt.DWORD),
        ("time", wt.DWORD),
        ("dwExtraInfo", ULONG_PTR),
    ]


class KEYBDINPUT(ctypes.Structure):
    _fields_ = [
        ("wVk", wt.WORD),
        ("wScan", wt.WORD),
        ("dwFlags", wt.DWORD),
        ("time", wt.DWORD),
        ("dwExtraInfo", ULONG_PTR),
    ]


class HARDWAREINPUT(ctypes.Structure):
    _fields_ = [
        ("uMsg", wt.DWORD),
        ("wParamL", wt.WORD),
        ("wParamH", wt.WORD),
    ]


class _INPUT_UNION(ctypes.Union):
    _fields_ = [
        ("mi", MOUSEINPUT),
        ("ki", KEYBDINPUT),
        ("hi", HARDWAREINPUT),
    ]


class INPUT(ctypes.Structure):
    _anonymous_ = ("_u",)
    _fields_ = [
        ("type", wt.DWORD),
        ("_u", _INPUT_UNION),
    ]


WNDPROC = ctypes.WINFUNCTYPE(LRESULT, wt.HWND, wt.UINT, WPARAM, LPARAM)
WINEVENTPROC = ctypes.WINFUNCTYPE(
    None,
    HWINEVENTHOOK,
    wt.DWORD,
    wt.HWND,
    wt.LONG,
    wt.LONG,
    wt.DWORD,
    wt.DWORD,
)


class WNDCLASSEXW(ctypes.Structure):
    _fields_ = [
        ("cbSize", wt.UINT),
        ("style", wt.UINT),
        ("lpfnWndProc", WNDPROC),
        ("cbClsExtra", ctypes.c_int),
        ("cbWndExtra", ctypes.c_int),
        ("hInstance", wt.HINSTANCE),
        ("hIcon", wt.HANDLE),
        ("hCursor", wt.HANDLE),
        ("hbrBackground", wt.HANDLE),
        ("lpszMenuName", wt.LPCWSTR),
        ("lpszClassName", wt.LPCWSTR),
        ("hIconSm", wt.HANDLE),
    ]


class PROCESSENTRY32W(ctypes.Structure):
    _fields_ = [
        ("dwSize", wt.DWORD),
        ("cntUsage", wt.DWORD),
        ("th32ProcessID", wt.DWORD),
        ("th32DefaultHeapID", ULONG_PTR),
        ("th32ModuleID", wt.DWORD),
        ("cntThreads", wt.DWORD),
        ("th32ParentProcessID", wt.DWORD),
        ("pcPriClassBase", wt.LONG),
        ("dwFlags", wt.DWORD),
        ("szExeFile", wt.WCHAR * MAX_PATH),
    ]


class SnapshotStatus(Enum):
    EMPTY = "empty"
    COMPLETE = "complete"
    UNSUPPORTED = "unsupported"
    FAILED = "failed"


class JobStage(Enum):
    IDLE = "idle"
    WAIT_RELEASE = "wait_release"
    WAIT_BEFORE_ENTER = "wait_before_enter"
    WAIT_RESTORE = "wait_restore"


def normalize_process_name(raw: Optional[str]) -> str:
    """Return lowercase executable basename without directory components."""
    if not raw:
        return ""
    cleaned = raw.strip().replace("/", "\\")
    if not cleaned:
        return ""
    return cleaned.rsplit("\\", 1)[-1].strip().lower()


def is_target_process(actual: Optional[str], target: str = DEFAULT_TARGET_PROCESS) -> bool:
    """Match executable basenames case-insensitively."""
    norm_actual = normalize_process_name(actual)
    norm_target = normalize_process_name(target)
    return bool(norm_actual and norm_target and norm_actual == norm_target)


def compute_mutex_name(state_dir: Path) -> str:
    """Derive a per-state-directory Local mutex name so isolated tests never collide."""
    canonical = str(state_dir.resolve()).lower().encode("utf-8")
    digest = hashlib.sha256(canonical).hexdigest()[:16]
    return f"Local\\AntigravityLoopHotkey_{digest}"


def default_state_dir() -> Path:
    local_app_data = os.environ.get("LOCALAPPDATA")
    if local_app_data:
        return Path(local_app_data) / "antigravity-loop-hotkey"
    return Path.home() / "AppData" / "Local" / "antigravity-loop-hotkey"


def verify_win32_abi_sizes() -> Dict[str, object]:
    ptr_size = ctypes.sizeof(ctypes.c_void_p)
    if ptr_size == 8:
        expected = {
            "INPUT": 40,
            "MOUSEINPUT": 32,
            "KEYBDINPUT": 24,
            "WNDCLASSEXW": 80,
            "MSG": 48,
            "PROCESSENTRY32W": 568,
        }
    else:
        expected = {
            "INPUT": 28,
            "MOUSEINPUT": 24,
            "KEYBDINPUT": 16,
            "WNDCLASSEXW": 48,
            "MSG": 28,
            "PROCESSENTRY32W": 556,
        }
    actual = {
        "INPUT": ctypes.sizeof(INPUT),
        "MOUSEINPUT": ctypes.sizeof(MOUSEINPUT),
        "KEYBDINPUT": ctypes.sizeof(KEYBDINPUT),
        "WNDCLASSEXW": ctypes.sizeof(WNDCLASSEXW),
        "MSG": ctypes.sizeof(wt.MSG),
        "PROCESSENTRY32W": ctypes.sizeof(PROCESSENTRY32W),
    }
    return {
        "pointerBytes": ptr_size,
        "expected": expected,
        "actual": actual,
        "ok": actual == expected,
    }


class TargetPresenceMonitor:
    """Decides when the daemon should auto-exit after the target process disappears."""

    def __init__(
        self,
        grace_seconds: float,
        *,
        monotonic: Callable[[], float] = time.monotonic,
    ) -> None:
        self.grace_seconds = max(0.0, float(grace_seconds))
        self.monotonic = monotonic
        self._missing_since: Optional[float] = None

    def check(self, is_running: bool) -> bool:
        """Return True once target has been absent for at least grace_seconds."""
        if self.grace_seconds <= 0.0:
            return False
        if is_running:
            self._missing_since = None
            return False
        now = self.monotonic()
        if self._missing_since is None:
            self._missing_since = now
            return False
        return (now - self._missing_since) >= self.grace_seconds


class HotkeyBackend(Protocol):
    def get_foreground_info(self) -> Tuple[int, int, str]: ...
    def register_hotkey(self, hotkey_id: int, modifiers: int, vk: int) -> bool: ...
    def unregister_hotkey(self, hotkey_id: int) -> bool: ...
    def is_key_down(self, vk: int) -> bool: ...
    def snapshot_clipboard(self) -> Tuple[SnapshotStatus, List[Tuple[int, bytes]]]: ...
    def write_clipboard_text(
        self, text: str, fallback_restore: Optional[Sequence[Tuple[int, bytes]]] = None
    ) -> Tuple[bool, int]: ...
    def restore_clipboard_if_unchanged(
        self, snapshot: Sequence[Tuple[int, bytes]], expected_seq: int
    ) -> bool: ...
    def send_ctrl_v(self) -> bool: ...
    def send_unicode_text(self, text: str) -> bool: ...
    def send_enter(self) -> bool: ...


class HotkeyFocusController:
    """Non-blocking foreground-scoped hotkey manager and timer-driven paste state machine."""

    def __init__(
        self,
        backend: HotkeyBackend,
        *,
        target_process: str = DEFAULT_TARGET_PROCESS,
        fill_prompt: str = DEFAULT_FILL_PROMPT,
        send_prompt: str = DEFAULT_SEND_PROMPT,
        debounce_s: float = 0.35,
        release_timeout_s: float = 1.6,
        paste_settle_s: float = 0.26,
        send_pre_enter_s: float = 0.16,
        send_post_enter_s: float = 0.14,
        monotonic: Callable[[], float] = time.monotonic,
        log: Optional[Callable[[str], None]] = None,
    ) -> None:
        self.backend = backend
        self.target_process = target_process
        self.fill_prompt = fill_prompt
        self.send_prompt = send_prompt
        self.debounce_s = debounce_s
        self.release_timeout_s = release_timeout_s
        self.paste_settle_s = paste_settle_s
        self.send_pre_enter_s = send_pre_enter_s
        self.send_post_enter_s = send_post_enter_s
        self.monotonic = monotonic
        self.log = log or (lambda _msg: None)

        self.registered_ids: set[int] = set()
        self._last_completed_ts = -1e9
        self._stage: JobStage = JobStage.IDLE
        self._job_auto_send = False
        self._job_prompt = ""
        self._job_initial_hwnd = 0
        self._job_initial_pid = 0
        self._job_deadline = 0.0
        self._job_snapshot: List[Tuple[int, bytes]] = []
        self._job_clip_seq = 0
        self._job_clip_written = False
        self._last_outcome: Tuple[bool, str] = (True, "idle")

    @property
    def is_registered(self) -> bool:
        return bool(self.registered_ids)

    @property
    def is_busy(self) -> bool:
        return self._stage != JobStage.IDLE

    @property
    def stage(self) -> JobStage:
        return self._stage

    @property
    def last_outcome(self) -> Tuple[bool, str]:
        return self._last_outcome

    def _same_target_window(self, initial_hwnd: int, initial_pid: int) -> bool:
        hwnd, pid, proc_name = self.backend.get_foreground_info()
        return (
            hwnd != 0
            and hwnd == initial_hwnd
            and pid != 0
            and pid == initial_pid
            and is_target_process(proc_name, self.target_process)
        )

    def sync_foreground(self) -> bool:
        """Register both hotkeys iff target_process is foreground; otherwise unregister."""
        _hwnd, _pid, proc_name = self.backend.get_foreground_info()
        target_active = is_target_process(proc_name, self.target_process)
        if target_active:
            newly_registered: List[str] = []
            if HOTKEY_ID_FILL not in self.registered_ids:
                if self.backend.register_hotkey(
                    HOTKEY_ID_FILL, MOD_ALT | MOD_NOREPEAT, VK_L
                ):
                    self.registered_ids.add(HOTKEY_ID_FILL)
                    newly_registered.append("Alt+L")
                else:
                    self.log("warn: RegisterHotKey failed for Alt+L (may be in use)")
            if HOTKEY_ID_SEND not in self.registered_ids:
                if self.backend.register_hotkey(
                    HOTKEY_ID_SEND, MOD_CONTROL | MOD_ALT | MOD_NOREPEAT, VK_L
                ):
                    self.registered_ids.add(HOTKEY_ID_SEND)
                    newly_registered.append("Ctrl+Alt+L")
                else:
                    self.log("warn: RegisterHotKey failed for Ctrl+Alt+L (may be in use)")
            if newly_registered:
                self.log(
                    f"focus: registered {','.join(newly_registered)} (fg={proc_name} hwnd={_hwnd})"
                )
            return True

        if self.registered_ids:
            self.unregister_all()
            self.log(f"focus: unregistered hotkeys (fg={proc_name or 'none'})")
        if self._stage == JobStage.WAIT_RELEASE:
            self._finish_job(False, "foreground_lost_before_paste")
        return False

    def unregister_all(self) -> None:
        for hotkey_id in list(self.registered_ids):
            self.backend.unregister_hotkey(hotkey_id)
            self.registered_ids.discard(hotkey_id)

    def _finish_job(self, ok: bool, reason: str) -> Tuple[bool, str]:
        if self._job_clip_written:
            self.backend.restore_clipboard_if_unchanged(
                self._job_snapshot, self._job_clip_seq
            )
        label = "Ctrl+Alt+L" if self._job_auto_send else "Alt+L"
        self.log(f"hotkey {label}: ok={ok} reason={reason}")
        self._last_outcome = (ok, reason)
        self._last_completed_ts = self.monotonic()
        self._stage = JobStage.IDLE
        self._job_snapshot = []
        self._job_clip_seq = 0
        self._job_clip_written = False
        self._job_prompt = ""
        self._job_initial_hwnd = 0
        self._job_initial_pid = 0
        return ok, reason

    def abort_and_restore(self) -> None:
        """Synchronously restore clipboard and reset job state on shutdown."""
        if self._stage != JobStage.IDLE:
            self._finish_job(False, "shutdown")

    def start_hotkey(self, hotkey_id: int) -> Tuple[bool, str]:
        """Begin non-blocking hotkey state machine; call step_job() on WM_TIMER."""
        if hotkey_id not in (HOTKEY_ID_FILL, HOTKEY_ID_SEND):
            return False, "unknown_hotkey"
        label = "Ctrl+Alt+L" if hotkey_id == HOTKEY_ID_SEND else "Alt+L"
        if self._stage != JobStage.IDLE:
            self.log(f"hotkey {label}: skipped reason=in_flight")
            return False, "in_flight"
        now = self.monotonic()
        if (now - self._last_completed_ts) < self.debounce_s:
            self.log(f"hotkey {label}: skipped reason=debounced")
            return False, "debounced"

        hwnd, pid, proc_name = self.backend.get_foreground_info()
        if not (hwnd and pid and is_target_process(proc_name, self.target_process)):
            self.log(f"hotkey {label}: skipped reason=foreground_not_target fg={proc_name or 'none'}")
            return False, "foreground_not_target"

        auto_send = hotkey_id == HOTKEY_ID_SEND
        prompt = self.send_prompt if auto_send else self.fill_prompt
        if not prompt:
            return False, "empty_prompt"

        self._job_auto_send = auto_send
        self._job_prompt = prompt
        self._job_initial_hwnd = hwnd
        self._job_initial_pid = pid
        self._job_snapshot = []
        self._job_clip_seq = 0
        self._job_clip_written = False
        self._job_deadline = now + max(0.0, self.release_timeout_s)
        self._stage = JobStage.WAIT_RELEASE

        # Fast-path if keys are already up
        self.step_job()
        return True, "started"

    def step_job(self) -> bool:
        """Advance state machine by one non-blocking tick. Returns True while job active."""
        if self._stage == JobStage.IDLE:
            return False

        now = self.monotonic()

        if self._stage == JobStage.WAIT_RELEASE:
            if not self._same_target_window(self._job_initial_hwnd, self._job_initial_pid):
                self._finish_job(False, "foreground_changed_before_paste")
                return False
            if any(self.backend.is_key_down(vk) for vk in RELEASE_WATCH_VKS):
                if now >= self._job_deadline:
                    self._finish_job(False, "modifier_release_timeout")
                    return False
                return True

            status, snapshot = self.backend.snapshot_clipboard()
            if status in (SnapshotStatus.EMPTY, SnapshotStatus.COMPLETE):
                # Re-verify foreground right after clipboard snapshot
                if not self._same_target_window(self._job_initial_hwnd, self._job_initial_pid):
                    self._finish_job(False, "foreground_changed_before_paste")
                    return False

                ok_write, seq = self.backend.write_clipboard_text(
                    self._job_prompt, fallback_restore=snapshot
                )
                if not ok_write or seq == 0:
                    self._finish_job(False, "clipboard_write_failed")
                    return False

                self._job_snapshot = snapshot
                self._job_clip_seq = seq
                self._job_clip_written = True

                if not self._same_target_window(self._job_initial_hwnd, self._job_initial_pid):
                    self._finish_job(False, "foreground_changed_before_paste")
                    return False

                if not self.backend.send_ctrl_v():
                    self._finish_job(False, "send_ctrl_v_failed")
                    return False
            else:
                # Zero-clipboard fallback: leave unsupported/oversized/locked clipboard
                # completely untouched and inject text directly via KEYEVENTF_UNICODE.
                if not self._same_target_window(self._job_initial_hwnd, self._job_initial_pid):
                    self._finish_job(False, "foreground_changed_before_paste")
                    return False
                if not self.backend.send_unicode_text(self._job_prompt):
                    self._finish_job(False, f"unicode_fallback_failed_{status.value}")
                    return False
                self.log(f"info: used zero-clipboard unicode fallback (clipboard={status.value})")

            if self._job_auto_send:
                self._stage = JobStage.WAIT_BEFORE_ENTER
                self._job_deadline = self.monotonic() + max(0.0, self.send_pre_enter_s)
            elif self._job_clip_written:
                self._stage = JobStage.WAIT_RESTORE
                self._job_deadline = self.monotonic() + max(0.0, self.paste_settle_s)
            else:
                self._finish_job(True, "ok_unicode_fallback")
                return False
            return True

        if self._stage == JobStage.WAIT_BEFORE_ENTER:
            if not self._same_target_window(self._job_initial_hwnd, self._job_initial_pid):
                self._finish_job(False, "foreground_changed_before_enter")
                return False
            if now < self._job_deadline:
                return True
            if any(self.backend.is_key_down(vk) for vk in MODIFIER_VKS):
                self._finish_job(False, "modifier_held_before_enter")
                return False
            if not self.backend.send_enter():
                self._finish_job(False, "send_enter_failed")
                return False
            self._stage = JobStage.WAIT_RESTORE
            self._job_deadline = self.monotonic() + max(0.0, self.send_post_enter_s)
            return True

        if self._stage == JobStage.WAIT_RESTORE:
            if now < self._job_deadline:
                return True
            self._finish_job(True, "ok")
            return False

        return False


class Win32Backend:
    """Thin ctypes wrapper over Win32 user32/kernel32 APIs (64-bit safe)."""

    def __init__(self, hwnd: Optional[int] = None) -> None:
        if sys.platform != "win32":
            raise RuntimeError("Win32Backend requires Windows.")
        self.hwnd = hwnd
        self.user32 = ctypes.WinDLL("user32", use_last_error=True)
        self.kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        self._configure_signatures()

        self._allowed_formats: set[int] = set(SAFE_STANDARD_CLIPBOARD_FORMATS)
        for name in SAFE_NAMED_CLIPBOARD_FORMATS:
            fmt = int(self.user32.RegisterClipboardFormatW(name))
            if fmt:
                self._allowed_formats.add(fmt)

        self._ignorable_formats: set[int] = set()
        for name in IGNORABLE_CLIPBOARD_METADATA_NAMES:
            fmt = int(self.user32.RegisterClipboardFormatW(name))
            if fmt:
                self._ignorable_formats.add(fmt)

        self._fmt_exclude_monitor = int(
            self.user32.RegisterClipboardFormatW(
                "ExcludeClipboardContentFromMonitorProcessing"
            )
        )
        self._fmt_can_history = int(
            self.user32.RegisterClipboardFormatW("CanIncludeInClipboardHistory")
        )

    def _configure_signatures(self) -> None:
        u = self.user32
        k = self.kernel32

        u.GetForegroundWindow.argtypes = []
        u.GetForegroundWindow.restype = wt.HWND

        u.GetWindowThreadProcessId.argtypes = [wt.HWND, ctypes.POINTER(wt.DWORD)]
        u.GetWindowThreadProcessId.restype = wt.DWORD

        u.RegisterHotKey.argtypes = [wt.HWND, ctypes.c_int, wt.UINT, wt.UINT]
        u.RegisterHotKey.restype = wt.BOOL

        u.UnregisterHotKey.argtypes = [wt.HWND, ctypes.c_int]
        u.UnregisterHotKey.restype = wt.BOOL

        u.GetAsyncKeyState.argtypes = [ctypes.c_int]
        u.GetAsyncKeyState.restype = ctypes.c_short

        u.SendInput.argtypes = [wt.UINT, ctypes.POINTER(INPUT), ctypes.c_int]
        u.SendInput.restype = wt.UINT

        u.OpenClipboard.argtypes = [wt.HWND]
        u.OpenClipboard.restype = wt.BOOL

        u.CloseClipboard.argtypes = []
        u.CloseClipboard.restype = wt.BOOL

        u.EmptyClipboard.argtypes = []
        u.EmptyClipboard.restype = wt.BOOL

        u.EnumClipboardFormats.argtypes = [wt.UINT]
        u.EnumClipboardFormats.restype = wt.UINT

        u.GetClipboardData.argtypes = [wt.UINT]
        u.GetClipboardData.restype = wt.HANDLE

        u.SetClipboardData.argtypes = [wt.UINT, wt.HANDLE]
        u.SetClipboardData.restype = wt.HANDLE

        u.GetClipboardSequenceNumber.argtypes = []
        u.GetClipboardSequenceNumber.restype = wt.DWORD

        u.RegisterClipboardFormatW.argtypes = [wt.LPCWSTR]
        u.RegisterClipboardFormatW.restype = wt.UINT

        u.SetWinEventHook.argtypes = [
            wt.DWORD,
            wt.DWORD,
            wt.HMODULE,
            WINEVENTPROC,
            wt.DWORD,
            wt.DWORD,
            wt.DWORD,
        ]
        u.SetWinEventHook.restype = HWINEVENTHOOK

        u.UnhookWinEvent.argtypes = [HWINEVENTHOOK]
        u.UnhookWinEvent.restype = wt.BOOL

        u.RegisterClassExW.argtypes = [ctypes.POINTER(WNDCLASSEXW)]
        u.RegisterClassExW.restype = wt.ATOM

        u.UnregisterClassW.argtypes = [wt.LPCWSTR, wt.HINSTANCE]
        u.UnregisterClassW.restype = wt.BOOL

        u.CreateWindowExW.argtypes = [
            wt.DWORD,
            wt.LPCWSTR,
            wt.LPCWSTR,
            wt.DWORD,
            ctypes.c_int,
            ctypes.c_int,
            ctypes.c_int,
            ctypes.c_int,
            wt.HWND,
            wt.HANDLE,
            wt.HINSTANCE,
            wt.LPVOID,
        ]
        u.CreateWindowExW.restype = wt.HWND

        u.DestroyWindow.argtypes = [wt.HWND]
        u.DestroyWindow.restype = wt.BOOL

        u.DefWindowProcW.argtypes = [wt.HWND, wt.UINT, WPARAM, LPARAM]
        u.DefWindowProcW.restype = LRESULT

        u.PostQuitMessage.argtypes = [ctypes.c_int]
        u.PostQuitMessage.restype = None

        u.PostMessageW.argtypes = [wt.HWND, wt.UINT, WPARAM, LPARAM]
        u.PostMessageW.restype = wt.BOOL

        u.GetMessageW.argtypes = [
            ctypes.POINTER(wt.MSG),
            wt.HWND,
            wt.UINT,
            wt.UINT,
        ]
        u.GetMessageW.restype = wt.BOOL

        u.TranslateMessage.argtypes = [ctypes.POINTER(wt.MSG)]
        u.TranslateMessage.restype = wt.BOOL

        u.DispatchMessageW.argtypes = [ctypes.POINTER(wt.MSG)]
        u.DispatchMessageW.restype = LRESULT

        u.SetTimer.argtypes = [wt.HWND, ctypes.c_size_t, wt.UINT, wt.LPVOID]
        u.SetTimer.restype = ctypes.c_size_t

        u.KillTimer.argtypes = [wt.HWND, ctypes.c_size_t]
        u.KillTimer.restype = wt.BOOL

        k.GetModuleHandleW.argtypes = [wt.LPCWSTR]
        k.GetModuleHandleW.restype = wt.HMODULE

        k.OpenProcess.argtypes = [wt.DWORD, wt.BOOL, wt.DWORD]
        k.OpenProcess.restype = wt.HANDLE

        k.CloseHandle.argtypes = [wt.HANDLE]
        k.CloseHandle.restype = wt.BOOL

        k.QueryFullProcessImageNameW.argtypes = [
            wt.HANDLE,
            wt.DWORD,
            wt.LPWSTR,
            ctypes.POINTER(wt.DWORD),
        ]
        k.QueryFullProcessImageNameW.restype = wt.BOOL

        k.CreateMutexW.argtypes = [wt.LPVOID, wt.BOOL, wt.LPCWSTR]
        k.CreateMutexW.restype = wt.HANDLE

        k.GlobalAlloc.argtypes = [wt.UINT, ctypes.c_size_t]
        k.GlobalAlloc.restype = wt.HGLOBAL

        k.GlobalFree.argtypes = [wt.HGLOBAL]
        k.GlobalFree.restype = wt.HGLOBAL

        k.GlobalLock.argtypes = [wt.HGLOBAL]
        k.GlobalLock.restype = wt.LPVOID

        k.GlobalUnlock.argtypes = [wt.HGLOBAL]
        k.GlobalUnlock.restype = wt.BOOL

        k.GlobalSize.argtypes = [wt.HGLOBAL]
        k.GlobalSize.restype = ctypes.c_size_t

        k.CreateToolhelp32Snapshot.argtypes = [wt.DWORD, wt.DWORD]
        k.CreateToolhelp32Snapshot.restype = wt.HANDLE

        k.Process32FirstW.argtypes = [wt.HANDLE, ctypes.POINTER(PROCESSENTRY32W)]
        k.Process32FirstW.restype = wt.BOOL

        k.Process32NextW.argtypes = [wt.HANDLE, ctypes.POINTER(PROCESSENTRY32W)]
        k.Process32NextW.restype = wt.BOOL

        k.GetStdHandle.argtypes = [wt.DWORD]
        k.GetStdHandle.restype = wt.HANDLE

        k.GetFileType.argtypes = [wt.HANDLE]
        k.GetFileType.restype = wt.DWORD

        k.ReadFile.argtypes = [
            wt.HANDLE,
            wt.LPVOID,
            wt.DWORD,
            ctypes.POINTER(wt.DWORD),
            wt.LPVOID,
        ]
        k.ReadFile.restype = wt.BOOL

    def get_process_name_by_pid(self, pid: int) -> str:
        if pid <= 0:
            return ""
        hproc = self.kernel32.OpenProcess(
            PROCESS_QUERY_LIMITED_INFORMATION, False, int(pid)
        )
        if not hproc:
            return ""
        try:
            buf_len = wt.DWORD(1024)
            buf = ctypes.create_unicode_buffer(buf_len.value)
            ok = self.kernel32.QueryFullProcessImageNameW(
                hproc, 0, buf, ctypes.byref(buf_len)
            )
            if not ok:
                return ""
            return normalize_process_name(buf.value)
        finally:
            self.kernel32.CloseHandle(hproc)

    def get_foreground_info(self) -> Tuple[int, int, str]:
        hwnd = self.user32.GetForegroundWindow()
        if not hwnd:
            return 0, 0, ""
        pid = wt.DWORD(0)
        self.user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
        proc_name = self.get_process_name_by_pid(pid.value)
        return int(hwnd), int(pid.value), proc_name

    def is_process_running(self, target_process: str) -> bool:
        """Check via Win32 Toolhelp snapshot whether any process matches target_process."""
        norm_target = normalize_process_name(target_process)
        if not norm_target:
            return False
        snap = self.kernel32.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)
        if not snap or int(snap) == INVALID_HANDLE_VALUE:
            return True  # Fail-open on snapshot failure so transient error never kills daemon.
        try:
            entry = PROCESSENTRY32W()
            entry.dwSize = ctypes.sizeof(PROCESSENTRY32W)
            ok = bool(self.kernel32.Process32FirstW(snap, ctypes.byref(entry)))
            if not ok:
                err = ctypes.get_last_error()
                return err != ERROR_NO_MORE_FILES
            while ok:
                if normalize_process_name(entry.szExeFile) == norm_target:
                    return True
                ok = bool(self.kernel32.Process32NextW(snap, ctypes.byref(entry)))
            err = ctypes.get_last_error()
            if err not in (0, ERROR_NO_MORE_FILES):
                return True  # Treat enumeration error as unknown (fail-open), not confirmed absence.
            return False
        finally:
            self.kernel32.CloseHandle(snap)

    def post_close(self, target_hwnd: int) -> bool:
        if not target_hwnd:
            return False
        return bool(self.user32.PostMessageW(target_hwnd, WM_CLOSE, 0, 0))

    def start_stdin_eof_watcher(
        self,
        on_eof: Callable[[], None],
        log: Optional[Callable[[str], None]] = None,
    ) -> Optional[threading.Thread]:
        """Watch inherited stdin pipe via Win32 ReadFile and invoke on_eof when parent closes it."""
        emit = log or (lambda _msg: None)
        handle = self.kernel32.GetStdHandle(STD_INPUT_HANDLE)
        if not handle or int(handle) == INVALID_HANDLE_VALUE:
            emit("warn: --exit-on-stdin-eof ignored (no stdin handle)")
            return None
        file_type = int(self.kernel32.GetFileType(handle))
        if file_type != FILE_TYPE_PIPE:
            emit(f"warn: --exit-on-stdin-eof ignored (stdin is not a pipe, type={file_type})")
            return None

        def _watch() -> None:
            buf = ctypes.create_string_buffer(64)
            bytes_read = wt.DWORD(0)
            while True:
                ok = bool(
                    self.kernel32.ReadFile(
                        handle, buf, 64, ctypes.byref(bytes_read), None
                    )
                )
                if not ok or bytes_read.value == 0:
                    emit("info: stdin pipe closed (parent exited); requesting graceful shutdown")
                    on_eof()
                    return

        thread = threading.Thread(target=_watch, name="stdin-eof-watcher", daemon=True)
        thread.start()
        return thread

    def register_hotkey(self, hotkey_id: int, modifiers: int, vk: int) -> bool:
        # Use thread-level registration (hWnd=None) so WM_HOTKEY is delivered reliably
        # directly to GetMessageW without any HWND_MESSAGE delivery quirks.
        return bool(self.user32.RegisterHotKey(None, hotkey_id, modifiers, vk))

    def unregister_hotkey(self, hotkey_id: int) -> bool:
        return bool(self.user32.UnregisterHotKey(None, hotkey_id))

    def is_key_down(self, vk: int) -> bool:
        return bool(self.user32.GetAsyncKeyState(vk) & 0x8000)

    def _open_clipboard_retry(self, retries: int = 10, delay_s: float = 0.01) -> bool:
        for _ in range(retries):
            if self.user32.OpenClipboard(self.hwnd):
                return True
            time.sleep(delay_s)
        return False

    def _set_clipboard_bytes(self, fmt: int, data: bytes) -> bool:
        if not data:
            return False
        hmem = self.kernel32.GlobalAlloc(GMEM_MOVEABLE, len(data))
        if not hmem:
            return False
        ptr = self.kernel32.GlobalLock(hmem)
        if not ptr:
            self.kernel32.GlobalFree(hmem)
            return False
        try:
            ctypes.memmove(ptr, data, len(data))
        finally:
            self.kernel32.GlobalUnlock(hmem)
        if not self.user32.SetClipboardData(fmt, hmem):
            self.kernel32.GlobalFree(hmem)
            return False
        return True

    def _restore_while_open(self, snapshot: Sequence[Tuple[int, bytes]]) -> bool:
        if not self.user32.EmptyClipboard():
            return False
        ok_all = True
        for fmt, raw in snapshot:
            if not self._set_clipboard_bytes(fmt, raw):
                ok_all = False
        return ok_all

    def snapshot_clipboard(self) -> Tuple[SnapshotStatus, List[Tuple[int, bytes]]]:
        """Lossless-or-abort snapshot of safe HGLOBAL clipboard formats."""
        if not self._open_clipboard_retry():
            return SnapshotStatus.FAILED, []
        items: List[Tuple[int, bytes]] = []
        present_formats: List[int] = []
        total_bytes = 0
        try:
            fmt = 0
            while True:
                fmt = int(self.user32.EnumClipboardFormats(fmt))
                if fmt == 0:
                    break
                present_formats.append(fmt)

            if not present_formats:
                return SnapshotStatus.EMPTY, []

            present_set = set(present_formats)
            has_dib = (CF_DIB in present_set) or (CF_DIBV5 in present_set)

            for fmt in present_formats:
                if fmt in self._ignorable_formats:
                    continue
                # Windows synthesizes CF_BITMAP/CF_PALETTE automatically from CF_DIB/CF_DIBV5.
                if fmt in (CF_BITMAP, CF_PALETTE) and has_dib:
                    continue
                if fmt not in self._allowed_formats:
                    return SnapshotStatus.UNSUPPORTED, []
                handle = self.user32.GetClipboardData(fmt)
                if not handle:
                    return SnapshotStatus.FAILED, []
                size = int(self.kernel32.GlobalSize(handle))
                if size <= 0 or size > MAX_CLIPBOARD_FORMAT_BYTES:
                    return SnapshotStatus.UNSUPPORTED, []
                if (total_bytes + size) > MAX_CLIPBOARD_TOTAL_BYTES:
                    return SnapshotStatus.UNSUPPORTED, []
                ptr = self.kernel32.GlobalLock(handle)
                if not ptr:
                    return SnapshotStatus.FAILED, []
                try:
                    raw = ctypes.string_at(ptr, size)
                    items.append((fmt, raw))
                    total_bytes += size
                finally:
                    self.kernel32.GlobalUnlock(handle)
            return SnapshotStatus.COMPLETE, items
        finally:
            self.user32.CloseClipboard()

    def write_clipboard_text(
        self, text: str, fallback_restore: Optional[Sequence[Tuple[int, bytes]]] = None
    ) -> Tuple[bool, int]:
        if not self._open_clipboard_retry():
            return False, 0
        emptied = False
        try:
            if not self.user32.EmptyClipboard():
                return False, 0
            emptied = True
            encoded = (text + "\x00").encode("utf-16-le")
            if not self._set_clipboard_bytes(CF_UNICODETEXT, encoded):
                if fallback_restore is not None:
                    self._restore_while_open(fallback_restore)
                return False, 0
            zero_dword = (0).to_bytes(4, "little")
            if self._fmt_can_history:
                self._set_clipboard_bytes(self._fmt_can_history, zero_dword)
            if self._fmt_exclude_monitor:
                self._set_clipboard_bytes(self._fmt_exclude_monitor, zero_dword)
            # Capture sequence number while still holding the clipboard open.
            seq = int(self.user32.GetClipboardSequenceNumber())
            return True, seq
        except Exception:
            if emptied and fallback_restore is not None:
                try:
                    self._restore_while_open(fallback_restore)
                except Exception:
                    pass
            return False, 0
        finally:
            self.user32.CloseClipboard()

    def restore_clipboard_if_unchanged(
        self, snapshot: Sequence[Tuple[int, bytes]], expected_seq: int
    ) -> bool:
        """Check clipboard sequence number while holding OpenClipboard to prevent TOCTOU races."""
        if expected_seq == 0:
            return False
        if not self._open_clipboard_retry():
            return False
        try:
            current_seq = int(self.user32.GetClipboardSequenceNumber())
            if current_seq != expected_seq:
                return False
            return self._restore_while_open(snapshot)
        finally:
            self.user32.CloseClipboard()

    def _send_vk_sequence(self, events: Sequence[Tuple[int, int]]) -> bool:
        arr = (INPUT * len(events))()
        for idx, (vk, flags) in enumerate(events):
            arr[idx].type = INPUT_KEYBOARD
            arr[idx].ki = KEYBDINPUT(wVk=vk, wScan=0, dwFlags=flags, time=0, dwExtraInfo=0)
        sent = int(self.user32.SendInput(len(events), arr, ctypes.sizeof(INPUT)))
        return sent == len(events)

    def send_ctrl_v(self) -> bool:
        return self._send_vk_sequence(
            (
                (VK_CONTROL, 0),
                (VK_V, 0),
                (VK_V, KEYEVENTF_KEYUP),
                (VK_CONTROL, KEYEVENTF_KEYUP),
            )
        )

    def send_unicode_text(self, text: str) -> bool:
        if not text:
            return False
        raw = text.encode("utf-16-le")
        code_units = [
            int.from_bytes(raw[i : i + 2], "little") for i in range(0, len(raw), 2)
        ]
        events: List[INPUT] = []
        for unit in code_units:
            down = INPUT()
            down.type = INPUT_KEYBOARD
            down.ki = KEYBDINPUT(
                wVk=0, wScan=unit, dwFlags=KEYEVENTF_UNICODE, time=0, dwExtraInfo=0
            )
            up = INPUT()
            up.type = INPUT_KEYBOARD
            up.ki = KEYBDINPUT(
                wVk=0,
                wScan=unit,
                dwFlags=KEYEVENTF_UNICODE | KEYEVENTF_KEYUP,
                time=0,
                dwExtraInfo=0,
            )
            events.append(down)
            events.append(up)
        arr = (INPUT * len(events))(*events)
        sent = int(self.user32.SendInput(len(events), arr, ctypes.sizeof(INPUT)))
        return sent == len(events)

    def send_enter(self) -> bool:
        return self._send_vk_sequence(((VK_RETURN, 0), (VK_RETURN, KEYEVENTF_KEYUP)))


class FileLogger:
    def __init__(self, log_path: Path) -> None:
        self.log_path = log_path

    def write(self, message: str) -> None:
        try:
            self.log_path.parent.mkdir(parents=True, exist_ok=True)
            if self.log_path.exists() and self.log_path.stat().st_size > MAX_LOG_BYTES:
                rotated = self.log_path.with_suffix(".log.old")
                try:
                    if rotated.exists():
                        rotated.unlink()
                    self.log_path.rename(rotated)
                except OSError:
                    pass
            ts = dt.datetime.now().strftime("%Y-%m-%d %H:%M:%S")
            with self.log_path.open("a", encoding="utf-8") as fh:
                fh.write(f"[{ts}] {message}\n")
        except OSError:
            pass


def write_state_atomic(state_path: Path, payload: Dict[str, object]) -> None:
    state_path.parent.mkdir(parents=True, exist_ok=True)
    tmp = state_path.with_suffix(f".{os.getpid()}.tmp")
    tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    tmp.replace(state_path)


def run_self_check(target_process: str) -> int:
    backend = Win32Backend()
    abi = verify_win32_abi_sizes()
    self_proc = backend.get_process_name_by_pid(os.getpid())
    fg_hwnd, fg_pid, fg_proc = backend.get_foreground_info()
    target_running = backend.is_process_running(target_process)
    report = {
        "platform": sys.platform,
        "abi": abi,
        "selfProcess": self_proc,
        "foregroundHwnd": fg_hwnd,
        "foregroundPid": fg_pid,
        "foregroundProcess": fg_proc,
        "targetProcess": normalize_process_name(target_process),
        "targetRunning": target_running,
        "foregroundMatchesTarget": is_target_process(fg_proc, target_process),
    }
    print(json.dumps(report, ensure_ascii=False))
    return 0 if (abi["ok"] and bool(self_proc)) else 1


def run_daemon(
    *,
    target_process: str,
    fill_prompt: str,
    send_prompt: str,
    state_dir: Path,
    instance_id: str,
    exit_on_stdin_eof: bool = False,
    exit_when_target_gone: float = 0.0,
) -> int:
    state_dir.mkdir(parents=True, exist_ok=True)
    state_path = state_dir / "state.json"
    logger = FileLogger(state_dir / "hotkey.log")

    abi = verify_win32_abi_sizes()
    if not abi["ok"]:
        logger.write(f"error: Win32 ABI struct mismatch: {abi}")
        return 1

    backend = Win32Backend()
    mutex_name = compute_mutex_name(state_dir)
    mutex = backend.kernel32.CreateMutexW(None, False, mutex_name)
    if not mutex:
        logger.write("error: CreateMutexW failed")
        return 1
    if ctypes.get_last_error() == ERROR_ALREADY_EXISTS:
        backend.kernel32.CloseHandle(mutex)
        logger.write("info: another instance is already running for this state_dir")
        return 0

    hinstance = backend.kernel32.GetModuleHandleW(None)
    class_name = f"AntigravityLoopHotkeyMsgWnd_{os.getpid()}"
    controller: Optional[HotkeyFocusController] = None
    presence_monitor = (
        TargetPresenceMonitor(exit_when_target_gone)
        if exit_when_target_gone > 0.0
        else None
    )
    reconcile_timer_active = False
    job_timer_active = False
    hwnd = None
    hwnd_destroyed = False
    hooks: List[int] = []

    def set_job_timer(target_hwnd: int, active: bool) -> None:
        nonlocal job_timer_active
        if active and not job_timer_active:
            if backend.user32.SetTimer(target_hwnd, TIMER_ID_JOB, 15, None):
                job_timer_active = True
        elif not active and job_timer_active:
            backend.user32.KillTimer(target_hwnd, TIMER_ID_JOB)
            job_timer_active = False

    def py_wndproc(h: int, msg: int, wparam: int, lparam: int) -> int:
        nonlocal hwnd_destroyed, reconcile_timer_active
        try:
            if msg == WM_HOTKEY and controller is not None:
                controller.start_hotkey(int(wparam))
                set_job_timer(h, controller.is_busy)
                return 0
            if msg == WM_TIMER and controller is not None:
                tid = int(wparam)
                if tid == TIMER_ID_JOB:
                    still_busy = controller.step_job()
                    set_job_timer(h, still_busy)
                    return 0
                if tid == TIMER_ID_RECONCILE:
                    controller.sync_foreground()
                    if presence_monitor is not None and presence_monitor.check(
                        backend.is_process_running(target_process)
                    ):
                        logger.write(
                            f"info: target process {normalize_process_name(target_process)} absent for >= {exit_when_target_gone:.1f}s; exiting"
                        )
                        backend.post_close(h)
                    return 0
            if msg == WM_CLOSE:
                set_job_timer(h, False)
                if reconcile_timer_active:
                    backend.user32.KillTimer(h, TIMER_ID_RECONCILE)
                    reconcile_timer_active = False
                if controller is not None:
                    controller.abort_and_restore()
                    controller.unregister_all()
                backend.user32.DestroyWindow(h)
                return 0
            if msg == WM_DESTROY:
                hwnd_destroyed = True
                backend.user32.PostQuitMessage(0)
                return 0
        except Exception as exc:
            logger.write(f"error: unhandled exception in WndProc: {type(exc).__name__}")
        return int(backend.user32.DefWindowProcW(h, msg, wparam, lparam))

    def py_winevent(
        _hook: int,
        _event: int,
        _hwnd: int,
        _id_obj: int,
        _id_child: int,
        _tid: int,
        _time: int,
    ) -> None:
        try:
            if controller is not None and hwnd and not hwnd_destroyed:
                controller.sync_foreground()
                if not controller.is_busy:
                    set_job_timer(hwnd, False)
        except Exception as exc:
            logger.write(f"error: unhandled exception in WinEventProc: {type(exc).__name__}")

    wndproc_cb = WNDPROC(py_wndproc)
    winevent_cb = WINEVENTPROC(py_winevent)

    wc = WNDCLASSEXW()
    wc.cbSize = ctypes.sizeof(WNDCLASSEXW)
    wc.lpfnWndProc = wndproc_cb
    wc.hInstance = hinstance
    wc.lpszClassName = class_name

    atom = backend.user32.RegisterClassExW(ctypes.byref(wc))
    if not atom:
        backend.kernel32.CloseHandle(mutex)
        logger.write("error: RegisterClassExW failed")
        return 1

    try:
        hwnd_message = wt.HWND(-3)
        hwnd = backend.user32.CreateWindowExW(
            0,
            class_name,
            "AntigravityLoopHotkey",
            0,
            0,
            0,
            0,
            0,
            hwnd_message,
            None,
            hinstance,
            None,
        )
        if not hwnd:
            logger.write("error: CreateWindowExW failed")
            return 1

        backend.hwnd = int(hwnd)
        controller = HotkeyFocusController(
            backend,
            target_process=target_process,
            fill_prompt=fill_prompt,
            send_prompt=send_prompt,
            log=logger.write,
        )

        for ev in (EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_MINIMIZESTART):
            hk = backend.user32.SetWinEventHook(
                ev,
                ev,
                None,
                winevent_cb,
                0,
                0,
                WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS,
            )
            if hk:
                hooks.append(int(hk))
            else:
                logger.write(f"warn: SetWinEventHook failed for event=0x{ev:04x}")

        # Always keep a low-frequency 2s reconcile timer so transient RegisterHotKey
        # conflicts or missed foreground events self-heal automatically.
        if backend.user32.SetTimer(hwnd, TIMER_ID_RECONCILE, 2000, None):
            reconcile_timer_active = True

        if exit_on_stdin_eof:
            target_hwnd_int = int(hwnd)
            backend.start_stdin_eof_watcher(
                lambda: backend.post_close(target_hwnd_int),
                log=logger.write,
            )

        controller.sync_foreground()
        if presence_monitor is not None:
            presence_monitor.check(backend.is_process_running(target_process))
        write_state_atomic(
            state_path,
            {
                "pid": os.getpid(),
                "hwnd": int(hwnd),
                "instanceId": instance_id,
                "stateDir": str(state_dir.resolve()),
                "targetProcess": normalize_process_name(target_process),
                "scriptPath": str(Path(__file__).resolve()),
                "startedAt": dt.datetime.now(dt.timezone.utc).isoformat(),
            },
        )
        logger.write(
            f"started pid={os.getpid()} hwnd={int(hwnd)} target={normalize_process_name(target_process)}"
        )

        msg = wt.MSG()
        while True:
            ret = int(backend.user32.GetMessageW(ctypes.byref(msg), None, 0, 0))
            if ret == 0:
                break
            if ret == -1:
                logger.write(f"error: GetMessageW returned -1 (last_error={ctypes.get_last_error()})")
                return 1
            if msg.message == WM_HOTKEY and controller is not None and hwnd and not hwnd_destroyed:
                controller.start_hotkey(int(msg.wParam))
                set_job_timer(hwnd, controller.is_busy)
                continue
            backend.user32.TranslateMessage(ctypes.byref(msg))
            backend.user32.DispatchMessageW(ctypes.byref(msg))
        return 0
    finally:
        if hwnd and not hwnd_destroyed:
            if job_timer_active:
                backend.user32.KillTimer(hwnd, TIMER_ID_JOB)
            if reconcile_timer_active:
                backend.user32.KillTimer(hwnd, TIMER_ID_RECONCILE)
        for hk in hooks:
            backend.user32.UnhookWinEvent(hk)
        if controller is not None:
            controller.abort_and_restore()
            controller.unregister_all()
        if hwnd and not hwnd_destroyed:
            try:
                backend.user32.DestroyWindow(hwnd)
            except Exception:
                pass
        backend.user32.UnregisterClassW(class_name, hinstance)
        try:
            if state_path.exists():
                cur = json.loads(state_path.read_text(encoding="utf-8"))
                if (
                    isinstance(cur, dict)
                    and cur.get("pid") == os.getpid()
                    and cur.get("instanceId") == instance_id
                ):
                    state_path.unlink(missing_ok=True)
        except OSError:
            pass
        backend.kernel32.CloseHandle(mutex)
        logger.write(f"stopped pid={os.getpid()}")


def parse_args(argv: Optional[Sequence[str]] = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Foreground-scoped Windows hotkey daemon for Antigravity autonomous-loop."
    )
    parser.add_argument(
        "--target-process",
        default=DEFAULT_TARGET_PROCESS,
        help="Foreground executable name to activate hotkeys for (default: Antigravity.exe).",
    )
    parser.add_argument(
        "--fill-prompt",
        default=DEFAULT_FILL_PROMPT,
        help="Prompt text pasted on Alt+L (without pressing Enter).",
    )
    parser.add_argument(
        "--send-prompt",
        default=DEFAULT_SEND_PROMPT,
        help="Prompt text pasted and submitted on Ctrl+Alt+L.",
    )
    parser.add_argument(
        "--state-dir",
        type=Path,
        default=default_state_dir(),
        help="Runtime state/log directory (default: %%LOCALAPPDATA%%\\antigravity-loop-hotkey).",
    )
    parser.add_argument(
        "--instance-id",
        default="",
        help="Optional launch-generated instance identifier recorded in state.json.",
    )
    parser.add_argument(
        "--exit-on-stdin-eof",
        action="store_true",
        help="Exit gracefully (WM_CLOSE) as soon as an inherited stdin pipe reaches EOF (bind to parent host lifecycle).",
    )
    parser.add_argument(
        "--exit-when-target-gone",
        type=float,
        default=0.0,
        help="Exit gracefully if target process has zero running instances for this many consecutive seconds (0 disables).",
    )
    parser.add_argument(
        "--self-check",
        action="store_true",
        help="Verify Win32 ctypes ABI and foreground process query without registering hotkeys.",
    )
    return parser.parse_args(argv)


def main(argv: Optional[Sequence[str]] = None) -> int:
    args = parse_args(argv)
    if args.self_check:
        return run_self_check(args.target_process)
    instance_id = args.instance_id or f"pid-{os.getpid()}-{int(time.time())}"
    return run_daemon(
        target_process=args.target_process,
        fill_prompt=args.fill_prompt,
        send_prompt=args.send_prompt,
        state_dir=args.state_dir,
        instance_id=instance_id,
        exit_on_stdin_eof=bool(args.exit_on_stdin_eof),
        exit_when_target_gone=max(0.0, float(args.exit_when_target_gone)),
    )


if __name__ == "__main__":
    raise SystemExit(main())
