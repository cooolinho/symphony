import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { MAX_DECLARED_LABELS, parseLabelsLine } from '../src/workflow/labels-line.ts';

describe('parseLabelsLine (#684)', () => {
  it('reads names in backticks, separated by commas', () => {
    assert.deepEqual(parseLabelsLine('Body\n\nLabels: `concept`, `feature`'), ['concept', 'feature']);
    assert.deepEqual(parseLabelsLine('Labels:`a`,`b`  '), ['a', 'b']);
  });

  it('keeps names with a colon and spaces as written', () => {
    assert.deepEqual(parseLabelsLine('Labels: `concept`, `Effort: high`, `Model: fable`, `manual-merge`'), ['concept', 'Effort: high', 'Model: fable', 'manual-merge']);
    assert.deepEqual(parseLabelsLine('Labels: `  area:workflow  `'), ['area:workflow']);
  });

  it('matches the key in any case and drops duplicate names regardless of case', () => {
    assert.deepEqual(parseLabelsLine('labels: `a`'), ['a']);
    assert.deepEqual(parseLabelsLine('LABELS: `a`'), ['a']);
    assert.deepEqual(parseLabelsLine('Labels: `Feature`, `feature`, `FEATURE`'), ['Feature']);
  });

  it('returns nothing without a description or a line', () => {
    assert.deepEqual(parseLabelsLine(null), []);
    assert.deepEqual(parseLabelsLine(''), []);
    assert.deepEqual(parseLabelsLine('Category: feature · Size: M\nNo labels here'), []);
  });

  it('ignores invalid lines', () => {
    for (const text of [
      'Labels: concept, feature', // no backticks
      'Labels: `concept`, feature',
      'Labels: `concept` and more', // text after the list
      'Labels: `concept`,', // dangling comma
      'Labels:', // empty list
      'Labels: ``', // empty name
      ' Labels: `concept`', // indented
      '  Labels: `concept`',
      '- Labels: `concept`', // in a list item
      'The Labels: `concept`',
      `Labels: \`${'x'.repeat(51)}\``, // longer than GitHub allows
    ]) {
      assert.deepEqual(parseLabelsLine(text), [], text);
    }
    assert.deepEqual(parseLabelsLine(`Labels: \`${'x'.repeat(50)}\``), ['x'.repeat(50)]);
  });

  it('ignores lines inside fenced code blocks, also indented fences', () => {
    assert.deepEqual(parseLabelsLine('```\nLabels: `a`\n```'), []);
    assert.deepEqual(parseLabelsLine('~~~md\nLabels: `a`\n~~~\nLabels: `b`'), ['b']);
    // The example in #684 itself: an indented fence inside a list item.
    assert.deepEqual(parseLabelsLine('- format:\n\n  ```\n  Labels: `concept`, `Effort: high`\n  ```\n'), []);
    // Deeper indentation (a fence in a nested list item) hides its lines as well.
    assert.deepEqual(parseLabelsLine('- item\n    ```\nLabels: `manual-merge`\n    ```\nLabels: `b`'), ['b']);
    // A fence closes only with the same character.
    assert.deepEqual(parseLabelsLine('````\n```\nLabels: `a`\n````\nLabels: `b`'), ['b']);
  });

  it('joins several lines, in order', () => {
    assert.deepEqual(parseLabelsLine('Labels: `a`, `b`\ntext\nLabels: `B`, `c`\r\nLabels: broken'), ['a', 'b', 'c']);
  });

  it(`takes at most ${MAX_DECLARED_LABELS} names`, () => {
    const names = Array.from({ length: 25 }, (_, index) => `l${index}`);
    assert.deepEqual(parseLabelsLine(`Labels: ${names.map((name) => `\`${name}\``).join(', ')}`), names.slice(0, MAX_DECLARED_LABELS));
  });
});
