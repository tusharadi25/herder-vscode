import * as vscode from 'vscode';
import { HerdrClient } from './client/herdrClient';
import { Store } from './store';
import { AgentsView } from './views/agentsView';
import { SpacesView, MachinesView } from './views/spacesView';
import { PtyBridge } from './terminal/ptyBridge';
import { HerdrStatusBar } from './statusBar';
import { LayoutManager } from './layout/layoutManager';

export async function activate(ctx: vscode.ExtensionContext){
  const output = vscode.window.createOutputChannel('Herdr', { log: true });
  output.info('Herdr extension activating');

  const store = new Store();
  const client = new HerdrClient(output);
  const pty = new PtyBridge(client, store, output);
  const statusBar = new HerdrStatusBar(store);
  const layoutManager = new LayoutManager(ctx, output, client);

  ctx.subscriptions.push(store, client, pty, statusBar, layoutManager, output);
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

  // Commands
  ctx.subscriptions.push(
    vscode.commands.registerCommand('herdr.attach', (id?: string)=>{
      const tid = typeof id==='string' ? id : undefined;
      if (tid) pty.attach(tid);
      else vscode.window.showQuickPick(store.all().map(t=> ({label: `${t.status?.state ?? t.state} ${t.address}`, description: t.title, id: t.id}))).then(p=>{ if(p) pty.attach((p as any).id); });
    }),
    vscode.commands.registerCommand('herdr.focusBlocked', async()=>{
      const blocked = store.blocked();
      if (!blocked.length){ vscode.window.showInformationMessage('Herdr: no blocked agents'); return; }
      const pick = await vscode.window.showQuickPick(blocked.map(t=> ({label:`$(error) ${t.address}`, description: t.status?.msg ?? t.status?.state, id: t.id})));
      if (pick) pty.attach((pick as any).id);
    }),
    vscode.commands.registerCommand('herdr.send', async (id?: string)=>{
      const tid = typeof id==='string' ? id : (await vscode.window.showQuickPick(store.all().map(t=>({label:t.address, id:t.id}))) as any)?.id;
      if(!tid) return;
      const msg = await vscode.window.showInputBox({ prompt: `Send to ${tid}`, placeHolder: 'message' });
      if (msg) client.request('terminal.send', { terminal: tid, data: msg+'\n' });
    }),
    vscode.commands.registerCommand('herdr.kill', async (id?:string)=>{
      const tid = typeof id==='string' ? id : (await vscode.window.showQuickPick(store.all().map(t=>({label:t.address, id:t.id}))) as any)?.id;
      if (!tid) return;
      client.request('terminal.kill', { terminal: tid }).then(()=> vscode.window.showInformationMessage(`Killed ${tid}`));
    }),
    vscode.commands.registerCommand('herdr.createTerminal', async ()=>{
      const name = await vscode.window.showInputBox({ prompt: 'Terminal name (optional)' });
      const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      await client.createTerminal({ cwd, labels: name? [name]: undefined });
      const list = await client.listTerminals(); for(const t of list.terminals) store.upsert(t as any);
    }),
    vscode.commands.registerCommand('herdr.refresh', async ()=>{
      try { const r=await client.listTerminals(); for(const t of r.terminals) store.upsert(t as any); output.info(`[herdr] refreshed ${r.terminals.length} terminals`);} catch(e:any){ output.warn(`refresh failed ${e.message}`); }
    }),
    vscode.commands.registerCommand('herdr.missionControl', ()=>{
      const panel = vscode.window.createWebviewPanel('herdrMissionControl','Herdr Mission Control', vscode.ViewColumn.One, { enableScripts:true, retainContextWhenHidden:true });
      panel.webview.html = getMissionControlHtml(store);
      store.onDidChange(()=> panel.webview.html = getMissionControlHtml(store));
      panel.webview.onDidReceiveMessage(msg=>{
        if (msg.type==='attach') pty.attach(msg.id);
        if (msg.type==='refresh') vscode.commands.executeCommand('herdr.refresh');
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
  try { const r=await client.listTerminals(); for(const t of r.terminals) store.upsert(t as any); if(r.terminals.length) vscode.commands.executeCommand('setContext','herdr:connected', true); } catch {}

  // Optional: auto-start daemon prompt if not connected after 3s
  setTimeout(async()=>{
    if (!store.all().length) {
      // don't auto-spawn without user consent — just hint in output
      output.info('[herdr] no terminals yet — run `hc run --bg ...` in a shell or Herdr: New Terminal');
    }
  }, 3000);

  output.info('Herdr extension ready');
}

function getMissionControlHtml(store: Store): string {
  const terms = store.all();
  const col = (state: string, items: typeof terms)=> `
    <div class="col"><h3>${state}</h3>${items.map(t=>`
      <div class="card" onclick="vscode.postMessage({type:'attach', id:'${t.id}'})">
        <b>${t.address}</b> <span class="badge ${t.status?.state}">${t.status?.state ?? t.state}</span>
        <div class="msg">${(t.status?.msg ?? '').slice(0,80)}</div>
        <small>${t.foreground?.cwd ?? ''}</small>
      </div>`).join('') || '<em>empty</em>'}</div>`;
  const blocked = terms.filter(t=> t.status?.state==='blocked'||t.status?.state==='error');
  const working = terms.filter(t=> t.status?.state==='working');
  const done = terms.filter(t=> ['done','idle'].includes(t.status?.state ?? ''));
  const rest = terms.filter(t=> !blocked.includes(t) && !working.includes(t) && !done.includes(t));
  return `<!doctype html><html><head><style>
    body{font-family:var(--vscode-font-family); padding:12px}
    .board{display:flex; gap:12px}
    .col{flex:1; background:var(--vscode-sideBar-background); border:1px solid var(--vscode-panel-border); border-radius:6px; padding:8px}
    .card{border:1px solid var(--vscode-panel-border); border-radius:4px; padding:6px; margin:6px 0; cursor:pointer}
    .badge{padding:1px 6px; border-radius:8px; font-size:11px}
    .badge.blocked{background:#f85149; color:#fff} .badge.working{background:#d29922} .badge.done{background:#3fb950; color:#fff}
    button{margin:8px 0}
  </style></head><body>
  <h2>🐑 Herdr Mission Control</h2>
  <button onclick="vscode.postMessage({type:'refresh'})">Refresh</button>
  <div class="board">
    ${col('Needs You', blocked)}
    ${col('Working', working)}
    ${col('Done', [...done, ...rest])}
  </div>
  <script>const vscode=acquireVsCodeApi();</script>
  </body></html>`;
}

export function deactivate(){}
