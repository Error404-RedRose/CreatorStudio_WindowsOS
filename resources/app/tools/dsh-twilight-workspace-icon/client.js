/**
 * Twilight workspace icon — Client half.
 *
 * DSH renders every Workspace header row with the shipped generic folder glyph
 * (`IconFolderCloseRegular` / `IconFolderOpenRegular`); the Workspace model has
 * no icon field and the sidebar declares no icon seat for those rows. This
 * decoration therefore tags the one row whose Workspace directory basename is
 * "Twilight Studio 3D" and paints the app's own icon over that glyph slot.
 *
 * Scope: only rows carrying `data-row-key="workspace:<id>"`, only the row whose
 * title matches, and only the leading 16x20 glyph cell. Nothing is replaced,
 * re-laid-out, or kept after the plugin is disposed.
 *
 * The shipped row hides its glyph and shows a chevron while hovered, so the
 * icon follows that behaviour for free: it is painted on the same cell.
 */
window.__ModuleLoader__.load({
  id: '@local/twilight-workspace-icon',
  factory() {
    // 64px PNG of the Twilight Studio 3D app icon, inlined so the sidebar needs
    // no asset route and the icon cannot 404.
    const ICON = 'data:image/png;base64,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'
    const ROW_SELECTOR = '[data-row-key^="workspace:"]'
    const LABEL = 'twilight studio 3d'
    const ROW_CLASS = 'twilight-workspace-icon-row'

    const CSS =
      '.' + ROW_CLASS + '>span:first-child{' +
      'background-image:url("' + ICON + '");' +
      'background-repeat:no-repeat;' +
      'background-position:center;' +
      'background-size:16px 16px;' +
      '}' +
      '.' + ROW_CLASS + '>span:first-child>svg{opacity:0}'

    /** The Workspace directory basename a header row is displaying, lower-cased. */
    function rowLabel(row) {
      const title = row.querySelector('[class*="title"]')
      return title === null ? '' : title.textContent.trim().toLowerCase()
    }

    /** Tag or untag every currently rendered Workspace header row. */
    function sweep(tagged) {
      for (const row of document.querySelectorAll(ROW_SELECTOR)) {
        const hit = rowLabel(row) === LABEL
        const marked = row.classList.contains(ROW_CLASS)
        if (hit && !marked) {
          row.classList.add(ROW_CLASS)
          tagged.add(row)
        } else if (!hit && marked) {
          row.classList.remove(ROW_CLASS)
          tagged.delete(row)
        }
      }
    }

    return {
      inject: [],
      apply(ctx) {
        ctx.effect(() => {
          const style = document.createElement('style')
          style.setAttribute('data-twilight-workspace-icon', '')
          style.textContent = CSS
          document.head.appendChild(style)

          const tagged = new Set()
          let frame = 0
          const run = () => {
            frame = 0
            sweep(tagged)
          }
          const schedule = () => {
            if (frame === 0) frame = requestAnimationFrame(run)
          }

          sweep(tagged)
          // Header rows mount, unmount and re-render on regrouping, search and
          // session activity; class changes do not retrigger this observer, so
          // tagging cannot loop.
          const observer = new MutationObserver(schedule)
          observer.observe(document.documentElement, {
            childList: true, subtree: true, characterData: true,
          })

          return () => {
            observer.disconnect()
            if (frame !== 0) cancelAnimationFrame(frame)
            style.remove()
            for (const row of tagged) row.classList.remove(ROW_CLASS)
            tagged.clear()
          }
        })
      },
    }
  },
})
