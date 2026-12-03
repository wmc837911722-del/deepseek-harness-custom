// Desktop client entry. The host supplies its own React and per-session model directory.
window.__ModuleLoader__.load({
  id: 'dsh-plugin-codex-cli',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const slot = 'conversation.input.model.options'
    const adjustKeys = new Set(['ArrowLeft', 'ArrowRight', 'ArrowDown', 'ArrowUp', 'Home', 'End', 'PageUp', 'PageDown'])

    function icon(path) {
      return h('svg', { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.65,
        strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true }, h('path', { d: path }))
    }

    function EffortCard({ directory, model, levels, current, locked, reportFailure, t, resetLabel }) {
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
        h('style', null, cardStyle),
        h('span', { className: 'dsc-bolt', 'aria-hidden': true }, icon('m13.5 2-10 12H11l-1 8 11-13h-8.5l1-7Z')),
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

    function SliderOption({ directory, locked, reportFailure, t, resetLabel }) {
      const snapshot = React.useSyncExternalStore(
        callback => directory.store.subscribe(callback), () => directory.store.getSnapshot())
      const current = snapshot.current
      if (current?.provider !== 'codex-cli' && current?.provider !== 'codex-cli-fast') return null
      const model = snapshot.groups.find(group => group.id === current.provider)?.models.find(row => row.id === current.model)
      if (!model?.reasoning?.efforts.length) return null
      const levels = model.reasoning.defaultEffort === undefined
        ? [{ id: undefined, name: t('effort.providerDefault') }, ...model.reasoning.efforts]
        : model.reasoning.efforts
      return h(EffortCard, { key: model.id, directory, model, levels, current, t, locked: locked || !!snapshot.pending, reportFailure, resetLabel })
    }

    function apply(ctx) {
      ctx.slots.inject(slot, () => ctx.slots.register({
        name: slot, id: 'codex-cli-effort', order: -1, locale: 'model',
        inject: sessionId => ({ directory: ctx.modelDirectories.directoryFor(sessionId),
          resetLabel: ctx.locale.resolveText({ en: 'Reset to model default', zh: '恢复模型默认档位',
            ja: 'モデルの既定値に戻す', es: 'Restablecer el nivel del modelo', fr: 'Rétablir le niveau par défaut',
            de: 'Modellstandard wiederherstellen', ru: 'Восстановить уровень модели', pt: 'Restaurar nível padrão do modelo' }) }),
      }, SliderOption))
    }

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
.dsc-bolt {
  position: absolute;
  top: 14px;
  left: 12px;
  width: 14px;
  height: 14px;
  opacity: .7;
  pointer-events: none;
}
.dsc-bolt svg, .dsc-reset svg { display: block; width: 14px; height: 14px; }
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
