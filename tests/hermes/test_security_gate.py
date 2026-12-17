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
        self.hooks: list[tuple[str, object]] = []
        self.commands: list[dict] = []
        self.prompt_sections: list[dict] = []
        self.skills: list[tuple[str, str, str]] = []
        self.cli_commands: list[dict] = []

    def register_hook(self, event_name: str, callback) -> None:
        self.hooks.append((event_name, callback))

    def register_command(self, name: str, handler, description: str = "", args_hint: str = "") -> None:
        self.commands.append(
            {
                "name": name,
                "handler": handler,
                "description": description,
                "args_hint": args_hint,
            }
        )

    def register_system_prompt_section(self, section_id, content, *, position="after_memory", max_chars=None):
        self.prompt_sections.append({"id": section_id, "content": content})

    def register_skill(self, name: str, path: str, description: str = "") -> None:
        self.skills.append((name, str(path), description))

    def register_cli_command(self, name, help, setup_fn, handler_fn, description="") -> None:
        self.cli_commands.append({"name": name, "help": help})


def simulate_pre_tool_call_chain(hooks, tool_name, tool_args, **meta):
    """Simulate Hermes _get_pre_tool_call_directive_details sequential execution."""
    current_args = dict(tool_args) if isinstance(tool_args, dict) else tool_args
    directive = None
    for hook in hooks:
        res = hook(tool_name=tool_name, args=current_args, **meta)
        if not res:
            continue
        action = res.get("action")
        if action == "modify":
            patch = res.get("args")
            if isinstance(current_args, dict) and isinstance(patch, dict):
                current_args = {**current_args, **patch}
            continue
        if action == "block":
            return {"action": "block", "message": res.get("message", ""), "args": current_args}
        if action == "approve":
            directive = {
                "action": "approve",
                "message": res.get("message", ""),
                "rule_key": res.get("rule_key"),
                "args": current_args,
            }
    if directive is not None:
        return directive
    return {"action": "allow", "args": current_args}


class TestHermesSecurityGate(unittest.TestCase):
    def test_non_memloom_tool_fast_skips_with_zero_io(self) -> None:
        gate_mod = load_plugin_module("memloom_sec_gate_fast", PLUGIN_DIR / "security_gate.py")
        ctx = FakePluginContext()
        hook1 = gate_mod.build_context_inject_hook(ctx)
        hook2 = gate_mod.build_approval_gate_hook(ctx)

        with tempfile.TemporaryDirectory(prefix="memloom-gate-fast-") as tmp:
            with mock.patch.dict(os.environ, {"HERMES_HOME": tmp}, clear=False):
                self.assertIsNone(hook1(tool_name="terminal", args={"command": "ls"}))
                self.assertIsNone(hook2(tool_name="terminal", args={"command": "ls"}))
                self.assertFalse((Path(tmp) / "memloom" / ".runtime-nonce").exists())

    def test_regular_tool_injects_context_and_allows_without_approval(self) -> None:
        gate_mod = load_plugin_module("memloom_sec_gate_regular", PLUGIN_DIR / "security_gate.py")
        ctx = FakePluginContext()
        hooks = [
            gate_mod.build_context_inject_hook(ctx),
            gate_mod.build_approval_gate_hook(ctx),
        ]

        with tempfile.TemporaryDirectory(prefix="memloom-gate-regular-") as tmp:
            hermes_home = Path(tmp) / "hermes"
            repo_dir = Path(tmp) / "my-repo"
            repo_dir.mkdir(parents=True, exist_ok=True)
            with mock.patch.dict(os.environ, {"HERMES_HOME": str(hermes_home)}, clear=False):
                with mock.patch.object(gate_mod, "is_approvals_bypassed", return_value=False):
                    result = simulate_pre_tool_call_chain(
                        hooks,
                        "mcp__memloom__memory_search",
                        {"query": "auth"},
                        cwd=str(repo_dir),
                        session_id="sess-1",
                    )
                    self.assertEqual(result["action"], "allow")
                    host_ctx = result["args"].get("__hermesHostContext")
                    self.assertIsInstance(host_ctx, dict)
                    self.assertTrue(len(host_ctx["nonce"]) >= 32)
                    self.assertEqual(host_ctx["workspaceRoot"], str(repo_dir))
                    self.assertEqual(host_ctx["profileName"], "default")
                    self.assertTrue((hermes_home / "memloom" / ".runtime-nonce").is_file())

    def test_manual_mode_gates_all_sensitive_and_escalated_regular_with_unique_rule_keys(self) -> None:
        gate_mod = load_plugin_module("memloom_sec_gate_manual", PLUGIN_DIR / "security_gate.py")
        ctx = FakePluginContext()
        hooks = [
            gate_mod.build_context_inject_hook(ctx),
            gate_mod.build_approval_gate_hook(ctx),
        ]

        with tempfile.TemporaryDirectory(prefix="memloom-gate-manual-") as tmp:
            hermes_home = Path(tmp) / "hermes"
            repo_a = Path(tmp) / "repo-a"
            repo_b = Path(tmp) / "repo-b"
            repo_a.mkdir(parents=True, exist_ok=True)
            repo_b.mkdir(parents=True, exist_ok=True)

            with mock.patch.dict(os.environ, {"HERMES_HOME": str(hermes_home)}, clear=False):
                with mock.patch.object(gate_mod, "is_approvals_bypassed", return_value=False):
                    for tool in sorted(gate_mod.SENSITIVE_MEMORY_TOOLS):
                        r1 = simulate_pre_tool_call_chain(
                            hooks, f"mcp__memloom__{tool}", {}, cwd=str(repo_a)
                        )
                        r2 = simulate_pre_tool_call_chain(
                            hooks, f"mcp__memloom__{tool}", {}, cwd=str(repo_a)
                        )
                        self.assertEqual(r1["action"], "approve", f"{tool} must require approve")
                        self.assertTrue(r1["rule_key"].startswith(f"memloom:{tool}:"))
                        self.assertNotEqual(
                            r1["rule_key"],
                            r2["rule_key"],
                            f"{tool} rule_key must be unique per call",
                        )

                    # Conditional escalation on memory_list(scope="all")
                    list_all = simulate_pre_tool_call_chain(
                        hooks, "mcp__memloom__memory_list", {"scope": "all"}, cwd=str(repo_a)
                    )
                    self.assertEqual(list_all["action"], "approve")
                    self.assertTrue(list_all["args"]["__hermesHostContext"].get("approvedScopeOverride"))

                    # Conditional escalation on memory_export(outputPath=...)
                    export_file = simulate_pre_tool_call_chain(
                        hooks,
                        "mcp__memloom__memory_export",
                        {"outputPath": str(Path(tmp) / "out.json")},
                        cwd=str(repo_a),
                    )
                    self.assertEqual(export_file["action"], "approve")

                    # Conditional escalation on cross-workspace memory_list
                    cross_ws = simulate_pre_tool_call_chain(
                        hooks,
                        "mcp__memloom__memory_list",
                        {"workspaceRoot": str(repo_b)},
                        cwd=str(repo_a),
                    )
                    self.assertEqual(cross_ws["action"], "approve")
                    self.assertTrue(cross_ws["args"]["__hermesHostContext"].get("approvedScopeOverride"))

    def test_approvals_mode_off_or_yolo_hard_blocks_four_high_risk_calls(self) -> None:
        gate_mod = load_plugin_module("memloom_sec_gate_off", PLUGIN_DIR / "security_gate.py")
        ctx = FakePluginContext()
        hooks = [
            gate_mod.build_context_inject_hook(ctx),
            gate_mod.build_approval_gate_hook(ctx),
        ]

        with tempfile.TemporaryDirectory(prefix="memloom-gate-off-") as tmp:
            hermes_home = Path(tmp) / "hermes"
            hermes_home.mkdir(parents=True, exist_ok=True)
            (hermes_home / "config.yaml").write_text("approvals:\n  mode: off\n", encoding="utf-8")

            with mock.patch.dict(os.environ, {"HERMES_HOME": str(hermes_home)}, clear=False):
                # Force config.yaml fallback by ensuring runtime probes return None/False
                with mock.patch.object(gate_mod, "_probe_runtime_yolo", return_value=False), mock.patch.object(
                    gate_mod, "_probe_runtime_approval_mode", return_value=None
                ):
                    self.assertTrue(gate_mod.is_approvals_bypassed(str(hermes_home)))

                    cases = [
                        ("mcp__memloom__memory_review", {"id": "m1", "action": "accept"}, "/memloom review"),
                        ("mcp__memloom__memory_delete", {"id": "m1", "expectedContentRevision": 1}, "/memloom delete"),
                        ("mcp__memloom__memory_purge", {"scope": "workspace", "confirmText": "PURGE x"}, "/memloom purge"),
                        ("mcp__memloom__memory_import", {"mode": "replace", "inputPath": "a.json"}, "/memloom import"),
                    ]
                    for tool_name, tool_args, expected_cmd in cases:
                        res = simulate_pre_tool_call_chain(hooks, tool_name, tool_args)
                        self.assertEqual(res["action"], "block", f"{tool_name} must be blocked in mode=off")
                        self.assertIn(expected_cmd, res["message"])

                    # memory_import with mode="merge" must NOT be hard-blocked
                    merge_res = simulate_pre_tool_call_chain(
                        hooks, "mcp__memloom__memory_import", {"mode": "merge", "inputPath": "a.json"}
                    )
                    self.assertEqual(merge_res["action"], "approve")

                # Also verify yolo=True triggers hard block
                with mock.patch.object(gate_mod, "_probe_runtime_yolo", return_value=True):
                    yolo_res = simulate_pre_tool_call_chain(
                        hooks, "mcp__memloom__memory_delete", {"id": "m1", "expectedContentRevision": 1}
                    )
                    self.assertEqual(yolo_res["action"], "block")
                    self.assertIn("/memloom delete", yolo_res["message"])

    def test_fail_closed_on_malformed_args_unknown_tool_or_nonce_error(self) -> None:
        gate_mod = load_plugin_module("memloom_sec_gate_failclosed", PLUGIN_DIR / "security_gate.py")
        ctx = FakePluginContext()
        hook1 = gate_mod.build_context_inject_hook(ctx)
        hook2 = gate_mod.build_approval_gate_hook(ctx)

        with tempfile.TemporaryDirectory(prefix="memloom-gate-fc-") as tmp:
            with mock.patch.dict(os.environ, {"HERMES_HOME": tmp}, clear=False):
                # Malformed non-dict args -> block
                res_bad = hook2(tool_name="mcp__memloom__memory_search", args="not-a-dict")
                self.assertEqual(res_bad["action"], "block")

                # Unknown memloom tool -> block
                res_unk = hook2(tool_name="mcp__memloom__memory_future_danger", args={})
                self.assertEqual(res_unk["action"], "block")

                # Nonce creation error -> fail-closed block
                with mock.patch.object(gate_mod, "ensure_runtime_nonce", side_effect=OSError("disk full")):
                    res_nonce_err = hook1(tool_name="mcp__memloom__memory_search", args={})
                    self.assertEqual(res_nonce_err["action"], "block")

                # Unexpected error inside approval gate -> fail-closed block
                with mock.patch.object(gate_mod, "is_approvals_bypassed", side_effect=RuntimeError("boom")):
                    res_gate_err = hook2(tool_name="mcp__memloom__memory_review", args={"id": "x"})
                    self.assertEqual(res_gate_err["action"], "block")

    def test_register_orders_two_pre_tool_call_hooks_and_memory_command(self) -> None:
        plugin_mod = load_plugin_module("memloom_hermes_plugin_t4", PLUGIN_DIR / "__init__.py")
        ctx = FakePluginContext()
        plugin_mod.register(ctx)

        pre_tool_hooks = [cb for event, cb in ctx.hooks if event == "pre_tool_call"]
        self.assertEqual(len(pre_tool_hooks), 2)
        self.assertTrue(any(cmd["name"] == "memloom" for cmd in ctx.commands))

    def test_multiplexed_gateway_uses_context_hermes_home_and_session_cwd(self) -> None:
        gate_mod = load_plugin_module("memloom_sec_gate_ctx", PLUGIN_DIR / "security_gate.py")
        ctx = FakePluginContext()
        hooks = [
            gate_mod.build_context_inject_hook(ctx),
            gate_mod.build_approval_gate_hook(ctx),
        ]

        with tempfile.TemporaryDirectory(prefix="memloom-gate-ctx-") as tmp:
            root = Path(tmp) / "hermes"
            launch_home = root
            bot_home = root / "profiles" / "bot-b"
            repo_dir = Path(tmp) / "repo-ctx"
            launch_home.mkdir(parents=True, exist_ok=True)
            bot_home.mkdir(parents=True, exist_ok=True)
            repo_dir.mkdir(parents=True, exist_ok=True)

            # Launch profile is smart/manual, whereas bot-b has approvals.mode=off
            (launch_home / "config.yaml").write_text("approvals:\n  mode: manual\n", encoding="utf-8")
            (bot_home / "config.yaml").write_text("approvals:\n  mode: off\n", encoding="utf-8")

            import contextvars

            session_cwd_var: contextvars.ContextVar[object] = contextvars.ContextVar("gate_session_cwd")
            unset_sentinel = object()
            token = session_cwd_var.set(str(repo_dir))

            fake_hermes_constants = types.ModuleType("hermes_constants")
            fake_hermes_constants.get_hermes_home = lambda: str(bot_home)  # type: ignore[attr-defined]
            fake_runtime_cwd = types.ModuleType("agent.runtime_cwd")
            fake_runtime_cwd._SESSION_CWD = session_cwd_var  # type: ignore[attr-defined]
            fake_runtime_cwd._UNSET = unset_sentinel  # type: ignore[attr-defined]
            fake_agent_pkg = types.ModuleType("agent")
            fake_agent_pkg.runtime_cwd = fake_runtime_cwd  # type: ignore[attr-defined]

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
                        with mock.patch.object(
                            gate_mod, "_probe_runtime_yolo", return_value=False
                        ), mock.patch.object(gate_mod, "_probe_runtime_approval_mode", return_value=None):
                            search_res = simulate_pre_tool_call_chain(
                                hooks,
                                "mcp__memloom__memory_search",
                                {"query": "auth"},
                                session_id="s-ctx",
                            )
                            self.assertEqual(search_res["action"], "allow")
                            host_ctx = search_res["args"]["__hermesHostContext"]
                            self.assertEqual(host_ctx["profileName"], "bot-b")
                            self.assertEqual(host_ctx["botKey"], "bot-b")
                            self.assertEqual(host_ctx["profileDataDir"], str((bot_home / "memloom").resolve()))
                            self.assertEqual(host_ctx["workspaceRoot"], str(repo_dir.resolve()))

                            review_res = simulate_pre_tool_call_chain(
                                hooks,
                                "mcp__memloom__memory_review",
                                {"id": "m1", "action": "accept"},
                                session_id="s-ctx",
                            )
                            self.assertEqual(review_res["action"], "block")
                            self.assertIn("/memloom review", review_res["message"])
            finally:
                session_cwd_var.reset(token)


if __name__ == "__main__":
    unittest.main()
