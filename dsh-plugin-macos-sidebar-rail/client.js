window.__ModuleLoader__.load({
  id: 'dsh-plugin-macos-sidebar-rail',
  factory(require) {
    const React = require('react')
    const slot = 'shell.overlay'
    const desktop = "html[data-platform='darwin']"
    const windowedDesktop = `${desktop}:not([data-fullscreen])`
    const frame = '[data-sidebar-collapsed][data-rightbar-collapsed]:not([data-sidebar-drawer]):has(> [data-shell-leading]):has(> :not([data-shell-leading]) [data-sidebar-toggle])'
    const column = `${frame} > :not([data-shell-leading]):has([data-sidebar-toggle])`
    const strip = `${column} [data-window-drag]:has([data-sidebar-toggle])`
    const bots = '[data-dsh-bots-panel]'
    const rail = `${bots} > [data-dsh-bots-rail]`
    const detail = `${bots} [data-dsh-bots-detail]`
    const collapsedBots = `${windowedDesktop} [data-sidebar-collapsed]:not([data-sidebar-drawer]) ${bots}`
    const collapsedHeaders = `${collapsedBots} :is([data-dsh-bots-rail-head], [data-dsh-bots-detail] > header)`
    const expandedDetailHeader = `${windowedDesktop} ${detail} > header:not([data-sidebar-collapsed] *, [data-sidebar-drawer] *)`
    const botsHeader = `:is(${collapsedHeaders}, ${expandedDetailHeader})`
    const headerControls = ":is(button, a, input, select, textarea, [role='button'], [role='menu'], [role='tablist'], [contenteditable])"
    const chat = `${detail} [data-dsh-bots-chat]`
    const working = `${chat} [data-dsh-bots-thread] [data-dsh-bots-working]`
    const askCard = `${chat} [data-dsh-bots-asks] > [data-dsh-bots-ask]`
    const composer = `${chat} [data-dsh-bots-composer-box]`
    const composerRow = `${composer} > div:has(> [data-dsh-bots-composer])`
    const composerBody = `${chat} .dshb-chatmain > div > div:has(> [data-dsh-bots-composer-box])`

    // Restore the rail when the native right panel is closed, leaving its width and drag math alone.
    // Reserve space without replacing the host's inline grid tracks.
    // The existing zero-width sidebar grid item stays in its row and paints in that space.
    const css = `
      ${desktop} ${frame} {
        --dsh-macos-rail-width: 56px;
        --dsh-frame-leading-clearance: 16px;
        padding-inline-start: var(--dsh-macos-rail-width);
      }
      ${desktop} ${column} {
        position: relative;
        inset-inline-start: calc(-1 * var(--dsh-macos-rail-width));
        inline-size: var(--dsh-macos-rail-width);
      }
      ${desktop} ${frame} > [data-shell-leading] {
        display: none;
      }
      ${desktop} ${strip} {
        justify-content: center;
        block-size: 36px;
        margin: 28px 0 12px;
        padding: 0;
      }
      ${desktop} ${strip} + [data-window-drag] {
        display: none;
      }
      ${desktop}[data-fullscreen] ${frame} {
        --dsh-frame-leading-clearance: 0px;
      }
      ${desktop}[data-fullscreen] ${strip} {
        margin-block-start: 0;
      }
      /* The Bots detail title bar stays draggable with either sidebar state. */
      ${botsHeader} {
        -webkit-app-region: drag;
      }
      ${botsHeader} ${headerControls},
      ${expandedDetailHeader} > div:first-child > div:nth-child(2) span,
      ${expandedDetailHeader} > div:first-child > [data-dsh-bots-avatar] {
        -webkit-app-region: no-drag;
      }
      ${expandedDetailHeader} > [role='tablist'] {
        inline-size: fit-content;
        max-inline-size: 100%;
      }
    `

    // The Bots client ships its layout values inline. Override only the visual
    // properties owned by this theme, keeping the native controls in place.
    const botsTheme = `
      ${bots} {
        --bots-canvas: var(--dsw-alias-bg-base);
        --bots-ink: var(--dsw-alias-label-primary);
        --bots-muted: color-mix(in srgb, var(--bots-ink) 68%, var(--bots-canvas));
        --bots-blue: #245cba;
        --bots-blue-ink: color-mix(in srgb, #4084ec 42%, var(--bots-ink));
        --bots-rail: color-mix(in srgb, var(--bots-blue) 4%, var(--bots-canvas));
        --bots-hover: color-mix(in srgb, var(--bots-blue) 8%, var(--bots-canvas));
        --bots-selected: color-mix(in srgb, #4084ec 17%, var(--bots-canvas));
        --bots-reply-surface: color-mix(in srgb, var(--bots-ink) 5%, var(--bots-canvas));
        --bots-sent-surface: #243e66;
        --bots-rule: color-mix(in srgb, var(--bots-ink) 13%, var(--bots-canvas));
        --bots-field-rule: color-mix(in srgb, var(--bots-ink) 25%, var(--bots-canvas));
        --bots-focus: #3d7be3;
        --bots-chat-width: 48rem;
        --bots-gutter: clamp(1rem, 4cqi, 2rem);
        container: bots-panel / inline-size;
        scrollbar-color: var(--bots-field-rule) transparent;
      }

      ${rail} {
        width: 288px !important;
        background: var(--bots-rail) !important;
        border-color: var(--bots-rule) !important;
      }
      ${rail} [data-dsh-bots-rail-head] > :first-child {
        font-size: 17px !important;
      }
      ${rail} [data-dsh-bots-rail-head] > :first-child svg {
        color: var(--bots-blue-ink);
        stroke: currentColor;
      }
      ${rail} .dshb-input {
        background: var(--bots-canvas);
        border-color: var(--bots-rule);
        border-radius: 9px;
      }
      ${rail} .dshb-input::placeholder,
      ${chat} [data-dsh-bots-composer]::placeholder {
        color: var(--bots-muted);
      }
      ${rail} :is(.dshb-row, .dshb-grouphead):not([data-active='true']):hover {
        background: var(--bots-hover) !important;
      }
      ${rail} .dshb-row[data-active='true'] {
        background: var(--bots-selected);
        box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--bots-focus) 32%, transparent);
      }
      ${rail} [data-dsh-bots-row] {
        min-height: 52px;
      }
      ${rail} [data-dsh-bots-row] > span:nth-child(2) > span:first-child > span:last-child {
        flex-shrink: 3;
        max-inline-size: 26%;
      }
      ${rail} [data-dsh-bots-group-toggle] {
        min-height: 34px !important;
        padding-block: 5px !important;
        color: var(--bots-muted) !important;
      }
      ${rail} [data-dsh-bots-nav] {
        padding: 10px 8px !important;
        border-color: var(--bots-rule) !important;
      }

      ${detail} > header {
        padding: 14px var(--bots-gutter) 0 !important;
        border-color: var(--bots-rule) !important;
      }
      ${detail} > header > div:first-child > [data-dsh-bots-avatar] {
        width: 40px !important;
        height: 40px !important;
      }
      ${detail} > header > div:first-child > [data-dsh-bots-avatar] > [data-dsh-bots-initials] {
        font-size: 16px !important;
      }
      ${detail} > header > div:first-child > div:nth-child(2) > div:first-child > span:first-child {
        font-size: 19px !important;
        letter-spacing: -.01em;
      }
      ${detail} > header .dshb-mono {
        flex: 0 0 auto;
        min-width: 0;
        max-inline-size: 45%;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      ${detail} > header [role='tablist'] {
        margin-top: 8px !important;
        overflow-x: auto;
        scrollbar-width: thin;
      }
      ${detail} [data-dsh-bots-tab] {
        flex: none;
        height: 32px;
        margin: 0 2px 5px 0;
        padding: 0 10px;
        border-radius: 7px;
        color: var(--bots-muted);
        white-space: nowrap;
      }
      ${detail} [data-dsh-bots-tab]:hover {
        background: var(--bots-hover);
      }
      ${detail} [data-dsh-bots-tab][aria-selected='true'] {
        background: var(--bots-selected);
        color: var(--bots-blue-ink);
      }
      ${detail} [data-dsh-bots-tab][aria-selected='true']::after {
        content: none;
      }
      ${bots} :is([data-dsh-bots-tab], .dshb-row, .dshb-grouphead, .dshb-btn):focus-visible {
        outline: 2px solid var(--bots-focus);
        outline-offset: -2px;
      }

      ${chat} [data-dsh-bots-thread] {
        padding: 12px var(--bots-gutter) !important;
      }
      ${chat} [data-dsh-bots-thread] > div:first-child > div:not([data-dsh-bots-chat-empty]),
      ${chat} [data-dsh-bots-thread] > div:nth-child(2),
      ${composerBody} {
        max-width: var(--bots-chat-width) !important;
      }
      ${chat} [data-dsh-bots-reply-text] {
        align-self: flex-start;
        max-inline-size: min(100%, 42rem);
        padding: 9px 13px;
        border-radius: 5px 15px 15px;
        background: var(--bots-reply-surface);
        font-size: max(14px, var(--dsh-content-font-size, 14px));
        line-height: 1.65;
      }
      ${chat} [data-dsh-bots-msg='user'] > div > div:has(.dshb-md-light) {
        max-width: min(78%, 40rem) !important;
        padding: 9px 13px !important;
        border-radius: 15px 5px 15px 15px !important;
        background: var(--bots-sent-surface) !important;
        color: #fff !important;
        font-size: max(14px, var(--dsh-content-font-size, 14px)) !important;
      }
      ${chat} [data-dsh-bots-traffic][data-level='line'] {
        margin-block: 6px;
        border-inline-start-width: 1px;
        border-color: var(--bots-rule);
      }
      ${chat} [data-dsh-bots-pending] {
        display: inline-flex;
        align-items: center;
        gap: 5px;
        padding: 1px 8px;
        border-radius: 999px;
        background: var(--bots-hover);
        color: var(--bots-blue-ink) !important;
      }
      ${chat} [data-dsh-bots-pending]::before {
        content: '';
        width: 5px;
        height: 5px;
        flex: none;
        border-radius: 50%;
        background: currentColor;
      }
      ${working} {
        margin: 8px 0 0 40px;
        padding: 8px 10px !important;
        gap: 8px !important;
        border-radius: 12px;
        background: var(--bots-hover);
      }
      ${working} > div:last-child {
        flex-wrap: wrap;
        gap: 3px 8px !important;
      }
      ${working} > div:last-child > span:first-child {
        flex: 0 1 auto !important;
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      ${working} [data-dsh-bots-live='working'] {
        color: var(--bots-blue-ink) !important;
      }
      ${working} :is(.dshb-live-time, [data-dsh-bots-live-total]) {
        color: var(--bots-muted) !important;
      }
      ${working} .dshb-dots > i {
        background: var(--bots-blue-ink);
      }
      ${working} .dshb-avring-working {
        animation: none;
      }
      ${askCard} {
        --bots-ask-ink: color-mix(in srgb, #a96719 38%, var(--bots-ink));
        border-color: color-mix(in srgb, var(--bots-ask-ink) 25%, var(--bots-canvas)) !important;
        background: color-mix(in srgb, #c88831 8%, var(--bots-canvas));
      }
      ${askCard} > div:first-child {
        color: var(--bots-ask-ink) !important;
        font-size: max(12px, var(--dsh-content-font-size-secondary, 12px)) !important;
      }
      ${chat} [data-dsh-bots-chat-empty] {
        max-width: 31rem !important;
        padding: clamp(32px, 8vh, 76px) 0 24px !important;
      }
      ${chat} [data-dsh-bots-chat-empty] > div:nth-child(2) {
        font-size: clamp(19px, 3.2cqi, 25px) !important;
        letter-spacing: -.02em;
        text-wrap: balance;
      }
      ${chat} [data-dsh-bots-chat-empty] > div:last-child {
        gap: 0 !important;
        margin-top: 14px !important;
        border-block: 1px solid var(--bots-rule);
      }
      ${chat} [data-dsh-bots-suggestion] {
        min-height: 42px;
        border: 0 !important;
        border-radius: 0;
        background: transparent !important;
      }
      ${chat} [data-dsh-bots-suggestion] + [data-dsh-bots-suggestion] {
        border-top: 1px solid var(--bots-rule) !important;
      }
      ${chat} [data-dsh-bots-suggestion]:hover {
        background: var(--bots-hover) !important;
      }

      ${chat} .dshb-chatmain > div:has(> div > [data-dsh-bots-composer-box]) {
        padding: 8px var(--bots-gutter) 14px !important;
        border-top: 0 !important;
      }
      ${composer} {
        padding: 0;
        border: 0;
        background: transparent;
      }
      ${composer}[data-drop='true'] {
        box-shadow: none;
      }
      ${composerRow} {
        gap: 4px !important;
        padding: 4px 5px;
        border: 1px solid var(--bots-field-rule);
        border-radius: 16px;
        background: color-mix(in srgb, var(--bots-blue) 2%, var(--bots-canvas));
      }
      ${composerRow}:has(> [data-dsh-bots-composer][rows='1']) {
        border-radius: 999px;
      }
      ${composerRow}:focus-within,
      ${composer}[data-drop='true'] > div:has(> [data-dsh-bots-composer]) {
        border-color: var(--bots-focus);
      }
      ${composerRow} :is([data-dsh-bots-attach='chat'], [data-dsh-bots-file-button='chat'], [data-dsh-bots-send]) {
        flex: none;
        border-radius: 50% !important;
      }
      ${composerRow} [data-dsh-bots-file-button='chat'][aria-expanded='true'] {
        color: var(--bots-blue-ink);
        background: var(--bots-selected);
      }
      ${chat} [data-dsh-bots-composer] {
        caret-color: var(--bots-blue-ink);
        font-size: max(14px, var(--dsh-content-font-size, 14px)) !important;
      }
      ${chat} [data-dsh-bots-composer-box] + div {
        color: var(--bots-muted) !important;
      }
      ${rail} [data-dsh-bots-new],
      ${chat} [data-dsh-bots-send]:not(:disabled) {
        background: var(--bots-blue);
        color: white;
      }
      ${chat} [data-dsh-bots-send]:disabled {
        background: var(--bots-selected);
        color: var(--bots-muted);
        opacity: 1;
      }
      ${chat} ::selection {
        background: var(--bots-selected);
        color: var(--bots-ink);
      }

      @container bots-panel (max-width: 1080px) {
        ${rail} { width: 252px !important; }
      }
      @container bots-panel (max-width: 820px) {
        ${rail} { width: 216px !important; }
        ${detail} > header > div:first-child { flex-wrap: wrap; }
        ${detail} > header > div:first-child > div:last-child { margin-inline-start: auto; }
      }
      @media (prefers-reduced-motion: reduce) {
        ${bots} :is(.dshb-fade, .dshb-row, .dshb-tab, .dshb-btn) {
          animation: none;
          transition: none;
        }
        ${working} .dshb-dots > i {
          animation: none;
        }
      }
    `

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject(slot, () => ctx.slots.register(
          { name: slot, id: 'macos-sidebar-rail' },
          () => React.createElement('style', null, css + botsTheme),
        ))
      },
    }
  },
})
