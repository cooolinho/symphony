# Changelog

All notable changes to this project are documented in this file. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Changed
- **Breaking:** `checks/laravel.sh` ohne `--full` (Eingangsprüfung für „Testing“ und „Agent review“) ist jetzt eine Schnellprüfung: Style, statische Analyse und nur die neuen und geänderten Testdateien der Suites aus `phpunit.xml`, je ein Aufruf `php artisan test <Datei>`. Die volle Suite und das Composer-Skript `test` laufen nur noch mit `--full`, also einmal in `ci` vor „In review“. Eine eigene `WORKFLOW.md`, die `checks/laravel.sh` vor „In review“ aufruft, braucht dort `--full`. Die Ausgabe und die neue Step-Zeile `test selection` nennen Anzahl und Weg der Auswahl; geänderte globale Dateien (`composer.lock`, `phpunit.xml`, `tests/TestCase.php`, `tests/Pest.php`) stehen als Hinweis dabei (#705)
- **Breaking:** `SYMPHONY_TEST_PARALLEL` wirkt nicht mehr in `checks/laravel.sh`, sondern ist nur noch eine Prozesszahl für das eigene `.symphony/checks/quick.sh` (#705)
- **Breaking:** Die Schnellprüfung läuft nacheinander (Sperre `quick`, braucht `flock`) nach `SYMPHONY_CHECK_LOCK_SCOPE` und `SYMPHONY_CHECK_LOCK_WAIT_S`; mit `host-all` wartet sie auch auf `ci` und `prod-smoke`. Bleibt die Sperre belegt, endet sie mit Exit 75, ohne etwas zu starten (#705)
- `php -l` und Pint vergleichen mit `SYMPHONY_BASE_BRANCH`, sonst `origin/HEAD` (bisher immer `origin/HEAD`); ein gescheiterter Vergleich ist Exit 2, auch mit `--full` (#705)
- `developer` und `test-engineer` führen gezielte Tests aus statt der vollen Suite in einem 20-Minuten-Aufruf (#705)

### Added
- `.symphony/checks/quick.sh`: eigene Testauswahl eines Repositorys für die Schnellprüfung, gelesen aus dem Basis-Branch; nötig, wenn Tests nicht über `php artisan test <Datei>` laufen oder außerhalb der Suites von `phpunit.xml` liegen (#705)

### Fixed
- `checks/laravel.sh`: `SYMPHONY_CI_PARALLEL` (`--full`) wirkt jetzt auch mit einem Composer-Skript `test`, das auf `@php artisan test` endet (auch Laravels Standardskript mit `config:clear` davor; dann führt die Prüfung die Schritte selbst aus). Bisher meldete sie `tests in N parallel processes`, ohne die Argumente zu übergeben. Andere Skripte laufen unverändert, die Ausgabe nennt den Grund und keine Prozesszahl (#704)

## [1.12.0] - 2026-12-22

### Changed
- `DELETE /api/v1/settings/repositories` („Auf .env zurücksetzen“) setzt jetzt alles auf `GITHUB_REPOSITORY` zurück: Reihenfolge, hinzugefügte, entfernte und pausierte Repositories; Agenten eines dabei wegfallenden Repositorys laufen zu Ende. `POST` auf diese Route fügt jetzt ein Repository hinzu (bisher `405`). Jede Zeile von `repository_order` hat das Feld `check` (#692)
- Agent SDK 0.3.354 (Claude Code 2.1.354, #689): `opus` und `sonnet` laufen auf Opus 5.6 und Sonnet 5.6; der Rückweg auf 5.5 geht über `Model: opus-5-5` / `Model: sonnet-5-5`. Der Effort ist festgeschrieben, weil Claude Code 5.6 sonst bei `medium` startet: Standard `${CLAUDE_EFFORT:-medium}` (der Wert, mit dem `developer` und `brain-gardener` unter 5.5 liefen), `brain-gardener` `medium`, `auditor` und `autopilot` `high`. `model-costs.yml`: Cache Read von Sonnet 0.10 statt 0.20.

### Added
- Block „Repositories“ der Tasks-Seite verwaltet die Repositories (#693): immer sichtbar, je Zeile Rang, Name, Quelle („aus .env“ / „im Dashboard hinzugefügt“), „pausiert“ und Prüfstatus mit Hinweisen, dazu Prüfen, Pausieren/Fortsetzen und Entfernen (mit Rückfrage, beim letzten Repository gesperrt); Formular „Repository hinzufügen“ mit Prüfen, Hinzufügen und „Fehlende Labels anlegen“; „Auf .env zurücksetzen“ nur nach einer Änderung und mit Rückfrage, wenn Repositories wegfallen oder Pausen enden. Ohne Steuerrechte nur die Liste, ohne `GITHUB_REPOSITORY` ein Hinweissatz
- Repositories zur Laufzeit verwalten (#692): `POST /api/v1/settings/repositories` mit `{ "name": "owner/name" }` fügt ein Repository nach einer Einrichtungsprüfung (Zugriff, Board, Labels) hinzu, ohne Zugriff `422 repository_no_access`; `DELETE …/<owner>/<name>` entfernt es, `POST …/<owner>/<name>/pause`, `/resume`, `/check` und `/labels` pausieren, setzen fort, prüfen und legen fehlende Standard-Labels an. Alle Routen hinter dem Guard der Steuer-Routen; Fehlercodes `400 invalid_settings`, `404 repository_not_found`, `502 tracker_error`, `409 stopping`. Ein entferntes Repository läuft aus: laufende Agenten laufen zu Ende, nichts Neues startet. Neue Einträge `repository_added`, `repository_removed`, `repository_paused`, `repository_resumed` im Repository-Log, dazu je eine Info-Logzeile
- `/concept` rendert HTML-Mockups als PNG und bettet sie in Epics und Issues ein: Das neue Tool `publish_mockup_images` (nur für Rollen mit `publishes_mockups`, ausgeliefert für `analyst`; einschalten mit `SYMPHONY_MOCKUPS_ENABLED=true`) rendert jede HTML-Datei ohne gleichnamiges Bild daneben mit Headless-Chromium (1440 px breit, ganze Seite, offline: nur Dateien des Konzeptordners, keine Symphony-Umgebung im Renderer) und committet `<name>.png` neben der HTML-Datei über die GitHub-API auf `symphony/concept-images-<Issue>` mit einem Pull Request in den Basis-Branch. Die Issues verlinken das Bild per Commit-SHA; ein zweiter Aufruf mit unveränderten Quellen committet nichts. Plan und Bericht markieren gerenderte Bilder („gerendert aus `<datei>.html`“), ein nicht renderbares Mockup steht mit Grund im Bericht. Grenzen: `tracker.provider.mockups.max_files`, `timeout_ms`, `budget_ms` (#685)
- Effektive Repository-Liste (#690): Aus `GITHUB_REPOSITORY` und dem im Runtime-State gespeicherten Zustand (`repositories_added`, `repositories_removed`, `repositories_paused`, `repository_order`, dazu `repositories_env` für die Übernahme) entsteht eine Liste, die Adapter-Scope, Tick, Dispatch-Plan, `forceStart`, `--dry-run`, das Brain und den Watchdog bestimmt. Issues eines pausierten Repositories warten mit dem neuen Grund `repository_hold` (Tasks-Seite: „Repository pausiert“, kein Jetzt starten), `POST /api/v1/<identifier>/force` antwortet dann `409 repository_held`. `repository_order` in `/api/v1/state` hat `customized` und je Repository `paused` und `source`; `health.repositories` nennt die effektiven Namen. Nach einer Änderung von `GITHUB_REPOSITORY` wird der ganze Repository-Block übernommen, auch bei nur einem Repository. Ein leeres `GITHUB_REPOSITORY` bedient weiter das ganze Board.
- `/concept` schreibt in jedes Epic und Sub-Issue eine Zeile `Labels: …` mit allen gewählten Labels, auch den im Repository fehlenden. Symphony liest sie im Tick und hängt fehlende Labels an das Issue, sobald das Repository sie hat (ohne sie anzulegen oder zu entfernen); ein von Hand entferntes Label kommt nicht zurück. Fehlende Labels stehen als Hinweis auf Karte und Issue-Seite, `missing_labels` in der API, und jedes nachgezogene Label als `label_synced` in Timeline und Repository-Log. Vor dem ersten Start werden die Labels der Zeile nachgezogen, sodass `Model:`- und `Effort:`-Labels schon für den ersten Lauf gelten; schlägt das Nachziehen fehl, wartet der erste Start bis zu drei Ticks (#684)
- Dauer-Prognose für freigegebene und laufende Issues: Aus den Durchlaufzeiten abgeschlossener Issues der letzten 90 Tage (Median, Spanne P25–P75; Fallback Complexity+Typ → Complexity → alle, je mindestens 5 Issues) schätzt Symphony, wann ein Issue in einer aktiven Spalte fertig ist und wann alles Offene fertig ist, mit Slots, Dispatch-Reihenfolge und offenen Blockern. Wartezeiten auf Menschen (Blocked, In review, Pause) zählen nicht. Anzeige auf den Karten der Tasks-Seite, auf der Issue-Seite (Prognose und Grundlage) und in der Übersicht; die API liefert `duration_forecast` in `GET /api/v1/state` und `GET /api/v1/<identifier>`. `stage_result` schreibt jetzt `type`, neue Log-Zeilen `missing_result` und `auto_merge` (#682)
- Der Chip „N Repositories“ im Kopf der Übersicht (ab fünf Repositories) öffnet einen Dialog mit Rang, GitHub-Link und Zahl der offenen Issues je Repository; `repository_order.repositories[]` in `/api/v1/state` hat dazu das Feld `open_issues` (#681)

## [1.11.0] - 2026-12-15

### Added
- Issue-Befehl `/staging` mit der Rolle `stager` (nur lesend): schreibt eine Übersicht über alles, was in `SYMPHONY_BASE_BRANCH` liegt und noch nicht auf Staging ist. Das neue Tool `publish_staging` öffnet einen Pull Request aus einem Schnappschuss (`symphony/staging-<Issue>`) in den Staging-Branch und merged ihn mit Merge-Commit, sobald alle Checks grün sind; ohne einen Check, der wirklich gelaufen ist (keine oder nur übersprungene), wird nicht gemergt. Einschalten mit `SYMPHONY_STAGING_ENABLED=true` (Branch: `SYMPHONY_STAGING_BRANCH`, Standard `staging`). Ein Repository macht mit, indem es den Branch hat
- Reihenfolge der Repositories festlegen: Auf `/tasks` zeigt der Block „Repositories“ (ab zwei Repositories) den Rang jedes Repositorys mit ↑, ↓, „Nach oben“ und „Auf .env zurücksetzen“; die API hat `PUT`/`DELETE /api/v1/settings/repositories`, `GET /api/v1/state` liefert `repository_order`. Die Reihenfolge übersteht einen Neustart (`repository_order` in der Runtime-State-Datei) und eine Änderung von `GITHUB_REPOSITORY`; jede Änderung schreibt `repository_order_changed` ins Repository-Log. Unter „Als Nächstes“ steht, wonach sortiert wird (#675)

### Changed
- `/release` in Repositories mit Staging-Branch (nur mit `SYMPHONY_STAGING_ENABLED=true`): bereitet das Release aus dem Staging-Branch nur vor. Symphony prüft, dass `release/vX.Y.Z` außer dem Versions-Bump nichts enthält, was nicht auf Staging war, und übergibt das Issue in `In review` (`release.review_state`); ein Mensch merged und setzt den Tag. Ohne den Branch ändert sich nichts
- Dispatch-Reihenfolge mit mehreren Repositories: Die Reihenfolge in `GITHUB_REPOSITORY` ist ein Rang nach der Spalte (nur `column_first`) und vor Priorität und Alter; Issues des ersten Repositorys bekommen freie Slots zuerst. Fortsetzungen und fällige Retries bleiben vor neuen Issues; mit einem Repository ändert sich nichts (#675)

## [1.10.1] - 2026-12-03

### Changed
- Agent SDK auf 0.3.335 (Claude Code 2.1.335) angehoben: der Alias `fable` läuft auf Claude Fable 5.2. `model-costs.yml` hat eigene Preise für Fable 5.2 (8/40), 5.1 (10/50) und 5 (10/50, Cache Read 1.00), alle mit 1M Context. Zurück auf 5.1 per Label `Model: fable-5-1`, Rolle `claude: { model: fable-5-1 }` oder `ANTHROPIC_DEFAULT_FABLE_MODEL=claude-fable-5-1`. gitflow: Symphonys Releases dürfen über `/release` laufen, der Deploy bleibt beim Maintainer (#668)
- Test `test/fable-52-acceptance.test.ts` sucht den #668-Eintrag im ganzen `CHANGELOG.md` statt nur unter `[Unreleased]`; ein Wächtertest verhindert neue an `[Unreleased]` gebundene Changelog-Tests, damit Release-Bumps `npm run check` nicht mehr brechen (#672)

## [1.10.0] - 2026-12-02

### Changed
- `max_sub_issues` darf jetzt bis 500 gehen (vorher 100), z. B. `SYMPHONY_ANALYST_MAX_SUB_ISSUES=150`: das Limit zählt den ganzen Baum aus Epics und Sub-Issues. GitHubs Grenze von 100 Sub-Issues je Issue prüft `create_sub_issue` selbst
- Dashboard: Die Übersicht ist ein Masonry-Raster in voller Breite. Der Abschnitt „Running“ mit Agent-Karten entfällt; ein laufendes Issue erscheint nur noch als Zeile in „Teams live“ mit „Modell · Phase“. Alerts liegen hinter der Glocke im Header (Badge, Alerts-Modal, „Zuletzt erledigt“, auf allen Seiten) statt in einer Alerts-Karte. Das Context-Budget zeigt eine Limit-Prognose, „Brain-Zugriffe“ die 8 jüngsten Einträge („8 von N“) mit Link auf die Brain-Seite (Konzept #612; #652, #653, #658, #659, #660, #661, #662, #663)

## [1.8.0] - 2026-11-24

### Added
- Dashboard: Link zum Board im Header (Chip „Board ↗“, `tracker.board` in `/api/v1/state`) (#607, closes #604)
- Context-Budget-Panel: Verlaufsgraph „Auslastung 5-h-Fenster“ mit Prognose, Pausen und Umschalter Fenster / 24 h / 7 Tage; neuer Endpunkt `GET /api/v1/budget/five-hour` (#608, closes #605)
