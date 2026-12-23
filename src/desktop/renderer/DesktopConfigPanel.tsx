/**
 * Host Configuration & Safety Guard workbench:
 * - AGY hosts expose all 24 `AGY_EDITABLE_CONFIG_FIELDS` with detented byte slider,
 *   precision steppers, subagent model selector, safety risk confirmation, floating unsaved bar, and backup/rebuild tools.
 * - DSH hosts expose interactive WriteGuard state machine, snapshot policy, and read-only profile card.
 * @module memloom/desktop/renderer/DesktopConfigPanel
 */
import * as React from 'react'
import { formatMessage, t } from '../../client/locales.ts'
import {
  AGY_EDITABLE_CONFIG_FIELDS,
  HERMES_EDITABLE_CONFIG_FIELDS,
  MEMORY_CONFIG_DEFAULTS,
  type DreamSubagentModel,
  type MemoryConfig,
  type ResolvedMemoryConfig,
} from '../../core/config.ts'
import { botScopeKey, normalizeBotKey } from '../../core/workspace.ts'
import { HERMES_REASONING_EFFORTS } from '../../hermes/reasoning-efforts.ts'
import { compareSemver } from '../bridge-shared.ts'
import type {
  DesktopAppInfo,
  DesktopBridgeApi,
  SummaryConsentStatus,
  SummaryRoute,
} from '../ipc-contract.ts'
import type { DesktopClientConfigResult, DesktopClientInfo } from '../multi-service.ts'
import type { DshProfileSummary } from '../plugin-manager.ts'
import type { DesktopPreferences } from '../registry.ts'
import type { WriteGuardSnapshot } from '../write-guard.ts'
import { desktopErrorText, isExternalChangeError, unwrapIpc } from './desktop-locales.ts'
import {
  Button,
  DetentedSlider,
  Dropdown,
  EmptyBlock,
  HostLogo,
  hostColorVars,
  Icons,
  Modal,
  NumericStepper,
  SegmentedControl,
  Switch,
  TextField,
} from './ui.tsx'

const h = React.createElement
const MS_PER_SECOND = 1_000

export interface DesktopConfigPanelProps {
  readonly bridge: DesktopBridgeApi
  readonly clients: readonly DesktopClientInfo[]
  readonly guardSnapshot?: WriteGuardSnapshot
  readonly appInfo?: DesktopAppInfo
  readonly dshCliPath?: string
  readonly hermesCliPath?: string
  readonly refreshToken: number
  readonly banners?: React.ReactNode
  readonly onRecheckGuard: () => Promise<void>
  readonly onRequestUnlockDsh: () => void
  readonly onRelockDsh: () => Promise<void>
  readonly onDataChanged: () => Promise<void>
  readonly onPreferencesChanged?: (prefs: DesktopPreferences) => void
  readonly onExternalChange: () => void
  readonly onNotify: (message: string, tone?: 'info' | 'success' | 'warn' | 'danger') => void
}

interface DesktopConfigDraft {
  enabled: boolean
  indexMaxBytes: number
  autoCaptureEpisodes: boolean
  autoDream: boolean
  autoAcceptProposals: boolean
  dreamIdleDelaySec: number
  autoDreamMinIntervalSec: number
  dreamModelMode: 'follow-session' | 'fixed'
  dreamProvider: string
  dreamModel: string
  dreamReasoningEffort: string
  dreamMaxTokens: number
  dreamMaxSessionsPerRun: number
  dreamSubagentModel: DreamSubagentModel
  dreamMaxEpisodes: number
  dreamLookbackDays: number
  dreamProcessingTimeoutMs: number
  refreshIndexOnChange: boolean
  recallMode: 'turn' | 'baseline'
  refreshMinIntervalMs: number
  refreshMaxBytes: number
  refreshResetBytes: number
  worklogCapture: 'significant' | 'off'
  worklogRetentionDays: number
  episodeRetentionDays: number
  archivePurgePolicy: 'manual' | 'after-export' | 'age'
  archiveRetentionDays: number
  rebuildLookbackDays: number
  injectForSubagents: boolean
  redactSecrets: boolean
  searchLimit: number
}

function draftFromResolved(config?: ResolvedMemoryConfig): DesktopConfigDraft {
  const c: ResolvedMemoryConfig = config ?? MEMORY_CONFIG_DEFAULTS
  return {
    enabled: c.enabled,
    indexMaxBytes: c.indexMaxBytes,
    autoCaptureEpisodes: c.autoCaptureEpisodes,
    autoDream: c.autoDream,
    autoAcceptProposals: c.autoAcceptProposals,
    dreamIdleDelaySec: Math.max(0, Math.round(c.dreamIdleDelayMs / MS_PER_SECOND)),
    autoDreamMinIntervalSec: Math.max(0, Math.round(c.autoDreamMinIntervalMs / MS_PER_SECOND)),
    dreamModelMode: c.dreamModelMode,
    dreamProvider: c.dreamProvider ?? '',
    dreamModel: c.dreamModel ?? '',
    dreamReasoningEffort: c.dreamReasoningEffort ?? '',
    dreamMaxTokens: c.dreamMaxTokens,
    dreamMaxSessionsPerRun: c.dreamMaxSessionsPerRun,
    dreamSubagentModel: c.dreamSubagentModel,
    dreamMaxEpisodes: c.dreamMaxEpisodes,
    dreamLookbackDays: c.dreamLookbackDays,
    dreamProcessingTimeoutMs: c.dreamProcessingTimeoutMs,
    refreshIndexOnChange: c.refreshIndexOnChange,
    recallMode: c.recallMode === 'baseline' ? 'baseline' : 'turn',
    refreshMinIntervalMs: c.refreshMinIntervalMs,
    refreshMaxBytes: c.refreshMaxBytes,
    refreshResetBytes: c.refreshResetBytes,
    worklogCapture: c.worklogCapture,
    worklogRetentionDays: c.worklogRetentionDays,
    episodeRetentionDays: c.episodeRetentionDays,
    archivePurgePolicy: c.archivePurgePolicy,
    archiveRetentionDays: c.archiveRetentionDays,
    rebuildLookbackDays: c.rebuildLookbackDays,
    injectForSubagents: c.injectForSubagents,
    redactSecrets: c.redactSecrets,
    searchLimit: c.searchLimit,
  }
}

function configValues(draft: DesktopConfigDraft): MemoryConfig {
  return {
    enabled: draft.enabled,
    indexMaxBytes: draft.indexMaxBytes,
    autoCaptureEpisodes: draft.autoCaptureEpisodes,
    autoDream: draft.autoDream,
    autoAcceptProposals: draft.autoAcceptProposals,
    dreamIdleDelayMs: draft.dreamIdleDelaySec * MS_PER_SECOND,
    autoDreamMinIntervalMs: draft.autoDreamMinIntervalSec * MS_PER_SECOND,
    dreamModelMode: draft.dreamModelMode,
    dreamProvider: draft.dreamProvider.trim(),
    dreamModel: draft.dreamModel.trim(),
    dreamReasoningEffort: draft.dreamReasoningEffort,
    dreamMaxTokens: draft.dreamMaxTokens,
    dreamMaxSessionsPerRun: draft.dreamMaxSessionsPerRun,
    dreamSubagentModel: draft.dreamSubagentModel,
    dreamMaxEpisodes: draft.dreamMaxEpisodes,
    dreamLookbackDays: draft.dreamLookbackDays,
    dreamProcessingTimeoutMs: draft.dreamProcessingTimeoutMs,
    refreshIndexOnChange: draft.refreshIndexOnChange,
    recallMode: draft.recallMode,
    refreshMinIntervalMs: draft.refreshMinIntervalMs,
    refreshMaxBytes: draft.refreshMaxBytes,
    refreshResetBytes: draft.refreshResetBytes,
    worklogCapture: draft.worklogCapture,
    worklogRetentionDays: draft.worklogRetentionDays,
    episodeRetentionDays: draft.episodeRetentionDays,
    archivePurgePolicy: draft.archivePurgePolicy,
    archiveRetentionDays: draft.archiveRetentionDays,
    rebuildLookbackDays: draft.rebuildLookbackDays,
    injectForSubagents: draft.injectForSubagents,
    redactSecrets: draft.redactSecrets,
    searchLimit: draft.searchLimit,
  }
}

function countDiffs(a: DesktopConfigDraft, b: DesktopConfigDraft): number {
  let count = 0
  for (const k of Object.keys(a) as Array<keyof DesktopConfigDraft>) {
    if (a[k] !== b[k]) count += 1
  }
  return count
}

function SettingRow(props: {
  readonly label: string
  readonly hint?: string
  readonly dim?: boolean
  readonly control: React.ReactNode
}): React.ReactElement {
  return h(
    'div',
    { className: 'ml-switch-row', ...(props.dim === true ? { 'data-dim': 'true' } : {}) },
    h(
      'div',
      { className: 'ml-switch-text' },
      h('span', { className: 'ml-switch-label' }, props.label),
      props.hint !== undefined && props.hint !== ''
        ? h('span', { className: 'ml-switch-hint' }, props.hint)
        : null,
    ),
    props.control,
  )
}

export function DesktopConfigPanel(props: DesktopConfigPanelProps): React.ReactElement {
  const { bridge, clients, guardSnapshot, refreshToken } = props
  const [hostId, setHostId] = React.useState<string>(
    () => clients.find((c) => c.kind === 'agy')?.id ?? clients[0]?.id ?? '',
  )
  const [configResult, setConfigResult] = React.useState<DesktopClientConfigResult | undefined>(
    undefined,
  )
  const [loading, setLoading] = React.useState(true)
  const [draft, setDraft] = React.useState<DesktopConfigDraft>(() => draftFromResolved())
  const [saving, setSaving] = React.useState(false)
  const [riskConfirm, setRiskConfirm] = React.useState<{
    readonly clientId: string
    readonly warnings: readonly string[]
  }>()
  const [maintenanceConfirm, setMaintenanceConfirm] = React.useState<{
    readonly clientId: string
    readonly action: 'rebuild' | 'purge'
  }>()
  const [includeShared, setIncludeShared] = React.useState(false)
  const [purgeConfirmation, setPurgeConfirmation] = React.useState('')
  const [dshProfiles, setDshProfiles] = React.useState<DshProfileSummary[]>([])
  const [selectedDshProfile, setSelectedDshProfile] = React.useState<string>('desktop')
  const [pluginWarnings, setPluginWarnings] = React.useState<readonly string[]>([])
  const [pluginBusy, setPluginBusy] = React.useState(false)
  const [consentStatus, setConsentStatus] = React.useState<SummaryConsentStatus | undefined>(
    undefined,
  )
  const [consentConfirmOpen, setConsentConfirmOpen] = React.useState(false)
  const [consentBusy, setConsentBusy] = React.useState(false)
  const [pluginConfirm, setPluginConfirm] = React.useState<
    | {
        readonly clientId: string
        readonly kind: 'agy' | 'dsh' | 'hermes'
        readonly action: 'install' | 'uninstall'
        readonly profileName?: string
      }
    | undefined
  >(undefined)

  React.useEffect(() => {
    if (hostId === '' || !clients.some((c) => c.id === hostId)) {
      const fallback = clients.find((c) => c.kind === 'agy')?.id ?? clients[0]?.id ?? ''
      if (fallback !== '') setHostId(fallback)
    }
  }, [hostId, clients])

  const activeClient = clients.find((c) => c.id === hostId)
  const activeClientId = activeClient?.id
  const activeClientIdRef = React.useRef(activeClientId)
  activeClientIdRef.current = activeClientId
  const riskWarnings = riskConfirm?.clientId === activeClientId ? riskConfirm?.warnings : undefined
  const maintModal =
    maintenanceConfirm?.clientId === activeClientId ? maintenanceConfirm?.action : undefined
  const selectedPluginConfirm =
    pluginConfirm?.clientId === activeClientId ? pluginConfirm : undefined

  const requestedSummaryRoute = React.useMemo<SummaryRoute | undefined>(() => {
    if (activeClient === undefined) return undefined
    const provider =
      activeClient.kind === 'agy'
        ? 'inherit'
        : draft.dreamModelMode === 'fixed'
          ? draft.dreamProvider.trim()
          : 'follow-session'
    const model =
      activeClient.kind === 'agy'
        ? draft.dreamSubagentModel
        : draft.dreamModelMode === 'fixed'
          ? draft.dreamModel.trim()
          : 'follow-session'
    return {
      host: activeClient.kind,
      profile: activeClient.profileName ?? 'default',
      root: activeClient.storePath,
      provider,
      model,
      destination: '',
    }
  }, [
    activeClient,
    draft.dreamModel,
    draft.dreamModelMode,
    draft.dreamProvider,
    draft.dreamSubagentModel,
  ])

  const activeSummaryRoute =
    consentStatus?.route.root === activeClient?.storePath
      ? (consentStatus?.route ?? requestedSummaryRoute)
      : requestedSummaryRoute
  React.useEffect(() => {
    if (activeClient === undefined || requestedSummaryRoute === undefined) {
      setConsentStatus(undefined)
      return undefined
    }
    if (typeof bridge.summaryConsent?.get !== 'function') {
      setConsentStatus({ route: requestedSummaryRoute, enabled: false, verifiable: false })
      return undefined
    }
    setConsentStatus(undefined)
    setConsentConfirmOpen(false)
    let cancelled = false
    void bridge.summaryConsent
      .get({ clientId: activeClient.id, route: requestedSummaryRoute })
      .then((res) => {
        if (!cancelled && res.ok) setConsentStatus(res.value)
      })
      .catch(() => {
        if (!cancelled) {
          setConsentStatus({ route: requestedSummaryRoute, enabled: false, verifiable: false })
        }
      })
    return () => {
      cancelled = true
    }
  }, [activeClient, requestedSummaryRoute, bridge, refreshToken])

  const handleSetSummaryConsent = async (enabled: boolean): Promise<void> => {
    if (activeClient === undefined || activeSummaryRoute === undefined || consentBusy) return
    if (typeof bridge.summaryConsent?.set !== 'function') return
    setConsentBusy(true)
    try {
      const next = unwrapIpc(
        await bridge.summaryConsent.set({
          clientId: activeClient.id,
          route: activeSummaryRoute,
          enabled,
        }),
      )
      setConsentStatus(next)
      setConsentConfirmOpen(false)
      props.onNotify(
        t(enabled ? 'desktop.summaryConsent.enabledToast' : 'desktop.summaryConsent.revokedToast'),
        enabled ? 'success' : 'info',
      )
    } catch (err) {
      props.onNotify(desktopErrorText(err), 'danger')
    } finally {
      setConsentBusy(false)
    }
  }

  React.useEffect(() => {
    setRiskConfirm(undefined)
    setMaintenanceConfirm(undefined)
    setPluginConfirm(undefined)
    setPluginWarnings([])
    setConsentConfirmOpen(false)
  }, [activeClientId])
  const hermesProfileName = activeClient?.kind === 'hermes' ? activeClient.profileName : undefined
  const hermesBotKey = hermesProfileName === undefined ? '' : normalizeBotKey(hermesProfileName)
  const maintenanceScope =
    hermesBotKey !== '' && !includeShared ? { botKey: hermesBotKey } : ('all' as const)
  const purgePhrase = 'PURGE ' + (maintenanceScope === 'all' ? 'all' : botScopeKey(hermesBotKey))
  const canMaintain =
    activeClient?.writable === true && (activeClient.kind !== 'hermes' || hermesBotKey !== '')

  const openMaintenance = (action: 'rebuild' | 'purge'): void => {
    if (activeClientId === undefined || !canMaintain || saving) return
    setIncludeShared(false)
    setPurgeConfirmation('')
    setMaintenanceConfirm({ clientId: activeClientId, action })
  }

  const draftRef = React.useRef(draft)
  draftRef.current = draft
  const loadedHostIdRef = React.useRef<string | undefined>(undefined)
  const loadedBaselineRef = React.useRef<DesktopConfigDraft>(draftFromResolved())
  const configReadVersion = React.useRef(0)

  React.useEffect(() => {
    if (activeClient === undefined) {
      setLoading(false)
      return undefined
    }
    let cancelled = false
    const readVersion = ++configReadVersion.current
    setLoading(true)
    setRiskConfirm(undefined)
    void bridge.memory
      .getConfig({ clientId: activeClient.id })
      .then((res) => {
        if (cancelled || readVersion !== configReadVersion.current) return
        const val = unwrapIpc(res)
        const nextBaseline = draftFromResolved(val.config)
        const sameHost = loadedHostIdRef.current === activeClient.id
        const previousBaseline = loadedBaselineRef.current
        const previousDraft = draftRef.current
        const pendingChanges = sameHost
          ? Object.fromEntries(
              (Object.keys(previousDraft) as Array<keyof DesktopConfigDraft>)
                .filter((field) => previousDraft[field] !== previousBaseline[field])
                .map((field) => [field, previousDraft[field]]),
            )
          : {}
        loadedHostIdRef.current = activeClient.id
        loadedBaselineRef.current = nextBaseline
        setConfigResult(val)
        setDraft({ ...nextBaseline, ...pendingChanges })
      })
      .catch(() => {
        if (!cancelled && readVersion === configReadVersion.current) setConfigResult(undefined)
      })
      .finally(() => {
        if (!cancelled && readVersion === configReadVersion.current) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [bridge, activeClient, refreshToken])

  const loadDshProfiles = React.useCallback(async (): Promise<void> => {
    try {
      const list = unwrapIpc(await bridge.plugins.listDshProfiles())
      setDshProfiles(list)
      setSelectedDshProfile((cur) => {
        if (list.some((p) => p.name === cur)) return cur
        const desktop = list.find((p) => p.name === 'desktop')
        return desktop?.name ?? list[0]?.name ?? 'desktop'
      })
    } catch {
      setDshProfiles([])
    }
  }, [bridge])

  React.useEffect(() => {
    if (activeClient?.kind === 'dsh') {
      void loadDshProfiles()
    }
  }, [activeClient?.kind, loadDshProfiles, refreshToken])

  const baseline = React.useMemo(() => draftFromResolved(configResult?.config), [configResult])
  const isCurrentConfig = activeClientId !== undefined && loadedHostIdRef.current === activeClientId
  const dirtyCount =
    isCurrentConfig && configResult?.editable === true ? countDiffs(draft, baseline) : 0

  const editableFields =
    configResult?.editableFields ??
    (activeClient?.kind === 'hermes' ? HERMES_EDITABLE_CONFIG_FIELDS : AGY_EDITABLE_CONFIG_FIELDS)
  const showSetting = (
    field: keyof MemoryConfig,
    control: React.ReactNode,
    divider = false,
  ): React.ReactNode => {
    if (!editableFields.includes(field)) return null
    return divider
      ? h('div', { style: { borderTop: '1px solid var(--ml-border)' } }, control)
      : control
  }
  const textSetting = (field: 'dreamProvider' | 'dreamModel', label: string): React.ReactNode =>
    showSetting(
      field,
      h(TextField, {
        label: t(label),
        value: draft[field],
        disabled: saving,
        onChange: (value) => updateDraft({ [field]: value }),
      }),
    )
  const numberSetting = (
    field: 'dreamMaxTokens' | 'dreamMaxSessionsPerRun',
    label: string,
  ): React.ReactNode =>
    showSetting(
      field,
      h(SettingRow, {
        label: t(label),
        control: h(NumericStepper, {
          label: t(label),
          value: draft[field],
          min: 0,
          disabled: saving,
          onChange: (value) => updateDraft({ [field]: value }),
        }),
      }),
    )

  const updateDraft = (patch: Partial<DesktopConfigDraft>): void => {
    setRiskConfirm(undefined)
    setDraft((cur) => ({ ...cur, ...patch }))
  }

  const saveConfig = async (confirmed = false): Promise<void> => {
    if (
      activeClient === undefined ||
      activeClientIdRef.current !== activeClient.id ||
      !isCurrentConfig ||
      loading ||
      saving ||
      configResult?.editable !== true
    )
      return
    if (confirmed && riskConfirm?.clientId !== activeClient.id) return
    if (!confirmed) {
      const warnings: string[] = []
      if (baseline.redactSecrets && !draft.redactSecrets)
        warnings.push(t('config.confirmDisableRedact'))
      if (!baseline.autoAcceptProposals && draft.autoAcceptProposals)
        warnings.push(t('desktop.config.confirmAutoAccept'))
      if (!baseline.injectForSubagents && draft.injectForSubagents)
        warnings.push(t('desktop.config.confirmInjectSubagents'))
      if (warnings.length > 0) {
        setRiskConfirm({ clientId: activeClient.id, warnings })
        return
      }
    }

    setRiskConfirm(undefined)
    setSaving(true)
    try {
      const values = configValues(draft)
      const previousValues = configValues(baseline)
      const patch: Partial<MemoryConfig> = Object.fromEntries(
        editableFields
          .filter(
            (field) =>
              values[field] !== undefined && (!isHermes || values[field] !== previousValues[field]),
          )
          .map((field) => [field, values[field]]),
      )
      const next = unwrapIpc(await bridge.memory.updateConfig({ clientId: activeClient.id, patch }))
      const savedDraft = draftFromResolved(next.config)
      if (activeClientIdRef.current === activeClient.id) {
        configReadVersion.current += 1
        setLoading(false)
        loadedBaselineRef.current = savedDraft
        setConfigResult(next)
        setDraft(savedDraft)
      }
      if (patch.enabled !== undefined && patch.enabled !== baseline.enabled) {
        await props.onDataChanged()
      }
      props.onNotify(t('config.saved'), 'success')
    } catch (err) {
      props.onNotify(`${t('config.saveFailed')} ${desktopErrorText(err)}`, 'danger')
    } finally {
      setSaving(false)
    }
  }

  const handleExport = async (): Promise<void> => {
    if (activeClient === undefined) return
    try {
      const exported = unwrapIpc(
        await bridge.memory.export({ clientId: activeClient.id, scope: 'all' }),
      )
      const stamp = new Date().toISOString().replace(/[:.]/g, '-')
      const savedPath = unwrapIpc(
        await bridge.dialog.saveExportJson({
          defaultFileName: `memloom-${activeClient.id}-${stamp}.json`,
          content: JSON.stringify(exported, null, 2),
        }),
      )
      if (savedPath !== null) {
        props.onNotify(
          formatMessage('desktop.transfer.exportSaved', { path: savedPath }),
          'success',
        )
      }
    } catch (err) {
      props.onNotify(desktopErrorText(err), 'danger')
    }
  }

  const handleImport = async (): Promise<void> => {
    if (activeClient === undefined || !activeClient.writable) return
    try {
      const picked = unwrapIpc(await bridge.dialog.pickImportJson())
      if (picked === null) return
      const payload = JSON.parse(picked.content)
      const report = unwrapIpc(
        await bridge.memory.import({
          clientId: activeClient.id,
          payload,
          options: { mode: 'merge', targetScope: 'all' },
        }),
      )
      await props.onDataChanged()
      props.onNotify(
        formatMessage('transfer.report', {
          created: report.created,
          skipped: report.skipped,
          replaced: report.replaced,
        }),
        'success',
      )
    } catch (err) {
      if (isExternalChangeError(err)) props.onExternalChange()
      props.onNotify(desktopErrorText(err), 'danger')
    }
  }

  const handleConfirmMaintenance = async (): Promise<void> => {
    if (
      activeClient === undefined ||
      activeClientIdRef.current !== activeClient.id ||
      !canMaintain ||
      maintModal === undefined ||
      saving
    )
      return
    if (
      maintModal === 'purge' &&
      activeClient.kind === 'hermes' &&
      purgeConfirmation !== purgePhrase
    )
      return
    setSaving(true)
    try {
      if (maintModal === 'rebuild') {
        unwrapIpc(
          await bridge.memory.rebuild({
            clientId: activeClient.id,
            scope: maintenanceScope,
            confirm: true,
          }),
        )
        props.onNotify(t('desktop.config.rebuildDone'), 'success')
      } else {
        unwrapIpc(
          await bridge.memory.purgeAll({
            clientId: activeClient.id,
            scope: maintenanceScope,
            confirmText: purgePhrase,
          }),
        )
        props.onNotify(t('desktop.config.purgeDone'), 'warn')
      }
      setMaintenanceConfirm(undefined)
      await props.onDataChanged()
    } catch (err) {
      if (isExternalChangeError(err)) props.onExternalChange()
      props.onNotify(desktopErrorText(err), 'danger')
    } finally {
      setSaving(false)
    }
  }

  const handleExecutePluginConfirm = async (): Promise<void> => {
    if (
      selectedPluginConfirm === undefined ||
      activeClientIdRef.current !== selectedPluginConfirm.clientId ||
      pluginBusy
    )
      return
    setPluginBusy(true)
    try {
      const target = {
        kind: selectedPluginConfirm.kind,
        ...(selectedPluginConfirm.profileName !== undefined
          ? { profileName: selectedPluginConfirm.profileName }
          : {}),
      }
      const installing = selectedPluginConfirm.action === 'install'
      const source = props.appInfo?.bundledPluginsAvailable === false ? 'online' : 'bundled'
      const result = unwrapIpc(
        await (installing
          ? bridge.plugins.install({ ...target, source })
          : bridge.plugins.uninstall(target)),
      )
      props.onNotify(
        t(installing ? 'desktop.plugin.installSuccess' : 'desktop.plugin.uninstallSuccess'),
        'success',
      )
      if (activeClientIdRef.current === selectedPluginConfirm.clientId) {
        setPluginWarnings(result.warnings)
      }
      setPluginConfirm(undefined)
      await props.onDataChanged()
      if (selectedPluginConfirm.kind === 'dsh') {
        await loadDshProfiles()
      }
    } catch (err) {
      props.onNotify(desktopErrorText(err), 'danger')
    } finally {
      setPluginBusy(false)
    }
  }

  const isHermes = activeClient?.kind === 'hermes'
  const cliLabel = isHermes ? 'desktop.plugin.hermesCli' : 'desktop.plugin.dshCli'
  const cliPath = isHermes ? props.hermesCliPath : props.dshCliPath

  const updateCliPath = async (picked: string | null): Promise<void> => {
    const updated = unwrapIpc(
      await bridge.app.updatePreferences(
        isHermes ? { hermesCliPath: picked } : { dshCliPath: picked },
      ),
    )
    props.onPreferencesChanged?.(updated)
    props.onNotify(
      t(cliLabel + (picked === null ? 'Cleared' : 'Saved')),
      picked === null ? 'info' : 'success',
    )
  }

  const handlePickCli = async (): Promise<void> => {
    try {
      const picked = unwrapIpc(
        await (isHermes ? bridge.dialog.pickHermesCli() : bridge.dialog.pickDshCli()),
      )
      if (picked === null) return
      await updateCliPath(picked)
    } catch (err) {
      props.onNotify(desktopErrorText(err), 'danger')
    }
  }

  const handleClearCli = async (): Promise<void> => {
    try {
      await updateCliPath(null)
    } catch (err) {
      props.onNotify(desktopErrorText(err), 'danger')
    }
  }

  const isLockedDsh = guardSnapshot?.mode === 'readonly-dsh-running'
  const isDshRunningOrUncertain = Boolean(guardSnapshot?.dshRunning || guardSnapshot?.uncertain)
  const appVersion = props.appInfo?.version
  const activeDshProfile = dshProfiles.find((p) => p.name === selectedDshProfile)
  const effectivePluginStatus =
    activeClient?.kind === 'dsh' && activeDshProfile !== undefined
      ? activeDshProfile.pluginStatus
      : activeClient?.pluginStatus
  const isPluginOutdated =
    effectivePluginStatus?.installed === true &&
    effectivePluginStatus.version !== undefined &&
    appVersion !== undefined &&
    compareSemver(effectivePluginStatus.version, appVersion) < 0

  const pluginActionDisabled =
    pluginBusy ||
    (isHermes && hermesProfileName === undefined) ||
    (activeClient?.kind === 'dsh' && (isDshRunningOrUncertain || dshProfiles.length === 0))
  const openPluginConfirm = (action: 'install' | 'uninstall'): void => {
    if (activeClient === undefined || activeClient.kind === 'custom' || pluginActionDisabled) return
    const profileName = activeClient.kind === 'dsh' ? selectedDshProfile : hermesProfileName
    setPluginWarnings([])
    setPluginConfirm({
      clientId: activeClient.id,
      kind: activeClient.kind,
      action,
      ...(profileName === undefined ? {} : { profileName }),
    })
  }

  return h(
    React.Fragment,
    null,
    h(
      'header',
      { className: 'ml-stage-header' },
      h(
        'div',
        { className: 'ml-stage-title-group' },
        h('h1', { className: 'ml-stage-title' }, t('desktop.nav.config')),
        clients.length > 0
          ? h(SegmentedControl<string>, {
              label: t('desktop.filter.hostPrefix'),
              role: 'tablist',
              value: hostId,
              onChange: (next) => {
                if (saving || pluginBusy || maintModal !== undefined || pluginConfirm !== undefined)
                  return
                setPluginWarnings([])
                setHostId(next)
              },
              items: clients.map((c) => ({
                id: c.id,
                label: h(
                  'span',
                  { style: { display: 'inline-flex', alignItems: 'center', gap: '6px' } },
                  h(HostLogo, { kind: c.kind, size: 14 }),
                  h('span', null, c.name),
                ),
              })),
            })
          : null,
      ),
    ),

    props.banners ?? null,

    h(
      'div',
      { className: 'ml-scroll-canvas ml-scroll' },
      loading || (activeClient !== undefined && !isCurrentConfig && configResult !== undefined)
        ? h(EmptyBlock, { title: t('state.loading') })
        : activeClient === undefined
          ? h(EmptyBlock, { title: t('desktop.aggregate.noClients') })
          : h(
              'div',
              { className: 'ml-canvas-container', style: { paddingBottom: '68px' } },

              // Store path card
              h(
                'div',
                {
                  className: 'ml-surface-card',
                  style: {
                    padding: '16px 20px',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: '16px',
                  },
                },
                h(
                  'div',
                  { style: { minWidth: 0 } },
                  h(
                    'div',
                    {
                      style: {
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '8px',
                        fontSize: '13px',
                        fontWeight: 600,
                      },
                    },
                    h(HostLogo, { kind: activeClient.kind, size: 16 }),
                    h('span', null, activeClient.name),
                  ),
                  h(
                    'div',
                    {
                      className: 'ml-mono',
                      style: {
                        fontSize: '12px',
                        color: 'var(--ml-text-secondary)',
                        marginTop: '2px',
                        wordBreak: 'break-all',
                      },
                    },
                    isHermes ? h('span', null, t('desktop.config.hermesPrivateStore') + ' ') : null,
                    h('span', null, activeClient.storePath),
                  ),
                  isHermes && activeClient.globalStorePath !== undefined
                    ? h(
                        'div',
                        {
                          className: 'ml-mono',
                          style: {
                            fontSize: '12px',
                            color: 'var(--ml-text-secondary)',
                            marginTop: '2px',
                            wordBreak: 'break-all',
                          },
                        },
                        h('span', null, t('desktop.config.hermesSharedStore') + ' '),
                        h('span', null, activeClient.globalStorePath),
                      )
                    : null,
                  effectivePluginStatus !== undefined
                    ? h(
                        'div',
                        {
                          style: {
                            fontSize: '12px',
                            color: 'var(--ml-text-muted)',
                            marginTop: '6px',
                            lineHeight: 1.5,
                            wordBreak: 'break-all',
                          },
                        },
                        effectivePluginStatus.installPath !== undefined
                          ? `${t('desktop.plugin.installPathLabel')}: ${effectivePluginStatus.installPath}`
                          : effectivePluginStatus.state === 'not-installed'
                            ? activeClient.kind === 'dsh'
                              ? t('desktop.plugin.notInstalledHintDsh')
                              : isHermes
                                ? t('desktop.plugin.notInstalledHintHermes')
                                : t('desktop.plugin.notInstalledHintAgy')
                            : (effectivePluginStatus.detail ?? ''),
                        effectivePluginStatus.state === 'disabled' &&
                          effectivePluginStatus.installPath !== undefined &&
                          effectivePluginStatus.detail !== undefined
                          ? ` (${effectivePluginStatus.detail})`
                          : null,
                      )
                    : null,
                ),
                h(
                  'div',
                  {
                    style: {
                      display: 'flex',
                      alignItems: 'center',
                      gap: '8px',
                      flexWrap: 'wrap',
                      justifyContent: 'flex-end',
                      flex: 'none',
                    },
                  },
                  effectivePluginStatus !== undefined
                    ? h(
                        'span',
                        {
                          'data-plugin-state': effectivePluginStatus.state,
                          style: {
                            padding: '4px 10px',
                            borderRadius: '7px',
                            fontSize: '12px',
                            fontWeight: 500,
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: '6px',
                            background:
                              effectivePluginStatus.state === 'enabled'
                                ? 'var(--ml-success-soft)'
                                : effectivePluginStatus.state === 'disabled'
                                  ? 'var(--ml-warn-soft)'
                                  : 'var(--ml-recessed)',
                            color:
                              effectivePluginStatus.state === 'enabled'
                                ? 'var(--ml-success)'
                                : effectivePluginStatus.state === 'disabled'
                                  ? 'var(--ml-warn)'
                                  : 'var(--ml-text-muted)',
                          },
                        },
                        h('span', {
                          className: 'ml-host-dot',
                          style: {
                            background:
                              effectivePluginStatus.state === 'enabled'
                                ? 'var(--ml-success)'
                                : effectivePluginStatus.state === 'disabled'
                                  ? 'var(--ml-warn)'
                                  : 'var(--ml-text-muted)',
                          },
                        }),
                        effectivePluginStatus.state === 'enabled'
                          ? `${t('desktop.plugin.enabled')}${effectivePluginStatus.version !== undefined ? ` v${effectivePluginStatus.version}` : ''}`
                          : effectivePluginStatus.state === 'disabled'
                            ? `${t('desktop.plugin.disabled')}${effectivePluginStatus.version !== undefined ? ` v${effectivePluginStatus.version}` : ''}`
                            : t('desktop.plugin.notInstalled'),
                      )
                    : null,
                  h(
                    'span',
                    {
                      style: {
                        padding: '4px 10px',
                        borderRadius: '7px',
                        fontSize: '12px',
                        fontWeight: 500,
                        flex: 'none',
                        background: hostColorVars(activeClient.kind).soft,
                        color: hostColorVars(activeClient.kind).color,
                      },
                    },
                    activeClient.kind === 'dsh'
                      ? t('desktop.config.dshStoreMeta')
                      : activeClient.kind === 'agy'
                        ? t('desktop.config.agyStoreMeta')
                        : isHermes
                          ? t('desktop.config.hermesStoreMeta')
                          : activeClient.kind,
                  ),
                ),
              ),

              // Host plugin lifecycle
              activeClient.kind !== 'custom'
                ? h(
                    'div',
                    {
                      className: 'ml-surface-card',
                      style: {
                        padding: '16px 20px',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: '12px',
                      },
                    },
                    h(
                      'div',
                      {
                        style: {
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: '12px',
                          flexWrap: 'wrap',
                        },
                      },
                      h(
                        'div',
                        {
                          style: {
                            display: 'flex',
                            alignItems: 'center',
                            gap: '10px',
                            flexWrap: 'wrap',
                          },
                        },
                        h(
                          'span',
                          { style: { fontSize: '13px', fontWeight: 600 } },
                          t('desktop.plugin.cardTitle'),
                        ),
                        activeClient.kind === 'dsh' && dshProfiles.length > 0
                          ? h(Dropdown, {
                              label: t('desktop.plugin.dshProfileLabel'),
                              prefix: t('desktop.plugin.dshProfileLabel'),
                              value: selectedDshProfile,
                              onChange: setSelectedDshProfile,
                              options: dshProfiles.map((p) => ({
                                value: p.name,
                                label:
                                  p.pluginStatus.installed && p.pluginStatus.version !== undefined
                                    ? `${p.name} (v${p.pluginStatus.version})`
                                    : p.name,
                              })),
                            })
                          : null,
                      ),
                      h(
                        'div',
                        {
                          style: {
                            display: 'flex',
                            alignItems: 'center',
                            gap: '8px',
                            flexWrap: 'wrap',
                          },
                        },
                        !effectivePluginStatus?.installed
                          ? h(
                              Button,
                              {
                                size: 'sm',
                                variant: 'primary',
                                disabled: pluginActionDisabled,
                                onClick: () => openPluginConfirm('install'),
                              },
                              t('desktop.plugin.installBtn'),
                            )
                          : null,
                        (isPluginOutdated && appVersion !== undefined) ||
                          (isHermes && effectivePluginStatus?.installed === true)
                          ? h(
                              Button,
                              {
                                size: 'sm',
                                variant: 'primary',
                                disabled: pluginActionDisabled,
                                onClick: () => openPluginConfirm('install'),
                              },
                              isPluginOutdated && appVersion !== undefined
                                ? formatMessage('desktop.plugin.syncBtn', { version: appVersion })
                                : t('desktop.plugin.reinstallBtn'),
                            )
                          : null,
                        effectivePluginStatus?.installed
                          ? h(
                              Button,
                              {
                                size: 'sm',
                                variant: 'danger',
                                disabled: pluginActionDisabled,
                                onClick: () => openPluginConfirm('uninstall'),
                              },
                              t('desktop.plugin.uninstallBtn'),
                            )
                          : null,
                      ),
                    ),
                    activeClient.kind === 'dsh' && dshProfiles.length === 0
                      ? h(
                          'div',
                          { style: { fontSize: '12px', color: 'var(--ml-text-muted)' } },
                          t('desktop.plugin.noDshProfiles'),
                        )
                      : null,
                    activeClient.kind === 'dsh' && isDshRunningOrUncertain
                      ? h(
                          'div',
                          { style: { fontSize: '12px', color: 'var(--ml-warn)' } },
                          t('desktop.plugin.dshRunningBlock'),
                        )
                      : null,
                    pluginWarnings.length > 0
                      ? h(
                          'div',
                          { role: 'status', style: { color: 'var(--ml-warn)', fontSize: '12px' } },
                          pluginWarnings.join(' '),
                        )
                      : null,
                    activeClient.kind === 'dsh' || isHermes
                      ? h(
                          'div',
                          {
                            style: {
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                              gap: '10px',
                              paddingTop: '8px',
                              borderTop: '1px solid var(--ml-border)',
                              flexWrap: 'wrap',
                            },
                          },
                          h(
                            'div',
                            {
                              style: {
                                fontSize: '12px',
                                color: 'var(--ml-text-secondary)',
                                minWidth: 0,
                              },
                            },
                            h('span', { style: { fontWeight: 500 } }, `${t(cliLabel + 'Label')}: `),
                            h(
                              'span',
                              { className: 'ml-mono', style: { wordBreak: 'break-all' } },
                              cliPath ?? t(cliLabel + 'Auto'),
                            ),
                          ),
                          h(
                            'div',
                            { style: { display: 'flex', gap: '6px' } },
                            h(
                              Button,
                              { size: 'sm', onClick: () => void handlePickCli() },
                              t(cliLabel + 'Pick'),
                            ),
                            cliPath !== undefined
                              ? h(
                                  Button,
                                  {
                                    size: 'sm',
                                    variant: 'ghost',
                                    onClick: () => void handleClearCli(),
                                  },
                                  t(cliLabel + 'Clear'),
                                )
                              : null,
                          ),
                        )
                      : null,
                  )
                : null,

              selectedPluginConfirm !== undefined
                ? h(
                    Modal,
                    {
                      title:
                        selectedPluginConfirm.action === 'install'
                          ? t('desktop.plugin.confirmInstallTitle')
                          : t('desktop.plugin.confirmUninstallTitle'),
                      closeLabel: t('common.close'),
                      maxWidth: 460,
                      onClose: () => setPluginConfirm(undefined),
                      footer: h(
                        React.Fragment,
                        null,
                        h(
                          Button,
                          { disabled: pluginBusy, onClick: () => setPluginConfirm(undefined) },
                          t('common.cancel'),
                        ),
                        h(
                          Button,
                          {
                            variant:
                              selectedPluginConfirm.action === 'uninstall' ? 'danger' : 'primary',
                            disabled: pluginBusy,
                            onClick: () => void handleExecutePluginConfirm(),
                          },
                          selectedPluginConfirm.action === 'install'
                            ? t('desktop.plugin.confirmInstallAction')
                            : t('desktop.plugin.confirmUninstallAction'),
                        ),
                      ),
                    },
                    h(
                      'p',
                      {
                        style: {
                          margin: 0,
                          fontSize: '13px',
                          color: 'var(--ml-text-secondary)',
                          lineHeight: 1.6,
                        },
                      },
                      formatMessage(
                        selectedPluginConfirm.action === 'install'
                          ? 'desktop.plugin.confirmInstallBody'
                          : 'desktop.plugin.confirmUninstallBody',
                        {
                          target:
                            selectedPluginConfirm.kind === 'agy'
                              ? 'Antigravity (AGY)'
                              : t('desktop.kind.' + selectedPluginConfirm.kind) +
                                ' (' +
                                (selectedPluginConfirm.profileName ?? 'desktop') +
                                ')',
                        },
                      ),
                    ),
                  )
                : null,

              configResult === undefined || !configResult.editable
                ? h(
                    React.Fragment,
                    null,
                    // DSH Interactive WriteGuard Card
                    guardSnapshot !== undefined
                      ? h(
                          'div',
                          {
                            className: 'ml-surface-card',
                            style: {
                              padding: '20px',
                              boxShadow: `inset 0 0 0 1px ${isLockedDsh ? 'var(--ml-warn-border)' : 'var(--ml-border)'}`,
                            },
                          },
                          h(
                            'div',
                            {
                              style: {
                                display: 'flex',
                                alignItems: 'flex-start',
                                justifyContent: 'space-between',
                                gap: '16px',
                              },
                            },
                            h(
                              'div',
                              { style: { display: 'flex', alignItems: 'flex-start', gap: '12px' } },
                              h(
                                'div',
                                {
                                  style: {
                                    width: '38px',
                                    height: '38px',
                                    borderRadius: '10px',
                                    background: isLockedDsh
                                      ? 'var(--ml-warn-soft)'
                                      : 'var(--ml-success-soft)',
                                    color: isLockedDsh ? 'var(--ml-warn)' : 'var(--ml-success)',
                                    display: 'flex',
                                    alignItems: 'center',
                                    justifyContent: 'center',
                                    flex: 'none',
                                  },
                                },
                                isLockedDsh ? Icons.lock() : Icons.unlock(),
                              ),
                              h(
                                'div',
                                null,
                                h(
                                  'div',
                                  { style: { fontSize: '14px', fontWeight: 600 } },
                                  t('desktop.dshGuard.cardTitle'),
                                ),
                                h(
                                  'p',
                                  {
                                    style: {
                                      margin: '4px 0 0',
                                      fontSize: '12px',
                                      color: 'var(--ml-text-secondary)',
                                      lineHeight: 1.55,
                                    },
                                  },
                                  isLockedDsh
                                    ? formatMessage('desktop.dshGuard.lockedDesc', {
                                        procs: guardSnapshot.matchedProcesses.join(', ') || 'DSH',
                                      })
                                    : t('desktop.dshGuard.unlockedDesc'),
                                ),
                              ),
                            ),
                            h(
                              'div',
                              { style: { display: 'flex', gap: '8px', flex: 'none' } },
                              h(
                                Button,
                                { size: 'sm', onClick: () => void props.onRecheckGuard() },
                                Icons.refresh(),
                                h('span', null, t('desktop.guard.recheck')),
                              ),
                              isLockedDsh
                                ? h(
                                    Button,
                                    {
                                      size: 'sm',
                                      variant: 'warn',
                                      onClick: props.onRequestUnlockDsh,
                                    },
                                    t('desktop.guard.forceUnlock'),
                                  )
                                : h(
                                    Button,
                                    {
                                      size: 'sm',
                                      variant: 'primary',
                                      onClick: () => void props.onRelockDsh(),
                                    },
                                    t('desktop.guard.relock'),
                                  ),
                            ),
                          ),
                        )
                      : null,

                    // Snapshot card
                    h(
                      'div',
                      {
                        className: 'ml-surface-card',
                        style: {
                          padding: '20px',
                          display: 'flex',
                          flexDirection: 'column',
                          gap: '12px',
                        },
                      },
                      h(
                        'div',
                        { style: { fontSize: '13px', fontWeight: 600 } },
                        t('desktop.dshGuard.snapshotTitle'),
                      ),
                      h(
                        'div',
                        {
                          style: {
                            display: 'grid',
                            gridTemplateColumns: '1fr 1fr',
                            gap: '12px',
                            fontSize: '12px',
                          },
                        },
                        h(
                          'div',
                          {
                            style: {
                              padding: '12px',
                              borderRadius: '10px',
                              background: 'var(--ml-panel-bg)',
                              boxShadow: 'inset 0 0 0 1px var(--ml-border)',
                            },
                          },
                          h(
                            'div',
                            { style: { color: 'var(--ml-text-muted)' } },
                            t('desktop.dshGuard.snapshotPathLabel'),
                          ),
                          h(
                            'div',
                            {
                              className: 'ml-mono',
                              style: { marginTop: '4px', wordBreak: 'break-all' },
                            },
                            'backups/memory-desktop-before-write-*.json',
                          ),
                        ),
                        h(
                          'div',
                          {
                            style: {
                              padding: '12px',
                              borderRadius: '10px',
                              background: 'var(--ml-panel-bg)',
                              boxShadow: 'inset 0 0 0 1px var(--ml-border)',
                            },
                          },
                          h(
                            'div',
                            { style: { color: 'var(--ml-text-muted)' } },
                            t('desktop.dshGuard.snapshotRuleLabel'),
                          ),
                          h(
                            'div',
                            { style: { marginTop: '4px', lineHeight: 1.5 } },
                            t('desktop.dshGuard.snapshotRuleDesc'),
                          ),
                        ),
                      ),
                    ),

                    // Read-only Profile Card
                    h(
                      'section',
                      {
                        className: 'ml-surface-card',
                        'aria-label': t('desktop.config.dshReadonlyTitle'),
                        style: {
                          padding: '20px',
                          display: 'flex',
                          flexDirection: 'column',
                          gap: '6px',
                        },
                      },
                      h(
                        'h3',
                        { style: { margin: 0, fontSize: '14px', fontWeight: 600 } },
                        t('desktop.config.dshReadonlyTitle'),
                      ),
                      h(
                        'p',
                        {
                          style: {
                            margin: 0,
                            fontSize: '12px',
                            color: 'var(--ml-text-secondary)',
                            lineHeight: 1.55,
                          },
                        },
                        t('desktop.config.dshReadonlyDesc'),
                      ),
                      configResult?.reason !== undefined && configResult.reason !== ''
                        ? h(
                            'p',
                            {
                              className: 'ml-mono',
                              style: {
                                margin: '4px 0 0',
                                fontSize: '12px',
                                color: 'var(--ml-text-muted)',
                              },
                            },
                            configResult.reason,
                          )
                        : null,
                    ),
                  )
                : h(
                    React.Fragment,
                    null,
                    // Group 1: General & Capture
                    h(
                      'section',
                      { className: 'ml-surface-card', style: { padding: '6px 20px' } },
                      h(
                        'div',
                        {
                          style: {
                            padding: '10px 0',
                            fontSize: '12px',
                            fontWeight: 600,
                            color: 'var(--ml-text-muted)',
                            borderBottom: '1px solid var(--ml-border)',
                          },
                        },
                        t('desktop.config.groupGeneral'),
                      ),
                      showSetting(
                        'enabled',
                        h(Switch, {
                          label: t('desktop.config.enabled'),
                          hint: t('desktop.config.enabledHint'),
                          checked: draft.enabled,
                          disabled: saving,
                          onChange: (v) => updateDraft({ enabled: v }),
                        }),
                      ),
                      showSetting(
                        'autoCaptureEpisodes',
                        h(Switch, {
                          label: t('desktop.config.autoCaptureEpisodes'),
                          hint: t('desktop.config.autoCaptureEpisodesHint'),
                          checked: draft.autoCaptureEpisodes,
                          disabled: saving,
                          onChange: (v) => updateDraft({ autoCaptureEpisodes: v }),
                        }),
                        true,
                      ),
                    ),

                    // Group 2: Automatic Dreaming
                    h(
                      'section',
                      { className: 'ml-surface-card', style: { padding: '6px 20px' } },
                      h(
                        'div',
                        {
                          style: {
                            padding: '10px 0',
                            fontSize: '12px',
                            fontWeight: 600,
                            color: 'var(--ml-text-muted)',
                            borderBottom: '1px solid var(--ml-border)',
                          },
                        },
                        t('config.groupDream'),
                      ),
                      showSetting(
                        'autoDream',
                        h(Switch, {
                          label: t('config.autoDream'),
                          hint: t('config.autoDreamHint'),
                          checked: draft.autoDream,
                          disabled: saving,
                          onChange: (v) => updateDraft({ autoDream: v }),
                        }),
                      ),
                      showSetting(
                        'autoAcceptProposals',
                        h(Switch, {
                          label: t('config.autoAcceptProposals'),
                          hint: t('config.autoAcceptProposalsHint'),
                          checked: draft.autoAcceptProposals,
                          disabled: saving,
                          onChange: (v) => updateDraft({ autoAcceptProposals: v }),
                        }),
                        true,
                      ),
                      showSetting(
                        'dreamSubagentModel',
                        h(SettingRow, {
                          label: t('desktop.config.dreamSubagentModel'),
                          hint: t('desktop.config.dreamSubagentModelHint'),
                          control: h(SegmentedControl<DreamSubagentModel>, {
                            label: t('desktop.config.dreamSubagentModel'),
                            value: draft.dreamSubagentModel,
                            onChange: (v) => updateDraft({ dreamSubagentModel: v }),
                            items: [
                              {
                                id: 'flash_lite',
                                label: t('desktop.config.subagentModel.flash_lite'),
                              },
                              { id: 'flash', label: t('desktop.config.subagentModel.flash') },
                              { id: 'pro', label: t('desktop.config.subagentModel.pro') },
                              { id: 'inherit', label: t('desktop.config.subagentModel.inherit') },
                            ],
                          }),
                        }),
                        true,
                      ),
                      showSetting(
                        'dreamIdleDelayMs',
                        h(SettingRow, {
                          label: t('config.dreamIdleDelaySec'),
                          hint: t('config.dreamIdleDelayHint'),
                          dim: !draft.autoDream,
                          control: h(NumericStepper, {
                            label: t('config.dreamIdleDelaySec'),
                            value: draft.dreamIdleDelaySec,
                            min: 0,
                            max: 86_400,
                            disabled: saving,
                            onChange: (v) => updateDraft({ dreamIdleDelaySec: v }),
                          }),
                        }),
                        true,
                      ),
                      showSetting(
                        'autoDreamMinIntervalMs',
                        h(SettingRow, {
                          label: t('config.autoDreamMinIntervalMs'),
                          hint: t('config.autoDreamMinIntervalHint'),
                          dim: !draft.autoDream,
                          control: h(NumericStepper, {
                            label: t('config.autoDreamMinIntervalMs'),
                            value: draft.autoDreamMinIntervalSec,
                            min: 0,
                            max: 604_800,
                            disabled: saving,
                            onChange: (v) => updateDraft({ autoDreamMinIntervalSec: v }),
                          }),
                        }),
                        true,
                      ),
                      showSetting(
                        'dreamMaxEpisodes',
                        h(SettingRow, {
                          label: t('desktop.config.dreamMaxEpisodes'),
                          control: h(NumericStepper, {
                            label: t('desktop.config.dreamMaxEpisodes'),
                            value: draft.dreamMaxEpisodes,
                            disabled: saving,
                            onChange: (v) => updateDraft({ dreamMaxEpisodes: v }),
                          }),
                        }),
                        true,
                      ),
                      showSetting(
                        'dreamLookbackDays',
                        h(SettingRow, {
                          label: t('desktop.config.dreamLookbackDays'),
                          control: h(NumericStepper, {
                            label: t('desktop.config.dreamLookbackDays'),
                            value: draft.dreamLookbackDays,
                            disabled: saving,
                            onChange: (v) => updateDraft({ dreamLookbackDays: v }),
                          }),
                        }),
                        true,
                      ),
                      showSetting(
                        'dreamProcessingTimeoutMs',
                        h(SettingRow, {
                          label: t('desktop.config.dreamProcessingTimeoutMs'),
                          control: h(NumericStepper, {
                            label: t('desktop.config.dreamProcessingTimeoutMs'),
                            value: draft.dreamProcessingTimeoutMs,
                            step: 1000,
                            disabled: saving,
                            onChange: (v) => updateDraft({ dreamProcessingTimeoutMs: v }),
                          }),
                        }),
                        true,
                      ),
                      editableFields.includes('dreamModelMode') ||
                        editableFields.includes('dreamProvider') ||
                        editableFields.includes('dreamModel') ||
                        editableFields.includes('dreamReasoningEffort')
                        ? h(
                            'p',
                            { className: 'ml-switch-hint' },
                            t('desktop.config.hermesDreamHint'),
                          )
                        : null,
                      showSetting(
                        'dreamModelMode',
                        h(SettingRow, {
                          label: t('desktop.config.dreamModelMode'),
                          control: h(Dropdown, {
                            label: t('desktop.config.dreamModelMode'),
                            value: draft.dreamModelMode,
                            disabled: saving,
                            options: [
                              {
                                value: 'follow-session',
                                label: t('desktop.config.dreamFollowSession'),
                              },
                              { value: 'fixed', label: t('desktop.config.dreamFixedModel') },
                            ],
                            onChange: (value) =>
                              updateDraft({
                                dreamModelMode: value === 'fixed' ? 'fixed' : 'follow-session',
                              }),
                          }),
                        }),
                      ),
                      textSetting('dreamProvider', 'desktop.config.dreamProvider'),
                      textSetting('dreamModel', 'desktop.config.dreamModel'),
                      showSetting(
                        'dreamReasoningEffort',
                        h(SettingRow, {
                          label: t('desktop.config.dreamReasoningEffort'),
                          control: h(Dropdown, {
                            label: t('desktop.config.dreamReasoningEffort'),
                            value: draft.dreamReasoningEffort,
                            disabled: saving,
                            options: [
                              { value: '', label: t('desktop.config.dreamReasoningDefault') },
                              ...HERMES_REASONING_EFFORTS.map((value) => ({ value, label: value })),
                            ],
                            onChange: (value) => updateDraft({ dreamReasoningEffort: value }),
                          }),
                        }),
                      ),
                      numberSetting('dreamMaxTokens', 'desktop.config.dreamMaxTokens'),
                      numberSetting(
                        'dreamMaxSessionsPerRun',
                        'desktop.config.dreamMaxSessionsPerRun',
                      ),
                    ),

                    // Group 3: Index & Injection (Detented Slider + 5 fields)
                    h(
                      'section',
                      { className: 'ml-surface-card', style: { padding: '6px 20px' } },
                      h(
                        'div',
                        {
                          style: {
                            padding: '10px 0',
                            fontSize: '12px',
                            fontWeight: 600,
                            color: 'var(--ml-text-muted)',
                            borderBottom: '1px solid var(--ml-border)',
                          },
                        },
                        t('config.groupIndex'),
                      ),
                      showSetting(
                        'indexMaxBytes',
                        h(DetentedSlider, {
                          label: t('config.indexMaxBytes'),
                          hint: formatMessage('config.indexMaxBytesHint', {
                            kb: (draft.indexMaxBytes / 1024).toFixed(1),
                          }),
                          value: draft.indexMaxBytes,
                          min: 1024,
                          max: 32768,
                          step: 512,
                          disabled: saving,
                          formatValue: (v) => `${v} B`,
                          detents: [
                            { value: 1024, label: '1 KB' },
                            { value: 4096, label: '4 KB' },
                            { value: 8192, label: '8 KB' },
                            { value: 16384, label: '16 KB' },
                            { value: 32768, label: '32 KB' },
                          ],
                          onChange: (v) => updateDraft({ indexMaxBytes: v }),
                        }),
                      ),
                      showSetting(
                        'recallMode',
                        h(SettingRow, {
                          label: t('config.recallMode'),
                          hint: t('config.recallModeHint'),
                          control: h(SegmentedControl<'turn' | 'baseline'>, {
                            label: t('config.recallMode'),
                            value: draft.recallMode,
                            onChange: (v) => updateDraft({ recallMode: v }),
                            items: [
                              { id: 'turn', label: t('config.recallModeTurn') },
                              { id: 'baseline', label: t('config.recallModeBaseline') },
                            ],
                          }),
                        }),
                        true,
                      ),
                      showSetting(
                        'refreshIndexOnChange',
                        h(Switch, {
                          label: t('config.refreshIndexOnChange'),
                          hint: t('config.refreshIndexOnChangeHint'),
                          checked: draft.refreshIndexOnChange,
                          disabled: saving,
                          onChange: (v) => updateDraft({ refreshIndexOnChange: v }),
                        }),
                        true,
                      ),
                      showSetting(
                        'refreshMinIntervalMs',
                        h(SettingRow, {
                          label: t('desktop.config.refreshMinIntervalMs'),
                          dim: !draft.refreshIndexOnChange,
                          control: h(NumericStepper, {
                            label: t('desktop.config.refreshMinIntervalMs'),
                            value: draft.refreshMinIntervalMs,
                            step: 1000,
                            disabled: saving,
                            onChange: (v) => updateDraft({ refreshMinIntervalMs: v }),
                          }),
                        }),
                        true,
                      ),
                      showSetting(
                        'refreshMaxBytes',
                        h(SettingRow, {
                          label: t('desktop.config.refreshMaxBytes'),
                          dim: !draft.refreshIndexOnChange,
                          control: h(NumericStepper, {
                            label: t('desktop.config.refreshMaxBytes'),
                            value: draft.refreshMaxBytes,
                            step: 256,
                            disabled: saving,
                            onChange: (v) => updateDraft({ refreshMaxBytes: v }),
                          }),
                        }),
                        true,
                      ),
                      showSetting(
                        'refreshResetBytes',
                        h(SettingRow, {
                          label: t('desktop.config.refreshResetBytes'),
                          dim: !draft.refreshIndexOnChange,
                          control: h(NumericStepper, {
                            label: t('desktop.config.refreshResetBytes'),
                            value: draft.refreshResetBytes,
                            step: 512,
                            disabled: saving,
                            onChange: (v) => updateDraft({ refreshResetBytes: v }),
                          }),
                        }),
                        true,
                      ),
                      showSetting(
                        'injectForSubagents',
                        h(Switch, {
                          label: t('desktop.config.injectForSubagents'),
                          hint: t('desktop.config.injectForSubagentsHint'),
                          checked: draft.injectForSubagents,
                          disabled: saving,
                          onChange: (v) => updateDraft({ injectForSubagents: v }),
                        }),
                        true,
                      ),
                    ),

                    // Group 4: Search & Worklog
                    h(
                      'section',
                      { className: 'ml-surface-card', style: { padding: '6px 20px' } },
                      h(
                        'div',
                        {
                          style: {
                            padding: '10px 0',
                            fontSize: '12px',
                            fontWeight: 600,
                            color: 'var(--ml-text-muted)',
                            borderBottom: '1px solid var(--ml-border)',
                          },
                        },
                        t('desktop.config.groupSearchWorklog'),
                      ),
                      showSetting(
                        'searchLimit',
                        h(SettingRow, {
                          label: t('desktop.config.searchLimit'),
                          control: h(NumericStepper, {
                            label: t('desktop.config.searchLimit'),
                            value: draft.searchLimit,
                            min: 1,
                            max: 200,
                            step: 5,
                            disabled: saving,
                            onChange: (v) => updateDraft({ searchLimit: v }),
                          }),
                        }),
                      ),
                      showSetting(
                        'worklogCapture',
                        h(SettingRow, {
                          label: t('desktop.config.worklogCapture'),
                          control: h(Dropdown, {
                            label: t('desktop.config.worklogCapture'),
                            value: draft.worklogCapture,
                            disabled: saving,
                            options: [
                              {
                                value: 'significant',
                                label: t('desktop.config.worklogSignificant'),
                              },
                              { value: 'off', label: t('desktop.config.worklogOff') },
                            ],
                            onChange: (v) =>
                              updateDraft({
                                worklogCapture: v === 'off' ? 'off' : 'significant',
                              }),
                          }),
                        }),
                        true,
                      ),
                    ),

                    // Group 5: Retention, Purge & Rebuild
                    h(
                      'section',
                      { className: 'ml-surface-card', style: { padding: '6px 20px' } },
                      h(
                        'div',
                        {
                          style: {
                            padding: '10px 0',
                            fontSize: '12px',
                            fontWeight: 600,
                            color: 'var(--ml-text-muted)',
                            borderBottom: '1px solid var(--ml-border)',
                          },
                        },
                        t('desktop.config.groupRetention'),
                      ),
                      showSetting(
                        'episodeRetentionDays',
                        h(SettingRow, {
                          label: t('config.episodeRetentionDays'),
                          control: h(NumericStepper, {
                            label: t('config.episodeRetentionDays'),
                            value: draft.episodeRetentionDays,
                            disabled: saving,
                            onChange: (v) => updateDraft({ episodeRetentionDays: v }),
                          }),
                        }),
                      ),
                      showSetting(
                        'worklogRetentionDays',
                        h(SettingRow, {
                          label: t('config.worklogRetentionDays'),
                          control: h(NumericStepper, {
                            label: t('config.worklogRetentionDays'),
                            value: draft.worklogRetentionDays,
                            disabled: saving,
                            onChange: (v) => updateDraft({ worklogRetentionDays: v }),
                          }),
                        }),
                        true,
                      ),
                      showSetting(
                        'archivePurgePolicy',
                        h(SettingRow, {
                          label: t('desktop.config.archivePurgePolicy'),
                          control: h(Dropdown, {
                            label: t('desktop.config.archivePurgePolicy'),
                            value: draft.archivePurgePolicy,
                            disabled: saving,
                            options: [
                              { value: 'manual', label: t('desktop.config.purgeManual') },
                              {
                                value: 'after-export',
                                label: t('desktop.config.purgeAfterExport'),
                              },
                              { value: 'age', label: t('desktop.config.purgeAge') },
                            ],
                            onChange: (v) =>
                              updateDraft({
                                archivePurgePolicy:
                                  v === 'after-export' || v === 'age' ? v : 'manual',
                              }),
                          }),
                        }),
                        true,
                      ),
                      showSetting(
                        'archiveRetentionDays',
                        h(SettingRow, {
                          label: t('desktop.config.archiveRetentionDays'),
                          control: h(NumericStepper, {
                            label: t('desktop.config.archiveRetentionDays'),
                            value: draft.archiveRetentionDays,
                            disabled: saving,
                            onChange: (v) => updateDraft({ archiveRetentionDays: v }),
                          }),
                        }),
                        true,
                      ),
                      showSetting(
                        'rebuildLookbackDays',
                        h(SettingRow, {
                          label: t('desktop.config.rebuildLookbackDays'),
                          control: h(NumericStepper, {
                            label: t('desktop.config.rebuildLookbackDays'),
                            value: draft.rebuildLookbackDays,
                            disabled: saving,
                            onChange: (v) => updateDraft({ rebuildLookbackDays: v }),
                          }),
                        }),
                        true,
                      ),
                    ),

                    // Group 6: Privacy & Maintenance
                    h(
                      'section',
                      { className: 'ml-surface-card', style: { padding: '6px 20px' } },
                      h(
                        'div',
                        {
                          style: {
                            padding: '10px 0',
                            fontSize: '12px',
                            fontWeight: 600,
                            color: 'var(--ml-text-muted)',
                            borderBottom: '1px solid var(--ml-border)',
                          },
                        },
                        t('config.groupPrivacy'),
                      ),
                      showSetting(
                        'redactSecrets',
                        h(Switch, {
                          label: t('config.redactSecrets'),
                          hint: t('config.redactSecretsHint'),
                          checked: draft.redactSecrets,
                          disabled: saving,
                          onChange: (v) => updateDraft({ redactSecrets: v }),
                        }),
                      ),
                    ),

                    // Background Summary Consent (Spec §5.3)
                    activeSummaryRoute !== undefined
                      ? h(
                          'section',
                          {
                            className: 'ml-surface-card',
                            'aria-label': t('desktop.summaryConsent.title'),
                            style: {
                              padding: '20px',
                              display: 'flex',
                              flexDirection: 'column',
                              gap: '10px',
                            },
                          },
                          h(
                            'div',
                            {
                              style: {
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'space-between',
                                gap: '12px',
                              },
                            },
                            h(
                              'div',
                              { style: { fontSize: '13px', fontWeight: 600 } },
                              t('desktop.summaryConsent.title'),
                            ),
                            h(
                              'span',
                              {
                                style: {
                                  fontSize: '12px',
                                  color: consentStatus?.enabled
                                    ? 'var(--ml-success)'
                                    : 'var(--ml-text-muted)',
                                },
                              },
                              consentStatus?.enabled
                                ? t('desktop.summaryConsent.statusOn')
                                : t('desktop.summaryConsent.statusOff'),
                            ),
                          ),
                          h(
                            'p',
                            {
                              style: {
                                margin: 0,
                                fontSize: '12px',
                                color: 'var(--ml-text-secondary)',
                                lineHeight: 1.55,
                              },
                            },
                            t('desktop.summaryConsent.desc'),
                          ),
                          h(
                            'div',
                            {
                              className: 'ml-mono',
                              style: { fontSize: '12px', color: 'var(--ml-text-secondary)' },
                            },
                            `${t('desktop.summaryConsent.targetLabel')}: ${activeSummaryRoute.host} / ${activeSummaryRoute.profile}`,
                          ),
                          h(
                            'div',
                            {
                              className: 'ml-mono',
                              style: { fontSize: '12px', color: 'var(--ml-text-secondary)' },
                            },
                            `${t('desktop.summaryConsent.routeLabel')}: ${activeSummaryRoute.provider} / ${activeSummaryRoute.model} -> ${activeSummaryRoute.destination}`,
                          ),
                          h(
                            'div',
                            { style: { fontSize: '12px', color: 'var(--ml-text-muted)' } },
                            `${t('desktop.summaryConsent.fieldsLabel')}: ${t('desktop.summaryConsent.fieldsValue')}`,
                          ),
                          h(
                            'div',
                            { style: { fontSize: '12px', color: 'var(--ml-text-muted)' } },
                            `${t('desktop.summaryConsent.costLabel')}: ${t('desktop.summaryConsent.costValue')}`,
                          ),
                          consentStatus?.verifiable !== true
                            ? h(
                                'div',
                                { style: { fontSize: '12px', color: 'var(--ml-warn)' } },
                                t('desktop.summaryConsent.unverifiable'),
                              )
                            : null,
                          h(
                            'div',
                            { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
                            h(
                              Button,
                              {
                                size: 'sm',
                                variant: 'primary',
                                disabled:
                                  consentBusy ||
                                  consentStatus?.verifiable !== true ||
                                  consentStatus?.enabled === true,
                                onClick: () => setConsentConfirmOpen(true),
                              },
                              t('desktop.summaryConsent.enableBtn'),
                            ),
                            h(
                              Button,
                              {
                                size: 'sm',
                                variant: 'danger',
                                disabled: consentBusy || !consentStatus?.generation,
                                onClick: () => void handleSetSummaryConsent(false),
                              },
                              t('desktop.summaryConsent.revokeBtn'),
                            ),
                          ),
                        )
                      : null,

                    // Data Backup & Maintenance
                    h(
                      'section',
                      {
                        className: 'ml-surface-card',
                        style: {
                          padding: '20px',
                          display: 'flex',
                          flexDirection: 'column',
                          gap: '12px',
                        },
                      },
                      h(
                        'div',
                        { style: { fontSize: '13px', fontWeight: 600 } },
                        t('desktop.config.maintenanceTitle'),
                      ),
                      h(
                        'p',
                        {
                          style: {
                            margin: 0,
                            fontSize: '12px',
                            color: 'var(--ml-text-secondary)',
                            lineHeight: 1.55,
                          },
                        },
                        t('desktop.config.maintenanceDesc'),
                      ),
                      h(
                        'div',
                        {
                          style: {
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            gap: '8px',
                            flexWrap: 'wrap',
                          },
                        },
                        h(
                          'div',
                          { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
                          h(
                            Button,
                            { size: 'sm', onClick: () => void handleExport() },
                            Icons.download(),
                            h('span', null, t('transfer.exportTitle')),
                          ),
                          h(
                            Button,
                            {
                              size: 'sm',
                              disabled: !activeClient.writable,
                              onClick: () => void handleImport(),
                            },
                            Icons.upload(),
                            h('span', null, t('transfer.importTitle')),
                          ),
                          h(
                            Button,
                            {
                              size: 'sm',
                              disabled: saving || !canMaintain,
                              onClick: () => openMaintenance('rebuild'),
                            },
                            Icons.refresh(),
                            h('span', null, t('desktop.config.rebuildBtn')),
                          ),
                        ),
                        h(
                          Button,
                          {
                            size: 'sm',
                            disabled: saving || !canMaintain,
                            onClick: () => openMaintenance('purge'),
                          },
                          h(
                            'span',
                            { style: { color: 'var(--ml-danger)' } },
                            t('desktop.config.purgeBtn'),
                          ),
                        ),
                      ),
                    ),
                  ),
            ),

      // Floating Dirty Save Bar
      !loading && configResult?.editable === true && dirtyCount > 0
        ? h(
            'div',
            { className: 'ml-floating-bar' },
            h(
              'span',
              { className: 'ml-tabular', style: { fontSize: '12px', fontWeight: 500 } },
              formatMessage('desktop.config.unsavedCount', { count: dirtyCount }),
            ),
            h('div', {
              style: { width: '1px', height: '16px', background: 'var(--ml-border-strong)' },
            }),
            h(
              Button,
              {
                size: 'sm',
                disabled: saving,
                onClick: () => {
                  setDraft(baseline)
                  setRiskConfirm(undefined)
                },
              },
              t('config.discard'),
            ),
            h(
              Button,
              {
                size: 'sm',
                variant: 'primary',
                disabled: saving,
                onClick: () => void saveConfig(false),
              },
              saving ? t('common.saving') : t('common.save'),
            ),
          )
        : null,
    ),

    // Risk Confirmation Modal (disable redactSecrets / enable autoAccept / enable subagent injection)
    riskWarnings !== undefined
      ? h(
          Modal,
          {
            title: t('desktop.config.riskConfirmTitle'),
            closeLabel: t('common.close'),
            maxWidth: 460,
            onClose: () => setRiskConfirm(undefined),
            footer: h(
              React.Fragment,
              null,
              h(
                Button,
                { disabled: saving, onClick: () => setRiskConfirm(undefined) },
                t('common.cancel'),
              ),
              h(
                Button,
                { variant: 'danger', disabled: saving, onClick: () => void saveConfig(true) },
                t('common.confirm'),
              ),
            ),
          },
          h(
            'div',
            {
              role: 'alert',
              style: {
                display: 'flex',
                flexDirection: 'column',
                gap: '8px',
                fontSize: '13px',
                color: 'var(--ml-text-secondary)',
              },
            },
            riskWarnings.map((w, idx) =>
              h('p', { key: idx, style: { margin: 0, lineHeight: 1.55 } }, w),
            ),
          ),
        )
      : null,

    // Rebuild / Purge Maintenance Modal
    maintModal !== undefined
      ? h(
          Modal,
          {
            title:
              maintModal === 'rebuild'
                ? t('desktop.config.rebuildBtn')
                : t('desktop.config.purgeBtn'),
            closeLabel: t('common.close'),
            maxWidth: 440,
            onClose: () => setMaintenanceConfirm(undefined),
            footer: h(
              React.Fragment,
              null,
              h(
                Button,
                { disabled: saving, onClick: () => setMaintenanceConfirm(undefined) },
                t('common.cancel'),
              ),
              h(
                Button,
                {
                  variant: maintModal === 'purge' ? 'danger' : 'primary',
                  disabled:
                    saving ||
                    !canMaintain ||
                    (isHermes && maintModal === 'purge' && purgeConfirmation !== purgePhrase),
                  onClick: () => void handleConfirmMaintenance(),
                },
                t('common.confirm'),
              ),
            ),
          },
          h(
            'p',
            {
              style: {
                margin: 0,
                fontSize: '13px',
                color: 'var(--ml-text-secondary)',
                lineHeight: 1.6,
              },
            },
            maintModal === 'rebuild'
              ? t('desktop.config.rebuildConfirm')
              : t(isHermes ? 'desktop.config.hermesPurgeConfirm' : 'desktop.config.purgeConfirm'),
          ),
          isHermes
            ? h(
                React.Fragment,
                null,
                h(
                  'p',
                  null,
                  formatMessage('desktop.config.hermesMaintenanceScope', {
                    scope: botScopeKey(hermesBotKey),
                  }),
                ),
                h(Switch, {
                  label: t('desktop.config.hermesIncludeShared'),
                  checked: includeShared,
                  disabled: saving,
                  onChange: (checked) => {
                    setIncludeShared(checked)
                    setPurgeConfirmation('')
                  },
                }),
                includeShared
                  ? h(
                      'p',
                      { role: 'alert', style: { color: 'var(--ml-danger)' } },
                      t('desktop.config.hermesSharedWarning'),
                    )
                  : null,
                maintModal === 'purge'
                  ? h(TextField, {
                      label: formatMessage('desktop.config.hermesPurgePhrase', {
                        phrase: purgePhrase,
                      }),
                      value: purgeConfirmation,
                      onChange: setPurgeConfirmation,
                      placeholder: purgePhrase,
                      disabled: saving,
                    })
                  : null,
              )
            : null,
        )
      : null,
    consentConfirmOpen && activeSummaryRoute !== undefined
      ? h(
          Modal,
          {
            title: t('desktop.summaryConsent.confirmTitle'),
            closeLabel: t('common.close'),
            maxWidth: 460,
            onClose: () => setConsentConfirmOpen(false),
            footer: h(
              React.Fragment,
              null,
              h(
                Button,
                { disabled: consentBusy, onClick: () => setConsentConfirmOpen(false) },
                t('common.cancel'),
              ),
              h(
                Button,
                {
                  variant: 'primary',
                  disabled: consentBusy,
                  onClick: () => void handleSetSummaryConsent(true),
                },
                t('desktop.summaryConsent.confirmEnable'),
              ),
            ),
          },
          h(
            'p',
            {
              style: {
                margin: 0,
                fontSize: '13px',
                color: 'var(--ml-text-secondary)',
                lineHeight: 1.6,
              },
            },
            formatMessage('desktop.summaryConsent.confirmBody', {
              destination: activeSummaryRoute.destination,
            }),
          ),
        )
      : null,
  )
}
