import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { test } from 'node:test';
import { killCommand } from './support/kill-command.mjs';

test('SIGKILL vor dem Abholen einer beendeten Prozessgruppe', { skip: process.platform === 'win32' }, async (t) => {
  const child = spawn('/bin/sh', ['-c', 'exit 0'], { detached: true, stdio: 'ignore' });
  const closed = once(child, 'close');
  // Keep the event loop blocked so Node cannot reap the child before the signal.
  const deadline = Date.now() + 5_000;
  for (;;) {
    const ps = spawnSync('ps', ['-p', String(child.pid), '-o', 'stat='], { encoding: 'utf8', timeout: 5_000 });
    if (['ENOENT', 'EPERM', 'EACCES'].includes(ps.error?.code)) {
      await closed;
      return t.skip('ps nicht verfügbar');
    }
    assert.equal(ps.status, 0, ps.stderr);
    if (ps.stdout.trim().startsWith('Z')) break;
    assert.ok(Date.now() < deadline, 'Kindprozess hat sich nicht beendet');
  }
  killCommand(child, 'SIGKILL');
  assert.deepEqual(await closed, [0, null]);
});

test('EPERM bei laufender Prozessgruppe bleibt sichtbar', { skip: process.platform === 'win32' }, async (t) => {
  const child = spawn('/bin/cat', { detached: true, stdio: ['pipe', 'ignore', 'ignore'] });
  const closed = once(child, 'close');
  const denied = Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
  t.mock.method(process, 'kill', () => { throw denied; });
  try {
    assert.throws(() => killCommand(child, 'SIGKILL'), (error) => error === denied);
  } finally {
    child.stdin.end();
    await closed;
  }
});
