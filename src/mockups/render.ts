import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ATTACHMENTS_DIR, excludeFromGit } from '../workspace/attachments.ts';
import { inside } from './serve.ts';

/** Trailer of Symphony's mockup commits naming the image (also read by `tracker/github-project/mockups.ts`). */
export const MOCKUP_PATH_TRAILER = 'Symphony-Mockup-Path';

/**
 * Renders the HTML mockups of a concept to PNG for `publish_mockup_images`. Each mockup runs in its own child process
 * (`render-child.ts`) with an empty environment, a temporary home, a time limit and a SIGKILL behind it. The images go to
 * `.issue-assets/mockups/<png path>` in the workspace, which git ignores (see `excludeFromGit`); the repository checkout
 * itself is never written.
 */

/** Images next to an HTML mockup that make rendering unnecessary, in this order. */
export const EXISTING_IMAGE_EXTENSIONS = ['png', 'jpg', 'jpeg', 'webp'] as const;
/** Where the rendered images go in the workspace, for the agent's Read tool. */
export const RENDERED_DIR = `${ATTACHMENTS_DIR}/mockups`;
/** Extra time for the child to report its own timeout before it is killed. */
const KILL_GRACE_MS = 5_000;

export interface RenderLimits {
  maxFiles: number;
  timeoutMs: number;
  budgetMs: number;
}

export interface RenderRequest {
  /** Absolute path of the repository checkout. */
  workspacePath: string;
  /** Directory of the concept, relative to the repository root; the renderer serves nothing outside it. */
  conceptDir: string;
  /** HTML mockups, relative to the repository root. */
  paths: string[];
}

export interface RenderedMockup {
  /** The HTML file as given (normalized). */
  html: string;
  /** Repository path of the image: `<name>.png` next to the HTML file, or the existing image. */
  path: string;
  status: 'rendered' | 'existing' | 'failed';
  /** Workspace-relative path of the rendered image (for Read); null unless rendered. */
  localPath: string | null;
  /** Absolute path of the rendered image; null unless rendered. */
  file: string | null;
  /** SHA-256 over the render settings and every file the page loaded; null unless rendered. */
  source: string | null;
  reason?: string;
}

export interface RenderOptions extends RenderLimits {
  /** Injected for tests: the child script, and the clock of the budget. */
  childScript?: string;
  now?: () => number;
  /** The environment the child's is derived from; defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
}

/** The child's whole environment: nothing of Symphony's (no token, no settings), only what Chromium needs. */
export function rendererEnvironment(env: NodeJS.ProcessEnv, home: string): NodeJS.ProcessEnv {
  return {
    ...(env.PATH !== undefined ? { PATH: env.PATH } : {}),
    ...(env.PLAYWRIGHT_BROWSERS_PATH !== undefined ? { PLAYWRIGHT_BROWSERS_PATH: env.PLAYWRIGHT_BROWSERS_PATH } : {}),
    HOME: home,
    TZ: 'UTC',
  };
}

/** A repository path with `/`, no leading `./`; null for an absolute path, `..`, or an empty one. */
export function normalizeRepoPath(value: string): string | null {
  const trimmed = value.trim().replace(/\\/g, '/');
  if (trimmed === '' || trimmed.startsWith('/') || /^[A-Za-z]:/.test(trimmed) || trimmed.includes('\0')) return null;
  const segments = trimmed.split('/').filter((segment) => segment !== '' && segment !== '.');
  if (segments.some((segment) => segment === '..')) return null;
  return segments.join('/');
}

export async function renderMockups(request: RenderRequest, options: RenderOptions): Promise<RenderedMockup[]> {
  const now = options.now ?? Date.now;
  const started = now();
  const childScript = options.childScript ?? path.join(import.meta.dirname, 'render-child.ts');
  const results: RenderedMockup[] = [];
  const conceptDir = normalizeRepoPath(request.conceptDir === '' ? '.' : request.conceptDir);
  let root: string | null = null;
  let workspace: string | null = null;
  try {
    workspace = await fs.realpath(request.workspacePath);
    if (conceptDir !== null) {
      const real = await fs.realpath(path.join(workspace, conceptDir));
      if (inside(workspace, real) && real === path.join(workspace, conceptDir) && (await fs.stat(real)).isDirectory()) root = real;
    }
  } catch {
    root = null;
  }

  let rendered = 0;
  const seen = new Set<string>();
  for (const given of request.paths) {
    const html = normalizeRepoPath(given) ?? given;
    if (seen.has(html)) continue;
    seen.add(html);
    const png = html.replace(/\.[^./]*$/, '') + '.png';
    const failed = (reason: string): RenderedMockup => ({ html, path: png, status: 'failed', localPath: null, file: null, source: null, reason });
    if (root === null || workspace === null || conceptDir === null) {
      results.push(failed('invalid_path: the concept directory is not a directory of the repository'));
      continue;
    }
    const problem = await checkHtml(workspace, conceptDir, given);
    if (problem !== null) {
      results.push(failed(`invalid_path: ${problem}`));
      continue;
    }
    const existing = await existingImage(workspace, html);
    if (existing !== null && !(await renderedBySymphony(workspace, existing))) {
      results.push({ html, path: existing, status: 'existing', localPath: null, file: null, source: null });
      continue;
    }
    if (rendered >= options.maxFiles) {
      results.push(failed(`limit: at most ${options.maxFiles} mockups are rendered per call`));
      continue;
    }
    if (started + options.budgetMs - now() < options.timeoutMs) {
      results.push(failed(`budget: the render time of this call (${options.budgetMs} ms) is used up; call again with the rest`));
      continue;
    }
    rendered += 1;
    const relative = path.posix.relative(conceptDir === '' ? '.' : conceptDir, html);
    const outcome = await runChild(childScript, root, relative, options);
    if (!outcome.ok) {
      results.push(failed(outcome.message === '' ? outcome.reason : `${outcome.reason}: ${outcome.message}`));
      continue;
    }
    const localPath = `${RENDERED_DIR}/${png}`;
    const file = path.join(workspace, ...localPath.split('/'));
    try {
      await fs.mkdir(path.dirname(file), { recursive: true });
      await excludeFromGit(workspace);
      await fs.copyFile(outcome.out, file);
      results.push({ html, path: png, status: 'rendered', localPath, file, source: outcome.source });
    } catch (error) {
      results.push(failed(`error: could not store the image (${error instanceof Error ? error.message : String(error)})`));
    } finally {
      await fs.rm(path.dirname(outcome.out), { recursive: true, force: true });
    }
  }
  return results;
}

/** Why `given` is no HTML mockup the renderer may open, or null. */
async function checkHtml(workspace: string, conceptDir: string, given: string): Promise<string | null> {
  const html = normalizeRepoPath(given);
  if (html === null) return 'the path must be relative to the repository root, without ".."';
  if (!/\.html?$/i.test(html)) return 'only .html and .htm files are rendered';
  if (conceptDir !== '' && !html.startsWith(`${conceptDir}/`)) return `the file is not below the concept directory ${conceptDir}`;
  const relative = conceptDir === '' ? html : html.slice(conceptDir.length + 1);
  if (relative.split('/').some((segment) => segment.startsWith('.'))) return 'a path segment starts with a dot';
  const absolute = path.join(workspace, ...html.split('/'));
  try {
    const stats = await fs.lstat(absolute);
    if (stats.isSymbolicLink()) return 'the file is a symbolic link';
    if (!stats.isFile()) return 'not a regular file';
    if ((await fs.realpath(absolute)) !== absolute) return 'the path runs through a symbolic link';
  } catch {
    return 'no such file';
  }
  return null;
}

/** The image with the HTML file's base name next to it (a regular file, no link), as repository path; or null. */
async function existingImage(workspace: string, html: string): Promise<string | null> {
  const base = html.replace(/\.[^./]*$/, '');
  for (const extension of EXISTING_IMAGE_EXTENSIONS) {
    const candidate = `${base}.${extension}`;
    try {
      const stats = await fs.lstat(path.join(workspace, ...candidate.split('/')));
      if (stats.isFile()) return candidate;
    } catch {
      // Not there: the next extension.
    }
  }
  return null;
}

/**
 * True when the last commit that touched `image` is a mockup commit of Symphony for it (its `Symphony-Mockup-Path`
 * trailer, kept by merge, rebase and GitHub's squash message): that image is rendered again, so a changed HTML file gets
 * a new image instead of the old one. An image a human committed, or any git failure, counts as theirs.
 */
async function renderedBySymphony(workspace: string, image: string): Promise<boolean> {
  const message = await new Promise<string | null>((resolve) => {
    execFile('git', ['log', '-1', '--format=%B', '--', image], { cwd: workspace, timeout: 10_000, maxBuffer: 1024 * 1024 }, (failure, stdout) =>
      resolve(failure === null ? String(stdout) : null),
    );
  });
  return message !== null && message.split('\n').some((line) => line.trim() === `${MOCKUP_PATH_TRAILER}: ${image}`);
}

type ChildOutcome = { ok: true; out: string; source: string } | { ok: false; reason: string; message: string };

async function runChild(script: string, root: string, html: string, options: RenderOptions): Promise<ChildOutcome> {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'symphony-mockup-'));
  const out = path.join(home, 'mockup.png');
  let keep = false;
  try {
    const { stdout, timedOut, error } = await new Promise<{ stdout: string; timedOut: boolean; error: string | null }>((resolve) => {
      execFile(
        process.execPath,
        [script, '--root', root, '--html', html, '--out', out, '--timeout', String(options.timeoutMs)],
        {
          cwd: home,
          env: rendererEnvironment(options.env ?? process.env, home),
          timeout: options.timeoutMs + KILL_GRACE_MS,
          killSignal: 'SIGKILL',
          maxBuffer: 1024 * 1024,
          windowsHide: true,
        },
        (failure, stdout) => {
          const killed = failure !== null && ((failure as { killed?: boolean }).killed === true || (failure as { signal?: string | null }).signal != null);
          resolve({ stdout: String(stdout ?? ''), timedOut: killed, error: failure === null ? null : failure.message });
        },
      );
    });
    const line = stdout.trim().split('\n').pop() ?? '';
    let parsed: Record<string, unknown> | null = null;
    try {
      const value: unknown = JSON.parse(line);
      parsed = typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
    } catch {
      parsed = null;
    }
    if (parsed === null) {
      if (timedOut) return { ok: false, reason: 'timeout', message: `the mockup did not render within ${options.timeoutMs} ms` };
      return { ok: false, reason: 'error', message: (error ?? 'the renderer gave no result').split('\n')[0] ?? '' };
    }
    if (parsed.ok !== true || typeof parsed.source !== 'string') {
      return { ok: false, reason: typeof parsed.reason === 'string' ? parsed.reason : 'error', message: typeof parsed.message === 'string' ? parsed.message : '' };
    }
    keep = true;
    return { ok: true, out, source: parsed.source };
  } finally {
    if (!keep) await fs.rm(home, { recursive: true, force: true });
  }
}
