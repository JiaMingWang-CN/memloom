import importlib.util
import os
import sys
import tempfile
import threading
import time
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


class FakePluginContext:
    def __init__(self, *, cron_execution=None) -> None:
        self._cron_execution = cron_execution
        self.hooks: list[tuple[str, object]] = []
        self.prompt_sections: list[dict] = []
        self.skills: list[tuple[str, str, str]] = []
        self.cli_commands: list[dict] = []
        self.commands: list[dict] = []

    def current_cron_execution(self):
        return self._cron_execution

    def register_hook(self, event_name: str, callback) -> None:
        self.hooks.append((event_name, callback))

    def register_system_prompt_section(self, section_id, content, *, position="after_memory", max_chars=None):
        self.prompt_sections.append({"id": section_id, "content": content})

    def register_skill(self, name: str, path: str, description: str = "") -> None:
        self.skills.append((name, str(path), description))

    def register_cli_command(self, name, help, setup_fn, handler_fn, description="") -> None:
        self.cli_commands.append({"name": name, "help": help})

    def register_command(self, name: str, handler, description: str = "", args_hint: str = "") -> None:
        self.commands.append({"name": name, "handler": handler})


class TestHermesHooksCapture(unittest.TestCase):
    def test_post_llm_hook_runs_async_filters_memloom_tools_and_strips_raw_blobs(self) -> None:
        hooks_mod = load_plugin_module("memloom_hooks_cap_async", PLUGIN_DIR / "hooks.py")
        ctx = FakePluginContext()
        post_llm = hooks_mod.build_post_llm_hook(ctx)

        with tempfile.TemporaryDirectory(prefix="memloom-cap-async-") as tmp:
            hermes_home = Path(tmp) / "hermes"
            repo_dir = Path(tmp) / "repo-cap"
            repo_dir.mkdir(parents=True, exist_ok=True)

            captured: list[tuple[str, dict]] = []
            done_event = threading.Event()

            def slow_invoke(subcommand: str, payload: dict, *, hermes_home: str, **_kw):
                time.sleep(0.15)
                captured.append((subcommand, payload))
                done_event.set()
                return {"ok": True, "skipped": False, "episodesWritten": 1}

            history = [
                {"role": "user", "content": "Update auth middleware"},
                {
                    "role": "assistant",
                    "content": "Done updating src/auth.ts",
                    "thinking": "SECRET_INTERNAL_THINKING_MUST_NOT_LEAK",
                    "tool_calls": [
                        {
                            "id": "tc-1",
                            "function": {
                                "name": "mcp__memloom__memory_search",
                                "arguments": '{"query": "auth"}',
                            },
                        },
                        {
                            "id": "tc-2",
                            "function": {
                                "name": "edit_file",
                                "arguments": '{"path": "src/auth.ts", "content": "RAW_HUGE_PAYLOAD_12345"}',
                            },
                        },
                    ],
                },
                {
                    "role": "tool",
                    "tool_call_id": "tc-1",
                    "name": "mcp__memloom__memory_search",
                    "content": "memory search output",
                },
                {
                    "role": "tool",
                    "tool_call_id": "tc-2",
                    "name": "edit_file",
                    "content": "RAW_TOOL_STDOUT_SHOULD_NOT_BE_STORED",
                },
            ]

            with mock.patch.dict(os.environ, {"HERMES_HOME": str(hermes_home)}, clear=False):
                with mock.patch.object(hooks_mod, "invoke_hermes_hook", side_effect=slow_invoke):
                    t0 = time.monotonic()
                    ret = post_llm(
                        session_id="sess-async-1",
                        turn_id="turn-42",
                        cwd=str(repo_dir),
                        user_message="Update auth middleware",
                        assistant_response="Done updating src/auth.ts",
                        conversation_history=history,
                    )
                    elapsed = time.monotonic() - t0
                    self.assertIsNone(ret)
                    # Must return immediately without blocking on slow_invoke (0.15s)
                    self.assertLess(elapsed, 0.1)

                    self.assertTrue(done_event.wait(timeout=2.0), "background capture thread did not complete")
                    self.assertEqual(len(captured), 1)
                    subcmd, payload = captured[0]
                    self.assertEqual(subcmd, "capture-turn")
                    self.assertEqual(payload["sessionId"], "sess-async-1")
                    self.assertEqual(payload["turnId"], "turn-42")

                    tool_events = payload.get("toolEvents") or []
                    tool_names = [e["toolName"] for e in tool_events]
                    self.assertNotIn("mcp__memloom__memory_search", tool_names)
                    self.assertIn("edit_file", tool_names)
                    self.assertEqual(tool_events[0].get("touchedFiles"), ["src/auth.ts"])

                    serialized = str(payload)
                    self.assertNotIn("SECRET_INTERNAL_THINKING_MUST_NOT_LEAK", serialized)
                    self.assertNotIn("RAW_HUGE_PAYLOAD_12345", serialized)
                    self.assertNotIn("RAW_TOOL_STDOUT_SHOULD_NOT_BE_STORED", serialized)

    def test_post_llm_hook_skips_subagents_and_cron_with_zero_node_invocations(self) -> None:
        hooks_mod = load_plugin_module("memloom_hooks_cap_skip", PLUGIN_DIR / "hooks.py")

        with tempfile.TemporaryDirectory(prefix="memloom-cap-skip-") as tmp:
            repo_dir = Path(tmp) / "repo"
            repo_dir.mkdir(parents=True, exist_ok=True)
            with mock.patch.dict(os.environ, {"HERMES_HOME": tmp}, clear=False):
                ctx = FakePluginContext()
                post_llm = hooks_mod.build_post_llm_hook(ctx)
                with mock.patch.object(hooks_mod, "invoke_hermes_hook") as mock_invoke:
                    post_llm(
                        session_id="sub-1",
                        parent_session_id="parent-1",
                        turn_id="t1",
                        cwd=str(repo_dir),
                        user_message="subagent prompt",
                        assistant_response="subagent reply",
                    )
                    time.sleep(0.05)
                    mock_invoke.assert_not_called()

                cron_ctx = FakePluginContext(cron_execution={"job_id": "nightly"})
                cron_post_llm = hooks_mod.build_post_llm_hook(cron_ctx)
                with mock.patch.object(hooks_mod, "invoke_hermes_hook") as mock_invoke:
                    cron_post_llm(
                        session_id="cron-1",
                        turn_id="t2",
                        cwd=str(repo_dir),
                        user_message="cron prompt",
                        assistant_response="cron reply",
                    )
                    time.sleep(0.05)
                    mock_invoke.assert_not_called()

    def test_post_llm_hook_dispatches_capture_turn_when_cwd_is_absent(self) -> None:
        hooks_mod = load_plugin_module("memloom_hooks_cap_nocwd", PLUGIN_DIR / "hooks.py")
        ctx = FakePluginContext()
        post_llm = hooks_mod.build_post_llm_hook(ctx)

        with tempfile.TemporaryDirectory(prefix="memloom-cap-nocwd-") as tmp:
            hermes_home = Path(tmp) / "hermes"
            captured: list[tuple[str, dict]] = []
            done_event = threading.Event()

            def fake_invoke(subcommand: str, payload: dict, *, hermes_home: str, **_kw):
                captured.append((subcommand, payload))
                done_event.set()
                return {"ok": True, "skipped": False, "episodesWritten": 1}

            with mock.patch.dict(os.environ, {"HERMES_HOME": str(hermes_home)}, clear=False):
                with mock.patch.object(hooks_mod, "invoke_hermes_hook", side_effect=fake_invoke):
                    ret = post_llm(
                        session_id="sess-no-cwd",
                        turn_id="turn-9",
                        user_message="Update README",
                        assistant_response="Updated README.",
                    )
                    self.assertIsNone(ret)
                    self.assertTrue(done_event.wait(timeout=2.0), "capture-turn was not dispatched when cwd absent")
                    self.assertEqual(len(captured), 1)
                    subcmd, payload = captured[0]
                    self.assertEqual(subcmd, "capture-turn")
                    self.assertEqual(payload["sessionId"], "sess-no-cwd")
                    self.assertNotIn("workspaceRoot", payload)

    def test_register_wires_post_llm_call_hook(self) -> None:
        plugin_mod = load_plugin_module("memloom_hermes_plugin_t5", PLUGIN_DIR / "__init__.py")
        ctx = FakePluginContext()
        plugin_mod.register(ctx)
        hook_names = [event for event, _cb in ctx.hooks]
        self.assertIn("post_llm_call", hook_names)

    def test_post_llm_hook_registers_atexit_once_and_drains_active_threads(self) -> None:
        hooks_mod = load_plugin_module("memloom_hooks_cap_atexit", PLUGIN_DIR / "hooks.py")
        ctx = FakePluginContext()
        post_llm = hooks_mod.build_post_llm_hook(ctx)

        with tempfile.TemporaryDirectory(prefix="memloom-cap-atexit-") as tmp:
            hermes_home = Path(tmp) / "hermes"
            repo_dir = Path(tmp) / "repo-atexit"
            repo_dir.mkdir(parents=True, exist_ok=True)

            def fast_invoke(subcommand: str, payload: dict, *, hermes_home: str, **_kw):
                return {"ok": True}

            with mock.patch.dict(os.environ, {"HERMES_HOME": str(hermes_home)}, clear=False):
                with mock.patch.object(hooks_mod, "invoke_hermes_hook", side_effect=fast_invoke):
                    with mock.patch.object(hooks_mod.atexit, "register") as mock_atexit:
                        for idx in range(3):
                            post_llm(
                                session_id=f"sess-atexit-{idx}",
                                turn_id=f"t-{idx}",
                                cwd=str(repo_dir),
                                user_message="msg",
                                assistant_response="resp",
                            )
                        self.assertEqual(mock_atexit.call_count, 1)

            deadline = time.monotonic() + 2.0
            while hooks_mod._ACTIVE_CAPTURE_THREADS and time.monotonic() < deadline:
                time.sleep(0.01)
            self.assertEqual(len(hooks_mod._ACTIVE_CAPTURE_THREADS), 0)


    def test_delayed_capture_still_counts_in_same_successful_turn(self) -> None:
        """延迟捕获仍应计入同一成功轮"""
        hooks_mod = load_plugin_module("memloom_hooks_t4_coord", PLUGIN_DIR / "hooks.py")
        runner_mod = load_plugin_module("memloom_dream_t4_coord", PLUGIN_DIR / "dream_runner.py")

        ctx = FakePluginContext()
        hooks_mod.attach_turn_coordinator(ctx, hooks_mod.TurnCoordinator(wait_timeout_sec=1.0))
        post_llm = hooks_mod.build_post_llm_hook(ctx)
        runner = runner_mod.HermesDreamRunner(ctx)
        on_session_end = runner.build_on_session_end_hook()

        # 1. resolve_turn_identity contract (no timestamp fallback; task_id alone rejected)
        self.assertEqual(hooks_mod.resolve_turn_identity({"turn_id": "turn-abc"}), "turn-abc")
        self.assertEqual(hooks_mod.resolve_turn_identity({"turnId": "turn-def"}), "turn-def")
        self.assertEqual(hooks_mod.resolve_turn_identity({"message_id": "msg-1"}), "msg:msg-1")
        self.assertEqual(hooks_mod.resolve_turn_identity({"source_seq": 7}), "seq:7")
        self.assertIsNone(hooks_mod.resolve_turn_identity({"task_id": "task-only", "user_message": "hi"}))
        self.assertIsNone(hooks_mod.resolve_turn_identity({}))

        with tempfile.TemporaryDirectory(prefix="memloom-t4-coord-") as tmp:
            profile_a = Path(tmp) / "profiles" / "alpha"
            profile_b = Path(tmp) / "profiles" / "beta"
            repo_dir = Path(tmp) / "repo"
            profile_a.mkdir(parents=True, exist_ok=True)
            profile_b.mkdir(parents=True, exist_ok=True)
            repo_dir.mkdir(parents=True, exist_ok=True)

            eligible_counts: list[int] = []
            interrupted_runs = 0
            capture_gate = threading.Event()
            capture_count = 0
            count_lock = threading.Lock()
            triggered_turns: list[tuple[str, str]] = []

            def fake_capture(subcommand: str, payload: dict, *, hermes_home: str, **_kw):
                nonlocal capture_count
                if subcommand == "capture-turn":
                    capture_gate.wait(timeout=1.0)
                    with count_lock:
                        capture_count += 1
                    return {"ok": True, "skipped": False, "episodesWritten": 1, "pendingEpisodesCount": 3}
                return {"ok": True}

            def fake_trigger(**kwargs):
                nonlocal interrupted_runs
                if kwargs.get("interrupted") or kwargs.get("failed"):
                    interrupted_runs += 1
                    return False
                eligible_counts.append(capture_count)
                triggered_turns.append((kwargs["hermes_home"], kwargs["session_id"]))
                return True

            with mock.patch.object(hooks_mod, "invoke_hermes_hook", side_effect=fake_capture):
                with mock.patch.object(runner, "maybe_trigger_async", side_effect=fake_trigger):
                    # Missing turn identity skips capture and records missing_reason
                    post_llm(
                        hermes_home=str(profile_a),
                        session_id="sess-missing-tid",
                        task_id="task-only",
                        cwd=str(repo_dir),
                        user_message="same text",
                        assistant_response="reply",
                    )
                    missing_reason = getattr(ctx, "_memloom_last_capture_skip_reason", None)
                    self.assertEqual(missing_reason, "missing_turn_identity")

                    # Normal order with delayed capture + duplicate end event
                    # Launch 3 captures (simulate 3rd turn completing slowly right as on_session_end arrives)
                    capture_gate.set()
                    for idx in (1, 2):
                        post_llm(
                            hermes_home=str(profile_a),
                            session_id="sess-a",
                            conversation_id="shared-conv",
                            task_id=f"task-{idx}",
                            turn_id=f"t-{idx}",
                            cwd=str(repo_dir),
                            user_message=f"q{idx}",
                            assistant_response=f"a{idx}",
                        )
                    deadline = time.monotonic() + 2.0
                    while capture_count < 2 and time.monotonic() < deadline:
                        time.sleep(0.01)

                    capture_gate.clear()
                    post_llm(
                        hermes_home=str(profile_a),
                        session_id="sess-a",
                        conversation_id="shared-conv",
                        task_id="task-3",
                        turn_id="t-3",
                        cwd=str(repo_dir),
                        user_message="q3",
                        assistant_response="a3",
                    )

                    def release_soon():
                        time.sleep(0.08)
                        capture_gate.set()

                    threading.Thread(target=release_soon, daemon=True).start()
                    on_session_end(
                        hermes_home=str(profile_a),
                        session_id="sess-a",
                        conversation_id="shared-conv",
                        task_id="task-3",
                        turn_id="t-3",
                        cwd=str(repo_dir),
                        completed=True,
                        failed=False,
                        interrupted=False,
                    )
                    # Duplicate end for same (profile, session_id, turn_id) must NOT re-trigger
                    on_session_end(
                        hermes_home=str(profile_a),
                        session_id="sess-a",
                        conversation_id="shared-conv",
                        task_id="task-3",
                        turn_id="t-3",
                        cwd=str(repo_dir),
                        completed=True,
                        failed=False,
                        interrupted=False,
                    )

                    self.assertEqual(eligible_counts, [3])

                    # Reversed order: on_session_end BEFORE post_llm_call on another physical session
                    # sharing the SAME parent conversation_id
                    on_session_end(
                        hermes_home=str(profile_a),
                        session_id="sess-child-phys",
                        conversation_id="shared-conv",
                        task_id="task-rev",
                        turn_id="t-rev",
                        cwd=str(repo_dir),
                        completed=True,
                        failed=False,
                        interrupted=False,
                    )
                    self.assertEqual(len(triggered_turns), 1)
                    post_llm(
                        hermes_home=str(profile_a),
                        session_id="sess-child-phys",
                        conversation_id="shared-conv",
                        task_id="task-rev",
                        turn_id="t-rev",
                        cwd=str(repo_dir),
                        user_message="rev q",
                        assistant_response="rev a",
                    )
                    deadline = time.monotonic() + 2.0
                    while len(triggered_turns) < 2 and time.monotonic() < deadline:
                        time.sleep(0.01)
                    self.assertEqual(len(triggered_turns), 2)
                    self.assertEqual(triggered_turns[1][1], "sess-child-phys")

                    # Profile switch: same session_id + turn_id on profile B must NOT collide with profile A
                    on_session_end(
                        hermes_home=str(profile_b),
                        session_id="sess-a",
                        task_id="task-3",
                        turn_id="t-3",
                        cwd=str(repo_dir),
                        completed=True,
                        failed=False,
                        interrupted=False,
                    )
                    self.assertEqual(len(triggered_turns), 2)

                    # Shutdown without turn_id and interrupted=True must NOT trigger
                    on_session_end(
                        hermes_home=str(profile_a),
                        session_id="sess-a",
                        completed=False,
                        failed=False,
                        interrupted=True,
                    )
                    self.assertEqual(interrupted_runs, 0)
                    self.assertEqual(len(triggered_turns), 2)


if __name__ == "__main__":
    unittest.main()
