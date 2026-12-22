/** GraphQL documents for the GitHub Projects (v2) adapter. Field names verified against the live schema. */

export const PROJECT_META_QUERY = /* GraphQL */ `
  query SymphonyProjectMeta($owner: String!, $number: Int!, $statusField: String!, $priorityField: String!, $withPriority: Boolean!) {
    repositoryOwner(login: $owner) {
      __typename
      ... on ProjectV2Owner {
        projectV2(number: $number) {
          id
          title
          url
          closed
          statusField: field(name: $statusField) {
            __typename
            ... on ProjectV2SingleSelectField { id name options { id name } }
          }
          priorityField: field(name: $priorityField) @include(if: $withPriority) {
            __typename
            ... on ProjectV2SingleSelectField { id name options { id name } }
            ... on ProjectV2Field { id name dataType }
          }
        }
      }
    }
  }
`;

/** Cheap pass over the board (no nested connections): just enough to pick candidates. */
export const PROJECT_ITEMS_QUERY = /* GraphQL */ `
  query SymphonyProjectItems($projectId: ID!, $after: String, $statusField: String!) {
    node(id: $projectId) {
      ... on ProjectV2 {
        items(first: 100, after: $after, archivedStates: [NOT_ARCHIVED]) {
          pageInfo { hasNextPage endCursor }
          nodes {
            id
            isArchived
            updatedAt
            status: fieldValueByName(name: $statusField) {
              ... on ProjectV2ItemFieldSingleSelectValue { name optionId }
            }
            content {
              __typename
              ... on Issue { updatedAt repository { nameWithOwner } }
            }
          }
        }
      }
    }
  }
`;

/** Full snapshots for specific project items (candidate details and ID refresh). */
export const ITEM_DETAILS_QUERY = /* GraphQL */ `
  query SymphonyItemDetails($ids: [ID!]!, $statusField: String!, $priorityField: String!, $withPriority: Boolean!) {
    nodes(ids: $ids) {
      __typename
      ... on ProjectV2Item {
        id
        isArchived
        project { id }
        status: fieldValueByName(name: $statusField) {
          ... on ProjectV2ItemFieldSingleSelectValue { name optionId updatedAt }
        }
        priority: fieldValueByName(name: $priorityField) @include(if: $withPriority) {
          __typename
          ... on ProjectV2ItemFieldSingleSelectValue { name optionId }
          ... on ProjectV2ItemFieldNumberValue { number }
        }
        content {
          __typename
          ... on Issue {
            id
            number
            title
            body
            url
            state
            createdAt
            updatedAt
            repository { nameWithOwner }
            labels(first: 100) { nodes { name } }
            assignees(first: 20) { nodes { login } }
            linkedBranches(first: 1) { nodes { ref { name } } }
            blockedBy(first: 50) { nodes { id number state repository { nameWithOwner } subIssuesSummary { total completed } } }
            parent { number title state repository { nameWithOwner } }
            subIssues(first: 100) { nodes { number title state stateReason repository { nameWithOwner } } }
          }
        }
      }
    }
  }
`;

/**
 * States of issues or pull requests referenced in issue text ("blocked by #12"), one alias per
 * reference. Numbers are validated integers; owner and name travel as variables.
 */
export function referenceStatesQuery(references: Array<{ repository: string; number: number }>): {
  query: string;
  variables: Record<string, string>;
} {
  const variables: Record<string, string> = {};
  const params: string[] = [];
  const fields: string[] = [];
  references.forEach((reference, index) => {
    const [owner, name] = reference.repository.split('/');
    if (!Number.isSafeInteger(reference.number)) throw new Error(`invalid issue number ${reference.number}`);
    variables[`o${index}`] = owner ?? '';
    variables[`n${index}`] = name ?? '';
    params.push(`$o${index}: String!`, `$n${index}: String!`);
    fields.push(
      `ref${index}: repository(owner: $o${index}, name: $n${index}) { issueOrPullRequest(number: ${reference.number}) { ` +
        '__typename ... on Issue { id number state subIssuesSummary { total completed } } ... on PullRequest { id number state } } }',
    );
  });
  return { query: `query SymphonyReferences(${params.join(', ')}) {\n  ${fields.join('\n  ')}\n}`, variables };
}

export const ISSUE_CONTEXT_QUERY = /* GraphQL */ `
  query SymphonyIssueContext($issueId: ID!) {
    node(id: $issueId) {
      ... on Issue {
        comments(last: 20) {
          totalCount
          nodes { author { login } createdAt url body }
        }
        closedByPullRequestsReferences(first: 10, includeClosedPrs: true) {
          nodes { number url state title headRefName }
        }
      }
    }
  }
`;

/** One page of an issue's comments, oldest first; 100 is the most GitHub allows per page. `author` is null for deleted accounts. */
export const ISSUE_COMMENTS_QUERY = /* GraphQL */ `
  query SymphonyIssueComments($issueId: ID!, $after: String) {
    node(id: $issueId) {
      ... on Issue {
        comments(first: 100, after: $after) {
          pageInfo { hasNextPage endCursor }
          nodes { author { login } createdAt url body }
        }
      }
    }
  }
`;

/** Rendered HTML of the description and the comments: for private repositories its image URLs are signed. */
export const ISSUE_ATTACHMENTS_QUERY = /* GraphQL */ `
  query SymphonyIssueAttachments($issueId: ID!, $after: String) {
    node(id: $issueId) {
      ... on Issue {
        bodyHTML
        comments(first: 100, after: $after) {
          pageInfo { hasNextPage endCursor }
          nodes { url bodyHTML }
        }
      }
    }
  }
`;

/** The account the token belongs to. */
export const VIEWER_QUERY = /* GraphQL */ `
  query SymphonyViewer {
    viewer { login }
  }
`;

export const REPOSITORY_QUERY = /* GraphQL */ `
  query SymphonyRepository($owner: String!, $name: String!, $head: String!) {
    repository(owner: $owner, name: $name) {
      id
      defaultBranchRef { name }
      pullRequests(headRefName: $head, states: [OPEN], first: 1) {
        nodes { id number url title baseRefName headRefName isDraft }
      }
    }
  }
`;

export const SET_STATUS_MUTATION = /* GraphQL */ `
  mutation SymphonySetStatus($projectId: ID!, $itemId: ID!, $fieldId: ID!, $optionId: String!) {
    updateProjectV2ItemFieldValue(
      input: { projectId: $projectId, itemId: $itemId, fieldId: $fieldId, value: { singleSelectOptionId: $optionId } }
    ) {
      projectV2Item { id }
    }
  }
`;

export const ADD_COMMENT_MUTATION = /* GraphQL */ `
  mutation SymphonyAddComment($subjectId: ID!, $body: String!) {
    addComment(input: { subjectId: $subjectId, body: $body }) {
      commentEdge { node { url } }
    }
  }
`;

export const UPDATE_ISSUE_BODY_MUTATION = /* GraphQL */ `
  mutation SymphonyUpdateIssueBody($issueId: ID!, $body: String!) {
    updateIssue(input: { id: $issueId, body: $body }) {
      issue { id }
    }
  }
`;

export const CREATE_PULL_REQUEST_MUTATION = /* GraphQL */ `
  mutation SymphonyCreatePullRequest($repositoryId: ID!, $base: String!, $head: String!, $title: String!, $body: String, $draft: Boolean) {
    createPullRequest(
      input: { repositoryId: $repositoryId, baseRefName: $base, headRefName: $head, title: $title, body: $body, draft: $draft }
    ) {
      pullRequest { number url title isDraft }
    }
  }
`;

export const UPDATE_PULL_REQUEST_MUTATION = /* GraphQL */ `
  mutation SymphonyUpdatePullRequest($pullRequestId: ID!, $title: String!, $body: String!) {
    updatePullRequest(input: { pullRequestId: $pullRequestId, title: $title, body: $body }) {
      pullRequest { number url title baseRefName }
    }
  }
`;

/**
 * The issue's repository and its sub-issues (at most 100 on GitHub) with their items on any project board, their
 * "blocked by" relationships and the states of their own sub-issues (the second level `create_sub_issue` counts).
 */
export const SUB_ISSUE_CONTEXT_QUERY = /* GraphQL */ `
  query SymphonySubIssueContext($issueId: ID!) {
    node(id: $issueId) {
      ... on Issue {
        repository { id nameWithOwner }
        subIssues(first: 100) {
          nodes {
            id number title state url
            milestone { id number title }
            projectItems(first: 20) { nodes { id project { id } } }
            blockedBy(first: 50) { nodes { number } }
            subIssues(first: 100) { nodes { state } }
          }
        }
      }
    }
  }
`;

/**
 * The repository id and the ids of labels by name, one alias per name (`l0`, `l1`, …); a label that does not exist comes
 * back as null. Owner, repository and names travel as variables.
 */
export function repositoryLabelsQuery(repository: string, names: string[]): { query: string; variables: Record<string, string> } {
  const [owner, name] = repository.split('/');
  const variables: Record<string, string> = { owner: owner ?? '', name: name ?? '' };
  const params = ['$owner: String!', '$name: String!'];
  const fields = names.map((label, index) => {
    variables[`l${index}`] = label;
    params.push(`$l${index}: String!`);
    return `l${index}: label(name: $l${index}) { id name }`;
  });
  return { query: `query SymphonyLabels(${params.join(', ')}) {\n  repository(owner: $owner, name: $name) {\n    id\n    ${fields.join('\n    ')}\n  }\n}`, variables };
}

export const CREATE_LABEL_MUTATION = /* GraphQL */ `
  mutation SymphonyCreateLabel($repositoryId: ID!, $name: String!, $color: String!, $description: String) {
    createLabel(input: { repositoryId: $repositoryId, name: $name, color: $color, description: $description }) {
      label { id name }
    }
  }
`;

/** Takes label ids; adding a label the issue already carries is a no-op. */
export const ADD_LABELS_MUTATION = /* GraphQL */ `
  mutation SymphonyAddLabels($labelableId: ID!, $labelIds: [ID!]!) {
    addLabelsToLabelable(input: { labelableId: $labelableId, labelIds: $labelIds }) { clientMutationId }
  }
`;

/** Takes label ids; removing a label the issue does not carry is a no-op. */
export const REMOVE_LABELS_MUTATION = /* GraphQL */ `
  mutation SymphonyRemoveLabels($labelableId: ID!, $labelIds: [ID!]!) {
    removeLabelsFromLabelable(input: { labelableId: $labelableId, labelIds: $labelIds }) { clientMutationId }
  }
`;

/** Creates an issue and links it as a sub-issue of `parentId` in one step. */
export const CREATE_SUB_ISSUE_MUTATION = /* GraphQL */ `
  mutation SymphonyCreateSubIssue($repositoryId: ID!, $parentId: ID!, $title: String!, $body: String, $labelIds: [ID!]) {
    createIssue(input: { repositoryId: $repositoryId, parentIssueId: $parentId, title: $title, body: $body, labelIds: $labelIds }) {
      issue { id number url }
    }
  }
`;

/** Sets GitHub's "blocked by" relationship: `issueId` waits for `blockingIssueId`. */
export const ADD_BLOCKED_BY_MUTATION = /* GraphQL */ `
  mutation SymphonyAddBlockedBy($issueId: ID!, $blockingIssueId: ID!) {
    addBlockedBy(input: { issueId: $issueId, blockingIssueId: $blockingIssueId }) {
      issue { number }
    }
  }
`;

export const ADD_PROJECT_ITEM_MUTATION = /* GraphQL */ `
  mutation SymphonyAddProjectItem($projectId: ID!, $contentId: ID!) {
    addProjectV2ItemById(input: { projectId: $projectId, contentId: $contentId }) {
      item { id }
    }
  }
`;

/**
 * The checks of a pull request's head commit: `statusCheckRollup` lists check runs (GitHub Actions, apps) and commit
 * statuses (`symphony/<check>`, other CI) together. Evaluated by `evaluateRollup` (checks.ts).
 */
const CHECK_ROLLUP_FIELDS = /* GraphQL */ `
  commits(last: 1) {
    nodes {
      commit {
        oid
        statusCheckRollup {
          state
          contexts(first: 100) {
            totalCount
            nodes {
              __typename
              ... on CheckRun { name status conclusion detailsUrl annotations(first: 3) { nodes { message } } }
              ... on StatusContext { context state description targetUrl }
            }
          }
        }
      }
    }
  }
`;

/**
 * What `auto_merge` needs to decide: the default branch, the issue's labels and the open pull request from the issue's
 * branch into the base branch, with the checks of its head commit.
 */
export const MERGE_CANDIDATE_QUERY = /* GraphQL */ `
  query SymphonyMergeCandidate($owner: String!, $name: String!, $number: Int!, $head: String!, $base: String!) {
    repository(owner: $owner, name: $name) {
      defaultBranchRef { name }
      issue(number: $number) { labels(first: 50) { nodes { name } } }
      pullRequests(headRefName: $head, baseRefName: $base, states: [OPEN], first: 1) {
        nodes {
          id number url title isDraft headRefOid mergeable labels(first: 50) { nodes { name } }
          ${CHECK_ROLLUP_FIELDS}
        }
      }
    }
  }
`;

/** The open pull request from a branch with the checks of its head commit, for `get_issue` (`branch_pull_request`). */
export const BRANCH_PULL_REQUEST_QUERY = /* GraphQL */ `
  query SymphonyBranchPullRequest($owner: String!, $name: String!, $head: String!) {
    repository(owner: $owner, name: $name) {
      pullRequests(headRefName: $head, states: [OPEN], first: 1) {
        nodes {
          number url baseRefName headRefOid body
          comments(last: 10) { nodes { author { login } createdAt url body } }
          reviews(last: 10) { nodes { author { login } submittedAt url body state } }
          reviewThreads(last: 10) { nodes { comments(last: 5) { nodes { author { login } createdAt url body path } } } }
          ${CHECK_ROLLUP_FIELDS}
        }
      }
    }
  }
`;

/** Any issue of the repository by number (read-only, `get_issue_by_number`): text, labels, status, latest comments, sub-issues. */
export const ISSUE_BY_NUMBER_QUERY = /* GraphQL */ `
  query SymphonyIssueByNumber($owner: String!, $name: String!, $number: Int!, $statusField: String!) {
    repository(owner: $owner, name: $name) {
      issue(number: $number) {
        number title body state url
        labels(first: 50) { nodes { name } }
        projectItems(first: 5) {
          nodes { project { id } status: fieldValueByName(name: $statusField) { ... on ProjectV2ItemFieldSingleSelectValue { name } } }
        }
        comments(last: 20) { totalCount nodes { author { login } createdAt url body } }
        subIssues(first: 50) { nodes { number title state } }
      }
    }
  }
`;

/** Merges only the head that was read (`expectedHeadOid`), so a later push is never merged unchecked. */
export const MERGE_PULL_REQUEST_MUTATION = /* GraphQL */ `
  mutation SymphonyMergePullRequest($pullRequestId: ID!, $expectedHeadOid: GitObjectID!, $method: PullRequestMergeMethod!, $headline: String, $body: String) {
    mergePullRequest(input: { pullRequestId: $pullRequestId, expectedHeadOid: $expectedHeadOid, mergeMethod: $method, commitHeadline: $headline, commitBody: $body }) {
      pullRequest { number merged }
    }
  }
`;

/** GitHub closes issues named by "Closes #N" only for merges into the default branch, so `auto_merge` closes them. */
export const CLOSE_ISSUE_MUTATION = /* GraphQL */ `
  mutation SymphonyCloseIssue($issueId: ID!) {
    closeIssue(input: { issueId: $issueId, stateReason: COMPLETED }) {
      issue { number state }
    }
  }
`;

export const ISSUE_PARENT_QUERY = /* GraphQL */ `
  query SymphonyIssueParent($issueId: ID!) {
    node(id: $issueId) {
      ... on Issue {
        parent { id number title repository { nameWithOwner } }
      }
    }
  }
`;

/**
 * What `publish_release` checks first: the default branch, the release issue's labels, whether the tag or its GitHub
 * release exist, and the newest tags (the highest version among them is the last release).
 */
export const RELEASE_REPOSITORY_QUERY = /* GraphQL */ `
  query SymphonyReleaseRepository($owner: String!, $name: String!, $issue: Int!, $tag: String!, $qualifiedTag: String!) {
    repository(owner: $owner, name: $name) {
      id
      defaultBranchRef { name }
      issue(number: $issue) { labels(first: 50) { nodes { name } } }
      release(tagName: $tag) { url }
      ref(qualifiedName: $qualifiedTag) { name }
      refs(refPrefix: "refs/tags/", first: 100, orderBy: { field: TAG_COMMIT_DATE, direction: DESC }) { nodes { name } }
    }
  }
`;

/** One pull request of a release: state, branches, changed files and the checks of its head. */
export const RELEASE_PULL_REQUEST_QUERY = /* GraphQL */ `
  query SymphonyReleasePullRequest($owner: String!, $name: String!, $number: Int!) {
    repository(owner: $owner, name: $name) {
      pullRequest(number: $number) {
        id number url title state merged isDraft createdAt baseRefName headRefName headRefOid mergeable
        mergeCommit { oid }
        labels(first: 50) { nodes { name } }
        files(first: 100) { totalCount nodes { path } }
        ${CHECK_ROLLUP_FIELDS}
      }
    }
  }
`;

/** Pull requests from the base branch into the default branch: an open one, and the recently merged ones. */
export const RELEASE_BRANCH_PULL_REQUESTS_QUERY = /* GraphQL */ `
  query SymphonyReleaseBranchPullRequests($owner: String!, $name: String!, $head: String!, $base: String!) {
    repository(owner: $owner, name: $name) {
      open: pullRequests(headRefName: $head, baseRefName: $base, states: [OPEN], first: 1) { nodes { number } }
      merged: pullRequests(headRefName: $head, baseRefName: $base, states: [MERGED], first: 20, orderBy: { field: UPDATED_AT, direction: DESC }) {
        nodes { number title mergeCommit { oid } }
      }
    }
  }
`;

/** Whether a branch exists: `publish_release` only prepares a release in a repository with the staging branch. */
export const BRANCH_QUERY = /* GraphQL */ `
  query SymphonyBranch($owner: String!, $name: String!, $qualifiedName: String!) {
    repository(owner: $owner, name: $name) {
      ref(qualifiedName: $qualifiedName) { name target { oid } }
    }
  }
`;

/**
 * What `publish_staging` checks first: the branches (`compare` counts from the ref's point of view: `aheadBy` is what
 * the base branch has on top of it), the issue's labels, and the issue's package pull requests.
 */
export const STAGING_REPOSITORY_QUERY = /* GraphQL */ `
  query SymphonyStagingRepository(
    $owner: String!, $name: String!, $issue: Int!, $base: String!, $staging: String!, $snapshot: String!,
    $qualifiedBase: String!, $qualifiedStaging: String!, $qualifiedSnapshot: String!
  ) {
    repository(owner: $owner, name: $name) {
      id
      defaultBranchRef { name }
      issue(number: $issue) { labels(first: 50) { nodes { name } } }
      base: ref(qualifiedName: $qualifiedBase) { target { oid } }
      staging: ref(qualifiedName: $qualifiedStaging) { target { oid } compare(headRef: $base) { aheadBy } }
      snapshot: ref(qualifiedName: $qualifiedSnapshot) { id target { oid } compare(headRef: $base) { aheadBy behindBy } }
      open: pullRequests(headRefName: $snapshot, baseRefName: $staging, states: [OPEN], first: 1) { nodes { id number url } }
      merged: pullRequests(headRefName: $snapshot, baseRefName: $staging, states: [MERGED], first: 1, orderBy: { field: UPDATED_AT, direction: DESC }) {
        nodes { number url headRefOid }
      }
    }
  }
`;

export const CREATE_REF_MUTATION = /* GraphQL */ `
  mutation SymphonyCreateRef($repositoryId: ID!, $name: String!, $oid: GitObjectID!) {
    createRef(input: { repositoryId: $repositoryId, name: $name, oid: $oid }) { ref { name } }
  }
`;

export const UPDATE_REF_MUTATION = /* GraphQL */ `
  mutation SymphonyUpdateRef($refId: ID!, $oid: GitObjectID!, $force: Boolean!) {
    updateRef(input: { refId: $refId, oid: $oid, force: $force }) { ref { name } }
  }
`;

/** Milestones of a repository by state, newest first; `query` narrows by title (substring). */
export const MILESTONES_QUERY = /* GraphQL */ `
  query SymphonyMilestones($owner: String!, $name: String!, $states: [MilestoneState!], $query: String) {
    repository(owner: $owner, name: $name) {
      milestones(first: 100, states: $states, query: $query, orderBy: { field: NUMBER, direction: DESC }) {
        nodes { id number title state url }
      }
    }
  }
`;

export const SET_ISSUE_MILESTONE_MUTATION = /* GraphQL */ `
  mutation SymphonySetIssueMilestone($issueId: ID!, $milestoneId: ID!) {
    updateIssue(input: { id: $issueId, milestoneId: $milestoneId }) {
      issue { number milestone { number title } }
    }
  }
`;

/**
 * `publish_mockup_images`: the repository, the heads of the base branch and the images branch, and the pull requests of
 * the images branch (newest first) with their commits, whose trailers name the image and its source hash.
 */
export const MOCKUP_REPOSITORY_QUERY = /* GraphQL */ `
  query SymphonyMockupRepository($owner: String!, $name: String!, $branch: String!, $qualifiedBase: String!, $qualifiedBranch: String!) {
    repository(owner: $owner, name: $name) {
      id
      defaultBranchRef { name }
      base: ref(qualifiedName: $qualifiedBase) { target { oid } }
      images: ref(qualifiedName: $qualifiedBranch) {
        id
        target { oid ... on Commit { history(first: 50) { nodes { oid message } } } }
      }
      pullRequests(headRefName: $branch, states: [OPEN, MERGED, CLOSED], first: 10, orderBy: { field: CREATED_AT, direction: DESC }) {
        nodes {
          id number url state createdAt baseRefName headRefOid isCrossRepository
          labels(first: 50) { nodes { name } }
          commits(last: 100) { nodes { commit { oid message } } }
        }
      }
    }
  }
`;

/** One commit on a branch through the API (signed by GitHub); fails when the branch head is no longer `expectedHeadOid`. */
export const CREATE_COMMIT_ON_BRANCH_MUTATION = /* GraphQL */ `
  mutation SymphonyCreateCommitOnBranch(
    $repository: String!, $branch: String!, $expectedHeadOid: GitObjectID!, $headline: String!, $body: String,
    $additions: [FileAddition!]
  ) {
    createCommitOnBranch(
      input: {
        branch: { repositoryNameWithOwner: $repository, branchName: $branch }
        expectedHeadOid: $expectedHeadOid
        message: { headline: $headline, body: $body }
        fileChanges: { additions: $additions }
      }
    ) {
      commit { oid }
    }
  }
`;
