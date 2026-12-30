import { CommandId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  changelistActionNeedsPreview,
  type ChangelistRunInput,
  type ChangelistRunResult,
} from "@t3tools/contracts/changelists";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { SWARM_REPOSITORY } from "@t3tools/source-control-swarm/shared/definition";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as GitWorkflowService from "../../../git/GitWorkflowService.ts";
import { assertCheckoutIdle } from "../../../git/sharedCheckoutGuard.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import {
  normalizeThreadPullRequestKey,
  threadPullRequestKeyOf,
} from "../../../sourceControl/threadPullRequests.ts";
import * as WorkspaceChangelists from "../../../vcs/WorkspaceChangelists.ts";
import * as TaskFolders from "../../../workspace/TaskFolders.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import {
  assertFullAccess,
  assertLiveCaller,
  loadCaller,
  targetRequired,
  unavailable,
} from "../../threadAccess.ts";
import { ChangelistsToolkit } from "./tools.ts";

// The counts say how many there are; a model does not need a thousand paths.
const MAX_FILES = 100;
const MAX_CHANGELISTS = 50;
const MAX_DESCRIPTION_CHARS = 2_000;
const MAX_STREAMS = 100;
const MAX_WARNINGS = 50;

const firstFiles = <A extends { readonly files: ReadonlyArray<unknown> }>(value: A): A => ({
  ...value,
  files: value.files.slice(0, MAX_FILES),
});

const capDescription = (description: string) =>
  description.length <= MAX_DESCRIPTION_CHARS
    ? description
    : `${description.slice(0, MAX_DESCRIPTION_CHARS - 1)}…`;

const callerWorkspace = Effect.fn("ChangelistsToolkit.callerWorkspace")(function* () {
  const caller = yield* loadCaller();
  const thread = caller.caller;
  if (thread === undefined) {
    return yield* targetRequired(caller.scope, "threadId");
  }
  const projects = yield* ProjectService.ProjectService;
  const project = yield* projects.getById(thread.projectId).pipe(Effect.mapError(unavailable));
  if (Option.isNone(project)) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "The project was not found.",
    });
  }
  return { caller, thread, cwd: thread.worktreePath ?? project.value.workspaceRoot };
});

/** `p4` in the agent's shell would ask for these too. */
const assertAllowed = Effect.fn("ChangelistsToolkit.assertAllowed")(function* (
  caller: Parameters<typeof assertFullAccess>[0],
  input: Pick<ChangelistRunInput, "action" | "confirm">,
) {
  if (caller.limits.interactionMode === "plan") {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "This thread is in plan mode, which changes nothing.",
    });
  }
  const needsPreview = changelistActionNeedsPreview(input.action);
  if (input.confirm !== undefined && needsPreview) {
    yield* assertFullAccess(
      caller,
      "Only a thread with full access can do this without asking. Tell the user what to do in the thread's Perforce panel.",
    );
    return;
  }
  if (!needsPreview) {
    if (caller.limits.runtimeMode === "approval-required") {
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        message:
          "This thread requires approval before changing Perforce changelists or opening files. Ask the user to do it in the Perforce panel.",
      });
    }
    if (caller.limits.runtimeMode === "auto-accept-edits" && input.action.type !== "open") {
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        message:
          "Only opening files is allowed in auto-accept-edits mode. Ask the user to do this in the Perforce panel.",
      });
    }
  }
});

const linkReview = Effect.fn("ChangelistsToolkit.linkReview")(function* (
  threadId: ThreadId,
  { url, number }: NonNullable<Extract<ChangelistRunResult, { readonly _tag: "Done" }>["review"]>,
) {
  const threads = yield* ThreadManagement.ThreadManagementService;
  // Not read from the URL's name: a server can have any.
  const target = normalizeThreadPullRequestKey({
    host: new URL(url).host,
    repository: SWARM_REPOSITORY,
    number,
  });
  yield* threads.dispatch({
    type: "thread.pull-request.link",
    // Stable, so a later version of the review does not bring back a link that was removed.
    commandId: CommandId.make(
      `server:thread-review-request:${threadId}:${threadPullRequestKeyOf(target)}`,
    ),
    threadId,
    host: target.host,
    repository: target.repository,
    number: target.number,
    url,
    source: "created",
  });
});

export const layer = McpToolAccess.toLayer(ChangelistsToolkit, {
  perforce_read: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const { cwd } = yield* callerWorkspace();
      const changelists = yield* WorkspaceChangelists.WorkspaceChangelists;
      const result = yield* changelists.list({ ...input, cwd });
      return {
        ...result,
        ...(result.streams === undefined ? {} : { streams: result.streams.slice(0, MAX_STREAMS) }),
        changelists: result.changelists.slice(0, MAX_CHANGELISTS).map((changelist) => ({
          ...firstFiles(changelist),
          description: capDescription(changelist.description),
        })),
      };
    }),
  ),
  perforce_run: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const { caller, thread, cwd } = yield* callerWorkspace();
      yield* assertAllowed(caller, input);
      const services = yield* Effect.context<
        | Effect.Services<ReturnType<typeof loadCaller>>
        | GitWorkflowService.GitWorkflowService
        | ProjectService.ProjectService
        | TaskFolders.TaskFolders
        | FileSystem.FileSystem
        | Path.Path
      >();
      // The wait for other work can be long, and the user can change the thread's access meanwhile.
      const beforeWrite = (workspaceRoot: string) =>
        loadCaller().pipe(
          // The write is not stopped with the turn that asked for it.
          Effect.tap(assertLiveCaller),
          Effect.flatMap((current) => assertAllowed(current, input)),
          Effect.andThen(
            WorkspaceChangelists.changelistActionRewritesFiles(input.action)
              ? assertCheckoutIdle("perforce_run", cwd, workspaceRoot, thread.id).pipe(
                  Effect.tapError((cause) =>
                    Effect.logDebug("perforce_run refused: workspace busy", { cause }),
                  ),
                  Effect.mapError(
                    () =>
                      new OrchestratorMcpFailure({
                        code: "invalid_request",
                        message:
                          "Another thread is still working in this Perforce workspace. Wait for it to finish before rewriting workspace files.",
                      }),
                  ),
                )
              : Effect.void,
          ),
          Effect.asVoid,
          Effect.provide(services),
        );
      const changelists = yield* WorkspaceChangelists.WorkspaceChangelists;
      const raw = firstFiles(yield* changelists.run({ ...input, cwd }, beforeWrite));
      const result = { ...raw, warnings: raw.warnings.slice(0, MAX_WARNINGS) };
      if (result._tag !== "Done" || result.review === undefined) return result;
      return yield* linkReview(thread.id, result.review).pipe(
        Effect.as(result),
        Effect.catchCause(() =>
          Effect.succeed({
            ...result,
            warnings: [...result.warnings, "The review was not linked to this thread."].slice(
              0,
              MAX_WARNINGS,
            ),
          }),
        ),
      );
    }),
  ),
});
