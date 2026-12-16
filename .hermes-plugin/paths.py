"""Hermes Agent profile-aware path resolution and effective workspace filtering.

Aligned byte-for-byte with TypeScript ``src/hermes/paths.ts``.
Pure Python 3.11+ standard library only.
"""
from __future__ import annotations

import os
import re
import sys
from pathlib import Path
from typing import Mapping

PLUGIN_DIR = Path(__file__).resolve().parent
REPO_ROOT = PLUGIN_DIR.parent


def _non_empty(value: str | None) -> str | None:
    if value is None:
        return None
    trimmed = value.strip()
    return trimmed if trimmed else None


def _resolve_default_hermes_home(
    hermes_home: str | None,
    env: Mapping[str, str],
) -> str:
    explicit = _non_empty(hermes_home) or _non_empty(env.get("HERMES_HOME"))
    if explicit is not None:
        return os.path.abspath(explicit)
    if sys.platform == "win32":
        local_app_data = _non_empty(env.get("LOCALAPPDATA"))
        if local_app_data is not None:
            return os.path.join(os.path.abspath(local_app_data), "hermes")
    return os.path.join(os.path.expanduser("~"), ".hermes")


def _derive_hermes_root_and_profile(hermes_home: str) -> tuple[str, str]:
    parent_dir = os.path.dirname(hermes_home)
    grand_parent_dir = os.path.dirname(parent_dir)
    leaf = os.path.basename(hermes_home)
    if (
        leaf
        and os.path.basename(parent_dir) == "profiles"
        and grand_parent_dir != parent_dir
    ):
        return grand_parent_dir, leaf
    return hermes_home, "default"


def resolve_hermes_paths(
    hermes_home: str | None = None,
    env: Mapping[str, str] | None = None,
) -> dict[str, str]:
    """Resolve all memloom storage, lock, config, nonce, and script paths for a Hermes profile."""
    effective_env: Mapping[str, str] = os.environ if env is None else env
    resolved_home = _resolve_default_hermes_home(hermes_home, effective_env)
    hermes_root, profile_name = _derive_hermes_root_and_profile(resolved_home)

    store_override = _non_empty(effective_env.get("MEMLOOM_STORE_PATH"))
    data_dir_override = _non_empty(effective_env.get("MEMLOOM_DATA_DIR"))
    global_store_override = _non_empty(effective_env.get("MEMLOOM_GLOBAL_STORE_PATH"))

    if store_override is not None:
        profile_store_path = os.path.abspath(store_override)
        profile_data_dir = os.path.dirname(profile_store_path)
        if global_store_override is not None:
            single_file_mode = False
            global_store_path = os.path.abspath(global_store_override)
            global_data_dir = os.path.dirname(global_store_path)
        else:
            single_file_mode = True
            global_store_path = profile_store_path
            global_data_dir = profile_data_dir
    else:
        single_file_mode = False
        profile_data_dir = (
            os.path.abspath(data_dir_override)
            if data_dir_override is not None
            else os.path.join(resolved_home, "memloom")
        )
        profile_store_path = os.path.join(profile_data_dir, "memory.json")
        if global_store_override is not None:
            global_store_path = os.path.abspath(global_store_override)
            global_data_dir = os.path.dirname(global_store_path)
        else:
            global_data_dir = os.path.join(hermes_root, "memloom")
            global_store_path = os.path.join(global_data_dir, "global.json")

    dist_bin = REPO_ROOT / "dist" / "hermes-plugin" / "bin"
    return {
        "hermes_home": resolved_home,
        "hermes_root": hermes_root,
        "profile_name": profile_name,
        "profile_data_dir": profile_data_dir,
        "profile_store_path": profile_store_path,
        "profile_lock_path": os.path.join(profile_data_dir, ".memory.lock"),
        "global_data_dir": global_data_dir,
        "global_store_path": global_store_path,
        "global_lock_path": os.path.join(
            global_data_dir, ".memory.lock" if single_file_mode else ".global.lock"
        ),
        "config_path": os.path.join(profile_data_dir, "config.json"),
        "sessions_dir": os.path.join(profile_data_dir, "sessions"),
        "backups_dir": os.path.join(profile_data_dir, "backups"),
        "log_path": os.path.join(profile_data_dir, "logs", "hook-errors.log"),
        "nonce_path": os.path.join(profile_data_dir, ".runtime-nonce"),
        "single_file_mode": "true" if single_file_mode else "false",
        "mcp_server_script": str(dist_bin / "mcp-server.mjs"),
        "hook_cli_script": str(dist_bin / "hermes-hook.mjs"),
    }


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


def _is_same_or_inside(candidate_key: str, base_key: str) -> bool:
    if not base_key:
        return False
    if candidate_key == base_key:
        return True
    prefix = base_key if base_key.endswith("/") else f"{base_key}/"
    return candidate_key.startswith(prefix)


def is_effective_workspace(cwd: str | None, hermes_home: str, hermes_root: str) -> bool:
    """Return True only when cwd is an absolute path outside hermes_home and hermes_root."""
    if not isinstance(cwd, str):
        return False
    trimmed = cwd.strip()
    if not trimmed or not _is_absolute_any_os(trimmed):
        return False

    cwd_key = _normalize_workspace_key(os.path.abspath(trimmed))
    if not cwd_key:
        return False

    home_key = _normalize_workspace_key(os.path.abspath(hermes_home))
    root_key = _normalize_workspace_key(os.path.abspath(hermes_root))

    if _is_same_or_inside(cwd_key, home_key) or _is_same_or_inside(cwd_key, root_key):
        return False
    return True
