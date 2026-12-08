import * as vscode from 'vscode';
import { HerdrClient } from '../client/herdrClient';
import {
  HerdrLayout,
  validateLayout,
  layoutsEqual,
  stringifyLayout,
  DEFAULT_LAYOUT,
} from './schema';

/**
 * LayoutManager — safe extensible layout / agent-modifiable architecture.
 *
 * - Loads `.herdr/layout.json` from workspace (first folder, watches all).
 * - Validates via manual Zod-like schema (src/layout/schema.ts).
 * - Shows diff preview QuickPick (old vs new) and requires user Apply.
 * - Respects `herdr.layouts.autoApply` config + `workspace.isTrusted` gate.
 * - Uses FileSystemWatcher debounced 500ms.
 * - Also handles agent proposals via doc: client.request('doc.set', {name:'herdr-layout-proposal'})
 */
export class LayoutManager implements vscode.Disposable {
  private appliedLayout: HerdrLayout | null = null;
  private pendingLayout: HerdrLayout | null = null;
  private pendingSource: string | null = null;
  private watchers: vscode.FileSystemWatcher[] = [];
  private debounceTimer: NodeJS.Timeout | undefined;
  private disposables: vscode.Disposable[] = [];
  private _onDidChangeLayout = new vscode.EventEmitter<HerdrLayout>();
  readonly onDidChangeLayout = this._onDidChangeLayout.event;

  private previewOpen = false;

  constructor(
    private ctx: vscode.ExtensionContext,
    private output: vscode.LogOutputChannel,
    private client: HerdrClient,
  ) {}

  /** Current applied layout (null = none yet / using defaults). */
  get current(): HerdrLayout | null {
    return this.appliedLayout;
  }

  /** Initialize: load existing file, setup watchers + doc listener + config listener. */
  async init(): Promise<void> {
    this.setupWatchers();
    this.setupDocListener();
    this.setupConfigListener();

    // Register command for manual preview/apply if needed
    this.disposables.push(
      vscode.commands.registerCommand('herdr.layout.applyPending', async () => {
        if (this.pendingLayout) {
          this.applyLayout(this.pendingLayout, this.pendingSource ?? 'pending');
        } else {
          vscode.window.showInformationMessage('Herdr: no pending layout to apply');
        }
      }),
      vscode.commands.registerCommand('herdr.layout.showCurrent', async () => {
        const cur = this.appliedLayout ?? DEFAULT_LAYOUT;
        const doc = await vscode.workspace.openTextDocument({
          language: 'json',
          content: stringifyLayout(cur),
        });
        vscode.window.showTextDocument(doc);
      }),
    );

    await this.loadAndPropose('startup');
  }

  private getLayoutUris(): vscode.Uri[] {
    const folders = vscode.workspace.workspaceFolders ?? [];
    if (!folders.length) return [];
    return folders.map((f) => vscode.Uri.joinPath(f.uri, '.herdr', 'layout.json'));
  }

  private getPrimaryUri(): vscode.Uri | undefined {
    const uris = this.getLayoutUris();
    return uris[0];
  }

  private configAutoApply(): string {
    return vscode.workspace.getConfiguration('herdr').get<string>('layouts.autoApply', 'never');
  }

  private shouldAutoApply(): boolean {
    const mode = this.configAutoApply();
    if (mode === 'always') return true;
    if (mode === 'trustedWorkspaces') return vscode.workspace.isTrusted ?? false;
    return false; // 'never'
  }

  private setupWatchers(): void {
    const folders = vscode.workspace.workspaceFolders ?? [];
    if (!folders.length) {
      this.output.info('[herdr/layout] no workspace folders — watcher not setup');
      return;
    }
    for (const folder of folders) {
      const pattern = new vscode.RelativePattern(folder, '.herdr/layout.json');
      const watcher = vscode.workspace.createFileSystemWatcher(pattern);
      watcher.onDidChange(() => this.scheduleReload('file change'), this, this.disposables);
      watcher.onDidCreate(() => this.scheduleReload('file create'), this, this.disposables);
      watcher.onDidDelete(() => this.onFileDeleted(), this, this.disposables);
      this.watchers.push(watcher);
      this.disposables.push(watcher);
    }
    this.output.info(`[herdr/layout] watching ${this.watchers.length} workspace folder(s) for .herdr/layout.json`);
  }

  private scheduleReload(source: string): void {
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = undefined;
      this.loadAndPropose(source).catch((e) => this.output.warn(`[herdr/layout] reload failed: ${e}`));
    }, 500);
  }

  private onFileDeleted(): void {
    this.output.info('[herdr/layout] layout file deleted — keeping applied layout in memory');
    // Do not clear applied; could optionally notify.
  }

  private setupDocListener(): void {
    // Agent writes proposal via client.request('doc.set', {name:'herdr-layout-proposal', value: layout})
    // Daemon should broadcast via events.subscribe; we listen generically.
    const d = this.client.onEvent((evt: any) => {
      const handled = this.tryHandleDocEvent(evt);
      if (handled) {
        this.output.info('[herdr/layout] received agent proposal via doc event');
      }
    });
    // onEvent returns Disposable-like? our HerdrClient returns vscode.Event; push to disposables
    // Actually client.onEvent returns Disposable via EventEmitter event registration.
    this.disposables.push(d as vscode.Disposable);
  }

  private setupConfigListener(): void {
    this.disposables.push(
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('herdr.layouts.autoApply')) {
          this.output.info(`[herdr/layout] config herdr.layouts.autoApply changed to ${this.configAutoApply()}`);
          // If pending and now autoApply true, auto apply
          if (this.pendingLayout && this.shouldAutoApply()) {
            this.output.info('[herdr/layout] autoApply now enabled — applying pending layout');
            this.applyLayout(this.pendingLayout, this.pendingSource ?? 'config change');
          }
        }
      }),
    );
  }

  private tryHandleDocEvent(evt: any): boolean {
    // Try multiple shapes herdr-core might emit
    const candidates: unknown[] = [];

    // shape 1: { type:'doc', data:{ name, value } }
    if (evt?.type === 'doc' && evt?.data?.name === 'herdr-layout-proposal') {
      candidates.push(evt.data.value);
    }
    // shape 2: { method:'doc', params:{ name, value } }
    if (evt?.method === 'doc' && evt?.params?.name === 'herdr-layout-proposal') {
      candidates.push(evt.params.value);
    }
    // shape 3: { type:'doc', name, value }
    if (evt?.name === 'herdr-layout-proposal' && evt?.value !== undefined) {
      candidates.push(evt.value);
    }
    // shape 4: { data:{ name:'herdr-layout-proposal', value } } without type
    if (evt?.data?.name === 'herdr-layout-proposal' && evt?.data?.value !== undefined) {
      candidates.push(evt.data.value);
    }
    // shape 5: generic { name:'herdr-layout-proposal' }
    if (evt?.params?.name === 'herdr-layout-proposal' && evt?.params?.value !== undefined) {
      candidates.push(evt.params.value);
    }

    if (!candidates.length) return false;

    for (const raw of candidates) {
      this.handleProposalFromDoc(raw, 'agent doc proposal').catch((e) =>
        this.output.warn(`[herdr/layout] doc proposal handling failed: ${e}`),
      );
    }
    return true;
  }

  /** Handle proposal coming from file load (already parsed object). */
  private async handleValidatedProposal(next: HerdrLayout, source: string): Promise<void> {
    if (layoutsEqual(this.appliedLayout, next)) {
      this.output.info(`[herdr/layout] ${source} — no change (equal to applied)`);
      // Clear pending if it was this exact layout
      if (this.pendingLayout && layoutsEqual(this.pendingLayout, next)) {
        this.pendingLayout = null;
        this.pendingSource = null;
      }
      return;
    }

    this.pendingLayout = next;
    this.pendingSource = source;

    if (this.shouldAutoApply()) {
      // Respect isTrusted already via shouldAutoApply; but double-gate for safety:
      // if workspace is untrusted and mode is never/trustedWorkspaces false, we wouldn't be here.
      this.output.info(`[herdr/layout] autoApply=${this.configAutoApply()} trusted=${vscode.workspace.isTrusted} — applying ${source} automatically`);
      this.applyLayout(next, source);
      return;
    }

    this.output.info(`[herdr/layout] ${source} — showing diff preview (autoApply=${this.configAutoApply()} trusted=${vscode.workspace.isTrusted})`);
    await this.showDiffPreview(this.appliedLayout, next, source);
  }

  /** Public entry for agent doc proposals (validates). */
  async handleProposalFromDoc(raw: unknown, source: string): Promise<void> {
    // raw may be stringified JSON or object
    let parsed: unknown = raw;
    if (typeof raw === 'string') {
      try {
        parsed = JSON.parse(raw);
      } catch {
        vscode.window.showErrorMessage(`Herdr layout proposal invalid JSON (${source})`);
        return;
      }
    }
    const res = validateLayout(parsed);
    if (!res.success || !res.data) {
      const msg = `Herdr layout proposal invalid (${source}): ${res.errors?.join('; ')}`;
      this.output.warn(`[herdr/layout] ${msg}`);
      vscode.window.showErrorMessage(msg);
      return;
    }
    await this.handleValidatedProposal(res.data, source);
  }

  /** Load from disk, validate, then propose. */
  async loadAndPropose(source: string): Promise<void> {
    const uris = this.getLayoutUris();
    if (!uris.length) {
      this.output.info('[herdr/layout] no workspace folder — skip load');
      return;
    }

    let foundUri: vscode.Uri | undefined;
    let content: Uint8Array | undefined;

    for (const uri of uris) {
      try {
        content = await vscode.workspace.fs.readFile(uri);
        foundUri = uri;
        break;
      } catch {
        // not found in this folder, try next
        continue;
      }
    }

    if (!content || !foundUri) {
      this.output.info(`[herdr/layout] ${source} — no .herdr/layout.json found`);
      return;
    }

    const text = Buffer.from(content).toString('utf8');
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch (e: any) {
      const msg = `Herdr layout JSON parse error in ${foundUri.fsPath}: ${e.message}`;
      this.output.warn(`[herdr/layout] ${msg}`);
      vscode.window.showErrorMessage(msg);
      return;
    }

    const res = validateLayout(raw);
    if (!res.success || !res.data) {
      const msg = `Herdr layout invalid in ${vscode.workspace.asRelativePath(foundUri)}: ${res.errors?.join('; ')}`;
      this.output.warn(`[herdr/layout] ${msg}`);
      vscode.window.showErrorMessage(msg);
      return;
    }

    this.output.info(`[herdr/layout] loaded ${vscode.workspace.asRelativePath(foundUri)} -> ${JSON.stringify(res.data)}`);
    await this.handleValidatedProposal(res.data, `file:${vscode.workspace.asRelativePath(foundUri)}`);
  }

  private buildDiffItems(old: HerdrLayout | null, next: HerdrLayout): vscode.QuickPickItem[] {
    const oldStr = old ? stringifyLayout(old) : '(no previous layout — first time)';
    const newStr = stringifyLayout(next);

    const oldLines = oldStr.split('\n');
    const newLines = newStr.split('\n');

    // Simple unified diff-ish: show old vs new with prefixes
    const items: vscode.QuickPickItem[] = [];

    // Use separator kind where supported
    const sep = (label: string): vscode.QuickPickItem => ({
      label,
      kind: vscode.QuickPickItemKind.Separator,
    });

    items.push(sep('Old layout'));
    for (const line of oldLines) {
      items.push({ label: `$(dash) ${line}`, description: 'old' });
    }
    items.push(sep('New layout'));
    for (const line of newLines) {
      items.push({ label: `$(add) ${line}`, description: 'new' });
    }

    // Summary of semantic changes
    const semantic: string[] = [];
    if (!old) {
      semantic.push('Initial layout creation');
    } else {
      if (old.views.type !== next.views.type) semantic.push(`views.type: ${old.views.type} → ${next.views.type}`);
      const oSpace = old.views.filter?.space;
      const nSpace = next.views.filter?.space;
      if (oSpace !== nSpace) semantic.push(`views.filter.space: ${oSpace ?? '(none)'} → ${nSpace ?? '(none)'}`);
      const oState = old.views.filter?.state;
      const nState = next.views.filter?.state;
      if (oState !== nState) semantic.push(`views.filter.state: ${oState ?? '(none)'} → ${nState ?? '(none)'}`);
      const oTokens = old.statusBar?.tokens?.join(', ') ?? '(none)';
      const nTokens = next.statusBar?.tokens?.join(', ') ?? '(none)';
      if (oTokens !== nTokens) semantic.push(`statusBar.tokens: [${oTokens}] → [${nTokens}]`);
    }
    if (semantic.length) {
      items.unshift(sep('Summary'));
      for (const s of semantic.reverse()) {
        items.unshift({ label: `$(info) ${s}` });
      }
    }

    return items;
  }

  private async showDiffPreview(old: HerdrLayout | null, next: HerdrLayout, source: string): Promise<void> {
    if (this.previewOpen) {
      this.output.info('[herdr/layout] preview already open — updating pending');
      // We still update pendingLayout; preview will show old diff; caller can re-trigger
      return;
    }
    this.previewOpen = true;

    const diffItems = this.buildDiffItems(old, next);
    const actionItems: vscode.QuickPickItem[] = [
      { label: '$(check) Apply new layout', description: `from ${source}`, detail: 'Apply and activate this layout' },
      { label: '$(close) Dismiss', description: 'keep current layout', detail: 'Ignore proposal, keep existing layout' },
    ];

    const allItems: vscode.QuickPickItem[] = [
      ...actionItems,
      { label: '', kind: vscode.QuickPickItemKind.Separator },
      ...diffItems,
    ];

    const qp = vscode.window.createQuickPick();
    qp.title = `Herdr layout proposal — ${source}`;
    qp.placeholder = 'Review diff (old vs new) — choose Apply to confirm';
    qp.items = allItems;
    qp.canSelectMany = false;
    qp.ignoreFocusOut = true;
    qp.buttons = [
      { iconPath: new vscode.ThemeIcon('check'), tooltip: 'Apply' } as vscode.QuickInputButton,
      { iconPath: new vscode.ThemeIcon('close'), tooltip: 'Dismiss' } as vscode.QuickInputButton,
    ];

    // Store to restore after dispose handling
    let accepted = false;

    const disposables: vscode.Disposable[] = [];

    const close = () => {
      this.previewOpen = false;
      qp.dispose();
      disposables.forEach((d) => d.dispose());
    };

    // Handle button triggers
    disposables.push(
      qp.onDidTriggerButton((btn) => {
        if (btn.tooltip === 'Apply' || (btn as any).label === 'Apply') {
          accepted = true;
          this.applyLayout(next, source);
          close();
        } else {
          this.output.info(`[herdr/layout] dismissed proposal from ${source} via button`);
          close();
        }
      }),
    );

    disposables.push(
      qp.onDidAccept(() => {
        const sel = qp.selectedItems[0] ?? qp.activeItems[0];
        if (!sel) return;
        if (sel.label.includes('Apply new layout')) {
          accepted = true;
          this.applyLayout(next, source);
        } else if (sel.label.includes('Dismiss')) {
          this.output.info(`[herdr/layout] dismissed proposal from ${source}`);
        } else {
          // Selecting a diff line should not apply; keep picker open
          return;
        }
        close();
      }),
    );

    disposables.push(
      qp.onDidHide(() => {
        if (!accepted) {
          // User escaped — keep pending but not applied; allow re-trigger
          this.output.info(`[herdr/layout] preview closed without decision for ${source} (pending kept)`);
        }
        if (this.previewOpen) {
          close();
        }
      }),
    );

    qp.show();
  }

  private applyLayout(layout: HerdrLayout, source: string): void {
    this.appliedLayout = canonicalizeLayout(layout);
    this.pendingLayout = null;
    this.pendingSource = null;
    this._onDidChangeLayout.fire(this.appliedLayout);
    vscode.commands.executeCommand('setContext', 'herdr:layoutApplied', true);
    vscode.commands.executeCommand('setContext', 'herdr:layoutType', this.appliedLayout.views.type);
    this.output.info(`[herdr/layout] APPLIED from ${source}: ${JSON.stringify(this.appliedLayout)}`);
    vscode.window.showInformationMessage(`Herdr layout applied (${source}): views=${layout.views.type}`);
  }

  dispose(): void {
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    for (const w of this.watchers) w.dispose();
    for (const d of this.disposables) d.dispose();
    this._onDidChangeLayout.dispose();
  }
}

function canonicalizeLayout(l: HerdrLayout): HerdrLayout {
  const out: HerdrLayout = { views: { type: l.views.type } };
  if (l.views.filter) {
    const f: any = {};
    if (l.views.filter.space !== undefined) f.space = l.views.filter.space;
    if (l.views.filter.state !== undefined) f.state = l.views.filter.state;
    if (Object.keys(f).length) out.views.filter = f;
  }
  if (l.statusBar) out.statusBar = { tokens: [...l.statusBar.tokens] };
  return out;
}
