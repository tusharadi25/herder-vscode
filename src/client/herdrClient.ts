import * as net from 'net';
import * as vscode from 'vscode';
import { candidatePaths } from './paths';
import { HerdrTerminal } from '../types';

type Pending = { resolve: (v:any)=>void; reject: (e:any)=>void };

export class HerdrClient implements vscode.Disposable {
  private socket: net.Socket | null = null;
  private buf = '';
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private frameMode = false;
  private _onEvent = new vscode.EventEmitter<any>();
  onEvent = this._onEvent.event;
  private _onStatus = new vscode.EventEmitter<{connected:boolean; reason?:string}>();
  onStatus = this._onStatus.event;
  private reconnectTimer?: NodeJS.Timeout;
  private intentionalClose = false;

  constructor(private output: vscode.LogOutputChannel) {}

  async connect(): Promise<boolean> {
    for (const p of candidatePaths()) {
      if (await this.tryConnect(p)) return true;
    }
    this.scheduleReconnect();
    return false;
  }

  private tryConnect(sockPath: string): Promise<boolean> {
    return new Promise(resolve=>{
      const s = net.createConnection(sockPath, ()=>{
        this.output.info(`[herdr] connected to ${sockPath}`);
        this.socket = s;
        this.buf = '';
        this.hello();
        resolve(true);
      });
      s.on('data', d=> this.onData(d));
      s.on('error', e=> { this.output.warn(`[herdr] socket error ${sockPath}: ${e.message}`); s.destroy(); resolve(false); });
      s.on('close', ()=> this.onClose());
      s.setTimeout(500, ()=> { s.destroy(); resolve(false); });
    });
  }

  private hello() {
    this.request('hello', { framed: true, client: 'vscode-herdr', version: '0.1.0' }).then((r:any)=>{
      this.frameMode = !!r?.framed;
      this.output.info(`[herdr] hello ok framed=${this.frameMode} features=${JSON.stringify(r?.features)}`);
      this._onStatus.fire({connected:true});
      // subscribe events
      this.request('events.subscribe', {}).then((sub:any)=>{
        if (sub?.terminals) this._onEvent.fire({type:'snapshot', terminals: sub.terminals, seq: sub.seq});
      });
    }).catch(e=> this.output.error(`[herdr] hello failed ${e}`));
  }

  private onData(chunk: Buffer) {
    if (this.frameMode) {
      // For now: framed channel 0 is JSONL-like inside DATA frames
      // Simplified: herdr-core framed spec is binary; we attempt to parse DATA frames
      // Fallback: if data looks like JSON, treat as JSONL
      this.buf += chunk.toString('utf8');
      this.flushLines();
      return;
    }
    this.buf += chunk.toString('utf8');
    this.flushLines();
  }

  private flushLines() {
    let idx: number;
    while ((idx = this.buf.indexOf('\n'))>=0) {
      const line = this.buf.slice(0, idx).trim();
      this.buf = this.buf.slice(idx+1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line);
        if (msg.id !== undefined && this.pending.has(msg.id)) {
          const p = this.pending.get(msg.id)!; this.pending.delete(msg.id);
          if (msg.error) p.reject(msg.error); else p.resolve(msg.result);
        } else if (msg.method) {
          // notification: event, heartbeat, missed
          this._onEvent.fire(msg.params ?? msg);
        }
      } catch (e) { this.output.warn(`[herdr] bad JSON ${line.slice(0,200)}`); }
    }
  }

  private onClose() {
    this.socket = null;
    if (this.intentionalClose) return;
    this._onStatus.fire({connected:false, reason:'disconnected'});
    this.scheduleReconnect();
  }

  private scheduleReconnect() {
    if (this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(async()=>{
      this.reconnectTimer = undefined;
      await this.connect();
    }, 3000);
  }

  request(method: string, params: any): Promise<any> {
    return new Promise((resolve, reject)=>{
      if (!this.socket) return reject(new Error('not connected'));
      const id = this.nextId++;
      this.pending.set(id, {resolve, reject});
      const line = JSON.stringify({jsonrpc:'2.0', id, method, params})+'\n';
      this.socket.write(line, (err)=> { if (err) { this.pending.delete(id); reject(err);} });
      setTimeout(()=>{ if(this.pending.has(id)){ this.pending.delete(id); reject(new Error('timeout '+method)); }}, 8000);
    });
  }

  // High-level helpers
  async listTerminals(): Promise<{terminals: HerdrTerminal[]; machines:any[]}> {
    const r = await this.request('terminal.list', {});
    return { terminals: r.terminals ?? [], machines: r.machines ?? [] };
  }

  async createTerminal(opts: {cwd?:string; argv?: string[]; on?:string; keep?:boolean; labels?:string[]}): Promise<any> {
    return this.request('terminal.create', opts);
  }

  async attach(terminal: string): Promise<{channel?: number}> {
    return this.request('terminal.attach', { terminal });
  }

  async readTerminal(terminal: string, lines = 500): Promise<any> {
    return this.request('terminal.read', { terminal, lines });
  }

  dispose() {
    this.intentionalClose = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.socket?.destroy();
    this._onEvent.dispose(); this._onStatus.dispose();
  }
}
