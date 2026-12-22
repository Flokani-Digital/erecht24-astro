import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { apiKey, pluginKey, texts, createMockServer } from '../support/mock-server.mjs';
import { announcedUrl, redact, serverReport } from '../support/diagnose.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const preload = join(root, 'test/support/mock-fetch.mjs');
const targets = ['static', 'ssr', 'cloudflare'];
// Adapter 15 replaced Wrangler with cf and writes to .cloudflare/output/v1 instead of dist.
const cloudflareVersion = process.env.RECHTSTEXTE_TEST_CLOUDFLARE_VERSION || JSON.parse(await readFile(join(root, 'node_modules/@astrojs/cloudflare/package.json'), 'utf8')).version;
const cf15 = Number(cloudflareVersion.split('.')[0]) >= 15;
const cloudflareConfig = cf15 ? 'cloudflare.config.ts' : 'wrangler.jsonc';
const allTypes = Object.keys(texts).sort();
const legalPages = [
  ['/impressum/', texts.imprint.html_de, 'de'],
  ['/datenschutz/', texts.privacyPolicy.html_de, 'de'],
  ['/datenschutz-social-media/', texts.privacyPolicySocialMedia.html_de, 'de'],
  ['/en/privacy-policy/', texts.privacyPolicy.html_en, 'en'],
];
const cleanEnv = {
  ...process.env, ASTRO_TELEMETRY_DISABLED: '1', WRANGLER_SEND_METRICS: 'false', NO_COLOR: '1', CI: '1',
  ASTRO_DEV_BACKGROUND: '1', ASTRO_PREVIEW_BACKGROUND: '1',
  NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import=${JSON.stringify(preload)}`,
};
// VS Code suppresses the Cloudflare plugin's debug route even with an active inspector.
for (const key of ['ERECHT24_API_KEY', 'ERECHT24_PLUGIN_KEY', 'RECHTSTEXTE_TEST_CREDENTIALS', 'RECHTSTEXTE_TEST_ORIGIN', 'VSCODE_INSPECTOR_OPTIONS']) delete cleanEnv[key];
const requests = new Set();
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function command(binary, args, cwd, env = cleanEnv) {
  const grouped = process.platform !== 'win32';
  const child = spawn(binary, args, { cwd, env, detached: grouped, stdio: ['ignore', 'pipe', 'pipe'] });
  const startedAt = Date.now();
  let output = '';
  let exited = false;
  let killTimer;
  const kill = (signal) => {
    try {
      if (grouped && child.pid) process.kill(-child.pid, signal);
      else child.kill(signal);
    } catch (error) { if (error.code !== 'ESRCH') throw error; }
  };
  const stop = () => {
    if (exited) return;
    kill('SIGTERM');
    killTimer ??= setTimeout(() => kill('SIGKILL'), 3_000);
  };
  const timer = setTimeout(stop, 240_000);
  child.stdout.on('data', (data) => { output += data; });
  child.stderr.on('data', (data) => { output += data; });
  const done = new Promise((resolve, reject) => {
    const cleanup = () => { exited = true; clearTimeout(timer); clearTimeout(killTimer); };
    child.once('error', (error) => { cleanup(); reject(error); });
    child.once('close', (code) => { cleanup(); resolve({ code, output }); });
  });
  // Servers may fail before stop() awaits the original promise.
  done.catch(() => {});
  return { child, startedAt, done, stop: async () => { stop(); await done; }, output: () => output, exited: () => exited };
}

// Include the body in the deadline: streamed errors can send headers and then hang.
async function request(url, timeout = 180_000) {
  const controller = new AbortController();
  requests.add(controller);
  const timer = setTimeout(() => controller.abort(new Error(`HTTP-Deadline: ${url}`)), timeout);
  try {
    const response = await fetch(url, { signal: controller.signal });
    const body = await response.text();
    secretFree(body);
    return { status: response.status, body };
  } catch (error) {
    if (controller.signal.aborted) throw controller.signal.reason;
    throw error;
  } finally { clearTimeout(timer); requests.delete(controller); }
}

async function deadline(promise, timeout, description) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(description)), timeout);
    })]);
  } finally { clearTimeout(timer); }
}

async function until(check, timeout, description) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await check(deadline - Date.now())) return;
    await pause(100);
  }
  // Evaluate lazily: the output at the deadline matters, not the output at the start.
  assert.fail(typeof description === 'function' ? await description() : description);
}

function report(server, url, lastResponse, lastError) {
  const { child, startedAt } = server;
  return serverReport({
    pid: child.pid, startedAt, exitCode: child.exitCode, signalCode: child.signalCode, output: server.output(),
    ports: [...new Set([new URL(url).port, 9229])], lastResponse, lastError,
  });
}

// Never poll the requested port blindly. port() checks 127.0.0.1 only and releases the port again, but Vite
// also requires it to be free on all addresses. Otherwise it logs that and listens on the next one.
async function astroUrl(server, requested) {
  let url;
  await until(() => {
    assert.ok(!server.exited(), redact(server.output()));
    url = announcedUrl(server.output());
    return url !== undefined;
  }, 60_000, async () => `Server meldet keine Adresse (angefragt: Port ${requested})\n${await report(server, `http://127.0.0.1:${requested}`)}`);
  return url;
}

async function waitForPage(server, url, marker) {
  let body;
  let lastResponse;
  let lastError;
  await until(async (remaining) => {
    assert.ok(!server.exited(), redact(server.output()));
    try {
      const result = await request(url, Math.min(5_000, remaining));
      body = result.body;
      const found = !marker || body.includes(marker);
      lastResponse = `HTTP ${result.status}${found ? '' : ', Marker fehlt'}`;
      return result.status === 200 && found;
    } catch (error) {
      if (error.name === 'AssertionError') throw error;
      lastError = `${error.message}${error.cause ? ` (${error.cause.code ?? error.cause.message})` : ''}`;
      return false;
    }
  }, 60_000, async () => `Server/Marker nicht erreichbar: ${url}\n${await report(server, url, lastResponse, lastError)}`);
  return body;
}

async function reservePort(max = 65535) {
  const socket = createServer((connection) => connection.destroy());
  for (;;) {
    socket.listen(0, '127.0.0.1');
    await once(socket, 'listening');
    if (socket.address().port <= max) return socket;
    await new Promise((resolve) => socket.close(resolve));
  }
}

async function port() {
  const socket = await reservePort();
  const value = socket.address().port;
  await new Promise((resolve) => socket.close(resolve));
  return value;
}

function secretFree(value) {
  for (const secret of [apiKey, pluginKey]) assert.ok(!String(value).includes(secret), 'Zugangsschlüssel in Ausgabe');
}

async function filesBelow(directory) {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const location = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await filesBelow(location));
    else files.push(location);
  }
  return files;
}

async function productionFree(directory) {
  for (const location of await filesBelow(directory)) {
    const value = await readFile(location, 'utf8');
    secretFree(value);
  }
}

async function assertBuild(directory) {
  for (const [pathname, html, lang] of legalPages) {
    const filename = join(directory, pathname.slice(1), 'index.html');
    const contents = await readFile(filename, 'utf8');
    assert.ok(contents.includes(html), `Original-HTML fehlt in ${filename}`);
    assert.ok(contents.includes(`<html lang="${lang}">`));
    assert.ok(contents.includes(`class="legal-text" lang="${lang}"`));
    assert.ok(!contents.includes('<script'), 'Statische Rechtstexte benötigen kein Browser-JavaScript');
  }
}

async function installedLinks(packageRoot) {
  // npmjs.com shows only the README; docs live on GitHub, so every link must be absolute.
  const contents = await readFile(join(packageRoot, 'README.md'), 'utf8');
  for (const match of contents.matchAll(/!?\[[^\]]*\]\(([^\s)]+)(?:\s+"[^"]*")?\)/g)) {
    const href = match[1].replace(/^<|>$/g, '');
    assert.ok(/^https:\/\//.test(href) || href.startsWith('#'), `README-Link muss absolut sein: ${href}`);
  }
}

async function expectRenderError(server, url, message, status = 500) {
  let result;
  let error;
  const logOffset = server.output().length;
  try { result = await request(url); } catch (caught) { error = caught; }
  // A timeout cannot prove the expected application error.
  if (error) {
    if (error.name === 'AssertionError') throw error;
    assert.doesNotMatch(String(error), /HTTP-Deadline/);
    assert.match(String(error), /terminated|aborted|fetch failed|socket/i);
  } else if (status === 'stream' && result.status === 200) {
    assert.ok(!result.body.includes('</html>'), 'Fehlerrequest lieferte ein vollständiges HTML-Dokument');
    assert.ok(!result.body.includes(texts.imprint.html_de), 'Fehlerrequest lieferte den Rechtstext');
  } else if (status) assert.equal(result.status, status === 'stream' ? 500 : status, redact(result.body));
  else assert.ok(result.status >= 400, `Unerwartete erfolgreiche Runtime-Antwort: ${result.status}`);
  await until(() => message.test(server.output().slice(logOffset)), 5_000, () => `Frische Paketfehlermeldung fehlt:\n${redact(server.output())}`);
  return result?.body ?? '';
}

test('Gepacktes Paket in unabhängigen Astro- und workerd-Projekten', { timeout: 1_200_000 }, async (t) => {
  let failed = false;
  const runCase = (name, run) => t.test(name, async () => {
    try { await run(); } catch (error) { failed = true; throw error; }
  });
  const mock = await createMockServer();
  t.after(async () => { for (const controller of requests) controller.abort(); await mock.close(); });
  const env = { ...cleanEnv, RECHTSTEXTE_TEST_ORIGIN: mock.origin, RECHTSTEXTE_TEST_CREDENTIALS: '1' };
  const keyless = { ...cleanEnv, RECHTSTEXTE_TEST_ORIGIN: mock.origin };
  await mkdir(join(root, '.test-work'), { recursive: true });
  const work = await mkdtemp(join(root, '.test-work/integration-'));
  t.diagnostic(`Testartefakte: ${work}`);
  const packed = await command('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', work], root).done;
  assert.equal(packed.code, 0, redact(packed.output));
  const [pack] = JSON.parse(packed.output);
  for (const path of ['LICENSE', 'components/LegalText.astro', 'dist/index.d.ts']) assert.ok(pack.files.some((entry) => entry.path === path), `Fehlt im Archiv: ${path}`);
  assert.ok(pack.files.every((entry) => /^(dist\/|components\/|README.md$|LICENSE$|package.json$)/.test(entry.path)));
  const sourceDir = join(root, 'src');
  const expectedDist = (await filesBelow(sourceDir))
    .filter((file) => file.endsWith('.ts') && !file.endsWith('.d.ts')).flatMap((file) => {
      const name = relative(sourceDir, file).slice(0, -3).split(sep).join('/');
      return [`dist/${name}.js`, `dist/${name}.d.ts`];
    }).sort();
  const actualDist = pack.files.map((entry) => entry.path).filter((path) => path.startsWith('dist/')).sort();
  assert.deepEqual(actualDist, expectedDist, 'dist im Archiv muss genau den TypeScript-Quellen entsprechen');
  for (const entry of pack.files) secretFree(await readFile(join(root, entry.path), 'utf8'));

  const dirs = {};
  let installedCloudflareVersion;
  const rootPackage = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  const overrides = {
    astro: 'RECHTSTEXTE_TEST_ASTRO_VERSION', '@astrojs/node': 'RECHTSTEXTE_TEST_ADAPTER_VERSION',
    '@astrojs/cloudflare': 'RECHTSTEXTE_TEST_CLOUDFLARE_VERSION', cf: 'RECHTSTEXTE_TEST_CF_VERSION', wrangler: 'RECHTSTEXTE_TEST_WRANGLER_VERSION', vite: 'RECHTSTEXTE_TEST_VITE_VERSION',
  };
  // Users do not have the svgo override: test projects must resolve what svgo itself requests.
  const { svgo: _rootOnly, ...inheritedOverrides } = rootPackage.overrides;
  const hasOverrides = Object.values(overrides).some((name) => process.env[name]);
  for (const kind of targets) {
    const directory = dirs[kind] = join(work, kind);
    await mkdir(directory);
    let config = await readFile(join(root, 'examples', kind, 'astro.config.mjs'), 'utf8');
    config = config.replace("../static/src/", './src/').replace("trailingSlash: 'always',", "trailingSlash: 'always', vite: { server: { hmr: false } },");
    if (kind === 'cloudflare') {
      const isolated = config.replace('adapter: cloudflare()', 'adapter: cloudflare({ inspectorPort: false })');
      assert.notEqual(isolated, config, 'Cloudflare-Inspector im Testprojekt nicht deaktiviert');
      config = isolated;
    }
    await writeFile(join(directory, 'astro.config.mjs'), config);
    await cp(join(root, 'examples', kind, 'tsconfig.json'), join(directory, 'tsconfig.json'));
    if (kind === 'cloudflare') await cp(join(root, 'examples/cloudflare', cloudflareConfig), join(directory, cloudflareConfig));
    // Every project owns its pages: SSR/Cloudflare never mutate the static source.
    await cp(join(root, 'examples/static/src'), join(directory, 'src'), { recursive: true });
    const dependencies = { '@flokani.digital/erecht24-astro': `file:${join(work, pack.filename)}` };
    const names = ['astro', '@astrojs/check', 'typescript', 'vite', ...(kind === 'ssr' ? ['@astrojs/node'] : kind === 'cloudflare' ? ['@astrojs/cloudflare', cf15 ? 'cf' : 'wrangler'] : [])];
    for (const name of names) dependencies[name] = process.env[overrides[name]] || JSON.parse(await readFile(join(root, 'node_modules', name, 'package.json'), 'utf8')).version;
    // astro check needs TypeScript 5/6; TypeScript 7 is installed next to it under an alias.
    if (kind === 'static') for (const name of ['typescript-7', '@astrojs/ts-content-mapper']) dependencies[name] = rootPackage.devDependencies[name];
    const project = {
      name: `erecht24-test-${kind}`, private: true, type: 'module', dependencies,
      overrides: inheritedOverrides,
    };
    await writeFile(join(directory, 'package.json'), JSON.stringify(project));
    if (!hasOverrides) {
      // Reuse the root's locked transitive versions for the default test run.
      const lock = JSON.parse(await readFile(join(root, 'package-lock.json'), 'utf8'));
      lock.name = project.name;
      delete lock.version;
      lock.packages[''] = { name: project.name, dependencies };
      await writeFile(join(directory, 'package-lock.json'), JSON.stringify(lock));
    }
    // npm ci caches tarballs, but does not guarantee cached registry metadata.
    // Allow missing metadata/packages to be fetched even without version overrides.
    const installed = await command('npm', ['install', '--prefer-offline', '--ignore-scripts', '--no-audit', '--no-fund'], directory).done;
    assert.equal(installed.code, 0, redact(installed.output));
    // The copied root lockfile must not leak versions that only the root override allows (npm ls fails on invalid ranges).
    const selectors = await command('npm', ['ls', 'css-select', 'css-what'], directory).done;
    assert.equal(selectors.code, 0, redact(selectors.output));
    await installedLinks(join(directory, 'node_modules/@flokani.digital/erecht24-astro'));
    // Make the tested stack visible and fail if an override was not honoured.
    const resolved = {};
    for (const name of names) resolved[name] = JSON.parse(await readFile(join(directory, 'node_modules', name, 'package.json'), 'utf8')).version;
    if (kind === 'cloudflare') installedCloudflareVersion = resolved['@astrojs/cloudflare'];
    for (const name of names) {
      const wanted = process.env[overrides[name]];
      if (wanted) assert.equal(resolved[name], wanted, `${name} ${resolved[name]} statt ${wanted} installiert`);
    }
    console.log(`Getestet (${kind}): ${Object.entries(resolved).map(([name, version]) => `${name}@${version}`).join(', ')}`);
  }
  function astro(kind, args, variables = env) {
    return command(process.execPath, ['--import', preload, join(dirs[kind], 'node_modules/astro/bin/astro.mjs'), ...args], dirs[kind], variables);
  }
  const buildDir = (kind) => join(dirs[kind], kind === 'cloudflare' && cf15 ? '.cloudflare/output/v1' : 'dist');
  const outputDir = (kind) => kind === 'static' ? buildDir(kind) : join(buildDir(kind), kind === 'cloudflare' && cf15 ? 'workers/default/assets' : 'client');
  const assertCalls = () => {
    assert.deepEqual(mock.calls.map((call) => call.type).sort(), allTypes);
    for (const call of mock.calls) {
      assert.ok(call.headers['erecht24-api-key'] === apiKey, 'erecht24-api-key');
      assert.ok(call.headers['erecht24-plugin-key'] === pluginKey, 'erecht24-plugin-key');
    }
  };
  const successfulBuild = async (kind, variables = env, args = []) => {
    mock.reset();
    const result = await astro(kind, ['build', ...args], variables).done;
    secretFree(result.output);
    assert.equal(result.code, 0, redact(result.output));
    assertCalls();
    await assertBuild(outputDir(kind));
    await productionFree(buildDir(kind));
    return result.output;
  };

  await runCase('sync und check ohne Zugangsdaten und API für alle Targets', async () => {
    mock.reset();
    for (const kind of targets) for (const cmd of ['sync', 'check']) {
      const result = await astro(kind, [cmd], keyless).done;
      assert.equal(result.code, 0, redact(result.output));
      secretFree(result.output);
    }
    assert.equal(mock.calls.length, 0);
  });
  const astroVersion = JSON.parse(await readFile(join(dirs.static, 'node_modules/astro/package.json'), 'utf8')).version;
  // Astro 6 ships a Font.astro that already fails under the content mapper, independent of this package.
  if (Number(astroVersion.split('.')[0]) < 7) t.diagnostic(`TypeScript 7 mit ts-content-mapper nicht geprüft: Astro ${astroVersion} wird davon nicht unterstützt`);
  else await runCase('static: Typ-Injektion und LegalText.astro unter TypeScript 7 mit ts-content-mapper', async () => {
    const tsconfig = join(dirs.static, 'tsconfig.ts7.json');
    const probe = join(dirs.static, 'src/ts7-probe.astro');
    const tsc = () => command(process.execPath, [join(dirs.static, 'node_modules/typescript-7/bin/tsc'), '-p', tsconfig, '--noEmit', '--runExternalCode', '--pretty', 'false'], dirs.static, keyless).done;
    await writeFile(tsconfig, JSON.stringify({ extends: './tsconfig.json', contentMappers: [{ package: '@astrojs/ts-content-mapper', extensions: ['.astro'] }] }));
    try {
      const valid = await tsc();
      assert.equal(valid.code, 0, redact(valid.output));
      // Wrong usage must fail, otherwise a mapper without effect would pass too.
      await writeFile(probe, `---
import LegalText from '@flokani.digital/erecht24-astro/LegalText.astro';
import content from 'virtual:flokani-erecht24-astro';
const wrong: number = content.languages;
---
<LegalText type="falsch" />
`);
      const invalid = await tsc();
      assert.notEqual(invalid.code, 0, 'Falsche Typen wurden nicht erkannt');
      assert.match(redact(invalid.output), /ts7-probe\.astro\(4,\d+\): error TS2322/);
      assert.match(redact(invalid.output), /ts7-probe\.astro\(6,\d+\): error TS2322/);
    } finally { await rm(probe, { force: true }); await rm(tsconfig, { force: true }); }
  });
  for (const kind of targets) await runCase(`${kind}: DE/EN/Social-Media-Build und schlüsselfreie Produktion`, async () => {
    await successfulBuild(kind);
    mock.reset();
    const number = await port();
    const preview = kind === 'ssr'
      ? command(process.execPath, ['dist/server/entry.mjs'], dirs[kind], { ...keyless, HOST: '127.0.0.1', PORT: String(number) })
      : astro(kind, ['preview', '--host', '127.0.0.1', '--port', String(number), '--ignore-lock'], keyless);
    try {
      const url = kind === 'ssr' ? `http://127.0.0.1:${number}` : await astroUrl(preview, number);
      await waitForPage(preview, url + '/');
      for (const [pathname, html] of legalPages) {
        const result = await request(url + pathname);
        assert.equal(result.status, 200, `${pathname}\n${redact(preview.output())}`);
        assert.ok(result.body.includes(html));
      }
      assert.equal(mock.calls.length, 0);
      secretFree(preview.output());
    } finally { await preview.stop(); }
  });

  for (const kind of targets) {
    // workerd must execute dev modules, never serve an earlier prerendered build.
    await rm(buildDir(kind), { recursive: true, force: true });
    await runCase(`${kind}: Fehler 401 im Dev wird mit Paketmeldung gemeldet`, async () => {
      mock.reset('unauthorized');
      const number = await port();
      const dev = astro(kind, ['dev', '--host', '127.0.0.1', '--port', String(number), '--ignore-lock']);
      try {
        const url = await astroUrl(dev, number);
        await waitForPage(dev, url + '/', 'Rechtstexte im Astro-Projekt');
        assert.equal(mock.calls.length, 0);
        try {
          await expectRenderError(dev, url + '/impressum/', /\[@flokani\.digital\/erecht24-astro\].*HTTP 401/, 'stream');
        } catch (error) {
          error.message += `\nMock-Dokumentabrufe: ${JSON.stringify(mock.calls.map((call) => call.type))}`;
          throw error;
        }
        assert.equal(mock.calls.length, 1);
        assert.equal(mock.calls[0].type, 'imprint');
        secretFree(dev.output());
      } finally { await dev.stop(); }
    });
    await runCase(`${kind}: gleichzeitige Seiten, Snapshot, Änderung und frischer Neustart`, async () => {
      for (let start = 0; start < 2; start++) {
        mock.reset();
        const number = await port();
        const dev = astro(kind, ['dev', '--host', '127.0.0.1', '--port', String(number), '--ignore-lock']);
        let gate;
        let pendingPages = [];
        let stage = 'readiness';
        try {
          const url = await astroUrl(dev, number);
          await waitForPage(dev, url + '/', 'Rechtstexte im Astro-Projekt');
          assert.equal(mock.calls.length, 0);
          stage = 'parallele Seiten mit Mock-Gate';
          gate = mock.holdSuccess();
          let settled = 0;
          pendingPages = legalPages.map(async ([pathname, html]) => {
            const result = await request(url + pathname);
            settled++;
            assert.equal(result.status, 200, pathname);
            assert.ok(result.body.includes(html));
          });
          // Attach a handler immediately so a failing peer never becomes unhandled.
          const allPages = Promise.all(pendingPages);
          allPages.catch(() => {});
          await deadline(gate.entered, 60_000, `Mock-Gate nicht erreicht: ${kind}`);
          await pause(500);
          assert.equal(settled, 0);
          assert.deepEqual(mock.calls.map((call) => call.type), ['imprint']);
          gate.release(); gate = undefined;
          await allPages;
          stage = 'Cache-Abruf';
          await request(url + '/impressum/');
          assertCalls();
          if (start === 0) {
            stage = 'Seitenänderung';
            const filename = join(dirs[kind], 'src/pages/impressum.astro');
            const original = await readFile(filename, 'utf8');
            const marker = `fixture-page-updated-${kind}`;
            try {
              await writeFile(filename, original + `\n<p>${marker}</p>\n`);
              await waitForPage(dev, url + '/impressum/', marker);
              assertCalls();
            } finally { await writeFile(filename, original); }
          }
          secretFree(dev.output());
        } catch (error) {
          const log = error.message.includes('\nServerausgabe:') ? '' : `\n${redact(dev.output())}`;
          error.message += `\nStart ${start + 1}, Phase: ${stage}${log}\nMock-Dokumentabrufe: ${JSON.stringify(mock.calls.map((call) => call.type))}`;
          throw error;
        } finally {
          gate?.release();
          for (const controller of requests) controller.abort();
          await Promise.allSettled(pendingPages);
          await dev.stop();
        }
      }
    });
  }

  // Regression: a taken port made Vite move on while the test polled the old one for 60 s.
  for (const kind of ['static', 'cloudflare']) await runCase(`${kind}: belegter Port führt zur tatsächlich gemeldeten Adresse`, async () => {
    mock.reset();
    // Vite only searches upwards.
    const blocker = await reservePort(65535 - 10);
    let dev;
    let failure;
    try {
      const number = blocker.address().port;
      dev = astro(kind, ['dev', '--host', '127.0.0.1', '--port', String(number), '--ignore-lock']);
      const url = await astroUrl(dev, number);
      assert.notEqual(Number(new URL(url).port), number);
      await waitForPage(dev, url + '/', 'Rechtstexte im Astro-Projekt');
      secretFree(dev.output());
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      try {
        await dev?.stop();
      } catch (error) {
        if (!failure) throw error;
        throw new AggregateError([failure, error], `${failure.message}\nDev-Server: ${error.message}`);
      } finally {
        await new Promise((resolve) => blocker.close(resolve));
      }
    }
  });

  await runCase('cloudflare: Build, Preview und Dev bei belegtem Inspector-Port 9229', async () => {
    const legacy = installedCloudflareVersion === '13.0.0';
    if (legacy) t.diagnostic('@astrojs/cloudflare 13.0.0 verwirft inspectorPort. Der Inspector bleibt aktiv, nur die Prüfung auf Deaktivierung entfällt.');
    const blocker = createServer((socket) => socket.destroy());
    try {
      await new Promise((resolve, reject) => {
        blocker.once('error', (error) => error.code === 'EADDRINUSE' ? resolve() : reject(error));
        blocker.listen(9229, '127.0.0.1', resolve);
      });
      const buildLog = await successfulBuild('cloudflare');
      const debugStatus = {};
      for (const cmd of ['preview', 'dev']) {
        if (cmd === 'dev') await rm(buildDir('cloudflare'), { recursive: true, force: true });
        mock.reset();
        const number = await port();
        const server = astro('cloudflare', [cmd, '--host', '127.0.0.1', '--port', String(number), '--ignore-lock'], cmd === 'preview' ? keyless : env);
        try {
          const url = await astroUrl(server, number);
          await waitForPage(server, url + '/', 'Rechtstexte im Astro-Projekt');
          const page = await request(url + '/impressum/');
          assert.equal(page.status, 200, redact(server.output()));
          assert.ok(page.body.includes(texts.imprint.html_de));
          // With an inspector on any port, the plugin serves its own debug page.
          if (!legacy) debugStatus[cmd] = (await request(url + '/__debug/')).status;
          if (cmd === 'preview') assert.equal(mock.calls.length, 0);
          else assertCalls();
          secretFree(server.output());
        } finally { await server.stop(); }
      }
      if (!legacy) {
        assert.deepEqual(debugStatus, { preview: 404, dev: 404 }, 'Cloudflare-Inspector über /__debug/ erreichbar');
        assert.doesNotMatch(redact(buildLog), /Default inspector port 9229 not available/, 'Cloudflare-Build weicht auf einen anderen Inspector-Port aus');
      }
    } finally {
      if (blocker.listening) await new Promise((resolve) => blocker.close(resolve));
    }
  });

  for (const kind of targets) await runCase(`${kind}: Seiten ohne prerender liefern Rechtstexte ohne Runtime-Abruf`, async () => {
    const originals = new Map();
    try {
      for (const filename of await filesBelow(join(dirs[kind], 'src/pages'))) {
        if (!filename.endsWith('.astro')) continue;
        const original = await readFile(filename, 'utf8');
        originals.set(filename, original);
        await writeFile(filename, original.replace('export const prerender = true;', ''));
      }
      await rm(buildDir(kind), { recursive: true, force: true });
      mock.reset();
      const build = await astro(kind, ['build']).done;
      assert.equal(build.code, 0, redact(build.output));
      assertCalls();
      secretFree(build.output);
      await productionFree(buildDir(kind));
      if (kind === 'static') await assertBuild(outputDir(kind));
      else for (const [pathname] of legalPages) {
        await assert.rejects(readFile(join(outputDir(kind), pathname.slice(1), 'index.html')), /ENOENT/, 'SSR muss dynamisch rendern');
      }
      mock.reset();
      const number = await port();
      const server = kind === 'ssr'
        ? command(process.execPath, ['dist/server/entry.mjs'], dirs[kind], { ...keyless, HOST: '127.0.0.1', PORT: String(number) })
        : astro(kind, ['preview', '--host', '127.0.0.1', '--port', String(number), '--ignore-lock'], keyless);
      try {
        const url = kind === 'ssr' ? `http://127.0.0.1:${number}` : await astroUrl(server, number);
        await waitForPage(server, url + '/', 'Rechtstexte im Astro-Projekt');
        for (const [pathname, html, lang] of legalPages) {
          const result = await request(url + pathname);
          assert.equal(result.status, 200, `${pathname}\n${redact(server.output())}`);
          assert.ok(result.body.includes(html));
          assert.ok(result.body.includes(`class="legal-text" lang="${lang}"`));
        }
        assert.equal(mock.calls.length, 0);
        secretFree(server.output());
      } finally { await server.stop(); }
    } finally {
      for (const [filename, original] of originals) await writeFile(filename, original);
    }
  });

  for (const kind of targets) await runCase(`${kind}: fallbackToCache überbrückt Wartung (503), aber keine Konfigurationsfehler`, async () => {
    const configPath = join(dirs[kind], 'astro.config.mjs');
    const original = await readFile(configPath, 'utf8');
    const cacheFile = join(dirs[kind], 'node_modules/.astro/erecht24-astro/snapshot.json');
    await rm(cacheFile, { force: true });
    await writeFile(configPath, original.replace("languages: ['de', 'en'],", "languages: ['de', 'en'], fallbackToCache: { maxAgeDays: 7 },"));
    try {
      // Without a cache the outage still fails and says why.
      mock.reset('maintenance');
      const noCache = await astro(kind, ['build'], env).done;
      secretFree(noCache.output);
      assert.notEqual(noCache.code, 0);
      assert.match(redact(noCache.output), /HTTP 503[\s\S]*Kein nutzbarer Cache/);
      await successfulBuild(kind);
      secretFree(await readFile(cacheFile, 'utf8'));

      mock.reset('maintenance');
      const fallback = await astro(kind, ['build'], env).done;
      secretFree(fallback.output);
      assert.equal(fallback.code, 0, redact(fallback.output));
      assert.match(redact(fallback.output), /nicht erreichbar.*aus dem Cache verwendet/);
      assert.ok(mock.calls.length >= 3);
      await assertBuild(outputDir(kind));
      await productionFree(buildDir(kind));

      // Configuration errors never fall back to the cache.
      mock.reset('unauthorized');
      const unauthorized = await astro(kind, ['build'], env).done;
      secretFree(unauthorized.output);
      assert.notEqual(unauthorized.code, 0);
      assert.match(redact(unauthorized.output), /HTTP 401/);
      assert.doesNotMatch(redact(unauthorized.output), /aus dem Cache/);

      // An expired snapshot is refused.
      const stored = JSON.parse(await readFile(cacheFile, 'utf8'));
      stored.fetchedAt = new Date(Date.now() - 8 * 86_400_000).toISOString();
      await writeFile(cacheFile, JSON.stringify(stored));
      mock.reset('maintenance');
      const expired = await astro(kind, ['build'], env).done;
      assert.notEqual(expired.code, 0);
      assert.match(redact(expired.output), /älter als 7 Tage/);
      secretFree(expired.output);
    } finally {
      await writeFile(configPath, original);
      await rm(cacheFile, { force: true });
    }
  });

  await runCase('Buildfehler und Warnungen als Klartext', async () => {
    for (const [scenario, variables, message] of [
      ['success', keyless, /ERECHT24_API_KEY/], ['unauthorized', env, /HTTP 401/],
      ['missing-en', env, /imprint \(en\)/], ['empty', env, /imprint \(de\)/],
    ]) {
      mock.reset(scenario);
      const result = await astro('static', ['build'], variables).done;
      assert.notEqual(result.code, 0);
      assert.match(redact(result.output), message);
      secretFree(result.output);
      assert.equal(mock.calls.length, variables === keyless ? 0 : 1);
    }
    mock.reset('warning');
    const result = await astro('static', ['build']).done;
    assert.equal(result.code, 0, redact(result.output));
    assert.match(redact(result.output), /Bitte prüfen: Hinweise zur Einbindung\./);
    secretFree(result.output);
  });
  await runCase('envDir, mode und Vorrang gesetzter Umgebungsvariablen', async () => {
    const configFile = join(dirs.static, 'astro.config.mjs');
    const config = await readFile(configFile, 'utf8');
    await writeFile(configFile, config.replace("server: { hmr: false }", "server: { hmr: false }, envDir: './settings'"));
    await mkdir(join(dirs.static, 'settings'));
    try {
      await writeFile(join(dirs.static, 'settings/.env.staging'), `ERECHT24_API_KEY=${apiKey}\nERECHT24_PLUGIN_KEY=${pluginKey}\n`);
      await successfulBuild('static', keyless, ['--mode', 'staging']);
      await writeFile(join(dirs.static, 'settings/.env.staging'), 'ERECHT24_API_KEY=wrong-from-file\nERECHT24_PLUGIN_KEY=wrong-from-file\n');
      await successfulBuild('static', env, ['--mode', 'staging']);
    } finally { await writeFile(configFile, config); }
  });
  if (!failed) await rm(work, { recursive: true, force: true });
});
