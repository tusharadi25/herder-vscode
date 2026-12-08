import * as vscode from 'vscode';
import { HerdrTerminal } from './types';

export class Store implements vscode.Disposable {
  terminals = new Map<string, HerdrTerminal>();
  private _onDidChange = new vscode.EventEmitter<void>();
  onDidChange = this._onDidChange.event;

  upsert(t: HerdrTerminal) { this.terminals.set(t.id, t); this._onDidChange.fire(); }
  remove(id: string) { this.terminals.delete(id); this._onDidChange.fire(); }
  get(id:string){ return this.terminals.get(id); }
  all(){ return [...this.terminals.values()]; }
  blocked(){ return this.all().filter(t=> t.status?.state==='blocked' || t.status?.state==='error'); }
  working(){ return this.all().filter(t=> t.status?.state==='working'); }

  applyEvent(evt:any){
    const type = evt.type ?? evt.method;
    if (type==='snapshot') { for (const t of evt.terminals) this.terminals.set(t.id,t); this._onDidChange.fire(); return; }
    if (type==='missed') { this.terminals.clear(); for(const t of evt.terminals??[]) this.terminals.set(t.id,t); this._onDidChange.fire(); return; }
    if (type==='created') { this.upsert(evt.data ?? evt.params?.data); return; }
    if (type==='removed') { this.remove(evt.terminal); return; }
    if (type==='status') {
      const id = evt.terminal; const t=this.terminals.get(id); if(!t) return;
      t.status = evt.data.status ?? null; t.records = evt.data.records ?? t.records; t.status_ms = evt.data.status_ms ?? t.status_ms; t.reported = evt.data.reported ?? t.reported;
      this._onDidChange.fire(); return;
    }
    if (type==='turn') { const t=this.terminals.get(evt.terminal); if(t){ t.turn = evt.data.turn; this._onDidChange.fire(); } return; }
    if (type==='finished' || type==='lost' || type==='restarted') {
      // refresh via list or patch
      if (evt.data?.state) { const tt=this.terminals.get(evt.terminal); if(tt) tt.state=evt.data.state; }
      this._onDidChange.fire(); return;
    }
  }

  dispose(){ this._onDidChange.dispose(); }
}
