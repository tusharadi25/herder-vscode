import * as vscode from 'vscode';
import { Store } from '../store';
import { HerdrTerminal } from '../types';

function stateIcon(s?: string){
  switch(s){
    case 'blocked': return new vscode.ThemeIcon('error');
    case 'error': return new vscode.ThemeIcon('error');
    case 'working': return new vscode.ThemeIcon('sync~spin');
    case 'done': return new vscode.ThemeIcon('pass');
    case 'idle': return new vscode.ThemeIcon('circle-outline');
    default: return new vscode.ThemeIcon('terminal');
  }
}

class AgentTreeItem extends vscode.TreeItem {
  terminalId: string;
  terminal?: HerdrTerminal;
  constructor(label: string, collapsible: vscode.TreeItemCollapsibleState, terminalId: string, terminal?: HerdrTerminal) {
    super(label, collapsible);
    this.terminalId = terminalId;
    this.terminal = terminal;
  }
}

export class AgentsView implements vscode.TreeDataProvider<vscode.TreeItem> {
  private _onDidChange = new vscode.EventEmitter<void>();
  onDidChangeTreeData = this._onDidChange.event;
  constructor(private store: Store){
    store.onDidChange(()=> this._onDidChange.fire());
  }
  getTreeItem(e: vscode.TreeItem){ return e; }

  private mkItem(t: HerdrTerminal): AgentTreeItem {
    const tid = this.store.getTerminalId(t);
    const children = this.store.childrenOf(tid);
    const hasChildren = children.length > 0;
    const childBlocked = children.some(c => c.status?.state === 'blocked' || c.status?.state === 'error');
    const collapsible = hasChildren
      ? (childBlocked ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed)
      : vscode.TreeItemCollapsibleState.None;
    const label = `${t.title || t.address}${hasChildren ? ` (${children.length})` : ''}`;
    const item = new AgentTreeItem(label, collapsible, tid, t);
    item.contextValue = hasChildren ? 'parentTerminal' : 'terminal';
    if (!hasChildren) {
      const pid = this.store.getParentId(t);
      if (pid) item.contextValue = 'childTerminal';
    }
    item.id = tid;
    item.iconPath = stateIcon(t.status?.state);
    const stateStr = t.status?.state ?? t.state;
    const childInfo = hasChildren ? ` · ${children.length} child${children.length>1?'ren':''}` : '';
    item.description = `${stateStr}${t.status?.msg ? ' · '+t.status.msg.slice(0,40):''}${childInfo}`;
    const cwd = (t as any).cwd ?? t.foreground?.cwd ?? '';
    const parent = this.store.getParentId(t) ?? 'none';
    item.tooltip = `${t.address} ${cwd}\nParent: ${parent}\n${JSON.stringify(t.status,null,2) ?? ''}`;
    item.command = { command:'herdr.attach', title:'Attach', arguments:[tid] };
    return item;
  }

  async getChildren(el?: vscode.TreeItem): Promise<vscode.TreeItem[]>{
    const all = this.store.all();
    if (!all.length) {
      if (el) return [];
      const empty = new vscode.TreeItem('No terminals — run `hc run --bg ...`', vscode.TreeItemCollapsibleState.None);
      empty.iconPath = new vscode.ThemeIcon('info');
      return [empty];
    }
    if (el) {
      const pid = (el as AgentTreeItem).terminalId ?? (el as any).id ?? (el as any).terminalId;
      if (!pid) return [];
      const children = this.store.childrenOf(pid);
      const blocked = children.filter(t=> t.status?.state==='blocked'||t.status?.state==='error');
      const working = children.filter(t=> t.status?.state==='working');
      const rest = children.filter(t=> !blocked.includes(t) && !working.includes(t));
      const sorted = [...blocked, ...working, ...rest];
      return sorted.map(t=> this.mkItem(t));
    }
    const roots = this.store.roots();
    if (!roots.length) {
      return all.map(t=> this.mkItem(t));
    }
    const blocked = roots.filter(t=> t.status?.state==='blocked'||t.status?.state==='error');
    const working = roots.filter(t=> t.status?.state==='working');
    const rest = roots.filter(t=> !blocked.includes(t) && !working.includes(t));
    const sortedRoots = [...blocked, ...working, ...rest];
    return sortedRoots.map(t=> this.mkItem(t));
  }
}
