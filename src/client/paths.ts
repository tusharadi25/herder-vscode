import * as os from 'os';
import * as path from 'path';

export function defaultSocketPath(): string {
  if (process.platform === 'win32') {
    return '\\\\.\\pipe\\herdr-core';
  }
  const xdg = process.env.XDG_RUNTIME_DIR;
  if (xdg) return path.join(xdg, 'herdr-core.sock');
  // herdr-core default: ~/.local/share/herdr-core or platform-specific
  // probe common locations
  return path.join(os.homedir(), '.local', 'share', 'herdr-core', 'core.sock');
}

export function candidatePaths(): string[] {
  const p: string[] = [];
  const override = process.env.HERDR_SOCKET;
  if (override) p.push(override);
  p.push(defaultSocketPath());
  // legacy / alternative
  p.push(path.join(os.homedir(), '.config', 'herdr-core', 'core.sock'));
  return [...new Set(p)];
}
