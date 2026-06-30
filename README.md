# Database text block refs

Workspace plugin for SiYuan. Adds block-reference picker and rich dynamic rendering for database text cells.

- Type `[[`, `((`, `【【`, or `（（` in a database text cell.
- Pick a block/doc from the popup.
- The cell stores raw dynamic Markdown like `((20260628133028-eplkyy3))`.
- Visible text is refreshed from `/api/block/getRefText`.

This plugin uses DOM hooks because SiYuan does not expose a first-class Attribute View text-cell render hook.

So better use https://github.com/BlackRule/siyuan patched
