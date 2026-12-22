import { GithubRestError, type GithubRestClient } from '../../repo-init/github-rest.ts';
import { STANDARD_LABELS, createLabel, planLabelChanges } from '../../repo-init/labels.ts';
import { errorMessage } from '../../util/errors.ts';
import type {
  RepositoryAccessReason,
  RepositoryPermission,
  RepositorySetupCheck,
  RepositorySetupHint,
  StandardLabelsResult,
} from '../types.ts';

export interface RepositorySetupDeps {
  github: Pick<GithubRestClient, 'getRepository' | 'listLabels'>;
  /** Title and URL of the board; rejects when it cannot be read. */
  board: () => Promise<{ title: string; url: string | null }>;
  /** Whether an issue of the repository is on the board; null when unknown. */
  repositoryOnBoard: (name: string) => Promise<boolean | null>;
  now?: () => Date;
}

type Rights = NonNullable<Awaited<ReturnType<GithubRestClient['getRepository']>>['permissions']>;

export function permissionOf(rights: Rights | null): RepositoryPermission {
  if (rights === null) return 'none';
  if (rights.admin) return 'admin';
  if (rights.maintain) return 'maintain';
  if (rights.push) return 'write';
  if (rights.triage) return 'triage';
  if (rights.pull) return 'read';
  return 'none';
}

interface Access {
  repository: string;
  access: RepositorySetupCheck['access'];
}

function denied(repository: string, permission: RepositoryPermission, reason: RepositoryAccessReason, message: string): Access {
  return { repository, access: { ok: false, permission, reason, message } };
}

async function accessOf(github: RepositorySetupDeps['github'], input: string): Promise<Access> {
  let found: Awaited<ReturnType<RepositorySetupDeps['github']['getRepository']>>;
  try {
    found = await github.getRepository(input);
  } catch (error) {
    if (error instanceof GithubRestError && !error.rateLimited) {
      if (error.status === 404) return denied(input, 'none', 'not_found', `${input} does not exist or the token account cannot see it`);
      if (error.status === 401 || error.status === 403) return denied(input, 'none', 'forbidden', `GitHub denied the token account access to ${input}`);
    }
    throw error;
  }
  const repository = found.fullName;
  const permission = permissionOf(found.permissions);
  if (found.archived) {
    return denied(repository, permission, 'archived', `${repository} is archived; unarchive it so issues can be commented and labelled`);
  }
  if (found.permissions?.push !== true) {
    return denied(
      repository,
      permission,
      'read_only',
      `the token account has only read access to ${repository}; write access is needed for comments, labels and pushes`,
    );
  }
  if (!found.hasIssues) {
    return denied(repository, permission, 'issues_disabled', `issues are turned off in ${repository}; turn them on in the repository settings`);
  }
  return { repository, access: { ok: true, permission, reason: null, message: `the token account has ${permission} access to ${repository}` } };
}

/** Checks access, board and standard labels of a repository. Network, server and rate-limit errors are thrown, not reported as missing access. */
export async function checkRepositorySetup(deps: RepositorySetupDeps, input: string): Promise<RepositorySetupCheck> {
  const { repository, access } = await accessOf(deps.github, input);

  const board: RepositorySetupCheck['board'] = { reachable: false, title: null, url: null, has_issues: null };
  try {
    const info = await deps.board();
    board.reachable = true;
    board.title = info.title;
    board.url = info.url;
    board.has_issues = await deps.repositoryOnBoard(repository);
  } catch {
    board.reachable = false;
    board.has_issues = null;
  }

  let labels: RepositorySetupCheck['labels'] = null;
  if (access.ok) {
    const plan = planLabelChanges(await deps.github.listLabels(repository), STANDARD_LABELS);
    labels = { missing: plan.filter((change) => change.kind === 'create').map((change) => change.label.name) };
  }

  const hints: RepositorySetupHint[] = [];
  if (labels !== null && labels.missing.length > 0) hints.push('labels_missing');
  if (board.has_issues === false) hints.push('board_empty');
  if (!board.reachable) hints.push('board_unreachable');

  return { repository, checked_at: (deps.now?.() ?? new Date()).toISOString(), access, board, labels, hints };
}

/** Creates the standard labels the repository lacks, one by one; existing labels are never changed. */
export async function createMissingLabels(
  github: Pick<GithubRestClient, 'listLabels' | 'createLabel' | 'getLabel'>,
  repository: string,
): Promise<StandardLabelsResult> {
  const result: StandardLabelsResult = { created: [], failures: [] };
  for (const change of planLabelChanges(await github.listLabels(repository), STANDARD_LABELS)) {
    if (change.kind !== 'create') continue;
    try {
      if (await createLabel(github, repository, change.label)) result.created.push(change.label.name);
    } catch (error) {
      result.failures.push(`${change.label.name} (${errorMessage(error)})`);
    }
  }
  return result;
}
