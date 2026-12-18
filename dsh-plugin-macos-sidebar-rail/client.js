window.__ModuleLoader__.load({
  id: 'dsh-plugin-macos-sidebar-rail',
  factory(require) {
    const React = require('react')
    const slot = 'shell.overlay'
    const desktop = "html[data-platform='darwin']"
    // AppFrame still mounts SidebarRoot at width 0 on macOS. Only hide its
    // floating opener when the native sidebar's own toggle is available.
    const toggle = '[data-window-drag] [data-sidebar-toggle]'
    const frame = '[data-sidebar-collapsed][data-rightbar-collapsed]:not([data-sidebar-drawer]):not([data-rightbar-fullscreen])'
      + `:has(> [data-shell-leading]):has(> :not([data-shell-leading]) ${toggle})`
    const column = `${frame} > :not([data-shell-leading]):has(${toggle})`
    const strip = `${column} [data-window-drag]:has([data-sidebar-toggle])`

    const sidebar = `${desktop}:not([data-fullscreen]) :has(> ${toggle}):not([data-sidebar-drawer] *)`
    const workspace = `${sidebar} [data-sidebar-scrollport]:not([data-sidebar-collapsed] *)`

    // Reserve the host's 56px icon column only with the right panel closed.
    // Keep its inline grid and resize math intact. SidebarRoot renders all
    // pinned entries, including third-party panels, in their existing order.
    const css = `
      /* Empty space below the workspace list moves the window. Keep the
         navigation, workspace rows and native resize handle interactive. */
      ${sidebar} {
        user-select: none;
      }
      ${sidebar} :is(input, textarea, [contenteditable='true']) {
        user-select: text;
      }
      ${workspace} {
        -webkit-app-region: drag;
      }
      ${workspace} > *,
      ${desktop} [data-side='sidebar'],
      ${sidebar} [data-copy-version] {
        -webkit-app-region: no-drag;
      }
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
    `

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject(slot, () => ctx.slots.register(
          { name: slot, id: 'macos-sidebar-rail' },
          () => React.createElement('style', null, css),
        ))
      },
    }
  },
})
