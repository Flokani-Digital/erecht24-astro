# Mitentwickeln

Hinweise für alle, die am Paket `@flokani.digital/erecht24-astro` arbeiten. Die Nutzung des Pakets steht in der [README](README.md) und unter [docs/](docs/). Die Doku wird nur in `docs/` geändert; das GitHub Wiki wird daraus automatisch erzeugt (`scripts/build-wiki.mjs`, Workflow `wiki.yml`) und nicht direkt bearbeitet.

`vite` ist bewusst Peer-Dependency: `src/index.ts` importiert `loadEnv` direkt aus `vite`. Strikte Paketmanager wie pnpm lösen den Import sonst nicht auf; verwendet wird die von Astro installierte Version.

## Lokal entwickeln

Wir verwenden **Node.js 24 LTS**, im Projekt festgelegt auf **24.24.0**. `fnm` liest diese Version aus `.node-version`. Die globale Standardversion muss dafür nicht geändert werden.

```sh
fnm install
fnm use
npm ci
npm run dev
```

Die Demo ist unter `http://127.0.0.1:4337/` erreichbar. Sie verwendet ausschließlich künstliche Rechtstexte und benötigt keine Zugangsdaten. `Ctrl+C` beendet Astro und den lokalen API-Testserver. Die Mock-Umleitung gehört nur zum Demo- und Testprozess und wird nicht mit dem Paket ausgeliefert. Die Demo-Texte sind keine gültigen Rechtstexte.

## Befehle

| Befehl | Zweck |
|---|---|
| `npm run build` | Paket mit TypeScript 7 nach `dist/` kompilieren |
| `npm run check` | Paket mit TypeScript 7 prüfen |
| `npm test` | API-, Inhalts-, Konfigurations-, Retry- und Timeout-Tests |
| `npm run test:integration` | Paketarchiv installieren; Astro-Builds, Befehle, Umgebungsvariablen und Ausgaben prüfen |
| `npm run test:live` | Optional: echte eRecht24-API abfragen. Verwendet die öffentlichen Demo-Schlüssel aus der OpenAPI-Beschreibung, **nicht** die eigenen Schlüssel aus `.env` |
| `npm run dev` | Statische Demo mit simuliertem eRecht24-Server starten |
| `npm pack` | Lokales NPM-Archiv erstellen; veröffentlicht nichts |

Die Integrationstests verwenden drei getrennte Projekte unter `.test-work/`: statische Ausgabe, Node-SSR und Cloudflare mit dem standardmäßigen `workerd`-Prerendering. Sie installieren das tatsächliche Paketarchiv und starten lokale HTTP-Server. Vorher `npm ci` ausführen. NPM verwendet seinen lokalen Cache bevorzugt und darf fehlende Registry-Metadaten oder Pakete nachladen; ein vollständig vorgefüllter Cache ist nicht erforderlich. Echte eRecht24-Aufrufe sind im Testprozess gesperrt. Prozesse und Server werden auch bei Fehlern beendet. Erfolgreiche Testprojekte werden gelöscht; bei Fehlern bleiben die Artefakte unter `.test-work/` für die Diagnose erhalten.

Bei parallelen Cloudflare-Tests ließ sich lokal ein Wettlauf um den Inspector-Port 9229 reproduzieren. Belegt ein anderer Prozess den Port zwischen Prüfung und Start, kann der Build mit `EADDRINUSE` abbrechen oder `astro preview` dauerhaft HTTP 500 liefern. Im erzeugten Cloudflare-Testprojekt deaktiviert `inspectorPort: false` den Inspector ab Adapter 13.7.0. Ein Regressionstest belegt Port 9229 und prüft, dass der Build keinen Ausweichport meldet und die Debug-Route `/__debug/` bei Preview und Dev HTTP 404 liefert.

**Astro 6.0.0 mit Adapter 13.0.0 lokal nur einzeln starten.** Dieser Adapter verwirft die Option, der Inspector bleibt aktiv. Deshalb darf auf demselben Rechner kein anderer Cloudflare-Lauf parallel laufen. Der Test meldet die Ausnahme und prüft weiterhin Build, Preview und Dev bei belegtem Port. In der CI hat jeder Job eine eigene Maschine.

Eine weitere mögliche Erklärung für einen Timeout ist ein Wechsel des HTTP-Ports. Ist der angefragte Port belegt, kann Vite auf den nächsten ausweichen. Der Test verwendet daher die von Astro als `Local` gemeldete Adresse. Warum `astro dev` mit Astro 7.4.2 in einem CI-Lauf den Timeout erreichte, ist weiterhin ungeklärt.

Beim Warten auf Astros `Local`-Adresse oder auf eine Seite mit `waitForPage` erstellt der Test bei Zeitüberschreitung einen Diagnosebericht. Er nennt die letzte HTTP-Antwort und den letzten Abruffehler getrennt sowie Prozesszustand und Alter. Unter macOS und Linux kommen, soweit abrufbar, die Prozessgruppe und die Belegung von HTTP-Port und Port 9229 hinzu. Bei langer Serverausgabe zeigt er Anfang und Ende. Die Testschlüssel werden vor dem Kürzen geschwärzt (`test/support/diagnose.mjs`).

## Schlüssel

Der Developer-Key (Plugin-Key) steht in `src/plugin-key.ts` und ist im veröffentlichten Paket öffentlich. Der Projekt-API-Key ist geheim und gehört nie in den Code, in Tests oder in Commits. Für eigene Abrufe `.env` im Projekt anlegen (ist ignoriert) und mit `node --env-file=.env …` laden.

## Kompatibilität und Prüfung

Zielbereich: Astro `^6.0.0 || ^7.4.2`, Vite `^7.3.1 || ^8.3.5` und Node `^22.23.4 || ^24.0.0 || ^26.0.0`. Die Entwicklungsabhängigkeiten (und damit `npm test` lokal) verwenden Astro 7.5.3, Vite 8.4.5, `@astrojs/node` 11.2.2, `@astrojs/cloudflare` 15.0.0, `cf` 1.3.0 und `@astrojs/check` 0.9.12.

Im Projekt sind zwei TypeScript-Versionen installiert:

- **TypeScript 7** (`typescript-7`, ein npm-Alias auf `typescript` 7.1.2) kompiliert und prüft das Paket mit `npm run build` und `npm run check`. Die Skripte rufen es über den Pfad auf, weil `tsc` in `node_modules/.bin` zu TypeScript 6 gehört.
- **TypeScript 6** (`typescript`, 6.0.3) verwendet `astro check` in den Testprojekten. `@astrojs/check` 0.9.12 unterstützt nur TypeScript 5 und 6 und bricht unter TypeScript 7 ab. Ohne den Alias entstünde deshalb ein Peer-Konflikt.

Für Projekte mit TypeScript 7 prüft der Integrationstest im statischen Testprojekt zusätzlich die Typ-Injektion und `LegalText.astro` mit `@astrojs/ts-content-mapper` 0.2.1 (`tsc --noEmit --runExternalCode`), einschließlich einer Gegenprobe mit falschen Typen. Astro bezeichnet diesen Weg noch als experimentell; die Version ist deshalb exakt festgelegt und nur Entwicklungsabhängigkeit. Mit Astro 6 entfällt diese Prüfung, weil dort bereits Astros eigene `Font.astro` unter dem Content Mapper einen Typfehler meldet. Sobald `@astrojs/check` TypeScript 7 unterstützt oder durch den Content Mapper abgelöst ist, können der Alias und TypeScript 6 entfallen.

Die Versionen von `@emnapi/core` und `@emnapi/runtime` müssen im Lockfile zusammenpassen, sonst bricht `astro check` mit `convertToTsx is not a function` ab. Deshalb nach jedem Dependency-Update `npm run test:integration` ohne Versionsvorgaben ausführen.

Die Node-Typen bleiben auf der Node-24-Linie, damit keine Funktionen neuerer Node-Versionen in den Code gelangen. Die CI prüft Node 22.23.4, 24.24.0 und 26.15.1 jeweils mit Astro 7 (Lockfile-Stand) sowie mit den folgenden Versionsvorgaben, jeweils mit Wrangler 4.176.2:

| Astro | Vite | `@astrojs/node` | `@astrojs/cloudflare` |
| --- | --- | --- | --- |
| 6.0.0 | 7.3.1 | 10.0.0 | 13.0.0 |
| 6.4.8 | 7.3.7 | 10.1.4 | 13.7.0 |
| 7.4.2 | 8.3.5 | 11.1.9 | 14.4.2 |
| 7.5.3 | 8.4.5 | 11.2.2 | 14.4.11 |

Der Cloudflare-Adapter 15 verlangt Astro ab 7.5.0, verwendet `cf` statt Wrangler, liest `cloudflare.config.ts` und schreibt nach `.cloudflare/output/v1/`. Die Adapter 13 und 14 verwenden `wrangler.jsonc` und `dist/`. Der Integrationstest wählt Konfiguration und Ausgabeordner nach der Adapter-Version; beide Konfigurationen liegen in `examples/cloudflare/`.

Die Adapter sind für Nutzer optional und nur Teil des Teststacks. Die Versionen stehen in `.github/workflows/ci.yml`; bei neuen Versionen dort und hier anpassen. Pflicht-Check für `main` ist nur der Sammel-Job „CI bestanden“; er wird nur grün, wenn alle Matrix-Jobs erfolgreich sind.

Ein npm-Override hebt indirekte `undici`-7.x-Abhängigkeiten auf mindestens 7.30.1 an. Das betrifft die Testläufe mit Adapter 13 und 14, die über Wrangler und Miniflare noch `undici` 7.x mitbringen; ältere Stände sind unter anderem von [GHSA-xjj6-f33q-929c](https://github.com/nodejs/undici/security/advisories/GHSA-xjj6-f33q-929c) betroffen. Der Stack mit Adapter 15 enthält kein `undici` 7.x mehr. Die unabhängigen Testprojekte übernehmen diesen Override. Sobald die Adapter 13 und 14 nicht mehr getestet werden, kann er nach erneuter Audit- und Integrationsprüfung entfernt werden.

Ein zweiter Override gilt nur unterhalb von `svgo` (kommt über Astro) und hebt `css-what` auf 8.1 und das dazu passende `css-select` auf 7 an. `svgo` 4.1.0 verlangt noch `css-what` 7, das von [GHSA-4x64-245j-54h4](https://github.com/advisories/GHSA-4x64-245j-54h4), [GHSA-2xp8-p559-r942](https://github.com/advisories/GHSA-2xp8-p559-r942) und [GHSA-9j36-46c5-8qff](https://github.com/advisories/GHSA-9j36-46c5-8qff) betroffen ist. Beide Pakete sind nur noch ESM; der CommonJS-Einstieg von `svgo` braucht deshalb `require(esm)`, das alle unterstützten Node-Versionen mitbringen. Der Override wirkt nur in diesem Repository, nicht bei Nutzern des Pakets. Die Testprojekte übernehmen ihn deshalb bewusst nicht und prüfen den Stand, den Nutzer tatsächlich installieren. Er kann entfernt werden, sobald Astro ein `svgo`-Release mit `css-what` ab 8.1 installiert ([svg/svgo#2357](https://github.com/svg/svgo/pull/2357)); dann auch die Ausnahme in `test/integration/package.test.mjs` entfernen und `npm audit` erneut prüfen.

Die automatisierten Tests decken insbesondere Folgendes ab:

- Unveränderte DE-/EN-Inhalte in statischen Seiten sowie in vorgerenderten Node-SSR- und Cloudflare-Seiten.
- Installation aus dem tatsächlichen NPM-Archiv, Komponentenexport und Typ-Injektion mit `astro check` (TypeScript 6) sowie ab Astro 7 mit TypeScript 7 und `ts-content-mapper`.
- Einen Abruf pro Dokument, gemeinsame laufende Dev-Anfragen, Cache-Erhalt nach einer Seitenänderung im laufenden Dev-Server und einen frischen Abruf nach echtem Serverneustart.
- Einen fehlgeschlagenen Dev-Abruf (HTTP 401) über echtes HTTP mit kontrollierter Paketmeldung.
- Erfolgreiche Ausgabe der Rechtstexte auf Seiten ohne `prerender` mit allen drei Targets, ohne API-Abrufe oder Zugangsdaten zur Laufzeit.
- Fehler, leere Texte, Warnungen, Wiederholungen und einen hängenden HTTP-Response-Body.
- Abweichendes Env-Verzeichnis, Ausführungsmodus und Vorrang der Prozessumgebung.
- Keine künstlichen Zugangsschlüssel in Paketdateien, Logs und vollständigen Build-Verzeichnissen, einschließlich SSR-Dateien.
- Paketarchiv ohne `docs/`: Die Dokumentation liegt nur auf GitHub, deshalb verwendet die README ausschließlich absolute Links.

Zum Test einer anderen Astro-Version (zum Beispiel Astro 6) können ausschließlich für den Testlauf Versionen vorgegeben werden. Dabei darf NPM fehlende Pakete aus der Registry nachladen:

```sh
RECHTSTEXTE_TEST_ASTRO_VERSION=7.4.2 \
RECHTSTEXTE_TEST_ADAPTER_VERSION=11.1.9 \
RECHTSTEXTE_TEST_CLOUDFLARE_VERSION=14.4.2 \
RECHTSTEXTE_TEST_WRANGLER_VERSION=4.176.2 \
RECHTSTEXTE_TEST_VITE_VERSION=8.3.5 \
fnm exec --using 22.23.4 npm run test:integration
```

Beispiel für Astro 6.0.0 (die Peer-Untergrenze):

```sh
RECHTSTEXTE_TEST_ASTRO_VERSION=6.0.0 \
RECHTSTEXTE_TEST_VITE_VERSION=7.3.1 \
RECHTSTEXTE_TEST_ADAPTER_VERSION=10.0.0 \
RECHTSTEXTE_TEST_CLOUDFLARE_VERSION=13.0.0 \
RECHTSTEXTE_TEST_WRANGLER_VERSION=4.176.2 \
npm run test:integration
```

Für die Cloudflare-Adapter 13 und 14 ist `RECHTSTEXTE_TEST_WRANGLER_VERSION` erforderlich, weil Wrangler nicht mehr im Root-Projekt installiert ist. Für andere `cf`-Versionen gibt es `RECHTSTEXTE_TEST_CF_VERSION`.

Vite muss zur Astro-Version passen (Astro 6: Vite 7, Astro 7: Vite 8), sonst scheitert die Installation an den Peer-Abhängigkeiten.

Ohne diese Variablen verwenden die Testprojekte die im Root-Projekt installierten Versionen und dessen Lockfile als Ausgangspunkt. Von den npm-Overrides übernehmen sie nur den für `undici`. Die Versionsvorgaben per Umgebungsvariable gelten nur für die Testprojekte und ändern die Paketabhängigkeiten nicht. Die Mindestversionsprüfung verwendet Node 22.23.4 und die oben angegebenen Astro-, Adapter-, Wrangler- und Vite-Versionen.

Alle API- und Adapterprüfungen verwenden künstliche Rechtstexte und lokale Server.

## Release

Erledigt für 0.1.0: Browserprüfung und Live-Abruf (Deutsch) im ersten echten Flokani-Projekt, MIT-Lizenz. Englisch und Social Media hängen von der Pflege im jeweiligen eRecht24-Projekt ab.

Eine veröffentlichte Version lässt sich auf npm nie wieder neu hochladen, auch nicht nach `unpublish`. Jede Korrektur braucht eine neue Version.

Die Veröffentlichung läuft über den Workflow `.github/workflows/release.yml` mit npm Trusted Publishing (OIDC). Es werden weder npm-Token noch Passkey-Bestätigungen benötigt.

1. CI auf `main` ist grün.
2. Version in `package.json` setzen; vor einer finalen Version im `CHANGELOG.md` das Datum eintragen. Per Pull Request nach `main` mergen.
3. `npm publish --dry-run --tag next` bzw. `--tag latest` prüfen: nur `dist/`, `components/`, README, LICENSE und `package.json`.
4. Tag `v<version>` auf `main` setzen und pushen, zum Beispiel `git tag v0.1.1 && git push origin v0.1.1`. Der Tag muss exakt zur Version in `package.json` passen. Tags `v*` lassen sich danach nicht mehr verschieben oder löschen. Alternativ lässt sich der Workflow ohne Tag unter Actions → Release → „Run workflow“ auf `main` starten, zum Beispiel für einen Wiederholungslauf.
5. Der Workflow prüft (Typen, Tests, Integrationstests) und wartet dann auf die Freigabe im GitHub-Environment `npm-publish`. Nach der Freigabe veröffentlicht er mit Provenance. Versionen mit Bindestrich (zum Beispiel `0.2.0-rc.0`) erhalten den Dist-Tag `next`, alle anderen `latest`.
6. Bei Vorabversionen in einem Kundenprojekt `npm i @flokani.digital/erecht24-astro@next` installieren, `astro build` und die Rechtstextseiten im Browser prüfen.
7. GitHub Release zum Tag anlegen.

Einrichtung (einmalig, erledigt für das Paket): auf npmjs.com unter Paket → Settings → Trusted Publisher: GitHub Actions, Organisation `Flokani-Digital`, Repository `erecht24-astro`, Workflow `release.yml`, Environment `npm-publish`, „Allow npm publish“ aktiv.

## Commits

Kurze Commit-Messages mit Gitmoji, zum Beispiel `🔑 Developer-Key eintragen`.
