import {
  ChangelistAction,
  ChangelistError,
  ChangelistRunInput,
  ChangelistRunResult,
  ChangelistsInput,
  ChangelistsResult,
} from "@t3tools/contracts/changelists";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as GitWorkflowService from "../../../git/GitWorkflowService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as WorkspaceChangelists from "../../../vcs/WorkspaceChangelists.ts";
import * as TaskFolders from "../../../workspace/TaskFolders.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const shared = {
  failure: Schema.Union([ChangelistError, OrchestratorMcpFailure]),
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    ProjectService.ProjectService,
    WorkspaceChangelists.WorkspaceChangelists,
    GitWorkflowService.GitWorkflowService,
    TaskFolders.TaskFolders,
    FileSystem.FileSystem,
    Path.Path,
  ],
};

const PerforceReadTool = Tool.make("perforce_read", {
  ...shared,
  description:
    "List this thread's Perforce workspace, its stream, and its pending changelists with their open files. With `diff`, also show what changed in them. Prefer it to `p4 opened`, `p4 changes` and `p4 diff`: it needs no approval and works without `p4`.",
  parameters: Schema.Struct({
    includeStreams: ChangelistsInput.fields.includeStreams,
    diff: ChangelistsInput.fields.diff,
  }),
  success: ChangelistsResult,
})
  .annotate(Tool.Title, "Read Perforce changelists")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutPerforce);

const PerforceRunTool = Tool.make("perforce_run", {
  ...shared,
  description:
    "Act on this thread's Perforce workspace. Prefer it to `p4` in a shell. Synced files are read-only: `open` them before you edit. Immediate actions: `open` (files, change), `create` (description, optional files), `describe` (change, description), `move` (files, change). Preview-first actions (first call returns `Preview` with `action` + `confirm`; call again with both): `find` (change: reconcile changed/added files), `delete` (change: empty changelist), `revert` (change, optional files/unchangedOnly), `resolve` (how: merge|yours|theirs|markers, optional change/files), `shelve` (change, optional files/description), `requestReview` (change, optional description/reviewers: shelves and creates/updates a Swarm review and links it to this thread), `unshelve` (change, into), `deleteShelf` (change), `submit` (change, optional description), `sync` (optional toChange), `switchStream` (stream). For conflicts, `resolve` with `merge` first; for what is left use `markers`, edit out the markers, and keep what both sides meant. Submit, request a review, sync, switch streams, or revert or replace work you did not make only when the user asks.",
  parameters: Schema.Struct({
    action: ChangelistAction,
    confirm: ChangelistRunInput.fields.confirm,
  }),
  success: ChangelistRunResult,
})
  .annotate(Tool.Title, "Change Perforce changelists")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutPerforce);

export const ChangelistsToolkit = Toolkit.make(PerforceReadTool, PerforceRunTool);
