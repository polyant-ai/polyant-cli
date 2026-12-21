// SPDX-License-Identifier: Apache-2.0
import type { ApiResponse } from "../api/client.js";
import type { CommandContext } from "../command.js";
import { ConfigError, RemoteError } from "../exit.js";
import { writeRawResponse } from "../render/output.js";
import { renderTable } from "../render/table.js";
import { assertKnown, takeValue } from "../runtime/flags.js";
import { call, expectArray, scopeFor, text, wantsJson, type ServiceDependencies } from "../runtime/service.js";
import type { ResolvedScope } from "../runtime/scope.js";
import type { Node } from "../runtime/tree.js";
import { agentPath, preflight, reportWrite, requireSecond, requireSlug } from "../runtime/workspace.js";

/**
 * Saved versions of an agent's configuration (Enterprise, the versioned
 * configuration program): list, read, compare, annotate, save, restore, and
 * publish the draft or a saved version.
 *
 * A version is named by its label, the name the panel shows it by; the engine
 * addresses it by number, which the CLI shows only in `--json` output. Every
 * command that takes a version accepts its label or its number and resolves it
 * through the version list.
 *
 * Reads take any key that reads the agent. Saving, adding a note, restoring and
 * publishing are attributed to a person, so the engine refuses a management key
 * there with `403 agent_version_requires_person`; those need a personal token.
 */

type Author = { kind: "user"; userId: string | null; name: string | null; email: string | null } | { kind: "system"; name: string };

interface VersionRow {
  id?: string;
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

/** The engine's limit on a label's length (`AGENT_VERSION_LABEL_MAX_LENGTH`). */
const LABEL_MAX_LENGTH = 100;

/**
 * The label a person gives a version they save or publish: required, trimmed,
 * at most 100 characters, as the engine checks it. Uniqueness, whatever the
 * case, is the engine's to answer (`409 label_taken`).
 */
function requiredLabel(label: string | undefined, action: string): string {
  const trimmed = label?.trim() ?? "";
  if (trimmed.length === 0) {
    throw new ConfigError(`polyant-cli agent versions ${action} needs --label <text>: the label is the name the version is shown by.`);
  }
  if (trimmed.length > LABEL_MAX_LENGTH) throw new ConfigError(`--label is at most ${LABEL_MAX_LENGTH} characters.`);
  return trimmed;
}

/** How a version is named in text: its label, quoted. The number stands in only for an engine that sent no label. */
function versionName(ref: { number?: unknown; label?: string | null } | null | undefined): string {
  if (ref === null || ref === undefined) return "none";
  return ref.label ? JSON.stringify(ref.label) : `version ${text(ref.number)}`;
}

/** A version the command acts on: the number the engine addresses it by, and the label it is shown by. */
interface ResolvedVersion {
  number: string;
  label: string | null;
}

/**
 * Resolve a version reference, a label or a number, through the version list.
 * A label matches whatever its case, as the engine keeps labels unique. A
 * positive integer is the version's number, for scripts; when it is also the
 * label of another version the reference is ambiguous and refused.
 */
async function resolveVersion(
  deps: ServiceDependencies,
  scope: ResolvedScope,
  slug: string,
  reference: string,
): Promise<ResolvedVersion> {
  const ref = reference.trim();
  if (ref.length === 0) throw new ConfigError("A version reference needs a label or a number.");
  const path = agentPath(slug, "/versions");
  const res = await call(deps, scope, { path });
  const versions = expectArray<VersionRow>((res.body as { versions?: unknown } | null)?.versions, `GET ${path}`);
  const byLabel = versions.find((v) => typeof v.label === "string" && v.label.trim().toLowerCase() === ref.toLowerCase());
  const byNumber = /^[1-9][0-9]{0,8}$/.test(ref) ? versions.find((v) => v.number === Number(ref)) : undefined;
  if (byNumber !== undefined && byLabel !== undefined && byNumber !== byLabel) {
    throw new ConfigError(
      `${JSON.stringify(ref)} is ambiguous for ${slug}: it is the number of ${versionName(byNumber)} and the label of another version. Name the version by its label.`,
    );
  }
  const found = byNumber ?? byLabel;
  if (found === undefined) {
    throw new ConfigError(`${slug} has no version labelled ${JSON.stringify(ref)}. \`polyant-cli agent versions list ${slug}\` lists them.`);
  }
  return { number: String(found.number), label: found.label };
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
      headers: ["LABEL", "AUTHOR", "SOURCE", "SAVED", "REASON"],
      rows: versions.map((v) => [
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
  const reference = requireSecond(args, "versions show", "version label");
  assertKnown(args.slice(2), {}, "agent versions show option");
  const scope = await scopeFor(deps, context, "read");
  const { number } = await resolveVersion(deps, scope, slug, reference);
  const res = await call(deps, scope, { path: versionPath(slug, number) });
  writeRawResponse(deps.io, res.raw);
}

async function diff(args: string[], context: CommandContext | undefined, deps: ServiceDependencies): Promise<void> {
  const slug = requireSlug(args, "versions diff");
  const fromRef = requireSecond(args, "versions diff", "<from> version label");
  const toRef = args[2];
  if (toRef === undefined || toRef.startsWith("--")) throw new ConfigError("polyant-cli agent versions diff needs a <to> version label.");
  assertKnown(args.slice(3), {}, "agent versions diff option");
  const scope = await scopeFor(deps, context, "read");
  const from = (await resolveVersion(deps, scope, slug, fromRef)).number;
  const to = (await resolveVersion(deps, scope, slug, toRef)).number;
  const res = await call(deps, scope, { path: agentPath(slug, "/versions/compare"), query: { from, to } });
  writeRawResponse(deps.io, res.raw);
}

async function notes(args: string[], context: CommandContext | undefined, deps: ServiceDependencies): Promise<void> {
  const slug = requireSlug(args, "versions notes");
  const reference = requireSecond(args, "versions notes", "version label");
  const options = args.slice(2);
  assertKnown(options, { value: ["--add", "--confirm"] }, "agent versions notes option");
  const note = takeValue(options, "--add");

  if (note !== undefined) {
    if (note.trim().length === 0) throw new ConfigError("--add needs a note with some text in it.");
    const scope = await scopeFor(deps, context);
    const version = await resolveVersion(deps, scope, slug, reference);
    const path = versionPath(slug, version.number, "/notes");
    const plan = {
      title: `Add a note to ${versionName(version)} of ${slug}`,
      changes: [`Append: ${JSON.stringify(note)}`, "Notes are never edited or deleted."],
    };
    if (!(await preflight(deps, scope, context, options, plan))) return;
    const res = await call(deps, scope, { method: "POST", path, body: { text: note } });
    return reportWrite(deps, context, res, `Added a note to ${versionName(version)} of ${slug}.`);
  }

  const scope = await scopeFor(deps, context, "read");
  const version = await resolveVersion(deps, scope, slug, reference);
  const path = versionPath(slug, version.number, "/notes");
  const res = await call(deps, scope, { path });
  if (wantsJson(context)) return writeRawResponse(deps.io, res.raw);
  const rows = expectArray<NoteRow>((res.body as { notes?: unknown } | null)?.notes, `GET ${path}`);
  deps.io.stdout(
    `${renderTable({
      headers: ["WRITTEN", "AUTHOR", "NOTE"],
      rows: rows.map((n) => [text(n.createdAt), authorText(n.author), text(n.text)]),
      emptyMessage: `${versionName(version)} of ${slug} has no notes.`,
    })}\n`,
  );
}

async function save(args: string[], context: CommandContext | undefined, deps: ServiceDependencies): Promise<void> {
  const slug = requireSlug(args, "versions save");
  const options = args.slice(1);
  assertKnown(options, { value: ["--label", "--reason", "--confirm"] }, "agent versions save option");
  const label = requiredLabel(takeValue(options, "--label"), "save");
  const reason = takeValue(options, "--reason");

  const scope = await scopeFor(deps, context);
  const plan = {
    title: `Save a version of ${slug}`,
    changes: [
      `Record the agent's configuration as it is now as a new version labelled ${JSON.stringify(label)}.`,
      ...(reason === undefined ? [] : [`Reason: ${JSON.stringify(reason)}.`]),
    ],
  };
  if (!(await preflight(deps, scope, context, options, plan))) return;

  let res: ApiResponse;
  try {
    res = await call(deps, scope, {
      method: "POST",
      path: agentPath(slug, "/versions"),
      body: { label, ...(reason === undefined ? {} : { reason }) },
    });
  } catch (error) {
    explainRefusal(error);
  }
  const body = res.body as { version?: { number?: unknown; label?: string | null } } | null;
  reportWrite(deps, context, res, `Saved ${versionName(body?.version ?? { label })} of ${slug}.`);
}

function warningLine(warning: RestoreWarning): string {
  const where = warning.key === null ? warning.section : `${warning.section} ${warning.key}`;
  return `${warning.blocking ? "BLOCKING" : "warning"} [${warning.kind}] ${where}: ${warning.message}`;
}

async function restore(args: string[], context: CommandContext | undefined, deps: ServiceDependencies): Promise<void> {
  const slug = requireSlug(args, "versions restore");
  const reference = requireSecond(args, "versions restore", "version label");
  const options = args.slice(2);
  assertKnown(options, { value: ["--reason", "--confirm"] }, "agent versions restore option");
  const reason = takeValue(options, "--reason");

  const scope = await scopeFor(deps, context);
  const version = await resolveVersion(deps, scope, slug, reference);
  const { number } = version;
  const name = versionName(version);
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
      `${name} of ${slug} cannot be restored: ${blocking.length} blocking warning(s) above. Nothing was written.`,
    );
  }

  const sections = (Array.isArray(preview.changes) ? preview.changes : []).map((change) => change.section);
  const plan = {
    title: `Restore ${name} of ${slug}`,
    changes: [
      sections.length === 0
        ? "The live configuration already matches this version: no section changes."
        : `Rewrite the live configuration from ${name}: ${sections.join(", ")}.`,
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
  reportWrite(deps, context, res, `Restored ${name} of ${slug}.`);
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

function publishAuthorText(author: PublishAuthor): string {
  const who = author.kind === "management_key" ? "a management key" : author.kind === "unattributed" ? "unknown" : (author.name ?? author.email ?? "(deleted user)");
  return author.lastChangedAt === undefined ? who : `${who} at ${author.lastChangedAt}`;
}

/**
 * What a refusal of save or publish means for whoever ran the command, by the
 * engine's code. The exit code stays the one the status gives (2 for every 4xx):
 * the code itself, an API identifier, is named in brackets so a script can tell
 * them apart.
 */
const VERSION_REFUSALS: Record<string, string> = {
  draft_changed: "the draft changed after the preview, so nothing was published. Run the command again to preview the current draft.",
  nothing_to_publish: "the draft equals the published version, so there is nothing to publish.",
  versioning_off: "Versioning is off for this agent: its live configuration is what it serves. Use `agent versions save` and `restore` instead.",
  label_taken: "another version of the agent already holds that label, whatever its case. Choose another --label.",
  label_required: "a version needs a label, the name it is shown by. Give --label <text>.",
  production_changed: "the published version changed after the preview, so nothing changed. Run the command again to preview what is published now.",
  already_in_production: "that version is already published; nothing changed.",
  promote_blocked: "with that version published the agent would refuse every turn, so the published version was left alone. Fix the blocking warnings first.",
};

/** A save or publish refusal reworded with what it means; anything else passes through. */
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
  assertKnown(options, { value: ["--label", "--note", "--version", "--reason", "--confirm"] }, "agent versions publish option");
  const reference = takeValue(options, "--version");
  if (reference !== undefined) {
    for (const flag of ["--label", "--note"]) {
      if (options.includes(flag)) {
        throw new ConfigError(`${flag} names a new version: a saved version published again keeps its label. Use --reason to say why.`);
      }
    }
    return publishSaved(slug, reference, options, context, deps);
  }
  if (options.includes("--reason")) throw new ConfigError("--reason goes with --version; publishing the draft takes --note.");
  const label = requiredLabel(takeValue(options, "--label"), "publish");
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
      `[nothing_to_publish] ${slug}'s draft equals the published version ${versionName(preview.productionVersion)}: there is nothing to publish. Nothing was written.`,
    );
  }

  const plan = {
    title: `Publish ${slug}`,
    changes: [
      preview.productionVersion === null
        ? `Save the draft as a new version labelled ${JSON.stringify(label)} and publish it: the agent's first published version.`
        : `Save the draft as a new version labelled ${JSON.stringify(label)} and publish it in place of ${versionName(preview.productionVersion)}.`,
      `Sections that change: ${changes.map((change) => change.section).join(", ")}.`,
      ...(checks.length === 0 ? [] : [`${checks.length} check(s), printed above, apply; none blocks the publish.`]),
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
      body: { expectedDraftHash: preview.draftHash, label, ...(note === undefined ? {} : { note }) },
    });
  } catch (error) {
    explainRefusal(error);
  }
  const body = res.body as { version?: { number?: unknown; label?: string | null }; previousProductionVersion?: VersionRef | null } | null;
  reportWrite(
    deps,
    context,
    res,
    body?.previousProductionVersion
      ? `Published ${versionName(body?.version ?? { label })} of ${slug} in place of ${versionName(body.previousProductionVersion)}.`
      : `Published ${versionName(body?.version ?? { label })} of ${slug}.`,
  );
}

/**
 * Publish a saved version again, the rollback: only the published pointer moves.
 * The engine's route keeps its name, `promote`.
 */
async function publishSaved(
  slug: string,
  reference: string,
  options: string[],
  context: CommandContext | undefined,
  deps: ServiceDependencies,
): Promise<void> {
  const reason = takeValue(options, "--reason");

  const scope = await scopeFor(deps, context);
  const version = await resolveVersion(deps, scope, slug, reference);
  const { number } = version;
  const name = versionName(version);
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
      `[promote_blocked] ${name} of ${slug} cannot be published: ${blocking.length} blocking warning(s) above. Nothing changed.`,
    );
  }
  if (preview.productionVersionId !== null && preview.productionVersionId === preview.version?.id) {
    throw new ConfigError(`[already_in_production] ${name} of ${slug} is already published. Nothing changed.`);
  }

  const sections = (Array.isArray(preview.changes) ? preview.changes : []).map((change) => change.section);
  const plan = {
    title: `Publish ${name} of ${slug}`,
    changes: [
      preview.productionVersion === null
        ? `Publish ${name}: the agent has no published version now. Only the published version moves: the draft, credentials and history stay as they are.`
        : `Publish ${name} in place of ${versionName(preview.productionVersion)}. Only the published version moves: the draft, credentials and history stay as they are.`,
      sections.length === 0 ? "No section differs from the published version." : `Sections that change from the published version: ${sections.join(", ")}.`,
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
    body?.previousProductionVersion
      ? `Published ${name} of ${slug} in place of ${versionName(body.previousProductionVersion)}.`
      : `Published ${name} of ${slug}.`,
  );
}

/** `promote`, kept as a deprecated alias of `publish --version`. */
async function promote(args: string[], context: CommandContext | undefined, deps: ServiceDependencies): Promise<void> {
  const slug = requireSlug(args, "versions promote");
  const reference = requireSecond(args, "versions promote", "version label");
  const options = args.slice(2);
  assertKnown(options, { value: ["--reason", "--confirm"] }, "agent versions promote option");
  deps.io.stderr(`note: \`agent versions promote\` is deprecated; use \`agent versions publish ${slug} --version <label>\`.\n`);
  return publishSaved(slug, reference, options, context, deps);
}

const VERSION_REFERENCE = `<version> is a version's label, the name it is shown by, matched whatever its
case. A positive integer is the version's number, for scripts (\`list --json\`
shows it); one that is also another version's label is refused as ambiguous.`;

export const agentVersionsFamily: Record<string, Node> = {
  list: {
    summary: "list an agent's saved configuration versions by label, newest first",
    usage: `Usage: polyant-cli agent versions list <slug>

With --json the engine's body passes through, with each version's number.`,
    action: list,
  },
  show: {
    summary: "show one saved version, with each section's data",
    usage: `Usage: polyant-cli agent versions show <slug> <version>

${VERSION_REFERENCE}
Credential values are never part of a version; the output carries none.`,
    action: show,
  },
  diff: {
    summary: "what changes from one saved version to another, section by section",
    usage: `Usage: polyant-cli agent versions diff <slug> <from> <to>

<from> and <to> are versions. ${VERSION_REFERENCE}`,
    action: diff,
  },
  notes: {
    summary: "list the notes on a version, or add one",
    usage: `Usage: polyant-cli agent versions notes <slug> <version>
       polyant-cli agent versions notes <slug> <version> --add <text>

${VERSION_REFERENCE}
Notes are never edited or deleted. Adding one needs a personal token: the engine
refuses a management key with 403, because a note names who wrote it.`,
    action: notes,
    mutates: true,
  },
  save: {
    summary: "save the agent's configuration as it is now as a new version",
    usage: `Usage: polyant-cli agent versions save <slug> --label <text> [--reason <text>]

The label is required: it is the name the version is shown by, at most 100
characters, unique for the agent whatever its case. A label already in use is
refused with [label_taken], exit 2. Needs a personal token: the engine refuses a
management key with 403, because a version names who saved it.`,
    action: save,
    mutates: true,
  },
  restore: {
    summary: "rewrite the agent's live configuration from a saved version",
    usage: `Usage: polyant-cli agent versions restore <slug> <version> [--reason <text>] --yes --confirm <slug>

${VERSION_REFERENCE}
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
    summary: "with Versioning on, publish the agent's draft as a new version, or publish a saved version again",
    usage: `Usage: polyant-cli agent versions publish <slug> --label <text> [--note <text>] --yes --confirm <slug>
       polyant-cli agent versions publish <slug> --version <version> [--reason <text>] --yes --confirm <slug>

The first form saves the draft as a new version labelled --label and publishes
it. The label is required: at most 100 characters, unique for the agent whatever
its case. The command asks the engine for a preview first and prints on stderr
each section that changes from the published version with who changed it, and
the agent's checks, which never block a publish (they need analytics:read). A
draft equal to the published version stops the command before anything is
written. The publish then sends the preview's draftHash, so a draft changed in
between is refused and left alone; run the command again to preview it.

The second form publishes a saved version again: the rollback. ${VERSION_REFERENCE}
The preview's warnings go to stderr, the blocking ones marked BLOCKING: what
publishing the version now would not give back as saved. Any blocking warning
refuses before anything changes. Only the published version moves: the draft,
credentials, webhook URLs and run history stay as they are. The command sends the
preview's published version, so one that changed in between is refused; run the
command again to preview it.

Publishing does not activate an inactive agent. Needs a personal token. Refusals
name the engine's code in brackets, all with exit 2: [draft_changed],
[nothing_to_publish], [versioning_off], [label_taken], [label_required],
[promote_blocked], [already_in_production], [production_changed].`,
    action: publish,
    mutates: true,
  },
  promote: {
    summary: "deprecated: use publish --version",
    usage: `Usage: polyant-cli agent versions promote <slug> <version> [--reason <text>] --yes --confirm <slug>

Deprecated alias of \`polyant-cli agent versions publish <slug> --version <version>\`,
kept for scripts. It behaves the same and prints a note on stderr.`,
    action: promote,
    mutates: true,
  },
};
