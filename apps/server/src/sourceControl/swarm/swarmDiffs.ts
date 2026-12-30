import type { SwarmFile, SwarmReview } from "@rip4/swarm";
import * as Effect from "effect/Effect";

import * as ContentDiffStore from "../../vcs/contentDiffStore.ts";
import type { PerforceWorkspace } from "../../vcs/PerforceConnections.ts";
import * as WorkspaceFiles from "../../vcs/perforceWorkspaceFiles.ts";
import { loadP4 } from "../../vcs/rip4.ts";
import * as SwarmConnections from "./SwarmConnections.ts";

const MAX_COMPARED_FILES = 1_000;
const BATCH = 50;

export interface VersionFile {
  readonly depotFile: string;
  /** Relative to the workspace root, or the depot path when the workspace does not map it. */
  readonly path: string;
  readonly isBinary: boolean;
  /** Binary or too large, so that its lines are not known. */
  readonly isUnread: boolean;
}

export interface VersionDiff {
  readonly files: ReadonlyArray<VersionFile>;
  readonly trees: ContentDiffStore.ContentTrees;
  /** Swarm or T3 Code left files out. */
  readonly isPartial: boolean;
}

/** What each side of a file is printed from; null where the side does not have the file. */
export function printedSides(
  file: Pick<SwarmFile, "depotFile" | "action" | "rev">,
  version: { readonly isPending: boolean; readonly change: number },
): { readonly before: string | null; readonly after: string | null } {
  // A shelved file names the revision it was opened at, a submitted one the revision it became.
  const base = version.isPending ? file.rev : file.rev - 1;
  return {
    before: WorkspaceFiles.isAdd(file.action) || base < 1 ? null : `${file.depotFile}#${base}`,
    after: WorkspaceFiles.isDelete(file.action)
      ? null
      : version.isPending
        ? `${file.depotFile}@=${version.change}`
        : file.rev >= 1
          ? `${file.depotFile}#${file.rev}`
          : null,
  };
}

const batches = <A>(items: ReadonlyArray<A>) =>
  Array.from({ length: Math.ceil(items.length / BATCH) }, (_, index) =>
    items.slice(index * BATCH, (index + 1) * BATCH),
  );

function safeFallbackPath(depotFile: string): string | null {
  const stripped = depotFile.replace(/^\/+/u, "");
  if (stripped === "" || /[\0\r\n]/.test(stripped) || stripped.split(/[/\\]/).includes("..")) {
    return null;
  }
  return stripped;
}

/** Where the workspace keeps depot files. One it does not map keeps its depot path. */
export const workspacePaths = Effect.fn("swarmDiffs.workspacePaths")(function* (
  workspace: PerforceWorkspace,
  depotFiles: ReadonlyArray<string>,
) {
  const key = (name: string) => WorkspaceFiles.nameKey(workspace, name);
  const paths = new Map<string, string>();
  const originalsByKey = new Map<string, string[]>();
  for (const file of depotFiles) {
    const fallback = safeFallbackPath(file);
    if (fallback === null) continue;
    paths.set(file, fallback);
    const k = key(file);
    const list = originalsByKey.get(k);
    if (list === undefined) originalsByKey.set(k, [file]);
    else if (!list.includes(file)) list.push(file);
  }
  if (paths.size === 0) return paths;
  const { where } = loadP4();
  const applyMappings = (
    mappings: ReadonlyArray<{
      readonly depotFile: string;
      readonly clientFile: string;
      readonly excluded: boolean;
    }>,
  ) => {
    for (const { depotFile, clientFile, excluded } of mappings) {
      const mapped = excluded
        ? null
        : WorkspaceFiles.workspaceRelativePath(clientFile, workspace.name);
      if (mapped === null) continue;
      for (const original of originalsByKey.get(key(depotFile)) ?? []) {
        paths.set(original, mapped);
      }
    }
  };
  for (const batch of batches([...paths.keys()])) {
    const mappings = yield* workspace
      .run("where", (p4) => where(p4, batch))
      .pipe(
        // A single unmapped file can fail the batch; retry one by one so mapped siblings still resolve.
        Effect.catchIf(
          (error) => error.problem === "failed",
          () =>
            batch.length <= 1
              ? Effect.succeed([])
              : Effect.forEach(
                  batch,
                  (single) =>
                    workspace
                      .run("where", (p4) => where(p4, [single]))
                      .pipe(
                        Effect.catchIf(
                          (error) => error.problem === "failed",
                          () => Effect.succeed([]),
                        ),
                      ),
                  { concurrency: 4 },
                ).pipe(Effect.map((nested) => nested.flat())),
        ),
      );
    applyMappings(mappings);
  }
  return paths;
});

/** Puts both sides of a review's version into `store`. */
export const readVersion = Effect.fn("swarmDiffs.readVersion")(function* (
  store: ContentDiffStore.ContentDiffStore,
  { run, workspace }: SwarmConnections.SwarmConnection,
  review: SwarmReview,
  number: number,
) {
  const version = review.versions[number - 1];
  if (version === undefined) {
    return yield* new SwarmConnections.SwarmError({
      operation: "getDiff",
      reason: "not-found",
      detail: `Review ${review.id} has no version ${number}.`,
    });
  }
  const key = (name: string) => WorkspaceFiles.nameKey(workspace, name);
  const list = yield* run("files", (client, signal) => client.files(review.id, number, signal));
  const listed = list.files.slice(0, MAX_COMPARED_FILES);
  const paths = yield* workspacePaths(
    workspace,
    listed.map((file) => file.depotFile),
  );
  const files = listed.flatMap((file) => {
    const mappedPath = paths.get(file.depotFile);
    if (mappedPath === undefined) return [];
    const isBinary = WorkspaceFiles.isBinary(file.type);
    return [
      {
        depotFile: file.depotFile,
        path: mappedPath,
        isBinary,
        isUnread: isBinary || (file.fileSize ?? 0) > WorkspaceFiles.MAX_READ_FILE_BYTES,
        digest: file.digest ?? "",
        ...printedSides(file, {
          isPending: version.pending,
          change: version.archiveChange ?? version.change,
        }),
      },
    ];
  });

  // Check `before` revision sizes before `p4 print` so a file shrunk from tens of MiB to a few
  // bytes does not buffer the oversized depot revision into heap.
  const beforeSpecs = files.flatMap((file) =>
    file.isUnread || file.before === null ? [] : [file.before],
  );
  const oversizedBefore = new Set<string>();
  for (const batch of batches(beforeSpecs)) {
    const sized = yield* workspace
      .run("sizes", (p4) => p4.run("sizes", batch))
      .pipe(
        Effect.catchIf(
          (error) => error.problem === "failed",
          () => Effect.succeed({ records: [] as ReadonlyArray<Record<string, string>> }),
        ),
      );
    for (const record of sized.records) {
      if (
        record.depotFile !== undefined &&
        record.rev !== undefined &&
        WorkspaceFiles.isTooLarge(Number(record.fileSize))
      ) {
        oversizedBefore.add(key(`${record.depotFile}#${record.rev}`));
      }
    }
  }
  const sizedFiles = files.map((file) => ({
    ...file,
    isUnread: file.isUnread || (file.before !== null && oversizedBefore.has(key(file.before))),
  }));

  // Each side on its own: a shelved file is printed with the revision number of its base.
  const readSide = Effect.fn("swarmDiffs.readSide")(function* (sideKey: "before" | "after") {
    const ids = new Map<string, ContentDiffStore.ContentId>();
    const specs = sizedFiles.flatMap((file) => (file.isUnread ? [] : (file[sideKey] ?? [])));
    const recordPrinted = Effect.fnUntraced(function* (
      printed: ReadonlyArray<{ readonly depotFile: string; readonly content: Uint8Array }>,
    ) {
      if (printed.length === 0) return;
      const contents = yield* store.addContents(printed.map((file) => file.content));
      printed.forEach((file, index) => ids.set(key(file.depotFile), contents[index]!));
    });
    for (const batch of batches(specs)) {
      const printed = yield* workspace
        .run("print", (p4) => p4.print(batch))
        .pipe(
          // A single purged or protected revision must not abort the entire review diff.
          Effect.catchIf(
            (error) => error.problem === "failed",
            () =>
              batch.length <= 1
                ? Effect.succeed([])
                : Effect.forEach(
                    batch,
                    (single) =>
                      workspace
                        .run("print", (p4) => p4.print([single]))
                        .pipe(
                          Effect.catchIf(
                            (error) => error.problem === "failed",
                            () => Effect.succeed([]),
                          ),
                        ),
                    { concurrency: 4 },
                  ).pipe(Effect.map((nested) => nested.flat())),
          ),
        );
      yield* recordPrinted(printed);
    }
    return ids;
  });
  const contents = yield* Effect.all({ before: readSide("before"), after: readSide("after") });
  const placeholders = yield* store.addContents(
    sizedFiles.flatMap((file) => [
      WorkspaceFiles.placeholder(`${file.before}`),
      WorkspaceFiles.placeholder(`${file.after} ${file.digest}`),
    ]),
  );
  const side = (file: (typeof sizedFiles)[number], index: number, sideKey: "before" | "after") => {
    if (file[sideKey] === null) return null;
    const placeholder = placeholders[index * 2 + (sideKey === "before" ? 0 : 1)]!;
    // A revision that the server no longer has shows as a change without content.
    return file.isUnread
      ? placeholder
      : (contents[sideKey].get(key(file.depotFile)) ?? placeholder);
  };
  const isMissing = (file: (typeof sizedFiles)[number]) =>
    (["before", "after"] as const).some(
      (sideKey) => file[sideKey] !== null && !contents[sideKey].has(key(file.depotFile)),
    );
  const trees = yield* store.trees(
    sizedFiles.map((file, index) => ({
      path: file.path,
      before: side(file, index, "before"),
      after: side(file, index, "after"),
    })),
  );
  return {
    files: sizedFiles.map((file) => ({
      depotFile: file.depotFile,
      path: file.path,
      isBinary: file.isBinary,
      isUnread: file.isUnread || isMissing(file),
    })),
    trees,
    isPartial: list.limited || list.skipped > 0 || list.files.length > sizedFiles.length,
  } satisfies VersionDiff;
});
