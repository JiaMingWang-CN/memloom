import { HERMES_PLUGIN_REQUIRED_FILES } from '../../src/desktop/hermes-plugin-layout.ts'

export function fakeHermesDesktopPluginFiles(version: string): Record<string, string> {
  return Object.fromEntries(
    [...HERMES_PLUGIN_REQUIRED_FILES]
      .sort()
      .map((file) => [
        file,
        file.endsWith('/plugin.yaml') ? `name: memloom\nversion: "${version}"\n` : `# ${file}\n`,
      ]),
  )
}
