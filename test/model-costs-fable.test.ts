import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { contextWindowFor, emptyUsage, estimateCost, parsePricing, priceFor } from '../src/costs/pricing.ts';

const root = path.resolve(import.meta.dirname, '..');
const table = parsePricing(fs.readFileSync(path.join(root, 'model-costs.yml'), 'utf8'), 'model-costs.yml');

const EXPECTED: Array<[string, number, number, number]> = [
  ['fable', 8, 40, 0.2],
  ['claude-fable-5-2', 8, 40, 0.2],
  ['claude-fable-5-1', 10, 50, 0.25],
  ['claude-fable-5', 10, 50, 1],
];

describe('shipped model-costs.yml: Fable versions (#668)', () => {
  for (const [model, input, output, cacheRead] of EXPECTED) {
    it(`prices ${model} with its own entry`, () => {
      const { price, key } = priceFor(table, model);
      assert.equal(key, model);
      assert.equal(price.input, input);
      assert.equal(price.output, output);
      assert.equal(price.cacheRead, cacheRead);
      assert.equal(contextWindowFor(table, model), 1_000_000);
    });
  }

  it('does not let claude-fable-5 price the newer versions', () => {
    assert.equal(priceFor(table, 'claude-fable-5-2[1m]').key, 'claude-fable-5-2');
    assert.equal(priceFor(table, 'claude-fable-5-1[1m]').key, 'claude-fable-5-1');
  });

  it('estimates one million input tokens per model', () => {
    const cost = (model: string): number => estimateCost(table, { [model]: { ...emptyUsage(), inputTokens: 1_000_000 } });
    assert.equal(cost('claude-fable-5-2'), 8);
    assert.equal(cost('claude-fable-5-1'), 10);
  });
});
