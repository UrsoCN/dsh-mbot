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
  // Host validates this input again before any management side effect.
  const managementDescriptors = ['snapshot', 'execute'].map(method => ({
    id: `dsh-mbot/management/${method}/1`, service: 'mbotManagement', namespace: 'mbotManagement', method,
    invocation: { kind: 'direct' }, parameters: method === 'snapshot' ? [] : [{ name: 'request', wire: 'request', source: 'json',
      codec: { mode: 'strict', typeSymbol: 'dsh-mbot#ManagementRequest', create: () => ({ parse: value => {
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid management request')
        const { action, revision } = value, directoryAction = ['init', 'import'].includes(action)
        const field = directoryAction ? 'directory' : 'botId'
        if (!directoryAction && !['select', 'repair', 'remove', 'open'].includes(action)
          || Object.keys(value).length !== 3 || Object.keys(value).some(key => !['action', 'revision', field].includes(key)) || !Object.hasOwn(value, field)
          || !Number.isSafeInteger(revision) || revision < 0 || typeof value[field] !== 'string'
          || !value[field].trim() || value[field].length > 4096 || /[\0\r\n]/u.test(value[field])
          || !directoryAction && !/^bot-[0-9a-f-]+$/u.test(value[field])) throw new Error('Invalid management request')
        return { action, revision, [field]: value[field] }
      } }) } }], cancellation: { parameter: 'signal' }, result: { mode: 'src-json' },
  }))
  function MBotPanel({ t, mbotForm, runtimeForm, management, onOpenSession }) {
    const snap = useSyncExternalStore(mbotForm.subscribe.bind(mbotForm), () => mbotForm.getSnapshot())
    const rtSnap = useSyncExternalStore(runtimeForm.subscribe.bind(runtimeForm), () => runtimeForm.getSnapshot())
    const [view, setView] = useState(null), [directory, setDirectory] = useState('')
    const [notice, setNotice] = useState(null), [readError, setReadError] = useState('')
    const [busy, setBusy] = useState(false), [removing, setRemoving] = useState(null)
    const active = useRef(true), pending = useRef(false), reading = useRef(false)
    const refresh = async () => {
      if (reading.current) return
      reading.current = true
      try {
        const result = await management.snapshot()
        if (!result.ok) throw new Error(result.error?.message || t('panelUnavailable'))
        if (active.current) { setView(result.value); setReadError('') }
      } catch (error) { if (active.current) setReadError(error.message) }
      finally { reading.current = false }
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
    const runtimeCfg = rtSnap.value ?? {}
    const execute = async (action, botId) => {
      if (pending.current || !registry) return
      pending.current = true; setBusy(true); setNotice(null); setRemoving(null)
      try {
        const result = await management.execute({ action, revision: registry.revision,
          ...(botId ? { botId } : { directory }) })
        if (!result.ok) throw new Error(result.error?.message || t('panelUnavailable'))
        if (active.current) {
          setNotice(result.value)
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
          ] }),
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
          runtimeSection: 'Runtime 配置', workersLabel: '原生 Worker', compactMaxBytesLabel: '摘要上限字节',
          controlsHint: '状态/睡眠/唤醒/修复命令：/mbot overview · /mbot sleep · /mbot wake · /mbot repair · /mbot recover',
          noBots: '尚未登记 Bot。填写数据目录以创建或导入。',
          manage_init: '创建 Bot', manage_import: '导入已有数据', manage_select: '设为当前', manage_repair: '修复绑定', manage_remove: '注销', manage_open: '打开主会话',
          refresh: '刷新诊断', directoryHint: '数据目录的绝对路径', panelUnavailable: '管理服务暂不可用，请刷新后检查操作结果。',
          diagnosticHint: '自动检查数据目录和原生实体。诊断不会启动会话；修复需显式执行。',
          confirmRemove: '确认注销', cancel: '取消', removeHint: '注销 {name}？数据与历史保留，旧会话停止业务执行。',
          selected: '当前', openSession: '打开主会话', workspaceLabel: '目录', roleLabel: '默认角色',
          bindingLabel: '绑定状态', sessionLabel: '主会话', retiredTitle: '已退役 Bot（{count}）' },
        en: { active: 'MBot is working', auditing: 'MBot is validating', committed: 'MBot validation completed', rejected: 'MBot turn did not pass validation',
          failed: 'MBot validation is incomplete', stopped: 'MBot stopped', receiptFailed: 'MBot audit committed; receipt save failed',
          turn: 'Turn {turn}', commit: 'Audit commit', queueRetained: 'Accepted queued inputs are retained.',
          commandRunning: 'Running…', commandFailed: 'Failed', commandDone: 'Completed',
          panelTitle: 'MBot Instances & Runtime', panelSummary: 'Active {active} · Retired {retired} · Revision {rev}',
          runtimeSection: 'Runtime Configuration', workersLabel: 'Native Workers', compactMaxBytesLabel: 'Compaction max bytes',
          controlsHint: 'Controls: /mbot overview · /mbot sleep · /mbot wake · /mbot repair · /mbot recover',
          noBots: 'No registered Bots. Enter a data directory to create or import one.',
          manage_init: 'Create Bot', manage_import: 'Import data', manage_select: 'Select', manage_repair: 'Repair binding', manage_remove: 'Remove', manage_open: 'Open main Session',
          refresh: 'Refresh diagnostics', directoryHint: 'Absolute data directory', panelUnavailable: 'Management is unavailable; refresh to inspect the operation outcome.',
          diagnosticHint: 'Data and native entities are checked automatically without starting Sessions. Repair requires an explicit action.',
          confirmRemove: 'Confirm removal', cancel: 'Cancel', removeHint: 'Remove {name}? Data and history are retained; old Sessions stop business execution.',
          selected: 'selected', openSession: 'Open main Session', workspaceLabel: 'Directory', roleLabel: 'Default role',
          bindingLabel: 'Binding', sessionLabel: 'Main Session', retiredTitle: 'Retired Bots ({count})' },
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
          const runtimeForm = ready.configForms.get('mbot-runtime')
          const management = ready.remote.mbotManagement
          const openSession = id => { ready.uiWorkspace.openSession(id) }
          ready.slots.inject('plugins.bundle.config', () => ready.slots.register(
            { name: 'plugins.bundle.config', key: 'dsh-mbot', locale: NS, inject: () => ({ mbotForm, runtimeForm, management, onOpenSession: openSession }) },
            MBotPanel,
          ))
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
