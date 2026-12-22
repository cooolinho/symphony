// Unabhängiger Doku-Test zu #692: die drei Doku-Dateien nennen Routen, Fehlercodes,
// Log-Ereignisse und das Verhalten beim Entfernen und Pausieren.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const doc = (name: string): string => readFileSync(new URL(`../docs/${name}.md`, import.meta.url), 'utf8');

test('usage.md: routes, error codes, events', () => {
  const usage = doc('usage');
  for (const needle of [
    '/api/v1/settings/repositories',
    '/pause',
    '/resume',
    '/check',
    '/labels',
    'invalid_settings',
    'repository_not_found',
    'repository_no_access',
    'tracker_error',
    'stopping',
    'repository_added',
    'repository_removed',
    'repository_paused',
    'repository_resumed',
    'repository_hold',
  ]) {
    assert.ok(usage.includes(needle), `usage.md misses ${needle}`);
  }
});

test('configuration.md: log events, hold and control permission', () => {
  const cfg = doc('configuration');
  for (const needle of [
    'settings/repositories',
    'repository_added',
    'repository_removed',
    'repository_paused',
    'repository_resumed',
    'repository_hold',
    'allow_remote_control',
  ]) {
    assert.ok(cfg.includes(needle), `configuration.md misses ${needle}`);
  }
});

test('conformance.md mentions the repositories routes', () => {
  assert.ok(doc('conformance').includes('settings/repositories'));
});
