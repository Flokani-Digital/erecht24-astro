import childProcess from 'node:child_process';
import { apiKey, pluginKey } from './mock-server.mjs';

const ansi = /\u001b\[[0-9;]*m/g;

// Error messages must never contain the keys, but a leak must stay visible.
export function redact(value) {
  let text = String(value);
  for (const secret of [apiKey, pluginKey]) text = text.replaceAll(secret, '[ZUGANGSSCHLÜSSEL ENTFERNT]');
  return text;
}

// The address astro dev/preview actually bound. Vite moves to the next port when the requested one is taken.
export function announcedUrl(output) {
  return output.replace(ansi, '').match(/\bLocal\s+(http:\/\/127\.0\.0\.1:\d+)\//)?.[1];
}

// Diagnostics must never hide the original failure: errors become part of the text.
function run(binary, args) {
  return new Promise((resolve) => {
    const done = (error, stdout = '', stderr = '') => {
      const noMatches = binary === 'lsof' && error?.code === 1 && !stdout.trim() && !stderr.trim();
      resolve({ stdout, error: error && !noMatches ? `${binary}: ${error.code ?? error.signal ?? error.message}` : undefined });
    };
    try {
      childProcess.execFile(binary, args, { timeout: 5_000, maxBuffer: 16 * 1024 * 1024 }, done);
    } catch (error) {
      done(error);
    }
  });
}

export async function readSockets() {
  const lsof = await run('lsof', ['-nP', '-iTCP']);
  return lsof.error ? run('ss', ['-tanp']) : lsof;
}

export function groupRows(ps, pgid) {
  return ps.split('\n').slice(1).filter((line) => line.trim().split(/\s+/)[2] === String(pgid));
}

// lsof on macOS and most Linux systems, ss where lsof is missing. TIME_WAIT is only visible with ss/netstat.
export function portRows(listing, ports, pids) {
  return listing.split('\n').filter((line) => {
    if (ports.some((port) => new RegExp(`[:.]${port}(?!\\d)`).test(line))) return true;
    return /LISTEN/.test(line) && pids.some((pid) => new RegExp(`(^\\S+\\s+|pid=)${pid}(?!\\d)`).test(line));
  });
}

/** Process state, age and port usage of a server started by the test in its own process group. */
export async function serverReport({ pid, startedAt, exitCode, signalCode, output, ports, lastResponse, lastError }) {
  const lines = [
    `Letzte HTTP-Antwort: ${lastResponse ?? 'keine'}`,
    `Letzter Abruffehler: ${lastError ?? 'keiner'}`,
    `Prozess ${pid}: ${exitCode === null && signalCode === null ? 'läuft' : `beendet (Code ${exitCode}, Signal ${signalCode})`}, Alter ${((Date.now() - startedAt) / 1000).toFixed(1)} s`,
  ];
  if (process.platform !== 'win32') {
    const [ps, sockets] = await Promise.all([
      run('ps', ['-A', '-o', 'pid,ppid,pgid,stat,etime,time,args']),
      readSockets(),
    ]);
    const group = groupRows(ps.stdout, pid);
    const pids = group.map((line) => line.trim().split(/\s+/)[0]);
    lines.push(
      'Prozessgruppe (pid ppid pgid stat alter cpu befehl):', ...(group.length ? group.slice(0, 10).map((line) => redact(line).slice(0, 300)) : [ps.error ?? 'keine Prozesse']),
      `Ports ${ports.join(', ')} und Listener der Gruppe:`,
    );
    const rows = portRows(sockets.stdout, ports, pids);
    lines.push(...(rows.length ? rows.slice(0, 40) : [sockets.error ?? 'keine Einträge']));
  }
  // Redact before truncating so no part of a key survives at the cut.
  const log = redact(output || '(leer)').trimEnd().split(/\r?\n/);
  if (log.length > 40) log.splice(20, log.length - 40, `… ${log.length - 40} Zeilen ausgelassen …`);
  lines.push('Serverausgabe:', ...log);
  return redact(lines.join('\n'));
}
