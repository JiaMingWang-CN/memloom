import importlib.util
import os
import sys
import tempfile
import unittest
from pathlib import Path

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
    def __init__(self) -> None:
        self.skills: list[tuple[str, str, str]] = []
        self.cli_commands: list[dict] = []

    def register_skill(self, name: str, path: str, description: str = "") -> None:
        self.skills.append((name, str(path), description))

    def register_cli_command(
        self,
        name: str,
        help: str,
        setup_fn,
        handler_fn,
        description: str = "",
    ) -> None:
        self.cli_commands.append(
            {
                "name": name,
                "help": help,
                "setup_fn": setup_fn,
                "handler_fn": handler_fn,
                "description": description,
            }
        )


class TestHermesPluginSetup(unittest.TestCase):
    def test_configure_profile_mcp_is_idempotent_and_preserves_existing_config(self) -> None:
        setup_mod = load_plugin_module("memloom_hermes_setup", PLUGIN_DIR / "setup.py")
        paths_mod = load_plugin_module("memloom_hermes_paths", PLUGIN_DIR / "paths.py")

        with tempfile.TemporaryDirectory(prefix="memloom-hermes-setup-") as tmp:
            hermes_home = Path(tmp) / "profiles" / "bot-a"
            hermes_home.mkdir(parents=True, exist_ok=True)
            config_file = hermes_home / "config.yaml"
            config_file.write_text(
                "model:\n"
                "  provider: openai\n"
                "  name: gpt-4.1\n"
                "plugins:\n"
                "  enabled:\n"
                "    - memloom/.hermes-plugin\n"
                "mcp_servers:\n"
                "  other:\n"
                "    command: python\n"
                "    args:\n"
                "      - server.py\n",
                encoding="utf-8",
            )

            first = setup_mod.configure_profile_mcp(str(hermes_home))
            self.assertTrue(first["changed"])
            self.assertTrue((hermes_home / "config.yaml.memloom.bak").exists())

            content = config_file.read_text(encoding="utf-8")
            self.assertIn("provider: openai", content)
            self.assertIn("memloom/.hermes-plugin", content)
            self.assertIn("other:", content)
            self.assertIn("memloom:", content)
            self.assertIn("MEMLOOM_DATA_DIR", content)
            self.assertIn("MEMLOOM_GLOBAL_STORE_PATH", content)

            paths = paths_mod.resolve_hermes_paths(str(hermes_home))
            self.assertEqual(paths["profile_name"], "bot-a")
            self.assertTrue(paths["global_store_path"].endswith(os.path.join("memloom", "global.json")))

            # Second run without changes should be idempotent
            second = setup_mod.configure_profile_mcp(str(hermes_home))
            self.assertFalse(second["changed"])

            # Dry run should not modify file
            dry = setup_mod.configure_profile_mcp(str(hermes_home), force=True, dry_run=True)
            self.assertTrue(dry["dry_run"])

    def test_register_registers_three_skills_and_memloom_cli_command(self) -> None:
        plugin_mod = load_plugin_module("memloom_hermes_plugin", PLUGIN_DIR / "__init__.py")
        ctx = FakePluginContext()

        plugin_mod.register(ctx)

        skill_names = [name for name, _, _ in ctx.skills]
        self.assertEqual(skill_names, ["memory", "memory-dream", "memory-review"])
        for _, skill_path, _ in ctx.skills:
            self.assertTrue(Path(skill_path).is_file(), f"Missing skill file: {skill_path}")

        self.assertEqual(len(ctx.cli_commands), 1)
        self.assertEqual(ctx.cli_commands[0]["name"], "memloom")
        self.assertTrue(callable(ctx.cli_commands[0]["setup_fn"]))
        self.assertTrue(callable(ctx.cli_commands[0]["handler_fn"]))


if __name__ == "__main__":
    unittest.main()
