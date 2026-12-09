// SPDX-License-Identifier: Apache-2.0
import type { ApiResponse } from "../api/client.js";
import type { CommandContext } from "../command.js";
import { ConfigError, RemoteError } from "../exit.js";
import { writeRawResponse } from "../render/output.js";
import { renderTable } from "../render/table.js";
import { assertKnown, takeValue } from "../runtime/flags.js";
import { call, expectArray, positiveInteger, scopeFor, text, wantsJson, type ServiceDependencies } from "../runtime/service.js";
import type { Node } from "../runtime/tree.js";
import { agentPath, preflight, reportWrite, requireSecond, requireSlug } from "../runtime/workspace.js";

/**
 * Saved versions of an agent's configuration (Enterprise, the versioned
 * configuration program): list, read, compare, annotate, save, restore,
 * publish, and bring a version to production.
 *
 * Reads take any key that reads the agent. Saving, adding a note, restoring,
 * publishing and bringing to production are attributed to a person, so the
 * engine refuses a management key there with `403 agent_version_requires_person`;
 * those need a personal token.
 */

type Author = { kind: "user"; userId: string | null; name: string | null; email: string | null } | { kind: "system"; name: string };

interface VersionRow {
  number: number;
  label: string | null;
  author: Author;
  context: { source: string; reason?: string };
  createdAt: string;
}

interface NoteRow {
  author: Author;
  text: string;
  createdAt: string;
}

interface RestoreWarning {
  kind: string;
  section: string;
  key: string | null;
  message: string;
  blocking: boolean;
}

interface RestorePreview {
  version: number;
  liveHash: string;
  warnings: RestoreWarning[];
  changes: { section: string; changes: unknown[] }[];
}

function authorText(author: Author | undefined): string {
  if (author === undefined) return "-";
  if (author.kind === "system") return `system:${author.name}`;
  return author.name ?? author.email ?? author.userId ?? "(deleted user)";
}

/** A version number positional: a positive integer, refused locally as the engine would refuse it. */
function versionNumber(value: string, what: string): string {
  return positiveInteger(value, what) as string;
}

function versionPath(slug: string, number: string, rest = ""): string {
  return agentPath(slug, `/versions/${encodeURIComponent(number)}${rest}`);
}

async function list(args: string[], context: CommandContext | undefined, deps: ServiceDependencies): Promise<void> {
  const slug = requireSlug(args, "versions list");
  assertKnown(args.slice(1), {}, "agent versions list option");
  const scope = await scopeFor(deps, context, "read");
  const path = agentPath(slug, "/versions");
  const res = await call(deps, scope, { path });
  if (wantsJson(context)) return writeRawResponse(deps.io, res.raw);

  const versions = expectArray<VersionRow>((res.body as { versions?: unknown } | null)?.versions, `GET ${path}`);
  deps.io.stdout(
    `${renderTable({
      headers: ["VERSION", "LABEL", "AUTHOR", "SOURCE", "SAVED", "REASON"],
      rows: versions.map((v) => [
        text(v.number),
        text(v.label),
        authorText(v.author),
        text(v.context?.source),
        text(v.createdAt),
        text(v.context?.reason),
      ]),
      emptyMessage: `${slug} has no saved versions.`,
    })}\n`,
  );
}

async function show(args: string[], context: CommandContext | undefined, deps: ServiceDependencies): Promise<void> {
  const slug = requireSlug(args, "versions show");
  const number = versionNumber(requireSecond(args, "versions show", "version number"), "the version number");
  assertKnown(args.slice(2), {}, "agent versions show option");
  const scope = await scopeFor(deps, context, "read");
  const res = await call(deps, scope, { path: versionPath(slug, number) });
  writeRawResponse(deps.io, res.raw);
}

async function diff(args: string[], context: CommandContext | undefined, deps: ServiceDependencies): Promise<void> {
  const slug = requireSlug(args, "versions diff");
  const from = versionNumber(requireSecond(args, "versions diff", "<from> version number"), "<from>");
  const rawTo = args[2];
  if (rawTo === undefined || rawTo.startsWith("--")) throw new ConfigError("polyant-cli agent versions diff needs a <to> version number.");
  const to = versionNumber(rawTo, "<to>");
  assertKnown(args.slice(3), {}, "agent versions diff option");
  const scope = await scopeFor(deps, context, "read");
  const res = await call(deps, scope, { path: agentPath(slug, "/versions/compare"), query: { from, to } });
  writeRawResponse(deps.io, res.raw);
}

async function notes(args: string[], context: CommandContext | undefined, deps: ServiceDependencies): Promise<void> {
  const slug = requireSlug(args, "versions notes");
  const number = versionNumber(requireSecond(args, "versions notes", "version number"), "the version number");
  const options = args.slice(2);
  assertKnown(options, { value: ["--add", "--confirm"] }, "agent versions notes option");
  const note = takeValue(options, "--add");
  const path = versionPath(slug, number, "/notes");

  if (note !== undefined) {
    if (note.trim().length === 0) throw new ConfigError("--add needs a note with some text in it.");
    const scope = await scopeFor(deps, context);
    const plan = {
      title: `Add a note to version ${number} of ${slug}`,
      changes: [`Append: ${JSON.stringify(note)}`, "Notes are never edited or deleted."],
    };
    if (!(await preflight(deps, scope, context, options, plan))) return;
    const res = await call(deps, scope, { method: "POST", path, body: { text: note } });
    return reportWrite(deps, context, res, `Added a note to version ${number} of ${slug}.`);
  }

  const scope = await scopeFor(deps, context, "read");
  const res = await call(deps, scope, { path });
  if (wantsJson(context)) return writeRawResponse(deps.io, res.raw);
  const rows = expectArray<NoteRow>((res.body as { notes?: unknown } | null)?.notes, `GET ${path}`);
  deps.io.stdout(
    `${renderTable({
      headers: ["WRITTEN", "AUTHOR", "NOTE"],
      rows: rows.map((n) => [text(n.createdAt), authorText(n.author), text(n.text)]),
      emptyMessage: `Version ${number} of ${slug} has no notes.`,
    })}\n`,
  );
}

async function save(args: string[], context: CommandContext | undefined, deps: ServiceDependencies): Promise<void> {
  const slug = requireSlug(args, "versions save");
  const options = args.slice(1);
  assertKnown(options, { value: ["--label", "--reason", "--confirm"] }, "agent versions save option");
  const label = takeValue(options, "--label");
  const reason = takeValue(options, "--reason");

  const scope = await scopeFor(deps, context);
  const plan = {
    title: `Save a version of ${slug}`,
    changes: [
      "Record the agent's configuration as it is now, as a new numbered version.",
      ...(label === undefined ? [] : [`Label it ${JSON.stringify(label)}.`]),
      ...(reason === undefined ? [] : [`Reason: ${JSON.stringify(reason)}.`]),
      ...(label === undefined && reason === undefined
        ? ["If nothing changed since the latest version, that version is returned instead."]
        : []),
    ],
  };
  if (!(await preflight(deps, scope, context, options, plan))) return;

  const res = await call(deps, scope, {
    method: "POST",
    path: agentPath(slug, "/versions"),
    body: { ...(label === undefined ? {} : { label }), ...(reason === undefined ? {} : { reason }) },
  });
  const body = res.body as { version?: { number?: unknown }; created?: unknown } | null;
  const number = text(body?.version?.number);
  reportWrite(
    deps,
    context,
    res,
    body?.created === false
      ? `Nothing changed since version ${number} of ${slug}; no new version saved.`
      : `Saved version ${number} of ${slug}.`,
  );
}

function warningLine(warning: RestoreWarning): string {
  const where = warning.key === null ? warning.section : `${warning.section} ${warning.key}`;
  return `${warning.blocking ? "BLOCKING" : "warning"} [${warning.kind}] ${where}: ${warning.message}`;
}

async function restore(args: string[], context: CommandContext | undefined, deps: ServiceDependencies): Promise<void> {
  const slug = requireSlug(args, "versions restore");
  const number = versionNumber(requireSecond(args, "versions restore", "version number"), "the version number");
  const options = args.slice(2);
  assertKnown(options, { value: ["--reason", "--confirm"] }, "agent versions restore option");
  const reason = takeValue(options, "--reason");

  const scope = await scopeFor(deps, context);
  // The preview writes nothing; it is what the restore is checked against.
  const previewRes = await call(deps, scope, { method: "POST", path: versionPath(slug, number, "/restore/preview") });
  const preview = previewRes.body as RestorePreview | null;
  if (preview === null || typeof preview.liveHash !== "string") {
    throw new ConfigError(`POST ${versionPath(slug, number, "/restore/preview")} did not return a liveHash.`);
  }
  const warnings = Array.isArray(preview.warnings) ? preview.warnings : [];
  for (const warning of warnings) deps.io.stderr(`${warningLine(warning)}\n`);

  const blocking = warnings.filter((warning) => warning.blocking);
  if (blocking.length > 0) {
    throw new ConfigError(
      `Version ${number} of ${slug} cannot be restored: ${blocking.length} blocking warning(s) above. Nothing was written.`,
    );
  }

  const sections = (Array.isArray(preview.changes) ? preview.changes : []).map((change) => change.section);
  const plan = {
    title: `Restore version ${number} of ${slug}`,
    changes: [
      sections.length === 0
        ? "The live configuration already matches this version: no section changes."
        : `Rewrite the live configuration from version ${number}: ${sections.join(", ")}.`,
      ...(warnings.length === 0 ? [] : [`${warnings.length} warning(s), printed above, apply.`]),
      ...(reason === undefined ? [] : [`Reason: ${JSON.stringify(reason)}.`]),
    ],
    destructive: { confirm: slug },
  };
  if (!(await preflight(deps, scope, context, options, plan))) return;

  let res: ApiResponse;
  try {
    res = await call(deps, scope, {
      method: "POST",
      path: versionPath(slug, number, "/restore"),
      body: { expectedLiveHash: preview.liveHash, ...(reason === undefined ? {} : { reason }) },
    });
  } catch (error) {
    if (error instanceof RemoteError && error.status === 409) {
      throw new RemoteError(
        `${error.message} — ${slug}'s configuration changed after the preview, so nothing was restored. Run the restore again to preview the current configuration.`,
        error.code,
        error.status,
      );
    }
    throw error;
  }
  reportWrite(deps, context, res, `Restored version ${number} of ${slug}.`);
}

interface PublishAuthor {
  kind: string;
  name?: string | null;
  email?: string | null;
  lastChangedAt?: string;
}

interface StatusCheck {
  id: string;
  severity: string;
  bodyKey: string;
  params?: Record<string, unknown>;
}

interface VersionRef {
  id: string;
  number: number;
  label: string | null;
}

interface PublishPreview {
  productionVersion: VersionRef | null;
  draftHash: string;
  changes: { section: string; changes: unknown[]; authors?: PublishAuthor[] }[];
  /** The agent's status checks, which never block; null when the caller lacks analytics:read. */
  warnings: StatusCheck[] | null;
}

interface PromotePreview {
  version: VersionRef;
  productionVersion: VersionRef | null;
  productionVersionId: string | null;
  warnings: RestoreWarning[];
  changes: { section: string; changes: unknown[] }[];
}

function versionName(ref: { number: unknown; label?: string | null } | null | undefined): string {
  if (ref === null || ref === undefined) return "none";
  return `${text(ref.number)}${ref.label ? ` (${ref.label})` : ""}`;
}

function publishAuthorText(author: PublishAuthor): string {
  const who = author.kind === "management_key" ? "a management key" : author.kind === "unattributed" ? "unknown" : (author.name ?? author.email ?? "(deleted user)");
  return author.lastChangedAt === undefined ? who : `${who} at ${author.lastChangedAt}`;
}

/**
 * What a refusal of publish or promote means for whoever ran the command, by the
 * engine's code. The exit code stays the one the status gives (2 for every 4xx):
 * the code itself is named in brackets so a script can tell them apart.
 */
const VERSION_REFUSALS: Record<string, string> = {
  draft_changed: "the draft changed after the preview, so nothing was published. Run the command again to preview the current draft.",
  nothing_to_publish: "the draft equals the production version, so there is nothing to publish.",
  versioning_off: "Versioning is off for this agent: its live configuration is what it serves. Use `agent versions save` and `restore` instead.",
  label_taken: "another version already holds that label. Choose another --label, or leave it out.",
  production_changed: "production moved to another version after the preview, so nothing changed. Run the command again to preview what production serves now.",
  already_in_production: "production already serves that version; nothing changed.",
  promote_blocked: "serving that version would refuse every turn of the agent, so production was left alone. Fix the blocking warnings first.",
};

/** A publish or promote refusal reworded with what it means; anything else passes through. */
function explainRefusal(error: unknown): never {
  if (error instanceof RemoteError && error.engineCode !== undefined && VERSION_REFUSALS[error.engineCode] !== undefined) {
    throw new RemoteError(
      `[${error.engineCode}] ${error.message} — ${VERSION_REFUSALS[error.engineCode]}`,
      error.code,
      error.status,
      error.engineCode,
    );
  }
  throw error;
}

async function publish(args: string[], context: CommandContext | undefined, deps: ServiceDependencies): Promise<void> {
  const slug = requireSlug(args, "versions publish");
  const options = args.slice(1);
  assertKnown(options, { value: ["--label", "--note", "--confirm"] }, "agent versions publish option");
  const label = takeValue(options, "--label");
  const note = takeValue(options, "--note");

  const scope = await scopeFor(deps, context);
  // The preview writes nothing; the publish is checked against its draftHash.
  const previewPath = agentPath(slug, "/versions/publish/preview");
  const preview = (await call(deps, scope, { method: "POST", path: previewPath })).body as PublishPreview | null;
  if (preview === null || typeof preview.draftHash !== "string") {
    throw new ConfigError(`POST ${previewPath} did not return a draftHash.`);
  }
  const changes = Array.isArray(preview.changes) ? preview.changes : [];
  for (const change of changes) {
    const authors = Array.isArray(change.authors) ? change.authors : [];
    deps.io.stderr(
      `changed ${change.section}: ${authors.length === 0 ? "by unknown" : `by ${authors.map(publishAuthorText).join(", ")}`}\n`,
    );
  }
  const checks = Array.isArray(preview.warnings) ? preview.warnings : [];
  for (const check of checks) {
    deps.io.stderr(`check [${check.severity}] ${check.id}: ${check.bodyKey}${check.params ? ` ${JSON.stringify(check.params)}` : ""}\n`);
  }
  if (preview.warnings === null) deps.io.stderr("note: the agent's checks need analytics:read; they were not read.\n");

  if (changes.length === 0) {
    throw new ConfigError(
      `[nothing_to_publish] ${slug}'s draft equals production version ${versionName(preview.productionVersion)}: there is nothing to publish. Nothing was written.`,
    );
  }

  const plan = {
    title: `Publish ${slug}`,
    changes: [
      `Save the draft as a new version and serve it in production (now: version ${versionName(preview.productionVersion)}).`,
      `Sections that change: ${changes.map((change) => change.section).join(", ")}.`,
      ...(checks.length === 0 ? [] : [`${checks.length} check(s), printed above, apply; none blocks the publish.`]),
      ...(label === undefined ? [] : [`Label it ${JSON.stringify(label)}.`]),
      ...(note === undefined ? [] : [`Note: ${JSON.stringify(note)}.`]),
      "Publishing does not activate an inactive agent.",
    ],
    destructive: { confirm: slug },
  };
  if (!(await preflight(deps, scope, context, options, plan))) return;

  let res: ApiResponse;
  try {
    res = await call(deps, scope, {
      method: "POST",
      path: agentPath(slug, "/versions/publish"),
      body: { expectedDraftHash: preview.draftHash, ...(label === undefined ? {} : { label }), ...(note === undefined ? {} : { note }) },
    });
  } catch (error) {
    explainRefusal(error);
  }
  const body = res.body as { version?: { number?: unknown; label?: string | null }; previousProductionVersion?: VersionRef | null } | null;
  reportWrite(
    deps,
    context,
    res,
    `Published version ${versionName(body?.version as VersionRef | undefined)} of ${slug}; production served version ${versionName(body?.previousProductionVersion)} before.`,
  );
}

async function promote(args: string[], context: CommandContext | undefined, deps: ServiceDependencies): Promise<void> {
  const slug = requireSlug(args, "versions promote");
  const number = versionNumber(requireSecond(args, "versions promote", "version number"), "the version number");
  const options = args.slice(2);
  assertKnown(options, { value: ["--reason", "--confirm"] }, "agent versions promote option");
  const reason = takeValue(options, "--reason");

  const scope = await scopeFor(deps, context);
  // The preview writes nothing; the rollback is checked against its productionVersionId.
  const previewPath = versionPath(slug, number, "/promote/preview");
  const preview = (await call(deps, scope, { method: "POST", path: previewPath })).body as PromotePreview | null;
  if (preview === null || !("productionVersionId" in preview)) {
    throw new ConfigError(`POST ${previewPath} did not return a productionVersionId.`);
  }
  const warnings = Array.isArray(preview.warnings) ? preview.warnings : [];
  for (const warning of warnings) deps.io.stderr(`${warningLine(warning)}\n`);

  const blocking = warnings.filter((warning) => warning.blocking);
  if (blocking.length > 0) {
    throw new ConfigError(
      `[promote_blocked] Version ${number} of ${slug} cannot be brought to production: ${blocking.length} blocking warning(s) above. Nothing changed.`,
    );
  }
  if (preview.productionVersionId !== null && preview.productionVersionId === preview.version?.id) {
    throw new ConfigError(`[already_in_production] Production already serves version ${number} of ${slug}. Nothing changed.`);
  }

  const sections = (Array.isArray(preview.changes) ? preview.changes : []).map((change) => change.section);
  const plan = {
    title: `Bring version ${number} of ${slug} to production`,
    changes: [
      `Serve version ${number} in production (now: version ${versionName(preview.productionVersion)}). Only production moves: the draft, credentials and history stay as they are.`,
      sections.length === 0 ? "No section differs from production." : `Sections that change in production: ${sections.join(", ")}.`,
      ...(warnings.length === 0 ? [] : [`${warnings.length} warning(s), printed above, apply.`]),
      ...(reason === undefined ? [] : [`Reason: ${JSON.stringify(reason)}.`]),
    ],
    destructive: { confirm: slug },
  };
  if (!(await preflight(deps, scope, context, options, plan))) return;

  let res: ApiResponse;
  try {
    res = await call(deps, scope, {
      method: "POST",
      path: versionPath(slug, number, "/promote"),
      body: { expectedProductionVersionId: preview.productionVersionId, ...(reason === undefined ? {} : { reason }) },
    });
  } catch (error) {
    explainRefusal(error);
  }
  const body = res.body as { previousProductionVersion?: VersionRef | null } | null;
  reportWrite(
    deps,
    context,
    res,
    `Production of ${slug} now serves version ${number}; it served version ${versionName(body?.previousProductionVersion)} before.`,
  );
}

export const agentVersionsFamily: Record<string, Node> = {
  list: {
    summary: "list an agent's saved configuration versions, newest first",
    usage: "Usage: polyant-cli agent versions list <slug>",
    action: list,
  },
  show: {
    summary: "show one saved version, with each section's data",
    usage: `Usage: polyant-cli agent versions show <slug> <n>

Credential values are never part of a version; the output carries none.`,
    action: show,
  },
  diff: {
    summary: "what changes from one saved version to another, section by section",
    usage: "Usage: polyant-cli agent versions diff <slug> <from> <to>",
    action: diff,
  },
  notes: {
    summary: "list the notes on a version, or add one",
    usage: `Usage: polyant-cli agent versions notes <slug> <n>
       polyant-cli agent versions notes <slug> <n> --add <text>

Notes are never edited or deleted. Adding one needs a personal token: the engine
refuses a management key with 403, because a note names who wrote it.`,
    action: notes,
    mutates: true,
  },
  save: {
    summary: "save the agent's configuration as it is now as a new version",
    usage: `Usage: polyant-cli agent versions save <slug> [--label <text>] [--reason <text>]

With nothing changed since the latest version and neither --label nor --reason,
the engine returns that version instead of saving a new one. A label already in
use answers 409. Needs a personal token: the engine refuses a management key
with 403, because a version names who saved it.`,
    action: save,
    mutates: true,
  },
  restore: {
    summary: "rewrite the agent's live configuration from a saved version",
    usage: `Usage: polyant-cli agent versions restore <slug> <n> [--reason <text>] --yes --confirm <slug>

Asks the engine for a preview first and prints its warnings on stderr, the
blocking ones marked BLOCKING. Any blocking warning refuses the restore before
anything is written. Otherwise the restore sends the preview's liveHash, so a
configuration changed in between answers 409 and is left alone; run the command
again to preview it. Sections the version cannot bring back (a missing
credential, a locked section, one your role may not write) are skipped and
named in the warnings. Needs a personal token.`,
    action: restore,
    mutates: true,
  },
  publish: {
    summary: "with Versioning on, put the agent's draft in production as a new version",
    usage: `Usage: polyant-cli agent versions publish <slug> [--label <text>] [--note <text>] --yes --confirm <slug>

Asks the engine for a preview first and prints on stderr each section that
changes from production with who changed it, and the agent's checks, which never
block a publish (they need analytics:read). A draft equal to production stops
the command before anything is written. The publish then sends the preview's
draftHash, so a draft changed in between is refused and left alone; run the
command again to preview it. Publishing does not activate an inactive agent.
Needs a personal token.

Refusals name the engine's code in brackets, all with exit 2: [draft_changed],
[nothing_to_publish], [versioning_off], [label_taken].`,
    action: publish,
    mutates: true,
  },
  promote: {
    summary: "with Versioning on, bring a saved version back to production (the rollback)",
    usage: `Usage: polyant-cli agent versions promote <slug> <n> [--reason <text>] --yes --confirm <slug>

Asks the engine for a preview first and prints its warnings on stderr, the
blocking ones marked BLOCKING: what serving the version now would not give back
as saved. Any blocking warning refuses before anything changes. Only production
moves: the draft, credentials, webhook URLs and run history stay as they are.
The rollback sends the preview's production version, so production moved in
between is refused; run the command again to preview it. Needs a personal token.

Refusals name the engine's code in brackets, all with exit 2:
[promote_blocked], [already_in_production], [production_changed], [versioning_off].`,
    action: promote,
    mutates: true,
  },
};
