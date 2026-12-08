import * as vscode from 'vscode';
import { Store } from '../store';

export class SpacesView implements vscode.TreeDataProvider<vscode.TreeItem> {
  private _onDidChange = new vscode.EventEmitter<void>();
  onDidChangeTreeData = this._onDidChange.event;
  constructor(private store: Store){ store.onDidChange(()=> this._onDidChange.fire()); }
  getTreeItem(e: vscode.TreeItem){ return e; }
  getChildren(): vscode.TreeItem[]{
    const map = new Map<string, number>();
    for (const t of this.store.all()){
      const cwd = t.foreground?.cwd ?? 'unknown';
      map.set(cwd, (map.get(cwd)??0)+1);
    }
    if (!map.size) return [new vscode.TreeItem('No spaces yet', vscode.TreeItemCollapsibleState.None)];
    return [...map.entries()].map(([cwd,n])=>{
      const it = new vscode.TreeItem(`${cwd} (${n})`, vscode.TreeItemCollapsibleState.None);
      it.iconPath = new vscode.ThemeIcon('root-folder');
      return it;
    });
  }
}
export class MachinesView implements vscode.TreeDataProvider<vscode.TreeItem> {
  private _onDidChange = new vscode.EventEmitter<void>();
  onDidChangeTreeData = this._onDidChange.event;
  constructor(private store: Store){ store.onDidChange(()=> this._onDidChange.fire()); }
  getTreeItem(e: vscode.TreeItem){ return e; }
  getChildren(): vscode.TreeItem[]{
    const machines = new Set(this.store.all().map(t=> t.machine).filter(Boolean) as string[]);
    if (!machines.size) return [new vscode.TreeItem('Local only — add via `hc machine add`', vscode.TreeItemCollapsibleState.None)];
    return [...machines].map(m=>{ const it=new vscode.TreeItem(m, vscode.TreeItemCollapsibleState.None); it.iconPath=new vscode.ThemeIcon('remote'); return it; });
  }
}
