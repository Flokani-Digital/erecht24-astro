import { spawnSync } from 'node:child_process';

function onlyZombies(pgid) {
  const ps = spawnSync('/bin/ps', ['-g', String(pgid), '-o', 'stat='], { encoding: 'utf8', timeout: 5_000 });
  return !ps.error && ps.status === 0 && ps.stdout.trim().split(/\s+/).every((state) => state.startsWith('Z'));
}

export function killCommand(child, signal) {
  try {
    if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, signal);
    else child.kill(signal);
  } catch (error) {
    if (error.code === 'ESRCH') return;
    // macOS reports EPERM for a group of exited children awaiting reaping.
    if (error.code === 'EPERM' && process.platform === 'darwin' && child.pid && onlyZombies(child.pid)) return;
    throw error;
  }
}
