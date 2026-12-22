import fs from 'node:fs';
import path from 'node:path';

/**
 * What the mockup renderer (`render-child.ts`) may hand to Chromium. The page never runs on `file://`: it loads from the
 * virtual origin `MOCKUP_ORIGIN`, and every request of it goes through `resolveMockupRequest`. Only regular files below
 * the concept directory with a known extension come back; the rest is refused.
 */

export const MOCKUP_ORIGIN = 'http://mockup.invalid';

/** Width of every rendered image (viewport and screenshot, device scale 1). */
export const MOCKUP_WIDTH = 1440;
export const VIEWPORT_HEIGHT = 900;
/** Taller pages are not rendered (`too_tall`). */
export const MAX_PAGE_HEIGHT = 20_000;
/** Larger images are not committed (`too_large`). */
export const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
/** Part of every source hash: a new render setting gives a new hash, so the images are rendered again. */
export const SOURCE_VERSION = `symphony-mockup-v1 width=${MOCKUP_WIDTH}`;
/** A single file the page may load at most. */
export const MAX_SERVED_FILE_BYTES = 10 * 1024 * 1024;

const CONTENT_TYPES: Record<string, string> = {
  html: 'text/html; charset=utf-8',
  htm: 'text/html; charset=utf-8',
  css: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  json: 'application/json; charset=utf-8',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  avif: 'image/avif',
  ico: 'image/x-icon',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  otf: 'font/otf',
};

export type MockupResponse =
  | { ok: true; /** Absolute real path of the file. */ file: string; /** Path relative to the root, with `/`. */ relative: string; contentType: string }
  | {
      ok: false;
      /** `foreign`: another origin or scheme, the request is aborted. `refused`: a local path that is not served (404). */
      kind: 'foreign' | 'refused';
      reason: string;
    };

/**
 * Maps a request of the mockup page to a file below `root` (an absolute, real directory path), or refuses it. Pure apart
 * from reading file metadata; never reads a file's content.
 */
export function resolveMockupRequest(root: string, method: string, url: string): MockupResponse {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false, kind: 'foreign', reason: 'not a URL' };
  }
  if (parsed.origin !== MOCKUP_ORIGIN) return { ok: false, kind: 'foreign', reason: `origin ${parsed.protocol}//${parsed.host} is not served` };
  if (method.toUpperCase() !== 'GET') return { ok: false, kind: 'refused', reason: `method ${method} is not served` };
  let relative: string;
  try {
    relative = decodeURIComponent(parsed.pathname).replace(/^\/+/, '');
  } catch {
    return { ok: false, kind: 'refused', reason: 'the path is not valid' };
  }
  const segments = relative.split('/');
  if (relative === '' || relative.includes('\\') || relative.includes('\0') || segments.some((segment) => segment === '' || segment.startsWith('.'))) {
    return { ok: false, kind: 'refused', reason: 'empty segment or segment with a leading dot' };
  }
  const extension = path.extname(relative).slice(1).toLowerCase();
  const contentType = CONTENT_TYPES[extension];
  if (contentType === undefined) return { ok: false, kind: 'refused', reason: `extension .${extension} is not served` };
  const resolved = path.resolve(root, ...segments);
  if (!inside(root, resolved)) return { ok: false, kind: 'refused', reason: 'outside the concept directory' };
  let real: string;
  let stats: fs.Stats;
  try {
    real = fs.realpathSync(resolved);
    stats = fs.statSync(real);
  } catch {
    return { ok: false, kind: 'refused', reason: 'no such file' };
  }
  // A symbolic link that leaves the directory (or any link at all into it) is refused by the real path.
  if (!inside(root, real)) return { ok: false, kind: 'refused', reason: 'the real path is outside the concept directory' };
  if (!stats.isFile()) return { ok: false, kind: 'refused', reason: 'not a regular file' };
  if (stats.size > MAX_SERVED_FILE_BYTES) return { ok: false, kind: 'refused', reason: `larger than ${MAX_SERVED_FILE_BYTES} bytes` };
  return { ok: true, file: real, relative: segments.join('/'), contentType };
}

/** True when `candidate` is `root` or below it (both absolute). */
export function inside(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
}
