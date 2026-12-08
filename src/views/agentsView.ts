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

export class AgentsView implements vscode.TreeDataProvider<vscode.TreeItem> {
  private _onDidChange = new vscode.EventEmitter<void>();
  onDidChangeTreeData = this._onDidChange.event;
  constructor(private store: Store){
    store.onDidChange(()=> this._onDidChange.fire());
  }
  getTreeItem(e: vscode.TreeItem){ return e; }
  async getChildren(el?: vscode.TreeItem): Promise<vscode.TreeItem[]>{
    if (el) return [];
    // grouped by attention
    const all = this.store.all();
    const groupBy = vscode.workspace.getConfiguration('herdr').get<string>('sidebar.groupBy','attention');
    if (groupBy==='attention'){
      const blocked = all.filter(t=> t.status?.state==='blocked'||t.status?.state==='error');
      const working = all.filter(t=> t.status?.state==='working');
      const rest = all.filter(t=> !blocked.includes(t) && !working.includes(t));
      const mk = (t: HerdrTerminal)=>{
        const item = new vscode.TreeItem(`${t.title || t.id} — ${t.status?.state ?? t.state}`, vscode.TreeItemCollapsibleState.None);
        item.contextValue='terminal';
        item.iconPath = stateIcon(t.status?.state);
        item.description = [t.status?.app, t.status?.msg].filter(Boolean).join(' · ');
        item.tooltip = `${t.address} ${t.foreground?.cwd ?? ''}\n${JSON.stringify(t.status,null,2)}`;
        item.command = { command:'herdr.attach', title:'Attach', arguments:[t.id] };
        return item;
      };
      const section = (label:string, items: HerdrTerminal[])=>{
        if (!items.length) return [];
        const sec = new vscode.TreeItem(label, vscode.TreeItemCollapsibleState.Expanded);
        (sec as any).children = items.map(mk);
        return [sec, ...items.map(mk)];
      };
      if (!all.length) {
        const empty = new vscode.TreeItem('No terminals — run `hc run --bg ...`', vscode.TreeItemCollapsibleState.None);
        empty.iconPath = new vscode.ThemeIcon('info');
        return [empty];
      }
      // flat priority list for MVP (no nested sections to keep TreeDataProvider simple)
      const sorted = [...blocked, ...working, ...rest];
      return sorted.map(t=>{
        const item = new vscode.TreeItem(t.title || t.address, vscode.TreeItemCollapsibleState.None);
        item.contextValue='terminal';
        item.id = t.id;
        item.iconPath = stateIcon(t.status?.state);
        item.description = `${t.status?.state ?? t.state}${t.status?.msg ? ' · '+t.status.msg.slice(0,40):''}`;
        item.tooltip = `${t.address}\n${t.foreground?.cwd ?? ''}`;
        item.command = { command:'herdr.attach', title:'Attach', arguments:[t.id] };
        return item;
      });
    } else {
      // group by space/machine
      return all.map(t=>{
        const item = new vscode.TreeItem(t.address, vscode.TreeItemCollapsibleState.None);
        item.contextValue='terminal'; item.iconPath=stateIcon(t.status?.state);
        item.description = t.status?.state ?? t.state;
        item.command = { command:'herdr.attach', title:'Attach', arguments:[t.id] };
        return item;
      });
    }
  }
}
