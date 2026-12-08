import * as vscode from 'vscode';
import { HerdrClient } from './client/herdrClient';
import { Store } from './store';
import { AgentsView } from './views/agentsView';
import { SpacesView, MachinesView } from './views/spacesView';
import { PtyBridge } from './terminal/ptyBridge';
import { HerdrStatusBar } from './statusBar';
import { LayoutManager } from './layout/layoutManager';

function resolveTerminalId(arg: any): string | undefined {
  if (!arg) return undefined;
  if (typeof arg === 'string') return arg;
  if (typeof arg === 'object') {
    if (arg.terminalId) return String(arg.terminalId);
    if (arg.id && typeof arg.id === 'string') return arg.id;
    if (arg.terminal && typeof arg.terminal === 'object' && arg.terminal.id) return String(arg.terminal.id);
    if (arg.address && typeof arg.address === 'string') return arg.address;
  }
  return undefined;
}

function escapeHtml(s: string): string {
  return s.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}

export async function activate(ctx: vscode.ExtensionContext){
  const output = vscode.window.createOutputChannel('Herdr', { log: true });
  output.info('Herdr extension activating');

  const childOutput = vscode.window.createOutputChannel('Herdr Child Output');
  const store = new Store();
  const client = new HerdrClient(output);
  const pty = new PtyBridge(client, store, output);
  const statusBar = new HerdrStatusBar(store);
  const layoutManager = new LayoutManager(ctx, output, client);

  ctx.subscriptions.push(store, client, pty, statusBar, layoutManager, output, childOutput as any);
  // Layout system: file watcher + validation + diff preview
  await layoutManager.init();

  // Tree views
  const agentsView = new AgentsView(store);
  const spacesView = new SpacesView(store);
  const machinesView = new MachinesView(store);
  ctx.subscriptions.push(
    vscode.window.createTreeView('herdr.agents', { treeDataProvider: agentsView }),
    vscode.window.createTreeView('herdr.spaces', { treeDataProvider: spacesView }),
    vscode.window.createTreeView('herdr.machines', { treeDataProvider: machinesView }),
  );

  // Notification tracking for child blocked transitions
  const prevStatus = new Map<string,string>();
  store.onDidChange(()=>{
    for (const t of store.all()){
      const tid = store.getTerminalId(t);
      const curr = t.status?.state ?? (t as any).state ?? '';
      const prev = prevStatus.get(tid);
      const parentId = store.getParentId(t);
      if (parentId && (curr === 'blocked' || curr === 'error') && prev !== curr && prev !== undefined) {
        const title = (t as any).title || t.address;
        vscode.window.showInformationMessage(`Child ${title} (${t.address}) is blocked: ${t.status?.msg ?? curr}`, 'Jump', 'Dismiss').then(sel=>{
          if (sel === 'Jump') {
            pty.attach(tid);
          }
        });
      }
      prevStatus.set(tid, curr);
    }
  });

  // Client events -> store
  client.onEvent(evt=> store.applyEvent(evt));
  client.onStatus(s=>{
    if (s.connected) statusBar.update(true);
    else statusBar.setDisconnected();
    vscode.commands.executeCommand('setContext','herdr:connected', s.connected);
  });

  // Terminal link provider: file:// and /path/to/file:line
  ctx.subscriptions.push(vscode.window.registerTerminalLinkProvider({
    provideTerminalLinks(ctx){
      const links: vscode.TerminalLink[] = [];
      const re = /(file:\/\/\S+|\b\/[^\s:]+:\d+(?::\d+)?)/g;
      let m: RegExpExecArray|null;
      while ((m=re.exec(ctx.line))){ links.push({ startIndex: m.index, length: m[0].length, tooltip: 'Open in editor', data: m[0] } as any); }
      return links;
    },
    handleTerminalLink(link:any){
      const target = link.data as string;
      let uri: vscode.Uri;
      if (target.startsWith('file://')) uri = vscode.Uri.parse(target);
      else { const [fp, line] = target.split(':'); uri = vscode.Uri.file(fp); vscode.window.showTextDocument(uri).then(ed=>{
        const l = parseInt(line,10); if(l) ed.revealRange(new vscode.Range(l-1,0,l-1,0));
      }); return; }
      vscode.window.showTextDocument(uri);
    }
  }));

  async function doSendToChild(arg?: any){
    let tid = resolveTerminalId(arg);
    if (!tid) {
      const pick = await vscode.window.showQuickPick(store.all().map(t=>({label: `${t.address} ${t.title ? '— '+t.title : ''} ${store.getParentId(t)? '(child)':''}`, description: t.status?.state ?? t.state, id: store.getTerminalId(t)})));
      if (!pick) return;
      tid = (pick as any).id;
    } else {
      const children = store.childrenOf(tid);
      if (children.length) {
        const pickChild = await vscode.window.showQuickPick([
          {label: `$(send) Send to ${tid} itself`, id: tid},
          ...children.map(c=> ({label: `$(person) ${c.address} ${c.title||''}`, description: c.status?.state ?? c.state, id: store.getTerminalId(c)}))
        ], { placeHolder: `Select target (parent ${tid} has ${children.length} children)`});
        if (!pickChild) return;
        tid = (pickChild as any).id;
      }
    }
    const msg = await vscode.window.showInputBox({ prompt: `Send to ${tid}`, placeHolder: 'message' });
    if (!msg) return;
    try {
      await client.request('terminal.send', { terminal: tid, text: msg, data: msg+'\n' });
      vscode.window.showInformationMessage(`Sent to ${tid}`);
      output.info(`[herdr] sendToChild ${tid}: ${msg.slice(0,80)}`);
    } catch(e:any){ vscode.window.showErrorMessage(`Send failed: ${e.message ?? e}`); }
  }

  async function doNudge(arg?: any){
    let tid = resolveTerminalId(arg);
    if (!tid) {
      const pick = await vscode.window.showQuickPick(store.all().map(t=>({label: `${t.address} ${store.getParentId(t)? '(child of '+store.getParentId(t)+')':''}`, description: t.status?.state ?? t.state, id: store.getTerminalId(t)})));
      if (!pick) return;
      tid = (pick as any).id;
    } else {
      const children = store.childrenOf(tid);
      if (children.length) {
        const pickChild = await vscode.window.showQuickPick([
          {label: `$(bell) Nudge ${tid} itself`, id: tid},
          ...children.map(c=> ({label: `${c.address} ${c.status?.msg ?? ''}`.trim(), description: c.status?.state ?? c.state, id: store.getTerminalId(c)}))
        ], { placeHolder: `Nudge target (parent ${tid} has ${children.length} children)`});
        if (!pickChild) return;
        tid = (pickChild as any).id;
      }
    }
    const defaultMsg = '👋 nudge: please continue if you can';
    const msg = await vscode.window.showInputBox({ prompt: `Nudge ${tid} (leave empty for default)`, placeHolder: defaultMsg, value: defaultMsg });
    if (msg === undefined) return;
    const text = msg.trim() ? msg : defaultMsg;
    try {
      await client.request('terminal.send', { terminal: tid, text, data: text+'\n', force: true });
      vscode.window.showInformationMessage(`Nudged ${tid}`);
      output.info(`[herdr] nudge ${tid}`);
    } catch(e:any){ vscode.window.showErrorMessage(`Nudge failed: ${e.message ?? e}`); }
  }

  async function doViewChildOutput(arg?: any){
    let tid = resolveTerminalId(arg);
    if (!tid) {
      const pick = await vscode.window.showQuickPick(store.all().map(t=>({label: `${t.address} ${t.title ? '— '+t.title:''}`, description: t.status?.state ?? t.state, id: store.getTerminalId(t)})));
      if (!pick) return;
      tid = (pick as any).id;
    }
    try {
      const r = await client.request('terminal.read', { terminal: tid, lines: 500 });
      const outText: string = r.output ?? r.text ?? r.data ?? JSON.stringify(r, null, 2);
      if (!outText) { vscode.window.showInformationMessage(`No output for ${tid}`); return; }
      childOutput.appendLine(`--- ${tid} @ ${new Date().toISOString()} ---`);
      childOutput.appendLine(outText.slice(0, 8000));
      childOutput.show(true);
      const doc = await vscode.workspace.openTextDocument({ content: `// Herdr output for ${tid}\n// ${new Date().toISOString()}\n\n${outText}`, language: 'log' });
      await vscode.window.showTextDocument(doc, { preview: false });
      output.info(`[herdr] viewChildOutput ${tid} ${outText.length} chars`);
    } catch(e:any){ vscode.window.showErrorMessage(`View output failed: ${e.message ?? e}`); }
  }

  // Commands
  ctx.subscriptions.push(
    vscode.commands.registerCommand('herdr.attach', (arg?: any)=>{
      const tid = resolveTerminalId(arg) ?? (typeof arg==='string' ? arg : undefined);
      if (tid) pty.attach(tid);
      else vscode.window.showQuickPick(store.all().map(t=> ({label: `${t.status?.state ?? t.state} ${t.address}`, description: t.title, id: store.getTerminalId(t)}))).then(p=>{ if(p) pty.attach((p as any).id); });
    }),
    vscode.commands.registerCommand('herdr.focusBlocked', async()=>{
      const blocked = store.blocked();
      if (!blocked.length){ vscode.window.showInformationMessage('Herdr: no blocked agents'); return; }
      const pick = await vscode.window.showQuickPick(blocked.map(t=> ({label:`$(error) ${t.address} ${store.getParentId(t)? 'child of '+store.getParentId(t):''}`, description: t.status?.msg ?? t.status?.state, id: store.getTerminalId(t)})));
      if (pick) pty.attach((pick as any).id);
    }),
    vscode.commands.registerCommand('herdr.send', async (arg?: any)=>{
      let tid = resolveTerminalId(arg);
      if (!tid) {
        const pick = await vscode.window.showQuickPick(store.all().map(t=>({label:t.address, id:store.getTerminalId(t)}))) as any;
        tid = pick?.id;
      }
      if(!tid) return;
      const msg = await vscode.window.showInputBox({ prompt: `Send to ${tid}`, placeHolder: 'message' });
      if (msg) client.request('terminal.send', { terminal: tid, text: msg, data: msg+'\n' });
    }),
    vscode.commands.registerCommand('herdr.sendToChild', doSendToChild),
    vscode.commands.registerCommand('herdr.nudge', doNudge),
    vscode.commands.registerCommand('herdr.viewChildOutput', doViewChildOutput),
    vscode.commands.registerCommand('herdr.kill', async (arg?:any)=>{
      let tid = resolveTerminalId(arg);
      if (!tid) {
        const pick = await vscode.window.showQuickPick(store.all().map(t=>({label:t.address, id:store.getTerminalId(t)}))) as any;
        tid = pick?.id;
      }
      if (!tid) return;
      client.request('terminal.kill', { terminal: tid }).then(()=> vscode.window.showInformationMessage(`Killed ${tid}`));
    }),
    vscode.commands.registerCommand('herdr.createTerminal', async ()=>{
      const name = await vscode.window.showInputBox({ prompt: 'Terminal name (optional)' });
      const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      await client.createTerminal({ cwd, labels: name? [name]: undefined });
      const list = await client.listTerminals(); for(const t of list.terminals) store.upsert(t as any);
      for (const t of list.terminals) {
        const tid2 = (t as any).id ?? (t as any).address;
        if (!prevStatus.has(tid2)) prevStatus.set(tid2, (t as any).status?.state ?? (t as any).state ?? '');
      }
    }),
    vscode.commands.registerCommand('herdr.refresh', async ()=>{
      try { const r=await client.listTerminals(); for(const t of r.terminals) store.upsert(t as any); output.info(`[herdr] refreshed ${r.terminals.length} terminals`);} catch(e:any){ output.warn(`refresh failed ${e.message}`); }
    }),
    vscode.commands.registerCommand('herdr.missionControl', ()=>{
      const panel = vscode.window.createWebviewPanel('herdrMissionControl','Herdr Mission Control', vscode.ViewColumn.One, { enableScripts:true, retainContextWhenHidden:true });
      panel.webview.html = getMissionControlHtml(store);
      const storeListener = store.onDidChange(()=> panel.webview.html = getMissionControlHtml(store));
      panel.onDidDispose(()=> storeListener.dispose());
      panel.webview.onDidReceiveMessage(async (msg)=>{
        if (msg.type==='attach') pty.attach(msg.id);
        if (msg.type==='refresh') vscode.commands.executeCommand('herdr.refresh');
        if (msg.type==='send') doSendToChild(msg.id);
        if (msg.type==='nudge') doNudge(msg.id);
        if (msg.type==='kill') vscode.commands.executeCommand('herdr.kill', msg.id);
        if (msg.type==='viewOutput') doViewChildOutput(msg.id);
      });
    }),
    vscode.commands.registerCommand('herdr.machine.add', async ()=>{
      const target = await vscode.window.showInputBox({ prompt: 'SSH target (e.g. user@host or Host alias)' });
      if (!target) return;
      const name = await vscode.window.showInputBox({ prompt: 'Machine name' });
      try { await client.request('machine.add', { target, name }); vscode.window.showInformationMessage(`Machine ${name ?? target} added`); } catch(e:any){ vscode.window.showErrorMessage(`Add machine failed: ${e.message}`); }
    }),
  );

  // Connect
  vscode.commands.executeCommand('setContext','herdr:connected', false);
  await client.connect();
  try {
    const r=await client.listTerminals();
    for(const t of r.terminals) store.upsert(t as any);
    for (const t of r.terminals) {
      const tid = (t as any).id ?? (t as any).address;
      prevStatus.set(tid, (t as any).status?.state ?? (t as any).state ?? '');
    }
    if(r.terminals.length) vscode.commands.executeCommand('setContext','herdr:connected', true);
  } catch {}

  setTimeout(async()=>{
    if (!store.all().length) {
      output.info('[herdr] no terminals yet — run `hc run --bg ...` in a shell or Herdr: New Terminal');
    }
  }, 3000);

  output.info('Herdr extension ready');
}

function getMissionControlHtml(store: Store): string {
  const terms = store.all();
  const roots = store.roots();

  function renderNode(t: any, depth: number): string {
    const tid = store.getTerminalId(t);
    const children = store.childrenOf(tid);
    const badge = t.status?.state ?? t.state ?? 'live';
    const msg = escapeHtml((t.status?.msg ?? '').slice(0, 100));
    const cwd = escapeHtml((t as any).cwd ?? t.foreground?.cwd ?? '');
    const title = escapeHtml(t.title || t.address);
    const hasChildren = children.length > 0;
    const address = escapeHtml(t.address);
    const id = escapeHtml(tid);
    const card = `
      <div class="card" data-id="${id}">
        <div class="card-header" onclick="vscode.postMessage({type:'attach', id:'${id}'})">
          <b>${address}</b> <span class="badge ${badge}">${escapeHtml(badge)}</span>
          ${hasChildren ? `<span class="child-count">${children.length} child${children.length>1?'ren':''}</span>` : ''}
          <span class="parent-hint">${store.getParentId(t) ? 'child of '+escapeHtml(store.getParentId(t)!) : 'root'}</span>
        </div>
        <div class="card-title">${title}</div>
        <div class="msg">${msg}</div>
        <small>${cwd}</small>
        <div class="actions">
          <button onclick="vscode.postMessage({type:'send', id:'${id}'})">Send</button>
          <button onclick="vscode.postMessage({type:'nudge', id:'${id}'})">Nudge</button>
          <button onclick="vscode.postMessage({type:'viewOutput', id:'${id}'})">View Output</button>
          <button onclick="vscode.postMessage({type:'kill', id:'${id}'})" class="danger">Kill</button>
        </div>
        ${hasChildren ? `<div class="edge-label">↳ ${children.length} child${children.length>1?'ren':''}</div>` : ''}
      </div>`;
    if (!hasChildren) {
      return `<div class="node" style="margin-left:${depth*12}px">${card}</div>`;
    }
    const childrenHtml = children.map((c: any)=> renderNode(c, depth+1)).join('');
    return `<div class="node" style="margin-left:${depth*12}px">${card}<div class="child-group">${childrenHtml}</div></div>`;
  }

  const hierarchyHtml = roots.length
    ? roots.map((r:any)=> renderNode(r, 0)).join('')
    : `<em>No hierarchy — all terminals are roots</em>`;

  const col = (state: string, items: typeof terms)=> `
    <div class="col"><h3>${state}</h3>${items.map(t=>{
      const tid = escapeHtml(store.getTerminalId(t));
      const badge = escapeHtml(t.status?.state ?? t.state ?? '');
      const msg = escapeHtml((t.status?.msg ?? '').slice(0,80));
      const cwd = escapeHtml(t.foreground?.cwd ?? (t as any).cwd ?? '');
      const addr = escapeHtml(t.address);
      return `
      <div class="card" onclick="vscode.postMessage({type:'attach', id:'${tid}'})">
        <b>${addr}</b> <span class="badge ${badge}">${badge}</span>
        <div class="msg">${msg}</div>
        <small>${cwd}</small>
        <div class="actions" onclick="event.stopPropagation()">
          <button onclick="vscode.postMessage({type:'send', id:'${tid}'})">Send</button>
          <button onclick="vscode.postMessage({type:'nudge', id:'${tid}'})">Nudge</button>
          <button onclick="vscode.postMessage({type:'kill', id:'${tid}'})">Kill</button>
        </div>
      </div>`;
    }).join('') || '<em>empty</em>'}</div>`;
  const blocked = terms.filter(t=> t.status?.state==='blocked'||t.status?.state==='error');
  const working = terms.filter(t=> t.status?.state==='working');
  const done = terms.filter(t=> ['done','idle'].includes(t.status?.state ?? ''));
  const rest = terms.filter(t=> !blocked.includes(t) && !working.includes(t) && !done.includes(t));
  return `<!doctype html><html><head><style>
    body{font-family:var(--vscode-font-family); padding:12px}
    .board{display:flex; gap:12px; margin-top:16px}
    .col{flex:1; background:var(--vscode-sideBar-background); border:1px solid var(--vscode-panel-border); border-radius:6px; padding:8px}
    .card{border:1px solid var(--vscode-panel-border); border-radius:4px; padding:6px; margin:6px 0; cursor:pointer; background:var(--vscode-editor-background)}
    .card-header{display:flex; gap:6px; align-items:center; flex-wrap:wrap}
    .card-title{font-size:12px; color:var(--vscode-descriptionForeground); margin:2px 0}
    .badge{padding:1px 6px; border-radius:8px; font-size:11px}
    .badge.blocked{background:#f85149; color:#fff} .badge.working{background:#d29922} .badge.done{background:#3fb950; color:#fff} .badge.error{background:#f85149; color:#fff} .badge.idle{border:1px solid var(--vscode-panel-border)}
    .child-count{background:var(--vscode-badge-background); color:var(--vscode-badge-foreground); padding:1px 6px; border-radius:8px; font-size:11px}
    .parent-hint{font-size:10px; color:var(--vscode-descriptionForeground); margin-left:auto}
    .hierarchy{border:1px solid var(--vscode-panel-border); border-radius:6px; padding:12px; background:var(--vscode-sideBar-background)}
    .tree{display:flex; flex-direction:column; gap:8px}
    .node{position:relative}
    .child-group{border-left:2px solid var(--vscode-panel-border); margin-left:12px; padding-left:12px; margin-top:8px; display:flex; flex-direction:column; gap:8px}
    .edge-label{font-size:10px; color:var(--vscode-descriptionForeground); margin-top:4px}
    .actions{margin-top:6px; display:flex; gap:4px; flex-wrap:wrap}
    .actions button{font-size:11px; padding:2px 8px; cursor:pointer; border:1px solid var(--vscode-button-border, transparent); border-radius:4px; background:var(--vscode-button-secondaryBackground); color:var(--vscode-button-secondaryForeground)}
    .actions button:hover{background:var(--vscode-button-secondaryHoverBackground)}
    .actions button.danger{background:var(--vscode-errorForeground); color:#fff}
    button{margin:8px 0}
    .msg{font-size:12px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; margin:4px 0}
    h2{margin:0 0 8px 0}
    h3{margin:4px 0}
  </style></head><body>
  <h2>🐑 Herdr Mission Control</h2>
  <button onclick="vscode.postMessage({type:'refresh'})">Refresh</button>
  <div class="hierarchy">
    <h3>Parent → Children Hierarchy</h3>
    <div class="tree">${hierarchyHtml}</div>
  </div>
  <div class="board">
    ${col('Needs You', blocked)}
    ${col('Working', working)}
    ${col('Done', [...done, ...rest])}
  </div>
  <script>const vscode=acquireVsCodeApi();</script>
  </body></html>`;
}

export function deactivate(){}
