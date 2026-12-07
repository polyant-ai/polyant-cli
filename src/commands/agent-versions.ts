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
 * configuration program): list, read, compare, annotate, save and restore.
 *
 * Reads take any key that reads the agent. Saving, adding a note and restoring
 * are attributed to a person, so the engine refuses a management key there with
 * `403 agent_version_requires_person`; those need a personal token.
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
};
