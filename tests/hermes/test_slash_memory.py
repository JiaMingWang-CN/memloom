import importlib.util
import os
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest import mock

REPO_ROOT = Path(__file__).resolve().parents[2]
PLUGIN_DIR = REPO_ROOT / ".hermes-plugin"


def load_plugin_module(module_name: str, file_path: Path):
    spec = importlib.util.spec_from_file_location(module_name, str(file_path))
    if spec is None or spec.loader is None:
        raise ImportError(f"Cannot load {file_path}")
    module = importlib.util.module_from_spec(spec)
    sys.modules[module_name] = module
    spec.loader.exec_module(module)
    return module


class FakeState:
    def __init__(self) -> None:
        self._data: dict = {}

    def get(self, key: str, default=None):
        return self._data.get(key, default)

    def set(self, key: str, value) -> None:
        self._data[key] = value


class FakePluginContext:
    def __init__(self) -> None:
        self.state = FakeState()


class TestSlashMemoryCommand(unittest.TestCase):
    def test_workspace_bind_persists_per_session_and_rejects_hermes_home(self) -> None:
        cmd_mod = load_plugin_module("memloom_slash_ws", PLUGIN_DIR / "commands.py")
        ctx = FakePluginContext()

        with tempfile.TemporaryDirectory(prefix="memloom-slash-ws-") as tmp:
            hermes_home = Path(tmp) / "hermes"
            repo_dir = Path(tmp) / "repo-alpha"
            hermes_home.mkdir(parents=True, exist_ok=True)
            repo_dir.mkdir(parents=True, exist_ok=True)

            with mock.patch.dict(os.environ, {"HERMES_HOME": str(hermes_home)}, clear=False):
                # Binding HERMES_HOME itself must be rejected
                bad_out = cmd_mod.handle_slash_memory(
                    ctx, f'workspace "{hermes_home}"', session_key="tg-chat-1"
                )
                self.assertIn("invalid", bad_out.lower())

                # Binding a valid repo succeeds and is isolated by session_key
                ok_out = cmd_mod.handle_slash_memory(
                    ctx, f'workspace "{repo_dir}"', session_key="tg-chat-1"
                )
                self.assertIn(str(repo_dir), ok_out)

                show_1 = cmd_mod.handle_slash_memory(ctx, "workspace", session_key="tg-chat-1")
                self.assertIn(str(repo_dir), show_1)

                show_2 = cmd_mod.handle_slash_memory(ctx, "workspace", session_key="tg-chat-2")
                self.assertNotIn(str(repo_dir), show_2)

                # Clear binding
                clear_out = cmd_mod.handle_slash_memory(ctx, "workspace clear", session_key="tg-chat-1")
                self.assertIn("cleared", clear_out.lower())

    def test_review_delete_purge_import_dispatch_approved_by_human(self) -> None:
        cmd_mod = load_plugin_module("memloom_slash_dispatch", PLUGIN_DIR / "commands.py")
        ctx = FakePluginContext()

        with tempfile.TemporaryDirectory(prefix="memloom-slash-disp-") as tmp:
            hermes_home = Path(tmp) / "hermes"
            repo_dir = Path(tmp) / "repo-beta"
            repo_dir.mkdir(parents=True, exist_ok=True)

            with mock.patch.dict(os.environ, {"HERMES_HOME": str(hermes_home)}, clear=False):
                calls: list[tuple[str, dict]] = []

                def fake_invoke(subcommand: str, payload: dict, *, hermes_home: str, **_kw):
                    calls.append((subcommand, payload))
                    action = payload.get("action")
                    if action == "review":
                        return {"ok": True, "result": {"record": {"id": "p1", "status": "active", "title": "Edited"}}}
                    if action == "delete":
                        return {"ok": True, "result": {"id": "m1", "deleted": True}}
                    if action == "purge":
                        return {"ok": True, "result": {"deletedMemories": 3}}
                    if action == "import":
                        return {"ok": True, "result": {"imported": 2, "mode": "replace"}}
                    return {"ok": True}

                with mock.patch.object(cmd_mod, "invoke_hermes_hook", side_effect=fake_invoke):
                    out_review = cmd_mod.handle_slash_memory(
                        ctx,
                        'review accept p1 --title "Edited" --body "Clean body"',
                        cwd=str(repo_dir),
                        session_key="s1",
                    )
                    self.assertIn("p1", out_review)

                    # Delete without --confirm must be refused before invoking Node
                    out_del_no_confirm = cmd_mod.handle_slash_memory(
                        ctx, "delete m1 --rev 1", cwd=str(repo_dir), session_key="s1"
                    )
                    self.assertIn("--confirm", out_del_no_confirm)

                    out_del = cmd_mod.handle_slash_memory(
                        ctx, "delete m1 --rev 1 --confirm", cwd=str(repo_dir), session_key="s1"
                    )
                    self.assertIn("m1", out_del)

                    out_purge = cmd_mod.handle_slash_memory(
                        ctx,
                        'purge workspace --confirm-text "PURGE c:/tmp/repo"',
                        cwd=str(repo_dir),
                        session_key="s1",
                    )
                    self.assertIn("3", out_purge)

                    # Import --replace without --confirm must be refused
                    out_imp_no_confirm = cmd_mod.handle_slash_memory(
                        ctx, "import snap.json --replace", cwd=str(repo_dir), session_key="s1"
                    )
                    self.assertIn("--confirm", out_imp_no_confirm)

                    out_imp = cmd_mod.handle_slash_memory(
                        ctx,
                        "import snap.json --replace --scope workspace --confirm",
                        cwd=str(repo_dir),
                        session_key="s1",
                    )
                    self.assertIn("2", out_imp)

                self.assertEqual([c[1]["action"] for c in calls], ["review", "delete", "purge", "import"])
                for subcmd, payload in calls:
                    self.assertEqual(subcmd, "cli-cmd")
                    self.assertTrue(payload["approvedByHuman"])

    def test_config_show_and_set_dispatch_and_sync_aux(self) -> None:
        cmd_mod = load_plugin_module("memloom_slash_cfg", PLUGIN_DIR / "commands.py")
        ctx = FakePluginContext()

        with tempfile.TemporaryDirectory(prefix="memloom-slash-cfg-") as tmp:
            hermes_home = Path(tmp) / "hermes"
            repo_dir = Path(tmp) / "repo-cfg"
            hermes_home.mkdir(parents=True, exist_ok=True)
            repo_dir.mkdir(parents=True, exist_ok=True)

            calls: list[tuple[str, dict, str]] = []

            def fake_invoke(subcommand: str, payload: dict, *, hermes_home: str, **_kw):
                calls.append((subcommand, payload, hermes_home))
                op = (payload.get("args") or {}).get("op")
                if op == "show":
                    return {"ok": True, "config": {"dreamModelMode": "follow-session"}}
                return {
                    "ok": True,
                    "config": {
                        "dreamModelMode": "fixed",
                        "dreamProvider": "openai",
                        "dreamModel": "gpt-5",
                        "dreamReasoningEffort": "medium",
                    },
                }

            with mock.patch.dict(os.environ, {"HERMES_HOME": str(hermes_home)}, clear=False):
                with mock.patch.object(cmd_mod, "invoke_hermes_hook", side_effect=fake_invoke):
                    with mock.patch.object(cmd_mod, "sync_dream_aux_config") as mock_sync:
                        show_out = cmd_mod.handle_slash_memory(
                            ctx, "config show", cwd=str(repo_dir), session_key="s-cfg"
                        )
                        self.assertIn("follow-session", show_out)

                        set_out = cmd_mod.handle_slash_memory(
                            ctx,
                            "config set dreamProvider openai",
                            cwd=str(repo_dir),
                            session_key="s-cfg",
                        )
                        self.assertIn("Updated config 'dreamProvider'", set_out)
                        mock_sync.assert_called_once_with(
                            str(hermes_home),
                            mode="fixed",
                            provider="openai",
                            model="gpt-5",
                            reasoning_effort="medium",
                        )

            self.assertEqual([c[1]["args"]["op"] for c in calls], ["show", "set"])

    def test_config_set_recall_mode_and_cli_flag(self) -> None:
        cmd_mod = load_plugin_module("memloom_slash_recall_mode", PLUGIN_DIR / "commands.py")
        init_mod = load_plugin_module("memloom_init_recall_mode", PLUGIN_DIR / "__init__.py")
        ctx = FakePluginContext()

        with tempfile.TemporaryDirectory(prefix="memloom-slash-recall-") as tmp:
            hermes_home = Path(tmp) / "hermes"
            hermes_home.mkdir(parents=True, exist_ok=True)
            calls: list[dict] = []

            def fake_invoke(subcommand: str, payload: dict, *, hermes_home: str, **_kw):
                calls.append(payload)
                return {"ok": True, "config": {"recallMode": "baseline"}}

            with mock.patch.dict(os.environ, {"HERMES_HOME": str(hermes_home)}, clear=False):
                with mock.patch.object(cmd_mod, "invoke_hermes_hook", side_effect=fake_invoke):
                    out = cmd_mod.handle_slash_memory(
                        ctx,
                        "config set recallMode baseline",
                        cwd=str(hermes_home),
                        session_key="s-recall",
                    )
                    self.assertIn("Updated config 'recallMode'", out)
                    self.assertIn("baseline", out)

            self.assertEqual(calls[0]["args"]["patch"], {"recallMode": "baseline"})

            import argparse

            parser = argparse.ArgumentParser()
            init_mod._setup_cli_parser(parser)
            parsed = parser.parse_args(["config", "set", "--recall-mode", "baseline"])
            self.assertEqual(parsed.recall_mode, "baseline")

    def test_slash_memory_uses_context_profile_home_and_session_cwd(self) -> None:
        cmd_mod = load_plugin_module("memloom_slash_ctx", PLUGIN_DIR / "commands.py")
        ctx = FakePluginContext()

        with tempfile.TemporaryDirectory(prefix="memloom-slash-ctx-") as tmp:
            root = Path(tmp) / "hermes"
            launch_home = root
            bot_home = root / "profiles" / "bot-b"
            repo_dir = Path(tmp) / "repo-ctx"
            launch_home.mkdir(parents=True, exist_ok=True)
            bot_home.mkdir(parents=True, exist_ok=True)
            repo_dir.mkdir(parents=True, exist_ok=True)

            import contextvars

            session_cwd_var: contextvars.ContextVar[object] = contextvars.ContextVar("session_cwd")
            unset_sentinel = object()
            token = session_cwd_var.set(str(repo_dir))

            fake_hermes_constants = types.ModuleType("hermes_constants")
            fake_hermes_constants.get_hermes_home = lambda: str(bot_home)  # type: ignore[attr-defined]
            fake_runtime_cwd = types.ModuleType("agent.runtime_cwd")
            fake_runtime_cwd._SESSION_CWD = session_cwd_var  # type: ignore[attr-defined]
            fake_runtime_cwd._UNSET = unset_sentinel  # type: ignore[attr-defined]
            fake_agent_pkg = types.ModuleType("agent")
            fake_agent_pkg.runtime_cwd = fake_runtime_cwd  # type: ignore[attr-defined]

            captured: list[tuple[dict, str]] = []

            def fake_invoke(subcommand: str, payload: dict, *, hermes_home: str, **_kw):
                captured.append((payload, hermes_home))
                return {
                    "ok": True,
                    "workspaceKey": str(repo_dir),
                    "status": {"counts": {"active": 1, "pending": 0, "archived": 0, "episodes": 0}},
                }

            try:
                with mock.patch.dict(os.environ, {"HERMES_HOME": str(launch_home)}, clear=False):
                    with mock.patch.dict(
                        sys.modules,
                        {
                            "hermes_constants": fake_hermes_constants,
                            "agent": fake_agent_pkg,
                            "agent.runtime_cwd": fake_runtime_cwd,
                        },
                    ):
                        with mock.patch.object(cmd_mod, "invoke_hermes_hook", side_effect=fake_invoke):
                            out = cmd_mod.handle_slash_memory(ctx, "status", session_key="s-ctx")
                            self.assertIn("Profile: bot-b", out)
            finally:
                session_cwd_var.reset(token)

            self.assertEqual(len(captured), 1)
            payload, used_home = captured[0]
            self.assertEqual(used_home, str(bot_home))
            self.assertEqual(payload.get("cwd"), str(repo_dir))

    def test_slash_memory_falls_back_to_anchor_then_process_cwd(self) -> None:
        cmd_mod = load_plugin_module("memloom_slash_anchor", PLUGIN_DIR / "commands.py")
        ctx = FakePluginContext()

        with tempfile.TemporaryDirectory(prefix="memloom-slash-anchor-") as tmp:
            hermes_home = Path(tmp) / "hermes"
            repo_dir = Path(tmp) / "repo-anchor"
            anchor_ws = Path(tmp) / "repo-from-anchor"
            hermes_home.mkdir(parents=True, exist_ok=True)
            repo_dir.mkdir(parents=True, exist_ok=True)
            anchor_ws.mkdir(parents=True, exist_ok=True)

            captured: list[dict] = []

            def fake_invoke(subcommand: str, payload: dict, *, hermes_home: str, **_kw):
                captured.append(payload)
                return {
                    "ok": True,
                    "workspaceKey": payload.get("cwd"),
                    "status": {"counts": {"active": 0, "pending": 0, "archived": 0, "episodes": 0}},
                }

            with mock.patch.dict(os.environ, {"HERMES_HOME": str(hermes_home)}, clear=False):
                # 1) Session anchor written by the system prompt section wins.
                sessions_dir = hermes_home / "memloom" / "sessions"
                sessions_dir.mkdir(parents=True, exist_ok=True)
                (sessions_dir / "s-anchor.json").write_text(
                    '{"conversationId": "s-anchor", "workspaceRoot": "%s"}'
                    % str(anchor_ws).replace("\\", "\\\\"),
                    encoding="utf-8",
                )
                with mock.patch.object(cmd_mod, "invoke_hermes_hook", side_effect=fake_invoke):
                    cmd_mod.handle_slash_memory(ctx, "status", session_key="s-anchor")
                self.assertEqual(captured[-1].get("cwd"), str(anchor_ws))

                # 2) No anchor for the session: the CLI process cwd (--in chdir) is used.
                with mock.patch.object(cmd_mod, "invoke_hermes_hook", side_effect=fake_invoke):
                    with mock.patch.object(cmd_mod.os, "getcwd", return_value=str(repo_dir)):
                        cmd_mod.handle_slash_memory(ctx, "status", session_key="s-no-anchor")
                self.assertEqual(captured[-1].get("cwd"), str(repo_dir))

                # 3) A process cwd inside HERMES_HOME is not an effective workspace.
                with mock.patch.object(cmd_mod, "invoke_hermes_hook", side_effect=fake_invoke):
                    with mock.patch.object(cmd_mod.os, "getcwd", return_value=str(hermes_home)):
                        status_out = cmd_mod.handle_slash_memory(ctx, "status", session_key="s-none")
                        ws_out = cmd_mod.handle_slash_memory(ctx, "workspace", session_key="s-none")
                self.assertIsNone(captured[-1].get("cwd"))
                self.assertIn("Effective Workspace: <global + bot>", status_out)
                self.assertNotIn("global-only", status_out)
                self.assertIn("global + bot mode", ws_out)
                self.assertNotIn("global-only", ws_out)

    def test_import_user_md_purge_bot_and_dream_run_scope_bot(self) -> None:
        cmd_mod = load_plugin_module("memloom_hermes_cmd_t_v2", PLUGIN_DIR / "commands.py")
        with tempfile.TemporaryDirectory() as tmp:
            hermes_home = Path(tmp) / "profiles" / "ops"
            hermes_home.mkdir(parents=True)
            ctx = FakePluginContext()
            dream_calls: list[dict] = []
            ctx._memloom_trigger_dream = lambda **kw: (dream_calls.append(kw) or True)

            captured: list[tuple[str, dict]] = []

            def fake_invoke(subcommand: str, payload: dict, hermes_home: str | None = None) -> dict:
                captured.append((subcommand, dict(payload)))
                if payload.get("action") == "import-user-md":
                    return {"ok": True, "imported": 1, "id": "prof-1", "sourcePath": "/tmp/USER.md"}
                return {"ok": True, "result": {"deleted": 1}}

            with mock.patch.dict(os.environ, {"HERMES_HOME": str(hermes_home)}, clear=False):
                with mock.patch.object(cmd_mod, "invoke_hermes_hook", side_effect=fake_invoke):
                    out_imp = cmd_mod.handle_slash_memory(ctx, "import-user-md --path /tmp/USER.md", session_key="s-1")
                    self.assertIn("prof-1", out_imp)
                    self.assertEqual(captured[-1][1]["action"], "import-user-md")
                    self.assertEqual(captured[-1][1]["args"]["inputPath"], "/tmp/USER.md")

                    out_purge = cmd_mod.handle_slash_memory(
                        ctx, 'purge bot --confirm-text "PURGE bot:ops"', session_key="s-1"
                    )
                    self.assertIn("bot", out_purge)
                    self.assertEqual(captured[-1][1]["args"]["scope"], "bot")

                    out_dream = cmd_mod.handle_slash_memory(ctx, "dream run --scope bot", session_key="s-1")
                    self.assertIn("True", out_dream)
                    self.assertEqual(dream_calls[-1].get("scope"), "bot")

    def test_status_and_dream_status_render_health_summary(self) -> None:
        cmd_mod = load_plugin_module("memloom_slash_health", PLUGIN_DIR / "commands.py")
        ctx = FakePluginContext()
        with tempfile.TemporaryDirectory(prefix="memloom-slash-health-") as tmp:
            hermes_home = Path(tmp) / "hermes"
            hermes_home.mkdir(parents=True, exist_ok=True)
            health_payload = {
                "connection": {"code": "ok", "at": None, "count": 1},
                "capture": {"code": "ok", "at": "2026-12-19T10:00:00.000Z", "count": 1},
                "dream": {"code": "disabled", "at": None, "count": 2},
                "recall": {"code": "shown", "at": "2026-12-19T10:05:00.000Z", "count": 1},
                "backup": {"code": "bot_only", "at": None, "count": None},
                "overdue": True,
                "scopeCounts": {"active": 1, "pending": 0, "archived": 0, "episodes": 2},
                "lastSuccessAt": "2026-12-19T10:05:00.000Z",
                "sentBytes": 320,
            }

            def fake_invoke(subcommand: str, payload: dict, *, hermes_home: str, **_kw):
                if payload.get("action") == "dream-status":
                    return {"ok": True, "recentDream": None, "episodes": 2, "pending": 0, "health": health_payload}
                return {
                    "ok": True,
                    "workspaceKey": None,
                    "status": {
                        "counts": {"active": 1, "pending": 0, "archived": 0, "queuedEpisodes": 2},
                        "health": health_payload,
                    },
                }

            with mock.patch.dict(os.environ, {"HERMES_HOME": str(hermes_home)}, clear=False):
                with mock.patch.object(cmd_mod, "invoke_hermes_hook", side_effect=fake_invoke):
                    status_out = cmd_mod.handle_slash_memory(ctx, "status", session_key="s-h")
                    dream_out = cmd_mod.handle_slash_memory(ctx, "dream status", session_key="s-h")
            self.assertIn("Health:", status_out)
            self.assertIn("overdue", status_out.lower())
            self.assertIn("bot_only", status_out)
            self.assertIn("sentBytes=320", status_out)
            self.assertIn("disabled", dream_out)
            self.assertIn("overdue", dream_out.lower())


if __name__ == "__main__":
    unittest.main()
