import * as vscode from 'vscode';
import { Store } from './store';

export class HerdrStatusBar implements vscode.Disposable {
  private item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  constructor(private store: Store){
    this.item.command = 'herdr.focusBlocked';
    store.onDidChange(()=> this.update());
    this.update();
    this.item.show();
  }
  update(connected=true){
    if (!connected){ this.item.text='$(debug-disconnect) Herdr: reconnecting…'; this.item.tooltip='Herdr daemon not reachable'; return; }
    const blocked = this.store.blocked().length;
    const working = this.store.working().length;
    if (!blocked && !working) this.item.text = `$(sheep) Herdr: idle`;
    else this.item.text = `$(sheep) ${working} working · ${blocked} needs you`;
    this.item.tooltip = blocked ? `${blocked} blocked — click to jump` : 'Herdr — click to open';
  }
  setDisconnected(){ this.update(false); }
  dispose(){ this.item.dispose(); }
}
