import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { childEnvironment } from '../src/agent/env.ts';
import { chooseRoleEffort, chooseRoleModel } from '../src/agent/model.ts';
import { modelFamilyOf } from '../src/agent/rate-limit.ts';
import { parsePricing, priceFor } from '../src/costs/pricing.ts';
import { trackerDefaults } from '../src/tracker/registry.ts';
import { resolveConfig } from '../src/workflow/config.ts';
import { loadWorkflowFile } from '../src/workflow/loader.ts';

// #689, independent of the developer's test: derived from the issue text, not from the implementation.

const root = path.join(import.meta.dirname, '..');
const read = (rel: string): string => fs.readFileSync(path.join(root, rel), 'utf8');
const SDK = '@anthropic-ai/claude-agent-sdk';
type LockEntry = { version?: string; resolved?: string; integrity?: string; optional?: boolean };

describe('#689 lockfile (independent)', () => {
  const lock = JSON.parse(read('package-lock.json')) as { packages: Record<string, LockEntry & { optionalDependencies?: Record<string, string> }> };

  it('locks every platform package of the SDK at exactly 0.3.354 and leaves no 0.3.335 behind', () => {
    const sdkPackages = Object.entries(lock.packages).filter(([name]) => name.startsWith(`node_modules/${SDK}`));
    assert.ok(sdkPackages.length >= 2, 'the SDK and at least the linux-x64 package');
    for (const [name, entry] of sdkPackages) {
      assert.equal(entry.version, '0.3.354', name);
      assert.ok(!(entry.resolved ?? '').includes('0.3.335'), name);
    }
    assert.ok(sdkPackages.some(([name]) => name.endsWith('-linux-x64')));
    assert.ok(!read('package-lock.json').includes('"0.3.335"'));
  });

  it('declares the optional platform packages of the SDK at the same version', () => {
    const optional = lock.packages[`node_modules/${SDK}`]?.optionalDependencies ?? {};
    assert.ok(Object.keys(optional).length > 0);
    for (const [name, version] of Object.entries(optional)) assert.equal(version, '0.3.354', name);
  });
});

describe('#689 bundled binary knows the 5.6 models (independent)', () => {
  const binary = path.join(root, 'node_modules', `${SDK}-${process.platform}-${process.arch}`, 'claude');
  it('contains the ids and variables the docs rely on', { skip: !fs.existsSync(binary) }, () => {
    const data = fs.readFileSync(binary).toString('latin1');
    for (const needle of ['claude-opus-5-6', 'claude-sonnet-5-6', 'ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL', 'CLAUDE_CODE_AUTO_COMPACT_WINDOW'])
      assert.ok(data.includes(needle), needle);
  });
});

describe('#689 the way back to 5.5 reaches the session (independent)', () => {
  it('childEnvironment keeps ANTHROPIC_DEFAULT_OPUS_MODEL and ANTHROPIC_DEFAULT_SONNET_MODEL', () => {
    const env = childEnvironment(
      { ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-opus-5-5', ANTHROPIC_DEFAULT_SONNET_MODEL: 'claude-sonnet-5-5', GITHUB_TOKEN: 'x', CLAUDECODE: '1' },
      ['GITHUB_TOKEN'],
    );
    assert.equal(env.ANTHROPIC_DEFAULT_OPUS_MODEL, 'claude-opus-5-5');
    assert.equal(env.ANTHROPIC_DEFAULT_SONNET_MODEL, 'claude-sonnet-5-5');
    assert.equal(env.GITHUB_TOKEN, undefined);
    assert.equal(env.CLAUDECODE, undefined);
  });

  it('never sets CLAUDE_CODE_EXTRA_BODY in the source or in the shipped WORKFLOW.md', () => {
    const walk = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
    for (const file of walk(path.join(root, 'src'))) assert.ok(!read(path.relative(root, file)).includes('CLAUDE_CODE_EXTRA_BODY'), file);
    assert.ok(!read('WORKFLOW.md').includes('CLAUDE_CODE_EXTRA_BODY'));
  });
});

describe('#689 prices of 5.5 and 5.6 do not drift apart (independent)', () => {
  const table = parsePricing(read('model-costs.yml'), 'model-costs.yml');
  it('uses one price per family for 5.5 and 5.6, and keeps haiku and fable untouched', () => {
    for (const family of ['opus', 'sonnet']) {
      const a = priceFor(table, `claude-${family}-5-5`);
      const b = priceFor(table, `claude-${family}-5-6`);
      assert.deepEqual(a.price, b.price);
      assert.equal(modelFamilyOf(`claude-${family}-5-6`), family);
    }
    assert.equal(priceFor(table, 'claude-fable-5-2').price.input, 8);
    assert.equal(priceFor(table, 'claude-haiku-4-5').price.input, 1);
  });
  it('prices the cache write at 125 percent of the input (5.00 opus, 2.50 sonnet)', () => {
    assert.equal(priceFor(table, 'claude-opus-5-6').price.cacheWrite, 5);
    assert.equal(priceFor(table, 'claude-sonnet-5-6').price.cacheWrite, 2.5);
  });
});

describe('#689 no role starts on opus or sonnet without an effort, whatever the label (independent)', () => {
  it('holds for every role, Model: label and Complexity: label of the shipped WORKFLOW.md, with an empty environment', async () => {
    const file = path.join(root, 'WORKFLOW.md');
    const { definition } = await loadWorkflowFile(file);
    const config = resolveConfig(definition.config, {
      workflowPath: file,
      env: { GITHUB_PROJECT_NUMBER: '1', GITHUB_REPOSITORY: 'a/b', GITHUB_TOKEN: 't' },
      trackerDefaults,
    });
    const models = ['opus', 'sonnet', 'opus-5-6', 'sonnet-5-6', 'opus-5-5', 'sonnet-5-5', 'claude-opus-5-6'];
    let checked = 0;
    for (const role of config.roles ?? []) {
      for (const complexity of [null, 'S', 'M', 'L', 'XL']) {
        for (const model of [null, ...models]) {
          const labels = [...(complexity ? [`Complexity: ${complexity}`] : []), ...(model ? [`Model: ${model}`] : [])];
          const chosen = chooseRoleModel(labels, role, config.claude.model).model;
          const family = chosen === null ? null : modelFamilyOf(chosen);
          if (chosen !== null && family !== 'opus' && family !== 'sonnet') continue;
          checked++;
          assert.notEqual(chooseRoleEffort(labels, role, config.claude.effort).effort, null, `${role.name} ${JSON.stringify(labels)}`);
        }
      }
    }
    assert.ok(checked > 50);
  });
});
