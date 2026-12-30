import type {
  PullRequestComment,
  PullRequestDetailView,
  PullRequestListEntry,
  PullRequestReviewThread,
} from "@t3tools/contracts/pullRequest";
import { parseUrl } from "@t3tools/shared/url";
import { msg, type Msg } from "gt-i18n";

import { sourceControlClients } from "./sourceControlClients.ts";
import { normalizeThreadPullRequestKey } from "./threadPullRequests.ts";

const SWARM = sourceControlClients.get("swarm");
type SwarmLinkTarget = ReturnType<typeof normalizeThreadPullRequestKey>;

/** True for a panel tab that names a review on a Swarm server; `provider` is its project's. */
export function isSwarmReview(
  target: {
    readonly repository: string;
    readonly host?: string | undefined;
    readonly url?: string | undefined;
  },
  provider?: string,
) {
  if (target.repository !== SWARM.repositoryPathHint) return false;
  // Another host can have a repository of that name; a Swarm server can have any address.
  const kind =
    sourceControlClients.parseChangeRequestUrl(target.url ?? "")?.definition.kind ??
    (target.host === undefined
      ? undefined
      : sourceControlClients.recognizeRemote(`https://${target.host}`)?.kind);
  return kind === undefined || kind === "unknown"
    ? provider === undefined || provider === SWARM.kind
    : kind === SWARM.kind;
}

/** What a thread's link names a review by, or null if the URL cannot be parsed. */
export const swarmLinkTarget = (url: string, number: number): SwarmLinkTarget | null => {
  const parsed = parseUrl(url);
  if (parsed === null || parsed.host === "") return null;
  return normalizeThreadPullRequestKey({
    host: parsed.host,
    repository: SWARM.repositoryPathHint,
    number,
  });
};

export interface SwarmStatePresentation {
  readonly label: string | Msg;
  readonly variant: "warning" | "error" | "success" | "secondary" | "info";
}

const STATES: Readonly<Record<string, SwarmStatePresentation>> = {
  needsReview: { label: msg("Needs review"), variant: "info" },
  needsRevision: { label: msg("Needs revision"), variant: "warning" },
  approved: { label: msg({ context: "review state" })`Approved`, variant: "success" },
  rejected: { label: msg("Rejected"), variant: "error" },
  archived: { label: msg("Archived"), variant: "secondary" },
};
const SUBMITTED: SwarmStatePresentation = {
  label: msg({ context: "review state" })`Submitted`,
  variant: "success",
};

/** Swarm's state of a review. Its own name can trail `state`, which an action updates at once. */
export function swarmReviewState(
  review: Pick<PullRequestListEntry, "state" | "hostState">,
): SwarmStatePresentation {
  const named = review.hostState ?? "";
  if (review.state === "merged") return SUBMITTED;
  if (review.state === "closed") return named === "rejected" ? STATES.rejected! : STATES.archived!;
  return (
    (named === "rejected" || named === "archived" ? undefined : STATES[named]) ??
    STATES.needsReview!
  );
}

export type SwarmVote = "up" | "down";

/** The current vote of each reviewer who has one, by lower-case login. */
export function swarmVotes(
  detail: Pick<PullRequestDetailView, "comments">,
): ReadonlyMap<string, SwarmVote> {
  return new Map(
    detail.comments.flatMap(({ kind, author, reviewState }) =>
      kind !== "review" || author === null || reviewState === null
        ? []
        : [[author.login.toLowerCase(), reviewState === "APPROVED" ? "up" : "down"] as const],
    ),
  );
}

export interface SwarmConversation {
  readonly thread: PullRequestReviewThread;
  /** Null for a conversation on the review itself. */
  readonly path: string | null;
  /** Someone has to act on it, so it is open until it is resolved. */
  readonly isTask: boolean;
  /** The remark alone, where no thread was read for it. */
  readonly comment: PullRequestComment | null;
}

/** Every conversation of a review, oldest first as Swarm lists them. */
export function swarmConversations(
  detail: Pick<PullRequestDetailView, "comments" | "reviewThreads" | "overviewThreads">,
): ReadonlyArray<SwarmConversation> {
  const threads = [...detail.reviewThreads, ...(detail.overviewThreads ?? [])].map(
    (thread): SwarmConversation => ({
      thread: { ...thread, path: thread.path ?? "" },
      path: thread.path,
      isTask: thread.canResolve === true,
      comment: null,
    }),
  );
  const remarks = detail.comments.flatMap((comment): ReadonlyArray<SwarmConversation> =>
    comment.kind === "review"
      ? []
      : [
          {
            thread: {
              id: comment.id,
              path: "",
              line: null,
              side: "right",
              isResolved: false,
              isOutdated: false,
              canResolve: false,
              comments: [comment],
            },
            path: null,
            isTask: false,
            comment,
          },
        ],
  );
  const startedAt = ({ thread }: SwarmConversation) => thread.comments[0]?.createdAt ?? "";
  return [...threads, ...remarks].sort((left, right) =>
    startedAt(left).localeCompare(startedAt(right)),
  );
}

export const openTaskCount = (conversations: ReadonlyArray<SwarmConversation>) =>
  conversations.filter(({ isTask, thread }) => isTask && !thread.isResolved).length;
