import * as vscode from 'vscode';
import { HerdrClient } from '../client/herdrClient';
import { Store } from '../store';

/**
 * Webview renderer alternative to Pseudoterminal.
 * Hosts a grid of xterm.js instances in a single WebviewPanel.
 * Extension host bridges HerdrClient attach channels to webview via postMessage.
 * Features: resize (FitAddon), focus, copy-on-select, OSC8/file links -> openExternal/openTextDocument.
 */
export class WebviewTerminal implements vscode.Disposable {
  private panel: vscode.WebviewPanel | undefined;
  private disposables: vscode.Disposable[] = [];
  private attached = new Map<string, { address: string; title: string }>();
  private polling = new Map<string, NodeJS.Timeout>();

  constructor(
    private client: HerdrClient,
    private store: Store,
    private output: vscode.LogOutputChannel,
    private extensionUri: vscode.Uri,
  ) {}

  attach(terminalId: string) {
    const t = this.store.get(terminalId);
    if (!t) {
      vscode.window.showErrorMessage(`Herdr: terminal ${terminalId} not found`);
      return;
    }
    this.ensurePanel();
    // If already attached, just reveal and focus that terminal in webview
    if (this.attached.has(terminalId)) {
      this.panel!.reveal(vscode.ViewColumn.One);
      this.post({ type: 'focus', id: terminalId });
      return;
    }
    this.attached.set(terminalId, { address: t.address, title: t.title || t.id });
    this.panel!.reveal(vscode.ViewColumn.One);
    // create terminal in webview; wait for webview ready then send
    this.post({
      type: 'create',
      id: t.id,
      address: t.address,
      title: t.title || t.id,
      cols: t.cols || 80,
      rows: t.rows || 24,
    });

    // bridge to daemon: attach + polling fallback
    this.client
      .attach(t.id)
      .then((res) => {
        this.output.info(`[herdr:webview] attach ${t.id} channel=${res?.channel}`);
        this.post({ type: 'info', id: t.id, data: `\x1b[2m— attached channel ${res?.channel ?? 'n/a'} —\x1b[0m\r\n` });
      })
      .catch((e: any) => {
        this.post({ type: 'info', id: t.id, data: `\r\n\x1b[31mattach failed: ${e.message ?? e}\x1b[0m\r\n` });
      });
    this.startPolling(t.id);
  }

  private ensurePanel(): vscode.WebviewPanel {
    if (this.panel) return this.panel;
    const panel = vscode.window.createWebviewPanel(
      'herdrWebviewTerminal',
      '🐑 Herdr Terminals',
      vscode.ViewColumn.One,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [this.extensionUri, vscode.Uri.joinPath(this.extensionUri, 'out'), vscode.Uri.joinPath(this.extensionUri, 'media')],
      },
    );
    panel.webview.html = this.getHtml(panel.webview);
    const dispMsg = panel.webview.onDidReceiveMessage((msg) => this.handleWebviewMessage(msg));
    const dispDispose = panel.onDidDispose(() => {
      for (const iv of this.polling.values()) clearInterval(iv);
      this.polling.clear();
      this.attached.clear();
      this.panel = undefined;
    });
    this.disposables.push(dispMsg as any, dispDispose);
    this.panel = panel;

    // when panel is disposed externally, clear polling
    return panel;
  }

  private post(msg: any) {
    this.panel?.webview.postMessage(msg);
  }

  private handleWebviewMessage(msg: any) {
    if (!msg || !msg.type) return;
    switch (msg.type) {
      case 'ready':
        // webview ready — re-create all attached terminals
        for (const [id, meta] of this.attached) {
          const t = this.store.get(id);
          this.post({
            type: 'create',
            id,
            address: meta.address,
            title: meta.title,
            cols: t?.cols || 80,
            rows: t?.rows || 24,
          });
        }
        break;
      case 'input':
        // user typed
        if (msg.id && typeof msg.data === 'string') {
          this.client.request('terminal.send', { terminal: msg.id, data: msg.data }).catch((e) => this.output.warn(`[herdr:webview] send failed ${e}`));
        }
        break;
      case 'resize':
        if (msg.id && msg.cols && msg.rows) {
          this.client.request('terminal.resize', { terminal: msg.id, cols: msg.cols, rows: msg.rows }).catch(() => {});
        }
        break;
      case 'copy':
        if (msg.text) vscode.env.clipboard.writeText(msg.text);
        break;
      case 'openLink':
        this.handleOpenLink(msg.url ?? msg.href ?? msg.data);
        break;
      case 'log':
        this.output.info(`[herdr:webview] ${msg.data ?? JSON.stringify(msg)}`);
        break;
      case 'close':
        if (msg.id) {
          this.attached.delete(msg.id);
          const iv = this.polling.get(msg.id);
          if (iv) { clearInterval(iv); this.polling.delete(msg.id); }
          // don't close panel if still has terminals; keep panel open
          if (!this.attached.size) {
            // keep panel open but empty; user can close manually
          }
        }
        break;
    }
  }

  private async handleOpenLink(target: string) {
    if (!target) return;
    try {
      // OSC8 hyperlinks are often https://, file:// or absolute paths
      if (/^https?:\/\//i.test(target)) {
        await vscode.env.openExternal(vscode.Uri.parse(target));
        return;
      }
      if (target.startsWith('file://')) {
        const uri = vscode.Uri.parse(target);
        await vscode.window.showTextDocument(uri);
        return;
      }
      // /path/to/file:line:col  or  /path/to/file:line
      const fileRe = /^(\/[^\s:]+)(?::(\d+))?(?::(\d+))?$/;
      const m = fileRe.exec(target);
      if (m) {
        const [, fp, lineStr, colStr] = m;
        const uri = vscode.Uri.file(fp);
        const doc = await vscode.window.showTextDocument(uri);
        const line = parseInt(lineStr, 10);
        if (line) {
          const col = parseInt(colStr || '1', 10) - 1;
          const pos = new vscode.Position(Math.max(0, line - 1), Math.max(0, col));
          doc.selection = new vscode.Selection(pos, pos);
          doc.revealRange(new vscode.Range(pos, pos));
        }
        return;
      }
      // fallback: try as external
      await vscode.env.openExternal(vscode.Uri.parse(target));
    } catch (e: any) {
      this.output.warn(`[herdr:webview] openLink failed ${target}: ${e.message ?? e}`);
    }
  }

  private startPolling(id: string) {
    if (this.polling.has(id)) return;
    const iv = setInterval(async () => {
      try {
        const r = await this.client.request('terminal.read', { terminal: id });
        if (r?.output) {
          this.post({ type: 'data', id, data: r.output });
        }
      } catch {}
    }, 800);
    this.polling.set(id, iv);
  }

  /** Write data directly to a webview terminal (used by future framed channel) */
  writeTo(terminalId: string, data: string) {
    this.post({ type: 'data', id: terminalId, data });
  }

  /** Returns true if panel is visible */
  isVisible() { return !!this.panel; }

  dispose() {
    for (const iv of this.polling.values()) clearInterval(iv);
    this.polling.clear();
    this.panel?.dispose();
    for (const d of this.disposables) d.dispose();
  }

  private getHtml(webview: vscode.Webview): string {
    const nonce = getNonce();
    // Bundled assets (copied by build script to out/webview/)
    const localXtermCss = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'out', 'webview', 'xterm.css'));
    const localXtermJs = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'out', 'webview', 'xterm.js'));
    const localFitJs = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'out', 'webview', 'xterm-addon-fit.js'));
    const localWebglJs = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'out', 'webview', 'xterm-addon-webgl.js'));
    const csp = `default-src 'none'; img-src ${webview.cspSource} https: data:; script-src 'nonce-${nonce}' ${webview.cspSource} https://cdn.jsdelivr.net; style-src ${webview.cspSource} 'unsafe-inline' https://cdn.jsdelivr.net; font-src ${webview.cspSource} https: data:;`;

    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${localXtermCss}" onerror="this.onerror=null;this.href='https://cdn.jsdelivr.net/npm/xterm@5.3.0/css/xterm.css'">
<style>
  html, body { margin:0; padding:0; height:100%; overflow:hidden; background: var(--vscode-panel-background, #1e1e1e); color: var(--vscode-foreground); }
  #toolbar { display:flex; align-items:center; gap:8px; padding:6px 8px; border-bottom:1px solid var(--vscode-panel-border); font-family: var(--vscode-font-family); font-size:12px; }
  #toolbar button { background: var(--vscode-button-background); color: var(--vscode-button-foreground); border:none; padding:4px 10px; border-radius:2px; cursor:pointer; }
  #toolbar button:hover { background: var(--vscode-button-hoverBackground); }
  #grid { display:grid; grid-template-columns: repeat(auto-fit, minmax(480px, 1fr)); gap:8px; padding:8px; height: calc(100% - 34px); overflow:auto; box-sizing:border-box; }
  .term-tile { display:flex; flex-direction:column; border:1px solid var(--vscode-panel-border); border-radius:6px; overflow:hidden; background:#000; min-height:200px; }
  .term-header { display:flex; justify-content:space-between; align-items:center; padding:4px 8px; background: var(--vscode-titleBar-activeBackground); font-family: var(--vscode-font-family); font-size:12px; }
  .term-header .title { font-weight:600; }
  .term-header .actions button { background:transparent; color:var(--vscode-foreground); border:none; cursor:pointer; padding:2px 6px; }
  .term-header .actions button:hover { background: var(--vscode-toolbar-hoverBackground); }
  .term-body { flex:1; padding:4px; min-height:0; }
  .xterm { height:100%; }
  .empty { padding:24px; font-family: var(--vscode-font-family); opacity:0.7; }
</style>
</head>
<body>
<div id="toolbar">
  <span>🐑 Herdr Webview Terminals</span>
  <span id="count" style="opacity:0.6"></span>
  <div style="flex:1"></div>
  <button onclick="fitAll()">Fit All</button>
  <button onclick="clearAll()">Clear All</button>
</div>
<div id="grid"><div class="empty">No terminals attached — use <b>Herdr: Attach to Terminal</b> from the Activity Bar.</div></div>
<script nonce="${nonce}" src="${localXtermJs}" onerror="loadCdnFallback()"></script>
<script nonce="${nonce}" src="${localFitJs}" onerror="this.onerror=null;this.src='https://cdn.jsdelivr.net/npm/xterm-addon-fit@0.8.0/lib/xterm-addon-fit.js'"></script>
<script nonce="${nonce}" src="${localWebglJs}" onerror="this.onerror=null;this.src='https://cdn.jsdelivr.net/npm/xterm-addon-webgl@0.16.0/lib/xterm-addon-webgl.js'"></script>
<script nonce="${nonce}">
(function(){
  const vscode = acquireVsCodeApi();
  const grid = document.getElementById('grid');
  const countEl = document.getElementById('count');
  const terminals = new Map(); // id -> { term, fit, webgl, el, tile }

  function loadCdnFallback(){
    var s=document.createElement('script'); s.src='https://cdn.jsdelivr.net/npm/xterm@5.3.0/lib/xterm.js'; s.onload=initCheck; document.head.appendChild(s);
  }
  function initCheck(){ if(typeof Terminal==='undefined'){ setTimeout(initCheck,100); } }

  function ensureGridClean(){
    const empty = grid.querySelector('.empty');
    if(empty && terminals.size>0) empty.remove();
    if(terminals.size===0 && !grid.querySelector('.empty')){
      const d=document.createElement('div'); d.className='empty'; d.innerHTML='No terminals attached — use <b>Herdr: Attach to Terminal</b> from the Activity Bar.';
      grid.appendChild(d);
    }
  }
  function updateCount(){ countEl.textContent = terminals.size ? terminals.size + ' terminal(s)' : ''; }

  function createTerminal(msg){
    const id = msg.id;
    if(terminals.has(id)){
      focusTerminal(id);
      return;
    }
    // tile
    const tile=document.createElement('div'); tile.className='term-tile'; tile.dataset.id=id;
    const header=document.createElement('div'); header.className='term-header';
    const title=document.createElement('span'); title.className='title'; title.textContent = msg.title ? (\`🐑 \${msg.address} — \${msg.title}\`) : (\`🐑 \${msg.address || id}\`);
    const actions=document.createElement('span'); actions.className='actions';
    const btnClose=document.createElement('button'); btnClose.textContent='✕'; btnClose.title='Close'; btnClose.onclick=()=> closeTerminal(id);
    const btnFit=document.createElement('button'); btnFit.textContent='⛶'; btnFit.title='Fit'; btnFit.onclick=()=> fitOne(id);
    actions.appendChild(btnFit); actions.appendChild(btnClose);
    header.appendChild(title); header.appendChild(actions);
    const body=document.createElement('div'); body.className='term-body';
    const termEl=document.createElement('div'); termEl.style.height='100%';
    body.appendChild(termEl);
    tile.appendChild(header); tile.appendChild(body);
    grid.appendChild(tile);
    ensureGridClean();
    updateCount();

    if(typeof Terminal==='undefined'){
      termEl.textContent='xterm.js not loaded — check network / bundled assets';
      return;
    }
    const term = new Terminal({
      cursorBlink: true,
      cursorStyle: 'block',
      fontFamily: 'var(--vscode-editor-font-family, monospace)',
      fontSize: 13,
      allowProposedApi: true,
      allowTransparency: false,
      convertEol: false,
      theme: { background: '#000000' }
    });
    let fitAddon, webglAddon;
    try { fitAddon = new FitAddon.FitAddon(); term.loadAddon(fitAddon); } catch(e){ console.warn('FitAddon load failed', e); }
    term.open(termEl);
    // WebGL renderer (optional, fallback to canvas if fails)
    try {
      if (typeof WebglAddon !== 'undefined' && WebglAddon.WebglAddon) {
        webglAddon = new WebglAddon.WebglAddon();
        term.loadAddon(webglAddon);
        webglAddon.onContextLoss(()=> { try{ webglAddon.dispose(); }catch{} });
      }
    } catch(e){ console.warn('WebGL addon failed, using canvas renderer', e); }
    // Link provider for file:// and absolute paths + OSC8
    try {
      term.registerLinkProvider({
        provideLinks(bufferLine, cb){
          const line = bufferLine.translateToString(true);
          const links=[];
          // file://
          const reFile = /file:\\/\\/\\S+/g;
          let m;
          while((m=reFile.exec(line))){
            links.push({ range:{start:{x:m.index+1,y:bufferLine}, end:{x:m.index+m[0].length+1,y:bufferLine}}, text:m[0], activate:()=> vscode.postMessage({type:'openLink', url:m[0]}) });
          }
          // absolute path with line: /foo/bar:12 or /foo/bar:12:3
          const rePath = /\\b(\\/(?:[^\\s:]+\\/)*[^\\s:]+):\\d+(?::\\d+)?\\b/g;
          while((m=rePath.exec(line))){
            links.push({ range:{start:{x:m.index+1,y:bufferLine}, end:{x:m.index+m[0].length+1,y:bufferLine}}, text:m[0], activate:()=> vscode.postMessage({type:'openLink', url:m[0]}) });
          }
          // OSC8 links are handled natively by xterm if present; but also detect http(s)
          const reHttp = /https?:\\/\\/[^\\s]+/g;
          while((m=reHttp.exec(line))){
            links.push({ range:{start:{x:m.index+1,y:bufferLine}, end:{x:m.index+m[0].length+1,y:bufferLine}}, text:m[0], activate:()=> vscode.postMessage({type:'openLink', url:m[0]}) });
          }
          cb(links);
        }
      });
    } catch(e){}

    // copy-on-select
    term.onSelectionChange(()=>{
      const sel = term.getSelection();
      if(sel){
        try { navigator.clipboard.writeText(sel); } catch {}
        vscode.postMessage({ type:'copy', text: sel, id });
      }
    });

    // data -> extension host
    term.onData(data=> vscode.postMessage({ type:'input', id, data }));
    term.onBinary(data=> vscode.postMessage({ type:'input', id, data }));
    // focus tracking
    termEl.addEventListener('click', ()=> vscode.postMessage({type:'focus', id}));
    term.onResize(({cols, rows})=> vscode.postMessage({type:'resize', id, cols, rows}));

    // Handle keyboard: Ctrl+Shift+C copy, Ctrl+Shift+V paste handled by browser; ensure fit
    term.attachCustomKeyEventHandler((e)=>{
      if(e.ctrlKey && e.shiftKey && e.key==='C'){ const sel=term.getSelection(); if(sel) navigator.clipboard.writeText(sel); return false; }
      return true;
    });

    terminals.set(id, { term, fit: fitAddon, webgl: webglAddon, el: termEl, tile, header, body });
    // initial fit after render
    requestAnimationFrame(()=> fitOne(id));
    // Focus
    term.focus();
    // If info provided, write it? msg.info may come as separate message
  }

  function writeTo(msg){
    const t=terminals.get(msg.id);
    if(!t) return;
    t.term.write(msg.data);
  }

  function focusTerminal(id){
    const t=terminals.get(id);
    if(t){ t.term.focus(); t.tile.scrollIntoView({block:'nearest'}); }
  }

  function fitOne(id){
    const t=terminals.get(id);
    if(!t || !t.fit) return;
    try {
      t.fit.fit();
      const dims = t.fit.proposeDimensions();
      if(dims) vscode.postMessage({type:'resize', id, cols: dims.cols, rows: dims.rows});
    } catch(e){}
  }
  window.fitAll = function(){
    for(const id of terminals.keys()) fitOne(id);
    // also trigger resize observer
  }
  window.clearAll = function(){
    for(const id of [...terminals.keys()]) closeTerminal(id);
  }
  function closeTerminal(id){
    const t=terminals.get(id);
    if(!t) return;
    try { t.term.dispose(); } catch{}
    t.tile.remove();
    terminals.delete(id);
    vscode.postMessage({type:'close', id});
    ensureGridClean(); updateCount();
  }

  // Receive messages from extension host
  window.addEventListener('message', (e)=>{
    const msg = e.data;
    if(!msg || !msg.type) return;
    switch(msg.type){
      case 'create': createTerminal(msg); break;
      case 'data': writeTo(msg); break;
      case 'info': writeTo(msg); break;
      case 'focus': focusTerminal(msg.id); break;
      case 'dispose': closeTerminal(msg.id); break;
      case 'clear': { const t=terminals.get(msg.id); if(t) t.term.clear(); break; }
    }
  });

  // Resize observer for grid
  const ro = new ResizeObserver(()=> fitAll());
  ro.observe(grid);
  window.addEventListener('resize', fitAll);

  // Handle retainContextWhenHidden: VS Code preserves state, but we still need to refit on visible
  document.addEventListener('visibilitychange', ()=> { if(!document.hidden) setTimeout(fitAll, 100); });

  // ready
  function notifyReady(){
    if(typeof Terminal!=='undefined'){
      vscode.postMessage({type:'ready'});
    } else {
      setTimeout(notifyReady, 300);
    }
  }
  notifyReady();
  // fallback CDN loader check
  if(typeof Terminal==='undefined'){
    // try CDN after short delay if local failed to define Terminal
    setTimeout(()=>{
      if(typeof Terminal==='undefined'){
        var s=document.createElement('script'); s.src='https://cdn.jsdelivr.net/npm/xterm@5.3.0/lib/xterm.js'; s.onload=()=> vscode.postMessage({type:'log', data:'CDN xterm loaded'}); document.head.appendChild(s);
      }
    }, 500);
  }
})();
</script>
</body>
</html>`;
  }
}

function getNonce(): string {
  let text = '';
  const possible = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  for (let i = 0; i < 32; i++) text += possible.charAt(Math.floor(Math.random() * possible.length));
  return text;
}
