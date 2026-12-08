import * as vscode from 'vscode';
import { HerdrTerminal } from './types';

export class Store implements vscode.Disposable {
  terminals = new Map<string, HerdrTerminal>();
  private _onDidChange = new vscode.EventEmitter<void>();
  onDidChange = this._onDidChange.event;

  // Normalize raw terminal record to HerdrTerminal shape (id fallback to address)
  private normalize(t: any): HerdrTerminal {
    if (!t) return t;
    if (!t.id && t.address) t.id = t.address;
    if (!t.address && t.id) t.address = t.id;
    if (!t.id) t.id = t.address ?? `unknown-${Date.now()}`;
    if (!t.records) t.records = {};
    if (!t.labels) t.labels = [];
    return t as HerdrTerminal;
  }

  getTerminalId(t: HerdrTerminal): string {
    return (t as any).id ?? (t as any).address ?? '';
  }

  normalizeAddress(addr: string): string {
    if (!addr) return addr;
    const parts = addr.split('/');
    return parts[parts.length - 1].trim();
  }

  /** Infer parent id from herdr labels / hc children_of or parent field */
  getParentId(t: HerdrTerminal): string | null {
    const anyT = t as any;
    if (anyT.parent) {
      const v = String(anyT.parent).trim();
      if (v) return v;
    }
    if (anyT.parentId) {
      const v = String(anyT.parentId).trim();
      if (v) return v;
    }
    if (anyT.labels && typeof anyT.labels === 'object' && !Array.isArray(anyT.labels)) {
      const lbl = anyT.labels as Record<string, string>;
      for (const k of Object.keys(lbl)) {
        const lk = k.toLowerCase();
        if (lk === 'parent' || lk === 'parentid' || lk.includes('parent') || lk === 'children_of' || lk === 'hc.parent' || lk === 'herdr.parent' || lk === 'herdr_parent') {
          const v = String(lbl[k]).trim();
          if (v) return v;
        }
      }
    }
    if (Array.isArray(anyT.labels)) {
      for (const raw of anyT.labels) {
        if (typeof raw !== 'string') continue;
        const s = raw.trim();
        const eq = s.indexOf('=');
        if (eq > 0) {
          const key = s.slice(0, eq).trim().toLowerCase();
          const val = s.slice(eq + 1).trim();
          if (key.includes('parent') || key === 'children_of' || key === 'parentid' || key === 'herdr.parent' || key === 'hc.parent') {
            if (val) return val;
          }
        }
        const colon = s.indexOf(':');
        if (colon > 0) {
          const key = s.slice(0, colon).trim().toLowerCase();
          const val = s.slice(colon + 1).trim();
          if (key.includes('parent')) {
            if (val) return val;
          }
        }
        if (/parent/i.test(s)) {
          const m = s.match(/(?:^|\W)(t[0-9a-z]+)(?:\/[^\s]*)?/i) ?? s.match(/([a-z0-9_-]+\/t[0-9a-z]+)/i);
          if (m) return m[1];
        }
      }
    }
    const argv: string[] | undefined = anyT.argv ?? anyT.foreground?.argv;
    if (Array.isArray(argv)) {
      const joined = argv.join(' ');
      const pm = joined.match(/--parent[= ]([^\s]+)/);
      if (pm) return pm[1];
    }
    return null;
  }

  inferParentId(t: HerdrTerminal): string | null { return this.getParentId(t); }

  childrenOf(parentId: string): HerdrTerminal[] {
    const normParent = this.normalizeAddress(parentId);
    return this.all().filter(t => {
      const pid = this.getParentId(t);
      if (!pid) return false;
      if (pid === parentId) return true;
      if (this.normalizeAddress(pid) === normParent) return true;
      return false;
    });
  }

  roots(): HerdrTerminal[] {
    const all = this.all();
    const allIds = new Set(all.map(t => this.getTerminalId(t)));
    const allAddresses = new Set(all.map(t => (t as any).address).filter(Boolean) as string[]);
    const allNorm = new Set(all.map(t => this.normalizeAddress(this.getTerminalId(t))));
    return all.filter(t => {
      const pid = this.getParentId(t);
      if (!pid) return true;
      const normPid = this.normalizeAddress(pid);
      if (allIds.has(pid) || allAddresses.has(pid) || allNorm.has(normPid)) return false;
      return true;
    });
  }

  getByAddressOrId(id: string): HerdrTerminal | undefined {
    let t = this.terminals.get(id);
    if (t) return t;
    const norm = this.normalizeAddress(id);
    for (const v of this.terminals.values()) {
      if ((v as any).address === id) return v;
      if (this.getTerminalId(v) === id) return v;
      if (this.normalizeAddress(this.getTerminalId(v)) === norm) return v;
      if (this.normalizeAddress((v as any).address ?? '') === norm) return v;
    }
    return undefined;
  }

  upsert(t: HerdrTerminal) { const n = this.normalize(t as any); this.terminals.set(n.id, n); this._onDidChange.fire(); }
  remove(id: string) {
    if (this.terminals.has(id)) { this.terminals.delete(id); this._onDidChange.fire(); return; }
    const found = this.getByAddressOrId(id);
    if (found) { this.terminals.delete(this.getTerminalId(found)); this._onDidChange.fire(); return; }
    const norm = this.normalizeAddress(id);
    for (const k of [...this.terminals.keys()]) {
      if (this.normalizeAddress(k) === norm) { this.terminals.delete(k); this._onDidChange.fire(); return; }
    }
    this.terminals.delete(id); this._onDidChange.fire();
  }
  get(id:string){ return this.getByAddressOrId(id) ?? this.terminals.get(id); }
  all(){ return [...this.terminals.values()]; }
  blocked(){ return this.all().filter(t=> t.status?.state==='blocked' || t.status?.state==='error'); }
  working(){ return this.all().filter(t=> t.status?.state==='working'); }

  applyEvent(evt:any){
    const type = evt.type ?? evt.method;
    if (type==='snapshot') {
      for (const raw of evt.terminals) {
        const t = this.normalize(raw);
        this.terminals.set(t.id,t);
      }
      this._onDidChange.fire(); return;
    }
    if (type==='missed') {
      this.terminals.clear();
      for(const raw of evt.terminals??[]) {
        const t = this.normalize(raw);
        this.terminals.set(t.id,t);
      }
      this._onDidChange.fire(); return;
    }
    if (type==='created') { const raw = evt.data ?? evt.params?.data; if (raw) this.upsert(raw as HerdrTerminal); return; }
    if (type==='removed') { this.remove(evt.terminal); return; }
    if (type==='status') {
      const id = evt.terminal; const t=this.getByAddressOrId(id) ?? this.terminals.get(id); if(!t) return;
      t.status = evt.data.status ?? null; t.records = evt.data.records ?? t.records; t.status_ms = evt.data.status_ms ?? t.status_ms; t.reported = evt.data.reported ?? t.reported;
      this._onDidChange.fire(); return;
    }
    if (type==='turn') { const t=this.getByAddressOrId(evt.terminal) ?? this.terminals.get(evt.terminal); if(t){ t.turn = evt.data.turn; this._onDidChange.fire(); } return; }
    if (type==='finished' || type==='lost' || type==='restarted') {
      if (evt.data?.state) { const tt=this.getByAddressOrId(evt.terminal) ?? this.terminals.get(evt.terminal); if(tt) (tt as any).state=evt.data.state; }
      this._onDidChange.fire(); return;
    }
  }

  dispose(){ this._onDidChange.dispose(); }
}
