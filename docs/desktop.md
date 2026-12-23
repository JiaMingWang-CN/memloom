# Memloom Desktop（Windows 独立桌面客户端）指南

`memloom`（原 `dsh-memory`）在 `src/desktop/` 与隔离打包工程 `desktop/` 提供 **Memloom Desktop**，可在同一台电脑上管理 DSH、Antigravity（AGY）、Hermes Agent 与自定义目录的记忆库。

> [!NOTE]
> `v0.6.0` 支持 DSH、AGY 与 Hermes。Windows `win-x64` 安装程序可从 [GitHub Releases](https://github.com/JiaMingWang-CN/memloom/releases/tag/v0.6.0) 下载。

---

## 核心能力（已实现）

- **三宿主自动发现与插件/存储状态**：
  - 自动发现本机 DSH 默认库（`$DSH_HOME/storages/memory.json` 或 `~/.dsh/storages/memory.json`）、DSH 各 profile 库（`profiles/*/storages/memory.json`）及 AGY 多宿主库（`MEMLOOM_STORE_PATH`、`MEMLOOM_DATA_DIR`、`PLUGIN_DATA`，或真实 Antigravity Desktop / CLI / IDE 路径 `~/.gemini/antigravity/plugin_data/memloom/memory.json`、`~/.gemini/antigravity-cli/plugin_data/memloom/memory.json`、`~/.gemini/antigravity-ide/plugin_data/memloom/memory.json`，并向后兼容旧版 `~/.gemini/config/plugin-data/memloom/memory.json` 与遗留 `dsh-memory` 路径）。
  - 自动发现 Hermes 默认 Profile 与 `<HERMES_ROOT>/profiles/<name>` 下的命名 Profile。Windows 默认根目录为 `%LOCALAPPDATA%\hermes`，其他平台默认使用 `~/.hermes`。`HERMES_HOME` 可指定根目录或命名 Profile 目录。即使 Hermes 尚未安装，导航中也会保留默认入口。
  - 左侧导航和「宿主配置」显示各宿主的存储与插件状态。未初始化的 AGY 和 Hermes 库可在首次写入时创建，DSH 库由宿主初始化。
- **存储格式保真与损坏保护**：
  - 保留 DSH `dsh-unit`（`{ unit, global, tables }`）与 AGY `agy-flat` 的磁盘格式。Hermes 使用双域存储，启动时检查两个文件的健康状态，读写复用 Hermes 的跨进程锁与原子替换。
  - 写入 DSH 库前执行磁盘 SHA-256 外部变更检测（若被外部修改则立即中止并返回 `desktop/external-change`），并在每次逻辑写批前于同目录 `backups/memory-desktop-before-write-*.json` 创建自动快照备份（最多保留 20 份同类桌面自动备份）。
  - 读写 AGY 库时复用跨进程文件锁（`.memory.lock`）与原子替换，避免与常驻 MCP Server / Hooks 冲突。
- **DSH 并发写保护状态机**：
  - 自动检测本机运行中的 DSH 进程（查询异常时按 fail-closed 降级保护）。
  - 检测到 DSH 正在运行时，所有 DSH 客户端自动进入 `readonly-dsh-running` 只读保护态：使用 `openReadOnly()` 打开，严禁触发 `recover()` 或任何磁盘写入，同时提供刷新检测与显式风险确认后的临时强制解锁（`force-unlocked`）。
- **全客户端只读聚合检索**：
  - 跨全部已启用客户端执行管理态 BM25 聚合检索与工作区列表聚合；单个客户端处于 `missing` / `corrupted` / `unreadable` 状态时自动隔离并记录在 `skippedClients` 中，不影响其余健康库检索。
  - 聚合搜索、工作区计数、侧栏总数和待审阅提案按共享库路径与记录 ID 去重。同一 Hermes 根目录下多个 Profile 的共享记忆只计算一次，各 Bot 的独享记忆仍分别统计。
- **工作台**。从侧栏选择 DSH、AGY 或 Hermes Profile，也可打开「全部记忆」「待审阅提案」「跨端迁移」「整理与审计」或「宿主配置」。待审提案支持双栏比较与 `A`、`E`、`R` 快捷键。整理历史支持按批撤销和查看审计差异。按 `Ctrl+K` 打开命令面板。
- **跨宿主插件一键安装 / 同步 / 卸载**：
  - 在「宿主配置」确认安装、同步或卸载 AGY、DSH 与 Hermes 插件。操作保留记忆文件、运行时配置与备份。DSH 默认选择 `desktop` Profile，可选其他 Profile 或指定 `dsh` CLI 路径。
  - **AGY 安全替换**：按内置清单原子替换 `~/.gemini/config/plugins/memloom`，保护符号链接（仅 `unlink` 不删外部源码目录），精准清理 `plugins.json` 中 `memloom`/`dsh-memory` 条目而保留其余第三方插件，宿主 JSON 损坏时 fail-closed 拒写。
  - **DSH 运行态强闸门**：执行任何 DSH 插件变更前强制实时检测 DSH 进程，`running` 或 `uncertain` 一律拦截（不受记忆编辑 `force-unlocked` 影响）；Windows `.cmd` shim 经严格参数白名单校验与 `windowsVerbatimArguments` 安全包装调用。
- **应用内更新与重启后自动联动同步**：
  - 侧边栏底部支持检查 GitHub Releases 最新版本与更新说明；在线下载的 `.exe`、`.zip`、`.tgz` 必须先通过同 Release 的 `SHA256SUMS.txt` 强校验（缺失或不匹配一律删除临时文件并拒用）。
  - Electron Windows 安装版下载并校验新版 NSIS `.exe` 后，将已安装且启用的 AGY、DSH 和 Hermes 目标写入 `desktop-state.json.pendingPluginSync` 并启动安装向导。新版首次启动时同步这些宿主插件，受阻项可重试或忽略。
  - `start:desktop` 免签名本地模式自动只读忽略 `pendingPluginSync`，并支持直接在线校验更新各已安装宿主端插件。
- **安全基线、生产窗口与外观**：
  - Electron 窗口启用单实例锁（`app.requestSingleInstanceLock()`）、`contextIsolation: true`、`nodeIntegration: false`、`sandbox: true`、`webSecurity: true`，移除顶部原生菜单栏及默认 DevTools 调试入口（仅在显式设置 `MEMLOOM_DESKTOP_DEVTOOLS=1` 时开放调试快捷键）；所有 IPC 通道经 `zod` 校验，文件路径与 `dshCliPath` 严格受原生对话框授权登记簿与白名单约束。
  - 内置亮色 / 暗色 / 跟随系统主题与中文 / 英文界面切换，桌面自身状态持久化在 Electron `userData` 目录下的 `desktop-state.json`，不污染任何 `memory.json`。

---

## 跨端迁移与作用域

1. 在「跨端迁移」选择来源、目标和范围。预览会统计记忆与片段，只有片段的作用域也可参与映射。单条和多选迁移只支持合并，不附带片段。
2. 工作区映射到工作区或本机目录。Bot 只能映射到 Bot，可沿用源标识或选择目标已有 Bot。同名时核对括号中的 `bot:<key>`。`profile` 只能属于全局，编辑 Bot 记忆时不能选择画像类型。
3. `merge` 保留目标数据，跳过未映射条目。`replace` 需要完整映射、指定替换范围并确认。目标可为整个库、全局、单个工作区或单个 Bot。确认前请核对范围，特别是默认的整个库。范围内已有片段也会被清除，即使未勾选导入片段。
4. 重复的待导入 ID 或与替换范围外记录的同类 ID 冲突会在删除前中止替换。迁移只传递记忆及所选片段，完整备份需另外保存原库。

## Hermes Profile 管理

- 每个 Hermes Profile 可作为迁移来源或目标。Desktop 将 `<HERMES_ROOT>/memloom/global.json` 与 `<PROFILE_HOME>/memloom/memory.json` 作为一个 Profile 打开，前者存放共享的 `global` 与 `workspace` 记忆，后者存放该 Profile 的 `bot` 记忆与会话片段。
- 旧版 Hermes 库须先在 Hermes 中启动 memloom 完成带备份的双域迁移，再交给 Desktop 管理。使用自定义存储环境变量时，先核对 Desktop 显示的两个路径与 Hermes 实际使用的文件。详见 [Hermes 指南](hermes.md)。
- 「宿主配置」以当前 Profile 为准，显示两个库的路径，并提供 31 项运行配置（含 `recallMode`，切换回 `baseline` 不会自动授权后台模型调用）。改变 Dream 模型相关字段时会同步当前 Profile 的 `config.yaml`。详见 [配置](configuration.md)。
- 可选后台摘要当前只处理通过 Desktop 为 Hermes 新建的单条记忆及正文编辑。Hermes 必须使用固定模型，且 `auxiliary.memloom_dream` 中的供应商和模型必须与已保存设置一致。支持 `ollama`、`vllm`、`llamacpp`，要求显式配置 `http://127.0.0.1:<端口>/v1`。仅直连该地址的 `/chat/completions`，不发送凭据、不跟随重定向、不附带会话历史。授权前请确认本机服务可信。DSH、AGY 和不可验证的路由仅使用本地提取与 Dream 同次摘要。
- 「宿主配置 → 后台摘要」提供本机独立授权查看、开启与撤销。授权绑定目标宿主、Profile、数据根、固定供应商、模型与不含认证信息的服务端点或代理链，不随配置导出、导入或 Profile 复制传递；默认关闭，开启前展示出站字段与费用范围说明。无法核实固定路由或隔离上下文的宿主（例如仅提供模型档位提示的 AGY）禁用开启，仅保留随时撤销与本地提取。
- 对当前 Profile 执行「重建」或「清空全部」时，默认范围为 `bot:<profileName>`。清空确认口令为 `PURGE bot:<profileName>`。选中包含共享域后，操作会影响同一根目录下全部 Profile 可见的全局和工作区记忆，清空确认口令为 `PURGE all`。
- 安装或更新时，插件本体写入共享根目录的 `plugins/memloom`，MCP 配置写入选中的 Profile。目标目录中的 Git 工作区和无法识别的文件会阻止插件替换。可在「宿主配置」选择 Hermes CLI 路径。Desktop 在能精确选择该 Profile 时尝试调用 Hermes CLI。若找不到 CLI、混合大小写等名称或根路径会被 CLI 重新解释，或 CLI 无法找到共享插件，MCP 仍可配置。根据操作提示检查钩子和 `/memloom` 命令是否已启用。
- 卸载时移除选中 Profile 的 memloom MCP 与 Dream 配置，保留记忆、运行时配置及备份。若其他 Profile 仍可能使用共享插件，本体会保留。要停止所选 Profile 的钩子，在其 `config.yaml` 的 `plugins.disabled` 中加入 `memloom/.hermes-plugin`。
- 在线批量更新遇到缺少 Hermes ZIP 的旧 Release 时会跳过 Hermes，其他宿主仍可更新。单独在线安装 Hermes 需要目标 Release 提供该 ZIP 与同版 SHA-256 校验和，也可从已构建的内置产物安装。

## 本地构建与 Windows 打包

### 环境要求

- **源码构建与打包**：Node.js `^24.22.3 || >=26.13.1`、`pnpm`（Windows `win-x64` 构建安装程序 `.exe` 需在 `desktop/` 目录安装 `electron` 与 `electron-builder`）。
- 根目录 `package.json` 的生产依赖、DSH bundle 清单（`pnpm pack:check`）与 AGY 插件产物（`pnpm pack:agy:check`）均与桌面打包工程严格隔离。

### 构建、校验与生成 `.exe`

```bash
# 在仓库根目录安装依赖
pnpm install --frozen-lockfile

# 1. 构建主进程、Preload、Renderer 与 256x256 .ico 图标至 dist/desktop-app/
pnpm run build:desktop

# 2. 构建内置 AGY、DSH 和 Hermes 插件至 dist/desktop-bundled-plugins/
pnpm run build:desktop:plugins

# 3. 校验 dist/desktop-app/ 与 dist/desktop-bundled-plugins/ 产物完整性、版本一致与隔离边界
node scripts/pack-desktop-check.mjs --require-bundled

# 4. 在隔离的 desktop/ 子目录安装 Electron 依赖并打包 Windows NSIS 安装程序 .exe
pnpm --dir desktop install
pnpm --dir desktop run pack:win
```

打包完成后将在 `dist/desktop-release/` 下生成向导式 Windows 安装程序（支持自定义安装路径、创建桌面与开始菜单快捷方式，卸载时保留 `%APPDATA%/memloom-desktop/` 用户数据）：

```text
dist/desktop-release/memloom-desktop-0.6.0-win-x64-setup.exe
```

> [!TIP]
> **Windows 11 智能应用控制（Smart App Control）提示**：本地构建的安装程序 `.exe` 及 Electron 上游预编译 `electron.exe` 均未附带商业 Authenticode 代码签名，在开启 Windows 11 智能应用控制的主机上会被拦截。无需关闭智能应用控制，可直接运行以下命令通过全已签名运行时（官方签名的 `node.exe` 本地受鉴权桥接 + Microsoft 签名的 `msedge.exe --app` 无地址栏独立应用窗口）启动桌面端，并与 Electron 模式共享同一份 `desktop-state.json` 配置（服务保持常驻，关闭应用窗口或按 `Ctrl+C` 后退出）：
>
> ```bash
> pnpm run start:desktop
> ```
>
> 对外分发独立 `.exe` 时需在 `electron-builder` 打包流程接入受信任的商业代码签名证书。

`dist/desktop-app/` 产物结构：

```text
dist/desktop-app/
├── package.json            # name: "memloom-desktop", main: "./main.cjs", private: true
├── main.cjs                # Electron Main 进程单文件 CJS 产物
├── preload.cjs             # Sandboxed Preload 桥接产物
├── local-launcher.mjs      # 已签名 Node + Edge `--app` 本地启动入口
├── assets/
│   └── icon.ico            # 256x256 PNG-in-ICO 应用图标
└── renderer/
    ├── index.html          # 含严格 CSP 的桌面渲染页入口
    ├── index.js            # 捆绑 React 19 与桌面界面的浏览器 IIFE 产物
    ├── local-bridge.js     # 本地受鉴权 HTTP/RPC 浏览器桥接产物
    └── theme.css           # --ml-* 浅/暗双主题 token 与双层浮岛工作台样式
```

内置插件产物目录（`dist/desktop-bundled-plugins/`，通过 Electron `extraResources` 复制到安装目录 `resources/bundled-plugins/`，与 `dist/desktop-app/` 严格隔离）：

```text
dist/desktop-bundled-plugins/
├── manifest.json                 # 版本及各宿主产物路径和 SHA-256
├── agy-plugin/                   # 自包含 AGY 插件目录
├── dsh-bundle/
│   └── memloom-<version>.tgz     # DSH bundle
└── hermes-plugin/
    ├── .hermes-plugin/           # Python 插件源文件与清单
    └── dist/hermes-plugin/       # MCP Server、Hook CLI 与 Skills
```

---

## 已知限制

- **暂仅验证 Windows `win-x64` 安装程序**：macOS 与 Linux 构建目标仅在 `desktop/electron-builder.yml` 中预留注释配置，尚未实机打包验证。
- **不内置外部 LLM 客户端**：桌面端不托管模型 API Key 或直接调用外部模型执行 Dream；聚焦记忆浏览、人工审阅、Dream 历史撤销、备份与跨库迁移。
- **不修改 DSH Profile 配置文件**：`~/.dsh/profiles/*/cordis.patch.yml` 在桌面端仅作提示参考，避免破坏 DSH 多 profile 一致性。
