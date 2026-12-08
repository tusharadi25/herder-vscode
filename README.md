# Herdr for VS Code

Native VS Code client for `herdr-core` daemon — multi-agent orchestration inside the editor.

- Activity Bar: **Herdr** (Agents, Spaces, Machines)
- Terminals: `Pseudoterminal` bridge to herdr daemon (`terminal.send` / `terminal.attach`)
- Mission Control: kanban board via `herdr.missionControl`
- Status Bar + file links + blocked-agent jump

---

## Requirements

- VS Code `^1.85.0` (for `workspace.isTrusted`, `LogOutputChannel`, QuickPick separators)
- `herdr-core` daemon running (`hc run --bg` or via `herdr.createTerminal`)

## Install & Run

```bash
npm install
npm run build
# or watch
npm run watch
```

Launch extension host (`F5`) or package with `vsce`.

---

## Layout system — safe extensible / agent-modifiable architecture

The extension exposes a **user-gated layout proposal system**. Agents (or humans) can propose a workspace layout, but it is never applied silently unless the user explicitly opts in.

### Layout file

**Path:** `<workspace>/.herdr/layout.json` (one per workspace folder; first folder is primary for single-root, each folder watched in multi-root)

File is watched with `FileSystemWatcher` debounced 500ms. Edits trigger validation → diff preview → user **Apply**.

Example:

```json
{
  "views": {
    "type": "kanban",
    "filter": { "space": "frontend", "state": "blocked" }
  },
  "statusBar": {
    "tokens": ["blocked", "working"]
  }
}
```

### Schema

Defined in `src/layout/schema.ts` with manual Zod-like validation (no `zod` dependency).

```ts
type ViewType = 'kanban' | 'grid' | 'list';

interface HerdrLayout {
  views: {
    type: ViewType;                 // required
    filter?: {
      space?: string;               // optional, string if present
      state?: string;               // optional, string if present
    };
  };
  statusBar?: {
    tokens: string[];               // required if statusBar present, string[]
  };
}
```

Validation rules:

- `views` required, must be object
- `views.type` required, must be one of `kanban | grid | list`
- `views.filter` optional, if present must be object; `space`/`state` must be strings when present
- `statusBar` optional, if present must be object with `tokens: string[]`
- Unknown keys are stripped (extensible — future fields ignored, not rejected)
- Invalid JSON or schema violation shows `ErrorMessage` and is not applied; see Output channel `Herdr`

Programmatic API:

```ts
import { validateLayout, safeParseLayout, parseLayout, DEFAULT_LAYOUT } from './layout/schema';

const res = validateLayout(json);
if (!res.success) console.error(res.errors);
else apply(res.data);
```

### Preview & Apply flow

1. File watcher (or agent doc proposal) detects new raw JSON
2. `validateLayout()` runs — errors block the flow with notification
3. If `newLayout === appliedLayout` → no-op
4. Else check `shouldAutoApply()`:
   - `herdr.layouts.autoApply = 'always'` → apply immediately
   - `herdr.layouts.autoApply = 'trustedWorkspaces'` && `workspace.isTrusted` → apply immediately
   - `herdr.layouts.autoApply = 'never'` (default) → show **diff preview QuickPick**
5. QuickPick shows:
   - **Summary** — semantic deltas (`views.type: list → kanban`, `filter.space: (none) → frontend`)
   - **Old vs New** — pretty-printed JSON sections with `$(dash)` / `$(add)` codicons
   - Actions: `$(check) Apply new layout` and `$(close) Dismiss`
6. User must select **Apply** — otherwise pending proposal stays in memory until dismissed or replaced

Implementation: `src/layout/layoutManager.ts` — `LayoutManager` class (`vscode.Disposable`), debounced 500ms, preview guard (`previewOpen`), `onDidChangeLayout` event, `setContext` updates.

### Configuration — `herdr.layouts.autoApply`

Contributes in `package.json`:

```json
"herdr.layouts.autoApply": {
  "type": "string",
  "enum": ["never", "trustedWorkspaces", "always"],
  "default": "never"
}
```

Handling in `LayoutManager`:

```ts
private shouldAutoApply(): boolean {
  const mode = getConfig('herdr.layouts.autoApply');
  if (mode === 'always') return true;
  if (mode === 'trustedWorkspaces') return vscode.workspace.isTrusted;
  return false;
}
```

- `never` — always gate behind preview (recommended)
- `trustedWorkspaces` — auto-apply only when `workspace.isTrusted === true` (VS Code Workspace Trust)
- `always` — auto-apply even in untrusted workspaces (use with care)

Changing the setting while a proposal is pending will auto-apply the pending layout if the new mode permits.

Commands:

- `herdr.layout.applyPending` — apply pending proposal (when exists)
- `herdr.layout.showCurrent` — open current/default layout as JSON preview

### AGENTS.md integration — agent proposal path

Agents running under herdr (via `hc run`) can propose layouts programmatically without writing directly to the filesystem (useful for sandboxed writes).

**Preferred agent path:**

```ts
// From agent (herdr terminal), via daemon client:
await client.request('doc.set', {
  name: 'herdr-layout-proposal',
  value: {
    views: { type: 'grid', filter: { state: 'working' } },
    statusBar: { tokens: ['working'] }
  }
});
```

The VS Code extension subscribes to `events.subscribe` and listens for doc events with `name === 'herdr-layout-proposal'` in multiple shapes (`type:'doc'`, `method:'doc'`, `data.name`, `params.name`). On receipt:

```
agent --doc.set--> herdr-core daemon --events--> LayoutManager.tryHandleDocEvent()
  -> handleProposalFromDoc() validates -> handleValidatedProposal() -> autoApply? apply : preview QuickPick
```

Alternative agent path (direct file write, if allowed by workspace policy):

```bash
mkdir -p .herdr
cat > .herdr/layout.json <<'JSON'
{
  "views": { "type": "list", "filter": { "space": "backend" } },
  "statusBar": { "tokens": ["blocked"] }
}
JSON
# FileSystemWatcher will pick it up in <500ms -> preview
```

**For agent authors:** see `AGENTS.md` in this repo for the contract (proposal schema, trust expectations, and requirement to wait for human Apply).

See also: `src/layout/layoutManager.ts` + `src/layout/schema.ts`.

---

## Configuration

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `herdr.daemon.socketPath` | string | `""` | Override daemon socket path (empty = auto-detect) |
| `herdr.terminal.renderer` | `native` \| `webview` | `native` | Terminal renderer |
| `herdr.sidebar.groupBy` | `attention` \| `space` | `attention` | Sidebar grouping |
| `herdr.notifications.sound` | boolean | `true` | Play sound on blocked/error |
| `herdr.layouts.autoApply` | `never` \| `trustedWorkspaces` \| `always` | `never` | Layout auto-apply gate (respects Workspace Trust) |

---

## Development

```bash
npm run compile   # tsc --noEmit typecheck
npm run build     # esbuild bundle -> out/extension.js
```

No extra runtime deps. Validation is manual (Zod-like) to keep bundle small.

## Security

- Workspace Trust gate: untrusted workspaces never auto-apply unless `autoApply: always`
- Layout JSON never executes code — pure data, validated before apply
- Diff preview is mandatory by default — transparent human-in-the-loop
