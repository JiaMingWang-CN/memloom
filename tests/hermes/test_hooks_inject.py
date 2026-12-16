import importlib.util
import os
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


if __name__ == "__main__":
    unittest.main()
