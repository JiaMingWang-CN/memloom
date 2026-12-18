export const HERMES_PLUGIN_METADATA_PATH = '.hermes-plugin/plugin.yaml'

export const HERMES_PLUGIN_REQUIRED_FILES = [
  HERMES_PLUGIN_METADATA_PATH,
  '.hermes-plugin/__init__.py',
  '.hermes-plugin/commands.py',
  '.hermes-plugin/dream_runner.py',
  '.hermes-plugin/hooks.py',
  '.hermes-plugin/node_bridge.py',
  '.hermes-plugin/paths.py',
  '.hermes-plugin/rules/MEMORY_RULES.md',
  '.hermes-plugin/security_gate.py',
  '.hermes-plugin/setup.py',
  'dist/hermes-plugin/bin/hermes-hook.mjs',
  'dist/hermes-plugin/bin/mcp-server.mjs',
  'dist/hermes-plugin/skills/memory/SKILL.md',
  'dist/hermes-plugin/skills/memory-dream/SKILL.md',
  'dist/hermes-plugin/skills/memory-review/SKILL.md',
] as const

export function readHermesPluginVersion(text: string): string | undefined {
  const entries = [...text.matchAll(/^version:[^\S\r\n]*(.*)$/gm)]
  if (entries.length !== 1) return undefined
  const value = entries[0]?.[1]?.trim()
  const match = value?.match(/^(?:"([^"]+)"|'([^']+)'|([^\s"'#]+))(?:\s+#.*)?$/)
  return match?.[1] ?? match?.[2] ?? match?.[3]
}
