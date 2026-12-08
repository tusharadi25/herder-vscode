# AGENTS.md — Herdr Layout Proposal Contract

This file defines how agents operating under `herdr-core` should propose workspace layout changes to the Herdr for VS Code extension.

## Goal

Allow agents to suggest layout changes (e.g., switch to kanban, filter by space/state, customize status bar tokens) without bypassing human approval.

## Proposing a layout

### Preferred: doc proposal (no direct FS write required)

Agents should use the daemon doc API:

```js
await client.request('doc.set', {
  name: 'herdr-layout-proposal',
  value: {
    views: { type: 'kanban', filter: { space: 'frontend', state: 'blocked' } },
    statusBar: { tokens: ['blocked', 'working'] }
  }
});
```

- `value` must conform to the layout schema in `src/layout/schema.ts`.
- The extension's `LayoutManager` listens via `client.onEvent` for any event where `name === 'herdr-layout-proposal'` (supports shapes: `type:'doc'`, `method:'doc'`, `data.name`, `params.name`).
- On receipt it validates, then either auto-applies (if `herdr.layouts.autoApply` + `workspace.isTrusted` permits) or shows a diff preview QuickPick requiring user **Apply**.
- Do not poll — fire-and-forget. The human will see `Herdr layout proposal — agent doc proposal` QuickPick.

### Alternative: filesystem proposal

If the workspace policy allows sandboxed writes, you may write:

```
<workspace>/.herdr/layout.json
```

Same schema. The `FileSystemWatcher` (500ms debounce) will pick it up and show the same preview gate.

Prefer the doc path when available; it works even when the workspace folder is read-only to the agent.

## Schema

```json
{
  "views": {
    "type": "kanban | grid | list",
    "filter": { "space": "string?", "state": "string?" }
  },
  "statusBar": {
    "tokens": ["string"]
  }
}
```

- `views` required, `views.type` must be `kanban | grid | list`.
- `views.filter` optional; if present, `space`/`state` must be strings.
- `statusBar` optional; if present, `tokens` must be `string[]`.
- Unknown keys are ignored (extensible) — do not rely on them being preserved.
- Invalid proposals are rejected with an error notification and output log; you will not get a retry automatically.

## Rules

1. **One proposal at a time** — if a preview is already open, the manager queues the latest as pending and ignores intermediate; avoid spamming.
2. **Be explicit** — include only fields you intend to change; omitted optional fields mean "no preference" (e.g., omitting `statusBar` leaves prior tokens untouched on apply? Currently apply replaces whole layout — send full desired layout).
3. **Wait for Apply** — after proposing, do not assume success. The human must click `Apply new layout` in the QuickPick unless `herdr.layouts.autoApply` is `always` or `trustedWorkspaces` + trusted. Listen for confirmation via your own channel or re-read `.herdr/layout.json` after human action.
4. **Respect trust** — do not attempt to change `herdr.layouts.autoApply` yourself. It is a user setting gated by Workspace Trust.
5. **Idempotency** — proposing the same layout as currently applied is a no-op (no preview shown).

## Example end-to-end

Agent decides user needs kanban filtered to blocked frontend:

```js
await client.request('doc.set', {
  name: 'herdr-layout-proposal',
  value: { views: { type: 'kanban', filter: { space: 'frontend', state: 'blocked' } } }
});
// → VS Code shows QuickPick:
//   Summary: views.type: list → kanban
//   Old / New JSON diff
//   [Apply new layout] [Dismiss]
// Human clicks Apply → extension fires onDidChangeLayout, updates context herdr:layoutType
```

## Testing your proposal

You can test locally:

```bash
npm run build
# In extension host, set herdr.layouts.autoApply to 'never' (default)
# From agent terminal, run doc.set above
# Verify QuickPick appears with old vs new diff
```

See `README.md` for full layout system documentation.
