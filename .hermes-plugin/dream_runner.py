"""Background two-stage Dreaming runner for Hermes Agent via ``ctx.llm``.

Implements:
- ``register_aux_task(ctx)`` to register the plugin-owned ``memloom_dream``
  auxiliary task slot so Hermes reads ``auxiliary.memloom_dream.{provider, model,
  reasoning_effort}`` natively;
- Per-``(hermes_home, scope_key)`` non-blocking single-flight locking in
  ``maybe_trigger_async``;
- Five-step two-stage ``run_dream_once`` loop:
  1. ``dream-prepare`` (or clean ``dream-commit(memories=[])`` if empty),
  2. automatic diff-sync between ``config.json`` and ``auxiliary.memloom_dream``,
  3. ``ctx.llm.complete_structured(task="memloom_dream", ...)``,
  4. structured validation & ``dream-commit`` into ``pending``,
  5. fail-safe ``dream-fail`` returning claimed episodes to ``failed-retryable``.
"""
from __future__ import annotations

import base64
import atexit
import contextvars
import importlib.util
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
AUX_TASK_ID = "memloom_dream"
WORKSPACE_BINDINGS_STATE_KEY = "workspace_bindings"

logger = logging.getLogger("memloom.hermes.dream")

_DREAM_THREADS_LOCK = threading.Lock()
_ACTIVE_DREAM_THREADS: set[threading.Thread] = set()
_DREAM_ATEXIT_REGISTERED = False


def _join_active_dream_threads(timeout_sec: float = 240.0) -> None:
    deadline = time.monotonic() + timeout_sec
    while True:
        with _DREAM_THREADS_LOCK:
            pending = list(_ACTIVE_DREAM_THREADS)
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
                with _DREAM_THREADS_LOCK:
                    _ACTIVE_DREAM_THREADS.discard(thread)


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
    from .setup import read_dream_aux_config, sync_dream_aux_config
except ImportError:  # pragma: no cover - direct importlib execution
    _bridge_mod = _load_sibling("memloom_hermes_bridge_dream", "node_bridge.py")
    _paths_mod = _load_sibling("memloom_hermes_paths_dream", "paths.py")
    _setup_mod = _load_sibling("memloom_hermes_setup_dream", "setup.py")
    BridgeError = _bridge_mod.BridgeError
    invoke_hermes_hook = _bridge_mod.invoke_hermes_hook
    is_effective_workspace = _paths_mod.is_effective_workspace
    resolve_hermes_paths = _paths_mod.resolve_hermes_paths
    read_dream_aux_config = _setup_mod.read_dream_aux_config
    sync_dream_aux_config = _setup_mod.sync_dream_aux_config


def _normalize_scope_key(raw_path: str) -> str:
    normalized = os.path.abspath(raw_path).replace("\\", "/")
    while len(normalized) > 1 and normalized.endswith("/"):
        normalized = normalized[:-1]
    if re.match(r"^[a-zA-Z]:/", normalized) or normalized.startswith("//"):
        normalized = normalized.lower()
    return normalized


def _read_profile_config_json(hermes_home: str) -> dict[str, Any]:
    paths = resolve_hermes_paths(hermes_home)
    cfg_path = Path(paths["config_path"])
    if not cfg_path.is_file():
        return {}
    try:
        parsed = json.loads(cfg_path.read_text(encoding="utf-8"))
        return parsed if isinstance(parsed, dict) else {}
    except (OSError, json.JSONDecodeError):
        return {}


def _sanitize_session_id(session_id: str) -> str:
    if re.fullmatch(r"[a-zA-Z0-9_-]{1,128}", session_id):
        return session_id
    encoded = urllib.parse.quote(session_id, safe="-_!~*'()")
    if 0 < len(encoded) <= 128:
        return encoded
    return base64.urlsafe_b64encode(session_id.encode("utf-8")).decode("ascii").rstrip("=")[:128]


def _read_session_anchor_workspace(paths: Mapping[str, str], session_id: str) -> str | None:
    trimmed_id = session_id.strip()
    if not trimmed_id:
        return None
    sessions_dir = paths.get("sessions_dir")
    if not isinstance(sessions_dir, str) or not sessions_dir.strip():
        return None
    try:
        anchor_path = Path(sessions_dir) / f"{_sanitize_session_id(trimmed_id)}.json"
        if not anchor_path.is_file():
            return None
        parsed = json.loads(anchor_path.read_text(encoding="utf-8"))
        if not isinstance(parsed, dict):
            return None
        workspace_root = parsed.get("workspaceRoot")
        if isinstance(workspace_root, str) and workspace_root.strip():
            return workspace_root.strip()
    except Exception:
        return None
    return None


def _is_cron_active(ctx: Any) -> bool:
    if hasattr(ctx, "current_cron_execution") and callable(ctx.current_cron_execution):
        try:
            return bool(ctx.current_cron_execution())
        except Exception:
            return False
    return False


class HermesDreamRunner:
    """Manages Hermes auxiliary task registration and single-flight background Dream runs."""

    def __init__(self, ctx: Any) -> None:
        self._ctx = ctx
        self._locks_guard = threading.Lock()
        self._scope_locks: dict[tuple[str, str], threading.Lock] = {}

    def register_aux_task(self, ctx: Any | None = None) -> None:
        """Register the ``memloom_dream`` auxiliary task slot on the Hermes PluginContext."""
        target = self._ctx if ctx is None else ctx
        if hasattr(target, "register_auxiliary_task") and callable(target.register_auxiliary_task):
            target.register_auxiliary_task(
                AUX_TASK_ID,
                display_name="Memloom Dreaming",
                description="Background two-stage memory consolidation for memloom",
                defaults={"provider": "auto", "model": "", "timeout": 120},
            )

    def _get_scope_lock(self, hermes_home: str, scope_key: str) -> threading.Lock:
        key = (_normalize_scope_key(hermes_home), scope_key)
        with self._locks_guard:
            lock = self._scope_locks.get(key)
            if lock is None:
                lock = threading.Lock()
                self._scope_locks[key] = lock
            return lock

    def _sync_config_if_diverged(self, hermes_home: str) -> dict[str, Any]:
        cfg = _read_profile_config_json(hermes_home)
        mode = cfg.get("dreamModelMode")
        provider = cfg.get("dreamProvider")
        model = cfg.get("dreamModel")
        effort = cfg.get("dreamReasoningEffort")

        has_explicit = any(v is not None for v in (mode, provider, model, effort))
        if not has_explicit:
            return cfg

        desired_mode = mode if mode in ("follow-session", "fixed") else "follow-session"
        desired_provider = "auto" if desired_mode == "follow-session" else (str(provider).strip() if provider else "auto")
        desired_model = "" if desired_mode == "follow-session" else (str(model).strip() if model else "")
        desired_effort = str(effort).strip().lower() if isinstance(effort, str) and effort.strip() else None

        current_aux = read_dream_aux_config(hermes_home)
        needs_sync = (
            current_aux.get("provider") != desired_provider
            or current_aux.get("model") != desired_model
            or (desired_effort is not None and current_aux.get("reasoning_effort") != desired_effort)
        )
        if needs_sync:
            sync_dream_aux_config(
                hermes_home,
                mode=desired_mode,
                provider=provider if isinstance(provider, str) else None,
                model=model if isinstance(model, str) else None,
                reasoning_effort=desired_effort,
            )
        return cfg

    def run_dream_once(
        self,
        *,
        hermes_home: str,
        workspace_root: str | None = None,
        scope: str | None = None,
        trigger: str = "auto",
        max_episodes: int | None = None,
    ) -> dict[str, Any]:
        """Execute one complete two-stage Dream consolidation loop."""
        cfg = self._sync_config_if_diverged(hermes_home)
        dream_max_tokens = cfg.get("dreamMaxTokens")
        if not isinstance(dream_max_tokens, int) or dream_max_tokens < 256:
            dream_max_tokens = 4096

        model_hint = cfg.get("dreamModel") if cfg.get("dreamModelMode") == "fixed" else None

        prepare_payload: dict[str, Any] = {
            "trigger": trigger if trigger in ("auto", "manual") else "auto",
        }
        if isinstance(workspace_root, str) and workspace_root.strip():
            prepare_payload["workspaceRoot"] = workspace_root
        if scope in ("bot", "workspace"):
            prepare_payload["scope"] = scope
        if isinstance(max_episodes, int) and max_episodes >= 1:
            prepare_payload["maxEpisodes"] = max_episodes
        if isinstance(model_hint, str) and model_hint.strip():
            prepare_payload["model"] = model_hint.strip()

        prepared = invoke_hermes_hook("dream-prepare", prepare_payload, hermes_home=hermes_home)
        if prepared.get("ok") is True and prepared.get("reason") in ("no_candidates", "already_running"):
            return {
                "ok": True,
                "empty": True,
                "reason": prepared["reason"],
            }
        dream_id = prepared.get("dreamId")
        if not isinstance(dream_id, str) or not dream_id.strip():
            return {"ok": False, "error": "dream-prepare did not return a valid dreamId"}

        episode_ids = prepared.get("episodeIds") or []
        if not episode_ids:
            committed = invoke_hermes_hook(
                "dream-commit",
                {"dreamId": dream_id, "memories": []},
                hermes_home=hermes_home,
            )
            return {"ok": True, "dreamId": dream_id, "empty": True, "commit": committed}

        llm = getattr(self._ctx, "llm", None)
        if llm is None or not hasattr(llm, "complete_structured"):
            reason = "ctx.llm.complete_structured is unavailable in current Hermes context"
            self._safe_dream_fail(hermes_home, dream_id, reason)
            return {"ok": False, "dreamId": dream_id, "error": reason}

        try:
            # Re-check config diff right before calling ctx.llm so MCP memory_config updates apply immediately
            self._sync_config_if_diverged(hermes_home)
            result = llm.complete_structured(
                instructions=prepared["userPrompt"],
                input=[
                    {
                        "type": "text",
                        "text": "Consolidate the supplied episodes into the required JSON object.",
                    }
                ],
                system_prompt=prepared["systemPrompt"],
                json_schema=prepared["outputSchema"],
                json_mode=True,
                schema_name="memloom_dream_proposals",
                task=AUX_TASK_ID,
                max_tokens=dream_max_tokens,
                timeout=120.0,
                purpose="memloom.dream",
            )
        except Exception as exc:
            reason = f"ctx.llm.complete_structured failed: {exc}"
            logger.warning("memloom dream %s failed during LLM call: %s", dream_id, exc)
            self._safe_dream_fail(hermes_home, dream_id, reason)
            return {"ok": False, "dreamId": dream_id, "error": reason}

        parsed = getattr(result, "parsed", None)
        if parsed is None and isinstance(result, Mapping):
            parsed = result.get("parsed")

        if not isinstance(parsed, Mapping) or not isinstance(parsed.get("memories"), list):
            reason = "ctx.llm returned non-structured response or missing memories list"
            logger.warning("memloom dream %s failed: %s", dream_id, reason)
            self._safe_dream_fail(hermes_home, dream_id, reason)
            return {"ok": False, "dreamId": dream_id, "error": reason}

        try:
            committed = invoke_hermes_hook(
                "dream-commit",
                {"dreamId": dream_id, "memories": parsed["memories"]},
                hermes_home=hermes_home,
            )
            return {"ok": True, "dreamId": dream_id, "commit": committed}
        except Exception as exc:
            reason = f"dream-commit failed: {exc}"
            logger.warning("memloom dream %s commit failed: %s", dream_id, exc)
            self._safe_dream_fail(hermes_home, dream_id, reason)
            return {"ok": False, "dreamId": dream_id, "error": reason}

    def _safe_dream_fail(self, hermes_home: str, dream_id: str, reason: str) -> None:
        try:
            invoke_hermes_hook(
                "dream-fail",
                {"dreamId": dream_id, "reason": reason[:500]},
                hermes_home=hermes_home,
            )
        except Exception as exc:
            logger.warning("memloom dream-fail failed for %s: %s", dream_id, exc)

    def maybe_trigger_async(
        self,
        *,
        hermes_home: str,
        cwd: str | None,
        session_id: str,
        completed: bool,
        failed: bool,
        interrupted: bool,
        subagent: bool = False,
        force: bool = False,
        scope: str | None = None,
    ) -> bool:
        """Check eligibility and spawn a single-flight background daemon thread for Dreaming."""
        if not force:
            if not completed or failed or interrupted:
                return False
        if subagent or _is_cron_active(self._ctx):
            return False

        paths = resolve_hermes_paths(hermes_home)
        has_valid_ws = bool(cwd and is_effective_workspace(cwd, paths["hermes_home"], paths["hermes_root"]))
        if scope == "workspace" and not has_valid_ws:
            return False

        abs_ws: str | None = os.path.abspath(cwd) if (has_valid_ws and scope != "bot") else None
        bot_key = paths["profile_name"].strip().lower()
        scope_key = _normalize_scope_key(abs_ws) if abs_ws is not None else f"bot:{bot_key}"
        lock = self._get_scope_lock(paths["hermes_home"], scope_key)

        if not lock.acquire(blocking=False):
            return False

        check_payload: dict[str, Any] = {"sessionId": session_id, "force": force}
        if abs_ws is not None:
            check_payload["cwd"] = abs_ws
        if scope in ("bot", "workspace"):
            check_payload["scope"] = scope

        try:
            check = invoke_hermes_hook(
                "dream-check",
                check_payload,
                hermes_home=paths["hermes_home"],
            )
        except Exception as exc:
            logger.warning("memloom dream-check failed: %s", exc)
            lock.release()
            return False

        if not check.get("shouldRun"):
            lock.release()
            return False

        trigger = "manual" if force else "auto"

        def _worker() -> None:
            try:
                self.run_dream_once(
                    hermes_home=paths["hermes_home"],
                    workspace_root=abs_ws,
                    scope=scope,
                    trigger=trigger,
                )
            except Exception as exc:
                logger.warning("memloom background dream worker crashed: %s", exc)
            finally:
                lock.release()
                with _DREAM_THREADS_LOCK:
                    _ACTIVE_DREAM_THREADS.discard(threading.current_thread())

        # The gateway multiplexes every profile in one process: the per-turn profile home is a
        # contextvar (hermes_scope current state), set on THIS thread by the turn's
        # _profile_runtime_scope. A fresh thread starts with an empty context, so ctx.llm resolved
        # the launch profile's plugin registry and denied the auxiliary task as unregistered.
        # Run the worker under a copy of the caller's context so profile scoping (and any other
        # turn-scoped contextvars) reach the background dream call.
        global _DREAM_ATEXIT_REGISTERED
        worker_context = contextvars.copy_context()
        thread = threading.Thread(
            target=worker_context.run, args=(_worker,), name="memloom-dream-runner", daemon=False
        )
        with _DREAM_THREADS_LOCK:
            _ACTIVE_DREAM_THREADS.add(thread)
            if not _DREAM_ATEXIT_REGISTERED:
                atexit.register(_join_active_dream_threads)
                _DREAM_ATEXIT_REGISTERED = True
        try:
            thread.start()
        except Exception:
            with _DREAM_THREADS_LOCK:
                _ACTIVE_DREAM_THREADS.discard(thread)
            lock.release()
            raise
        return True

    def build_on_session_end_hook(self) -> Callable[..., None]:
        """Build the ``on_session_end`` hook callback."""

        def on_session_end(*args: Any, **kwargs: Any) -> None:
            try:
                info: dict[str, Any] = {}
                if args and isinstance(args[0], Mapping):
                    info.update(args[0])
                info.update(kwargs)

                parent_session_id = info.get("parent_session_id") or info.get("parentSessionId")
                is_subagent = bool(
                    (isinstance(parent_session_id, str) and parent_session_id.strip())
                    or info.get("subagent") is True
                    or info.get("is_subagent") is True
                )

                try:
                    from hermes_constants import get_hermes_home

                    base_home: str | None = str(get_hermes_home())
                except Exception:
                    base_home = os.environ.get("HERMES_HOME")
                base_paths = resolve_hermes_paths(base_home)
                explicit_home = info.get("hermes_home")
                if isinstance(explicit_home, str) and explicit_home.strip():
                    hermes_home = os.path.abspath(explicit_home.strip())
                else:
                    profile_name = info.get("profile_name") or getattr(self._ctx, "profile_name", None)
                    if (
                        isinstance(profile_name, str)
                        and profile_name.strip()
                        and profile_name.strip() != "default"
                        and base_paths["profile_name"] != profile_name.strip()
                    ):
                        hermes_home = os.path.join(base_paths["hermes_root"], "profiles", profile_name.strip())
                    else:
                        hermes_home = base_paths["hermes_home"]

                session_id = str(
                    info.get("session_id")
                    or info.get("sessionId")
                    or info.get("conversation_id")
                    or info.get("conversationId")
                    or ""
                ).strip()
                raw_turn_id = info.get("turn_id") or info.get("turnId")
                turn_id = (
                    raw_turn_id.strip()
                    if isinstance(raw_turn_id, str) and raw_turn_id.strip()
                    else None
                )
                completed = bool(info.get("completed", True))
                failed = bool(info.get("failed", False))
                interrupted = bool(info.get("interrupted", False))

                if not completed or failed or interrupted or is_subagent or _is_cron_active(self._ctx):
                    return None

                paths = resolve_hermes_paths(hermes_home)
                raw_cwd = info.get("cwd") if isinstance(info.get("cwd"), str) else None
                cwd: str | None = (
                    raw_cwd.strip()
                    if is_effective_workspace(raw_cwd, paths["hermes_home"], paths["hermes_root"])
                    else None
                )
                if not cwd and session_id:
                    state = getattr(self._ctx, "state", None)
                    if state is not None and hasattr(state, "get"):
                        bindings = state.get(WORKSPACE_BINDINGS_STATE_KEY, {})
                        if isinstance(bindings, Mapping) and isinstance(bindings.get(session_id), str):
                            bound = bindings[session_id].strip()
                            if is_effective_workspace(bound, paths["hermes_home"], paths["hermes_root"]):
                                cwd = bound
                if not cwd and session_id:
                    anchor_ws = _read_session_anchor_workspace(paths, session_id)
                    if is_effective_workspace(anchor_ws, paths["hermes_home"], paths["hermes_root"]):
                        cwd = anchor_ws
                if not cwd:
                    # Last resort: the turn's session cwd override (CLI --in), copied
                    # onto the hook thread. Not TERMINAL_CWD — that is the ambient
                    # profile default and would shadow the session anchor above.
                    try:
                        from agent.runtime_cwd import _SESSION_CWD, _UNSET

                        override = _SESSION_CWD.get()
                        if (
                            override is not _UNSET
                            and str(override).strip()
                            and is_effective_workspace(
                                str(override), paths["hermes_home"], paths["hermes_root"]
                            )
                        ):
                            cwd = os.path.abspath(str(override).strip())
                    except Exception:
                        pass

                def _fire() -> bool:
                    return self.maybe_trigger_async(
                        hermes_home=hermes_home,
                        cwd=cwd,
                        session_id=session_id,
                        completed=completed,
                        failed=failed,
                        interrupted=interrupted,
                        subagent=is_subagent,
                        force=False,
                    )

                coordinator = getattr(self._ctx, "_memloom_turn_coordinator", None)
                if coordinator is not None and session_id:
                    if turn_id is not None:
                        coordinator.await_and_fire_end(hermes_home, session_id, turn_id, _fire)
                    else:
                        if coordinator.wait_inflight_for_session(hermes_home, session_id):
                            _fire()
                else:
                    _fire()
            except Exception as exc:
                logger.warning("memloom on_session_end hook failed (fail-open): %s", exc)
            return None

        return on_session_end
