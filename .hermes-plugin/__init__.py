"""Hermes Agent native plugin entrypoint for memloom.

Registers shared skills (``memory``, ``memory-dream``, ``memory-review``) and
the ``hermes memloom {setup,status}`` CLI subcommand using defensive ``hasattr``
probing against the host ``PluginContext``.
"""
from __future__ import annotations

import importlib.util
import json
import os
from pathlib import Path
from typing import Any

PLUGIN_DIR = Path(__file__).resolve().parent
REPO_ROOT = PLUGIN_DIR.parent

SKILLS: tuple[tuple[str, str], ...] = (
    ("memory", "Long-term memory management workflow (status, search, write, forget, export/import)."),
    ("memory-dream", "Two-phase dreaming and organization workflow for memloom."),
    ("memory-review", "Pending proposal review and dream rollback workflow for memloom."),
)


def _load_local_module(name: str, filename: str) -> Any:
    file_path = PLUGIN_DIR / filename
    spec = importlib.util.spec_from_file_location(name, str(file_path))
    if spec is None or spec.loader is None:
        raise ImportError(f"Unable to load plugin module: {file_path}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _resolve_skill_path(skill_name: str) -> Path:
    built = REPO_ROOT / "dist" / "hermes-plugin" / "skills" / skill_name / "SKILL.md"
    if built.is_file():
        return built
    return REPO_ROOT / "src" / "agy" / "assets" / "skills" / skill_name / "SKILL.md"


def _setup_cli_parser(parser: Any) -> None:
    subparsers = parser.add_subparsers(dest="memloom_action")

    setup_parser = subparsers.add_parser(
        "setup",
        help="Configure mcp_servers.memloom in the active Hermes profile config.yaml",
    )
    setup_parser.add_argument("--hermes-home", default=None, help="Explicit HERMES_HOME directory")
    setup_parser.add_argument("--node-bin", default="node", help="Node.js executable path")
    setup_parser.add_argument("--force", action="store_true", help="Rewrite entry even if unchanged")
    setup_parser.add_argument("--dry-run", action="store_true", help="Preview changes without writing")

    status_parser = subparsers.add_parser(
        "status",
        help="Inspect memloom configuration and storage paths for the active Hermes profile",
    )
    status_parser.add_argument("--hermes-home", default=None, help="Explicit HERMES_HOME directory")

    config_parser = subparsers.add_parser(
        "config",
        help="Show or update memloom runtime and background Dream LLM configuration",
    )
    config_sub = config_parser.add_subparsers(dest="memloom_config_action")

    cfg_show = config_sub.add_parser("show", help="Display current memloom and auxiliary.memloom_dream config")
    cfg_show.add_argument("--hermes-home", default=None, help="Explicit HERMES_HOME directory")

    cfg_set = config_sub.add_parser("set", help="Update memloom config.json and auxiliary.memloom_dream")
    cfg_set.add_argument("--hermes-home", default=None, help="Explicit HERMES_HOME directory")
    cfg_set.add_argument("--auto-dream", choices=("on", "off"), default=None)
    cfg_set.add_argument("--dream-mode", choices=("follow-session", "fixed"), default=None)
    cfg_set.add_argument("--dream-provider", default=None)
    cfg_set.add_argument("--dream-model", default=None)
    cfg_set.add_argument("--dream-reasoning-effort", default=None)
    cfg_set.add_argument("--recall-mode", choices=("turn", "baseline"), default=None)

    import_user_md_parser = subparsers.add_parser(
        "import-user-md",
        help="Read-only import of Hermes USER.md into memloom global profile memory",
    )
    import_user_md_parser.add_argument("--path", default=None, help="Explicit absolute path to USER.md")
    import_user_md_parser.add_argument("--hermes-home", default=None, help="Explicit HERMES_HOME directory")


def _handle_cli_command(args: Any) -> int:
    setup_mod = _load_local_module("memloom_hermes_setup_cli", "setup.py")
    action = getattr(args, "memloom_action", None) or "status"
    hermes_home = getattr(args, "hermes_home", None) or os.environ.get("HERMES_HOME")

    if action == "setup":
        paths_mod = _load_local_module("memloom_hermes_paths_cli", "paths.py")
        resolved_home = paths_mod.resolve_hermes_paths(hermes_home)["hermes_home"]
        result = setup_mod.configure_profile_mcp(
            resolved_home,
            node_bin=getattr(args, "node_bin", "node"),
            force=bool(getattr(args, "force", False)),
            dry_run=bool(getattr(args, "dry_run", False)),
        )
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 0

    if action == "config":
        paths_mod = _load_local_module("memloom_hermes_paths_cli", "paths.py")
        bridge_mod = _load_local_module("memloom_hermes_bridge_cli", "node_bridge.py")
        resolved_home = paths_mod.resolve_hermes_paths(hermes_home)["hermes_home"]
        cfg_action = getattr(args, "memloom_config_action", None) or "show"

        if cfg_action == "set":
            patch: dict[str, Any] = {}
            auto_dream = getattr(args, "auto_dream", None)
            if auto_dream is not None:
                patch["autoDream"] = auto_dream == "on"
            dream_mode = getattr(args, "dream_mode", None)
            if dream_mode is not None:
                patch["dreamModelMode"] = dream_mode
            dream_provider = getattr(args, "dream_provider", None)
            if dream_provider is not None:
                patch["dreamProvider"] = dream_provider
            dream_model = getattr(args, "dream_model", None)
            if dream_model is not None:
                patch["dreamModel"] = dream_model
            dream_effort = getattr(args, "dream_reasoning_effort", None)
            if dream_effort is not None:
                if dream_effort.strip().lower() not in setup_mod.VALID_REASONING_EFFORTS:
                    raise ValueError(
                        f"Invalid --dream-reasoning-effort '{dream_effort}'. "
                        f"Allowed: {', '.join(setup_mod.VALID_REASONING_EFFORTS)}"
                    )
                patch["dreamReasoningEffort"] = dream_effort.strip().lower()
            recall_mode = getattr(args, "recall_mode", None)
            if recall_mode is not None:
                patch["recallMode"] = recall_mode

            updated = bridge_mod.invoke_hermes_hook(
                "cli-cmd",
                {"action": "config", "args": {"op": "set", "patch": patch}, "approvedByHuman": True},
                hermes_home=resolved_home,
            )
            cfg = updated.get("config") or {}
            aux_res = setup_mod.sync_dream_aux_config(
                resolved_home,
                mode=cfg.get("dreamModelMode"),
                provider=cfg.get("dreamProvider"),
                model=cfg.get("dreamModel"),
                reasoning_effort=cfg.get("dreamReasoningEffort"),
            )
            print(json.dumps({"ok": True, "config": cfg, "auxiliary": aux_res["auxiliary"]}, ensure_ascii=False, indent=2))
            return 0

        synced = bridge_mod.invoke_hermes_hook("config-sync", {}, hermes_home=resolved_home)
        aux_current = setup_mod.read_dream_aux_config(resolved_home)
        print(
            json.dumps(
                {"ok": True, "dreamConfig": synced.get("dreamConfig", {}), "auxiliary": aux_current},
                ensure_ascii=False,
                indent=2,
            )
        )
        return 0

    if action == "import-user-md":
        paths_mod = _load_local_module("memloom_hermes_paths_cli", "paths.py")
        bridge_mod = _load_local_module("memloom_hermes_bridge_cli", "node_bridge.py")
        resolved_home = paths_mod.resolve_hermes_paths(hermes_home)["hermes_home"]
        cmd_args: dict[str, Any] = {}
        explicit_path = getattr(args, "path", None)
        if isinstance(explicit_path, str) and explicit_path.strip():
            cmd_args["inputPath"] = explicit_path.strip()
        result = bridge_mod.invoke_hermes_hook(
            "cli-cmd",
            {"action": "import-user-md", "args": cmd_args, "approvedByHuman": True},
            hermes_home=resolved_home,
        )
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 0

    status = setup_mod.get_profile_status(hermes_home)
    print(json.dumps(status, ensure_ascii=False, indent=2))
    return 0


def register(ctx: Any) -> None:
    """Register memloom skills, prompt section, hooks, and CLI commands on the Hermes PluginContext."""
    if hasattr(ctx, "register_skill") and callable(ctx.register_skill):
        for skill_name, description in SKILLS:
            skill_path = _resolve_skill_path(skill_name)
            if skill_path.is_file():
                ctx.register_skill(skill_name, str(skill_path), description=description)

    if hasattr(ctx, "register_cli_command") and callable(ctx.register_cli_command):
        ctx.register_cli_command(
            "memloom",
            "Manage memloom long-term memory plugin setup and status",
            _setup_cli_parser,
            _handle_cli_command,
            description="Configure and inspect memloom MCP integration for Hermes profiles.",
        )

    hooks_mod = _load_local_module("memloom_hermes_hooks_reg", "hooks.py")
    hooks_mod.attach_turn_coordinator(ctx, hooks_mod.TurnCoordinator())
    if hasattr(ctx, "register_system_prompt_section") and callable(ctx.register_system_prompt_section):
        ctx.register_system_prompt_section(
            "memloom.memory",
            hooks_mod.build_system_prompt_renderer(ctx),
            position="after_memory",
            max_chars=hooks_mod.SYSTEM_PROMPT_MAX_CHARS,
        )

    dream_mod = _load_local_module("memloom_hermes_dream_reg", "dream_runner.py")
    dream_runner = dream_mod.HermesDreamRunner(ctx)
    dream_runner.register_aux_task(ctx)
    try:
        ctx._memloom_trigger_dream = (
            lambda *, hermes_home, cwd, session_key, scope=None: dream_runner.maybe_trigger_async(
                hermes_home=hermes_home,
                cwd=cwd,
                session_id=session_key,
                completed=True,
                failed=False,
                interrupted=False,
                force=True,
                scope=scope,
            )
        )
    except Exception:
        pass

    if hasattr(ctx, "register_hook") and callable(ctx.register_hook):
        ctx.register_hook("pre_llm_call", hooks_mod.build_pre_llm_hook(ctx))
        ctx.register_hook("post_llm_call", hooks_mod.build_post_llm_hook(ctx))
        ctx.register_hook("on_session_end", dream_runner.build_on_session_end_hook())

        security_gate_mod = _load_local_module("memloom_hermes_security_gate_reg", "security_gate.py")
        # Callback #1 (context injection) MUST be registered strictly before Callback #2 (approval/block gate).
        ctx.register_hook("pre_tool_call", security_gate_mod.build_context_inject_hook(ctx))
        ctx.register_hook("pre_tool_call", security_gate_mod.build_approval_gate_hook(ctx))

    commands_mod = _load_local_module("memloom_hermes_commands_reg", "commands.py")
    if hasattr(ctx, "register_command") and callable(ctx.register_command):
        ctx.register_command(
            "memloom",
            lambda args="", **meta: commands_mod.handle_slash_memory(ctx, args, **meta),
            description=(
                "Manage memloom long-term memory (status, pending, review, delete, purge, "
                "import, workspace, config, dream)."
            ),
            args_hint="<status|pending|review|delete|purge|import|workspace|config|dream> ...",
        )
