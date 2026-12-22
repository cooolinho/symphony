import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it } from 'node:test';
import { parse } from 'yaml';
import { chooseModel, modelForLabelValue } from '../src/agent/model.ts';
import { modelFamilyOf } from '../src/agent/rate-limit.ts';
import { parsePricing, priceFor } from '../src/costs/pricing.ts';

// #668: acceptance tests derived from the issue, independent of the developer's tests. They read the shipped files.

const root = new URL('../', import.meta.url);
const text = (rel: string): string => fs.readFileSync(new URL(rel, root), 'utf8');
const json = <T>(rel: string): T => JSON.parse(text(rel)) as T;

const SDK = '@anthropic-ai/claude-agent-sdk';

describe('#668 SDK pin (at least 0.3.335; #689 raised it)', () => {
  const patch = (v: string | undefined): number => Number((v ?? '').split('.')[2]);
  const pin = json<{ dependencies: Record<string, string> }>('package.json').dependencies[SDK] ?? '';

  it('pins exactly 0.3.x, at least 0.3.335, in package.json', () => {
    assert.match(pin, /^0\.3\.\d+$/);
    assert.ok(patch(pin) >= 335);
  });

  it('locks the SDK and its linux-x64 package at the pin with resolved url and integrity', () => {
    const lock = json<{ packages: Record<string, { version?: string; resolved?: string; integrity?: string; dependencies?: Record<string, string> }> }>('package-lock.json');
    assert.equal(lock.packages['']?.dependencies?.[SDK], pin);
    for (const name of [SDK, `${SDK}-linux-x64`]) {
      const entry = lock.packages[`node_modules/${name}`];
      assert.equal(entry?.version, pin, name);
      assert.ok((entry?.resolved ?? '').endsWith(`-${pin}.tgz`), name);
      assert.match(entry?.integrity ?? '', /^sha512-/, name);
    }
  });

  it('has the installed SDK report a Claude Code of at least 2.1.335', { skip: !fs.existsSync(new URL(`node_modules/${SDK}/package.json`, root)) }, () => {
    const pkg = json<{ version: string; claudeCodeVersion: string }>(`node_modules/${SDK}/package.json`);
    assert.equal(pkg.version, pin);
    assert.ok(patch(pkg.claudeCodeVersion) >= 335);
  });
});

describe('#668 shipped model-costs.yml (raw YAML)', () => {
  const raw = parse(text('model-costs.yml')) as Record<string, Record<string, number>>;
  const expected: Array<[string, number, number, number]> = [
    ['fable', 8, 40, 0.2],
    ['claude-fable-5-2', 8, 40, 0.2],
    ['claude-fable-5-1', 10, 50, 0.25],
    ['claude-fable-5', 10, 50, 1],
  ];
  for (const [key, input, output, cacheRead] of expected) {
    it(`has an own entry ${key}: ${input}/${output}/${cacheRead}, 1M context`, () => {
      assert.deepEqual(
        { input: raw[key]?.input, output: raw[key]?.output, cache_read: raw[key]?.cache_read, context_window: raw[key]?.context_window },
        { input, output, cache_read: cacheRead, context_window: 1_000_000 },
      );
    });
  }

  it('prices ids with a [1m] suffix and dated ids by the right fable version', () => {
    const table = parsePricing(text('model-costs.yml'), 'model-costs.yml');
    assert.equal(priceFor(table, 'claude-fable-5-2[1m]').price.output, 40);
    assert.equal(priceFor(table, 'claude-fable-5-1[1m]').price.output, 50);
    assert.equal(priceFor(table, 'fable').price.input, 8);
  });

  it('explains the per-version keys in the file header', () => {
    const header = text('model-costs.yml').split('\n').filter((l) => l.startsWith('#')).join('\n');
    assert.match(header, /claude-fable-5\b/);
    assert.doesNotMatch(header, /fable is inferred/);
  });
});

describe('#668 fable family and version labels', () => {
  it('assigns claude-fable-5-2 (also with [1m]) and claude-fable-5-1 to the family fable, so a fable hold applies', () => {
    assert.equal(modelFamilyOf('claude-fable-5-2'), 'fable');
    assert.equal(modelFamilyOf('claude-fable-5-2[1m]'), 'fable');
    assert.equal(modelFamilyOf('claude-fable-5-1'), 'fable');
    assert.equal(modelFamilyOf('fable'), 'fable');
    assert.notEqual(modelFamilyOf('claude-opus-5-5'), 'fable');
  });

  it('turns the label "Model: fable-5-1" into claude-fable-5-1, and that model belongs to fable', () => {
    assert.equal(modelForLabelValue('fable-5-1'), 'claude-fable-5-1');
    const choice = chooseModel(['Model: fable-5-1'], 'fable');
    assert.equal(choice.model, 'claude-fable-5-1');
    assert.equal(choice.source, 'label');
    assert.equal(choice.warning, null);
    assert.equal(modelFamilyOf(choice.model), 'fable');
  });

  it('keeps the plain fable alias and the 5.2 label working', () => {
    assert.equal(chooseModel(['Model: fable'], 'opus').model, 'fable');
    assert.equal(chooseModel(['Model: fable-5-2'], 'opus').model, 'claude-fable-5-2');
  });
});

describe('#668 documentation', () => {
  it('docs/agent-claude.md names 2.1.335, the way back to 5.1, ANTHROPIC_DEFAULT_FABLE_MODEL and pending live checks', () => {
    const doc = text('docs/agent-claude.md');
    assert.ok(doc.includes('0.3.335'));
    assert.ok(doc.includes('2.1.335'));
    assert.ok(!doc.includes('pins 0.3.318'));
    assert.match(doc, /claude-fable-5-2/);
    assert.match(doc, /Model: fable-5-1/);
    assert.match(doc, /model: fable-5-1/);
    assert.match(doc, /ANTHROPIC_DEFAULT_FABLE_MODEL/);
    assert.match(doc, /childEnvironment\(\)/);
    assert.match(doc, /_pending_/);
    for (const v of ['2.1.321', '2.1.323', '2.1.328', '2.1.332', '2.1.333']) assert.ok(doc.includes(v), `${v} missing`);
  });

  it('docs/agent-claude.md links each Claude Code changelog entry as a full URL with the heading anchor (21xxx, not 2121xxx)', () => {
    const doc = text('docs/agent-claude.md');
    const base = 'https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md';
    const links = [...doc.matchAll(/\[(2\.1\.3\d\d)\]\((https:\/\/github\.com\/anthropics\/claude-code\/blob\/main\/CHANGELOG\.md)#(\d+)\)/g)];
    assert.ok(links.length >= 10, `only ${links.length} changelog links`);
    for (const [, version, url, anchor] of links) {
      assert.equal(url, base);
      assert.equal(anchor, version?.replaceAll('.', ''), `anchor of ${version}`);
    }
    for (const v of ['2.1.321', '2.1.323', '2.1.328', '2.1.330', '2.1.332', '2.1.333', '2.1.334', '2.1.335'])
      assert.ok(links.some((l) => l[1] === v), `${v} not linked`);
    assert.ok(!/CHANGELOG\.md#2121/.test(doc), 'doubled anchor prefix 2121');
  });

  it('docs/gitflow.md lets /release issues run Symphony releases but keeps the deploy with the maintainer', () => {
    const doc = text('docs/gitflow.md');
    assert.ok(!doc.includes("Symphony's own releases stay manual"));
    assert.match(doc, /\/release/);
    assert.match(doc, /steps 1, 3 and 4/);
    assert.match(doc, /deploy \(step 5\) stays with the maintainer/);
  });

  // Searches the whole log, not only [Unreleased]: a release moves the entry into its version section, and a test bound
  // to [Unreleased] fails every release bump (#669).
  it('CHANGELOG.md has an entry for #668', () => {
    const entry = text('CHANGELOG.md').split('\n').find((line) => line.includes('#668'));
    assert.ok(entry, 'no CHANGELOG.md line mentions #668');
    assert.match(entry, /0\.3\.335/);
  });
});
