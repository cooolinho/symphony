import http from 'node:http';
import type { AddressInfo } from 'node:net';
import fs from 'node:fs';
import type { PricingStore } from '../costs/pricing.ts';
import { computeAnalytics, filterEntries, isValidTimeZone, type Analytics, type AnalyticsFilter } from '../history/analytics.ts';
import { computeHistoryStats, readHistory, repositoryFileName } from '../history/history.ts';
import type { Logger } from '../log.ts';
import { ACTIVITY_DEFAULT_MINUTES, ACTIVITY_MAX_MINUTES } from '../orchestrator/activity.ts';
import type { Orchestrator, RepositoriesResult } from '../orchestrator/orchestrator.ts';
import { isFiveHourRange } from '../budget/five-hour-series.ts';
import type { SystemSource } from '../system/metrics.ts';
import { errorMessage } from '../util/errors.ts';
import { AGENT_HTML } from './issue-page.ts';
import { BRAIN_HTML } from './brain-page.ts';
import { CHANGES_HTML } from './changes-page.ts';
import { DASHBOARD_HTML } from './dashboard.ts';
import { ChangeEvents } from './events.ts';
import { fillBoardSlot } from './ui/layout.ts';
import { LOGS_HTML } from './logs-page.ts';
import { TASKS_HTML } from './tasks-page.ts';

/** Where the per-repository logs live and how to price them. */
export interface HistorySource {
  dir: string;
  pricing: PricingStore;
}

export interface HttpServerHandle {
  host: string;
  port: number;
  url: string;
  close(): Promise<void>;
}

/** Largest page of log entries one request may ask for. */
const MAX_ENTRIES = 1000;
const ANALYTICS_CACHE_SIZE = 32;

/** An ISO date/time query parameter; undefined when present but invalid. */
function dateParam(params: URLSearchParams, name: string): Date | null | undefined {
  const raw = params.get(name);
  if (raw === null || raw === '') return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? new Date(ms) : undefined;
}

const textParam = (params: URLSearchParams, name: string): string | null => {
  const raw = params.get(name)?.trim();
  return raw === undefined || raw === '' ? null : raw;
};

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);

/** True when a bind address only accepts local connections (and the server applies its loopback guards). */
export function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host);
}
const API_PREFIX = '/api/v1/';
/** Largest JSON body a control route reads. */
const MAX_BODY_BYTES = 16 * 1024;

function sendJson(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const text = JSON.stringify(body, null, 2);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers });
  res.end(text);
}

const REPOSITORIES_PATH = '/api/v1/settings/repositories';
const REPOSITORY_ACTIONS: ReadonlySet<string> = new Set(['pause', 'resume', 'check', 'labels']);

/**
 * The answer of the repository routes (#692): 200 with the list after the action (plus `check` / `labels` when the
 * action produced one); 400 `invalid_settings`, 404 `repository_not_found`, 422 `repository_no_access` (with the
 * check), 502 `tracker_error`, 409 `stopping`.
 */
function sendRepositories(res: http.ServerResponse, result: RepositoriesResult): void {
  if (result.ok) {
    sendJson(res, 200, {
      changed: result.changed,
      source: result.source,
      customized: result.customized,
      repositories: result.repositories,
      ...(result.check !== undefined ? { check: result.check } : {}),
      ...(result.labels !== undefined ? { labels: result.labels } : {}),
      requested_at: new Date().toISOString(),
    });
    return;
  }
  switch (result.reason) {
    case 'invalid':
      sendError(res, 400, 'invalid_settings', result.message);
      return;
    case 'not_found':
      sendError(res, 404, 'repository_not_found', result.message);
      return;
    case 'no_access':
      sendJson(res, 422, { error: { code: 'repository_no_access', message: result.message }, check: result.check });
      return;
    case 'tracker_error':
      sendError(res, 502, 'tracker_error', result.message);
      return;
    case 'stopping':
      sendError(res, 409, 'stopping', 'the orchestrator is shutting down');
      return;
  }
}

function sendError(res: http.ServerResponse, status: number, code: string, message: string, headers: Record<string, string> = {}): void {
  sendJson(res, status, { error: { code, message } }, headers);
}

/**
 * Reads the JSON body of a control route. Requires `Content-Type: application/json` (415 otherwise, which also
 * refuses plain form posts) and at most MAX_BODY_BYTES (413). An empty body is null. Sends the error and resolves
 * `undefined` when refused.
 */
function readJsonBody(req: http.IncomingMessage, res: http.ServerResponse): Promise<unknown> {
  const type = (req.headers['content-type'] ?? '').split(';')[0]?.trim().toLowerCase();
  if (type !== 'application/json') {
    req.resume();
    sendError(res, 415, 'unsupported_media_type', 'send the body with Content-Type: application/json');
    return Promise.resolve(undefined);
  }
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    const finish = (value: unknown) => {
      if (done) return;
      done = true;
      resolve(value);
    };
    req.on('data', (chunk: Buffer) => {
      if (done) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        sendError(res, 413, 'payload_too_large', `the body may have at most ${MAX_BODY_BYTES} bytes`, { connection: 'close' });
        req.resume();
        finish(undefined);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (text.trim() === '') {
        finish(null);
        return;
      }
      try {
        finish(JSON.parse(text));
      } catch {
        sendError(res, 400, 'bad_request', 'the body is not valid JSON');
        finish(undefined);
      }
    });
    req.on('error', () => finish(undefined));
  });
}

function hostnameOf(hostHeader: string | undefined): string | null {
  if (hostHeader === undefined) return null;
  try {
    return new URL(`http://${hostHeader}`).hostname.replace(/^\[|\]$/g, '');
  } catch {
    return null;
  }
}

/** True when a browser Origin header names this server (scheme ignored, host:port compared). */
function sameHost(origin: string, hostHeader: string | undefined): boolean {
  try {
    return hostHeader !== undefined && new URL(origin).host === hostHeader;
  } catch {
    return false;
  }
}

/** HTML pages by path; they share the host check and method handling of route(). */
const PAGE_ROUTES: ReadonlyMap<string, string> = new Map([
  ['/', DASHBOARD_HTML],
  ['/changes', CHANGES_HTML],
  ['/tasks', TASKS_HTML],
  ['/brain', BRAIN_HTML],
  ['/stats', LOGS_HTML],
  ['/issue', AGENT_HTML],
]);

/** Former page paths, permanently redirected (301) with their query string. */
const REDIRECTS: ReadonlyMap<string, string> = new Map([
  ['/logs', '/stats'],
  ['/agent', '/issue'],
]);

/**
 * Observability/control surface (spec 13.7): `/` dashboard, `/changes` (the feed of code changes), `/tasks` (queue columns with control actions), `/brain` (vitals, candidate review and folders),
 * `/issue?id=<identifier>` issue detail view (live, or archived once the orchestrator released the issue),
 * `/stats` statistics page with `/api/v1/history`, `/api/v1/history/analytics` and `/api/v1/history/entries`,
 * `/api/v1/state`, `/api/v1/system`, `/api/v1/budget`, `/api/v1/budget/five-hour` (`range=window|day|week`, default window; the 5-hour utilisation over time), `/api/v1/activity`, `/api/v1/brain/vitals` (with the derived `notes`, `links.per_note`, `reads_today.by_folder`, `clashes.week`, `commits.total`, `clash_window_min`), `/api/v1/brain/candidates`, `/api/v1/brain/access` (filters role, q, issue, limit; `before`/`next_before` page by line), `/api/v1/brain/clashes` (`status=open|resolved`, with the versions of each clash), `/api/v1/brain/graph` (`root`, `depth` 1..3, at most 150 nodes) (404 `brain_disabled` without `brain.enabled`), `/api/v1/changes` (filters type, repo, issue, limit, tz; `before` = id of the last entry of the previous page, `next_before` the id for the next), `/api/v1/<identifier>` with its `/timeline`, `/team` and `/transcript`, `POST /api/v1/refresh`
 * `POST /api/v1/<identifier>/retry` (restart a waiting or paused worker), `/force` (Start now in an extra slot),
 * `/pause` and `/resume` (operator pause of an issue), `POST /api/v1/models/<model>/hold` and `/release` (operator pause of a model family),
 * `POST /api/v1/brain/clashes/<id>/resolve`, `POST /api/v1/brain/candidates/<path>/approve`, `/reject` and `/revert` (the path URL-encoded; revert takes back an approve or a reject), and
 * `PUT` / `DELETE /api/v1/settings/agents` (agent slots set on the dashboard; JSON body, `Content-Type:
 * application/json` required), and `POST` / `PUT` / `DELETE /api/v1/settings/repositories` (the repository list
 * set on the dashboard: POST `{ "name": "owner/name" }` adds one after a setup check, PUT `{ "order": ["owner/a", ...] }`
 * orders the effective list, DELETE returns to `GITHUB_REPOSITORY` with its pauses and order; same body rules), plus
 * `DELETE …/repositories/<owner>/<name>` (remove) and `POST …/<owner>/<name>/pause`, `/resume`, `/check` and `/labels`.
 * `/logs` and `/agent` redirect with 301 to `/stats` and `/issue` (query kept).
 * `/api/v1/events` is a Server-Sent Events stream (`event: change` with `{ at }`, at most every 500 ms, `: ping` every 25 s);
 * the pages reload on it and keep polling as the fallback. Read-only except refresh and these control routes. On a loopback bind, requests whose Host is not a loopback name are
 * rejected (DNS-rebinding guard), and cross-origin POSTs are refused. On any other bind the server has no
 * login of its own and belongs behind an authenticating reverse proxy: the control routes are disabled unless
 * `allowRemoteControl` is set, and then requires an Origin header naming this host (CSRF guard, since a
 * proxy's BasicAuth credentials ride along with every browser request). The same guard applies to every control
 * route. `/api/v1/state` and `/api/v1/<identifier>` report `controls.retry` so the pages show the control buttons
 * only when allowed.
 */
export function startHttpServer(options: {
  host: string;
  port: number;
  orchestrator: Orchestrator;
  logger: Logger;
  history?: HistorySource | null;
  /** Host metrics collector behind `/api/v1/system`. */
  system?: SystemSource | null;
  /** Allow retry on a non-loopback bind (behind an authenticating reverse proxy). */
  allowRemoteControl?: boolean;
}): Promise<HttpServerHandle> {
  const { orchestrator, logger } = options;
  const history = options.history ?? null;
  const system = options.system ?? null;
  const loopbackBind = isLoopbackHost(options.host);
  const controls = { retry: loopbackBind || options.allowRemoteControl === true };
  // Analytics per filter, valid while the log files (append-only, so their sizes) and the price table are unchanged.
  const analyticsCache = new Map<string, { pricing: object; value: Analytics }>();
  const events = new ChangeEvents(orchestrator);

  /**
   * The guard of every control route (retry, force, pause, resume, model hold and release, agent settings, repository list and order, brain clash resolve and candidate approve, reject, revert): loopback bind, or
   * `allowRemoteControl` plus an Origin header naming this host. Sends the 403 and returns false when refused.
   */
  const controlAllowed = (req: http.IncomingMessage, res: http.ServerResponse): boolean => {
    if (!controls.retry) {
      sendError(
        res,
        403,
        'control_disabled',
        'controls are disabled on a non-loopback bind; set server.allow_remote_control (SYMPHONY_ALLOW_REMOTE_CONTROL=true) behind an authenticating proxy',
      );
      return false;
    }
    const origin = req.headers.origin;
    if (origin === undefined && !loopbackBind) {
      sendError(res, 403, 'forbidden_origin', 'control requests need an Origin header naming this host (e.g. -H \'Origin: https://<domain>\')');
      return false;
    }
    if (origin !== undefined && !sameHost(origin, req.headers.host)) {
      sendError(res, 403, 'forbidden_origin', 'cross-origin control requests are not allowed');
      return false;
    }
    return true;
  };

  const route = (req: http.IncomingMessage, res: http.ServerResponse) => {
    const respond = (pending: Promise<void>) =>
      pending.catch((error: unknown) => {
        logger.warn('http control request failed', { path: req.url, error: errorMessage(error) });
        if (!res.headersSent) sendError(res, 500, 'internal_error', 'request failed; see the orchestrator logs');
      });
    if (loopbackBind) {
      const hostname = hostnameOf(req.headers.host);
      if (hostname === null || !LOOPBACK_HOSTS.has(hostname)) {
        sendError(res, 403, 'forbidden_host', 'this server only answers requests addressed to a loopback host name');
        return;
      }
    }
    const pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
    const method = req.method ?? 'GET';
    const allow = (methods: string[], handler: () => void) => {
      if (methods.includes(method)) handler();
      else sendError(res, 405, 'method_not_allowed', `${method} is not supported on ${pathname}`, { allow: methods.join(', ') });
    };

    const pageHtml = PAGE_ROUTES.get(pathname);
    if (pageHtml !== undefined) {
      allow(['GET', 'HEAD'], () => {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        res.end(method === 'HEAD' ? undefined : fillBoardSlot(pageHtml, orchestrator.boardLink()));
      });
      return;
    }
    const redirect = REDIRECTS.get(pathname);
    if (redirect !== undefined) {
      allow(['GET', 'HEAD'], () => {
        // The raw query string is carried over untouched (no decoding); the target is fixed, so this is no open redirect.
        res.writeHead(301, { location: redirect + new URL(req.url ?? '/', 'http://localhost').search, 'cache-control': 'no-store' });
        res.end();
      });
      return;
    }
    if (pathname === '/api/v1/state') {
      allow(['GET'], () => sendJson(res, 200, { ...orchestrator.snapshot(), controls }));
      return;
    }
    if (pathname === '/api/v1/events') {
      allow(['GET'], () => events.open(res));
      return;
    }
    if (pathname === '/api/v1/system') {
      allow(['GET'], () => sendJson(res, 200, system?.snapshot() ?? { current: null, history: [], gpu: null, cpu_count: null, host: null, usage: null }));
      return;
    }
    if (pathname === '/api/v1/budget') {
      allow(['GET'], () => sendJson(res, 200, orchestrator.budget()));
      return;
    }
    if (pathname === '/api/v1/budget/five-hour') {
      allow(['GET'], () => {
        const range = textParam(new URL(req.url ?? '/', 'http://localhost').searchParams, 'range') ?? 'window';
        if (!isFiveHourRange(range)) {
          sendError(res, 400, 'bad_request', 'range must be window, day or week');
          return;
        }
        sendJson(res, 200, orchestrator.budgetFiveHour(range));
      });
      return;
    }
    if (pathname === '/api/v1/brain/vitals' || pathname === '/api/v1/brain/candidates') {
      allow(['GET'], () =>
        respond(
          (pathname === '/api/v1/brain/vitals' ? orchestrator.brainVitals() : orchestrator.brainCandidates().then((list) => list && { candidates: list })).then((body) => {
            if (body === null) sendError(res, 404, 'brain_disabled', 'the brain is not enabled (brain.enabled)');
            else sendJson(res, 200, body);
          }),
        ),
      );
      return;
    }
    if (pathname === '/api/v1/brain/access') {
      allow(['GET'], () => {
        const params = new URL(req.url ?? '/', 'http://localhost').searchParams;
        const before = Number(params.get('before'));
        const limit = Number(params.get('limit'));
        const page = orchestrator.brainAccess({
          role: textParam(params, 'role'),
          q: textParam(params, 'q'),
          issue: textParam(params, 'issue'),
          before: textParam(params, 'before') !== null && Number.isInteger(before) && before >= 0 ? before : null,
          limit: Number.isFinite(limit) && limit >= 1 ? Math.floor(limit) : null,
        });
        if (page === null) sendError(res, 404, 'brain_disabled', 'the brain is not enabled (brain.enabled)');
        else sendJson(res, 200, page);
      });
      return;
    }
    if (pathname === '/api/v1/brain/clashes') {
      allow(['GET'], () => {
        const status = textParam(new URL(req.url ?? '/', 'http://localhost').searchParams, 'status');
        if (status !== null && status !== 'open' && status !== 'resolved') {
          sendError(res, 400, 'bad_request', 'status must be open or resolved');
          return;
        }
        respond(
          orchestrator.brainClashes(status).then((clashes) => {
            if (clashes === null) sendError(res, 404, 'brain_disabled', 'the brain is not enabled (brain.enabled)');
            else sendJson(res, 200, { clashes });
          }),
        );
      });
      return;
    }
    if (pathname === '/api/v1/brain/graph') {
      allow(['GET'], () => {
        const params = new URL(req.url ?? '/', 'http://localhost').searchParams;
        const root = textParam(params, 'root');
        const depthText = textParam(params, 'depth');
        const depth = depthText === null ? 2 : Number(depthText);
        if (root === null) {
          sendError(res, 400, 'bad_request', 'root is required');
          return;
        }
        if (!Number.isInteger(depth) || depth < 1 || depth > 3) {
          sendError(res, 400, 'bad_request', 'depth must be 1 to 3');
          return;
        }
        respond(
          orchestrator.brainGraph(root, depth).then((result) => {
            if (result === null) sendError(res, 404, 'brain_disabled', 'the brain is not enabled (brain.enabled)');
            else if (!result.ok) sendError(res, 404, 'root_not_found', `no note ${root} in the brain index`);
            else sendJson(res, 200, result.graph);
          }),
        );
      });
      return;
    }
    // Resolve a clash: POST /api/v1/brain/clashes/<id>/resolve.
    const clashRoute = /^brain\/clashes\/([^/]+)\/resolve$/.exec(pathname.slice(API_PREFIX.length));
    if (pathname.startsWith(API_PREFIX) && clashRoute !== null) {
      allow(['POST'], () => {
        if (!controlAllowed(req, res)) return;
        let id: string;
        try {
          id = decodeURIComponent(clashRoute[1] as string);
        } catch {
          sendError(res, 400, 'bad_request', 'malformed clash id');
          return;
        }
        const result = orchestrator.brainResolveClash(id);
        if (result === null) sendError(res, 404, 'brain_disabled', 'the brain is not enabled (brain.enabled)');
        else if (result.ok) sendJson(res, 200, { id, status: 'resolved' });
        else if (result.reason === 'not_found') sendError(res, 404, 'clash_not_found', `no clash ${id}`);
        else sendError(res, 409, 'already_resolved', `clash ${id} is already resolved`);
      });
      return;
    }
    // Promote, discard or un-promote a candidate note; the path is URL-encoded (Inbox%2Fx.md) and checked like the brain tools.
    const candidateRoute = /^brain\/candidates\/(.+)\/(approve|reject|revert)$/.exec(pathname.slice(API_PREFIX.length));
    if (pathname.startsWith(API_PREFIX) && candidateRoute !== null) {
      allow(['POST'], () => {
        if (!controlAllowed(req, res)) return;
        let notePath: string;
        try {
          notePath = decodeURIComponent(candidateRoute[1] as string);
        } catch {
          sendError(res, 400, 'bad_request', 'malformed note path');
          return;
        }
        const action = candidateRoute[2];
        const pending = action === 'approve' ? orchestrator.brainApprove(notePath) : action === 'reject' ? orchestrator.brainReject(notePath) : orchestrator.brainRevert(notePath);
        respond(
          pending.then((result) => {
            if (result === null) sendError(res, 404, 'brain_disabled', 'the brain is not enabled (brain.enabled)');
            else if (result.ok) sendJson(res, 200, { path: result.path, previous_path: result.previousPath, hash: result.hash, sha: result.sha });
            else if (result.reason === 'invalid_path') sendError(res, 400, 'bad_request', result.message);
            else if (result.reason === 'not_found') sendError(res, 404, 'note_not_found', result.message);
            else if (result.reason === 'git_failed') sendError(res, 500, 'vault_git_failed', result.message);
            else sendError(res, 409, result.reason, result.message);
          }),
        );
      });
      return;
    }
    if (pathname === '/api/v1/changes') {
      allow(['GET'], () => {
        const params = new URL(req.url ?? '/', 'http://localhost').searchParams;
        const type = textParam(params, 'type');
        if (type !== null && type !== 'code' && type !== 'brain') {
          sendError(res, 400, 'bad_request', 'type must be code or brain');
          return;
        }
        const limit = Number(params.get('limit'));
        const zone = textParam(params, 'tz');
        const page = orchestrator.changesPage(
          {
            type: type ?? undefined,
            repo: textParam(params, 'repo') ?? undefined,
            issue: textParam(params, 'issue') ?? undefined,
            before: textParam(params, 'before') ?? undefined,
            limit: Number.isFinite(limit) && limit >= 1 ? Math.floor(limit) : undefined,
          },
          zone !== null && isValidTimeZone(zone) ? zone : Intl.DateTimeFormat().resolvedOptions().timeZone,
        );
        sendJson(res, 200, { generated_at: new Date().toISOString(), ...page });
      });
      return;
    }
    if (pathname === '/api/v1/activity') {
      allow(['GET'], () => {
        const raw = Number(new URL(req.url ?? '/', 'http://localhost').searchParams.get('minutes'));
        const minutes = Number.isFinite(raw) && raw > 0 ? Math.min(Math.floor(raw), ACTIVITY_MAX_MINUTES) : ACTIVITY_DEFAULT_MINUTES;
        sendJson(res, 200, orchestrator.activity(minutes));
      });
      return;
    }
    if (pathname === '/api/v1/history/analytics' || pathname === '/api/v1/history/entries') {
      allow(['GET'], () => {
        if (history === null) {
          sendError(res, 404, 'history_disabled', 'the repository history is not enabled');
          return;
        }
        const params = new URL(req.url ?? '/', 'http://localhost').searchParams;
        const from = dateParam(params, 'from');
        const to = dateParam(params, 'to');
        if (from === undefined || to === undefined) {
          sendError(res, 400, 'bad_request', 'from and to must be ISO dates (e.g. 2026-10-01T00:00:00Z)');
          return;
        }
        if (from !== null && to !== null && from.getTime() >= to.getTime()) {
          sendError(res, 400, 'bad_request', 'from must be before to');
          return;
        }
        const repo = textParam(params, 'repo');
        const { files, entries } = readHistory(history.dir, repo);
        if (pathname === '/api/v1/history/entries') {
          const limit = Number(params.get('limit') ?? 200);
          sendJson(res, 200, {
            generated_at: new Date().toISOString(),
            ...filterEntries(entries, {
              from,
              to,
              repo,
              issue: textParam(params, 'issue'),
              event: textParam(params, 'event'),
              result: textParam(params, 'result'),
              order: params.get('order') === 'asc' ? 'asc' : 'desc',
              limit: Number.isFinite(limit) && limit > 0 ? Math.min(Math.floor(limit), MAX_ENTRIES) : 200,
            }),
          });
          return;
        }
        const zone = textParam(params, 'tz');
        const filter: AnalyticsFilter = {
          from,
          to,
          repo,
          model: textParam(params, 'model'),
          effort: textParam(params, 'effort'),
          role: textParam(params, 'role'),
          complexity: textParam(params, 'complexity'),
          timeZone: zone !== null && isValidTimeZone(zone) ? zone : Intl.DateTimeFormat().resolvedOptions().timeZone,
        };
        const pricing = history.pricing.current();
        const rateLimits = orchestrator.rateLimitEvents(from ?? undefined);
        respond(
          orchestrator.reviewLessons().then((lessons) => {
            let value: Analytics;
            // An open end moves with the clock, so only bounded periods are cached.
            const key = to === null ? null : JSON.stringify([filter, files.map((f) => [f.file, f.bytes]), rateLimits.length, rateLimits.at(-1)?.at ?? null, lessons]);
            const cached = key === null ? undefined : analyticsCache.get(key);
            if (cached !== undefined && cached.pricing === pricing) {
              value = cached.value;
            } else {
              value = computeAnalytics(entries, pricing, filter, new Date(), rateLimits, lessons);
              if (key !== null) {
                analyticsCache.delete(key);
                analyticsCache.set(key, { pricing, value });
                if (analyticsCache.size > ANALYTICS_CACHE_SIZE) analyticsCache.delete(analyticsCache.keys().next().value as string);
              }
            }
            const all = repo === null ? files : readHistory(history.dir, null).files;
            sendJson(res, 200, {
              generated_at: new Date().toISOString(),
              history_dir: history.dir,
              pricing_file: history.pricing.path,
              pricing_error: history.pricing.lastError,
              repositories_available: all.map((f) => f.repo),
              ...value,
            });
          }),
        );
      });
      return;
    }
    if (pathname === '/api/v1/history' || pathname === '/api/v1/history/raw') {
      allow(['GET'], () => {
        if (history === null) {
          sendError(res, 404, 'history_disabled', 'the repository history is not enabled');
          return;
        }
        const repoParam = new URL(req.url ?? '/', 'http://localhost').searchParams.get('repo');
        const repo = repoParam === null || repoParam === '' ? null : repoParam;
        if (pathname === '/api/v1/history/raw') {
          if (repo === null) {
            sendError(res, 400, 'bad_request', 'pass ?repo=owner/name');
            return;
          }
          const file = readHistory(history.dir, repo).files[0]?.file ?? `${history.dir}/${repositoryFileName(repo)}`;
          let text: string;
          try {
            text = fs.readFileSync(file, 'utf8');
          } catch {
            sendError(res, 404, 'not_found', `no log for ${repo}`);
            return;
          }
          res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
          res.end(text);
          return;
        }
        const { files, entries } = readHistory(history.dir, repo);
        const all = repo === null ? files : readHistory(history.dir, null).files;
        sendJson(res, 200, {
          generated_at: new Date().toISOString(),
          repo,
          history_dir: history.dir,
          pricing_file: history.pricing.path,
          pricing_error: history.pricing.lastError,
          repositories_available: all.map((f) => ({ repo: f.repo, file: f.file, bytes: f.bytes })),
          ...computeHistoryStats(entries, history.pricing.current()),
        });
      });
      return;
    }
    if (pathname === '/api/v1/refresh') {
      allow(['POST'], () => {
        const origin = req.headers.origin;
        if (origin !== undefined && !sameHost(origin, req.headers.host)) {
          sendError(res, 403, 'forbidden_origin', 'cross-origin refresh requests are not allowed');
          return;
        }
        const { queued, coalesced } = orchestrator.requestRefresh();
        sendJson(res, 202, { queued, coalesced, requested_at: new Date().toISOString(), operations: ['poll', 'reconcile'] });
      });
      return;
    }
    // Agent slots set on the dashboard: PUT changes them, DELETE returns to WORKFLOW.md.
    if (pathname === '/api/v1/settings/agents') {
      allow(['PUT', 'DELETE'], () => {
        if (!controlAllowed(req, res)) {
          req.resume();
          return;
        }
        respond(readJsonBody(req, res).then(async (body) => {
          if (body === undefined) return;
          const result = method === 'PUT' ? await orchestrator.updateAgentSettings(body) : await orchestrator.resetAgentSettings();
          if (result.ok) sendJson(res, 200, { changed: result.changed, limits: result.limits, requested_at: new Date().toISOString() });
          else if (result.reason === 'invalid') sendError(res, 400, 'invalid_settings', result.message);
          else sendError(res, 409, 'stopping', 'the orchestrator is shutting down');
        }));
      });
      return;
    }
    // The repository list set on the dashboard (#690/#692): POST adds one, PUT orders the list, DELETE returns to
    // GITHUB_REPOSITORY (list, pauses and order).
    if (pathname === REPOSITORIES_PATH) {
      allow(['POST', 'PUT', 'DELETE'], () => {
        if (!controlAllowed(req, res)) {
          req.resume();
          return;
        }
        respond(readJsonBody(req, res).then(async (body) => {
          if (body === undefined) return;
          const result =
            method === 'POST'
              ? await orchestrator.addRepository(body)
              : method === 'PUT'
                ? await orchestrator.updateRepositoryOrder(body)
                : await orchestrator.resetRepositories();
          sendRepositories(res, result);
        }));
      });
      return;
    }
    // One repository: DELETE …/<owner>/<name> removes it, POST …/<owner>/<name>/pause|resume|check|labels.
    if (pathname.startsWith(`${REPOSITORIES_PATH}/`)) {
      let rest: string;
      try {
        rest = decodeURIComponent(pathname.slice(REPOSITORIES_PATH.length + 1));
      } catch {
        sendError(res, 400, 'bad_request', 'malformed repository name');
        return;
      }
      const parts = rest.split('/');
      // Two parts: remove (internal action name only); three parts: one of pause|resume|check|labels.
      const action = parts.length === 2 ? 'remove' : parts.length === 3 && REPOSITORY_ACTIONS.has(parts[2] as string) ? parts[2] : undefined;
      if (action === undefined || parts[0] === '' || parts[1] === '') {
        sendError(res, 404, 'not_found', `no route for ${pathname}`);
        return;
      }
      const name = `${parts[0]}/${parts[1]}`;
      allow([action === 'remove' ? 'DELETE' : 'POST'], () => {
        if (!controlAllowed(req, res)) {
          req.resume();
          return;
        }
        respond(readJsonBody(req, res).then(async (body) => {
          if (body === undefined) return;
          const result =
            action === 'remove'
              ? await orchestrator.removeRepository(name)
              : action === 'pause'
                ? await orchestrator.pauseRepository(name)
                : action === 'resume'
                  ? await orchestrator.resumeRepository(name)
                  : action === 'check'
                    ? await orchestrator.checkRepository(name)
                    : await orchestrator.createRepositoryLabels(name);
          sendRepositories(res, result);
        }));
      });
      return;
    }
    // Pause / Resume of a model family: POST /api/v1/models/<model>/hold and /release.
    const modelRoute = /^models\/([^/]+)\/(hold|release)$/.exec(pathname.slice(API_PREFIX.length));
    if (pathname.startsWith(API_PREFIX) && modelRoute !== null) {
      allow(['POST'], () => {
        if (!controlAllowed(req, res)) return;
        let model: string;
        try {
          model = decodeURIComponent(modelRoute[1] as string);
        } catch {
          sendError(res, 400, 'bad_request', 'malformed model family');
          return;
        }
        const hold = modelRoute[2] === 'hold';
        respond((hold ? orchestrator.holdModel(model) : orchestrator.releaseModel(model)).then((result) => {
          if (result.ok) {
            sendJson(res, 202, {
              model: result.model,
              paused: hold,
              [hold ? 'stopped' : 'requeued']: result.issues,
              requested_at: new Date().toISOString(),
            });
            return;
          }
          switch (result.reason) {
            case 'unknown_model':
              sendError(res, 400, 'unknown_model', `unknown model family ${model}; use one of fable, opus, sonnet, haiku`);
              break;
            case 'already_paused':
              sendError(res, 409, 'already_paused', `model ${model} is already paused`);
              break;
            case 'not_paused':
              sendError(res, 409, 'not_paused', `model ${model} is not paused by the operator`);
              break;
            case 'stopping':
              sendError(res, 409, 'stopping', 'the orchestrator is shutting down');
              break;
          }
        }));
      });
      return;
    }
    // Sub-resources of an issue; the identifier is URL-encoded (owner%2Frepo%2312), so its slash cannot end it.
    const sub = /^(.+)\/(timeline|team|transcript|retry|pause|resume|force)$/.exec(pathname.slice(API_PREFIX.length));
    if (pathname.startsWith(API_PREFIX) && sub !== null && (sub[2] === 'retry' || sub[2] === 'pause' || sub[2] === 'resume' || sub[2] === 'force')) {
      const action = sub[2];
      allow(['POST'], () => {
        if (!controlAllowed(req, res)) return;
        let key: string;
        try {
          key = decodeURIComponent(sub[1] as string);
        } catch {
          sendError(res, 400, 'bad_request', 'malformed issue identifier');
          return;
        }
        const notFound = () => sendError(res, 404, 'issue_not_found', `issue ${key} is not known to the running orchestrator`);
        const shuttingDown = () => sendError(res, 409, 'stopping', 'the orchestrator is shutting down; restart it before retrying');
        if (action === 'pause') {
          respond(orchestrator.pauseIssue(key).then((result) => {
            if (result.ok) {
              sendJson(res, 202, { paused: true, issue_identifier: result.issueIdentifier, previous: result.previous, requested_at: new Date().toISOString() });
            } else if (result.reason === 'not_found') notFound();
            else if (result.reason === 'already_paused') sendError(res, 409, 'already_paused', `issue ${key} is already paused by the operator`);
            else sendError(res, 409, 'stopping', 'the agent of this issue is already stopping, or the orchestrator is shutting down');
          }));
          return;
        }
        if (action === 'force') {
          respond(orchestrator.forceStart(key).then((result) => {
            if (result.ok) {
              sendJson(res, 202, {
                started: true,
                issue_identifier: result.issueIdentifier,
                previous: result.previous,
                slots: result.slots,
                requested_at: new Date().toISOString(),
              });
            } else if (result.reason === 'not_found') sendError(res, 404, 'issue_not_found', result.message);
            else if (result.reason === 'model_held') sendError(res, 409, 'model_held', result.message);
            else if (result.reason === 'repository_held') sendError(res, 409, 'repository_held', result.message);
            else if (result.reason === 'tracker_error') sendError(res, 502, 'tracker_error', result.message);
            else if (result.reason === 'spawn_failed') sendError(res, 500, 'spawn_failed', result.message);
            else sendError(res, 409, result.reason, result.message);
          }));
          return;
        }
        if (action === 'resume') {
          respond(orchestrator.resumeIssue(key).then((result) => {
            if (result.ok) sendJson(res, 202, { queued: true, issue_identifier: result.issueIdentifier, requested_at: new Date().toISOString() });
            else if (result.reason === 'not_found') notFound();
            else if (result.reason === 'not_paused') sendError(res, 409, 'not_paused', `issue ${key} is not paused`);
            else sendError(res, 409, 'stopping', 'the agent of this issue is still stopping, or the orchestrator is shutting down');
          }));
          return;
        }
        respond(orchestrator.restartWorker(key).then((result) => {
          if (result.ok) {
            sendJson(res, 202, {
              queued: true,
              issue_identifier: result.issueIdentifier,
              previous: result.previous,
              requested_at: new Date().toISOString(),
            });
            return;
          }
          switch (result.reason) {
            case 'not_found':
              notFound();
              break;
            case 'running':
              sendError(res, 409, 'running', 'the worker is running; there is nothing to restart');
              break;
            case 'stopping':
              shuttingDown();
              break;
            case 'not_waiting':
              sendError(res, 409, 'not_waiting', 'the issue is not waiting for a retry or paused; there is nothing to restart');
              break;
          }
        }));
      });
      return;
    }
    if (pathname.startsWith(API_PREFIX) && sub !== null) {
      allow(['GET'], () => {
        let key: string;
        try {
          key = decodeURIComponent(sub[1] as string);
        } catch {
          sendError(res, 400, 'bad_request', 'malformed issue identifier');
          return;
        }
        const params = new URL(req.url ?? '/', 'http://localhost').searchParams;
        const number = (name: string) => {
          const value = Number(params.get(name) ?? 0);
          return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
        };
        if (sub[2] === 'timeline') {
          const timeline = orchestrator.issueTimeline(key, number('after'));
          if (timeline === null) sendError(res, 404, 'issue_not_found', `issue ${key} is neither tracked by the orchestrator nor archived`);
          else sendJson(res, 200, timeline);
          return;
        }
        if (sub[2] === 'team') {
          const team = orchestrator.issueTeam(key);
          if (team === null) sendError(res, 404, 'issue_not_found', `issue ${key} is neither tracked by the orchestrator nor archived`);
          else sendJson(res, 200, team);
          return;
        }
        const run = params.get('run') || null;
        if (params.get('format') === 'raw') {
          const file = orchestrator.issueTranscriptFile(key, run);
          if (file === null) {
            sendError(res, 404, 'not_found', `no transcript for ${key}${run === null ? '' : ` run ${run}`}`);
            return;
          }
          const stream = fs.createReadStream(file);
          stream.once('error', () => {
            if (res.headersSent) res.destroy();
            else sendError(res, 404, 'not_found', 'the transcript file cannot be read');
          });
          stream.once('open', () => {
            res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
            stream.pipe(res);
          });
          return;
        }
        const transcript = orchestrator.issueTranscript(key, run, number('from'));
        if (transcript === null) sendError(res, 404, 'issue_not_found', `issue ${key} is neither tracked by the orchestrator nor archived`);
        else sendJson(res, 200, transcript);
      });
      return;
    }
    if (pathname.startsWith(API_PREFIX) && pathname.length > API_PREFIX.length) {
      allow(['GET'], () => {
        let key: string;
        try {
          key = decodeURIComponent(pathname.slice(API_PREFIX.length));
        } catch {
          sendError(res, 400, 'bad_request', 'malformed issue identifier');
          return;
        }
        const detail = orchestrator.issueDetail(key);
        if (detail === null) sendError(res, 404, 'issue_not_found', `issue ${key} is neither tracked by the orchestrator nor archived`);
        else sendJson(res, 200, { ...detail, controls });
      });
      return;
    }
    sendError(res, 404, 'not_found', `no route for ${pathname}`);
  };

  const server = http.createServer((req, res) => {
    try {
      route(req, res);
    } catch (error) {
      logger.warn('http request failed', { path: req.url, error: errorMessage(error) });
      if (!res.headersSent) sendError(res, 500, 'internal_error', 'request failed; see the orchestrator logs');
      else res.end();
    }
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, options.host, () => {
      server.off('error', reject);
      server.on('error', (error) => logger.warn('http server error', { error: error.message }));
      const address = server.address() as AddressInfo;
      const displayHost = address.family === 'IPv6' ? `[${address.address}]` : address.address;
      resolve({
        host: address.address,
        port: address.port,
        url: `http://${displayHost}:${address.port}/`,
        close: () =>
          new Promise<void>((done) => {
            events.closeAll();
            server.closeAllConnections();
            server.close(() => done());
          }),
      });
    });
  });
}
