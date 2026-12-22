import { z } from 'zod';
import { SerialQueue } from '../../util/async.ts';
import { errorMessage } from '../../util/errors.ts';
import { TrackerError, type AgentToolContext, type AgentToolSpec, type Issue, type ToolResult } from '../types.ts';
import type { GithubProjectAdapter } from './adapter.ts';
import { assertNoGraphqlErrors } from './client.ts';
import { findMilestones, type MilestoneRef } from './milestones.ts';
import { issueRefOf, titleKey, type IssueRef } from './normalize.ts';
import {
  ADD_BLOCKED_BY_MUTATION,
  ADD_PROJECT_ITEM_MUTATION,
  CREATE_PULL_REQUEST_MUTATION,
  CREATE_SUB_ISSUE_MUTATION,
  ISSUE_BY_NUMBER_QUERY,
  ISSUE_CONTEXT_QUERY,
  REPOSITORY_QUERY,
  SET_ISSUE_MILESTONE_MUTATION,
  SET_STATUS_MUTATION,
  SUB_ISSUE_CONTEXT_QUERY,
  UPDATE_PULL_REQUEST_MUTATION,
  referenceStatesQuery,
  repositoryLabelsQuery,
} from './queries.ts';

/** The sub-issues GitHub allows under one issue. */
const SUB_ISSUES_PER_PARENT = 100;

type Json = Record<string, unknown>;

/** Stage-result markers are Symphony's alone: an agent's text must not carry one (case and spacing do not matter). */
const MARKER_START = /<!--\s*symphony:/i;

function markerProblem(text: string | undefined): ToolResult | null {
  if (text === undefined || !MARKER_START.test(text)) return null;
  return fail(
    'invalid_argument',
    'the text contains "<!-- symphony:", which is reserved for the result markers Symphony writes itself; remove that HTML comment and post again',
  );
}

/** /concept looks for these headings on the concept issue; an agent comment must not pose as one. */
const CONCEPT_HEADING = /^[ \t]*#{1,6}[ \t]*concept[ \t]+(plan|report)\b/im;

function conceptHeadingProblem(text: string): ToolResult | null {
  if (!CONCEPT_HEADING.test(text)) return null;
  return fail(
    'invalid_argument',
    'a comment on a parent issue must not use the headings "Concept Plan" or "Concept Report"; they belong to the /concept workflow',
  );
}

function obj(value: unknown): Json | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : null;
}

function nodes(connection: unknown): Json[] {
  const list = obj(connection)?.nodes;
  return Array.isArray(list) ? (list.map(obj).filter((n) => n !== null) as Json[]) : [];
}

function ok(data: unknown): ToolResult {
  return { ok: true, data };
}

function fail(category: string, message: string): ToolResult {
  return { ok: false, error: { category, message } };
}

function issueView(issue: Issue): Json {
  return {
    identifier: issue.identifier,
    title: issue.title,
    status: issue.state,
    url: issue.url,
    description: issue.description,
    labels: issue.labels,
    assignee: issue.assignee_id,
    priority: issue.priority,
    branch_name: issue.branch_name,
    blocked_by: issue.blocked_by,
    parent: issue.native_ref?.parent ?? null,
    sub_issues: issue.native_ref?.sub_issues ?? [],
    issue_state: issue.native_ref?.issue_state ?? null,
    created_at: issue.created_at?.toISOString() ?? null,
    updated_at: issue.updated_at?.toISOString() ?? null,
  };
}

const RESULT_MARKER = /<!--\s*symphony:result:v1\s+[A-Za-z0-9_-]+\s*-->/g;

/** Agents do not need the base64 payload of a stage-result marker; it only doubles the comment's size. */
function commentBody(body: string, maxChars: number | undefined): string {
  const clean = body.replace(RESULT_MARKER, '<!-- symphony:result -->');
  if (maxChars === undefined || clean.length <= maxChars) return clean;
  return `${clean.slice(0, maxChars)}… [${clean.length - maxChars} characters cut]`;
}

function isOpen(issue: Json): boolean {
  return issue.state !== 'CLOSED';
}

/** Runs a tool body on the session's issue, turning any exception into a structured failure the agent can read. */
async function guarded(context: AgentToolContext, body: (ref: IssueRef) => Promise<ToolResult>): Promise<ToolResult> {
  const ref = issueRefOf(context.issue);
  if (ref === null) return fail('invalid_context', 'this session has no GitHub project item to act on');
  try {
    return await body(ref);
  } catch (error) {
    if (error instanceof TrackerError) return fail(error.category, error.message);
    return fail('tool_error', errorMessage(error));
  }
}

/**
 * Provider-native tools for the GitHub Projects adapter (see docs/adapters/github-project.md).
 * They run in the orchestrator process with the adapter's token; the agent never sees it.
 */
export function createGithubTools(adapter: GithubProjectAdapter): AgentToolSpec[] {
  const client = adapter.client;

  const getIssue: AgentToolSpec = {
    name: 'get_issue',
    description:
      'Read the issue this session is working on from the GitHub project board: title, body, status, labels, ' +
      'assignee, blockers, the status options you can move it to, the latest 20 comments and linked pull requests. Read-only. ' +
      'Returns JSON: {issue: {identifier, title, status, url, description, labels, assignee, priority, branch_name, blocked_by, parent, sub_issues, issue_state, created_at, updated_at}, ' +
      'status_options: list of strings (names, not objects), comments: [{author, from_symphony, created_at, url, body}] oldest first (the newest is last; ' +
      'from_symphony is false for comments a human wrote), total_comments: number, ' +
      'linked_pull_requests: [{number, url, state, title, head}] (may be empty), ' +
      'branch_pull_request: {number, url, base, head_sha, body (the pull request description), comments: [{kind: comment|review|review_comment, author, created_at, url, body, path?, state?}] (latest discussion, oldest first), ' +
      'checks: {state: none|success|pending|failure, failing: [{name, state, url, log_tail?, log_error?}], pending: [names]}} ' +
      'for the open pull request from the issue branch, or null}. For up to 3 failing GitHub Actions jobs log_tail is the end of the job log ' +
      '(timestamps and ANSI codes removed, up to the last ##[error] line, at most ~6000 characters, a cut is noted in its first line): read it before you guess the cause. ' +
      'log_tail: null comes with log_error (why it could not be read): then reproduce the check with the tools in the image or report blocked, do not guess. ' +
      'Checks that are not GitHub Actions jobs have no log_tail. ' +
      'There is no gh and no GitHub token in the shell: this tool is the way to read the pull request. Other issues of the repository: get_issue_by_number. ' +
      'Stage-result markers in comment bodies are shown as <!-- symphony:result --> without their base64 payload. ' +
      'If the output is large, pass max_comment_chars to cut every comment body, the pull request description and its comments (the cut is noted in the body).',
    inputSchema: {
      max_comment_chars: z.number().int().positive().optional().describe('Cut each comment body to this many characters'),
    },
    mutates: false,
    execute: (args, context) =>
      guarded(context, async (ref) => {
        const maxChars = typeof args.max_comment_chars === 'number' ? args.max_comment_chars : undefined;
        const [fresh] = await adapter.fetchIssuesByIds([context.issue.id]);
        if (fresh === undefined) return fail('not_found', 'the issue is no longer visible on the project board');
        const [meta, viewer] = await Promise.all([adapter.meta(), adapter.viewerLogin()]);
        const [response, branchPullRequest] = await Promise.all([
          client.request<Json>(ISSUE_CONTEXT_QUERY, { issueId: ref.issueId }),
          adapter.branchPullRequest(fresh, { logTails: true }),
        ]);
        assertNoGraphqlErrors(response.errors);
        const node = obj(obj(response.data)?.node);
        return ok({
          issue: issueView(fresh),
          status_options: meta.statusOptions.map((option) => option.name),
          comments: nodes(node?.comments).map((c) => ({
            author: obj(c.author)?.login ?? null,
            from_symphony: obj(c.author)?.login === viewer,
            created_at: c.createdAt ?? null,
            url: c.url ?? null,
            body: commentBody(typeof c.body === 'string' ? c.body : '', maxChars),
          })),
          total_comments: obj(node?.comments)?.totalCount ?? null,
          linked_pull_requests: nodes(node?.closedByPullRequestsReferences).map((pr) => ({
            number: pr.number,
            url: pr.url,
            state: pr.state,
            title: pr.title,
            head: pr.headRefName,
          })),
          branch_pull_request:
            branchPullRequest === null
              ? null
              : {
                  ...branchPullRequest,
                  body: commentBody(branchPullRequest.body ?? '', maxChars),
                  comments: (branchPullRequest.comments ?? []).map((c) => ({ ...c, body: commentBody(c.body, maxChars) })),
                },
        });
      }),
  };

  const getIssueByNumber: AgentToolSpec = {
    name: 'get_issue_by_number',
    description:
      'Read another issue of the same repository by its number, for example a sibling or a related issue: title, body, state, ' +
      'status column, labels, the latest 20 comments (oldest first) and sub-issues. Read-only; issues of other repositories ' +
      'cannot be read. Returns JSON: {issue: {number, title, url, state, status, labels, description}, comments: [{author, created_at, url, body}], ' +
      'total_comments, sub_issues: [{number, title, state}]}. Pass max_comment_chars to cut the bodies.',
    inputSchema: {
      number: z.number().int().positive().describe('Issue number in the repository of this session'),
      max_comment_chars: z.number().int().positive().optional().describe('Cut the description and each comment body to this many characters'),
    },
    mutates: false,
    execute: (args, context) =>
      guarded(context, async (ref) => {
        const maxChars = typeof args.max_comment_chars === 'number' ? args.max_comment_chars : undefined;
        const [owner, name] = ref.repository.split('/');
        const response = await client.request<Json>(ISSUE_BY_NUMBER_QUERY, {
          owner,
          name,
          number: Number(args.number),
          statusField: adapter.settings.statusField,
        });
        if (Array.isArray(response.errors) && JSON.stringify(response.errors).includes('Could not resolve to an Issue')) {
          return fail('not_found', `issue #${String(args.number)} does not exist in ${ref.repository}`);
        }
        assertNoGraphqlErrors(response.errors);
        const issue = obj(obj(obj(response.data)?.repository)?.issue);
        if (issue === null) return fail('not_found', `issue #${String(args.number)} does not exist in ${ref.repository}`);
        const meta = await adapter.meta();
        const item = nodes(issue.projectItems).find((i) => obj(i.project)?.id === meta.projectId);
        const statusName = obj(item?.status)?.name;
        const status = typeof statusName === 'string' ? statusName : null;
        return ok({
          issue: {
            number: issue.number,
            title: issue.title,
            url: issue.url,
            state: issue.state,
            status,
            labels: nodes(issue.labels).map((l) => l.name),
            description: commentBody(typeof issue.body === 'string' ? issue.body : '', maxChars),
          },
          comments: nodes(issue.comments).map((c) => ({
            author: obj(c.author)?.login ?? null,
            created_at: c.createdAt ?? null,
            url: c.url ?? null,
            body: commentBody(typeof c.body === 'string' ? c.body : '', maxChars),
          })),
          total_comments: obj(issue.comments)?.totalCount ?? null,
          sub_issues: nodes(issue.subIssues).map((i) => ({ number: i.number, title: i.title, state: i.state })),
        });
      }),
  };

  const setStatus: AgentToolSpec = {
    name: 'set_status',
    description:
      'Move the issue this session is working on to another status column of the project board, for example ' +
      'from "Todo" to "In Progress" or to "Human Review" when you hand off. Use a name from status_options of get_issue.',
    inputSchema: { status: z.string().min(1).describe('Target status option name, e.g. "Human Review"') },
    mutates: true,
    transitionTarget: (args) => String(args.status),
    execute: (args, context) =>
      guarded(context, async () => {
        const change = await adapter.setStatus(context.issue, String(args.status), { checkedSha: context.transition?.check?.sha ?? null });
        return ok({
          previous_status: change.previous,
          status: change.status,
          ...(change.autoMerge !== undefined ? { auto_merge: change.autoMerge } : {}),
        });
      }),
  };

  const addComment: AgentToolSpec = {
    name: 'add_comment',
    description:
      'Post a Markdown comment on the GitHub issue this session is working on: a progress note, a summary of ' +
      'the change with the pull request link, or a question that needs a human. With `issue` the comment goes to an ' +
      'ancestor of this issue instead (its parent, the parent of that, … up to 5 levels, same repository), e.g. the ' +
      'epic or the concept issue; it then ends with a line naming this issue. No other issue is allowed.',
    inputSchema: {
      body: z.string().min(1).describe('Comment text (GitHub-flavored Markdown)'),
      issue: z.number().int().positive().optional().describe('Number of an ancestor issue (parent, epic, concept) to comment on'),
    },
    mutates: true,
    execute: (args, context) =>
      guarded(context, async () => {
        const body = String(args.body);
        const problem = markerProblem(body);
        if (problem !== null) return problem;
        const ref = issueRefOf(context.issue);
        if (args.issue === undefined || (ref !== null && args.issue === ref.number)) {
          return ok(await adapter.postComment(context.issue, body));
        }
        const headingProblem = conceptHeadingProblem(body);
        if (headingProblem !== null) return headingProblem;
        const ancestors = await adapter.ancestors(context.issue);
        const target = ancestors.find((a) => a.number === Number(args.issue));
        if (target === undefined) {
          const allowed = ancestors.map((a) => `#${a.number}`).join(', ');
          return fail(
            'invalid_argument',
            `#${String(args.issue)} is not an ancestor of ${context.issue.identifier}; ` +
              (allowed === '' ? 'this issue has no parent to comment on' : `allowed: ${allowed}`),
          );
        }
        return ok(await adapter.postComment(context.issue, `${body}\n\n<sub>aus ${context.issue.identifier}</sub>`, target.id));
      }),
  };

  const openPullRequest: AgentToolSpec = {
    name: 'open_pull_request',
    description:
      "Open a pull request in the issue's repository from a branch you have already pushed with git. If an open " +
      'pull request for that branch exists, no duplicate is created: with a body, its title and description are replaced ' +
      'by the ones you pass (call it again to refresh the description, e.g. to embed screenshots); without a body it is ' +
      'returned unchanged. Put "Closes #<issue number>" in the body to link it to the issue.' +
      (adapter.settings.baseBranch !== null ? ` Without base, it targets "${adapter.settings.baseBranch}".` : ''),
    inputSchema: {
      head: z.string().min(1).describe('Branch to merge from (already pushed to the repository)'),
      title: z.string().min(1).describe('Pull request title'),
      body: z.string().optional().describe('Pull request description (Markdown)'),
      base: z.string().optional().describe("Branch to merge into; defaults to the configured base branch, else the repository's default branch"),
      draft: z.boolean().optional().describe('Open as a draft pull request'),
    },
    mutates: true,
    execute: (args, context) =>
      guarded(context, async (ref) => {
        const [owner, name] = ref.repository.split('/');
        const head = String(args.head);
        const response = await client.request<Json>(REPOSITORY_QUERY, { owner, name, head });
        assertNoGraphqlErrors(response.errors);
        const repository = obj(obj(response.data)?.repository);
        if (repository === null || typeof repository.id !== 'string') {
          return fail('not_found', `repository ${ref.repository} is not accessible`);
        }
        const existing = nodes(repository.pullRequests)[0];
        if (existing !== undefined) {
          if (typeof args.body !== 'string') {
            return ok({ created: false, updated: false, number: existing.number, url: existing.url, title: existing.title, base: existing.baseRefName });
          }
          const updated = await client.request<Json>(UPDATE_PULL_REQUEST_MUTATION, {
            pullRequestId: existing.id,
            title: String(args.title),
            body: args.body,
          });
          if (updated.errors.length > 0) return fail('github_error', updated.errors.map((e) => e.message).join('; '));
          const pr = obj(obj(obj(updated.data)?.updatePullRequest)?.pullRequest);
          return ok({
            created: false,
            updated: true,
            number: pr?.number ?? existing.number,
            url: pr?.url ?? existing.url,
            title: pr?.title ?? String(args.title),
            base: pr?.baseRefName ?? existing.baseRefName,
          });
        }
        const base =
          typeof args.base === 'string' && args.base !== ''
            ? args.base
            : (adapter.settings.baseBranch ?? obj(repository.defaultBranchRef)?.name);
        if (typeof base !== 'string') return fail('invalid_argument', 'no base branch given and the repository has no default branch');

        const created = await client.request<Json>(CREATE_PULL_REQUEST_MUTATION, {
          repositoryId: repository.id,
          base,
          head,
          title: String(args.title),
          body: typeof args.body === 'string' ? args.body : null,
          draft: args.draft === true,
        });
        if (created.errors.length > 0) {
          // Typical causes the agent can fix: branch not pushed, no commits between base and head.
          return fail('github_error', created.errors.map((e) => e.message).join('; '));
        }
        const pr = obj(obj(obj(created.data)?.createPullRequest)?.pullRequest);
        return ok({ created: true, number: pr?.number ?? null, url: pr?.url ?? null, title: pr?.title ?? null, base });
      }),
  };

  /**
   * Creates sub-issues of the session's issue, one at a time per session. The limit and the duplicate check read the
   * issue's current sub-issues from GitHub on every call, so they hold across retries and continuation sessions.
   * With `parent` the issue becomes a sub-issue of one of those sub-issues (an epic): two levels, never deeper. The
   * limit counts the whole tree, so `parent` cannot be used to get around it.
   */
  const subIssueQueue = new SerialQueue();
  const createSubIssue: AgentToolSpec = {
    name: 'create_sub_issue',
    description:
      'Create a sub-issue of the issue this session is working on, in the same repository, and put it on the project ' +
      `board in the column "${adapter.settings.subIssueStatus}" (unless your role names another one; the result's ` +
      'status says where it landed). ' +
      'Pass parent (the number of an open sub-issue you created earlier, e.g. an epic) to create it one level deeper ' +
      'under that sub-issue instead. ' +
      'Pass blocked_by (issue numbers in the same repository) to make it wait for them: this sets GitHub\'s "blocked by" ' +
      'relationship; also write "Blocked by #<number>" in the body. Create the blocking issues first. ' +
      'If an open sub-issue with the same title already exists under the same parent it is returned instead of creating ' +
      'a duplicate (its missing blockers are still set). ' +
      'Pass milestone (a title such as "1.5.0") to put the issue into that open milestone; it is created if missing, a closed one is rejected (invalid_argument), and an existing issue keeps a different milestone (warning). ' +
      'Labels must already exist in the repository; unknown ones are reported in unknown_labels and skipped.',
    inputSchema: {
      title: z.string().min(1).max(256).describe('Issue title'),
      body: z.string().max(60_000).optional().describe('Issue description (GitHub-flavored Markdown)'),
      labels: z.array(z.string().min(1)).max(10).optional().describe('Names of existing repository labels, e.g. ["bug"]'),
      parent: z.number().int().positive().optional().describe('Number of an open sub-issue of this session\'s issue to create the new issue under'),
      blocked_by: z.array(z.number().int().positive()).max(20).optional().describe('Numbers of issues in the same repository the new issue waits for'),
      milestone: z.string().min(1).max(255).optional().describe('Title of an open milestone of the repository, e.g. "1.5.0"; created if missing, a closed one is rejected'),
    },
    mutates: true,
    createsSubIssues: true,
    execute: (args, context) =>
      guarded(context, (ref) =>
        subIssueQueue.run(async (): Promise<ToolResult> => {
          const max = context.maxSubIssues;
          if (max === undefined) return fail('not_allowed', 'this role may not create sub-issues (roles.<name>.max_sub_issues is not set)');
          const rejected = markerProblem(typeof args.body === 'string' ? args.body : undefined) ?? markerProblem(String(args.title));
          if (rejected !== null) return rejected;
          const title = String(args.title).trim();

          const response = await client.request<Json>(SUB_ISSUE_CONTEXT_QUERY, { issueId: ref.issueId });
          assertNoGraphqlErrors(response.errors);
          const root = obj(obj(response.data)?.node);
          const repositoryId = obj(root?.repository)?.id;
          if (typeof repositoryId !== 'string') return fail('not_found', `cannot read repository ${ref.repository} of the issue`);
          const children = nodes(root?.subIssues);
          // The limit counts the whole tree: the open sub-issues and the open sub-issues of those (an epic's issues).
          const used = children.filter(isOpen).length + children.reduce((sum, child) => sum + nodes(child.subIssues).filter(isOpen).length, 0);

          // Where the new issue goes: under the session's issue, or under one of its open sub-issues (`parent`).
          const parentNumber = typeof args.parent === 'number' ? args.parent : null;
          let parentId = ref.issueId;
          let siblings = children;
          if (parentNumber !== null) {
            const epic = children.find((child) => child.number === parentNumber && isOpen(child));
            if (epic === undefined || typeof epic.id !== 'string') {
              return fail(
                'invalid_argument',
                `parent #${parentNumber} is not an open sub-issue of ${ref.repository}#${ref.number}; create it first, without parent`,
              );
            }
            const epicContext = await client.request<Json>(SUB_ISSUE_CONTEXT_QUERY, { issueId: epic.id });
            assertNoGraphqlErrors(epicContext.errors);
            parentId = epic.id;
            siblings = nodes(obj(obj(epicContext.data)?.node)?.subIssues);
          }
          const open = siblings.filter(isOpen);

          const columnName = context.subIssueStatus ?? adapter.settings.subIssueStatus;
          const { option: column, meta } = await adapter.statusOption(columnName);
          const warnings: string[] = [];
          if (column === undefined) {
            warnings.push(
              `board column "${columnName}" does not exist (valid: ${meta.statusOptions.map((o) => `"${o.name}"`).join(', ')}); ` +
                'the sub-issue has no status and is not worked on until a human sets one',
            );
          }

          // Milestone: looked up before anything is created (a closed one fails the call), created lazily, set separately.
          const milestoneTitle = typeof args.milestone === 'string' ? args.milestone.trim() : null;
          if (milestoneTitle === '') return fail('invalid_argument', 'milestone is empty');
          const retry = 'the issue has no milestone, call create_sub_issue again with the same title to retry';
          let milestone: MilestoneRef | null = null;
          let milestoneCreated = false;
          let lookupFailed = false;
          const matching = (list: MilestoneRef[]): MilestoneRef[] => list.filter((m) => titleKey(m.title) === titleKey(String(milestoneTitle)));
          if (milestoneTitle !== null) {
            try {
              const found = matching(await findMilestones(client, ref.repository, { states: ['OPEN', 'CLOSED'], query: milestoneTitle }));
              milestone = found.find((m) => m.state === 'OPEN') ?? null;
              if (milestone === null && found.length > 0) {
                return fail('invalid_argument', `milestone "${milestoneTitle}" is closed in ${ref.repository}; closed milestones are not reopened: pass another milestone or none`);
              }
            } catch (error) {
              lookupFailed = true;
              warnings.push(`could not look up milestone "${milestoneTitle}": ${errorMessage(error)}; ${retry}`);
            }
          }
          /** The open milestone; creates it when missing (a 422 means someone else did: look again). Failures are warnings. */
          const ensureMilestone = async (): Promise<MilestoneRef | null> => {
            if (milestoneTitle === null || milestone !== null || lookupFailed) return milestone;
            try {
              const made = await adapter.createMilestone(ref.repository, milestoneTitle);
              if (made !== 'exists') {
                milestone = made;
                milestoneCreated = true;
                return milestone;
              }
              milestone = matching(await findMilestones(client, ref.repository, { states: ['OPEN', 'CLOSED'], query: milestoneTitle })).find((m) => m.state === 'OPEN') ?? null;
              if (milestone === null) warnings.push(`milestone "${milestoneTitle}" exists but is not open; ${retry}`);
            } catch (error) {
              lookupFailed = true;
              warnings.push(`could not create milestone "${milestoneTitle}": ${errorMessage(error)}; ${retry}`);
            }
            return milestone;
          };
          const setMilestone = async (issueId: string, number: unknown): Promise<void> => {
            if (milestone === null) return;
            try {
              const set = await client.request<Json>(SET_ISSUE_MILESTONE_MUTATION, { issueId, milestoneId: milestone.id });
              assertNoGraphqlErrors(set.errors);
            } catch (error) {
              warnings.push(`could not set milestone "${milestoneTitle}" on #${String(number)}: ${errorMessage(error)}; ${retry}`);
            }
          };

          /** Puts the issue on the board (once) and sets its column; failures after the issue exists are warnings. */
          const placeOnBoard = async (issueId: string, items: Json[]): Promise<boolean> => {
            if (items.some((item) => obj(item.project)?.id === meta.projectId)) return true; // a human may have moved it already
            try {
              const added = await client.request<Json>(ADD_PROJECT_ITEM_MUTATION, { projectId: meta.projectId, contentId: issueId });
              assertNoGraphqlErrors(added.errors);
              const itemId = obj(obj(obj(added.data)?.addProjectV2ItemById)?.item)?.id;
              if (typeof itemId !== 'string') throw new Error('GitHub returned no project item');
              if (column !== undefined) {
                const status = await client.request<Json>(SET_STATUS_MUTATION, {
                  projectId: meta.projectId,
                  itemId,
                  fieldId: meta.statusFieldId,
                  optionId: column.id,
                });
                assertNoGraphqlErrors(status.errors);
              }
              return true;
            } catch (error) {
              warnings.push(`could not put the issue on the board: ${errorMessage(error)}; call create_sub_issue again with the same title to retry`);
              return false;
            }
          };
          /**
           * Sets the "blocked by" relationships of `issue` (GitHub's own, next to the text line in the body). Numbers that
           * are no issue of this repository (a typo, a pull request) are reported, not set. Failures are warnings.
           */
          const requested = Array.isArray(args.blocked_by) ? args.blocked_by.map(Number) : [];
          const linkBlockers = async (issue: Json): Promise<{ linked: number[]; unknown: number[] }> => {
            const linked: number[] = [];
            const unknown: number[] = [];
            try {
              const present = new Set(nodes(issue.blockedBy).map((blocker) => blocker.number));
              const numbers = [...new Set(requested)].filter((number) => number !== issue.number);
              if (numbers.length === 0) return { linked, unknown };
              const { query, variables } = referenceStatesQuery(numbers.map((number) => ({ repository: ref.repository, number })));
              const found = await client.request<Json>(query, variables);
              // Unknown numbers come back as NOT_FOUND with a null entry.
              assertNoGraphqlErrors(found.errors, (error) => error.type === 'NOT_FOUND' && String(error.path?.[0] ?? '').startsWith('ref'));
              for (const [index, number] of numbers.entries()) {
                const target = obj(obj(obj(found.data)?.[`ref${index}`])?.issueOrPullRequest);
                if (target === null || target.__typename !== 'Issue' || typeof target.id !== 'string') {
                  unknown.push(number);
                  continue;
                }
                if (!present.has(number)) {
                  try {
                    const added = await client.request<Json>(ADD_BLOCKED_BY_MUTATION, { issueId: String(issue.id), blockingIssueId: target.id });
                    assertNoGraphqlErrors(added.errors);
                  } catch (error) {
                    warnings.push(`could not set "blocked by #${number}": ${errorMessage(error)}; call create_sub_issue again with the same title to retry`);
                    continue;
                  }
                }
                linked.push(number);
              }
            } catch (error) {
              warnings.push(`could not set the "blocked by" relationships: ${errorMessage(error)}; call create_sub_issue again with the same title to retry`);
            }
            return { linked, unknown };
          };
          /** What `parent` and `blocked_by` add to the result; nothing for a call without them. */
          const relations = async (issue: Json): Promise<Json> => {
            const extra: Json = {};
            if (milestoneTitle !== null) {
              extra.milestone = milestone === null ? null : { title: milestone.title, number: milestone.number, url: milestone.url, created: milestoneCreated };
            }
            if (parentNumber !== null) extra.parent = parentNumber;
            if (requested.length > 0) {
              const { linked, unknown } = await linkBlockers(issue);
              extra.blocked_by = linked;
              extra.unknown_blockers = unknown;
            }
            return extra;
          };
          const result = (created: boolean, issue: Json, onBoard: boolean, unknownLabels: string[], count: number, extra: Json): ToolResult =>
            ok({
              created,
              number: issue.number ?? null,
              identifier: typeof issue.number === 'number' ? `${ref.repository}#${issue.number}` : null,
              url: issue.url ?? null,
              status: column?.name ?? null,
              on_board: onBoard,
              unknown_labels: unknownLabels,
              remaining: Math.max(0, max - count),
              ...extra,
              ...(warnings.length > 0 ? { warnings } : {}),
            });

          const existing = open.find((sub) => titleKey(sub.title) === titleKey(title));
          if (existing !== undefined) {
            const current = obj(existing.milestone);
            if (milestoneTitle !== null) {
              if (current === null) {
                if (await ensureMilestone()) await setMilestone(String(existing.id), existing.number);
              } else if (titleKey(String(current.title)) !== titleKey(milestoneTitle)) {
                warnings.push(`#${String(existing.number)} keeps its milestone "${String(current.title)}" (requested "${milestoneTitle}")`);
              } else if (milestone === null && typeof current.id === 'string') {
                milestone = { id: current.id, number: Number(current.number), title: String(current.title), state: 'OPEN', url: '' };
              }
            }
            const onBoard = await placeOnBoard(String(existing.id), nodes(existing.projectItems));
            return result(false, existing, onBoard, [], used, await relations(existing));
          }
          if (used >= max) {
            return fail('limit_reached', `this issue already has ${used} open sub-issues (limit ${max}); put the rest into the report instead`);
          }
          // GitHub's own maximum per issue (closed sub-issues count too); only reachable with a tree limit above it.
          if (siblings.length >= SUB_ISSUES_PER_PARENT) {
            const full = parentNumber === null ? 'this issue' : `#${parentNumber}`;
            return fail('limit_reached', `${full} already has ${SUB_ISSUES_PER_PARENT} sub-issues, GitHub's maximum per issue; create the rest under another parent (see \`parent\`) or put them into the report`);
          }

          const unknownLabels: string[] = [];
          const labelIds: string[] = [];
          const wanted = Array.isArray(args.labels) ? [...new Set(args.labels.map(String))] : [];
          if (wanted.length > 0) {
            const { query, variables } = repositoryLabelsQuery(ref.repository, wanted);
            const found = await client.request<Json>(query, variables);
            assertNoGraphqlErrors(found.errors);
            const repository = obj(obj(found.data)?.repository);
            wanted.forEach((label, index) => {
              const id = obj(repository?.[`l${index}`])?.id;
              if (typeof id === 'string') labelIds.push(id);
              else unknownLabels.push(label);
            });
          }

          await ensureMilestone();
          const created = await client.request<Json>(CREATE_SUB_ISSUE_MUTATION, {
            repositoryId,
            parentId,
            title,
            body: typeof args.body === 'string' ? args.body : null,
            labelIds,
          });
          if (created.errors.length > 0) return fail('github_error', created.errors.map((e) => e.message).join('; '));
          const issue = obj(obj(obj(created.data)?.createIssue)?.issue);
          if (issue === null || typeof issue.id !== 'string') return fail('tracker_response', 'GitHub created no issue');
          const onBoard = await placeOnBoard(issue.id, []);
          await setMilestone(issue.id, issue.number);
          return result(true, issue, onBoard, unknownLabels, used + 1, await relations(issue));
        }),
      ),
  };

  /** Merges the version bump and the base branch into the default branch and tags the release (`release.ts`). */
  const releaseQueue = new SerialQueue();
  const publishReleaseTool: AgentToolSpec = {
    name: 'publish_release',
    description:
      'Publish a release of the issue\'s repository once the version bump is pushed and its pull request into the base ' +
      'branch is open. Symphony merges that pull request when its checks pass, merges the base branch into the default ' +
      'branch with a pull request "Release vX.Y.Z", then creates the tag vX.Y.Z and the GitHub release with your notes. ' +
      'The bump may only change the files you list and CHANGELOG.md. Every step is skipped when it is already done, so ' +
      'calling it again with the same arguments continues where it stopped. Result status: published (Symphony posted ' +
      'the release report, closed the issue and moved it to the done column), pending (checks still running: call ' +
      'again), failed (reason says why; nothing after the failed step happened). In a repository with the configured ' +
      'staging branch it only prepares the release: pull_request then goes from release/vX.Y.Z (the staging branch plus the ' +
      'bump) into the default branch, and the result is prepared: a human merges it and pushes the tag.',
    inputSchema: {
      version: z.string().min(1).describe('The new version, X.Y.Z or vX.Y.Z; must be higher than the last v* tag'),
      pull_request: z.number().int().positive().describe('Number of the version-bump pull request into the base branch (with a staging branch: into the default branch)'),
      notes: z.string().min(1).describe('Release notes (Markdown): body of the release pull request and of the GitHub release'),
      files: z.array(z.string().min(1)).describe('The version files the bump changes besides CHANGELOG.md (e.g. package.json, package-lock.json)'),
    },
    mutates: true,
    publishesReleases: true,
    execute: (args, context) =>
      guarded(context, (ref) =>
        releaseQueue.run(async () => {
          if (adapter.settings.release === null) {
            return fail('not_allowed', 'releases are off: set tracker.provider.release.enabled (SYMPHONY_RELEASE_ENABLED=true) to let a role publish them');
          }
          const problem = markerProblem(String(args.notes ?? ''));
          if (problem !== null) return problem;
          const result = await adapter.publishRelease(context.issue, {
            repository: ref.repository,
            issueNumber: ref.number,
            version: String(args.version),
            pullRequest: Number(args.pull_request),
            notes: String(args.notes),
            files: Array.isArray(args.files) ? args.files.map(String) : [],
          });
          return ok(result);
        }),
      ),
  };

  /** Merges a snapshot of the base branch into the staging branch (`staging.ts`). */
  const publishStagingTool: AgentToolSpec = {
    name: 'publish_staging',
    description:
      'Bring everything merged into the base branch to the staging branch as one package. Symphony takes a snapshot of ' +
      'the base branch, opens a pull request into the staging branch with your notes, and merges it when its checks pass; ' +
      'the repository then deploys staging itself. You push nothing. Calling it again with the same arguments continues ' +
      'where it stopped. Result status: published (Symphony posted the report, closed the issue and moved it to the done ' +
      'column), pending (checks still running: call again), failed (reason says why; nothing was merged).',
    inputSchema: {
      title: z.string().min(1).max(200).describe('Title of the pull request, one line, e.g. "Staging: 12 changes since v1.3.0"'),
      notes: z.string().min(1).describe('Overview of the package (Markdown): body of the pull request and part of the report'),
    },
    mutates: true,
    publishesStaging: true,
    execute: (args, context) =>
      guarded(context, (ref) =>
        releaseQueue.run(async () => {
          if (adapter.settings.staging === null) {
            return fail('not_allowed', 'staging is off: set tracker.provider.staging.enabled (SYMPHONY_STAGING_ENABLED=true) to let a role merge into the staging branch');
          }
          const problem = markerProblem(String(args.notes ?? ''));
          if (problem !== null) return problem;
          return ok(
            await adapter.publishStaging(context.issue, {
              repository: ref.repository,
              issueNumber: ref.number,
              title: String(args.title),
              notes: String(args.notes),
            }),
          );
        }),
      ),
  };

  const mockupQueue = new SerialQueue();
  const publishMockupImagesTool: AgentToolSpec = {
    name: 'publish_mockup_images',
    description:
      'Render HTML mockups of the concept as PNG images (1440 px wide, full page, offline: only files of the concept ' +
      'folder load) and commit each image next to its HTML file, on the branch symphony/concept-images-<issue> with a ' +
      'pull request into the base branch. An HTML file with an image of the same name next to it is not rendered ' +
      '(status existing). Embed every other image by its commit: ' +
      'https://github.com/<owner>/<repo>/blob/<commit>/<path>?raw=true. Calling it again with unchanged HTML commits ' +
      'nothing and returns the same commit (status unchanged). Per file: html, path, status rendered | unchanged | ' +
      'existing | failed, commit, local_path (open it with Read to check the image) and reason (failed). With merge: ' +
      'true, after all issues are created: merges the pull request of the images once its checks pass, or leaves it ' +
      'open for a human (pull_request.note says why).',
    inputSchema: {
      concept_dir: z.string().max(500).optional().describe('Folder of the concept, relative to the repository root, e.g. "docs/concepts/shop"; required without merge'),
      paths: z.array(z.string().min(1).max(500)).max(50).optional().describe('HTML mockups relative to the repository root, below concept_dir, e.g. ["docs/concepts/shop/checkout.html"]'),
      merge: z.boolean().optional().describe('true: merge the pull request of the images instead of rendering'),
    },
    mutates: true,
    publishesMockups: true,
    execute: (args, context) =>
      guarded(context, () =>
        mockupQueue.run(async () => {
          if (adapter.settings.mockups === null) {
            return fail('not_allowed', 'mockup images are off: set tracker.provider.mockups.enabled (SYMPHONY_MOCKUPS_ENABLED=true) to let /concept render HTML mockups');
          }
          const merge = args.merge === true;
          const paths = Array.isArray(args.paths) ? args.paths.map(String) : [];
          const conceptDir = typeof args.concept_dir === 'string' ? args.concept_dir.trim() : '';
          if (!merge && (conceptDir === '' || paths.length === 0)) {
            return fail('invalid_argument', 'pass concept_dir and at least one HTML file in paths, or merge: true');
          }
          if (!merge && (context.workspacePath === undefined || context.workspacePath === '')) {
            return fail('invalid_context', 'publish_mockup_images needs the workspace of the session to read the mockups');
          }
          return ok(await adapter.publishMockupImages(context.issue, { workspacePath: context.workspacePath ?? '', conceptDir, paths, merge }));
        }),
      ),
  };

  const listMilestones: AgentToolSpec = {
    name: 'list_milestones',
    description: "List the milestones of the issue's repository (newest first, at most 100): title, number, state OPEN or CLOSED, url. Read-only.",
    inputSchema: { state: z.enum(['open', 'closed', 'all']).optional().describe('Which milestones to list; default open') },
    mutates: false,
    execute: (args, context) =>
      guarded(context, async (ref) => {
        const states: Array<'OPEN' | 'CLOSED'> = args.state === 'closed' ? ['CLOSED'] : args.state === 'all' ? ['OPEN', 'CLOSED'] : ['OPEN'];
        const found = await findMilestones(client, ref.repository, { states });
        return ok({ milestones: found.map((m) => ({ title: m.title, number: m.number, state: m.state, url: m.url })) });
      }),
  };

  return [getIssue, getIssueByNumber, listMilestones, setStatus, addComment, openPullRequest, createSubIssue, publishReleaseTool, publishStagingTool, ...(adapter.settings.mockups !== null ? [publishMockupImagesTool] : [])];
}
