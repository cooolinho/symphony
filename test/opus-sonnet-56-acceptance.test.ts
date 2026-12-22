import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { Options, Query, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { ClaudeAgentRunner, type QueryFn } from '../src/agent/claude.ts';
import { chooseModel, chooseRoleEffort, chooseRoleModel, effectiveCompactWindow, modelForLabelValue, sessionClaudeConfig } from '../src/agent/model.ts';
import { explorerModelFor } from '../src/agent/model-name.ts';
import { modelFamilyOf } from '../src/agent/rate-limit.ts';
import { contextWindowFor, estimateCost, parsePricing, priceFor } from '../src/costs/pricing.ts';
import { Logger } from '../src/log.ts';
import { trackerDefaults } from '../src/tracker/registry.ts';
import { AsyncQueue } from '../src/util/async.ts';
import { resolveConfig } from '../src/workflow/config.ts';
import { loadWorkflowFile } from '../src/workflow/loader.ts';
import { makeIssue } from './helpers.ts';

// #689: acceptance tests for the Agent SDK 0.3.354 upgrade (opus/sonnet 5.6). They read the shipped files.

const root = new URL('../', import.meta.url);
const text = (rel: string): string => fs.readFileSync(new URL(rel, root), 'utf8');
const json = <T>(rel: string): T => JSON.parse(text(rel)) as T;
const SDK = '@anthropic-ai/claude-agent-sdk';
const shipped = path.join(import.meta.dirname, '..', 'WORKFLOW.md');

describe('#689 SDK pin 0.3.354', () => {
  it('pins exactly 0.3.354 in package.json', () => {
    assert.equal(json<{ dependencies: Record<string, string> }>('package.json').dependencies[SDK], '0.3.354');
  });

  it('locks the root, the SDK and its linux-x64 package at 0.3.354 with resolved url and integrity', () => {
    const lock = json<{ packages: Record<string, { version?: string; resolved?: string; integrity?: string; dependencies?: Record<string, string> }> }>('package-lock.json');
    assert.equal(lock.packages['']?.dependencies?.[SDK], '0.3.354');
    for (const name of [SDK, `${SDK}-linux-x64`]) {
      const entry = lock.packages[`node_modules/${name}`];
      assert.equal(entry?.version, '0.3.354', name);
      assert.match(entry?.resolved ?? '', /-0\.3\.354\.tgz$/, name);
      assert.match(entry?.integrity ?? '', /^sha512-/, name);
    }
  });

  it('has the installed SDK report claudeCodeVersion 2.1.354', { skip: !fs.existsSync(new URL(`node_modules/${SDK}/package.json`, root)) }, () => {
    const pkg = json<{ version: string; claudeCodeVersion: string }>(`node_modules/${SDK}/package.json`);
    assert.equal(pkg.version, '0.3.354');
    assert.equal(pkg.claudeCodeVersion, '2.1.354');
  });
});

describe('#689 prices and context windows of the shipped model-costs.yml', () => {
  const table = parsePricing(text('model-costs.yml'), 'model-costs.yml');
  const cases: Array<[string, string, number, number, number]> = [
    ['claude-opus-5-6', 'opus', 4, 20, 0.2],
    ['claude-opus-5-5', 'opus', 4, 20, 0.2],
    ['claude-sonnet-5-6', 'sonnet', 2, 10, 0.1],
    ['claude-sonnet-5-5', 'sonnet', 2, 10, 0.1],
  ];
  for (const [id, key, input, output, cacheRead] of cases) {
    for (const variant of [id, `${id}[1m]`]) {
      it(`prices ${variant} as ${key}: ${input}/${output}, cache read ${cacheRead}, 1M context`, () => {
        const { price, key: found } = priceFor(table, variant);
        assert.equal(found, key);
        assert.deepEqual([price.input, price.output, price.cacheRead], [input, output, cacheRead]);
        assert.equal(contextWindowFor(table, variant), 1_000_000);
      });
    }
  }

  it('estimates one million input tokens as 4 USD on opus 5.6 and 2 USD on sonnet 5.6', () => {
    const usage = { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
    assert.equal(estimateCost(table, { 'claude-opus-5-6': usage }), 4);
    assert.equal(estimateCost(table, { 'claude-sonnet-5-6': usage }), 2);
  });

  it('names 5.6 in the file header', () => {
    const header = text('model-costs.yml').split('\n').filter((l) => l.startsWith('#')).join('\n');
    assert.match(header, /5\.6/);
  });
});

describe('#689 model family, explorer and labels', () => {
  it('assigns the 5.6 ids to opus and sonnet, so a model hold applies', () => {
    assert.equal(modelFamilyOf('claude-opus-5-6'), 'opus');
    assert.equal(modelFamilyOf('claude-opus-5-6[1m]'), 'opus');
    assert.equal(modelFamilyOf('claude-sonnet-5-6'), 'sonnet');
    assert.equal(modelFamilyOf('claude-sonnet-5-6[1m]'), 'sonnet');
  });

  it('chooses the explorer below the session model as before', () => {
    assert.equal(explorerModelFor('claude-opus-5-6'), explorerModelFor('claude-opus-5-5'));
    assert.equal(explorerModelFor('claude-sonnet-5-6'), explorerModelFor('claude-sonnet-5-5'));
    assert.equal(explorerModelFor('claude-opus-5-6'), 'sonnet');
    assert.equal(explorerModelFor('claude-sonnet-5-6'), 'haiku');
  });

  it('turns the version labels into the full ids', () => {
    assert.equal(modelForLabelValue('opus-5-6'), 'claude-opus-5-6');
    assert.equal(modelForLabelValue('sonnet-5-6'), 'claude-sonnet-5-6');
    assert.equal(modelForLabelValue('opus-5-5'), 'claude-opus-5-5');
    assert.equal(modelForLabelValue('sonnet-5-5'), 'claude-sonnet-5-5');
    const choice = chooseModel(['Model: sonnet-5-6'], 'opus');
    assert.deepEqual([choice.model, choice.source], ['claude-sonnet-5-6', 'label']);
    assert.equal(chooseModel(['Model: opus'], 'sonnet').model, 'opus');
  });
});

describe('#689 effort of every role on opus or sonnet (shipped WORKFLOW.md)', () => {
  const baseEnv = { GITHUB_PROJECT_NUMBER: '1', GITHUB_REPOSITORY: 'acme/app', GITHUB_TOKEN: 't' };
  // The environment is always an own object: CLAUDE_EFFORT in the agent's shell is the session's, not a .env value.
  const load = async (env: Record<string, string>) => {
    const { definition } = await loadWorkflowFile(shipped);
    return resolveConfig(definition.config, { workflowPath: shipped, env: { ...baseEnv, ...env }, trackerDefaults });
  };
  const labelSets = [[], ['Complexity: M'], ['Complexity: L'], ['Complexity: XL'], ['Model: opus'], ['Model: sonnet'], ['Model: opus-5-5'], ['Model: sonnet-5-6']];

  for (const claudeModel of [undefined, 'sonnet', 'opus']) {
    it(`gives every role on opus, sonnet or the Claude Code default an effort without CLAUDE_EFFORT (CLAUDE_MODEL ${claudeModel ?? 'unset'})`, async () => {
      const config = await load(claudeModel ? { CLAUDE_MODEL: claudeModel } : {});
      assert.ok((config.roles ?? []).length > 5);
      for (const role of config.roles ?? []) {
        for (const labels of labelSets) {
          const model = chooseRoleModel(labels, role, config.claude.model).model;
          const family = modelFamilyOf(model);
          if (model !== null && family !== 'opus' && family !== 'sonnet') continue;
          const effort = chooseRoleEffort(labels, role, config.claude.effort).effort;
          assert.notEqual(effort, null, `${role.name} with ${JSON.stringify(labels)} (${model ?? 'default'}) starts without an effort`);
        }
      }
    });
  }

  it('fixes the efforts: developer and brain-gardener medium, auditor and autopilot high', async () => {
    const config = await load({ CLAUDE_MODEL: 'sonnet' });
    const effortOf = (name: string, labels: string[] = []) => {
      const role = config.roles?.find((r) => r.name === name);
      assert.ok(role, name);
      return chooseRoleEffort(labels, role, config.claude.effort).effort;
    };
    assert.equal(config.claude.effort, 'medium');
    assert.equal(effortOf('developer'), 'medium');
    assert.equal(effortOf('brain-gardener'), 'medium');
    assert.equal(effortOf('auditor'), 'high');
    assert.equal(effortOf('autopilot'), 'high');
    assert.equal(effortOf('architect'), 'high');
    assert.equal(effortOf('reviewer', ['Effort: low']), 'high');
    assert.equal(effortOf('issue-analyst'), 'medium');
    assert.equal(effortOf('test-engineer'), 'high');
  });

  it('lets CLAUDE_EFFORT and an Effort: label override the fixed value', async () => {
    const config = await load({ CLAUDE_EFFORT: 'xhigh' });
    const developer = config.roles?.find((r) => r.name === 'developer');
    assert.ok(developer);
    assert.equal(chooseRoleEffort([], developer, config.claude.effort).effort, 'xhigh');
    const plain = await load({});
    assert.equal(chooseRoleEffort(['Effort: low'], developer, plain.claude.effort).effort, 'low');
    assert.equal((await load({ CLAUDE_EFFORT: '' })).claude.effort, 'medium');
  });
});

describe('#689 session start passes effort and auto-compact', () => {
  function fakeQuery() {
    let captured: Options | undefined;
    const fn: QueryFn = ({ prompt, options }) => {
      captured = options;
      const out = new AsyncQueue<SDKMessage>();
      void (async () => {
        for await (const _ of prompt as AsyncIterable<SDKUserMessage>) void _;
        out.close();
      })();
      const iterator = out[Symbol.asyncIterator]();
      return {
        next: () => iterator.next(),
        return: async () => ({ value: undefined, done: true }),
        throw: async (error: unknown) => {
          throw error;
        },
        [Symbol.asyncIterator]() {
          return this;
        },
        initializationResult: async () => ({}),
        mcpServerStatus: async () => [],
        interrupt: async () => undefined,
        close: () => out.close(),
      } as unknown as Query;
    };
    return { fn, options: () => captured as Options };
  }

  async function started(roleName: string, labels: string[]) {
    const { definition } = await loadWorkflowFile(shipped);
    const config = resolveConfig(definition.config, {
      workflowPath: shipped,
      env: { GITHUB_PROJECT_NUMBER: '1', GITHUB_REPOSITORY: 'acme/app', GITHUB_TOKEN: 't' },
      trackerDefaults,
    });
    const role = config.roles?.find((r) => r.name === roleName);
    assert.ok(role, roleName);
    const model = chooseRoleModel(labels, role, config.claude.model).model;
    const effort = chooseRoleEffort(labels, role, config.claude.effort).effort;
    const claude = sessionClaudeConfig(config.claude, model, effort, role.claude);
    const issue = makeIssue({ id: 'a' });
    const fake = fakeQuery();
    const session = await new ClaudeAgentRunner({ query: fake.fn }).startSession({
      cwd: '/tmp',
      issue,
      config: claude,
      tools: [],
      toolContext: () => ({ issue }),
      env: { PATH: '/usr/bin' },
      logger: Logger.silent(),
      signal: new AbortController().signal,
      onEvent: () => undefined,
      transcriptPath: null,
    });
    await session.stop();
    return { options: fake.options(), config, role };
  }

  it('hands medium to the developer on opus (complexity L) and to the brain-gardener', async () => {
    const dev = await started('developer', ['Complexity: L']);
    assert.equal(dev.options.model, 'opus');
    assert.equal(dev.options.effort, 'medium');
    const gardener = await started('brain-gardener', []);
    assert.equal(gardener.options.model, 'opus');
    assert.equal(gardener.options.effort, 'medium');
  });

  it('passes the 400000 auto-compact window of the architect to the session', async () => {
    const { options, config, role } = await started('architect', ['Complexity: M']);
    assert.equal(options.model, 'opus');
    assert.equal(effectiveCompactWindow(config.claude, role.claude), 400_000);
    assert.equal(options.env?.CLAUDE_CODE_AUTO_COMPACT_WINDOW, '400000');
  });
});

describe('#689 documentation and changelog', () => {
  it('docs/agent-claude.md names the pin, the way back to 5.5 and the traps', () => {
    const doc = text('docs/agent-claude.md');
    for (const needle of ['0.3.354', '2.1.354', 'Model: opus-5-5', 'Model: sonnet-5-5', 'ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL', 'CLAUDE_CODE_EXTRA_BODY', '_pending_', 'claude-opus-5-6', 'claude-sonnet-5-6'])
      assert.ok(doc.includes(needle), `${needle} missing`);
    assert.ok(doc.includes('[2.1.354](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md#21354)'));
    assert.ok(!/CHANGELOG\.md#2121/.test(doc));
  });

  it('docs/concepts/subagents.md names the new pin', () => {
    assert.ok(text('docs/concepts/subagents.md').includes('**0.3.354**'));
  });

  it('CHANGELOG.md has an entry for #689 with 0.3.354', () => {
    const entry = text('CHANGELOG.md').split('\n').find((line) => line.includes('#689'));
    assert.ok(entry, 'no CHANGELOG.md line mentions #689');
    assert.match(entry, /0\.3\.354/);
  });
});
