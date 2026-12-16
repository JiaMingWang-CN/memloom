"""Short-lived Node.js subprocess bridge for Hermes plugin hooks.

Invokes ``dist/hermes-plugin/bin/hermes-hook.mjs <subcommand>`` with JSON over
stdin/stdout, injecting the active profile's ``HERMES_HOME``,
``MEMLOOM_DATA_DIR``, and ``MEMLOOM_GLOBAL_STORE_PATH``.
"""
from __future__ import annotations

import json
import logging
import os
import subprocess
from pathlib import Path
from typing import Any

try:
    from .paths import resolve_hermes_paths
except ImportError:  # pragma: no cover - direct importlib execution
    import importlib.util

    _paths_file = Path(__file__).resolve().parent / "paths.py"
    _spec = importlib.util.spec_from_file_location("memloom_hermes_paths_bridge", str(_paths_file))
    assert _spec is not None and _spec.loader is not None
    _mod = importlib.util.module_from_spec(_spec)
    _spec.loader.exec_module(_mod)
    resolve_hermes_paths = _mod.resolve_hermes_paths

logger = logging.getLogger("memloom.hermes.bridge")


class BridgeError(RuntimeError):
    """Raised when the Node hermes-hook subprocess fails, times out, or returns invalid JSON."""


def invoke_hermes_hook(
    subcommand: str,
    payload: dict[str, Any],
    *,
    hermes_home: str,
    timeout_sec: float = 10.0,
    node_bin: str = "node",
) -> dict[str, Any]:
    """Invoke ``hermes-hook.mjs <subcommand>`` and return its parsed JSON object."""
    paths = resolve_hermes_paths(hermes_home)
    script_path = paths["hook_cli_script"]
    if not Path(script_path).is_file():
        raise BridgeError(f"hermes-hook bundle not found: {script_path}")

    child_env = dict(os.environ)
    child_env["HERMES_HOME"] = paths["hermes_home"]
    child_env["MEMLOOM_DATA_DIR"] = paths["profile_data_dir"]
    child_env["MEMLOOM_GLOBAL_STORE_PATH"] = paths["global_store_path"]

    try:
        completed = subprocess.run(
            [node_bin, script_path, subcommand],
            input=json.dumps(payload, ensure_ascii=False),
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=timeout_sec,
            env=child_env,
            check=False,
        )
    except subprocess.TimeoutExpired as exc:
        logger.warning("memloom hermes-hook '%s' timed out after %.1fs", subcommand, timeout_sec)
        raise BridgeError(f"hermes-hook '{subcommand}' timed out after {timeout_sec}s") from exc
    except OSError as exc:
        logger.warning("memloom hermes-hook '%s' failed to launch: %s", subcommand, exc)
        raise BridgeError(f"failed to launch hermes-hook '{subcommand}': {exc}") from exc

    if completed.returncode != 0:
        err_snippet = (completed.stderr or completed.stdout or "").strip()[:300]
        logger.warning(
            "memloom hermes-hook '%s' exited with code %s: %s",
            subcommand,
            completed.returncode,
            err_snippet,
        )
        raise BridgeError(
            f"hermes-hook '{subcommand}' exited with code {completed.returncode}: {err_snippet}"
        )

    raw_out = (completed.stdout or "").strip()
    if not raw_out:
        return {}
    try:
        parsed = json.loads(raw_out)
    except json.JSONDecodeError as exc:
        logger.warning("memloom hermes-hook '%s' returned invalid JSON", subcommand)
        raise BridgeError(f"hermes-hook '{subcommand}' returned invalid JSON") from exc

    if not isinstance(parsed, dict):
        raise BridgeError(f"hermes-hook '{subcommand}' returned non-object JSON")
    return parsed
