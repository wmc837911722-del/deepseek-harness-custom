// Desktop client entry. The host supplies its own React and per-session model directory.
window.__ModuleLoader__.load({
  id: 'dsh-plugin-codex-cli',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const slot = 'conversation.input.model.options'
    const composerSlot = 'conversation.input.right'
    const standardRoute = 'codex-cli'
    const fastRoute = 'codex-cli-fast'
    const adjustKeys = new Set(['ArrowLeft', 'ArrowRight', 'ArrowDown', 'ArrowUp', 'Home', 'End', 'PageUp', 'PageDown'])

    function icon(path) {
      return h('svg', { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.65,
        strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true }, h('path', { d: path }))
    }

    function isCodex(selection) {
      return selection?.provider === standardRoute || selection?.provider === fastRoute
    }

    function otherSpeed({ current, groups }) {
      if (!isCodex(current) || current.model === 'default') return null
      const provider = current.provider === fastRoute ? standardRoute : fastRoute
      const model = groups.find(group => group.id === provider)?.models.find(row => row.id === current.model)
      if (!model) return null
      const effort = current.reasoningEffort
      if (effort !== undefined && !model.reasoning?.efforts.some(level => level.id === effort)) return null
      return { provider, model: model.id, ...(effort === undefined ? {} : { reasoningEffort: effort }) }
    }

    function useModelSnapshot(directory) {
      return React.useSyncExternalStore(
        callback => directory.store.subscribe(callback), () => directory.store.getSnapshot())
    }

    function modelSeat(wrapper) {
      const card = wrapper?.closest('[data-composer-card]')
      if (!card) return undefined
      const seats = card.querySelectorAll('button[aria-haspopup="menu"][style*="--dsh-model-anchor"]')
      return Array.from(seats).find(seat => seat.closest('[data-composer-card]') === card)
    }

    function FastButton({ directory, snapshot, locked, placement, labels, reportFailure, t }) {
      const switching = React.useRef(false)
      const { provider, model } = snapshot.current
      const pressed = provider === fastRoute
      const target = otherSpeed(snapshot)
      const pending = !!snapshot.pending
      const disabled = (locked && !pending) || target === null
      const hint = target === null ? labels.unavailable : pressed ? labels.disable : labels.enable

      async function toggle(event) {
        event.stopPropagation()
        const latest = directory.store.getSnapshot()
        if (disabled || locked || pending || switching.current || latest.pending || latest.current?.provider !== provider || latest.current.model !== model) return
        if (placement === 'composer') {
          // The adjacent native model seat owns the composer's inert state.
          const seat = modelSeat(event.currentTarget.parentElement)
          if (!seat || seat.disabled) return
        }
        const selection = otherSpeed(latest)
        if (!selection) return
        switching.current = true
        try {
          const result = await directory.select(selection)
          if (!result.ok) reportFailure(result.error.code === 'session/writer-held'
            ? t('error.sessionInUse') : t('error.action', { message: result.error.message }))
        } catch (error) {
          reportFailure(t('error.action', { message: String(error?.message ?? error) }))
        } finally {
          switching.current = false
        }
      }

      return h('button', {
        type: 'button', className: `dsc-fast-button dsc-fast-${placement}`, title: hint, disabled,
        'aria-label': labels.name, 'aria-pressed': pressed, 'aria-disabled': pending || undefined, 'aria-busy': pending || undefined,
        'data-dsc-fast-toggle': placement,
        onClick: toggle,
        onMouseDown(event) {
          if (placement === 'composer' && event.button === 0) event.preventDefault()
        },
        onKeyDown(event) {
          if (event.key === 'Enter' || event.key === ' ') event.stopPropagation()
        },
      }, icon('m13.5 2-10 12H11l-1 8 11-13h-8.5l1-7Z'))
    }

    function ComposerFast({ directory, useSession, labels, t }) {
      const snapshot = useModelSnapshot(directory)
      const locked = useSession(session => Boolean(session.removed ||
        (session.subagent && session.subagent.address?.mode !== 'continuable'))) === true
      const visible = isCodex(snapshot.current)
      const wrapper = React.useRef(null)
      const [seatLocked, setSeatLocked] = React.useState(false)
      const [error, setError] = React.useState('')
      React.useLayoutEffect(() => {
        const card = wrapper.current?.closest('[data-composer-card]')
        if (!visible || !card) return
        const update = () => {
          const seat = modelSeat(wrapper.current)
          setSeatLocked(!seat || seat.disabled)
        }
        update()
        const observer = new MutationObserver(update)
        observer.observe(card, { subtree: true, childList: true, attributes: true,
          attributeFilter: ['disabled'] })
        return () => observer.disconnect()
      }, [directory, visible])
      React.useEffect(() => {
        if (!error) return
        const timeout = setTimeout(() => setError(''), 5000)
        return () => clearTimeout(timeout)
      }, [error])
      if (!visible) return null
      return h('div', { className: 'dsc-fast-wrap', ref: wrapper },
        h('style', null, fastStyle),
        h(FastButton, { directory, snapshot, locked: locked || seatLocked, placement: 'composer', labels, reportFailure: setError, t }),
        error ? h('span', { className: 'dsc-fast-error', role: 'alert' }, error) : null)
    }

    function EffortCard({ directory, model, levels, snapshot, locked, reportFailure, t, resetLabel, labels }) {
      const current = snapshot.current
      const [preview, setPreview] = React.useState(null)
      const gesture = React.useRef(null)
      const saving = React.useRef(false)
      const range = React.useRef(null)
      const selected = current.reasoningEffort ?? model.reasoning.defaultEffort
      const selectedIndex = levels.findIndex(level => level.id === selected)
      // A saved session may still name an effort the live CLI catalog has withdrawn.
      const stored = selectedIndex >= 0 ? selectedIndex : Math.max(0, levels.findIndex(level => level.id === model.reasoning.defaultEffort))
      const position = preview === null ? stored : levels.findIndex(level => level.id === preview.id)
      const index = position < 0 ? stored : position
      const adjustable = levels.length > 1 && !locked

      React.useEffect(() => {
        const input = range.current
        const menu = input.closest('[role="menu"]')
        if (!menu) return
        // The host menu normally activates rows with Tab. Keep regular keyboard
        // traversal between the model link, reset, slider and any other extensions.
        const modelRow = menu.querySelector('button[role="menuitem"]:has([data-provider-id][data-model-id])')
        const navigate = event => {
          if (event.key === 'Tab') event.stopPropagation()
          if (event.target === modelRow && (event.key === 'ArrowDown' || event.key === 'ArrowUp') && !input.disabled) {
            event.preventDefault()
            event.stopPropagation()
            input.focus()
          }
        }
        menu.addEventListener('keydown', navigate, true)
        if (!input.disabled) input.focus({ preventScroll: true })
        return () => menu.removeEventListener('keydown', navigate, true)
      }, [])

      async function save(effort, reset = false) {
        const live = directory.store.getSnapshot()
        if (saving.current || locked || live.pending || live.current?.provider !== current.provider || live.current.model !== model.id) {
          setPreview(null)
          return
        }
        const existing = live.current.reasoningEffort
        if (reset ? existing === undefined : (existing ?? model.reasoning.defaultEffort) === effort) {
          setPreview(null)
          return
        }
        saving.current = true
        try {
          const result = await directory.select({ provider: current.provider, model: model.id,
            ...(effort === undefined ? {} : { reasoningEffort: effort }) })
          if (!result.ok) reportFailure(result.error.code === 'session/writer-held'
            ? t('error.sessionInUse') : t('error.action', { message: result.error.message }))
        } catch (error) {
          reportFailure(t('error.action', { message: String(error?.message ?? error) }))
        } finally {
          saving.current = false
          setPreview(null)
        }
      }

      function finish(event, source) {
        if (gesture.current !== source) return
        gesture.current = null
        const level = levels[event.currentTarget.valueAsNumber]
        if (level && adjustable) void save(level.id)
        else setPreview(null)
      }
      const level = levels[index]
      const disabled = levels.length < 2
      return h('div', { className: 'dsc-effort' },
        h('style', null, cardStyle + fastStyle),
        h(FastButton, { directory, snapshot, locked, placement: 'popover', labels, reportFailure, t }),
        h('span', { className: 'dsc-level', title: level.description }, level.name),
        h('button', { className: 'dsc-reset', type: 'button', title: resetLabel, 'aria-label': resetLabel,
          'aria-disabled': locked || current.reasoningEffort === undefined,
          onClick: () => { if (!locked) void save(undefined, true) } }, icon('M3 4v5h5 M3.8 8.5A9 9 0 1 1 3.5 16')),
        h('div', { className: 'dsc-track',
          style: { '--dsc-progress': (disabled ? 0 : 100 * index / (levels.length - 1)) + '%' } },
          h('input', { className: 'dsc-range', type: 'range', ref: range, min: 0, max: levels.length - 1, step: 1,
            value: index, disabled, 'aria-disabled': !adjustable, 'aria-label': t('menu.effort'), 'aria-valuetext': level.name,
            onPointerDown(event) {
              if (!adjustable || !event.isPrimary || event.button !== 0 || gesture.current !== null) { event.preventDefault(); return }
              gesture.current = event.pointerId
              event.currentTarget.dataset.pointerFocus = ''
              event.currentTarget.setPointerCapture(event.pointerId)
            },
            onKeyDown(event) {
              delete event.currentTarget.dataset.pointerFocus
              if (!adjustKeys.has(event.key)) return
              event.stopPropagation()
              if (adjustable && (gesture.current === null || gesture.current === 'keyboard')) gesture.current = 'keyboard'
              else event.preventDefault()
            },
            onChange(event) {
              const next = levels[event.currentTarget.valueAsNumber]
              if (!next || !adjustable) return
              setPreview(next)
              if (gesture.current === null) void save(next.id) // Accessibility actions may have no pointer or key events.
            },
            onPointerUp(event) { finish(event, event.pointerId) },
            onKeyUp(event) { if (adjustKeys.has(event.key)) finish(event, 'keyboard') },
            onBlur(event) {
              delete event.currentTarget.dataset.pointerFocus
              finish(event, 'keyboard')
            },
            onLostPointerCapture(event) {
              if (gesture.current === event.pointerId) { gesture.current = null; setPreview(null) }
            },
            onPointerCancel(event) {
              if (gesture.current === event.pointerId) { gesture.current = null; setPreview(null) }
            },
          })))
    }

    function SliderOption({ directory, locked, reportFailure, t, resetLabel, labels }) {
      const snapshot = useModelSnapshot(directory)
      const current = snapshot.current
      if (!isCodex(current)) return null
      const model = snapshot.groups.find(group => group.id === current.provider)?.models.find(row => row.id === current.model)
      if (!model?.reasoning?.efforts.length) return null
      const levels = model.reasoning.defaultEffort === undefined
        ? [{ id: undefined, name: t('effort.providerDefault') }, ...model.reasoning.efforts]
        : model.reasoning.efforts
      return h(EffortCard, { key: model.id, directory, model, levels, snapshot, t, locked: locked || !!snapshot.pending, reportFailure, resetLabel, labels })
    }

    const modelPane = '[role="group"][style*="--dsh-model-anchor"]'
    const modelTrigger = 'button[aria-expanded="true"][aria-controls][style*="--dsh-model-anchor"]'
    const modelRow = 'button[role="menuitemradio"]'
    const modelKey = '[data-provider-id][data-model-id]'
    const fastOnlyGroup = `[data-menu-group]:has(${modelRow} [data-provider-id="${fastRoute}"])`
      + `:not(:has(${modelRow} ${modelKey}:not([data-provider-id="${fastRoute}"])))`
    const searchInput = 'input[role="searchbox"]'

    function filterFastModelGroup(doc) {
      const style = doc.createElement('style')
      style.textContent = `${modelPane} [role="menu"] > ${fastOnlyGroup}{display:none!important}`
      doc.head.append(style)

      function visibleRows(list) {
        return [...list.querySelectorAll(modelRow)].filter(row => !row.disabled && row.querySelector(modelKey) && !row.closest(fastOnlyGroup))
      }

      function restoreModelFocus(pane) {
        const list = pane?.querySelector(':scope > [role="menu"]')
        if (!list?.querySelector(`:scope > ${fastOnlyGroup}`)) return
        const rows = visibleRows(list)
        const search = pane.querySelector(searchInput)
        const hidden = list.querySelector(`${fastOnlyGroup} ${modelRow}[aria-checked="true"]`)
        const model = hidden?.querySelector(modelKey)?.getAttribute('data-model-id')
        const first = rows.find(row => model && row.querySelector(modelKey).getAttribute('data-model-id') === model) ?? rows[0]
        const activeId = search?.getAttribute('aria-activedescendant')
        if (activeId && !rows.some(row => row.id === activeId)) {
          if (first?.id) search.setAttribute('aria-activedescendant', first.id)
          else search.removeAttribute('aria-activedescendant')
        }
        if (doc.activeElement === doc.body || doc.activeElement?.closest?.(fastOnlyGroup)) {
          const trigger = [...doc.querySelectorAll(modelTrigger)].find(button => button.getAttribute('aria-controls') === pane.id)
          ;(search ?? first ?? trigger)?.focus({ preventScroll: true })
        }
      }

      function guardModelKeys(event) {
        if (event.isComposing) return
        const { key, target } = event
        if (key === 'Tab' && event.shiftKey) return
        const direction = key === 'ArrowDown' ? 1 : key === 'ArrowUp' ? -1 : 0
        if (!direction && key !== 'Enter' && key !== 'Tab') return
        const trigger = target?.closest?.(modelTrigger)
        const pane = trigger ? doc.getElementById(trigger.getAttribute('aria-controls')) : target?.closest?.(modelPane)
        if (!pane?.matches(modelPane)) return
        const list = pane.querySelector(':scope > [role="menu"]')
        if (!list?.querySelector(`:scope > ${fastOnlyGroup}`)) return
        const search = pane.querySelector(searchInput)
        const inSearch = target === search
        const enterFromTrigger = key === 'Tab' && trigger && !search
        if (!direction && !inSearch && !enterFromTrigger) return

        const visible = visibleRows(list)
        const activeId = search?.getAttribute?.('aria-activedescendant')
        const current = visible.find(row => row === doc.activeElement) ??
          visible.find(row => activeId && row.id === activeId) ??
          visible.find(row => row.hasAttribute('data-highlighted')) ??
          visible.find(row => row.getAttribute('aria-checked') === 'true')
        const currentIndex = visible.indexOf(current)
        event.stopPropagation()
        if (visible.length === 0 && key === 'Tab') return
        event.preventDefault()
        if (direction && visible.length > 0) {
          const next = currentIndex < 0 ? (direction > 0 ? 0 : visible.length - 1)
            : (currentIndex + direction + visible.length) % visible.length
          // Native onFocus updates its highlighted index and active descendant.
          visible[next].focus()
          search?.focus({ preventScroll: true })
        } else {
          const choice = current ?? visible[0]
          if (enterFromTrigger) choice?.focus()
          else choice?.click()
        }
      }

      // Capture before the portaled menu's React handler can activate its unfiltered index.
      doc.addEventListener('keydown', guardModelKeys, true)
      const Observer = doc.defaultView?.MutationObserver
      const observer = Observer && new Observer(changes => {
        const panes = new Set()
        for (const { target, addedNodes } of changes) {
          const current = target.closest?.(modelPane)
          if (current) panes.add(current)
          else for (const added of addedNodes) {
            const pane = added.closest?.(modelPane) ?? added.querySelector?.(modelPane)
            if (pane) panes.add(pane)
          }
        }
        for (const pane of panes) restoreModelFocus(pane)
      })
      observer?.observe(doc.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['aria-activedescendant'] })
      return () => {
        observer?.disconnect()
        doc.removeEventListener('keydown', guardModelKeys, true)
        style.remove()
      }
    }

    const usageUrl = 'https://chatgpt.com/codex/settings/usage'
    const commandTitles = {
      fast: { en: 'Fast', zh: '快速' },
      reasoning: { en: 'Reasoning', zh: '推理' },
      usage: { en: 'Usage and billing', zh: '使用情况和计费' },
    }
    const commandCopy = {
      fast: { en: 'Toggle Fast mode for this Codex conversation', zh: '切换当前 Codex 会话的快速模式' },
      reasoning: { en: 'Choose the current model’s reasoning level', zh: '选择当前模型的推理档位' },
      usage: { en: 'Open the official Codex usage dashboard', zh: '打开 Codex 官方用量页' },
      fastUnavailable: { en: 'Fast mode is unavailable for this model or reasoning level.', zh: '当前模型或推理档位无法切换快速模式。' },
      providerDefault: { en: 'Provider default', zh: '服务商默认' },
      modelChanged: { en: 'The model selection changed. Open /reasoning again.', zh: '模型已更改，请重新打开 /reasoning。' },
      sessionInUse: { en: 'This conversation is in use elsewhere.', zh: '此会话正由其他窗口使用。' },
      fastOn: { en: 'Fast mode is on for this conversation.', zh: '已为当前会话开启快速模式。' },
      fastOff: { en: 'Fast mode is off for this conversation.', zh: '已为当前会话关闭快速模式。' },
    }

    const chineseCommands = {
      file: ['文件'], goal: ['目标'], plan: ['计划'], feedback: ['反馈'], compact: ['压缩'],
      permission: ['权限'], model: ['模型'], export: ['下载日志'],
      archive: ['归档', '归档当前会话'],
      bots: ['机器人', '打开机器人面板，查看会话、技能、应用和定时任务'],
      status: ['状态', '查看 Codex 会话 ID、上下文用量和速率限制'],
      fast: ['快速'], reasoning: ['推理'], usage: ['使用情况和计费'],
    }
    const hostChineseAliases = new Set(['archive', 'bots', 'status'])

    function localizeCommandMenu(doc, ctx) {
      const selector = '[data-trigger-menu] button[id^="dsh-slash-option-command-"]'
      const style = doc.createElement('style')
      style.textContent = `${selector}[data-dsc-zh-command] [class*="itemAlias"]{display:none}`
      doc.head.append(style)
      const originals = new WeakMap()
      const watched = new WeakSet()
      const chinese = () => ctx.locale.resolveText({ en: 'en', zh: 'zh' }) === 'zh'

      function translate(row, enabled) {
        const label = row.querySelector('[class*="itemName"]')
        if (!label) return
        const alias = row.querySelector('[class*="itemAlias"]')?.textContent
        const description = row.querySelector('[class*="itemDescription"]')
        const raw = alias || label.textContent
        const key = Object.hasOwn(chineseCommands, raw) ? raw
          : Object.keys(chineseCommands).find(name => chineseCommands[name][0] === raw)
        const copy = chineseCommands[key]
        const previous = originals.get(row)
        if (!enabled || !copy) {
          if (previous && label.textContent === previous.copy[0]) label.textContent = previous.label
          if (previous?.copy[1] && description?.textContent === previous.copy[1]) description.textContent = previous.description
          row.removeAttribute('data-dsc-zh-command')
          originals.delete(row)
          return
        }
        if (!previous || previous.key !== key) originals.set(row, { key, copy, label: label.textContent, description: description?.textContent })
        if (label.textContent !== copy[0]) label.textContent = copy[0]
        if (copy[1] && description && description.textContent !== copy[1]) description.textContent = copy[1]
        row.setAttribute('data-dsc-zh-command', '')
      }

      function watch(row) {
        // Streaming chat text changes continuously. Only menu labels need
        // characterData notifications, including when React reuses a row.
        if (!watched.has(row)) {
          watched.add(row)
          observer.observe(row, { characterData: true, subtree: true })
        }
        translate(row, chinese())
      }
      const refresh = () => doc.querySelectorAll(selector).forEach(watch)
      const observer = new doc.defaultView.MutationObserver(changes => {
        const rows = new Set()
        for (const change of changes) {
          const target = change.target.nodeType === 1 ? change.target : change.target.parentElement
          const row = target?.closest(selector)
          if (row) rows.add(row)
          else for (const added of change.addedNodes) {
            if (added.matches?.(selector)) rows.add(added)
            else added.querySelectorAll?.(selector).forEach(item => rows.add(item))
          }
        }
        rows.forEach(watch)
      })
      observer.observe(doc.body, { childList: true, subtree: true })
      const off = ctx.on?.('locale/change', refresh)
      refresh()
      return () => {
        observer.disconnect()
        off?.()
        doc.querySelectorAll(selector).forEach(row => translate(row, false))
        style.remove()
      }
    }

    function registerChineseAliases(scope, commands, actions) {
      const resolve = value => Object.keys(chineseCommands).find(key =>
        chineseCommands[key][0] === value && (hostChineseAliases.has(key) || actions.has(key)))
      const contextOf = session => {
        const context = scope.sessions.scope(session.sessionId)
        return context && commandDirectory(scope, session) ? context : undefined
      }
      const isAvailable = (session, key) => {
        if (!contextOf(session)) return false
        if (actions.has(key)) return actions.get(key).allowed(session)
        // The Host command catalog is only available for ordinary sessions.
        if (scope.sessions.subagentAddress(session.sessionId) !== undefined) return false
        if (key === 'status') return isCodex(commandDirectory(scope, session)?.store.getSnapshot().current)
        if (key === 'bots') return typeof scope.get('layout')?.selectPanel === 'function'
        return true
      }
      async function hostCatalog(session) {
        return scope.sessions.using(session.sessionId, { source: 'commandCatalog' }, async reference => {
          if (reference.binding.session.getSnapshot().openState !== 'open') return []
          const result = await scope.remote.commands.list(session.sessionId)
          if (!result.ok) throw new Error('无法读取当前会话的指令。')
          return result.value
        })
      }
      function allowedHost(definition, key) {
        if (definition.name !== key) return false
        return !['archive', 'status'].includes(key) || definition.definitionId === `@local/dsh-plugin-codex-cli/${key}`
      }
      function runClient(key, session, segment) {
        const context = contextOf(session)
        if (!context || !isAvailable(session, key)) throw new Error(`当前会话无法使用「${chineseCommands[key][0]}」。`)
        const ui = actions.get(key)?.ui
        if (ui?.kind === 'popupSelect') commands.popupFor(context).open(key, ui, session, segment)
        else {
          const guard = segment.via === 'menu' ? { kind: 'span', span: segment.span } : { kind: 'bare-token', token: segment.token }
          if (context.bail(context, 'slash/input-consume-token', { guard }) === true) {
            if (key === 'bots') scope.get('layout').selectPanel('bots')
            else void ui?.run(session)
          }
        }
        return 'handled'
      }
      async function executeHost(key, session) {
        const title = chineseCommands[key][0]
        const unavailable = { kind: 'error', text: `当前会话无法使用「${title}」。` }
        if (!isAvailable(session, key)) return unavailable
        const catalog = await hostCatalog(session)
        if (!catalog.some(row => allowedHost(row, key)) || !isAvailable(session, key)) return unavailable
        const result = await scope.remote.commands.execute(session.sessionId, `/${key}`, [])
        return result.ok && result.value !== undefined ? { kind: 'success' }
          : { kind: 'error', text: `执行「${title}」失败，请重试。` }
      }
      function hostClaim(key, session) {
        const title = chineseCommands[key][0]
        return { name: key, token: `/${title} `, async submit(args, _context, attachments) {
          if (args.trim() || attachments?.length) return { kind: 'error', text: `请单独输入 /${title}。` }
          return executeHost(key, session)
        } }
      }
      scope.effect(() => scope.inputTriggers.registerSource({
        trigger: '/', name: 'codex-chinese-commands', showGroupTitle: false,
        async candidates(session, { query, signal }) {
          if (!query || !contextOf(session)) return []
          const keys = [...hostChineseAliases].filter(key => chineseCommands[key][0].startsWith(query) && isAvailable(session, key))
          if (!keys.length) return []
          const catalog = await hostCatalog(session)
          signal.throwIfAborted()
          return keys.filter(key => catalog.some(row => allowedHost(row, key))).map(key => ({
            name: chineseCommands[key][0], description: chineseCommands[key][1],
          }))
        },
        onPick({ candidate, session, span }) {
          const key = resolve(candidate.name)
          if (!key || !isAvailable(session, key)) return
          if (key === 'bots') return runClient(key, session, { via: 'menu', span })
          const context = contextOf(session)
          if (context?.bail(context, 'slash/input-consume-token', { guard: { kind: 'span', span } }) !== true) return
          const notify = text => contextOf(session)?.get('conversation')?.input.for(context).notify('error', text)
          void executeHost(key, session).then(result => {
            if (result.kind === 'error') notify(result.text)
          }, () => notify(`执行「${chineseCommands[key][0]}」失败，请重试。`))
          return 'handled'
        },
        async matchEnter(session, line, signal, envelope) {
          const token = line.trim()
          if (!token.startsWith('/')) return undefined
          const key = resolve(token.slice(1))
          if (!key) return undefined
          if (!isAvailable(session, key)) throw new Error(`当前会话无法使用「${chineseCommands[key][0]}」。`)
          const action = actions.get(key)?.ui
          if (envelope?.attachments && key !== 'bots' && action?.kind !== 'action') throw new Error(`请移除附件后再用 /${chineseCommands[key][0]}。`)
          if (action) return runClient(key, session, { via: 'enter', token })
          const catalog = await hostCatalog(session)
          signal.throwIfAborted()
          if (!catalog.some(row => allowedHost(row, key))) throw new Error(`当前会话无法使用「${chineseCommands[key][0]}」。`)
          return key === 'bots' ? runClient(key, session, { via: 'enter', token }) : { claim: hostClaim(key, session) }
        },
      }), 'codex-cli: Chinese command aliases')
    }

    function commandDirectory(scope, { sessionId }) {
      const sessions = scope.sessions
      const binding = sessions.binding(sessionId)
      if (!binding || binding.session.getSnapshot().removed) return null
      // DSH 0.3 lets the shared directory dispatch selection to continuable children.
      const address = sessions.subagentAddress(sessionId)
      if (address !== undefined && address?.mode !== 'continuable') return null
      return scope.modelDirectories.directoryFor(sessionId)
    }

    function reasoningCommandOptions(snapshot, defaultLabel) {
      const current = snapshot?.current
      if (!current) return []
      const model = snapshot.groups.find(group => group.id === current.provider)?.models.find(row => row.id === current.model)
      if (!model?.reasoning?.efforts.length) return []
      const { efforts, defaultEffort } = model.reasoning
      const levels = defaultEffort === undefined ? [{ id: undefined, name: defaultLabel }, ...efforts] : efforts
      const selected = current.reasoningEffort ?? defaultEffort
      return levels.map(level => ({
        option: {
          id: JSON.stringify([current.provider, model.id, level.id ?? null]),
          label: level.name,
          ...(level.description ? { detail: level.description } : {}),
          active: level.id === selected,
        },
        selection: { provider: current.provider, model: model.id,
          ...(level.id === undefined ? {} : { reasoningEffort: level.id }) },
      }))
    }

    function registerSlashCommands(scope) {
      const commands = scope.get('commandUi')
      const actions = new Map()
      const copy = key => scope.locale.resolveText(commandCopy[key])
      const available = session => isCodex(commandDirectory(scope, session)?.store.getSnapshot().current)
      const notify = (sessionId, level, text) => {
        const context = scope.sessions.scope(sessionId)
        context?.get('conversation')?.input.for(context).notify(level, text)
      }
      const select = async (directory, selection) => {
        const result = await directory.select(selection)
        if (!result.ok) throw new Error(result.error.code === 'session/writer-held'
          ? copy('sessionInUse') : result.error.message)
      }
      const register = (name, ui, allowed = available) => {
        actions.set(name, { ui, allowed })
        return scope.effect(() => commands.register({
          name, label: () => scope.locale.resolveText(commandTitles[name]), description: () => copy(name), available: allowed, ui,
        }), `codex-cli: /${name} contribution`)
      }

      register('fast', {
        kind: 'action',
        async run(session) {
          const directory = commandDirectory(scope, session)
          const snapshot = directory?.store.getSnapshot()
          if (!isCodex(snapshot?.current) || snapshot.pending) return
          const target = otherSpeed(snapshot)
          if (!target) {
            notify(session.sessionId, 'error', copy('fastUnavailable'))
            return
          }
          try {
            await select(directory, target)
            notify(session.sessionId, 'info', copy(target.provider === fastRoute ? 'fastOn' : 'fastOff'))
          } catch (error) {
            notify(session.sessionId, 'error', String(error?.message ?? error))
          }
        },
      })

      register('reasoning', {
        kind: 'popupSelect',
        async options(session, signal) {
          const directory = commandDirectory(scope, session)
          if (!directory?.store.getSnapshot().current) return []
          await directory.load()
          signal.throwIfAborted()
          if (commandDirectory(scope, session) !== directory) return []
          return reasoningCommandOptions(directory.store.getSnapshot(), copy('providerDefault')).map(row => row.option)
        },
        async onSelect(option, session) {
          const directory = commandDirectory(scope, session)
          const snapshot = directory?.store.getSnapshot()
          if (!snapshot?.current || snapshot.pending) throw new Error(copy('modelChanged'))
          const row = reasoningCommandOptions(snapshot, copy('providerDefault')).find(row => row.option.id === option.id)
          if (!row) throw new Error(copy('modelChanged'))
          if (snapshot.current.reasoningEffort === row.selection.reasoningEffort) return
          await select(directory, row.selection)
        },
      }, session => reasoningCommandOptions(commandDirectory(scope, session)?.store.getSnapshot(), copy('providerDefault')).length > 0)

      const usageAvailable = session => available(session) && scope.sessions.subagentAddress(session.sessionId) === undefined
      register('usage', {
        kind: 'action',
        run(session) {
          if (usageAvailable(session)) window.open(usageUrl, '_blank', 'noopener,noreferrer')
        },
      }, usageAvailable)
      scope.inject?.(['inputTriggers', 'remote', 'remote.commands'], aliasScope => registerChineseAliases(aliasScope, commands, actions))
    }

    function apply(ctx) {
      if (typeof document !== 'undefined') {
        ctx.effect(() => filterFastModelGroup(document), 'codex-cli: distinct model groups')
        if (document.defaultView?.MutationObserver) ctx.effect(() => localizeCommandMenu(document, ctx), 'codex-cli: Chinese command labels')
      }
      ctx.inject?.(['commandUi', 'sessions', 'modelDirectories'], registerSlashCommands)
      const localizedFastLabels = () => ({
        name: ctx.locale.resolveText({ en: 'Fast mode', zh: '快速模式' }),
        enable: ctx.locale.resolveText({ en: 'Turn on Fast mode for this model', zh: '为当前模型开启快速模式' }),
        disable: ctx.locale.resolveText({ en: 'Turn off Fast mode for this model', zh: '为当前模型关闭快速模式' }),
        unavailable: ctx.locale.resolveText({ en: 'Fast mode is unavailable for this model or effort', zh: '当前模型或档位无法切换快速模式' }),
      })
      ctx.slots.inject(composerSlot, () => ctx.slots.register({
        name: composerSlot, id: 'codex-cli-fast-toggle', order: 10, locale: 'model',
        inject: sessionId => ({ directory: ctx.modelDirectories.directoryFor(sessionId), labels: localizedFastLabels() }),
      }, ComposerFast))
      ctx.slots.inject(slot, () => ctx.slots.register({
        name: slot, id: 'codex-cli-effort', order: -1, locale: 'model',
        inject: sessionId => ({ directory: ctx.modelDirectories.directoryFor(sessionId), labels: localizedFastLabels(),
          resetLabel: ctx.locale.resolveText({ en: 'Reset to model default', zh: '恢复模型默认档位',
            ja: 'モデルの既定値に戻す', es: 'Restablecer el nivel del modelo', fr: 'Rétablir le niveau par défaut',
            de: 'Modellstandard wiederherstellen', ru: 'Восстановить уровень модели', pt: 'Restaurar nível padrão do modelo' }) }),
      }, SliderOption))
    }

    const fastStyle = `
.dsc-fast-wrap { position: relative; display: inline-flex; flex: none; }
.dsc-fast-button {
  display: inline-grid;
  flex: none;
  width: 28px;
  height: 28px;
  place-items: center;
  padding: 0;
  border: 1px solid transparent;
  border-radius: 7px;
  background: transparent;
  color: var(--dsw-alias-label-secondary, CanvasText);
  cursor: pointer;
}
.dsc-fast-popover { position: absolute; top: 7px; left: 6px; }
.dsc-fast-button svg { display: block; width: 14px; height: 14px; }
.dsc-fast-button:hover:enabled:not([aria-disabled="true"]) { background: var(--dsw-alias-interactive-bg-hover, #81819716); }
.dsc-fast-button[aria-pressed="true"] {
  color: light-dark(#6632b2, #d3b8ff);
  border-color: currentColor;
  background: light-dark(#f4edff, #3e3152);
}
.dsc-fast-button[aria-pressed="true"] svg { fill: currentColor; }
.dsc-fast-button:focus-visible { outline: 2px solid currentColor; outline-offset: 2px; }
.dsc-fast-button:disabled { opacity: .48; cursor: default; }
.dsc-fast-button[aria-busy="true"] { cursor: progress; }
.dsc-fast-error {
  position: absolute;
  z-index: 2;
  bottom: calc(100% + 8px);
  right: 0;
  width: max-content;
  max-width: min(240px, 60vw);
  padding: 6px 8px;
  border: 1px solid var(--dsw-alias-border-l1, GrayText);
  border-radius: 7px;
  background: var(--dsw-alias-bg-layer-2, Canvas);
  color: var(--dsw-alias-label-primary, CanvasText);
  font-size: 12px;
  overflow-wrap: anywhere;
}
@media (forced-colors: active) {
  .dsc-fast-button[aria-pressed="true"] { color: Highlight; border-color: Highlight; }
}
`

    const cardStyle = `
/* The popover retains its host anchor, native model button and extra plugin rows. */
[role="menu"]:has(.dsc-effort) {
  --dsc-accent: light-dark(#7940cc, #cbadff);
  --dsc-muted: var(--dsw-alias-label-secondary, light-dark(#656570, #c1becb));
  box-sizing: border-box;
  width: min(256px, calc(100vw - 24px));
  min-width: 0;
  padding: 0;
  border-radius: 16px;
  background: var(--dsw-alias-bg-layer-2, light-dark(#fff, #27272c));
  box-shadow: inset 0 0 0 1px var(--dsw-alias-border-l1, #8080892a), 0 4px 12px #0000000c;
}

/* Keep the native model search and selection reachable through its original button. */
[role="menu"]:has(.dsc-effort) > button[role="menuitem"]:has([data-provider-id][data-model-id]) {
  position: absolute;
  z-index: 1;
  top: 27px;
  left: 50%;
  transform: translateX(-50%);
  justify-content: center;
  gap: 2px;
  width: max-content;
  min-width: 0;
  max-width: calc(100% - 60px);
  height: 24px;
  padding: 0 5px;
  border-radius: 6px;
  color: var(--dsc-muted);
  font-size: 12px;
  font-weight: 400;
  line-height: 18px;
}
[role="menu"]:has(.dsc-effort) > button:has([data-provider-id][data-model-id]) > span:first-child,
[role="menu"]:has(.dsc-effort) > button:has([data-provider-id][data-model-id]) + button[role="menuitem"] {
  display: none;
}
[role="menu"]:has(.dsc-effort) > button:has([data-provider-id][data-model-id]) > span:nth-child(2) {
  flex: 0 1 auto;
  color: inherit;
}
[role="menu"]:has(.dsc-effort) > button:has([data-provider-id][data-model-id]) > svg {
  width: 10px;
  height: 10px;
  color: inherit;
  opacity: .68;
}

.dsc-effort {
  position: relative;
  order: -1;
  box-sizing: border-box;
  flex: none;
  width: 100%;
  height: 98px;
  color: var(--dsc-muted);
  font-family: inherit;
}
.dsc-level {
  position: absolute;
  inset: 10px 38px auto;
  overflow: hidden;
  color: var(--dsc-accent);
  font-size: 14px;
  font-weight: 500;
  line-height: 22px;
  text-align: center;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dsc-reset svg { display: block; width: 14px; height: 14px; }
.dsc-reset {
  position: absolute;
  top: 6px;
  right: 6px;
  display: grid;
  width: 30px;
  height: 30px;
  place-items: center;
  padding: 0;
  border: 0;
  border-radius: 50%;
  background: transparent;
  color: var(--dsc-muted);
  cursor: pointer;
}
.dsc-reset:hover:not([aria-disabled="true"]) { background: var(--dsw-alias-interactive-bg-hover, #81819716); }
.dsc-reset[aria-disabled="true"] { opacity: .55; cursor: default; }
.dsc-range[data-pointer-focus]:focus { outline: none; }
.dsc-reset:focus-visible, .dsc-range:focus-visible:not([data-pointer-focus]) {
  outline: 2px solid var(--dsc-accent);
  outline-offset: 2px;
}

.dsc-track {
  position: absolute;
  right: 12px;
  bottom: 8px;
  left: 12px;
  height: 34px;
}
.dsc-track::before, .dsc-track::after {
  position: absolute;
  inset: 5px 0;
  border-radius: 999px;
  content: "";
  pointer-events: none;
}
.dsc-track::before {
  background:
    radial-gradient(circle at 6% 63%, #ffffff80 0 .8px, transparent 1.6px),
    radial-gradient(circle at 12% 38%, #fff9 0 .7px, transparent 1.5px),
    radial-gradient(circle at 18% 20%, #ffffff5e 0 .8px, transparent 1.4px),
    radial-gradient(circle at 26% 55%, #ffffff7d 0 .7px, transparent 1.4px),
    radial-gradient(circle at 36% 72%, #fffa 0 .9px, transparent 1.6px),
    radial-gradient(circle at 40% 43%, #ffffff69 0 .9px, transparent 1.4px),
    radial-gradient(circle at 47% 32%, #ffffff6b 0 .7px, transparent 1.4px),
    radial-gradient(circle at 52% 63%, #fff7 0 1px, transparent 1.9px),
    radial-gradient(circle at 58% 49%, #ffffff9c 0 .8px, transparent 1.5px),
    radial-gradient(circle at 70% 60%, #fffd 0 1px, transparent 1.8px),
    radial-gradient(circle at 78% 29%, #fff6 0 .65px, transparent 1.4px),
    radial-gradient(circle at 86% 57%, #fff9 0 .75px, transparent 1.4px),
    linear-gradient(105deg, #163be5, #655fff 35%, #a257fa 68%, #8263ff);
}
.dsc-track::after {
  left: clamp(14px, var(--dsc-progress, 0%), calc(100% - 14px));
  background: color-mix(in srgb, var(--dsw-alias-bg-layer-2, Canvas) 78%, transparent);
  border-radius: 0 999px 999px 0;
  clip-path: inset(0 0 0 1px);
}
.dsc-range {
  position: relative;
  z-index: 1;
  display: block;
  box-sizing: border-box;
  width: 100%;
  height: 100%;
  margin: 0;
  padding: 0;
  appearance: none;
  border: 0;
  border-radius: 999px;
  background: transparent;
  cursor: pointer;
}
.dsc-range::-webkit-slider-runnable-track { height: 24px; border: 0; background: transparent; }
.dsc-range::-webkit-slider-thumb {
  box-sizing: border-box;
  width: 28px;
  height: 28px;
  margin-top: -2px;
  appearance: none;
  border: 1px solid #0000001b;
  border-radius: 50%;
  background: #fff;
  box-shadow: 0 1px 3px #00000019;
}
.dsc-range:active:enabled { cursor: grabbing; }
.dsc-range:disabled { cursor: default; }

@media (forced-colors: active) {
  .dsc-track::before { border: 1px solid CanvasText; background: Canvas; }
  .dsc-track::after { display: none; }
  .dsc-range::-webkit-slider-thumb { border-color: Highlight; background: Highlight; }
}
`
    return { inject: ['slots', 'modelDirectories', 'locale'], apply }
  },
})
