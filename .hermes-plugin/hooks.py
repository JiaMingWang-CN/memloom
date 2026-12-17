"""Hermes Agent session prompt baseline renderer and ``pre_llm_call`` hook.

Never caches a single profile path at module scope so multi-profile gateway
processes multiplex cleanly across profiles.
"""
from __future__ import annotations

import base64
import importlib.util
import atexit
import json
import logging
import os
import re
import threading
import time
import urllib.parse
from pathlib import Path
from typing import Any, Callable, Mapping

PLUGIN_DIR = Path(__file__).resolve().parent
RULES_FILE = PLUGIN_DIR / "rules" / "MEMORY_RULES.md"
SYSTEM_PROMPT_MAX_CHARS = 6144
MEMLOOM_TOOL_PREFIX = "mcp__memloom__"
WORKSPACE_BINDINGS_STATE_KEY = "workspace_bindings"
FILE_PATH_ARG_KEYS = ("path", "file_path", "filePath", "target_file", "targetFile", "Path")

logger = logging.getLogger("memloom.hermes.hooks")

_CAPTURE_THREADS_LOCK = threading.Lock()
_ACTIVE_CAPTURE_THREADS: set[threading.Thread] = set()
_CAPTURE_ATEXIT_REGISTERED = False


def _join_active_capture_threads(timeout_sec: float = 15.0) -> None:
    deadline = time.monotonic() + timeout_sec
    while True:
        with _CAPTURE_THREADS_LOCK:
            pending = list(_ACTIVE_CAPTURE_THREADS)
        if not pending:
            return
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return
        for thread in pending:
            rem = deadline - time.monotonic()
            if rem <= 0:
                return
            thread.join(timeout=rem)
            if not thread.is_alive():
                with _CAPTURE_THREADS_LOCK:
                    _ACTIVE_CAPTURE_THREADS.discard(thread)


def _load_sibling(module_name: str, filename: str) -> Any:
    file_path = PLUGIN_DIR / filename
    spec = importlib.util.spec_from_file_location(module_name, str(file_path))
    if spec is None or spec.loader is None:
        raise ImportError(f"Unable to load sibling module: {file_path}")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


try:
    from .node_bridge import BridgeError, invoke_hermes_hook
    from .paths import is_effective_workspace, resolve_hermes_paths
except ImportError:  # pragma: no cover - direct importlib execution
    _bridge_mod = _load_sibling("memloom_hermes_bridge_hooks", "node_bridge.py")
    _paths_mod = _load_sibling("memloom_hermes_paths_hooks", "paths.py")
    BridgeError = _bridge_mod.BridgeError
    invoke_hermes_hook = _bridge_mod.invoke_hermes_hook
    is_effective_workspace = _paths_mod.is_effective_workspace
    resolve_hermes_paths = _paths_mod.resolve_hermes_paths


def _read_static_rules() -> str:
    try:
        return RULES_FILE.read_text(encoding="utf-8").strip()
    except OSError:
        return ""


def _resolve_active_hermes_home(session_info: Mapping[str, Any] | None = None) -> str:
    """Resolve the active profile's HERMES_HOME dynamically without module-level caching."""
    # The gateway multiplexer process serves every profile with one env, so
    # HERMES_HOME points at the launch profile. The per-turn profile home lives
    # in the copied context scope and get_hermes_home() reads it; fall back to
    # the env var where no Hermes runtime is importable (unit tests).
    try:
        from hermes_constants import get_hermes_home

        base_home: str | None = str(get_hermes_home())
    except Exception:
        base_home = os.environ.get("HERMES_HOME")
    base_paths = resolve_hermes_paths(base_home)
    if session_info is None:
        return base_paths["hermes_home"]

    explicit_home = session_info.get("hermes_home")
    if isinstance(explicit_home, str) and explicit_home.strip():
        return os.path.abspath(explicit_home.strip())

    profile_name = session_info.get("profile_name")
    if (
        isinstance(profile_name, str)
        and profile_name.strip()
        and profile_name.strip() != "default"
        and base_paths["profile_name"] != profile_name.strip()
    ):
        return os.path.join(base_paths["hermes_root"], "profiles", profile_name.strip())
    return base_paths["hermes_home"]


def _read_profile_config_flags(hermes_home: str) -> dict[str, Any]:
    """Read local profile ``config.json`` flags directly in Python to avoid needless Node spawns."""
    paths = resolve_hermes_paths(hermes_home)
    config_path = Path(paths["config_path"])
    if not config_path.is_file():
        return {}
    try:
        data = json.loads(config_path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, json.JSONDecodeError):
        return {}


def _is_cron_active(ctx: Any) -> bool:
    if hasattr(ctx, "current_cron_execution") and callable(ctx.current_cron_execution):
        try:
            return bool(ctx.current_cron_execution())
        except Exception:
            return False
    return False


def build_system_prompt_renderer(ctx: Any) -> Callable[[Mapping[str, Any]], str]:
    """Build the dynamic callable passed to ``ctx.register_system_prompt_section``."""

    def render_section(session_info: Mapping[str, Any] | None = None) -> str:
        info = session_info if isinstance(session_info, Mapping) else {}
        static_rules = _read_static_rules()

        if _is_cron_active(ctx):
            return ""

        hermes_home = _resolve_active_hermes_home(info)
        payload = {
            "sessionId": info.get("session_id"),
            "conversationId": info.get("conversation_id"),
            "cwd": info.get("cwd"),
            "queryText": info.get("query_text") or "",
        }

        try:
            result = invoke_hermes_hook(
                "render-system-prompt",
                payload,
                hermes_home=hermes_home,
            )
        except Exception as exc:
            logger.warning("memloom system prompt render failed; failing open with static rules: %s", exc)
            return static_rules[:SYSTEM_PROMPT_MAX_CHARS]

        if result.get("enabled") is False:
            return ""

        rules_text = result.get("rulesText") or static_rules
        index_text = result.get("indexText") or ""
        parts = [part.strip() for part in (rules_text, index_text) if isinstance(part, str) and part.strip()]
        combined = "\n\n".join(parts)
        return combined[:SYSTEM_PROMPT_MAX_CHARS]

    return render_section


def _normalize_workspace_key(raw_path: str) -> str:
    normalized = os.path.abspath(raw_path).replace("\\", "/")
    while len(normalized) > 1 and normalized.endswith("/"):
        normalized = normalized[:-1]
    if re.match(r"^[a-zA-Z]:$", normalized):
        normalized = f"{normalized}/"
    if re.match(r"^[a-zA-Z]:/", normalized) or normalized.startswith("//"):
        normalized = normalized.lower()
    return normalized


def _sanitize_session_id(session_id: str) -> str:
    if re.fullmatch(r"[a-zA-Z0-9_-]{1,128}", session_id):
        return session_id
    encoded = urllib.parse.quote(session_id, safe="-_!~*'()")
    if 0 < len(encoded) <= 128:
        return encoded
    return base64.urlsafe_b64encode(session_id.encode("utf-8")).decode("ascii").rstrip("=")[:128]


def _read_session_last_workspace_key(paths: Mapping[str, str], session_key: str) -> str | None:
    trimmed = session_key.strip()
    if not trimmed:
        return None
    sessions_dir = paths.get("sessions_dir")
    if not isinstance(sessions_dir, str) or not sessions_dir.strip():
        return None
    try:
        state_path = Path(sessions_dir) / f"{_sanitize_session_id(trimmed)}.json"
        if not state_path.is_file():
            return None
        parsed = json.loads(state_path.read_text(encoding="utf-8"))
        if not isinstance(parsed, dict):
            return None
        ws_root = parsed.get("workspaceRoot")
        if isinstance(ws_root, str) and ws_root.strip():
            if is_effective_workspace(ws_root, paths["hermes_home"], paths["hermes_root"]):
                return _normalize_workspace_key(ws_root)
    except Exception:
        return None
    return None


def build_pre_llm_hook(ctx: Any) -> Callable[..., dict[str, Any] | None]:
    """Build the ``pre_llm_call`` hook callback with workspace-switch invalidation and zero-Node fast skips."""

    def on_pre_llm_call(*args: Any, **kwargs: Any) -> dict[str, Any] | None:
        info: dict[str, Any] = {}
        if args and isinstance(args[0], Mapping):
            info.update(args[0])
        info.update(kwargs)

        if _is_cron_active(ctx):
            return None

        hermes_home = _resolve_active_hermes_home(info)
        cfg = _read_profile_config_flags(hermes_home)

        if cfg.get("enabled") is False:
            return None

        parent_session_id = info.get("parent_session_id") or info.get("parentSessionId")
        if isinstance(parent_session_id, str) and parent_session_id.strip():
            if cfg.get("injectForSubagents") is not True:
                return None

        paths = resolve_hermes_paths(hermes_home)
        session_key = str(
            info.get("conversation_id")
            or info.get("conversationId")
            or info.get("session_id")
            or info.get("sessionId")
            or info.get("session_key")
            or ""
        ).strip()
        effective_ws = _resolve_bound_or_cwd_workspace(ctx, info, paths)
        current_ws_key = _normalize_workspace_key(effective_ws) if effective_ws is not None else None
        last_ws_key = _read_session_last_workspace_key(paths, session_key) if session_key else None
        workspace_changed = current_ws_key != last_ws_key

        is_first_turn = bool(info.get("is_first_turn", info.get("isFirstTurn", False)))
        refresh_enabled = cfg.get("refreshIndexOnChange") is True
        if not is_first_turn and not workspace_changed and not refresh_enabled:
            return None

        payload = {
            "sessionId": info.get("session_id") or info.get("sessionId") or "",
            "conversationId": info.get("conversation_id") or info.get("conversationId"),
            "cwd": effective_ws,
            "userMessage": info.get("user_message") or info.get("userMessage") or "",
            "isFirstTurn": is_first_turn,
            "parentSessionId": parent_session_id,
        }

        try:
            result = invoke_hermes_hook("pre-llm", payload, hermes_home=hermes_home)
        except Exception as exc:
            logger.warning("memloom pre_llm_call bridge failed; skipping refresh: %s", exc)
            return None

        context = result.get("context")
        if isinstance(context, str) and context.strip():
            return {"context": context}
        return None

    return on_pre_llm_call


def _extract_touched_files_from_args(raw_args: Any) -> list[str]:
    parsed: Any = raw_args
    if isinstance(raw_args, str):
        try:
            parsed = json.loads(raw_args)
        except json.JSONDecodeError:
            return []
    if not isinstance(parsed, Mapping):
        return []
    files: list[str] = []
    for key in FILE_PATH_ARG_KEYS:
        val = parsed.get(key)
        if isinstance(val, str) and val.strip():
            files.append(val.strip())
    edits = parsed.get("edits")
    if isinstance(edits, list):
        for entry in edits:
            if isinstance(entry, Mapping):
                p = entry.get("path")
                if isinstance(p, str) and p.strip():
                    files.append(p.strip())
    return list(dict.fromkeys(files))[:20]


def _extract_whitelisted_tool_events(conversation_history: Any) -> list[dict[str, Any]]:
    """Extract only whitelisted tool summaries from the trailing turn of conversation_history.

    Strictly omits ``thinking``, raw tool arguments, and full tool stdout/content,
    and filters out ``mcp__memloom__*`` self-invocations to prevent feedback loops.
    """
    if not isinstance(conversation_history, list) or not conversation_history:
        return []

    # Slice trailing turn starting after the last user message
    start_idx = 0
    for idx in range(len(conversation_history) - 1, -1, -1):
        msg = conversation_history[idx]
        if isinstance(msg, Mapping) and msg.get("role") == "user":
            start_idx = idx + 1
            break
    trailing = conversation_history[start_idx:]

    # Map tool_call_id -> tool result error status (never keep raw stdout)
    results_by_id: dict[str, tuple[bool, str | None, str | None]] = {}
    for msg in trailing:
        if not isinstance(msg, Mapping) or msg.get("role") != "tool":
            continue
        call_id = msg.get("tool_call_id") or msg.get("id")
        if not isinstance(call_id, str) or not call_id.strip():
            continue
        is_err = bool(msg.get("is_error") or msg.get("error"))
        err_code = msg.get("error_code") if isinstance(msg.get("error_code"), str) else None
        err_text = None
        if is_err:
            raw_err = msg.get("error") if isinstance(msg.get("error"), str) else msg.get("content")
            if isinstance(raw_err, str) and raw_err.strip():
                err_text = raw_err.strip()[:200]
        results_by_id[call_id.strip()] = (not is_err, err_code, err_text)

    events: list[dict[str, Any]] = []
    for msg in trailing:
        if not isinstance(msg, Mapping) or msg.get("role") != "assistant":
            continue
        tool_calls = msg.get("tool_calls")
        if not isinstance(tool_calls, list):
            continue
        for call in tool_calls:
            if not isinstance(call, Mapping):
                continue
            fn = call.get("function")
            if isinstance(fn, Mapping):
                tool_name = fn.get("name")
                raw_args = fn.get("arguments")
            else:
                tool_name = call.get("name")
                raw_args = call.get("arguments") or call.get("args")
            if not isinstance(tool_name, str) or not tool_name.strip():
                continue
            clean_name = tool_name.strip()
            if clean_name.startswith(MEMLOOM_TOOL_PREFIX):
                continue

            call_id = call.get("id")
            ok = True
            err_code: str | None = None
            err_text: str | None = None
            if isinstance(call_id, str) and call_id.strip() in results_by_id:
                ok, err_code, err_text = results_by_id[call_id.strip()]

            summary: dict[str, Any] = {
                "toolName": clean_name,
                "ok": ok,
            }
            if err_code:
                summary["errorCode"] = err_code
            if err_text:
                summary["errorText"] = err_text
            touched = _extract_touched_files_from_args(raw_args)
            if touched:
                summary["touchedFiles"] = touched
            events.append(summary)

    return events[:30]


def _resolve_bound_or_cwd_workspace(
    ctx: Any,
    info: Mapping[str, Any],
    paths: Mapping[str, str],
) -> str | None:
    session_key = (
        info.get("session_key")
        or info.get("conversation_id")
        or info.get("conversationId")
        or info.get("session_id")
        or info.get("sessionId")
    )
    state = getattr(ctx, "state", None)
    if isinstance(session_key, str) and session_key.strip() and state is not None and hasattr(state, "get"):
        try:
            bindings = state.get(WORKSPACE_BINDINGS_STATE_KEY, {})
            if isinstance(bindings, Mapping):
                bound = bindings.get(session_key.strip())
                if isinstance(bound, str) and is_effective_workspace(
                    bound, paths["hermes_home"], paths["hermes_root"]
                ):
                    return os.path.abspath(bound.strip())
        except Exception:
            pass

    cwd = info.get("cwd")
    if isinstance(cwd, str) and is_effective_workspace(cwd, paths["hermes_home"], paths["hermes_root"]):
        return os.path.abspath(cwd.strip())

    # post_llm_call kwargs carry no cwd. The turn's workspace is the session cwd
    # override (CLI --in / desktop workspace), copied onto the hook thread via
    # contextvars. Only the session override counts: the ambient TERMINAL_CWD is
    # the profile default and would shadow the per-session workspace anchor.
    try:
        from agent.runtime_cwd import _SESSION_CWD, _UNSET

        override = _SESSION_CWD.get()
        if override is not _UNSET and str(override).strip() and is_effective_workspace(
            str(override), paths["hermes_home"], paths["hermes_root"]
        ):
            return os.path.abspath(str(override).strip())
    except Exception:
        pass
    return None


def build_post_llm_hook(ctx: Any) -> Callable[..., None]:
    """Build the ``post_llm_call`` hook that dispatches async turn capture on a daemon thread."""

    def on_post_llm_call(*args: Any, **kwargs: Any) -> None:
        try:
            info: dict[str, Any] = {}
            if args and isinstance(args[0], Mapping):
                info.update(args[0])
            info.update(kwargs)

            if _is_cron_active(ctx):
                return None

            parent_session_id = info.get("parent_session_id") or info.get("parentSessionId")
            if isinstance(parent_session_id, str) and parent_session_id.strip():
                return None
            if info.get("subagent") is True or info.get("is_subagent") is True:
                return None
            if info.get("interrupted") is True:
                return None

            hermes_home = _resolve_active_hermes_home(info)
            cfg = _read_profile_config_flags(hermes_home)
            if cfg.get("enabled") is False or cfg.get("autoCaptureEpisodes") is False:
                return None

            paths = resolve_hermes_paths(hermes_home)
            workspace_root = _resolve_bound_or_cwd_workspace(ctx, info, paths)

            session_id = (
                info.get("conversation_id")
                or info.get("conversationId")
                or info.get("session_id")
                or info.get("sessionId")
            )
            if not isinstance(session_id, str) or not session_id.strip():
                return None

            raw_turn_id = info.get("turn_id") or info.get("turnId")
            turn_id = (
                str(raw_turn_id).strip()
                if raw_turn_id is not None and str(raw_turn_id).strip()
                else f"turn-{int(time.time() * 1000)}"
            )

            user_message = info.get("user_message") or info.get("userMessage") or ""
            assistant_response = info.get("assistant_response") or info.get("assistantResponse") or ""
            if not isinstance(user_message, str):
                user_message = ""
            if not isinstance(assistant_response, str):
                assistant_response = ""

            tool_events = _extract_whitelisted_tool_events(
                info.get("conversation_history") or info.get("conversationHistory")
            )

            payload: dict[str, Any] = {
                "sessionId": session_id.strip(),
                "turnId": turn_id,
                "userMessage": user_message[:4000],
                "assistantResponse": assistant_response[:6000],
                "toolEvents": tool_events,
            }
            if workspace_root is not None:
                payload["workspaceRoot"] = workspace_root
            outcome = info.get("outcome")
            if isinstance(outcome, str) and outcome.strip():
                payload["outcome"] = outcome.strip()

            def _run_bg() -> None:
                try:
                    invoke_hermes_hook("capture-turn", payload, hermes_home=hermes_home)
                except Exception as exc:
                    logger.warning("memloom async capture-turn failed (fail-open): %s", exc)
                finally:
                    with _CAPTURE_THREADS_LOCK:
                        _ACTIVE_CAPTURE_THREADS.discard(threading.current_thread())

            global _CAPTURE_ATEXIT_REGISTERED
            thread = threading.Thread(target=_run_bg, name="memloom-capture-turn", daemon=False)
            with _CAPTURE_THREADS_LOCK:
                _ACTIVE_CAPTURE_THREADS.add(thread)
                if not _CAPTURE_ATEXIT_REGISTERED:
                    atexit.register(_join_active_capture_threads)
                    _CAPTURE_ATEXIT_REGISTERED = True
            try:
                thread.start()
            except Exception:
                with _CAPTURE_THREADS_LOCK:
                    _ACTIVE_CAPTURE_THREADS.discard(thread)
                raise
        except Exception as exc:
            logger.warning("memloom post_llm_call hook failed (fail-open): %s", exc)
        return None

    return on_post_llm_call
