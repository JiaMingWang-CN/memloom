"""Human-triggered ``/memloom`` slash command for Hermes Agent.

Provides a direct, human-only management channel that works even when
``approvals.mode == "off"`` or ``--yolo`` is active, and supports session-scoped
workspace binding for workspace-less Gateway sessions.
"""
from __future__ import annotations

import importlib.util
import json
import os
import shlex
from pathlib import Path
from typing import Any, Mapping

PLUGIN_DIR = Path(__file__).resolve().parent
WORKSPACE_BINDINGS_STATE_KEY = "workspace_bindings"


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
    from .setup import sync_dream_aux_config
except ImportError:  # pragma: no cover - direct importlib execution
    _bridge_mod = _load_sibling("memloom_hermes_bridge_cmd", "node_bridge.py")
    _paths_mod = _load_sibling("memloom_hermes_paths_cmd", "paths.py")
    _setup_mod = _load_sibling("memloom_hermes_setup_cmd", "setup.py")
    BridgeError = _bridge_mod.BridgeError
    invoke_hermes_hook = _bridge_mod.invoke_hermes_hook
    is_effective_workspace = _paths_mod.is_effective_workspace
    resolve_hermes_paths = _paths_mod.resolve_hermes_paths
    sync_dream_aux_config = _setup_mod.sync_dream_aux_config


USAGE_TEXT = (
    "Usage: /memloom <subcommand> [options]\n"
    "  /memloom status\n"
    "  /memloom pending\n"
    "  /memloom review accept <id> [--title <text>] [--body <text>]\n"
    "  /memloom review reject <id>\n"
    "  /memloom delete <id> --rev <n> --confirm\n"
    '  /memloom purge <workspace|bot|global|all> --confirm-text "PURGE <scopeKey>"\n'
    "  /memloom import <path> [--replace --scope <workspace|bot|global|all> --confirm]\n"
    "  /memloom import-user-md [--path <abs-path>]\n"
    "  /memloom workspace [<abs-path>|clear]\n"
    "  /memloom config [show | set <key> <value>]\n"
    "  /memloom dream [status | run [--scope bot|workspace]]"
)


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


def _extract_session_key(meta: Mapping[str, Any]) -> str:
    for key in ("session_id", "sessionId", "session_key", "conversation_id", "conversationId", "chat_id"):
        val = meta.get(key)
        if isinstance(val, str) and val.strip():
            return val.strip()
    return "default"


def _get_bindings(ctx: Any) -> dict[str, str]:
    state = getattr(ctx, "state", None)
    if state is None or not hasattr(state, "get"):
        return {}
    raw = state.get(WORKSPACE_BINDINGS_STATE_KEY, {})
    return dict(raw) if isinstance(raw, Mapping) else {}


def _save_bindings(ctx: Any, bindings: dict[str, str]) -> None:
    state = getattr(ctx, "state", None)
    if state is not None and hasattr(state, "set"):
        state.set(WORKSPACE_BINDINGS_STATE_KEY, bindings)


def _resolve_effective_cwd(ctx: Any, meta: Mapping[str, Any], paths: Mapping[str, str]) -> str | None:
    session_key = _extract_session_key(meta)
    bound = _get_bindings(ctx).get(session_key)
    if bound and is_effective_workspace(bound, paths["hermes_home"], paths["hermes_root"]):
        return os.path.abspath(bound)
    raw_cwd = meta.get("cwd")
    if isinstance(raw_cwd, str) and is_effective_workspace(
        raw_cwd, paths["hermes_home"], paths["hermes_root"]
    ):
        return os.path.abspath(raw_cwd.strip())
    try:
        from agent.runtime_cwd import _SESSION_CWD, _UNSET  # type: ignore[import-not-found]

        override = _SESSION_CWD.get()
        if (
            override is not _UNSET
            and str(override).strip()
            and is_effective_workspace(str(override), paths["hermes_home"], paths["hermes_root"])
        ):
            return os.path.abspath(str(override).strip())
    except Exception:
        pass
    # Slash commands dispatch before any agent turn, and a CLI one-shot carries no cwd in
    # meta and no _SESSION_CWD binding. The session anchor (written by the system prompt
    # section on the first real turn) or, failing that, the CLI process cwd (``hermes chat
    # --in DIR`` chdirs before the session starts) still identify the turn's workspace.
    if session_key:
        try:
            anchor_file = Path(paths["profile_data_dir"]) / "sessions" / f"{session_key}.json"
            if anchor_file.is_file():
                anchor = json.loads(anchor_file.read_text(encoding="utf-8"))
                anchor_ws = anchor.get("workspaceRoot") if isinstance(anchor, dict) else None
                if isinstance(anchor_ws, str) and is_effective_workspace(
                    anchor_ws, paths["hermes_home"], paths["hermes_root"]
                ):
                    return os.path.abspath(anchor_ws.strip())
        except Exception:
            pass
    try:
        process_cwd = os.getcwd()
        if is_effective_workspace(process_cwd, paths["hermes_home"], paths["hermes_root"]):
            return os.path.abspath(process_cwd)
    except Exception:
        pass
    return None


def _parse_scalar(raw: str) -> Any:
    lowered = raw.lower()
    if lowered == "true":
        return True
    if lowered == "false":
        return False
    try:
        return int(raw)
    except ValueError:
        pass
    try:
        return float(raw)
    except ValueError:
        return raw


def _dispatch_cli_cmd(
    action: str,
    cmd_args: dict[str, Any],
    *,
    hermes_home: str,
    cwd: str | None,
    session_id: str,
) -> dict[str, Any]:
    payload: dict[str, Any] = {
        "action": action,
        "args": cmd_args,
        "sessionId": session_id,
        "approvedByHuman": True,
    }
    if cwd is not None:
        payload["cwd"] = cwd
    return invoke_hermes_hook("cli-cmd", payload, hermes_home=hermes_home)


def _handle_workspace(
    ctx: Any,
    rest: list[str],
    *,
    paths: Mapping[str, str],
    meta: Mapping[str, Any],
) -> str:
    session_key = _extract_session_key(meta)
    bindings = _get_bindings(ctx)

    if not rest:
        bound = bindings.get(session_key)
        if bound:
            return f"Bound workspace for session '{session_key}': {bound}"
        effective = _resolve_effective_cwd(ctx, meta, paths)
        if effective:
            return f"No explicit binding; using active workspace: {effective}"
        return "No workspace bound (global + bot mode). Use `/memloom workspace <abs-path>` to bind one."

    target = rest[0].strip()
    if target.lower() == "clear":
        bindings.pop(session_key, None)
        _save_bindings(ctx, bindings)
        return (
            f"Workspace binding cleared for session '{session_key}'. "
            "Previous workspace memories will be invalidated on the next turn."
        )

    if not is_effective_workspace(target, paths["hermes_home"], paths["hermes_root"]):
        return (
            f"Invalid workspace path '{target}': must be an absolute path outside "
            f"HERMES_HOME ({paths['hermes_home']}) and HERMES_ROOT ({paths['hermes_root']})."
        )

    abs_target = os.path.abspath(target)
    bindings[session_key] = abs_target
    _save_bindings(ctx, bindings)
    return f"Bound workspace for session '{session_key}' to: {abs_target}"


def _handle_review(
    rest: list[str],
    *,
    hermes_home: str,
    cwd: str | None,
    session_key: str,
) -> str:
    if len(rest) < 2 or rest[0] not in ("accept", "reject"):
        return "Usage: /memloom review <accept|reject> <id> [--title <text>] [--body <text>]"

    decision = rest[0]
    mem_id = rest[1]
    cmd_args: dict[str, Any] = {"action": decision, "id": mem_id}

    idx = 2
    while idx < len(rest):
        flag = rest[idx]
        if flag == "--title" and idx + 1 < len(rest):
            cmd_args["title"] = rest[idx + 1]
            idx += 2
        elif flag == "--body" and idx + 1 < len(rest):
            cmd_args["body"] = rest[idx + 1]
            idx += 2
        else:
            return f"Unknown or incomplete review option: {flag}"

    res = _dispatch_cli_cmd("review", cmd_args, hermes_home=hermes_home, cwd=cwd, session_id=session_key)
    record = (res.get("result") or {}).get("record") or {}
    return f"Reviewed ({decision}) memory {record.get('id', mem_id)} -> status={record.get('status', 'done')} title={record.get('title', '')!r}"


def _handle_delete(
    rest: list[str],
    *,
    hermes_home: str,
    cwd: str | None,
    session_key: str,
) -> str:
    if not rest:
        return "Usage: /memloom delete <id> --rev <n> --confirm"

    mem_id = rest[0]
    rev: int | None = None
    confirmed = False

    idx = 1
    while idx < len(rest):
        token = rest[idx]
        if token == "--rev" and idx + 1 < len(rest):
            try:
                rev = int(rest[idx + 1])
            except ValueError:
                return f"Invalid --rev value: {rest[idx + 1]}"
            idx += 2
        elif token == "--confirm":
            confirmed = True
            idx += 1
        else:
            return f"Unknown or incomplete delete option: {token}"

    if rev is None:
        return "Missing required --rev <n>. Usage: /memloom delete <id> --rev <n> --confirm"
    if not confirmed:
        return "Permanent deletion requires explicit --confirm. Usage: /memloom delete <id> --rev <n> --confirm"

    res = _dispatch_cli_cmd(
        "delete",
        {"id": mem_id, "expectedContentRevision": rev, "confirm": True},
        hermes_home=hermes_home,
        cwd=cwd,
        session_id=session_key,
    )
    return f"Permanently deleted memory {mem_id}: {json.dumps(res.get('result', res), ensure_ascii=False)}"


def _handle_purge(
    rest: list[str],
    *,
    hermes_home: str,
    cwd: str | None,
    session_key: str,
) -> str:
    if not rest or rest[0] not in ("workspace", "bot", "global", "all"):
        return 'Usage: /memloom purge <workspace|bot|global|all> --confirm-text "PURGE <scopeKey>"'

    scope = rest[0]
    confirm_text: str | None = None
    idx = 1
    while idx < len(rest):
        token = rest[idx]
        if token == "--confirm-text" and idx + 1 < len(rest):
            confirm_text = rest[idx + 1]
            idx += 2
        else:
            return f"Unknown or incomplete purge option: {token}"

    if not confirm_text:
        return 'Missing required --confirm-text. Usage: /memloom purge <workspace|bot|global|all> --confirm-text "PURGE <scopeKey>"'

    res = _dispatch_cli_cmd(
        "purge",
        {"scope": scope, "confirmText": confirm_text},
        hermes_home=hermes_home,
        cwd=cwd,
        session_id=session_key,
    )
    return f"Purged scope '{scope}': {json.dumps(res.get('result', res), ensure_ascii=False)}"


def _handle_import(
    rest: list[str],
    *,
    hermes_home: str,
    cwd: str | None,
    session_key: str,
) -> str:
    if not rest:
        return "Usage: /memloom import <path> [--replace --scope <workspace|bot|global|all> --confirm]"

    input_path = rest[0]
    mode = "merge"
    target_scope: str | None = None
    confirmed = False

    idx = 1
    while idx < len(rest):
        token = rest[idx]
        if token == "--replace":
            mode = "replace"
            idx += 1
        elif token == "--scope" and idx + 1 < len(rest):
            target_scope = rest[idx + 1]
            idx += 2
        elif token == "--confirm":
            confirmed = True
            idx += 1
        else:
            return f"Unknown or incomplete import option: {token}"

    if mode == "replace" and not confirmed:
        return (
            "Import with --replace requires explicit --confirm. "
            "Usage: /memloom import <path> --replace --scope <workspace|bot|global|all> --confirm"
        )

    cmd_args: dict[str, Any] = {
        "inputPath": input_path,
        "mode": mode,
    }
    if target_scope is not None:
        cmd_args["targetScope"] = target_scope
    if confirmed:
        cmd_args["confirm"] = True

    res = _dispatch_cli_cmd("import", cmd_args, hermes_home=hermes_home, cwd=cwd, session_id=session_key)
    return f"Imported from '{input_path}' (mode={mode}): {json.dumps(res.get('result', res), ensure_ascii=False)}"


def _handle_import_user_md(
    rest: list[str],
    *,
    hermes_home: str,
    cwd: str | None,
    session_key: str,
) -> str:
    cmd_args: dict[str, Any] = {}
    idx = 0
    while idx < len(rest):
        token = rest[idx]
        if token == "--path" and idx + 1 < len(rest):
            cmd_args["inputPath"] = rest[idx + 1]
            idx += 2
        else:
            return "Usage: /memloom import-user-md [--path <abs-path>]"
    res = _dispatch_cli_cmd(
        "import-user-md", cmd_args, hermes_home=hermes_home, cwd=cwd, session_id=session_key
    )
    if res.get("duplicate"):
        return f"USER.md profile already exists (id={res.get('id', '?')}, source={res.get('sourcePath', '')}). Original file untouched."
    return (
        f"Imported USER.md into global profile (id={res.get('id', '?')}, "
        f"source={res.get('sourcePath', '')}). Original file untouched."
    )


def _handle_config(
    rest: list[str],
    *,
    hermes_home: str,
    cwd: str | None,
    session_key: str,
) -> str:
    if not rest or rest[0] == "show":
        res = _dispatch_cli_cmd(
            "config", {"op": "show"}, hermes_home=hermes_home, cwd=cwd, session_id=session_key
        )
        return json.dumps(res.get("config", res), ensure_ascii=False, indent=2)

    if rest[0] == "set" and len(rest) >= 3:
        key = rest[1]
        raw_val = " ".join(rest[2:])
        value = _parse_scalar(raw_val)
        res = _dispatch_cli_cmd(
            "config",
            {"op": "set", "patch": {key: value}},
            hermes_home=hermes_home,
            cwd=cwd,
            session_id=session_key,
        )
        cfg = res.get("config") or {}
        if key in ("dreamModelMode", "dreamProvider", "dreamModel", "dreamReasoningEffort"):
            sync_dream_aux_config(
                hermes_home,
                mode=cfg.get("dreamModelMode"),
                provider=cfg.get("dreamProvider"),
                model=cfg.get("dreamModel"),
                reasoning_effort=cfg.get("dreamReasoningEffort"),
            )
        return f"Updated config '{key}': {json.dumps(cfg or res, ensure_ascii=False, indent=2)}"

    return "Usage: /memloom config [show | set <key> <value>]"


def _format_health_summary(health: dict[str, Any]) -> str:
    parts: list[str] = []
    for key in ("connection", "capture", "dream", "recall", "backup"):
        stage = health.get(key)
        if isinstance(stage, dict) and stage.get("code"):
            parts.append(f"{key}={stage['code']}")
    if health.get("overdue"):
        parts.append("overdue=true")
    if health.get("lastSuccessAt"):
        parts.append(f"lastSuccessAt={health['lastSuccessAt']}")
    if health.get("sentBytes") is not None:
        parts.append(f"sentBytes={health['sentBytes']}")
    return f"Health: {', '.join(parts)}" if parts else ""


def handle_slash_memory(ctx: Any, args: str = "", **meta: Any) -> str:
    """Entry point for Hermes ``/memloom`` slash command across CLI/TUI/Desktop/Gateway."""
    try:
        tokens = shlex.split(args or "")
    except ValueError as exc:
        return f"Invalid command arguments: {exc}\n{USAGE_TEXT}"

    if not tokens or tokens[0] in ("help", "-h", "--help"):
        return USAGE_TEXT

    sub = tokens[0].lower()
    rest = tokens[1:]
    hermes_home = _resolve_active_hermes_home(ctx, meta)
    paths = resolve_hermes_paths(hermes_home)
    session_key = _extract_session_key(meta)

    if sub == "workspace":
        return _handle_workspace(ctx, rest, paths=paths, meta=meta)

    cwd = _resolve_effective_cwd(ctx, meta, paths)

    try:
        if sub == "status":
            res = _dispatch_cli_cmd("status", {}, hermes_home=hermes_home, cwd=cwd, session_id=session_key)
            status_obj = res.get("status") or {}
            counts = status_obj.get("counts") or {}
            ws_label = res.get("workspaceKey") or "<global + bot>"
            lines = [
                f"Profile: {paths['profile_name']}",
                f"Data Dir: {paths['profile_data_dir']}",
                f"Global Store: {paths['global_store_path']}",
                f"Effective Workspace: {ws_label}",
                f"Memories: active={counts.get('active', 0)}, pending={counts.get('pending', 0)}, "
                f"archived={counts.get('archived', 0)}, episodes={counts.get('queuedEpisodes', counts.get('episodes', 0))}",
            ]
            health = status_obj.get("health")
            if isinstance(health, dict):
                health_line = _format_health_summary(health)
                if health_line:
                    lines.append(health_line)
            return "\n".join(lines)

        if sub == "pending":
            res = _dispatch_cli_cmd("pending", {}, hermes_home=hermes_home, cwd=cwd, session_id=session_key)
            items = res.get("items") or []
            if not items:
                return "No pending memory proposals."
            lines = [f"Pending proposals ({len(items)}):"]
            for item in items:
                title = item.get("title", "")
                snippet = str(item.get("body", "")).replace("\n", " ")[:80]
                lines.append(f"- [{item.get('type', '?')}] {item.get('id', '?')}: {title} — {snippet}")
            return "\n".join(lines)

        if sub == "review":
            return _handle_review(rest, hermes_home=hermes_home, cwd=cwd, session_key=session_key)

        if sub == "delete":
            return _handle_delete(rest, hermes_home=hermes_home, cwd=cwd, session_key=session_key)

        if sub == "purge":
            return _handle_purge(rest, hermes_home=hermes_home, cwd=cwd, session_key=session_key)

        if sub == "import":
            return _handle_import(rest, hermes_home=hermes_home, cwd=cwd, session_key=session_key)

        if sub == "import-user-md":
            return _handle_import_user_md(
                rest, hermes_home=hermes_home, cwd=cwd, session_key=session_key
            )

        if sub == "config":
            return _handle_config(rest, hermes_home=hermes_home, cwd=cwd, session_key=session_key)

        if sub == "dream":
            mode = rest[0].lower() if rest else "status"
            if mode == "run":
                dream_scope: str | None = None
                idx = 1
                while idx < len(rest):
                    if rest[idx] == "--scope" and idx + 1 < len(rest):
                        cand = rest[idx + 1].strip().lower()
                        if cand not in ("bot", "workspace"):
                            return "Invalid --scope for dream run. Allowed: bot, workspace."
                        dream_scope = cand
                        idx += 2
                    else:
                        return "Usage: /memloom dream run [--scope bot|workspace]"
                trigger = getattr(ctx, "_memloom_trigger_dream", None)
                if callable(trigger):
                    kwargs: dict[str, Any] = {
                        "hermes_home": hermes_home,
                        "cwd": cwd,
                        "session_key": session_key,
                    }
                    if dream_scope is not None:
                        kwargs["scope"] = dream_scope
                    triggered = trigger(**kwargs)
                    return f"Background dream triggered: {triggered}"
                res = _dispatch_cli_cmd(
                    "dream-status", {}, hermes_home=hermes_home, cwd=cwd, session_id=session_key
                )
                return (
                    "Background dream runner is not active in this session yet.\n"
                    f"Latest status: {json.dumps(res, ensure_ascii=False)}"
                )
            res = _dispatch_cli_cmd(
                "dream-status", {}, hermes_home=hermes_home, cwd=cwd, session_id=session_key
            )
            return f"Dream status: {json.dumps(res, ensure_ascii=False, indent=2)}"

        return f"Unknown /memloom subcommand: '{sub}'.\n{USAGE_TEXT}"
    except BridgeError as exc:
        return f"memloom command failed: {exc}"
    except Exception as exc:
        return f"memloom command error: {exc}"
