// Browser-only lazy CommonJS factory, as required by DSH's module loader.
// No build step or platform dependencies are needed for this small contribution.
window.__ModuleLoader__.load({ id: 'dsh-mbot', factory: require => {
  const { jsx, jsxs } = require('react/jsx-runtime')
  const { useState, useSyncExternalStore, useEffect, useRef } = require('react')
  const { DisclosureRow, TextShimmer, IconApiOutlineRegular } = require('@deepseek-ai/dsh-client-ui-primitives')
  const target = 'mbot-command-activity'
  const commandKind = 'mbot-command-result'
  const auditKind = 'mbot-runtime-audit'
  const auditRecord = 'plugin:mbot/runtime-turn'
  const phases = ['active', 'auditing', 'committed', 'rejected', 'failed', 'cancelled']
  function receipt(event) {
    const data = event.data
    if (event.type !== auditRecord || event.ignorable !== true || data?.schemaVersion !== 1
      || typeof data.botId !== 'string' || typeof data.sessionId !== 'string'
      || !Number.isSafeInteger(data.turn) || data.turn < 1 || !phases.includes(data.phase)
      || ['runId', 'memoryCommit', 'head', 'meta', 'reason', 'error'].some(key => data[key] !== undefined && typeof data[key] !== 'string')
      || (data.outcome !== undefined && !['completed', 'cancelled', 'failed'].includes(data.outcome))
      || (data.failureCountEffect !== undefined && !['reset', 'preserve', 'increment'].includes(data.failureCountEffect))
      || (data.success !== undefined && typeof data.success !== 'boolean')) return null
    return data
  }
  function AuditCard({ node, t }) {
    const data = node.data
    const stopped = data.phase === 'cancelled' || (data.phase === 'rejected'
      && (data.outcome === 'cancelled' || (data.outcome === undefined && data.reason === 'aborted')))
    const failed = data.phase === 'failed' || (data.phase === 'rejected' && !stopped)
    const title = stopped ? 'stopped' : data.phase === 'failed' && data.head ? 'receiptFailed' : data.phase
    return jsxs('section', { 'data-mbot-audit': String(data.turn), 'data-phase': data.phase, role: 'status',
      style: { margin: '8px 0', padding: '10px 12px', border: '1px solid currentColor', borderRadius: 8,
        fontSize: 13, color: failed ? '#dc2626' : 'inherit' },
      children: [jsx('strong', { children: t(title) }), jsx('div', { children: t('turn', { turn: data.turn }) }),
        data.head ? jsxs('div', { children: [t('commit'), ' ', jsx('code', { children: data.head.slice(0, 12) })] }) : null,
        stopped ? jsx('div', { children: t('queueRetained') }) : null,
        data.error ? jsx('pre', { style: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', margin: '6px 0 0' }, children: data.error }) : null] })
  }
  function CommandCard({ node, t }) {
    const command = node.data
    const [expanded, setExpanded] = useState(false)
    const running = command.outcome === null
    const failed = command.outcome?.kind === 'error'
    const text = command.outcome?.text ?? t(running ? 'commandRunning' : failed ? 'commandFailed' : 'commandDone')
    const expandable = text.includes('\n')
    return jsx('div', { 'data-mbot-command': command.commandId, 'data-variant': 'others',
      'data-state': running ? 'running' : failed ? 'error' : 'ok', role: 'status',
      style: { margin: '8px 0', color: failed ? '#dc2626' : 'inherit' },
      children: jsx(DisclosureRow, { title: 'mbot', icon: jsx(IconApiOutlineRegular, { size: 14 }),
        running, open: expanded && expandable, expandable, expandOnRowClick: true, keepContentWhenOpen: true,
        onToggle: () => setExpanded(value => !value),
        collapsedContent: jsx('span', { style: { whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' },
          children: jsxs('span', { children: [' · ', jsx(TextShimmer, { children: text })] }) }),
        children: expanded && expandable ? jsx('pre', { style: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', margin: '6px 0' }, children: text }) : null,
      }) })
  }
  // Keep the strict codec identical to the Host wire boundary.
  function managementRequest(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid management request')
    const { action, revision } = value
    if (action === 'runtime-read' || action === 'runtime') {
      const keys = action === 'runtime' ? ['action', 'revision', 'expectedVersion', 'updates'] : ['action', 'revision']
      if (!Number.isSafeInteger(revision) || revision < 0 || Object.keys(value).length !== keys.length
        || Object.keys(value).some(key => !keys.includes(key))) throw new Error('Invalid management request')
      if (action === 'runtime' && (typeof value.expectedVersion !== 'string' || !/^runtime-v1:[0-9a-f]{64}$/u.test(value.expectedVersion)
        || !value.updates || typeof value.updates !== 'object' || Array.isArray(value.updates)
        || Object.keys(value.updates).length !== 2 || Object.keys(value.updates).some(key => !['workers', 'compactMaxBytes'].includes(key))
        || typeof value.updates.workers !== 'boolean' || !Number.isSafeInteger(value.updates.compactMaxBytes)
        || value.updates.compactMaxBytes < 4096 || value.updates.compactMaxBytes > 4194304)) throw new Error('Invalid Runtime configuration')
      return { action, revision, ...(action === 'runtime' ? { expectedVersion: value.expectedVersion, updates: { ...value.updates } } : {}) }
    }
    const directoryAction = ['init', 'import'].includes(action)
    const configAction = action === 'config' || action === 'model'
    if (!directoryAction && !configAction && !['select', 'repair', 'remove', 'open', 'config-read'].includes(action)) throw new Error('Unknown management action')
    if (configAction) {
      const keys = Object.keys(value)
      const field = action === 'config' ? 'updates' : 'selection'
      if (keys.length !== 5 || keys.some(key => !['action', 'revision', 'botId', 'expectedVersion', field].includes(key))
        || !Number.isSafeInteger(revision) || revision < 0
        || typeof value.botId !== 'string' || !/^bot-[0-9a-f-]+$/u.test(value.botId)
        || typeof value.expectedVersion !== 'string' || !(action === 'config' ? /^config-v1:[0-9a-f]{64}$/u : /^model-v1:[0-9a-f]{64}$/u).test(value.expectedVersion)
        || !value[field] || typeof value[field] !== 'object' || Array.isArray(value[field])) {
        throw new Error('Invalid management request')
      }
      if (action === 'config' && Object.keys(value.updates).some(key => !['MBOT_MEMORY_MAX_LINES', 'MBOT_MEMORY_MAX_CHARS', 'MBOT_SOUL_MAX_CHARS', 'MBOT_WIKI_MAX_LINES', 'MBOT_BOARD_MAX_LINES', 'MBOT_TIMEOUT', 'MBOT_DREAM_MAX_BYTES', 'MBOT_GRANTS', 'MBOT_DSH', 'MBOT_PUSH_AFTER_DREAM', 'MBOT_PUSH_TIMEOUT', 'MBOT_HEADLESS_SANDBOX'].includes(key)
        || value.updates[key] !== null && !['string', 'number'].includes(typeof value.updates[key]))) throw new Error('Invalid management request')
      if (action === 'model' && (Object.keys(value.selection).some(key => !['provider', 'model', 'reasoningEffort'].includes(key))
        || ['provider', 'model'].some(key => typeof value.selection[key] !== 'string' || !value.selection[key] || value.selection[key].length > 512 || /[\0\r\n]/u.test(value.selection[key]))
        || value.selection.reasoningEffort !== undefined && (typeof value.selection.reasoningEffort !== 'string' || !value.selection.reasoningEffort || value.selection.reasoningEffort.length > 128 || /[\0\r\n]/u.test(value.selection.reasoningEffort)))) throw new Error('Invalid management request')
      return { action, revision, botId: value.botId, expectedVersion: value.expectedVersion, [field]: { ...value[field] } }
    }
    const field = directoryAction ? 'directory' : 'botId'
    if (Object.keys(value).length !== 3 || Object.keys(value).some(key => !['action', 'revision', field].includes(key)) || !Object.hasOwn(value, field)
      || !Number.isSafeInteger(revision) || revision < 0
      || typeof value[field] !== 'string' || !value[field].trim() || value[field].length > 4096 || /[\0\r\n]/u.test(value[field])
      || !directoryAction && !/^bot-[0-9a-f-]+$/u.test(value[field])) throw new Error('Invalid management request')
    return { action, revision, [field]: value[field] }
  }
  const managementDescriptors = ['snapshot', 'execute'].map(method => ({
    id: `dsh-mbot/management/${method}/2`, service: 'mbotManagement', namespace: 'mbotManagement', method,
    invocation: { kind: 'direct' }, parameters: method === 'snapshot' ? [] : [{ name: 'request', wire: 'request', source: 'json',
      codec: { mode: 'strict', typeSymbol: 'dsh-mbot#ManagementRequest', create: () => ({ parse: managementRequest }) } }],
    cancellation: { parameter: 'signal' }, result: { mode: 'src-json' },
  }))
  async function managementCall(management, request, t) {
    const result = await management.execute(request)
    if (!result.ok) throw new Error(result.error?.message || t('panelUnavailable'))
    return result.value
  }
  function WorkspaceConfigEditor({ t, configuration, latest, disabled, onSave, onReload, onCancel }) {
    const [draft, setDraft] = useState(() => Object.fromEntries(Object.entries(configuration.fields).map(([key, field]) => [key, field.stored])))
    const updates = Object.fromEntries(Object.entries(draft).filter(([key, value]) => value !== configuration.fields[key].stored)
      .map(([key, value]) => [key, value === '' ? null : value]))
    const stale = latest?.version !== configuration.version
    return jsxs('form', { 'data-mbot-config-editor': configuration.botId, 'data-config-version': configuration.version,
      'data-config-stale': String(stale), onSubmit: event => { event.preventDefault(); void onSave(updates) },
      style: { marginTop: 12, display: 'flex', flexDirection: 'column', gap: 10 }, children: [
      jsx('strong', { children: t('configTitle') }), jsx('div', { children: t('configHint') }),
      stale ? jsx('div', { role: 'status', 'data-mbot-config-conflict': 'true', children: t('configChanged') }) : null,
      jsx('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 12 },
        children: Object.entries(configuration.fields).map(([key, field]) => {
          const props = { 'data-mbot-config-field': key, 'aria-label': t(`config_${key}`), value: draft[key],
            disabled: disabled || field.masked, onChange: event => setDraft(current => ({ ...current, [key]: event.target.value })),
            style: { display: 'block', width: '100%', padding: 6, boxSizing: 'border-box' } }
          return jsxs('label', { key, children: [jsx('span', { children: t(`config_${key}`) }),
            key === 'MBOT_PUSH_AFTER_DREAM' ? jsxs('select', { ...props, children: [
              jsx('option', { value: '', children: t('configDefault') }), jsx('option', { value: '0', children: t('configOff') }), jsx('option', { value: '1', children: t('configOn') }),
            ] }) : key === 'MBOT_HEADLESS_SANDBOX' ? jsxs('select', { ...props, children: [
              jsx('option', { value: '', children: t('configDefault') }),
              jsx('option', { value: 'workspace-write', children: 'workspace-write' }),
              jsx('option', { value: 'read-only', children: 'read-only' }),
              jsx('option', { value: 'danger-full-access', children: 'danger-full-access' }),
            ] }) : jsx('input', { ...props, type: typeof field.default === 'number' ? 'number' : 'text',
              ...(typeof field.default === 'number' ? { min: 1, max: 999999999, step: 1 } : {}),
              placeholder: String(field.default) || t('configDefault') }),
            jsx('small', { 'data-mbot-config-effective': key, style: { display: 'block', opacity: 0.75, overflowWrap: 'anywhere' },
              children: t('configEffective', { value: String(field.value) || t('configEmpty'), source: t(`configSource_${field.source}`) }) }),
            jsx('button', { type: 'button', 'data-mbot-config-reset': key, disabled: disabled || draft[key] === '',
              onClick: () => setDraft(current => ({ ...current, [key]: '' })), children: t('configReset') }),
            field.masked ? jsx('small', { children: t('configMasked') }) : null,
          ] })
        }) }),
      jsxs('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 8 }, children: [
        jsx('button', { type: 'submit', 'data-mbot-config-save': 'true', disabled: disabled || !Object.keys(updates).length, children: t('configSave') }),
        jsx('button', { type: 'button', 'data-mbot-config-reload': 'true', disabled, onClick: () => void onReload(), children: t('configReload') }),
        jsx('button', { type: 'button', disabled, onClick: onCancel, children: t('cancel') }),
      ] }),
    ] })
  }
  function ModelEditor({ management, bot, revision, disabled, t }) {
    const [base, setBase] = useState(null), [model, setModel] = useState('')
    const [busy, setBusy] = useState(false), [notice, setNotice] = useState(null)
    const mounted = useRef(true), pending = useRef(false)
    const load = async () => {
      if (pending.current) return
      pending.current = true; setBusy(true)
      try {
        const result = await managementCall(management, { action: 'config-read', botId: bot.botId, revision }, t)
        if (!result.ok) throw new Error(result.text)
        if (mounted.current) {
          setBase(result)
          setModel(result.mainModel?.selection ? JSON.stringify([result.mainModel.selection.provider, result.mainModel.selection.model]) : '')
          setNotice(null)
        }
      } catch (error) { if (mounted.current) setNotice({ ok: false, text: error.message }) }
      finally { pending.current = false; if (mounted.current) setBusy(false) }
    }
    useEffect(() => { mounted.current = true; void load(); return () => { mounted.current = false } }, [management, bot.botId])
    const save = async () => {
      if (pending.current || !base) return
      if (!model || !base.mainModel) return
      const [provider, id] = JSON.parse(model)
      const fields = { selection: { provider, model: id }, expectedVersion: base.mainModel.version }
      pending.current = true; setBusy(true); setNotice(null)
      try {
        const result = await managementCall(management, { action: 'model', botId: bot.botId, revision: base.registryRevision, ...fields }, t)
        if (mounted.current) {
          setNotice(result)
          if (result.ok) setBase(value => ({ ...value, mainModel: result.mainModel }))
        }
      } catch (error) { if (mounted.current) setNotice({ ok: false, text: error.message }) }
      finally { pending.current = false; if (mounted.current) setBusy(false) }
    }
    const off = disabled || busy
    return jsxs('fieldset', { 'data-mbot-model-editor': bot.botId, disabled: off, 'aria-busy': busy, style: { marginTop: 12 }, children: [
      jsx('legend', { children: t('mainModel') }),
      jsx('button', { type: 'button', 'data-mbot-model-reload': bot.botId, onClick: () => void load(), children: t('configReload') }),
      notice ? jsx('pre', { 'data-mbot-model-result': notice.ok ? 'ok' : 'error', role: notice.ok ? 'status' : 'alert', style: { whiteSpace: 'pre-wrap' }, children: notice.text }) : null,
      base ? jsxs('div', { children: [
        jsx('p', { children: t('modelsHint') }),
        ...base.models.providers.map(provider => jsxs('div', { key: provider.id, 'data-mbot-provider': provider.id, children: [
          jsx('strong', { children: provider.name }), provider.unavailable ? ` · ${t('catalogUnavailable')}` : '',
          ...provider.credentialRefs.map(info => jsx('div', { key: info.ref, 'data-mbot-credential-ref': info.ref,
            children: `${info.ref}: ${info.configured ? info.masked : t('credentialUnset')} (${info.source})` })),
        ] })),
        jsx('select', { 'aria-label': t('mainModel'), 'data-mbot-model': bot.botId, value: model, disabled: off || !base.mainModel,
          onChange: event => setModel(event.target.value), children: [jsx('option', { value: '', children: t('selectModel') }),
            ...base.models.providers.flatMap(provider => provider.models.map(item => jsx('option', { key: JSON.stringify([provider.id, item.id]), value: JSON.stringify([provider.id, item.id]), children: `${provider.name} / ${item.name}` }))),
            ...(base.mainModel?.selection && !base.models.providers.some(p => p.models.some(m => m.provider === base.mainModel.selection.provider && m.id === base.mainModel.selection.model))
              ? [jsx('option', { value: JSON.stringify([base.mainModel.selection.provider, base.mainModel.selection.model]), children: `${base.mainModel.selection.provider} / ${base.mainModel.selection.model}`, disabled: true })] : [])] }),
        jsx('button', { type: 'button', 'data-mbot-model-save': bot.botId, disabled: off || !base.mainModel || !model, onClick: () => void save(), children: t('saveModel') }),
        !base.mainModel ? jsx('p', { children: t('openBeforeModel') }) : null,
      ] }) : null,
    ] })
  }
  function RuntimeEditor({ management, configuration, revision, onSaved, t, disabled }) {
    const [draft, setDraft] = useState(null), [notice, setNotice] = useState(''), [busy, setBusy] = useState(false)
    const mounted = useRef(true), pending = useRef(false)
    useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
    const save = async () => {
      if (pending.current || !draft) return
      pending.current = true; setBusy(true)
      try {
        const result = await managementCall(management, { action: 'runtime', revision: draft.revision, expectedVersion: draft.version,
          updates: { workers: draft.workers, compactMaxBytes: Number(draft.compactMaxBytes) } }, t)
        if (mounted.current) { setNotice(result.ok ? t('runtimeSaved') : `${t('runtimeRefused')} ${result.text}`); if (result.ok) { setDraft(null); await onSaved() } }
      } catch (error) { if (mounted.current) setNotice(error.message) }
      finally { pending.current = false; if (mounted.current) setBusy(false) }
    }
    return jsxs('fieldset', { 'data-mbot-runtime-config': 'true', disabled: disabled || busy || !configuration || !Number.isSafeInteger(revision), children: [
      jsx('legend', { children: t('runtimeSection') }),
      jsx('button', { type: 'button', 'data-mbot-runtime-edit': 'true', onClick: () => { setDraft({ revision, version: configuration.version, workers: configuration.workers, compactMaxBytes: String(configuration.compactMaxBytes) }); setNotice('') }, children: t('editRuntime') }),
      draft ? jsxs('div', { children: [
        jsxs('label', { children: [t('workersLabel'), jsx('input', { type: 'checkbox', 'data-mbot-runtime-workers': 'true', checked: draft.workers, onChange: e => setDraft({ ...draft, workers: e.target.checked }) })] }),
        jsxs('label', { children: [t('compactMaxBytesLabel'), jsx('input', { 'data-mbot-runtime-compact': 'true', value: draft.compactMaxBytes, inputMode: 'numeric', onChange: e => setDraft({ ...draft, compactMaxBytes: e.target.value }) })] }),
        jsx('button', { type: 'button', 'data-mbot-runtime-save': 'true', onClick: () => void save(), children: t('configSave') }),
        jsx('button', { type: 'button', onClick: () => setDraft(null), children: t('cancel') }),
      ] }) : null,
      notice ? jsx('p', { role: 'status', 'data-mbot-runtime-config-result': 'true', children: notice }) : null,
    ] })
  }
  function MBotPanel({ t, mbotForm, management, onOpenSession }) {
    const snap = useSyncExternalStore(mbotForm.subscribe.bind(mbotForm), () => mbotForm.getSnapshot())
    const [view, setView] = useState(null), [directory, setDirectory] = useState('')
    const [notice, setNotice] = useState(null), [readError, setReadError] = useState('')
    const [busy, setBusy] = useState(false), [removing, setRemoving] = useState(null)
    const [editing, setEditing] = useState(null)
    const active = useRef(true), pending = useRef(false), reading = useRef(null), editGeneration = useRef(0)
    const refresh = async () => {
      if (reading.current) return reading.current
      reading.current = (async () => {
        try {
          const result = await management.snapshot()
          if (!result.ok) throw new Error(result.error?.message || t('panelUnavailable'))
          if (active.current) { setView(result.value); setReadError('') }
          return result.value
        } catch (error) { if (active.current) setReadError(error.message) }
        finally { reading.current = null }
      })()
      return reading.current
    }
    useEffect(() => {
      active.current = true
      void refresh()
      const poll = () => { if (!pending.current) void refresh() }
      const timer = setInterval(poll, 15000)
      window.addEventListener('focus', poll)
      return () => { active.current = false; clearInterval(timer); window.removeEventListener('focus', poll) }
    }, [management])
    useEffect(() => { if (!pending.current) void refresh() }, [snap.value?.registry?.revision])
    const registry = view?.registry
    const bots = registry?.bots ?? [], retired = registry?.retiredBots ?? []
    const runtimeCfg = view?.runtimeConfiguration ?? {}
    const execute = async (action, botId, extra = {}) => {
      if (pending.current || !registry) return
      pending.current = true; setBusy(true); setNotice(null); setRemoving(null)
      try {
        const result = await management.execute({ action, revision: registry.revision,
          ...(botId ? { botId } : { directory }), ...extra })
        if (!result.ok) throw new Error(result.error?.message || t('panelUnavailable'))
        if (active.current) {
          setNotice(result.value)
          if (result.value.ok && action === 'config') setEditing({ ...result.value.configuration, revision: registry.revision, generation: ++editGeneration.current })
          if (result.value.ok && action === 'open') onOpenSession(result.value.sessionId)
        }
      } catch (error) { if (active.current) setNotice({ ok: false, text: error.message }) }
      finally {
        pending.current = false
        if (active.current) { setBusy(false); await refresh() }
      }
    }
    const button = (action, botId, disabled = false) => jsx('button', { type: 'button',
      [`data-mbot-${action}`]: botId ?? 'true', disabled: busy || !registry || !!readError || disabled,
      onClick: () => action === 'remove' ? setRemoving(botId) : void execute(action, botId),
      style: { padding: '5px 10px', borderRadius: 6, border: '1px solid currentColor', background: 'transparent', cursor: 'pointer' },
      children: t(`manage_${action}`) })
    return jsxs('section', { 'data-mbot-panel': 'true', 'data-mbot-revision': registry?.revision, 'aria-busy': busy,
      style: { display: 'flex', flexDirection: 'column', gap: 12, fontSize: 13 }, children: [
      jsxs('div', { style: { display: 'flex', justifyContent: 'space-between', gap: 8 }, children: [
        jsx('strong', { children: t('panelTitle') }), jsx('span', { children: t('panelSummary', { active: bots.length, retired: retired.length, rev: registry?.revision ?? 0 }) }),
        jsx('button', { type: 'button', 'data-mbot-refresh': 'true', disabled: busy, onClick: () => void refresh(), children: t('refresh') }),
      ] }),
      jsxs('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 8 }, children: [
        jsx('input', { 'data-mbot-directory': 'true', 'aria-label': t('workspaceLabel'), placeholder: t('directoryHint'),
          value: directory, disabled: busy, onChange: event => setDirectory(event.target.value), style: { flex: 1, minWidth: 160, padding: 6 } }),
        button('init', null, !directory.trim()), button('import', null, !directory.trim()),
      ] }),
      notice ? jsx('pre', { 'data-mbot-result': notice.ok ? 'ok' : 'error', role: notice.ok ? 'status' : 'alert',
        style: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', color: notice.ok ? 'inherit' : '#dc2626' }, children: notice.text }) : null,
      readError ? jsx('div', { role: 'alert', children: readError }) : null,
      jsx('div', { style: { opacity: 0.8 }, children: t('diagnosticHint') }),
      jsxs('div', { children: [t('workersLabel'), ': ', String(runtimeCfg.workers !== false), ' · ',
        t('compactMaxBytesLabel'), ': ', String(runtimeCfg.compactMaxBytes ?? 262144)] }),
      jsx('div', { style: { opacity: 0.75 }, children: t('controlsHint') }),
      jsx(RuntimeEditor, { management, configuration: view?.runtimeConfiguration, revision: registry?.revision, onSaved: refresh, t, disabled: busy || !!readError }),
      !bots.length ? jsx('div', { children: t('noBots') }) : bots.map(bot => {
        const diagnostic = view.diagnostics.find(item => item.botId === bot.botId)
        return jsxs('article', { key: bot.botId, 'data-mbot-bot': bot.botId, 'data-binding': bot.binding?.state ?? 'unbound',
          'data-diagnostic': diagnostic?.status ?? 'unknown',
          style: { padding: 12, borderRadius: 8, border: '1px solid rgba(127,127,127,0.4)', overflowWrap: 'anywhere' }, children: [
          jsxs('div', { children: [jsx('strong', { children: bot.name }), bot.botId === registry.selectedBotId ? ` [${t('selected')}]` : '',
            ' · ', jsx('code', { children: bot.botId })] }),
          jsxs('div', { children: [t('workspaceLabel'), ': ', bot.workspacePath] }),
          jsxs('div', { children: [t('roleLabel'), ': ', bot.defaultRole, ' · ', t('bindingLabel'), ': ', bot.binding?.state ?? 'unbound'] }),
          bot.mainSessionId ? jsx('div', { children: `${t('sessionLabel')}: ${bot.mainSessionId}` }) : null,
          diagnostic?.issues.map(issue => jsx('div', { key: issue.code, 'data-mbot-issue': issue.code, style: { color: '#dc2626' }, children: issue.message })),
          jsxs('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 8 }, children: [
            button('open', bot.botId), button('select', bot.botId, bot.botId === registry.selectedBotId), button('repair', bot.botId), button('remove', bot.botId),
            jsx('button', { type: 'button', 'data-mbot-config-edit': bot.botId, disabled: busy || !!readError || !view.configurations.find(item => item.botId === bot.botId)?.version,
              onClick: () => { setNotice(null); setEditing({ ...view.configurations.find(item => item.botId === bot.botId), revision: registry.revision, generation: ++editGeneration.current }) }, children: t('configEdit') }),
          ] }),
          view.configurations.find(item => item.botId === bot.botId)?.error ? jsx('div', { role: 'status', children: view.configurations.find(item => item.botId === bot.botId).error }) : null,
          editing?.botId === bot.botId ? jsx(WorkspaceConfigEditor, { key: `${editing.botId}:${editing.generation}`,
            t, configuration: editing, latest: view.configurations.find(item => item.botId === bot.botId), disabled: busy || !!readError,
            onSave: updates => execute('config', bot.botId, { revision: editing.revision, expectedVersion: editing.version, updates }),
            onCancel: () => setEditing(null), onReload: async () => {
              setNotice(null)
              const latest = await refresh(), configuration = latest?.configurations.find(item => item.botId === bot.botId)
              if (active.current && configuration?.version) setEditing({ ...configuration, revision: latest.registry.revision, generation: ++editGeneration.current })
            } }) : null,
          editing?.botId === bot.botId ? jsx(ModelEditor, { key: bot.botId, management, bot, revision: registry.revision, disabled: busy || !!readError, t }) : null,
          removing === bot.botId ? jsxs('div', { role: 'group', 'aria-label': t('confirmRemove'), style: { marginTop: 8 }, children: [
            jsx('p', { children: t('removeHint', { name: bot.name }) }),
            jsx('button', { type: 'button', 'data-mbot-confirm-remove': bot.botId, onClick: () => void execute('remove', bot.botId), children: t('confirmRemove') }),
            jsx('button', { type: 'button', onClick: () => setRemoving(null), children: t('cancel') }),
          ] }) : null,
        ] })
      }),
      retired.length ? jsxs('div', { 'data-mbot-retired': String(retired.length), children: [
        jsx('strong', { children: t('retiredTitle', { count: retired.length }) }),
        retired.map(entry => jsx('div', { key: entry.bot.botId, children: `${entry.bot.name} (${entry.bot.botId}) · ${entry.bot.workspacePath}` })),
      ] }) : null,
    ] })
  }
  function apply(ctx) {
    ctx.uiConversation.events.register({
      kind: commandKind, target: 'chat',
      match: {
        'command/run': event => event.data.name === 'mbot' ? { id: String(event.data.commandId), role: 'start' } : null,
        'command/done': event => ({ id: String(event.data.commandId), role: 'update' }),
      },
      start: () => null, update: () => null,
      buildViewNode: context => {
        const run = context.matches.find(match => match.event.type === 'command/run' && match.event.data.name === 'mbot')?.event
        if (!run) return null
        const done = context.matches.findLast(match => match.event.type === 'command/done')?.event
        return { key: context.key, id: context.id, kind: commandKind, target: 'chat', anchorSeq: run.seq,
          location: { kind: 'session' }, visibility: 'visible', groupTree: 'turn',
          data: { kind: 'command', seq: run.seq, time: run.time, commandId: run.data.commandId, name: 'mbot', args: null,
            outcome: done ? { kind: done.data.kind, text: done.data.text } : null } }
      },
    })
    ctx.uiConversation.events.register({
      kind: auditKind, target: 'chat',
      match: event => receipt(event) ? { id: String(event.data.turn), role: event.data.phase === 'active' ? 'start' : 'update' } : null,
      start: (_context, match) => receipt(match.event),
      update: (_context, match) => receipt(match.event),
      buildViewNode: context => {
        const last = context.matches.at(-1)
        const data = context.state ?? (last && receipt(last.event))
        if (!data || !last) return null
        return { key: context.key, id: context.id, kind: auditKind, target: 'chat', anchorSeq: last.event.seq,
          location: { kind: 'session' }, visibility: 'visible', data }
      },
    })
    ctx.inject(['slots', 'locale'], scope => {
      const NS = 'mbot-runtime'
      scope.effect(() => scope.locale.register(NS, {
        zh: { active: 'MBot 正在处理', auditing: 'MBot 正在验收', committed: 'MBot 验收完成', rejected: 'MBot 本轮未通过验收',
          failed: 'MBot 尚未完成验收', stopped: 'MBot 已停止', receiptFailed: 'MBot 审计已提交，回执保存失败',
          turn: '回合 {turn}', commit: '审计提交', queueRetained: '已接收的待办保留。',
          commandRunning: '执行中…', commandFailed: '执行失败', commandDone: '已完成',
          panelTitle: 'MBot 实例与运行时', panelSummary: '活跃 {active} · 已退役 {retired} · 修订 {rev}',
          modelsHint: '模型与凭据由 DSH Models 页面管理；此处只显示引用/状态，选择仅作用于该 Bot 的原主 Session。', catalogUnavailable: '模型目录暂不可用', credentialUnset: '未配置', mainModel: '主 Session 模型', selectModel: '选择模型', saveModel: '保存主 Session 模型', openBeforeModel: '先打开原主 Session，再重新载入以编辑模型。', editRuntime: '编辑 Runtime', runtimeSaved: 'Runtime 配置已由 DSH 保存。', runtimeRefused: 'DSH 拒绝保存；重新打开编辑以读取当前配置。',
          runtimeSection: 'Runtime 配置', workersLabel: '原生 Worker', compactMaxBytesLabel: '摘要上限字节',
          controlsHint: '状态/睡眠/唤醒/修复命令：/mbot overview · /mbot sleep · /mbot wake · /mbot repair · /mbot recover',
          noBots: '尚未登记 Bot。填写数据目录以创建或导入。',
          manage_init: '创建 Bot', manage_import: '导入已有数据', manage_select: '设为当前', manage_repair: '修复绑定', manage_remove: '注销', manage_open: '打开主会话',
          refresh: '刷新诊断', directoryHint: '数据目录的绝对路径', panelUnavailable: '管理服务暂不可用，请刷新后检查操作结果。',
          diagnosticHint: '自动检查数据目录和原生实体。诊断不会启动会话；修复需显式执行。',
          confirmRemove: '确认注销', cancel: '取消', removeHint: '注销 {name}？数据与历史保留，旧会话停止业务执行。',
          selected: '当前', openSession: '打开主会话', workspaceLabel: '目录', roleLabel: '默认角色',
          bindingLabel: '绑定状态', sessionLabel: '主会话', retiredTitle: '已退役 Bot（{count}）',
          configTitle: 'Bot 数据配置', configEdit: '编辑配置', configSave: '保存配置', configReload: '重新载入配置',
          configHint: '留空或恢复默认可移除保存值。环境变量优先；保存后从下一次操作生效。',
          configChanged: '配置已更新。当前编辑已保留，请重新载入配置后编辑；旧版本保存会被拒绝。',
          configDefault: '使用默认值', configReset: '恢复默认', configOff: '关闭', configOn: '开启', configEmpty: '空',
          configEffective: '有效值：{value}（{source}）', configSource_env: '环境变量', configSource_default: '默认值',
          'configSource_workspace-config': '已保存配置', configMasked: '保存值包含已脱敏内容，仅可清除；请通过宿主设置管理凭据。',
          config_MBOT_MEMORY_MAX_LINES: '记忆行数上限', config_MBOT_MEMORY_MAX_CHARS: '记忆字符上限', config_MBOT_SOUL_MAX_CHARS: '人格字符上限',
          config_MBOT_WIKI_MAX_LINES: 'Wiki 行数上限', config_MBOT_BOARD_MAX_LINES: '看板行数上限', config_MBOT_TIMEOUT: '执行超时（秒）',
          config_MBOT_DREAM_MAX_BYTES: 'Dreaming 输入上限（字节）', config_MBOT_GRANTS: 'Headless 目录授权', config_MBOT_DSH: 'Headless DSH 程序',
          config_MBOT_PUSH_AFTER_DREAM: 'Dreaming 后推送', config_MBOT_PUSH_TIMEOUT: '推送超时（秒）',
          config_MBOT_HEADLESS_SANDBOX: 'Headless 沙箱模式' },
        en: { active: 'MBot is working', auditing: 'MBot is validating', committed: 'MBot validation completed', rejected: 'MBot turn did not pass validation',
          failed: 'MBot validation is incomplete', stopped: 'MBot stopped', receiptFailed: 'MBot audit committed; receipt save failed',
          turn: 'Turn {turn}', commit: 'Audit commit', queueRetained: 'Accepted queued inputs are retained.',
          commandRunning: 'Running…', commandFailed: 'Failed', commandDone: 'Completed',
          panelTitle: 'MBot Instances & Runtime', panelSummary: 'Active {active} · Retired {retired} · Revision {rev}',
          modelsHint: 'Manage models and credentials on the DSH Models page. Only references/status appear here; selection applies to this Bot’s existing main Session.', catalogUnavailable: 'Model catalog unavailable', credentialUnset: 'Unconfigured', mainModel: 'Main Session model', selectModel: 'Select model', saveModel: 'Save main Session model', openBeforeModel: 'Open the existing main Session, then reload to edit its model.', editRuntime: 'Edit Runtime', runtimeSaved: 'DSH saved the Runtime configuration.', runtimeRefused: 'DSH refused the save; reopen the editor to read current configuration.',
          runtimeSection: 'Runtime Configuration', workersLabel: 'Native Workers', compactMaxBytesLabel: 'Compaction max bytes',
          controlsHint: 'Controls: /mbot overview · /mbot sleep · /mbot wake · /mbot repair · /mbot recover',
          noBots: 'No registered Bots. Enter a data directory to create or import one.',
          manage_init: 'Create Bot', manage_import: 'Import data', manage_select: 'Select', manage_repair: 'Repair binding', manage_remove: 'Remove', manage_open: 'Open main Session',
          refresh: 'Refresh diagnostics', directoryHint: 'Absolute data directory', panelUnavailable: 'Management is unavailable; refresh to inspect the operation outcome.',
          diagnosticHint: 'Data and native entities are checked automatically without starting Sessions. Repair requires an explicit action.',
          confirmRemove: 'Confirm removal', cancel: 'Cancel', removeHint: 'Remove {name}? Data and history are retained; old Sessions stop business execution.',
          selected: 'selected', openSession: 'Open main Session', workspaceLabel: 'Directory', roleLabel: 'Default role',
          bindingLabel: 'Binding', sessionLabel: 'Main Session', retiredTitle: 'Retired Bots ({count})',
          configTitle: 'Bot data configuration', configEdit: 'Edit configuration', configSave: 'Save configuration', configReload: 'Reload configuration',
          configHint: 'Leave blank or reset to remove a saved value. Environment variables take precedence. Changes apply to the next operation.',
          configChanged: 'Configuration changed. Your edits are retained; reload before editing again. Saving this older version will be refused.',
          configDefault: 'Use default', configReset: 'Reset to default', configOff: 'Off', configOn: 'On', configEmpty: 'empty',
          configEffective: 'Effective: {value} ({source})', configSource_env: 'environment', configSource_default: 'default',
          'configSource_workspace-config': 'saved configuration', configMasked: 'This saved value is redacted and can only be cleared. Manage credentials through Host settings.',
          config_MBOT_MEMORY_MAX_LINES: 'Memory line limit', config_MBOT_MEMORY_MAX_CHARS: 'Memory character limit', config_MBOT_SOUL_MAX_CHARS: 'Persona character limit',
          config_MBOT_WIKI_MAX_LINES: 'Wiki line limit', config_MBOT_BOARD_MAX_LINES: 'Board line limit', config_MBOT_TIMEOUT: 'Execution timeout (seconds)',
          config_MBOT_DREAM_MAX_BYTES: 'Dreaming input limit (bytes)', config_MBOT_GRANTS: 'Headless directory grants', config_MBOT_DSH: 'Headless DSH executable',
          config_MBOT_PUSH_AFTER_DREAM: 'Push after Dreaming', config_MBOT_PUSH_TIMEOUT: 'Push timeout (seconds)',
          config_MBOT_HEADLESS_SANDBOX: 'Headless sandbox mode' },
      }))
      scope.slots.inject('conversation.chat.node', () => scope.slots.register({ name: 'conversation.chat.node', key: auditKind, locale: NS }, AuditCard))
      scope.slots.inject('conversation.chat.node', () => scope.slots.register({ name: 'conversation.chat.node', key: commandKind, locale: NS }, CommandCard))
      // The native command node can belong to a closed Turn's folded process.
      // Render its same native lifecycle once at Session level instead.
      scope.slots.inject('conversation.chat.commandview', () => scope.slots.register({ name: 'conversation.chat.commandview', key: 'mbot' }, () => null))
      scope.inject(['configForms', 'remote'], async panelScope => {
        const unmount = await panelScope.remote.$mount({ package: 'dsh-mbot', descriptors: managementDescriptors })
        panelScope.effect(() => unmount)
        panelScope.inject(['remote.mbotManagement', 'uiWorkspace'], ready => {
          const mbotForm = ready.configForms.get('mbot')
          const management = ready.remote.mbotManagement
          const openSession = id => { ready.uiWorkspace.openSession(id) }
          ready.effect(() => ready.configForms.whileServed(['mbot'], () => ready.slots.inject('plugins.bundle.config', () => ready.slots.register(
            { name: 'plugins.bundle.config', key: 'dsh-mbot', locale: NS, inject: () => ({ mbotForm, management, onOpenSession: openSession }) },
            MBotPanel,
          ))))
        })
      })
    })
    // DSH deliberately excludes generic commands from Chat's activity predicate.
    // Keep the command-only activity target for existing empty-session flows.
    ctx.uiConversation.views.register({
      target,
      create: () => {
        let active = false
        return {
          empty: false,
          replace({ nodes }) { active = nodes.length > 0; return active },
          apply({ upserts }) { active ||= upserts.length > 0; return active },
        }
      },
      isActive: active => active,
    })
    ctx.uiConversation.events.register({
      kind: target, target,
      match: {
        'command/run': event => event.data.name === 'mbot'
          ? { id: String(event.data.commandId), role: 'start' } : null,
      },
      start: () => true,
      update: () => true,
      buildViewNode: context => ({ key: context.key, id: context.id, kind: target, target, data: true }),
    })
    const activate = () => {
      for (const id of Object.keys(ctx.sessions.list.getSnapshot().byId)) {
        const binding = ctx.sessions.binding(id)
        if (binding) ctx.uiConversation.binding(binding).activate(target)
      }
    }
    ctx.effect(() => {
      const stop = ctx.sessions.list.subscribe(activate)
      activate()
      return stop
    })
    // Local Remote acknowledgments only: broadcasts/replay never move other
    // windows. Defer until the composer's submit transaction has settled.
    ctx.inject(['uiWorkspace', 'commandUi', 'workspaces'], scope => {
      let navigationTimer
      const deferOpen = id => {
        clearTimeout(navigationTimer)
        navigationTimer = setTimeout(() => {
          navigationTimer = undefined
          scope.uiWorkspace.openSession(id)
        }, 0)
      }
      const openLink = () => {
        const id = /^#mbot-session=(session-[0-9a-f-]+)$/u.exec(window.location.hash)?.[1]
        if (id && scope.sessions.list.getSnapshot().phase === 'ready'
          && scope.workspaces.list.getSnapshot().phase === 'ready') {
          window.history.replaceState(null, '', window.location.pathname + window.location.search)
          deferOpen(id)
        }
      }
      scope.effect(() => {
        window.addEventListener('hashchange', openLink)
        const stopSessions = scope.sessions.list.subscribe(openLink)
        const stopWorkspaces = scope.workspaces.list.subscribe(openLink)
        openLink()
        return () => {
          window.removeEventListener('hashchange', openLink)
          stopSessions()
          stopWorkspaces()
          clearTimeout(navigationTimer)
        }
      })
      scope.on('command/executed', (sessionId, name, result) => {
        if (name !== 'mbot' || result.kind !== 'success') return
        const target = /^Open main Session: (session-[0-9a-f-]+)$/mu.exec(result.text ?? '')?.[1]
        if (!target) return
        deferOpen(target)
      })
    })
  }
  return { name: 'mbot-client', inject: ['uiConversation', 'sessions'], apply }
} })
