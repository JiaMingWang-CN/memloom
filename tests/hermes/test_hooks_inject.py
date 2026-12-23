import importlib.util
import json
import os
import shutil
import sys
import tempfile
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
        self.prompt_sections: list[dict] = []
        self.hooks: list[tuple[str, object]] = []
        self.skills: list[tuple[str, str, str]] = []
        self.cli_commands: list[dict] = []

    def current_cron_execution(self):
        return self._cron_execution

    def register_system_prompt_section(self, section_id, content, *, position="after_memory", max_chars=None):
        self.prompt_sections.append(
            {
                "id": section_id,
                "content": content,
                "position": position,
                "max_chars": max_chars,
            }
        )

    def register_hook(self, event_name: str, callback) -> None:
        self.hooks.append((event_name, callback))

    def register_skill(self, name: str, path: str, description: str = "") -> None:
        self.skills.append((name, str(path), description))

    def register_cli_command(self, name, help, setup_fn, handler_fn, description="") -> None:
        self.cli_commands.append({"name": name, "help": help})


class TestHermesHooksInject(unittest.TestCase):
    def test_prompt_limit_keeps_complete_rules_and_rejects_oversized_bridge_index(self) -> None:
        hooks = load_plugin_module("memloom_prompt_limit", PLUGIN_DIR / "hooks.py")
        render = hooks.build_system_prompt_renderer(FakePluginContext())
        result = {"rulesText": "规则", "indexText": "😀" * 3996}
        with mock.patch.object(hooks, "invoke_hermes_hook", return_value=result) as invoke:
            self.assertEqual(len(render({})), 4000)
            result["indexText"] += "x"
            self.assertEqual(render({}), "规则")
            self.assertEqual(invoke.call_args.args[1]["maxPromptChars"], 4000)

    def test_pre_llm_hook_skips_subagents_and_cron_with_zero_node_invocations(self) -> None:
        hooks_mod = load_plugin_module("memloom_hermes_hooks", PLUGIN_DIR / "hooks.py")

        with tempfile.TemporaryDirectory(prefix="memloom-hooks-subagent-") as tmp:
            with mock.patch.dict(os.environ, {"HERMES_HOME": tmp}, clear=False):
                ctx = FakePluginContext()
                pre_llm = hooks_mod.build_pre_llm_hook(ctx)

                with mock.patch.object(hooks_mod, "invoke_hermes_hook") as mock_invoke:
                    res = pre_llm(
                        session_id="child-1",
                        parent_session_id="parent-1",
                        is_first_turn=True,
                        cwd=tmp,
                    )
                    self.assertIsNone(res)
                    mock_invoke.assert_not_called()

                cron_ctx = FakePluginContext(cron_execution={"job_id": "nightly"})
                cron_pre_llm = hooks_mod.build_pre_llm_hook(cron_ctx)
                with mock.patch.object(hooks_mod, "invoke_hermes_hook") as mock_invoke:
                    res = cron_pre_llm(session_id="cron-1", is_first_turn=True, cwd=tmp)
                    self.assertIsNone(res)
                    mock_invoke.assert_not_called()

    def test_pre_llm_hook_fast_skips_non_first_turn_when_refresh_disabled(self) -> None:
        hooks_mod = load_plugin_module("memloom_hermes_hooks", PLUGIN_DIR / "hooks.py")

        with tempfile.TemporaryDirectory(prefix="memloom-hooks-fastskip-") as tmp:
            with mock.patch.dict(os.environ, {"HERMES_HOME": tmp}, clear=False):
                ctx = FakePluginContext()
                pre_llm = hooks_mod.build_pre_llm_hook(ctx)

                with mock.patch.object(hooks_mod, "invoke_hermes_hook") as mock_invoke:
                    res = pre_llm(session_id="sess-1", is_first_turn=False, cwd=tmp)
                    self.assertIsNone(res)
                    mock_invoke.assert_not_called()

    def test_system_prompt_renderer_fails_open_with_static_rules_on_bridge_error(self) -> None:
        hooks_mod = load_plugin_module("memloom_hermes_hooks", PLUGIN_DIR / "hooks.py")
        bridge_mod = load_plugin_module("memloom_hermes_bridge", PLUGIN_DIR / "node_bridge.py")

        with tempfile.TemporaryDirectory(prefix="memloom-hooks-failopen-") as tmp:
            with mock.patch.dict(os.environ, {"HERMES_HOME": tmp}, clear=False):
                ctx = FakePluginContext()
                renderer = hooks_mod.build_system_prompt_renderer(ctx)

                with mock.patch.object(
                    hooks_mod,
                    "invoke_hermes_hook",
                    side_effect=bridge_mod.BridgeError("node unavailable"),
                ):
                    rendered = renderer(
                        {
                            "session_id": "sess-1",
                            "profile_name": "default",
                            "cwd": "",
                        }
                    )
                    self.assertIn("Memloom", rendered)
                    self.assertIn("/memloom", rendered)

    def test_register_wires_system_prompt_section_and_pre_llm_call_hook(self) -> None:
        plugin_mod = load_plugin_module("memloom_hermes_plugin_t3", PLUGIN_DIR / "__init__.py")
        ctx = FakePluginContext()
        plugin_mod.register(ctx)

        self.assertEqual(len(ctx.prompt_sections), 1)
        self.assertEqual(ctx.prompt_sections[0]["id"], "memloom.memory")
        self.assertEqual(ctx.prompt_sections[0]["position"], "after_memory")
        self.assertEqual(ctx.prompt_sections[0]["max_chars"], 4000)
        self.assertTrue(callable(ctx.prompt_sections[0]["content"]))

        hook_names = [name for name, _ in ctx.hooks]
        self.assertIn("pre_llm_call", hook_names)

    def test_pre_llm_hook_calls_node_on_workspace_switch_or_exit_even_when_refresh_disabled(self) -> None:
        hooks_mod = load_plugin_module("memloom_hermes_hooks_t4", PLUGIN_DIR / "hooks.py")
        with tempfile.TemporaryDirectory() as tmp:
            hermes_home = Path(tmp) / "hermes"
            repo_a = Path(tmp) / "repo-a"
            repo_b = Path(tmp) / "repo-b"
            repo_a.mkdir()
            repo_b.mkdir()
            sessions_dir = hermes_home / "memloom" / "sessions"
            sessions_dir.mkdir(parents=True, exist_ok=True)
            (sessions_dir / "s-switch.json").write_text(
                json.dumps({"conversationId": "s-switch", "workspaceRoot": str(repo_a)}),
                encoding="utf-8",
            )

            ctx = FakePluginContext()
            hook = hooks_mod.build_pre_llm_hook(ctx)

            with mock.patch.dict(os.environ, {"HERMES_HOME": str(hermes_home)}, clear=False):
                # Same workspace + non-first turn + refresh disabled -> zero Node call
                with mock.patch.object(hooks_mod, "invoke_hermes_hook") as mock_invoke:
                    res_same = hook(session_id="s-switch", cwd=str(repo_a), is_first_turn=False)
                    self.assertIsNone(res_same)
                    mock_invoke.assert_not_called()

                # Switch A -> B -> MUST call Node pre-llm even when is_first_turn=False
                with mock.patch.object(
                    hooks_mod,
                    "invoke_hermes_hook",
                    return_value={"ok": True, "context": "<system-reminder>reset B</system-reminder>"},
                ) as mock_invoke:
                    res_b = hook(session_id="s-switch", cwd=str(repo_b), is_first_turn=False)
                    self.assertEqual(res_b, {"context": "<system-reminder>reset B</system-reminder>"})
                    mock_invoke.assert_called_once()
                    self.assertEqual(mock_invoke.call_args[0][0], "pre-llm")
                    self.assertEqual(mock_invoke.call_args[0][1]["cwd"], str(repo_b))

                # Exit A -> None -> MUST call Node pre-llm with cwd=None
                with mock.patch.object(
                    hooks_mod,
                    "invoke_hermes_hook",
                    return_value={"ok": True, "context": "<system-reminder>exited</system-reminder>"},
                ) as mock_invoke:
                    res_none = hook(session_id="s-switch", cwd="", is_first_turn=False)
                    self.assertEqual(res_none, {"context": "<system-reminder>exited</system-reminder>"})
                    mock_invoke.assert_called_once()
                    self.assertIsNone(mock_invoke.call_args[0][1].get("cwd"))


    def test_pre_llm_hook_confirms_delivery_only_after_validating_output(self) -> None:
        hooks_mod = load_plugin_module("memloom_hermes_hooks_confirm", PLUGIN_DIR / "hooks.py")
        with tempfile.TemporaryDirectory() as tmp:
            hermes_home = Path(tmp) / "hermes"
            repo_a = Path(tmp) / "repo-a"
            repo_a.mkdir()
            ctx = FakePluginContext()
            hook = hooks_mod.build_pre_llm_hook(ctx)
            ticket = {"session": "phys-1", "epoch": "ep-1", "nonce": "n-1"}

            with mock.patch.dict(os.environ, {"HERMES_HOME": str(hermes_home)}, clear=False):
                # 1. Valid output -> confirm-delivery called with ticket, context returned
                calls: list[tuple[str, dict]] = []

                def ok_invoke(subcmd: str, payload: dict, **_kw):
                    calls.append((subcmd, payload))
                    if subcmd == "pre-llm":
                        return {"ok": True, "context": "<system-reminder>ok</system-reminder>", "ticket": ticket}
                    return {"ok": True}

                with mock.patch.object(hooks_mod, "invoke_hermes_hook", side_effect=ok_invoke):
                    res = hook(
                        session_id="phys-1",
                        conversation_id="shared-conv",
                        cwd=str(repo_a),
                        is_first_turn=True,
                    )
                    self.assertEqual(res, {"context": "<system-reminder>ok</system-reminder>"})
                    self.assertEqual([c[0] for c in calls], ["pre-llm", "confirm-delivery"])
                    self.assertEqual(calls[0][1]["sessionId"], "phys-1")
                    self.assertEqual(calls[1][1]["ticket"], ticket)

                # 2. Invalid/empty output -> Python rejects output and MUST NOT confirm delivery
                bad_calls: list[tuple[str, dict]] = []

                def bad_invoke(subcmd: str, payload: dict, **_kw):
                    bad_calls.append((subcmd, payload))
                    if subcmd == "pre-llm":
                        return {"ok": True, "context": "   ", "ticket": ticket}
                    return {"ok": True}

                with mock.patch.object(hooks_mod, "invoke_hermes_hook", side_effect=bad_invoke):
                    res_bad = hook(
                        session_id="phys-1",
                        conversation_id="shared-conv",
                        cwd=str(repo_a),
                        is_first_turn=True,
                    )
                    self.assertIsNone(res_bad)
                    self.assertEqual([c[0] for c in bad_calls], ["pre-llm"])

    def test_system_prompt_renderer_skips_confirm_when_output_exceeds_limit(self) -> None:
        hooks_mod = load_plugin_module("memloom_hermes_hooks_static_confirm", PLUGIN_DIR / "hooks.py")
        render = hooks_mod.build_system_prompt_renderer(FakePluginContext())
        ticket = {"session": "s-static", "epoch": "ep-s", "nonce": "n-s"}
        calls: list[str] = []

        def oversized_invoke(subcmd: str, payload: dict, **_kw):
            calls.append(subcmd)
            if subcmd == "render-system-prompt":
                return {"ok": True, "rulesText": "规则", "indexText": "x" * 4000, "ticket": ticket}
            return {"ok": True}

        with mock.patch.object(hooks_mod, "invoke_hermes_hook", side_effect=oversized_invoke):
            out = render({"session_id": "s-static"})
            self.assertEqual(out, "规则")
            self.assertEqual(calls, ["render-system-prompt"])

    def test_pre_llm_hook_bypasses_fast_skip_when_workspace_pending_delivery_exists(self) -> None:
        hooks_mod = load_plugin_module("memloom_hermes_hooks_pending_skip", PLUGIN_DIR / "hooks.py")
        with tempfile.TemporaryDirectory() as tmp:
            hermes_home = Path(tmp) / "hermes"
            repo_a = Path(tmp) / "repo-a"
            repo_a.mkdir()
            paths = hooks_mod.resolve_hermes_paths(str(hermes_home))
            sessions_dir = Path(paths["sessions_dir"])
            sessions_dir.mkdir(parents=True, exist_ok=True)
            session_file = sessions_dir / "sess-pending.json"
            session_file.write_text(
                json.dumps(
                    {
                        "conversationId": "sess-pending",
                        "workspaceRoot": str(repo_a),
                        "pendingDelivery": {
                            "group": "workspace",
                            "epoch": "ep-1",
                            "nonce": "n-1",
                            "outputHash": "abc",
                        },
                    }
                ),
                encoding="utf-8",
            )
            hook = hooks_mod.build_pre_llm_hook(FakePluginContext())
            calls: list[str] = []

            def fake_invoke(subcmd: str, payload: dict, **_kw):
                calls.append(subcmd)
                if subcmd == "pre-llm":
                    return {"ok": True, "context": "<system-reminder>reset</system-reminder>"}
                return {"ok": True}

            with mock.patch.dict(os.environ, {"HERMES_HOME": str(hermes_home)}, clear=False):
                with mock.patch.object(hooks_mod, "invoke_hermes_hook", side_effect=fake_invoke):
                    res = hook(
                        session_id="sess-pending",
                        cwd=str(repo_a),
                        is_first_turn=False,
                    )
                    self.assertEqual(res, {"context": "<system-reminder>reset</system-reminder>"})
                    self.assertEqual(calls, ["pre-llm"])

    def test_shared_conversation_id_does_not_inherit_other_physical_session(self) -> None:
        hooks_mod = load_plugin_module("memloom_hermes_hooks_phys_iso", PLUGIN_DIR / "hooks.py")
        with tempfile.TemporaryDirectory() as tmp:
            hermes_home = Path(tmp) / "hermes"
            repo_a = Path(tmp) / "repo-a"
            repo_a.mkdir()
            paths = hooks_mod.resolve_hermes_paths(str(hermes_home))

            class _State:
                def __init__(self, data: dict) -> None:
                    self._data = data

                def get(self, key: str, default=None):
                    return self._data.get(key, default)

            ctx = FakePluginContext()
            ctx.state = _State(
                {
                    hooks_mod.WORKSPACE_BINDINGS_STATE_KEY: {
                        "shared-conv": str(repo_a),
                        "sess-a": str(repo_a),
                    }
                }
            )

            # Physical sess-b sharing conversation_id MUST NOT inherit sess-a / shared-conv binding
            resolved_b = hooks_mod._resolve_bound_or_cwd_workspace(
                ctx,
                {"session_id": "sess-b", "conversation_id": "shared-conv"},
                paths,
            )
            self.assertIsNone(resolved_b)

            # Physical sess-a still resolves its own binding
            resolved_a = hooks_mod._resolve_bound_or_cwd_workspace(
                ctx,
                {"session_id": "sess-a", "conversation_id": "shared-conv"},
                paths,
            )
            self.assertEqual(resolved_a, os.path.abspath(str(repo_a)))

            # Missing/corrupted/incomplete/oversized rules file in temp copy falls back safely
            temp_rules = Path(tmp) / "MEMORY_RULES.md"
            shutil.copy2(hooks_mod.RULES_FILE, temp_rules)
            with mock.patch.object(hooks_mod, "RULES_FILE", temp_rules):
                compressed = hooks_mod._read_static_rules()
                self.assertLessEqual(len(compressed), 4000)
                self.assertLessEqual(len(compressed), 750)
                self.assertTrue(hooks_mod.has_required_security_rules(compressed))

                # Missing file -> fallback safety rules
                temp_rules.unlink()
                fallback_missing = hooks_mod._read_static_rules()
                self.assertTrue(hooks_mod.has_required_security_rules(fallback_missing))
                self.assertLessEqual(len(fallback_missing), 4000)

                # Oversized rules file (4001 code points with Chinese & emoji) -> fallback
                temp_rules.write_text("规🚀" * 2001, encoding="utf-8")
                fallback_big = hooks_mod._read_static_rules()
                self.assertTrue(hooks_mod.has_required_security_rules(fallback_big))
                self.assertLessEqual(len(fallback_big), 4000)

                # Semantically incomplete rules file -> fallback
                temp_rules.write_text("# incomplete rule without safety items", encoding="utf-8")
                fallback_incomplete = hooks_mod._read_static_rules()
                self.assertTrue(hooks_mod.has_required_security_rules(fallback_incomplete))

            # System prompt renderer enforces 4000 Unicode code points (Chinese + emoji)
            render = hooks_mod.build_system_prompt_renderer(FakePluginContext())
            rules_sample = hooks_mod.FALLBACK_SAFETY_RULES
            room = 4000 - len(rules_sample) - 2
            with mock.patch.object(
                hooks_mod,
                "invoke_hermes_hook",
                return_value={"ok": True, "rulesText": rules_sample, "indexText": "中" * room},
            ):
                rendered = render({"session_id": "sess-b"})
                self.assertLessEqual(len(rendered), 4000)

            with mock.patch.object(
                hooks_mod,
                "invoke_hermes_hook",
                return_value={"ok": True, "rulesText": rules_sample, "indexText": "😀" * (room + 1)},
            ):
                rendered_over = render({"session_id": "sess-b"})
                self.assertLessEqual(len(rendered_over), 4000)
                self.assertEqual(rendered_over, rules_sample)

    def test_pre_llm_hook_respects_recall_mode_turn_and_baseline(self) -> None:
        hooks_mod = load_plugin_module("memloom_hermes_hooks_recall_mode", PLUGIN_DIR / "hooks.py")
        with tempfile.TemporaryDirectory() as tmp:
            hermes_home = Path(tmp) / "hermes"
            data_dir = hermes_home / "memloom"
            data_dir.mkdir(parents=True, exist_ok=True)
            ctx = FakePluginContext()
            hook = hooks_mod.build_pre_llm_hook(ctx)

            with mock.patch.dict(os.environ, {"HERMES_HOME": str(hermes_home)}, clear=False):
                # Default (turn) mode calls pre-llm with turnId for a real non-first question
                with mock.patch.object(
                    hooks_mod,
                    "invoke_hermes_hook",
                    return_value={"ok": True, "context": "<system-reminder>hit</system-reminder>"},
                ) as mock_invoke:
                    res = hook(
                        session_id="sess-rm",
                        turn_id="turn-42",
                        user_message="Redis 超时怎么办",
                        is_first_turn=False,
                    )
                    self.assertEqual(res, {"context": "<system-reminder>hit</system-reminder>"})
                    mock_invoke.assert_called_once()
                    self.assertEqual(mock_invoke.call_args[0][1]["turnId"], "turn-42")

                # baseline mode with refreshIndexOnChange=False fast-skips
                (data_dir / "config.json").write_text(
                    json.dumps({"recallMode": "baseline", "refreshIndexOnChange": False}),
                    encoding="utf-8",
                )
                with mock.patch.object(hooks_mod, "invoke_hermes_hook") as mock_invoke:
                    res = hook(
                        session_id="sess-rm",
                        turn_id="turn-43",
                        user_message="Redis 超时怎么办",
                        is_first_turn=False,
                    )
                    self.assertIsNone(res)
                    mock_invoke.assert_not_called()


if __name__ == "__main__":
    unittest.main()
