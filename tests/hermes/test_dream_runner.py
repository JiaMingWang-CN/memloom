import importlib.util
import json
import os
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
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


class FakeLlm:
    def __init__(self, handler) -> None:
        self._handler = handler
        self.calls: list[dict] = []

    def complete_structured(self, **kwargs):
        self.calls.append(kwargs)
        return self._handler(**kwargs)


class FakePluginContext:
    def __init__(self, *, llm=None, cron_execution=None) -> None:
        self.llm = llm
        self._cron_execution = cron_execution
        self.aux_tasks: list[dict] = []
        self.hooks: list[tuple[str, object]] = []
        self.prompt_sections: list[dict] = []
        self.skills: list[tuple[str, str, str]] = []
        self.cli_commands: list[dict] = []
        self.commands: list[dict] = []

    def current_cron_execution(self):
        return self._cron_execution

    def register_auxiliary_task(self, task_id: str, **kwargs) -> None:
        self.aux_tasks.append({"task_id": task_id, **kwargs})

    def register_hook(self, event_name: str, callback) -> None:
        self.hooks.append((event_name, callback))

    def register_system_prompt_section(self, section_id, content, *, position="after_memory", max_chars=None):
        self.prompt_sections.append({"id": section_id, "content": content})

    def register_skill(self, name: str, path: str, description: str = "") -> None:
        self.skills.append((name, str(path), description))

    def register_cli_command(self, name, help, setup_fn, handler_fn, description="") -> None:
        self.cli_commands.append({"name": name, "help": help, "setup_fn": setup_fn, "handler_fn": handler_fn})

    def register_command(self, name: str, handler, description: str = "", args_hint: str = "") -> None:
        self.commands.append({"name": name, "handler": handler})


class TestHermesDreamRunner(unittest.TestCase):
    def test_sync_dream_aux_config_writes_clears_and_validates_reasoning_effort(self) -> None:
        setup_mod = load_plugin_module("memloom_setup_dream", PLUGIN_DIR / "setup.py")

        with tempfile.TemporaryDirectory(prefix="memloom-aux-cfg-") as tmp:
            hermes_home = Path(tmp) / "hermes"
            hermes_home.mkdir(parents=True, exist_ok=True)

            # Fixed mode writes explicit provider, model, reasoning_effort
            res_fixed = setup_mod.sync_dream_aux_config(
                str(hermes_home),
                mode="fixed",
                provider="anthropic",
                model="claude-sonnet-4-6",
                reasoning_effort="medium",
            )
            self.assertTrue(res_fixed["ok"])
            self.assertEqual(res_fixed["auxiliary"]["provider"], "anthropic")
            self.assertEqual(res_fixed["auxiliary"]["model"], "claude-sonnet-4-6")
            self.assertEqual(res_fixed["auxiliary"]["reasoning_effort"], "medium")

            cfg_text = (hermes_home / "config.yaml").read_text(encoding="utf-8")
            self.assertIn("memloom_dream", cfg_text)
            self.assertIn("claude-sonnet-4-6", cfg_text)
            self.assertIn("medium", cfg_text)

            # follow-session clears provider/model to auto/"" while preserving reasoning_effort
            res_follow = setup_mod.sync_dream_aux_config(
                str(hermes_home),
                mode="follow-session",
                reasoning_effort="low",
            )
            self.assertEqual(res_follow["auxiliary"]["provider"], "auto")
            self.assertEqual(res_follow["auxiliary"]["model"], "")
            self.assertEqual(res_follow["auxiliary"]["reasoning_effort"], "low")

            # Invalid reasoning_effort must raise ValueError
            with self.assertRaises(ValueError):
                setup_mod.sync_dream_aux_config(
                    str(hermes_home),
                    mode="fixed",
                    provider="openai",
                    model="gpt-5-mini",
                    reasoning_effort="turbo-invalid",
                )

    def test_run_dream_once_executes_two_phase_loop_and_syncs_config_before_llm(self) -> None:
        runner_mod = load_plugin_module("memloom_dream_runner_ok", PLUGIN_DIR / "dream_runner.py")

        llm = FakeLlm(
            lambda **_kw: SimpleNamespace(
                parsed={
                    "memories": [
                        {
                            "type": "lesson",
                            "scope": "workspace",
                            "title": "Use pnpm",
                            "body": "Prefer pnpm over npm.",
                            "sourceEpisodeIds": ["ep-1"],
                        }
                    ]
                }
            )
        )
        ctx = FakePluginContext(llm=llm)
        runner = runner_mod.HermesDreamRunner(ctx)

        with tempfile.TemporaryDirectory(prefix="memloom-dream-ok-") as tmp:
            hermes_home = Path(tmp) / "hermes"
            repo_dir = Path(tmp) / "repo"
            (hermes_home / "memloom").mkdir(parents=True, exist_ok=True)
            repo_dir.mkdir(parents=True, exist_ok=True)
            (hermes_home / "memloom" / "config.json").write_text(
                json.dumps(
                    {
                        "dreamModelMode": "fixed",
                        "dreamProvider": "openai",
                        "dreamModel": "gpt-5-mini",
                        "dreamReasoningEffort": "high",
                    }
                ),
                encoding="utf-8",
            )

            hook_calls: list[tuple[str, dict]] = []

            def fake_invoke(subcommand: str, payload: dict, *, hermes_home: str, **_kw):
                hook_calls.append((subcommand, payload))
                if subcommand == "dream-prepare":
                    return {
                        "ok": True,
                        "dreamId": "dream-1",
                        "episodeIds": ["ep-1"],
                        "systemPrompt": "SYS_PROMPT",
                        "userPrompt": "USER_PROMPT",
                        "outputSchema": {"type": "object", "properties": {"memories": {"type": "array"}}},
                    }
                if subcommand == "dream-commit":
                    return {"ok": True, "dreamId": "dream-1", "pending": len(payload["memories"])}
                return {"ok": True}

            with mock.patch.object(runner_mod, "invoke_hermes_hook", side_effect=fake_invoke):
                res = runner.run_dream_once(
                    hermes_home=str(hermes_home),
                    workspace_root=str(repo_dir),
                    trigger="auto",
                )
                self.assertTrue(res["ok"])
                self.assertEqual([c[0] for c in hook_calls], ["dream-prepare", "dream-commit"])
                self.assertEqual(len(llm.calls), 1)
                self.assertEqual(llm.calls[0]["task"], "memloom_dream")
                self.assertTrue(llm.calls[0]["json_mode"])
                self.assertEqual(llm.calls[0]["system_prompt"], "SYS_PROMPT")
                self.assertIn("json_schema", llm.calls[0])
                # Config synced into config.yaml before ctx.llm call
                cfg_yaml = (hermes_home / "config.yaml").read_text(encoding="utf-8")
                self.assertIn("gpt-5-mini", cfg_yaml)
                self.assertIn("high", cfg_yaml)

    def test_run_dream_once_calls_dream_fail_on_llm_error_or_invalid_json(self) -> None:
        runner_mod = load_plugin_module("memloom_dream_runner_fail", PLUGIN_DIR / "dream_runner.py")

        for mode in ("exception", "bad_parsed"):
            if mode == "exception":
                llm = FakeLlm(lambda **_kw: (_ for _ in ()).throw(RuntimeError("timeout")))
            else:
                llm = FakeLlm(lambda **_kw: SimpleNamespace(parsed={"not_memories": 123}))

            ctx = FakePluginContext(llm=llm)
            runner = runner_mod.HermesDreamRunner(ctx)

            with tempfile.TemporaryDirectory(prefix="memloom-dream-fail-") as tmp:
                hermes_home = Path(tmp) / "hermes"
                repo_dir = Path(tmp) / "repo"
                hermes_home.mkdir(parents=True, exist_ok=True)
                repo_dir.mkdir(parents=True, exist_ok=True)

                hook_calls: list[tuple[str, dict]] = []

                def fake_invoke(subcommand: str, payload: dict, *, hermes_home: str, **_kw):
                    hook_calls.append((subcommand, payload))
                    if subcommand == "dream-prepare":
                        return {
                            "ok": True,
                            "dreamId": "dream-err",
                            "episodeIds": ["ep-1"],
                            "systemPrompt": "SYS",
                            "userPrompt": "USR",
                            "outputSchema": {"type": "object"},
                        }
                    if subcommand == "dream-fail":
                        return {"ok": True, "dreamId": "dream-err", "releasedEpisodes": 1}
                    return {"ok": True}

                with mock.patch.object(runner_mod, "invoke_hermes_hook", side_effect=fake_invoke):
                    res = runner.run_dream_once(
                        hermes_home=str(hermes_home),
                        workspace_root=str(repo_dir),
                        trigger="auto",
                    )
                    self.assertFalse(res["ok"])
                    self.assertEqual([c[0] for c in hook_calls], ["dream-prepare", "dream-fail"])

    def test_single_flight_lock_and_session_end_guards(self) -> None:
        runner_mod = load_plugin_module("memloom_dream_runner_lock", PLUGIN_DIR / "dream_runner.py")

        started = threading.Event()
        release = threading.Event()

        def blocking_llm(**_kw):
            started.set()
            release.wait(timeout=2.0)
            return SimpleNamespace(parsed={"memories": []})

        llm = FakeLlm(blocking_llm)
        ctx = FakePluginContext(llm=llm)
        runner = runner_mod.HermesDreamRunner(ctx)

        with tempfile.TemporaryDirectory(prefix="memloom-dream-lock-") as tmp:
            hermes_home = Path(tmp) / "hermes"
            repo_dir = Path(tmp) / "repo"
            hermes_home.mkdir(parents=True, exist_ok=True)
            repo_dir.mkdir(parents=True, exist_ok=True)

            # Interrupted / failed session_end must NOT trigger
            self.assertFalse(
                runner.maybe_trigger_async(
                    hermes_home=str(hermes_home),
                    cwd=str(repo_dir),
                    session_id="s1",
                    completed=True,
                    failed=False,
                    interrupted=True,
                )
            )
            self.assertFalse(
                runner.maybe_trigger_async(
                    hermes_home=str(hermes_home),
                    cwd=str(repo_dir),
                    session_id="s1",
                    completed=True,
                    failed=True,
                    interrupted=False,
                )
            )

            def fake_invoke(subcommand: str, payload: dict, *, hermes_home: str, **_kw):
                if subcommand == "dream-check":
                    return {
                        "ok": True,
                        "shouldRun": True,
                        "scope": {"kind": "workspace", "key": "k", "root": str(repo_dir)},
                        "dreamConfig": {"dreamMaxTokens": 4096},
                    }
                if subcommand == "dream-prepare":
                    return {
                        "ok": True,
                        "dreamId": "d-lock",
                        "episodeIds": ["ep-1"],
                        "systemPrompt": "S",
                        "userPrompt": "U",
                        "outputSchema": {"type": "object"},
                    }
                return {"ok": True}

            with mock.patch.object(runner_mod, "invoke_hermes_hook", side_effect=fake_invoke):
                first = runner.maybe_trigger_async(
                    hermes_home=str(hermes_home),
                    cwd=str(repo_dir),
                    session_id="s1",
                    completed=True,
                    failed=False,
                    interrupted=False,
                )
                self.assertTrue(first)
                self.assertTrue(started.wait(timeout=2.0))

                # Second concurrent trigger for same (hermes_home, workspace) must be rejected immediately
                second = runner.maybe_trigger_async(
                    hermes_home=str(hermes_home),
                    cwd=str(repo_dir),
                    session_id="s2",
                    completed=True,
                    failed=False,
                    interrupted=False,
                )
                self.assertFalse(second)
                release.set()
                time.sleep(0.05)
                self.assertEqual(len(llm.calls), 1)

    def test_dream_worker_inherits_contextvars_from_triggering_thread(self) -> None:
        """The background dream thread must run under the caller's contextvars.

        The multiplexed gateway binds the per-turn profile home as a contextvar; a plain
        ``threading.Thread`` starts with an empty context, which made ctx.llm resolve the
        launch profile's registry and deny the memloom_dream auxiliary task. This test pins
        the copied-context behaviour through a probe contextvar.
        """
        import contextvars

        runner_mod = load_plugin_module("memloom_dream_runner_ctx", PLUGIN_DIR / "dream_runner.py")

        probe_var: contextvars.ContextVar[str] = contextvars.ContextVar(
            "memloom_probe_scope", default="unset"
        )
        seen: list[str] = []
        done = threading.Event()

        def llm_handler(**_kw):
            seen.append(probe_var.get())
            done.set()
            return SimpleNamespace(parsed={"memories": []})

        llm = FakeLlm(llm_handler)
        ctx = FakePluginContext(llm=llm)
        runner = runner_mod.HermesDreamRunner(ctx)

        with tempfile.TemporaryDirectory(prefix="memloom-dream-ctx-") as tmp:
            hermes_home = Path(tmp) / "hermes"
            repo_dir = Path(tmp) / "repo"
            hermes_home.mkdir(parents=True, exist_ok=True)
            repo_dir.mkdir(parents=True, exist_ok=True)

            def fake_invoke(subcommand: str, payload: dict, *, hermes_home: str, **_kw):
                if subcommand == "dream-check":
                    return {
                        "ok": True,
                        "shouldRun": True,
                        "scope": {"kind": "workspace", "key": "k", "root": str(repo_dir)},
                        "dreamConfig": {"dreamMaxTokens": 4096},
                    }
                if subcommand == "dream-prepare":
                    return {
                        "ok": True,
                        "dreamId": "d-ctx",
                        "episodeIds": ["ep-1"],
                        "systemPrompt": "S",
                        "userPrompt": "U",
                        "outputSchema": {"type": "object"},
                    }
                return {"ok": True}

            token = probe_var.set("profile-scope")
            try:
                with mock.patch.object(runner_mod, "invoke_hermes_hook", side_effect=fake_invoke):
                    self.assertTrue(
                        runner.maybe_trigger_async(
                            hermes_home=str(hermes_home),
                            cwd=str(repo_dir),
                            session_id="s-ctx",
                            completed=True,
                            failed=False,
                            interrupted=False,
                        )
                    )
                    self.assertTrue(done.wait(timeout=2.0))
            finally:
                probe_var.reset(token)

        self.assertEqual(seen, ["profile-scope"])

    def test_on_session_end_falls_back_to_session_anchor_when_cwd_absent(self) -> None:
        runner_mod = load_plugin_module("memloom_dream_runner_anchor", PLUGIN_DIR / "dream_runner.py")

        ctx = FakePluginContext()
        ctx.state = {}
        runner = runner_mod.HermesDreamRunner(ctx)
        on_session_end = runner.build_on_session_end_hook()

        with tempfile.TemporaryDirectory(prefix="memloom-dream-anchor-") as tmp:
            hermes_home = Path(tmp) / "hermes"
            repo_dir = Path(tmp) / "anchor-repo"
            bound_dir = Path(tmp) / "bound-repo"
            sessions_dir = hermes_home / "memloom" / "sessions"
            sessions_dir.mkdir(parents=True, exist_ok=True)
            repo_dir.mkdir(parents=True, exist_ok=True)
            bound_dir.mkdir(parents=True, exist_ok=True)

            # Valid anchor written by render-system-prompt
            (sessions_dir / "sess-anchor-1.json").write_text(
                json.dumps(
                    {
                        "conversationId": "sess-anchor-1",
                        "workspaceRoot": str(repo_dir),
                        "scopeKey": str(repo_dir),
                        "indexSources": [],
                        "captureTurn": 1,
                        "updatedAt": "2026-12-16T00:00:00.000Z",
                    }
                ),
                encoding="utf-8",
            )
            # Corrupt anchor file must degrade silently
            (sessions_dir / "sess-corrupt.json").write_text("{not valid json", encoding="utf-8")

            with mock.patch.dict(os.environ, {"HERMES_HOME": str(hermes_home)}, clear=False):
                with mock.patch.object(runner, "maybe_trigger_async", return_value=True) as mock_trigger:
                    # 1. Missing cwd + valid anchor -> passes anchor workspaceRoot
                    on_session_end(
                        session_id="sess-anchor-1",
                        completed=True,
                        failed=False,
                        interrupted=False,
                    )
                    self.assertEqual(mock_trigger.call_count, 1)
                    self.assertEqual(mock_trigger.call_args.kwargs["cwd"], str(repo_dir))
                    self.assertEqual(mock_trigger.call_args.kwargs["session_id"], "sess-anchor-1")

                    # 2. Corrupt anchor JSON -> degrades silently to cwd=None
                    mock_trigger.reset_mock()
                    on_session_end(
                        session_id="sess-corrupt",
                        completed=True,
                        failed=False,
                        interrupted=False,
                    )
                    self.assertEqual(mock_trigger.call_count, 1)
                    self.assertIsNone(mock_trigger.call_args.kwargs["cwd"])

                    # 3. Missing session_id -> does not read anchor, passes cwd=None
                    mock_trigger.reset_mock()
                    on_session_end(
                        completed=True,
                        failed=False,
                        interrupted=False,
                    )
                    self.assertEqual(mock_trigger.call_count, 1)
                    self.assertIsNone(mock_trigger.call_args.kwargs["cwd"])
                    self.assertEqual(mock_trigger.call_args.kwargs["session_id"], "")

                    # 4. Explicit /memloom workspace binding takes precedence over anchor
                    mock_trigger.reset_mock()
                    ctx.state[runner_mod.WORKSPACE_BINDINGS_STATE_KEY] = {
                        "sess-anchor-1": str(bound_dir),
                    }
                    on_session_end(
                        session_id="sess-anchor-1",
                        completed=True,
                        failed=False,
                        interrupted=False,
                    )
                    self.assertEqual(mock_trigger.call_count, 1)
                    self.assertEqual(mock_trigger.call_args.kwargs["cwd"], str(bound_dir))

    def test_register_wires_auxiliary_task_and_on_session_end(self) -> None:
        plugin_mod = load_plugin_module("memloom_hermes_plugin_t6", PLUGIN_DIR / "__init__.py")
        ctx = FakePluginContext()
        plugin_mod.register(ctx)

        self.assertTrue(any(t["task_id"] == "memloom_dream" for t in ctx.aux_tasks))
        self.assertTrue(any(ev == "on_session_end" for ev, _ in ctx.hooks))

    def test_dream_runner_registers_atexit_once_and_drains_active_threads(self) -> None:
        runner_mod = load_plugin_module("memloom_dream_runner_atexit", PLUGIN_DIR / "dream_runner.py")
        llm = FakeLlm(lambda **_kw: SimpleNamespace(parsed={"memories": []}))
        ctx = FakePluginContext(llm=llm)
        runner = runner_mod.HermesDreamRunner(ctx)

        with tempfile.TemporaryDirectory(prefix="memloom-dream-atexit-") as tmp:
            hermes_home = Path(tmp) / "hermes"
            repo1 = Path(tmp) / "repo-1"
            repo2 = Path(tmp) / "repo-2"
            hermes_home.mkdir(parents=True, exist_ok=True)
            repo1.mkdir(parents=True, exist_ok=True)
            repo2.mkdir(parents=True, exist_ok=True)

            def fake_invoke(subcommand: str, payload: dict, *, hermes_home: str, **_kw):
                if subcommand == "dream-check":
                    return {
                        "ok": True,
                        "shouldRun": True,
                        "scope": {"kind": "workspace", "key": payload["cwd"], "root": payload["cwd"]},
                        "dreamConfig": {"dreamMaxTokens": 4096},
                    }
                if subcommand == "dream-prepare":
                    return {"ok": True, "dreamId": "d-1", "episodeIds": []}
                return {"ok": True}

            with mock.patch.object(runner_mod, "invoke_hermes_hook", side_effect=fake_invoke):
                with mock.patch.object(runner_mod.atexit, "register") as mock_atexit:
                    self.assertTrue(
                        runner.maybe_trigger_async(
                            hermes_home=str(hermes_home),
                            cwd=str(repo1),
                            session_id="s-1",
                            completed=True,
                            failed=False,
                            interrupted=False,
                        )
                    )
                    self.assertTrue(
                        runner.maybe_trigger_async(
                            hermes_home=str(hermes_home),
                            cwd=str(repo2),
                            session_id="s-2",
                            completed=True,
                            failed=False,
                            interrupted=False,
                        )
                    )
                    self.assertEqual(mock_atexit.call_count, 1)

            deadline = time.monotonic() + 2.0
            while runner_mod._ACTIVE_DREAM_THREADS and time.monotonic() < deadline:
                time.sleep(0.01)
            self.assertEqual(len(runner_mod._ACTIVE_DREAM_THREADS), 0)

    def test_maybe_trigger_async_supports_bot_scope_without_workspace_and_explicit_scope(self) -> None:
        runner_mod = load_plugin_module("memloom_hermes_dream_t_bot", PLUGIN_DIR / "dream_runner.py")
        with tempfile.TemporaryDirectory() as tmp:
            hermes_home = Path(tmp) / "profiles" / "ops"
            hermes_home.mkdir(parents=True)
            llm = FakeLlm(lambda **kw: {"parsed": {"memories": []}})
            ctx = FakePluginContext(llm=llm)
            runner = runner_mod.HermesDreamRunner(ctx)

            seen_payloads: list[tuple[str, dict]] = []

            def fake_invoke(subcommand: str, payload: dict, hermes_home: str | None = None) -> dict:
                seen_payloads.append((subcommand, dict(payload)))
                if subcommand == "dream-check":
                    return {"ok": True, "shouldRun": True, "scope": {"kind": "bot", "key": "ops"}}
                if subcommand == "dream-prepare":
                    return {
                        "ok": True,
                        "dreamId": "dream-bot-1",
                        "episodeIds": [],
                        "systemPrompt": "sys",
                        "userPrompt": "usr",
                        "outputSchema": {"type": "object"},
                    }
                return {"ok": True}

            with mock.patch.object(runner_mod, "invoke_hermes_hook", side_effect=fake_invoke):
                triggered = runner.maybe_trigger_async(
                    hermes_home=str(hermes_home),
                    cwd=None,
                    session_id="s-chat",
                    completed=True,
                    failed=False,
                    interrupted=False,
                    scope="bot",
                )
                self.assertTrue(triggered)
                deadline = time.monotonic() + 2.0
                while runner_mod._ACTIVE_DREAM_THREADS and time.monotonic() < deadline:
                    time.sleep(0.01)

            check_calls = [p for cmd, p in seen_payloads if cmd == "dream-check"]
            prep_calls = [p for cmd, p in seen_payloads if cmd == "dream-prepare"]
            self.assertEqual(len(check_calls), 1)
            self.assertEqual(check_calls[0].get("scope"), "bot")
            self.assertEqual(len(prep_calls), 1)
            self.assertEqual(prep_calls[0].get("scope"), "bot")

    def test_run_dream_once_short_circuits_no_candidates_before_dream_id(self) -> None:
        runner_mod = load_plugin_module("memloom_dream_runner_nocand", PLUGIN_DIR / "dream_runner.py")
        llm = FakeLlm(lambda **_kw: SimpleNamespace(parsed={"memories": []}))
        ctx = FakePluginContext(llm=llm)
        runner = runner_mod.HermesDreamRunner(ctx)

        with tempfile.TemporaryDirectory(prefix="memloom-dream-nocand-") as tmp:
            hermes_home = Path(tmp) / "hermes"
            repo_dir = Path(tmp) / "repo"
            hermes_home.mkdir(parents=True, exist_ok=True)
            repo_dir.mkdir(parents=True, exist_ok=True)

            for reason in ("no_candidates", "already_running"):
                hook_calls: list[tuple[str, dict]] = []

                def fake_invoke(subcommand: str, payload: dict, *, hermes_home: str, **_kw):
                    hook_calls.append((subcommand, payload))
                    if subcommand == "dream-prepare":
                        return {"ok": True, "reason": reason}
                    return {"ok": True}

                with mock.patch.object(runner_mod, "invoke_hermes_hook", side_effect=fake_invoke):
                    res = runner.run_dream_once(
                        hermes_home=str(hermes_home),
                        workspace_root=str(repo_dir),
                        trigger="auto",
                    )
                self.assertTrue(res["ok"])
                self.assertTrue(res["empty"])
                self.assertEqual(res["reason"], reason)
                self.assertEqual([c[0] for c in hook_calls], ["dream-prepare"])
                self.assertEqual(len(llm.calls), 0)

    def test_run_dream_once_forwards_optional_summary_without_extra_llm_call(self) -> None:
        runner_mod = load_plugin_module("memloom_dream_runner_summary", PLUGIN_DIR / "dream_runner.py")
        llm = FakeLlm(
            lambda **_kw: SimpleNamespace(
                parsed={
                    "memories": [
                        {
                            "type": "lesson",
                            "title": "Keep timeout safe",
                            "body": "Always keep API timeout >= 30s.",
                            "summary": "Always keep API timeout >= 30s.",
                            "confidence": 0.9,
                            "importance": 0.8,
                            "sourceEpisodeIds": ["ep-1"],
                        },
                        {
                            "type": "lesson",
                            "title": "Missing summary",
                            "body": "Run tests before commit.",
                            "confidence": 0.9,
                            "importance": 0.7,
                            "sourceEpisodeIds": ["ep-1"],
                        },
                    ]
                }
            )
        )
        ctx = FakePluginContext(llm=llm)
        runner = runner_mod.HermesDreamRunner(ctx)

        with tempfile.TemporaryDirectory(prefix="memloom-dream-summary-") as tmp:
            hermes_home = Path(tmp) / "hermes"
            repo_dir = Path(tmp) / "repo"
            hermes_home.mkdir(parents=True, exist_ok=True)
            repo_dir.mkdir(parents=True, exist_ok=True)
            seen_commits: list[dict] = []

            def fake_invoke(subcommand: str, payload: dict, *, hermes_home: str, **_kw):
                if subcommand == "dream-prepare":
                    return {
                        "ok": True,
                        "dreamId": "dream-sum-1",
                        "episodeIds": ["ep-1"],
                        "systemPrompt": "sys",
                        "userPrompt": "usr",
                        "outputSchema": {"type": "object"},
                    }
                if subcommand == "dream-commit":
                    seen_commits.append(payload)
                    return {"ok": True, "createdIds": ["m1", "m2"]}
                return {"ok": True}

            with mock.patch.object(runner_mod, "invoke_hermes_hook", side_effect=fake_invoke):
                res = runner.run_dream_once(
                    hermes_home=str(hermes_home),
                    workspace_root=str(repo_dir),
                    trigger="auto",
                )
            self.assertTrue(res["ok"])
            self.assertEqual(len(llm.calls), 1)
            self.assertEqual(len(seen_commits), 1)
            mems = seen_commits[0]["memories"]
            self.assertEqual(mems[0].get("summary"), "Always keep API timeout >= 30s.")
            self.assertNotIn("summary", mems[1])

    def test_background_summary_never_dispatches_without_verified_consent(self) -> None:
        runner_mod = load_plugin_module("memloom_dream_runner_no_consent", PLUGIN_DIR / "dream_runner.py")
        llm = FakeLlm(
            lambda **_kw: SimpleNamespace(
                parsed={
                    "memories": [
                        {
                            "type": "lesson",
                            "title": "No extra summary call",
                            "body": "Keep local extraction when consent is absent.",
                            "confidence": 0.9,
                            "importance": 0.8,
                            "sourceEpisodeIds": ["ep-1"],
                        }
                    ]
                }
            )
        )
        ctx = FakePluginContext(llm=llm)
        runner = runner_mod.HermesDreamRunner(ctx)

        with tempfile.TemporaryDirectory(prefix="memloom-dream-noconsent-") as tmp:
            hermes_home = Path(tmp) / "hermes"
            repo_dir = Path(tmp) / "repo"
            hermes_home.mkdir(parents=True, exist_ok=True)
            repo_dir.mkdir(parents=True, exist_ok=True)

            def fake_invoke(subcommand: str, payload: dict, *, hermes_home: str, **_kw):
                if subcommand == "dream-prepare":
                    return {
                        "ok": True,
                        "dreamId": "dream-nc-1",
                        "episodeIds": ["ep-1"],
                        "systemPrompt": "sys",
                        "userPrompt": "usr",
                        "outputSchema": {"type": "object"},
                    }
                if subcommand == "dream-commit":
                    return {"ok": True, "createdIds": ["m1"]}
                return {"ok": True}

            with mock.patch.object(runner_mod, "invoke_hermes_hook", side_effect=fake_invoke):
                res = runner.run_dream_once(
                    hermes_home=str(hermes_home),
                    workspace_root=str(repo_dir),
                    trigger="auto",
                )
            self.assertTrue(res["ok"])
            self.assertEqual(len(llm.calls), 1)


if __name__ == "__main__":
    unittest.main()
