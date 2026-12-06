# Twilight workspace icon

DSH draws every Workspace header row in the sidebar with one generic folder glyph drawn by `@deepseek-ai/dsh-client-ui-workspace`. The Workspace model carries no icon field, and the sidebar declares no icon seat for those rows, so a per-workspace icon is not a shipped option.

This bundle adds that icon for a single workspace: the row whose Workspace directory basename is `Twilight Studio 3D` gets the app's own icon — the purple cube tile — painted over the shipped glyph cell.

## What it changes

- Only the leading 16x20 glyph cell of that one Workspace header row.
- Nothing else: no layout, no text, no other workspace, no session rows.
- The shipped hover behaviour still applies, because the icon is painted on the same cell the sidebar hides while the row is hovered to show its chevron.
- The row is matched on its rendered title, so it keeps working when Workspaces are regrouped, searched, or reordered, and it disappears cleanly when the row is not a Workspace header.

## Limitations

- The sidebar must be grouping by Workspace (**View options → Group by → WorkSpace** or **Workspace Tree**). In **Flat** grouping there are no header rows, so there is nothing to decorate.
- The decoration reads the shipped sidebar markup (the `data-row-key="workspace:…"` attribute and the row's title element) rather than a supported slot. A future DSH release that renames those could stop it working; the plugin then simply draws nothing and changes nothing else.
- The icon is painted, not authored into the app: it is a 64 px PNG embedded in the client module.

## Removing it

Disable the bundle in **Plugins** (or remove it). The stylesheet, the row marker and the mutation observer are all disposed with the plugin, so the shipped folder glyph returns immediately.

## Source

`client.js` is the whole implementation; `index.js` is an empty Host half that exists only so the bundle can publish its Client declaration.
