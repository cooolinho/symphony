import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { commandSkills } from '../src/workflow/command.ts';
import { loadWorkflowFile } from '../src/workflow/loader.ts';
import { compilePrompt, issueTemplateValue, renderPrompt } from '../src/workflow/template.ts';
import { makeIssue } from './helpers.ts';

// #705, independent of the developer's tests: role prompts ask for targeted tests only (never the full suite in one
// Bash call), and the documentation describes the fast gate (changed test files, repository override, lock).

const root = path.join(import.meta.dirname, '..');
const shipped = path.join(root, 'WORKFLOW.md');
const read = (file: string): string => fs.readFileSync(path.join(root, file), 'utf8');
const markdown = (dir: string): string[] => fs.readdirSync(path.join(root, dir)).filter((f) => f.endsWith('.md')).map((f) => `${dir}/${f}`);

/** Paragraphs, list items, table rows and headings, each on one line. */
function blocks(text: string): string[] {
  const out: string[] = [];
  let current = '';
  const flush = (): void => {
    if (current !== '') out.push(current);
    current = '';
  };
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '') flush();
    else if (/^([-*|#]|\d+\.\s)/.test(trimmed)) {
      flush();
      current = trimmed;
    } else current = current === '' ? trimmed : `${current} ${trimmed}`;
  }
  flush();
  return out;
}

const sentences = (text: string): string[] => blocks(text).flatMap((b) => b.split(/(?<=[.!?])\s+(?=[A-Z`*([])/));

/** A heading line matching `heading` and everything up to the next heading of the same or a higher level. */
function section(file: string, heading: RegExp): string {
  const lines = read(file).split('\n');
  let fence = false;
  let level = 0;
  const out: string[] = [];
  for (const line of lines) {
    if (line.startsWith('```')) fence = !fence;
    const h = fence ? null : /^(#{1,6}) /.exec(line);
    if (level === 0) {
      if (h && heading.test(line)) level = (h[1] as string).length;
      continue;
    }
    if (h && (h[1] as string).length <= level) break;
    out.push(line);
  }
  assert.ok(level > 0, `${file}: no heading ${heading}`);
  return out.join('\n');
}

/** At least one block of `text` states all of `facts`. */
function states(text: string, what: string, ...facts: RegExp[]): void {
  assert.ok(blocks(text).some((b) => facts.every((f) => f.test(b))), `${what}: no passage states ${facts.map(String).join(' + ')}`);
}

/** The variable's row in the tables of docs/environment.md. */
function row(name: string): string {
  const found = read('docs/environment.md').split('\n').find((l) => l.startsWith(`| \`${name}\` |`));
  assert.ok(found, `docs/environment.md has no row for ${name}`);
  return found;
}

const FULL_SUITE =
  /\b(full|whole|entire|complete)\s+(project'?s?\s+)?(test[- ])?(suite|test run)\b|\ball\s+(of\s+)?(the\s+)?(project'?s\s+)?tests\b|\bevery\s+test\b|\b(the|your)\s+(project'?s\s+)?(test\s+)?suite\b/i;
const NEGATED = /\b(do not|don't|never|not|no)\b/i;
const LEFT_TO_CI = /(\bci\b|Symphony|entry check)[^.]*\b(does|runs)\b/i;
const LONG_CALL = /1[_.,]?200[_.,]?000|\b20[- ]?(min\b|minute|Minuten)/i;

/** Sentences that ask the agent to run the whole suite itself. */
const fullSuiteDemands = (text: string): string[] => sentences(text).filter((s) => FULL_SUITE.test(s) && !NEGATED.test(s) && !LEFT_TO_CI.test(s));

async function render(role: string, projectTypes: string[], labels: string[], attempt: number | null): Promise<string> {
  const { definition } = await loadWorkflowFile(shipped);
  const template = compilePrompt(definition.promptTemplate, definition.partials);
  assert.equal(template.parseError, null);
  const issue = makeIssue({ id: 'PVTI_1', identifier: 'acme/app#42', title: 'Add invoices', description: 'Create it.', state: 'In progress', labels });
  return renderPrompt(template, {
    issue: issueTemplateValue(issue, commandSkills([path.join(root, '.claude')])),
    attempt,
    role,
    agents: [],
    project_types: projectTypes,
  });
}

async function* variants(role: string): AsyncGenerator<{ name: string; prompt: string }> {
  for (const projectTypes of [['laravel'], []]) {
    for (const type of ['feature', 'bug', 'refactor']) {
      for (const complexity of ['complexity: s', 'complexity: xl']) {
        for (const attempt of [null, 2]) {
          const name = JSON.stringify([projectTypes, type, complexity, attempt]);
          yield { name, prompt: await render(role, projectTypes, [type, complexity], attempt) };
        }
      }
    }
  }
}

describe('#705: role texts ask for targeted tests, not the full suite', () => {
  for (const role of ['developer', 'test-engineer']) {
    const file = `roles/${role}.md`;

    it(`${file} has no full-suite instruction and no 20 minute call`, () => {
      assert.deepEqual(fullSuiteDemands(read(file)), []);
      assert.doesNotMatch(read(file), LONG_CALL);
    });

    it(`${file} asks to run targeted tests and leaves every test to ci`, () => {
      states(read(file), file, /\brun targeted tests\b/i);
      assert.ok(
        sentences(read(file)).some((s) => /\bdo not run (every test|all (the )?tests|the (full|whole|entire) (test )?suite)\b/i.test(s) && /\bci\b/.test(s)),
        `${file}: does not say that ci, not the agent, runs every test`,
      );
    });

    it(`composed ${role} prompt (all types, sizes, project types) demands no full suite and asks for targeted tests`, async () => {
      for await (const v of variants(role)) {
        assert.deepEqual(fullSuiteDemands(v.prompt), [], v.name);
        assert.doesNotMatch(v.prompt, /1[_]?200[_]?000/, v.name);
        assert.match(v.prompt, /\brun targeted tests\b/i, v.name);
      }
    });
  }

  it('no role file asks an agent to run the full suite', () => {
    // the detector itself: demands are flagged, prohibitions and the hand-over to ci are not
    assert.equal(fullSuiteDemands('Run the full test suite in one Bash call.').length, 1);
    assert.equal(fullSuiteDemands('Before the push, run all tests.').length, 1);
    assert.equal(fullSuiteDemands('Do not run every test of the project: `ci` does that before the merge.').length, 0);
    assert.equal(fullSuiteDemands("Symphony's `ci` check runs the full suite before the merge.").length, 0);
    for (const file of markdown('roles')) {
      assert.deepEqual(fullSuiteDemands(read(file)), [], file);
      assert.doesNotMatch(read(file), LONG_CALL, file);
    }
  });
});

describe('#705: docs/configuration.md describes the fast gate', () => {
  const gate = (): string => section('docs/configuration.md', /^## Check scripts/);

  it('separates the fast gate (changed tests) from --full (full suite before In review)', () => {
    states(gate(), 'intro', /fast gate/i, /`Testing`/, /`Agent review`/, /--full/, /`In review`/, /full suite/i);
  });

  it('names what is selected: new and changed *Test.php against the base branch, one artisan call per file', () => {
    states(gate(), 'base', /SYMPHONY_BASE_BRANCH/, /origin\/HEAD/, /merge base|against|compar/i);
    states(gate(), 'selection', /new and changed test files/i, /\*Test\.php/);
    states(gate(), 'call per file', /php artisan test <file>/, /each|per (changed )?test file/i);
  });

  it('says that deleted files do not run and that without a changed test file nothing runs and the step passes', () => {
    states(gate(), 'deleted', /deleted files/i, /not run/i);
    states(gate(), 'empty selection', /without a changed test file|no changed test file|none changed/i, /no test runs/i, /pass|exit 0/i);
  });

  it('says that the composer test script is not used by the fast gate', () => {
    states(gate(), 'test script', /fast gate/i, /`test` script/, /not used|not use/i);
  });

  it('says that global files only cause a note, not the full suite', () => {
    states(gate(), 'global files', /composer\.lock/, /phpunit\.xml/, /tests\/TestCase\.php/, /tests\/Pest\.php/, /note|names it/i, /selected tests|full suite/i);
  });

  it('says that a failed comparison is exit 2', () => {
    states(gate(), 'failed comparison', /comparison/i, /exit 2\b/i);
  });

  it('describes quick.sh: from the base branch, replacing only the test step', () => {
    states(gate(), 'override', /\.symphony\/checks\/quick\.sh/, /base branch/i, /replaces/i);
    states(gate(), 'style and analysis stay', /quick\.sh/, /style and static\s+analysis still run/i);
  });

  it('describes the lock: name, scopes, bounded wait, exit 75, none for --full', () => {
    states(gate(), 'lock', /lock `quick`/, /SYMPHONY_CHECK_LOCK_SCOPE/, /SYMPHONY_CHECK_LOCK_WAIT_S/);
    states(gate(), 'scopes', /per repository/i, /\(`host`\)/, /`host-all`/, /`ci`/, /`prod-smoke`/);
    states(gate(), 'busy', /exits? 75/i);
    states(gate(), 'full takes none', /`--full` takes no lock/);
    const locks = section('docs/configuration.md', /^#### Repository checks/);
    states(locks, 'fast gate waits', /`quick`/, /`host-all`/, /`ci`/, /`prod-smoke`/);
    states(locks, 'wait bound', /SYMPHONY_CHECK_LOCK_WAIT_S/, /`900`/, /half/i, /\b75\b/);
  });
});

describe('#705: docs/environment.md describes selection, override and lock of the fast gate', () => {
  it('selection: SYMPHONY_TEST_PARALLEL is not read by laravel.sh, which runs only the changed test files', () => {
    const text = row('SYMPHONY_TEST_PARALLEL');
    assert.match(text, /changed test files/i);
    assert.match(text, /checks\/laravel\.sh` does not read it/i);
  });

  it('override: the repository can define its own fast gate in quick.sh', () => {
    const text = row('SYMPHONY_TEST_PARALLEL');
    assert.match(text, /\.symphony\/checks\/quick\.sh/);
    assert.match(text, /repository/i);
  });

  it('lock scope: repository (default), host, host-all with the fast gate sharing it', () => {
    const text = row('SYMPHONY_CHECK_LOCK_SCOPE');
    assert.match(text, /\| `repository` \|/);
    assert.match(text, /`host`/);
    assert.match(text, /`host-all`/);
    assert.match(text, /fast (entry )?(gate|check)/i);
  });

  it('lock wait: covers the fast gate, default 900, at most half the time limit, exit 75', () => {
    const text = row('SYMPHONY_CHECK_LOCK_WAIT_S');
    assert.match(text, /\| `900` \|/);
    assert.match(text, /fast gate/i);
    assert.match(text, /half/i);
    assert.match(text, /exits? 75/i);
  });
});

describe('#705: docs/laravel-repositories.md describes selection, override and lock of the fast gate', () => {
  const file = 'docs/laravel-repositories.md';
  const quick = (): string => section(file, /^## .*quick\.sh/);

  it('selection: new and changed test files compared with the base branch, the test script unused', () => {
    states(read(file), 'selection', /fast gate/i, /new and changed test files/i, /`test` script/, /not use/i);
    assert.match(quick(), /changed test files/i);
    assert.match(quick(), /php artisan test <file>/);
    assert.match(quick(), /base branch/i);
  });

  it('override: quick.sh from the base branch replaces only the test step, with its exit codes', () => {
    states(quick(), 'override', /\.symphony\/checks\/quick\.sh/, /replaces the test step\s+only/i, /base branch/i);
    states(quick(), 'exit codes', /exit code/i, /`2`/, /`75`/);
  });

  it('lock: one fast gate at a time, scope by SYMPHONY_CHECK_LOCK_SCOPE', () => {
    states(quick(), 'lock', /one fast gate (runs )?at a time/i, /SYMPHONY_CHECK_LOCK_SCOPE/, /repository/i, /host/i);
  });
});

describe('#705: no text still claims the old fast gate', () => {
  const docs = (): string[] => [...markdown('docs'), ...markdown('roles'), 'WORKFLOW.md', 'README.md', 'README.de.md'];

  it('no text has the fast gate run the whole suite, and every In review example of laravel.sh passes --full', () => {
    const unfull = docs().flatMap((file) =>
      read(file)
        .split('\n')
        .filter((l) => /^\s*In review: bash .*checks\/laravel\.sh/.test(l) && !l.includes('--full'))
        .map((l) => `${file}: ${l.trim()}`),
    );
    assert.deepEqual(unfull, []);
    const fast = /fast (entry )?(gate|check)|`?Testing`? and `?Agent review`?/i;
    const bad = docs().flatMap((file) =>
      sentences(read(file))
        .filter((s) => fast.test(s) && FULL_SUITE.test(s) && !/--full|\bci\b|In review|\bnot\b|\bnever\b/i.test(s))
        .map((s) => `${file}: ${s}`),
    );
    assert.deepEqual(bad, []);
  });

  it('every prose mention of SYMPHONY_TEST_PARALLEL ties it to the repository quick.sh', () => {
    const mentions = docs().flatMap((file) =>
      blocks(read(file))
        .filter((b) => b.includes('SYMPHONY_TEST_PARALLEL') && !/^\| `SYMPHONY_TEST_PARALLEL` \| (`\d+`|a process count)/.test(b))
        .map((b) => ({ file, b })),
    );
    assert.ok(mentions.length > 0);
    for (const { file, b } of mentions) assert.match(b, /quick\.sh/, `${file}: ${b}`);
  });

  for (const file of ['docs/overview.md', 'docs/usage.md', 'WORKFLOW.md']) {
    it(`${file} says the entry check runs only the changed tests and ci the full suite`, () => {
      const text = read(file).replace(/^\s*# ?/gm, '');
      states(text, file, /laravel\.sh/, /changed (test(s| files)\b)/i, /full suite|whole suite|--full/i);
    });
  }
});
