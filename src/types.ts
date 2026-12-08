export type OSCState = 'idle'|'working'|'blocked'|'done'|'error'|'clear';

export interface HerdrStatus {
  state: string; kind?: string; progress?: number;
  app: string; title: string; msg: string;
}

export interface HerdrTerminal {
  id: string;
  address: string; // e.g. "box/t7" or "t7"
  machine?: string;
  title: string;
  cols: number; rows: number;
  state: string; // live | finished
  reason?: string; exit_code?: number | null;
  status: HerdrStatus | null;
  records: Record<string, HerdrStatus>;
  status_ms: number | null;
  reported: boolean;
  turn: number;
  foreground?: { pid: number; name: string; argv: string[]; cwd: string } | null;
  // labels may be array (herdr) or map (herdr-core)
  labels: string[] | Record<string,string>;
  keep?: boolean;
  pid?: number;
  // parent-child: herdr-core `parent` address, set once at start
  parent?: string | null;
  parentId?: string | null;
  argv?: string[];
  cwd?: string;
  name?: string | null;
  created_ms?: number;
}

export interface HerdrMachine { name: string; target: string; via?: string; }

export type HerdrEvent =
  | { seq: number; type: 'created'; terminal: string; data: HerdrTerminal }
  | { seq: number; type: 'status'; terminal: string; data: { status: HerdrStatus|null; records: Record<string,HerdrStatus>; reported: boolean; status_ms: number|null } }
  | { seq: number; type: 'turn'; terminal: string; data: { turn: number; state: string } }
  | { seq: number; type: 'finished'; terminal: string; data: any }
  | { seq: number; type: 'removed'; terminal: string; data: any }
  | { seq: number; type: 'heartbeat'; data: any }
  | { seq: number; type: 'missed'; data: { terminals: HerdrTerminal[] } }
  | { seq: number; type: string; terminal?: string; data: any; machine?: string };
