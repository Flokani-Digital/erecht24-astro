import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { test } from 'node:test';
import { announcedUrl, groupRows, portRows, redact, serverReport } from './support/diagnose.mjs';
import { apiKey, pluginKey } from './support/mock-server.mjs';

test('gemeldete Adresse statt angefragtem Port', () => {
  const output = '13:04:16 [vite] Port 49366 is in use, trying another one...\n astro  v7.4.2 ready in 1891 ms\n┃ Local    http://127.0.0.1:49367/\n';
  assert.equal(announcedUrl(output), 'http://127.0.0.1:49367');
  assert.equal(announcedUrl('┃ Local    \u001b[36mhttp://127.0.0.1:4321/\u001b[39m\n'), 'http://127.0.0.1:4321');
  // A chunk may end in the middle of the port number.
  assert.equal(announcedUrl('┃ Local    http://127.0.0.1:493'), undefined);
  assert.equal(announcedUrl('Port 49366 is in use'), undefined);
});

test('Prozess- und Portfilter treffen nur exakte Nummern', () => {
  assert.deepEqual(groupRows('PID PPID PGID STAT\n 1 0 12 S\n 2 0 123 S\n', 12), [' 1 0 12 S']);
  const lsof = 'node 12 u 5u IPv4 0t0 TCP 127.0.0.1:4000 (LISTEN)\nnode 123 u 5u IPv4 0t0 TCP 127.0.0.1:40001 (LISTEN)\nx 9 u 5u IPv4 0t0 TCP 10.0.0.2:4001->1.1.1.1:443 (ESTABLISHED)';
  assert.deepEqual(portRows(lsof, [4001], [12]).map((line) => line.split(' ')[0]), ['node', 'x']);
  assert.equal(portRows('LISTEN 0 511 127.0.0.1:4000 0.0.0.0:* users:(("node",pid=12,fd=5))', [], [12]).length, 1);
});

test('Timeout-Bericht nennt Zustand, Alter und Portbelegung ohne Zugangsschlüssel', { skip: process.platform === 'win32' }, async () => {
  const blocker = createServer();
  await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve));
  const { port } = blocker.address();
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', apiKey], { detached: true, stdio: 'ignore' });
  try {
    await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
    const text = await serverReport({
      pid: child.pid, startedAt: Date.now() - 60_000, exitCode: child.exitCode, signalCode: child.signalCode,
      output: `Fehler ${apiKey} ${pluginKey}`, ports: [port], lastError: 'fetch failed (ECONNREFUSED)',
    });
    assert.match(text, /Letzter Abruffehler: fetch failed \(ECONNREFUSED\)/);
    assert.match(text, new RegExp(`Prozess ${child.pid}: läuft, Alter 6\\d\\.\\d s`));
    assert.match(text, /setInterval/);
    assert.match(text, new RegExp(`127\\.0\\.0\\.1:${port}`));
    assert.match(text, /ZUGANGSSCHLÜSSEL ENTFERNT/);
    assert.ok(!text.includes(apiKey) && !text.includes(pluginKey));
  } finally {
    child.kill('SIGKILL');
    await new Promise((resolve) => blocker.close(resolve));
  }
  assert.equal(redact('ohne Schlüssel'), 'ohne Schlüssel');
});

test('Timeout-Bericht behält HTTP-Befund und Abruffehler und kürzt lange Logs ohne Schlüsselreste', async () => {
  const log = Array.from({ length: 700 }, (_, i) => `Zeile ${i + 1}`);
  log[19] += ` ${apiKey}`;
  log[680] = `${pluginKey} ${log[680]}`;
  const text = await serverReport({
    pid: process.pid, startedAt: Date.now(), exitCode: null, signalCode: null, ports: [9229],
    output: log.join('\n') + '\n', lastResponse: 'HTTP 200, Marker fehlt', lastError: 'HTTP-Deadline',
  });
  assert.match(text, /Letzte HTTP-Antwort: HTTP 200, Marker fehlt/);
  assert.match(text, /Letzter Abruffehler: HTTP-Deadline/);
  assert.ok(text.split('\n').length < 100);
  assert.match(text, /Serverausgabe:\nZeile 1\n/);
  assert.match(text, /Zeile 20 \[ZUGANGSSCHLÜSSEL ENTFERNT\]\n… 660 Zeilen ausgelassen …\n\[ZUGANGSSCHLÜSSEL ENTFERNT\] Zeile 681/);
  assert.match(text, /Zeile 700$/);
  assert.ok(!text.includes(apiKey) && !text.includes(pluginKey));
});
