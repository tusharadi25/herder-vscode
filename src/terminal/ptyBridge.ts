import * as vscode from 'vscode';
import { HerdrClient } from '../client/herdrClient';
import { Store } from '../store';

/**
 * Pseudoterminal bridge: each Herdr terminal gets a VS Code Terminal via window.createTerminal({pty})
 * Input -> herdr attach channel DATA; Output <- attach DATA + status events.
 * For MVP: uses terminal.sendText fallback + direct pty if framed channel available.
 * If daemon not connected, shows placeholder.
 */
export class PtyBridge implements vscode.Disposable {
  private terminals = new Map<string, vscode.Terminal>();
  private ptys = new Map<string, { write: vscode.EventEmitter<string>; pty: vscode.Pseudoterminal }>();

  constructor(private client: HerdrClient, private store: Store, private output: vscode.LogOutputChannel){}

  attach(terminalId: string){
    const t = this.store.get(terminalId);
    if (!t){ vscode.window.showErrorMessage(`Herdr: terminal ${terminalId} not found`); return; }
    if (this.terminals.has(terminalId)){
      this.terminals.get(terminalId)!.show();
      return;
    }
    const writeEmitter = new vscode.EventEmitter<string>();
    const pty: vscode.Pseudoterminal = {
      onDidWrite: writeEmitter.event,
      open: async ()=>{
        writeEmitter.fire(`\x1b[2m— Herdr ${t.address} — ${t.title || t.id} —\x1b[0m\r\n`);
        writeEmitter.fire(`\x1b[2mState: ${t.status?.state ?? t.state}${t.status?.msg ? ' — '+t.status.msg : ''}\x1b[0m\r\n\r\n`);
        try {
          const res = await this.client.attach(t.id);
          this.output.info(`[herdr] attach ${t.id} channel=${res?.channel}`);
          writeEmitter.fire('\x1b[2m(attached — type, Ctrl+\\ detaches)\x1b[0m\r\n');
          // In framed mode, data would arrive on channel; for now we poll terminal.read as fallback
          this.startPolling(t.id, writeEmitter);
        } catch (e:any){
          writeEmitter.fire(`\r\n\x1b[31mattach failed: ${e.message ?? e}\x1b[0m\r\n`);
        }
      },
      close: ()=>{ this.terminals.delete(terminalId); this.ptys.delete(terminalId); },
      handleInput: (data:string)=>{
        // Ctrl+\ (0x1C) to detach
        if (data === '\x1c'){ vscode.window.showInformationMessage(`Detached from ${t.address}`); return; }
        // send to herdr
        this.client.request('terminal.send', { terminal: t.id, data }).catch(e=> this.output.warn(`send failed ${e}`));
      },
      setDimensions: (dims)=>{ this.client.request('terminal.resize', { terminal: t.id, cols: dims.columns, rows: dims.rows }).catch(()=>{}); }
    };
    const term = vscode.window.createTerminal({ name: `🐑 ${t.address}`, pty });
    this.terminals.set(terminalId, term);
    this.ptys.set(terminalId, { write: writeEmitter, pty });
    term.show();
  }

  // Fallback polling when framed streaming not yet negotiated: terminal.read
  private polling = new Map<string, NodeJS.Timeout>();
  private startPolling(id:string, emitter: vscode.EventEmitter<string>){
    if (this.polling.has(id)) return;
    const iv = setInterval(async()=>{
      try {
        const r = await this.client.request('terminal.read', { terminal: id });
        if (r?.output) emitter.fire(r.output.replace(/\n/g,'\r\n'));
      } catch {}
    }, 1000);
    this.polling.set(id, iv);
  }

  writeTo(terminalId: string, data: string){
    this.ptys.get(terminalId)?.write.fire(data);
  }

  dispose(){
    for (const v of this.polling.values()) clearInterval(v);
    for (const t of this.terminals.values()) t.dispose();
  }
}
