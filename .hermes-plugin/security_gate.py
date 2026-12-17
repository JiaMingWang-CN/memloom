"""Dual ``pre_tool_call`` security gate for memloom Hermes plugin.

Callback #1 (``build_context_inject_hook``):
  - Fast-skips any non-``mcp__memloom__*`` tool with zero I/O or subprocesses.
  - Atomically creates or loads ``${profileDataDir}/.runtime-nonce`` in pure
    Python (``O_CREAT | O_EXCL | O_WRONLY``, mode ``0o600``).
  - Resolves authoritative ``workspaceRoot`` (``/memloom workspace`` session
    binding > active effective ``cwd`` > global + bot) and injects
    ``__hermesHostContext`` via ``{"action": "modify", "args": ...}``.

Callback #2 (``build_approval_gate_hook``):
  - Registered strictly after Callback #1.
  - Fail-closed returns ``{"action": "block", ...}`` on malformed args, unknown
    memloom tools, or any unexpected gate exception.
  - When ``approvals.mode == "off"`` or ``--yolo`` is active, forcibly downgrades
    ``memory_review``, ``memory_delete``, ``memory_purge``, and
    ``memory_import(mode="replace")`` to ``action: "block"`` with exact
    ``/memloom ...`` human slash command instructions.
  - Gates all 8 sensitive tools and conditional regular-tool escalations
    (``scope == "all"``, cross-workspace ``workspaceRoot``,
    ``memory_export.outputPath``) with a unique per-call ``rule_key``
    (``memloom:<tool>:<12hex>``) to prevent ``[a]lways`` permanent bypasses.
"""
from __future__ import annotations

import importlib.util
import os
import re
import secrets
import time
import uuid
from pathlib import Path
from typing import Any, Callable, Mapping

PLUGIN_DIR = Path(__file__).resolve().parent

MCP_MEMLOOM_PREFIX = "mcp__memloom__"
HERMES_HOST_CONTEXT_ARG_KEY = "__hermesHostContext"
WORKSPACE_BINDINGS_STATE_KEY = "workspace_bindings"

REGULAR_MEMORY_TOOLS: frozenset[str] = frozenset(
    {
        "memory_search",
        "memory_read",
        "memory_write",
        "memory_forget",
        "memory_list",
        "memory_status",
        "memory_audit",
        "memory_export",
        "memory_dream_prepare",
        "memory_dream_commit",
        "memory_organize_prepare",
        "memory_organize_commit",
    }
)

SENSITIVE_MEMORY_TOOLS: frozenset[str] = frozenset(
    {
        "memory_review",
        "memory_restore",
        "memory_delete",
        "memory_undo_dream",
        "memory_import",
        "memory_rebuild",
        "memory_purge",
        "memory_config",
    }
)

HARD_BLOCK_ON_APPROVALS_OFF: frozenset[str] = frozenset(
    {
        "memory_review",
        "memory_delete",
        "memory_purge",
    }
)


def _load_sibling(module_name: str, filename: str) -> Any:
    file_path = PLUGIN_DIR / filename
    spec = importlib.util.spec_from_file_location(module_name, str(file_path))
    if spec is None or spec.loader is None:
        raise ImportError(f"Unable to load sibling module: {file_path}")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


try:
    from .paths import is_effective_workspace, resolve_hermes_paths
except ImportError:  # pragma: no cover - direct importlib execution
    _paths_mod = _load_sibling("memloom_hermes_paths_gate", "paths.py")
    is_effective_workspace = _paths_mod.is_effective_workspace
    resolve_hermes_paths = _paths_mod.resolve_hermes_paths


def parse_memloom_mcp_tool(tool_name: str) -> str | None:
    """Return canonical memloom tool name for ``mcp__memloom__<tool>``, else ``None``."""
    if not isinstance(tool_name, str):
        return None
    if not tool_name.startswith(MCP_MEMLOOM_PREFIX):
        return None
    canonical = tool_name[len(MCP_MEMLOOM_PREFIX) :].strip()
    return canonical if canonical else None


def _normalize_workspace_key(raw_path: str) -> str:
    normalized = raw_path.strip().replace("\\", "/")
    while len(normalized) > 1 and normalized.endswith("/"):
        normalized = normalized[:-1]
    if re.match(r"^[a-zA-Z]:$", normalized):
        normalized = f"{normalized}/"
    if re.match(r"^[a-zA-Z]:/", normalized) or normalized.startswith("//"):
        normalized = normalized.lower()
    return normalized


def _is_absolute_any_os(raw_path: str) -> bool:
    if raw_path.startswith("/") or raw_path.startswith("\\\\"):
        return True
    return bool(re.match(r"^[a-zA-Z]:[\\/]", raw_path))


def _probe_runtime_yolo() -> bool:
    try:
        from approval.gate import _yolo_active  # type: ignore[import-not-found]

        return bool(_yolo_active())
    except Exception:
        return False


def _probe_runtime_approval_mode() -> str | None:
    try:
        from approval.context import _get_approval_mode  # type: ignore[import-not-found]

        mode = _get_approval_mode()
        if isinstance(mode, str) and mode.strip():
            return mode.strip().lower()
    except Exception:
        pass
    return None


def _normalize_approval_mode_value(value: Any) -> str | None:
    if value is False:
        return "off"
    if isinstance(value, str) and value.strip():
        return value.strip().lower()
    return None


def _read_approval_mode_from_config(hermes_home: str) -> str | None:
    # 1. Prefer Hermes readonly config loader if running inside Hermes runtime
    try:
        from hermes_cli.config import load_config_readonly  # type: ignore[import-not-found]

        cfg = load_config_readonly()
        if isinstance(cfg, Mapping):
            approvals = cfg.get("approvals")
            if isinstance(approvals, Mapping):
                mode = _normalize_approval_mode_value(approvals.get("mode"))
                if mode is not None:
                    return mode
    except Exception:
        pass

    # 2. Fallback: read <hermes_home>/config.yaml directly (pure stdlib safe)
    config_file = Path(hermes_home) / "config.yaml"
    if not config_file.is_file():
        return None

    try:
        raw = config_file.read_text(encoding="utf-8")
    except OSError:
        return None

    try:
        import yaml  # type: ignore[import-untyped]

        parsed = yaml.safe_load(raw)
        if isinstance(parsed, Mapping):
            approvals = parsed.get("approvals")
            if isinstance(approvals, Mapping):
                return _normalize_approval_mode_value(approvals.get("mode"))
        return None
    except Exception:
        pass

    # Minimal line-based YAML fallback for `approvals:\n  mode: off`
    in_approvals = False
    for line in raw.splitlines():
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        indent = len(line) - len(line.lstrip(" "))
        if indent == 0:
            in_approvals = stripped.startswith("approvals:")
            continue
        if in_approvals and stripped.startswith("mode:"):
            val = stripped.split(":", 1)[1].split("#", 1)[0].strip().strip("\"'")
            return val.lower() if val else None
    return None


def is_approvals_bypassed(hermes_home: str) -> bool:
    """Return True when ``--yolo`` is active or ``approvals.mode == 'off'``."""
    if _probe_runtime_yolo():
        return True

    runtime_mode = _probe_runtime_approval_mode()
    if runtime_mode is not None:
        return runtime_mode == "off"

    file_mode = _read_approval_mode_from_config(hermes_home)
    return file_mode == "off"


def ensure_runtime_nonce(profile_data_dir: str) -> str:
    """Atomically create (``O_CREAT | O_EXCL | O_WRONLY``, ``0o600``) or read ``.runtime-nonce``."""
    data_dir = os.path.abspath(profile_data_dir)
    os.makedirs(data_dir, exist_ok=True)
    target = os.path.join(data_dir, ".runtime-nonce")
    candidate = secrets.token_hex(32)

    flags = os.O_CREAT | os.O_EXCL | os.O_WRONLY
    try:
        fd = os.open(target, flags, 0o600)
    except FileExistsError:
        for attempt in range(5):
            try:
                content = Path(target).read_text(encoding="utf-8").strip()
                if content:
                    return content
            except FileNotFoundError:
                break
            if attempt < 4:
                time.sleep(0.01)
        # Fallback if an empty file was left behind by an interrupted creator
        Path(target).write_text(candidate, encoding="utf-8")
        return candidate
    else:
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as fh:
                fh.write(candidate)
                fh.flush()
                try:
                    os.fsync(fh.fileno())
                except OSError:
                    pass
        except Exception:
            try:
                os.unlink(target)
            except OSError:
                pass
            raise
        return candidate


def _extract_call_envelope(args: tuple[Any, ...], kwargs: dict[str, Any]) -> tuple[str, Any, dict[str, Any]]:
    meta: dict[str, Any] = {}
    tool_name: Any = None
    tool_args: Any = None

    if len(args) == 1 and isinstance(args[0], Mapping):
        envelope = args[0]
        meta.update(envelope)
        tool_name = envelope.get("tool_name") or envelope.get("name")
        if "args" in envelope:
            tool_args = envelope.get("args")
        elif "tool_args" in envelope:
            tool_args = envelope.get("tool_args")
        elif "arguments" in envelope:
            tool_args = envelope.get("arguments")
    else:
        if len(args) >= 1:
            tool_name = args[0]
        if len(args) >= 2:
            tool_args = args[1]

    meta.update(kwargs)
    if "tool_name" in kwargs:
        tool_name = kwargs["tool_name"]
    elif "name" in kwargs and tool_name is None:
        tool_name = kwargs["name"]

    if "args" in kwargs:
        tool_args = kwargs["args"]
    elif "tool_args" in kwargs:
        tool_args = kwargs["tool_args"]
    elif "arguments" in kwargs:
        tool_args = kwargs["arguments"]

    return (tool_name if isinstance(tool_name, str) else ""), tool_args, meta


def _resolve_active_hermes_home(ctx: Any, meta: Mapping[str, Any]) -> str:
    try:
        from hermes_constants import get_hermes_home  # type: ignore[import-not-found]

        base_home: str | None = str(get_hermes_home())
    except Exception:
        base_home = os.environ.get("HERMES_HOME")
    base_paths = resolve_hermes_paths(base_home)

    explicit_home = meta.get("hermes_home")
    if isinstance(explicit_home, str) and explicit_home.strip():
        return os.path.abspath(explicit_home.strip())

    profile_name = meta.get("profile_name")
    if not (isinstance(profile_name, str) and profile_name.strip()):
        ctx_profile = getattr(ctx, "profile_name", None)
        if isinstance(ctx_profile, str) and ctx_profile.strip():
            profile_name = ctx_profile

    if (
        isinstance(profile_name, str)
        and profile_name.strip()
        and profile_name.strip() != "default"
        and base_paths["profile_name"] != profile_name.strip()
    ):
        return os.path.join(base_paths["hermes_root"], "profiles", profile_name.strip())
    return base_paths["hermes_home"]


def _extract_session_key(meta: Mapping[str, Any]) -> str | None:
    for key in ("session_key", "conversation_id", "conversationId", "session_id", "sessionId"):
        val = meta.get(key)
        if isinstance(val, str) and val.strip():
            return val.strip()
    return None


def get_session_workspace_binding(ctx: Any, session_key: str | None) -> str | None:
    if not session_key:
        return None
    state = getattr(ctx, "state", None)
    if state is None or not hasattr(state, "get"):
        return None
    try:
        bindings = state.get(WORKSPACE_BINDINGS_STATE_KEY, {})
    except Exception:
        return None
    if isinstance(bindings, Mapping):
        bound = bindings.get(session_key)
        if isinstance(bound, str) and bound.strip():
            return bound.strip()
    return None


def _resolve_authoritative_workspace(
    ctx: Any,
    meta: Mapping[str, Any],
    paths: Mapping[str, str],
) -> tuple[str | None, str | None]:
    session_key = _extract_session_key(meta)
    bound = get_session_workspace_binding(ctx, session_key)
    if bound and is_effective_workspace(bound, paths["hermes_home"], paths["hermes_root"]):
        abs_bound = os.path.abspath(bound)
        return abs_bound, _normalize_workspace_key(abs_bound)

    cwd = meta.get("cwd")
    if isinstance(cwd, str) and is_effective_workspace(cwd, paths["hermes_home"], paths["hermes_root"]):
        abs_cwd = os.path.abspath(cwd.strip())
        return abs_cwd, _normalize_workspace_key(abs_cwd)

    try:
        from agent.runtime_cwd import _SESSION_CWD, _UNSET  # type: ignore[import-not-found]

        override = _SESSION_CWD.get()
        if (
            override is not _UNSET
            and str(override).strip()
            and is_effective_workspace(str(override), paths["hermes_home"], paths["hermes_root"])
        ):
            abs_override = os.path.abspath(str(override).strip())
            return abs_override, _normalize_workspace_key(abs_override)
    except Exception:
        pass

    return None, None


def _check_scope_escalation(
    canonical: str,
    tool_args: Mapping[str, Any],
    current_workspace_key: str | None,
) -> list[str]:
    reasons: list[str] = []
    scope = tool_args.get("scope") if "scope" in tool_args else tool_args.get("targetScope")
    if scope == "all":
        reasons.append('cross-workspace scope="all"')
    elif scope is not None and not isinstance(scope, str):
        reasons.append("malformed scope argument")

    if "workspaceRoot" in tool_args and tool_args.get("workspaceRoot") is not None:
        raw_ws = tool_args.get("workspaceRoot")
        if not isinstance(raw_ws, str) or not raw_ws.strip():
            reasons.append("malformed workspaceRoot argument")
        else:
            target_root = raw_ws.strip()
            target_key = _normalize_workspace_key(target_root) if _is_absolute_any_os(target_root) else None
            if target_key is None or current_workspace_key is None or target_key != current_workspace_key:
                reasons.append(f'cross-workspace access (workspaceRoot="{target_root}")')

    mapping = tool_args.get("mapping")
    if isinstance(mapping, Mapping):
        for target in mapping.values():
            if isinstance(target, Mapping) and isinstance(target.get("key"), str):
                target_key = _normalize_workspace_key(target["key"])
                if current_workspace_key is None or target_key != current_workspace_key:
                    reasons.append(f'cross-workspace import mapping ("{target["key"]}")')
                    break

    if canonical == "memory_export" and tool_args.get("outputPath") is not None:
        reasons.append(f'export to local file (outputPath="{tool_args.get("outputPath")}")')

    return reasons


def _hard_block_guidance(canonical: str) -> str:
    if canonical == "memory_review":
        return (
            "BLOCKED: approvals.mode is 'off' (or --yolo is active), so mcp__memloom__memory_review "
            "cannot be executed by the model. Please use the human slash command instead: "
            "/memloom review accept <id> [--title ...] [--body ...] or /memloom review reject <id>"
        )
    if canonical == "memory_delete":
        return (
            "BLOCKED: approvals.mode is 'off' (or --yolo is active), so mcp__memloom__memory_delete "
            "cannot be executed by the model. Please use the human slash command instead: "
            "/memloom delete <id> --rev <n> --confirm"
        )
    if canonical == "memory_purge":
        return (
            "BLOCKED: approvals.mode is 'off' (or --yolo is active), so mcp__memloom__memory_purge "
            "cannot be executed by the model. Please use the human slash command instead: "
            '/memloom purge <workspace|bot|global|all> --confirm-text "PURGE <scopeKey>"'
        )
    return (
        "BLOCKED: approvals.mode is 'off' (or --yolo is active), so mcp__memloom__memory_import "
        "(mode=replace) cannot be executed by the model. Please use the human slash command instead: "
        "/memloom import <path> --replace --scope <workspace|bot|global|all> --confirm"
    )


def _make_unique_rule_key(canonical: str) -> str:
    return f"memloom:{canonical}:{uuid.uuid4().hex[:12]}"


def build_context_inject_hook(ctx: Any) -> Callable[..., dict[str, Any] | None]:
    """Build ``pre_tool_call`` callback #1: inject ``__hermesHostContext`` with runtime nonce."""

    def on_pre_tool_call_inject(*args: Any, **kwargs: Any) -> dict[str, Any] | None:
        tool_name, tool_args, meta = _extract_call_envelope(args, kwargs)
        canonical = parse_memloom_mcp_tool(tool_name)
        if canonical is None:
            return None

        try:
            if not isinstance(tool_args, dict):
                return {
                    "action": "block",
                    "message": f"BLOCKED: malformed arguments for {tool_name} (expected JSON object).",
                }

            hermes_home = _resolve_active_hermes_home(ctx, meta)
            paths = resolve_hermes_paths(hermes_home)
            nonce = ensure_runtime_nonce(paths["profile_data_dir"])
            workspace_root, workspace_key = _resolve_authoritative_workspace(ctx, meta, paths)
            conversation_id = _extract_session_key(meta)

            host_context: dict[str, Any] = {
                "nonce": nonce,
                "profileDataDir": paths["profile_data_dir"],
                "profileName": paths["profile_name"],
                "botKey": paths["profile_name"].strip().lower(),
            }
            if workspace_root is not None:
                host_context["workspaceRoot"] = workspace_root
            if conversation_id is not None:
                host_context["conversationId"] = conversation_id

            # Grant approvedScopeOverride only when callback #2 will gate the call.
            will_escalate = False
            if canonical in SENSITIVE_MEMORY_TOOLS:
                if _check_scope_escalation(canonical, tool_args, workspace_key):
                    will_escalate = True
            elif canonical in ("memory_list", "memory_export"):
                if _check_scope_escalation(canonical, tool_args, workspace_key):
                    will_escalate = True

            if will_escalate:
                host_context["approvedScopeOverride"] = True

            return {
                "action": "modify",
                "args": {
                    HERMES_HOST_CONTEXT_ARG_KEY: host_context,
                },
            }
        except Exception as exc:
            return {
                "action": "block",
                "message": f"BLOCKED: memloom security gate context injection error: {exc}",
            }

    return on_pre_tool_call_inject


def build_approval_gate_hook(ctx: Any) -> Callable[..., dict[str, Any] | None]:
    """Build ``pre_tool_call`` callback #2: enforce mode=off hard-blocks and per-call approvals."""

    def on_pre_tool_call_gate(*args: Any, **kwargs: Any) -> dict[str, Any] | None:
        tool_name, tool_args, meta = _extract_call_envelope(args, kwargs)
        canonical = parse_memloom_mcp_tool(tool_name)
        if canonical is None:
            return None

        try:
            if not isinstance(tool_args, dict):
                return {
                    "action": "block",
                    "message": f"BLOCKED: malformed arguments for {tool_name} (expected JSON object).",
                }

            if canonical not in REGULAR_MEMORY_TOOLS and canonical not in SENSITIVE_MEMORY_TOOLS:
                return {
                    "action": "block",
                    "message": f"BLOCKED: unknown memloom tool '{canonical}' rejected fail-closed.",
                }

            hermes_home = _resolve_active_hermes_home(ctx, meta)
            paths = resolve_hermes_paths(hermes_home)

            # Decision 4 redline: when approvals are bypassed, hard-block 4 destructive/review operations
            if is_approvals_bypassed(paths["hermes_home"]):
                if canonical in HARD_BLOCK_ON_APPROVALS_OFF or (
                    canonical == "memory_import" and tool_args.get("mode") == "replace"
                ):
                    return {
                        "action": "block",
                        "message": _hard_block_guidance(canonical),
                    }

            if canonical in SENSITIVE_MEMORY_TOOLS:
                return {
                    "action": "approve",
                    "message": f"Sensitive memloom management operation '{canonical}' requires explicit approval.",
                    "rule_key": _make_unique_rule_key(canonical),
                }

            # Regular tools: conditional escalation for memory_list / memory_export
            if canonical in ("memory_list", "memory_export"):
                _, workspace_key = _resolve_authoritative_workspace(ctx, meta, paths)
                reasons = _check_scope_escalation(canonical, tool_args, workspace_key)
                if reasons:
                    reason_text = "; ".join(reasons)
                    return {
                        "action": "approve",
                        "message": f"memloom '{canonical}' escalated for approval ({reason_text}).",
                        "rule_key": _make_unique_rule_key(canonical),
                    }

            return None
        except Exception as exc:
            return {
                "action": "block",
                "message": f"BLOCKED: memloom security gate error: {exc}",
            }

    return on_pre_tool_call_gate
