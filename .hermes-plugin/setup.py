"""Idempotent, atomic Hermes ``config.yaml`` setup for memloom MCP server.

Prefers PyYAML when available in the Hermes runtime; falls back to a pure
standard-library YAML block updater preserving unrelated config and comments.
"""
from __future__ import annotations

import json
import os
import re
import shutil
import tempfile
from pathlib import Path
from typing import Any

try:
    import yaml  # type: ignore[import-not-found]
except Exception:  # pragma: no cover - optional runtime dependency
    yaml = None

try:
    from .paths import resolve_hermes_paths
except ImportError:  # pragma: no cover - direct importlib execution
    import importlib.util

    _paths_file = Path(__file__).resolve().parent / "paths.py"
    _spec = importlib.util.spec_from_file_location("memloom_hermes_paths_internal", str(_paths_file))
    assert _spec is not None and _spec.loader is not None
    _mod = importlib.util.module_from_spec(_spec)
    _spec.loader.exec_module(_mod)
    resolve_hermes_paths = _mod.resolve_hermes_paths


def _build_mcp_entry(paths: dict[str, str], node_bin: str) -> dict[str, Any]:
    return {
        "command": node_bin,
        "args": [paths["mcp_server_script"]],
        "env": {
            "HERMES_HOME": paths["hermes_home"],
            "MEMLOOM_DATA_DIR": paths["profile_data_dir"],
            "MEMLOOM_GLOBAL_STORE_PATH": paths["global_store_path"],
        },
        "timeout": 60,
    }


def _yaml_scalar(value: Any) -> str:
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, int):
        return str(value)
    return json.dumps(str(value))


def _render_memloom_block(entry: dict[str, Any]) -> str:
    lines = [
        "  memloom:",
        f"    command: {_yaml_scalar(entry['command'])}",
        "    args:",
    ]
    for arg in entry["args"]:
        lines.append(f"      - {_yaml_scalar(arg)}")
    lines.append("    env:")
    for key, val in entry["env"].items():
        lines.append(f"      {key}: {_yaml_scalar(val)}")
    lines.append(f"    timeout: {_yaml_scalar(entry['timeout'])}")
    return "\n".join(lines) + "\n"


def _upsert_yaml_text_fallback(existing_text: str, entry: dict[str, Any]) -> tuple[str, bool]:
    """Pure-stdlib fallback to insert or replace ``mcp_servers.memloom``."""
    block = _render_memloom_block(entry)
    if not existing_text.strip():
        return f"mcp_servers:\n{block}", True

    lines = existing_text.splitlines(keepends=True)
    mcp_start = -1
    for idx, line in enumerate(lines):
        if re.match(r"^mcp_servers\s*:\s*(#.*)?$", line):
            mcp_start = idx
            break

    if mcp_start == -1:
        sep = "" if existing_text.endswith("\n") else "\n"
        return f"{existing_text}{sep}\nmcp_servers:\n{block}", True

    # Find the end of the top-level mcp_servers section
    mcp_end = len(lines)
    for idx in range(mcp_start + 1, len(lines)):
        line = lines[idx]
        if line.strip() == "" or line.lstrip().startswith("#"):
            continue
        if not line[0].isspace():
            mcp_end = idx
            break

    # Look for existing `  memloom:` inside mcp_servers
    memloom_start = -1
    memloom_indent = 2
    for idx in range(mcp_start + 1, mcp_end):
        m = re.match(r"^(\s+)memloom\s*:\s*(#.*)?$", lines[idx])
        if m:
            memloom_start = idx
            memloom_indent = len(m.group(1))
            break

    if memloom_start != -1:
        memloom_end = mcp_end
        for idx in range(memloom_start + 1, mcp_end):
            line = lines[idx]
            if line.strip() == "" or line.lstrip().startswith("#"):
                continue
            indent = len(line) - len(line.lstrip(" "))
            if indent <= memloom_indent:
                memloom_end = idx
                break
        old_block = "".join(lines[memloom_start:memloom_end])
        if old_block == block:
            return existing_text, False
        new_lines = lines[:memloom_start] + [block] + lines[memloom_end:]
        return "".join(new_lines), True

    # Append memloom block at the end of mcp_servers
    insert_at = mcp_end
    while insert_at > mcp_start + 1 and lines[insert_at - 1].strip() == "":
        insert_at -= 1
    new_lines = lines[:insert_at] + [block] + lines[insert_at:]
    return "".join(new_lines), True


def _atomic_write_text(target: Path, content: str) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=f".{target.name}.", suffix=".tmp", dir=str(target.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as fh:
            fh.write(content)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp_name, target)
    except Exception:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


def configure_profile_mcp(
    hermes_home: str,
    *,
    node_bin: str = "node",
    force: bool = False,
    dry_run: bool = False,
) -> dict[str, Any]:
    """Idempotently configure ``mcp_servers.memloom`` inside ``<hermes_home>/config.yaml``."""
    paths = resolve_hermes_paths(hermes_home)
    config_file = Path(paths["hermes_home"]) / "config.yaml"
    backup_file = Path(paths["hermes_home"]) / "config.yaml.memloom.bak"
    desired_entry = _build_mcp_entry(paths, node_bin)

    existing_text = config_file.read_text(encoding="utf-8") if config_file.is_file() else ""
    changed = False
    next_text = existing_text

    if yaml is not None:
        loaded = yaml.safe_load(existing_text) if existing_text.strip() else {}
        if loaded is None:
            loaded = {}
        if not isinstance(loaded, dict):
            raise ValueError(f"Expected YAML mapping in {config_file}")
        mcp_servers = loaded.get("mcp_servers")
        if mcp_servers is None:
            mcp_servers = {}
            loaded["mcp_servers"] = mcp_servers
        if not isinstance(mcp_servers, dict):
            raise ValueError(f"Expected 'mcp_servers' to be a mapping in {config_file}")
        current_entry = mcp_servers.get("memloom")
        if current_entry != desired_entry or force:
            changed = current_entry != desired_entry or force
            mcp_servers["memloom"] = desired_entry
            next_text = yaml.safe_dump(loaded, sort_keys=False, allow_unicode=True)
    else:
        next_text, text_changed = _upsert_yaml_text_fallback(existing_text, desired_entry)
        changed = text_changed or force

    if dry_run:
        return {
            "ok": True,
            "dry_run": True,
            "changed": changed,
            "profile_name": paths["profile_name"],
            "config_yaml": str(config_file),
            "entry": desired_entry,
        }

    if changed:
        config_file.parent.mkdir(parents=True, exist_ok=True)
        if config_file.is_file():
            shutil.copy2(config_file, backup_file)
        _atomic_write_text(config_file, next_text)

    return {
        "ok": True,
        "dry_run": False,
        "changed": changed,
        "profile_name": paths["profile_name"],
        "config_yaml": str(config_file),
        "backup_yaml": str(backup_file) if backup_file.is_file() else None,
        "entry": desired_entry,
    }


VALID_REASONING_EFFORTS: tuple[str, ...] = (
    "none",
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
    "ultra",
)


def _render_aux_dream_block(entry: dict[str, Any]) -> str:
    lines = ["  memloom_dream:"]
    for key in ("provider", "model", "reasoning_effort", "timeout"):
        if key in entry and entry[key] is not None:
            lines.append(f"    {key}: {_yaml_scalar(entry[key])}")
    return "\n".join(lines) + "\n"


def _upsert_aux_dream_fallback(existing_text: str, entry: dict[str, Any]) -> tuple[str, bool]:
    block = _render_aux_dream_block(entry)
    if not existing_text.strip():
        return f"auxiliary:\n{block}", True

    lines = existing_text.splitlines(keepends=True)
    aux_start = -1
    for idx, line in enumerate(lines):
        if re.match(r"^auxiliary\s*:\s*(#.*)?$", line):
            aux_start = idx
            break

    if aux_start == -1:
        sep = "" if existing_text.endswith("\n") else "\n"
        return f"{existing_text}{sep}\nauxiliary:\n{block}", True

    aux_end = len(lines)
    for idx in range(aux_start + 1, len(lines)):
        line = lines[idx]
        if line.strip() == "" or line.lstrip().startswith("#"):
            continue
        if not line[0].isspace():
            aux_end = idx
            break

    task_start = -1
    task_indent = 2
    for idx in range(aux_start + 1, aux_end):
        m = re.match(r"^(\s+)memloom_dream\s*:\s*(#.*)?$", lines[idx])
        if m:
            task_start = idx
            task_indent = len(m.group(1))
            break

    if task_start != -1:
        task_end = aux_end
        for idx in range(task_start + 1, aux_end):
            line = lines[idx]
            if line.strip() == "" or line.lstrip().startswith("#"):
                continue
            indent = len(line) - len(line.lstrip(" "))
            if indent <= task_indent:
                task_end = idx
                break
        old_block = "".join(lines[task_start:task_end])
        if old_block == block:
            return existing_text, False
        return "".join(lines[:task_start] + [block] + lines[task_end:]), True

    insert_at = aux_end
    while insert_at > aux_start + 1 and lines[insert_at - 1].strip() == "":
        insert_at -= 1
    return "".join(lines[:insert_at] + [block] + lines[insert_at:]), True


def read_dream_aux_config(hermes_home: str) -> dict[str, Any]:
    """Read current ``auxiliary.memloom_dream`` settings from ``<hermes_home>/config.yaml``."""
    paths = resolve_hermes_paths(hermes_home)
    config_file = Path(paths["hermes_home"]) / "config.yaml"
    if not config_file.is_file():
        return {}
    text = config_file.read_text(encoding="utf-8")
    if yaml is not None:
        try:
            loaded = yaml.safe_load(text) or {}
            if isinstance(loaded, dict):
                aux = loaded.get("auxiliary")
                if isinstance(aux, dict):
                    entry = aux.get("memloom_dream")
                    if isinstance(entry, dict):
                        return dict(entry)
        except Exception:
            return {}
    return {}


def sync_dream_aux_config(
    hermes_home: str,
    *,
    mode: str | None = None,
    provider: str | None = None,
    model: str | None = None,
    reasoning_effort: str | None = None,
) -> dict[str, Any]:
    """Atomically update ``auxiliary.memloom_dream`` in ``<hermes_home>/config.yaml``.

    Validates ``reasoning_effort`` against ``VALID_REASONING_EFFORTS``.
    In ``follow-session`` mode, resets ``provider``/``model`` to ``auto``/``""``
    while preserving ``reasoning_effort``.
    """
    normalized_effort: str | None = None
    if reasoning_effort is not None:
        cleaned_effort = reasoning_effort.strip().lower()
        if cleaned_effort:
            if cleaned_effort not in VALID_REASONING_EFFORTS:
                raise ValueError(
                    f"Invalid dream reasoning_effort '{reasoning_effort}'. "
                    f"Allowed values: {', '.join(VALID_REASONING_EFFORTS)}"
                )
            normalized_effort = cleaned_effort

    if mode is not None and mode not in ("follow-session", "fixed"):
        raise ValueError(f"Invalid dream mode '{mode}'. Allowed values: follow-session, fixed")

    paths = resolve_hermes_paths(hermes_home)
    config_file = Path(paths["hermes_home"]) / "config.yaml"
    existing_text = config_file.read_text(encoding="utf-8") if config_file.is_file() else ""

    existing_entry = read_dream_aux_config(paths["hermes_home"])
    entry: dict[str, Any] = dict(existing_entry)

    if mode == "follow-session":
        entry["provider"] = "auto"
        entry["model"] = ""
    elif mode == "fixed":
        if provider is not None:
            entry["provider"] = provider.strip() or "auto"
        elif "provider" not in entry:
            entry["provider"] = "auto"
        if model is not None:
            entry["model"] = model.strip()
        elif "model" not in entry:
            entry["model"] = ""
    else:
        if provider is not None:
            entry["provider"] = provider.strip() or "auto"
        if model is not None:
            entry["model"] = model.strip()

    if normalized_effort is not None:
        entry["reasoning_effort"] = normalized_effort

    entry.setdefault("timeout", 120)

    changed = False
    next_text = existing_text
    if yaml is not None:
        loaded = yaml.safe_load(existing_text) if existing_text.strip() else {}
        if loaded is None:
            loaded = {}
        if not isinstance(loaded, dict):
            raise ValueError(f"Expected YAML mapping in {config_file}")
        aux = loaded.get("auxiliary")
        if aux is None:
            aux = {}
            loaded["auxiliary"] = aux
        if not isinstance(aux, dict):
            raise ValueError(f"Expected 'auxiliary' to be a mapping in {config_file}")
        if aux.get("memloom_dream") != entry:
            aux["memloom_dream"] = entry
            next_text = yaml.safe_dump(loaded, sort_keys=False, allow_unicode=True)
            changed = True
    else:
        next_text, changed = _upsert_aux_dream_fallback(existing_text, entry)

    if changed or not config_file.is_file():
        _atomic_write_text(config_file, next_text)
        changed = True

    return {
        "ok": True,
        "changed": changed,
        "config_yaml": str(config_file),
        "auxiliary": entry,
    }


def get_profile_status(hermes_home: str | None = None) -> dict[str, Any]:
    """Return diagnostic status for a Hermes profile's memloom setup."""
    paths = resolve_hermes_paths(hermes_home)
    config_file = Path(paths["hermes_home"]) / "config.yaml"
    mcp_script = Path(paths["mcp_server_script"])
    configured = False
    data_dir_matches = False

    if config_file.is_file():
        text = config_file.read_text(encoding="utf-8")
        if yaml is not None:
            try:
                loaded = yaml.safe_load(text) or {}
                entry = (loaded.get("mcp_servers") or {}).get("memloom")
                if isinstance(entry, dict):
                    configured = True
                    env_map = entry.get("env") or {}
                    data_dir_matches = env_map.get("MEMLOOM_DATA_DIR") == paths["profile_data_dir"]
            except Exception:
                configured = False
        else:
            configured = "memloom:" in text and "MEMLOOM_DATA_DIR" in text
            data_dir_matches = paths["profile_data_dir"] in text

    return {
        "profile_name": paths["profile_name"],
        "hermes_home": paths["hermes_home"],
        "hermes_root": paths["hermes_root"],
        "profile_data_dir": paths["profile_data_dir"],
        "global_store_path": paths["global_store_path"],
        "config_yaml": str(config_file),
        "config_yaml_exists": config_file.is_file(),
        "mcp_configured": configured,
        "profile_data_dir_matches": data_dir_matches,
        "mcp_server_built": mcp_script.is_file(),
        "mcp_server_script": str(mcp_script),
    }
