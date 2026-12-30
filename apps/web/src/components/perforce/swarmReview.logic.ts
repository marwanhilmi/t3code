import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { RepositoryIdentity } from "@t3tools/contracts/environment";

import { resolvePullRequestReferenceHost } from "../pullRequest/pullRequestDetail.logic";
import {
  internPullRequestReference,
  pullRequestPanelReference,
} from "../pullRequest/usePullRequestDetail";

export {
  isSwarmReview,
  openTaskCount,
  swarmConversations,
  swarmLinkTarget,
  swarmReviewState,
  swarmVotes,
  type SwarmConversation,
  type SwarmStatePresentation,
  type SwarmVote,
} from "@t3tools/client-runtime/swarm-review";

const SWARM = sourceControlClients.get("swarm");

/** The same object wherever a review is shown, so that drafts and reads are shared. */
export const swarmReviewReference = (
  target: {
    readonly projectId: ProjectId;
    readonly number: number;
    readonly host?: string | undefined;
  },
  identity: RepositoryIdentity | null | undefined,
) => {
  const { host, ...reference } = resolvePullRequestReferenceHost(
    {
      projectId: target.projectId,
      ...(target.host === undefined ? {} : { host: target.host }),
      repository: SWARM.repositoryPathHint,
      number: target.number,
    },
    identity,
  );
  // Rebuilt, as stored reads are found by the order of these fields.
  return internPullRequestReference(
    pullRequestPanelReference({ ...reference, host: host?.toLowerCase() }),
  );
};
