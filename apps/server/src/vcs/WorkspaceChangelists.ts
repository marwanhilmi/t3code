import {
  changelistActionNeedsPreview,
  type ChangelistAction,
  ChangelistError,
  type ChangelistRunInput,
  type ChangelistRunResult,
  type ChangelistsInput,
  type ChangelistsResult,
} from "@t3tools/contracts/changelists";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as SwarmReviewRequests from "../sourceControl/swarm/swarmReviewRequests.ts";
import * as KnownWorkspaces from "../workspace/KnownWorkspaces.ts";
import {
  withCheckpointRestoreReservation,
  withGitCheckoutLease,
} from "../workspace/workspaceLease.ts";
import type * as VcsDriver from "./VcsDriver.ts";
import * as VcsDriverRegistry from "./VcsDriverRegistry.ts";
import * as VcsStatusBroadcaster from "./VcsStatusBroadcaster.ts";

/** These change files on disk; submitting makes them read-only and can expand keywords. */
const REWRITES_FILES: ReadonlySet<ChangelistAction["type"]> = new Set([
  "revert",
  "resolve",
  "unshelve",
  "submit",
  "sync",
  "switchStream",
]);
export const changelistActionRewritesFiles = (action: Pick<ChangelistAction, "type">) =>
  REWRITES_FILES.has(action.type);

/** Pending changelists of a workspace whose version control system has them, for users and agents. */
export class WorkspaceChangelists extends Context.Service<
  WorkspaceChangelists,
  {
    readonly list: (input: ChangelistsInput) => Effect.Effect<ChangelistsResult, ChangelistError>;
    /**
     * `beforeWrite` runs once nothing but the write is left, and can still refuse it. A write that
     * has begun goes on when the caller is interrupted, and keeps its locks until it is done; only
     * a sync stops.
     */
    readonly run: <E = never>(
      input: ChangelistRunInput,
      beforeWrite?: (workspaceRoot: string) => Effect.Effect<void, E>,
    ) => Effect.Effect<ChangelistRunResult, ChangelistError | E>;
  }
>()("t3/vcs/WorkspaceChangelists") {}

const make = Effect.gen(function* () {
  const registry = yield* VcsDriverRegistry.VcsDriverRegistry;
  const statuses = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
  const config = yield* ServerConfig.ServerConfig;
  const knownWorkspaces = yield* KnownWorkspaces.KnownWorkspaces;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const requestReview = yield* SwarmReviewRequests.make;

  const canonicalizePath = (targetPath: string) => {
    const resolvedPath = path.resolve(targetPath);
    return fileSystem.realPath(resolvedPath).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          cause.reason._tag === "NotFound"
            ? Effect.succeed(resolvedPath)
            : Effect.fail(
                new ChangelistError({
                  operation: "validateWorkspace",
                  cwd: resolvedPath,
                  detail: "Failed to resolve a path while validating the workspace.",
                  cause,
                }),
              ),
      }),
    );
  };

  const assertWorkspaceBoundCwd = Effect.fn("WorkspaceChangelists.assertWorkspaceBoundCwd")(
    function* (operation: string, cwd: string) {
      const [candidate, configRoot] = yield* Effect.all([
        canonicalizePath(cwd),
        canonicalizePath(config.cwd),
      ]);
      if (
        KnownWorkspaces.isWithinRoot(path, candidate, configRoot) ||
        (yield* knownWorkspaces.contains(candidate))
      ) {
        return;
      }
      return yield* new ChangelistError({
        operation,
        cwd,
        detail: "This folder is outside the configured workspaces.",
      });
    },
  );

  const workspaceIn = Effect.fnUntraced(function* (operation: string, cwd: string) {
    yield* assertWorkspaceBoundCwd(operation, cwd);
    const failure = (cause?: unknown) =>
      new ChangelistError({
        operation,
        cwd,
        detail: "This folder is not a Perforce workspace that T3 Code is set up for.",
        ...(cause === undefined ? {} : { cause }),
      });
    const handle = yield* registry.detect({ cwd }).pipe(Effect.mapError(failure));
    const changelists = handle?.driver.workspace?.changelists;
    if (handle === null || changelists === undefined) return yield* failure();
    return { changelists, root: handle.repository.rootPath };
  });

  return WorkspaceChangelists.of({
    list: Effect.fn("WorkspaceChangelists.list")(function* (input) {
      return yield* (yield* workspaceIn("list", input.cwd)).changelists.list(input);
    }),
    run: Effect.fn("WorkspaceChangelists.run")(function* <E = never>(
      input: ChangelistRunInput,
      beforeWrite: (workspaceRoot: string) => Effect.Effect<void, E> = () => Effect.void,
    ) {
      const { changelists, root: detectedRoot } = yield* workspaceIn(input.action.type, input.cwd);
      const { action } = input;
      let isStarted = false;
      let beforeWriteError: { readonly error: E } | undefined;
      const write: VcsDriver.VcsWorkspaceWrite = (workspaceRoot, effect) =>
        beforeWrite(workspaceRoot).pipe(
          Effect.catch((error) => {
            beforeWriteError = { error };
            return Effect.fail(
              new ChangelistError({
                operation: action.type,
                cwd: input.cwd,
                detail: "The changelist operation was refused before writing.",
              }),
            );
          }),
          Effect.andThen(
            Effect.suspend(() => {
              isStarted = true;
              return effect;
            }),
          ),
        );
      const run = (
        action.type === "requestReview"
          ? requestReview(changelists, { ...input, action }, write)
          : changelists.run(input, write)
      ).pipe(
        Effect.catch((error): Effect.Effect<never, ChangelistError | E> =>
          beforeWriteError !== undefined ? Effect.fail(beforeWriteError.error) : Effect.fail(error),
        ),
      );
      if (input.confirm === undefined && changelistActionNeedsPreview(input.action)) {
        return yield* run;
      }
      // Resolve the actual workspace root so subdirectory projects lock and reserve the whole
      // workspace before rewriting files across sibling folders.
      const root =
        changelists.workspaceRoot === undefined
          ? detectedRoot
          : yield* changelists.workspaceRoot(input.cwd);
      const leased = withGitCheckoutLease(root, run);
      // Holds off turns that would start anywhere in the workspace meanwhile. A starting turn
      // reserves before it takes the lease, so the other way round the two wait for each other.
      const reserved = changelistActionRewritesFiles(action)
        ? withCheckpointRestoreReservation(fileSystem, path, root, leased)
        : leased;
      const guarded = reserved.pipe(
        // A command can fail after it changed some of the files.
        Effect.ensuring(statuses.refreshLocalStatus(input.cwd).pipe(Effect.ignoreCause)),
      );
      if (action.type === "sync") return yield* guarded;
      // What has begun is finished without its caller; what still waits is dropped with it.
      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.flatMap(Effect.forkDetach(restore(guarded)), (fiber) =>
          restore(Fiber.join(fiber)).pipe(
            Effect.onInterrupt(() =>
              Effect.suspend(() => (isStarted ? Effect.void : Fiber.interrupt(fiber))),
            ),
          ),
        ),
      );
    }),
  });
});

export const layer = Layer.effect(WorkspaceChangelists, make);
