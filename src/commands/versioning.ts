// SPDX-License-Identifier: Apache-2.0
import type { ApiResponse } from "../api/client.js";
import type { CommandContext } from "../command.js";
import { ConfigError, RemoteError } from "../exit.js";
import { writePrettyResource, writeRawResponse } from "../render/output.js";
import { assertKnown } from "../runtime/flags.js";
import { orgPath, preflight as orgPreflight, readScope, report, requirePositional } from "../runtime/org.js";
import type { MutationPlan } from "../runtime/confirm.js";
import { call, scopeFor, text, wantsJson, type ServiceDependencies } from "../runtime/service.js";
import type { ResolvedScope } from "../runtime/scope.js";
import type { Node } from "../runtime/tree.js";
import { agentPath, preflight as agentPreflight, requireSlug } from "../runtime/workspace.js";

/**
 * The Versioning setting (Enterprise, the versioned configuration program): with
 * it on an agent serves its published version, and its edits are a draft until
 * `agent versions publish`. Held at the organisation, a
 * workspace and one agent, inherited downwards; the organisation and a workspace
 * may lock their value.
 *
 * Every change previews first: the engine lists the agents it would turn off,
 * with the unpublished changes each draft would put live, and the agents it
 * would turn on, with how each gets its published version. A change that puts
 * an unpublished draft live is destructive and needs `--confirm <name>`.
 */

interface TurningOff {
  agentSlug: string;
  productionVersion: { number: number; label: string | null } | null;
  changes: { section: string }[];
  error: string | null;
}

interface VersioningPreview {
  changed: boolean;
  turningOff: TurningOff[];
  agentsWithUnpublishedChanges: number;
  turningOn: { agentSlug: string; outcome: string; versionNumber: number | null; versionLabel?: string | null }[];
  unserializable: { agentSlug: string; error: string }[];
}

interface Lockable {
  enabled: boolean;
  allowOverride: boolean;
}

/** What each refusal of a change means, by the engine's code. */
const REFUSALS: Record<string, string> = {
  setting_locked: "a level above locks Versioning; change it there, or ask whoever holds that level.",
  versioning_unsaved_agents: "some agents' configuration cannot be saved as a version, so Versioning was not turned on. Nothing was written.",
};

function explainRefusal(error: unknown): never {
  if (error instanceof RemoteError && error.engineCode !== undefined && REFUSALS[error.engineCode] !== undefined) {
    throw new RemoteError(`[${error.engineCode}] ${error.message} — ${REFUSALS[error.engineCode]}`, error.code, error.status, error.engineCode);
  }
  throw error;
}

function lockableText(row: Lockable | null | undefined): string {
  if (row === null || row === undefined) return "(not set)";
  return `${row.enabled ? "on" : "off"}${row.allowOverride ? "" : ", locked"}`;
}

/** `--on` or `--off`, exactly one. */
/** How an agent turned on gets its published version, by the engine's outcome code. */
const TURNING_ON_OUTCOMES: Record<string, string> = {
  keeps_production: "keeps its published version",
  reuses_version: "publishes its latest saved version, equal to its configuration",
  saves_version: "saves its configuration as a new version and publishes it",
};

function enabledFrom(options: readonly string[], action: string): boolean {
  const on = options.includes("--on");
  const off = options.includes("--off");
  if (on === off) throw new ConfigError(`polyant-cli ${action} needs exactly one of --on or --off.`);
  return on;
}

/** The preview's findings on stderr, and the recap lines they lead to. */
function previewLines(deps: ServiceDependencies, preview: VersioningPreview): string[] {
  const turningOff = Array.isArray(preview.turningOff) ? preview.turningOff : [];
  const turningOn = Array.isArray(preview.turningOn) ? preview.turningOn : [];
  for (const agent of turningOff) {
    const sections = (agent.changes ?? []).map((change) => change.section);
    const detail =
      agent.error !== null
        ? `cannot compare: ${agent.error}`
        : sections.length === 0
          ? "draft equals the published version"
          : `draft goes live: ${sections.join(", ")}`;
    deps.io.stderr(`turning off ${agent.agentSlug}: ${detail}\n`);
  }
  for (const agent of turningOn) {
    const outcome = TURNING_ON_OUTCOMES[agent.outcome] ?? agent.outcome;
    const version = agent.versionLabel ? ` (${JSON.stringify(agent.versionLabel)})` : "";
    deps.io.stderr(`turning on ${agent.agentSlug}: ${outcome}${version}\n`);
  }
  if (preview.changed === false) return ["No agent changes mode."];
  return [
    ...(turningOff.length === 0 ? [] : [`${turningOff.length} agent(s) stop serving a saved version and serve their draft.`]),
    ...(preview.agentsWithUnpublishedChanges > 0
      ? [`${preview.agentsWithUnpublishedChanges} of them have unpublished changes, which go live.`]
      : []),
    ...(turningOn.length === 0 ? [] : [`${turningOn.length} agent(s) start serving a saved version of their configuration as it is now.`]),
  ];
}

interface Change {
  readonly scope: ResolvedScope;
  readonly path: string;
  /** The PUT body, or null to DELETE the level's own value. */
  readonly body: Record<string, unknown> | null;
  readonly title: string;
  readonly what: string;
  /** What `--confirm` must name when the change puts an unpublished draft live. */
  readonly confirmName: string;
  readonly confirm: (plan: Omit<MutationPlan, "scope">) => Promise<boolean>;
}

/** Preview, recap, confirm, write: the common body of every set and unset. */
async function change(deps: ServiceDependencies, change: Change): Promise<ApiResponse | undefined> {
  const previewRes = await call(deps, change.scope, {
    method: "POST",
    path: `${change.path}/preview`,
    body: change.body ?? { remove: true },
  }).catch(explainRefusal);
  const preview = (previewRes.body ?? {}) as VersioningPreview;
  const lines = previewLines(deps, preview);
  const unserializable = Array.isArray(preview.unserializable) ? preview.unserializable : [];
  if (unserializable.length > 0) {
    throw new ConfigError(
      `[versioning_unsaved_agents] Versioning cannot be turned on: ${unserializable.map((a) => `${a.agentSlug} (${a.error})`).join(", ")}. Nothing was written.`,
    );
  }
  const destructive = preview.agentsWithUnpublishedChanges > 0;
  const proceed = await change.confirm({
    title: change.title,
    changes: [change.what, ...lines],
    ...(destructive ? { destructive: { confirm: change.confirmName } } : {}),
  });
  if (!proceed) return undefined;
  return call(deps, change.scope, change.body === null ? { method: "DELETE", path: change.path } : { method: "PUT", path: change.path, body: change.body }).catch(
    explainRefusal,
  );
}

// --- agent -----------------------------------------------------------------

interface AgentVersioning {
  own: { enabled: boolean } | null;
  effective: { enabled: boolean; source: string | null; lockedBy: string | null };
  ownInactive: boolean;
  productionVersionId: string | null;
}

/** The label of the published version, read from the version list; its id when the list does not name it. */
async function publishedLabel(deps: ServiceDependencies, scope: ResolvedScope, slug: string, id: string): Promise<string> {
  const res = await call(deps, scope, { path: agentPath(slug, "/versions") });
  const versions = (res.body as { versions?: unknown } | null)?.versions;
  const found = Array.isArray(versions) ? (versions as { id?: unknown; label?: unknown }[]).find((v) => v.id === id) : undefined;
  return typeof found?.label === "string" && found.label.length > 0 ? JSON.stringify(found.label) : text(id);
}

async function agentGet(args: string[], context: CommandContext | undefined, deps: ServiceDependencies): Promise<void> {
  const slug = requireSlug(args, "versioning get");
  assertKnown(args.slice(1), {}, "agent versioning get option");
  const scope = await scopeFor(deps, context, "read");
  const res = await call(deps, scope, { path: agentPath(slug, "/versioning") });
  if (wantsJson(context)) return writeRawResponse(deps.io, res.raw);
  const body = (res.body ?? {}) as AgentVersioning;
  const published = body.productionVersionId === null ? "(none)" : await publishedLabel(deps, scope, slug, body.productionVersionId);
  writePrettyResource(deps.io, [
    { label: "in force", value: body.effective?.enabled ? "on" : "off" },
    { label: "from", value: text(body.effective?.source ?? "default (off)") },
    { label: "locked by", value: text(body.effective?.lockedBy) },
    {
      label: "agent's own",
      value: body.own === null ? "(not set)" : `${body.own.enabled ? "on" : "off"}${body.ownInactive ? " (overridden by a lock above)" : ""}`,
    },
    { label: "published version", value: published },
  ]);
}

async function agentSet(args: string[], context: CommandContext | undefined, deps: ServiceDependencies): Promise<void> {
  const slug = requireSlug(args, "versioning set");
  const options = args.slice(1);
  assertKnown(options, { value: ["--confirm"], boolean: ["--on", "--off"] }, "agent versioning set option");
  const enabled = enabledFrom(options, "agent versioning set");
  const scope = await scopeFor(deps, context);
  const res = await change(deps, {
    scope,
    path: agentPath(slug, "/versioning"),
    body: { enabled },
    title: `Turn Versioning ${enabled ? "on" : "off"} for ${slug}`,
    what: `Store ${enabled ? "on" : "off"} as ${slug}'s own value.`,
    confirmName: slug,
    confirm: (plan) => agentPreflight(deps, scope, context, options, plan),
  });
  if (res !== undefined) report(deps, context, res.raw, `Versioning is ${enabled ? "on" : "off"} for ${slug}.`);
}

async function agentUnset(args: string[], context: CommandContext | undefined, deps: ServiceDependencies): Promise<void> {
  const slug = requireSlug(args, "versioning unset");
  const options = args.slice(1);
  assertKnown(options, { value: ["--confirm"] }, "agent versioning unset option");
  const scope = await scopeFor(deps, context);
  const res = await change(deps, {
    scope,
    path: agentPath(slug, "/versioning"),
    body: null,
    title: `Remove ${slug}'s own Versioning value`,
    what: `${slug} follows its workspace and organisation again.`,
    confirmName: slug,
    confirm: (plan) => agentPreflight(deps, scope, context, options, plan),
  });
  if (res !== undefined) report(deps, context, res.raw, `${slug} follows the Versioning of the levels above.`);
}

// --- organisation and workspace ----------------------------------------------

function lockableBody(options: readonly string[], action: string): { enabled: boolean; allowOverride: boolean } {
  return { enabled: enabledFrom(options, action), allowOverride: !options.includes("--lock") };
}

function lockableWhat(body: { enabled: boolean; allowOverride: boolean }, below: string): string {
  return `Store ${body.enabled ? "on" : "off"}${body.allowOverride ? `, which ${below} may override` : `, locked: ${below} follow it`}.`;
}

async function orgGet(args: string[], context: CommandContext | undefined, deps: ServiceDependencies): Promise<void> {
  assertKnown(args, {}, "org versioning get option");
  const { scope, org } = await readScope(deps, context);
  const res = await call(deps, scope, { path: orgPath(org, "/versioning") });
  if (wantsJson(context)) return writeRawResponse(deps.io, res.raw);
  const body = (res.body ?? {}) as { versioning?: Lockable | null };
  writePrettyResource(deps.io, [{ label: "organisation", value: body.versioning ? lockableText(body.versioning) : "(not set: off)" }]);
}

async function orgSet(args: string[], context: CommandContext | undefined, deps: ServiceDependencies): Promise<void> {
  assertKnown(args, { value: ["--confirm"], boolean: ["--on", "--off", "--lock"] }, "org versioning set option");
  const body = lockableBody(args, "org versioning set");
  const { scope, org } = await readScope(deps, context);
  const res = await change(deps, {
    scope,
    path: orgPath(org, "/versioning"),
    body,
    title: `Turn Versioning ${body.enabled ? "on" : "off"} for organisation ${org}`,
    what: lockableWhat(body, "workspaces and agents"),
    confirmName: org,
    confirm: (plan) => orgPreflight(deps, scope, org, context, args, plan),
  });
  if (res !== undefined) report(deps, context, res.raw, `Versioning is ${body.enabled ? "on" : "off"} for organisation ${org}.`);
}

async function orgUnset(args: string[], context: CommandContext | undefined, deps: ServiceDependencies): Promise<void> {
  assertKnown(args, { value: ["--confirm"] }, "org versioning unset option");
  const { scope, org } = await readScope(deps, context);
  const res = await change(deps, {
    scope,
    path: orgPath(org, "/versioning"),
    body: null,
    title: `Remove organisation ${org}'s Versioning value`,
    what: "Agents with no value of their own or of their workspace go back to the default: off.",
    confirmName: org,
    confirm: (plan) => orgPreflight(deps, scope, org, context, args, plan),
  });
  if (res !== undefined) report(deps, context, res.raw, `Organisation ${org} holds no Versioning value.`);
}

function workspaceVersioningPath(org: string, workspace: string): string {
  return orgPath(org, `/workspaces/${encodeURIComponent(workspace)}/versioning`);
}

async function workspaceGet(args: string[], context: CommandContext | undefined, deps: ServiceDependencies): Promise<void> {
  const workspace = requirePositional(args, "workspace versioning get", "workspace slug");
  assertKnown(args.slice(1), {}, "workspace versioning get option");
  const { scope, org } = await readScope(deps, context);
  const res = await call(deps, scope, { path: workspaceVersioningPath(org, workspace) });
  if (wantsJson(context)) return writeRawResponse(deps.io, res.raw);
  const body = (res.body ?? {}) as { versioning?: Lockable | null; organizationVersioning?: Lockable | null; lockedBy?: string | null };
  writePrettyResource(deps.io, [
    { label: "workspace", value: lockableText(body.versioning) },
    { label: "organisation", value: lockableText(body.organizationVersioning) },
    { label: "locked by", value: text(body.lockedBy) },
  ]);
}

async function workspaceSet(args: string[], context: CommandContext | undefined, deps: ServiceDependencies): Promise<void> {
  const workspace = requirePositional(args, "workspace versioning set", "workspace slug");
  const options = args.slice(1);
  assertKnown(options, { value: ["--confirm"], boolean: ["--on", "--off", "--lock"] }, "workspace versioning set option");
  const body = lockableBody(options, "workspace versioning set");
  const { scope, org } = await readScope(deps, context);
  const res = await change(deps, {
    scope,
    path: workspaceVersioningPath(org, workspace),
    body,
    title: `Turn Versioning ${body.enabled ? "on" : "off"} for workspace ${workspace}`,
    what: lockableWhat(body, "its agents"),
    confirmName: workspace,
    confirm: (plan) => orgPreflight(deps, scope, org, context, options, plan),
  });
  if (res !== undefined) report(deps, context, res.raw, `Versioning is ${body.enabled ? "on" : "off"} for workspace ${workspace}.`);
}

async function workspaceUnset(args: string[], context: CommandContext | undefined, deps: ServiceDependencies): Promise<void> {
  const workspace = requirePositional(args, "workspace versioning unset", "workspace slug");
  const options = args.slice(1);
  assertKnown(options, { value: ["--confirm"] }, "workspace versioning unset option");
  const { scope, org } = await readScope(deps, context);
  const res = await change(deps, {
    scope,
    path: workspaceVersioningPath(org, workspace),
    body: null,
    title: `Remove workspace ${workspace}'s Versioning value`,
    what: `${workspace}'s agents follow the organisation again, unless they hold a value of their own.`,
    confirmName: workspace,
    confirm: (plan) => orgPreflight(deps, scope, org, context, options, plan),
  });
  if (res !== undefined) report(deps, context, res.raw, `Workspace ${workspace} holds no Versioning value.`);
}

const CHANGE_NOTE = `Previews first and prints on stderr each agent the change turns off (whose
draft then goes live) or on (which then serves its published version). A change that
puts unpublished changes live needs --yes --confirm <name>. Refusals name the
engine's code in brackets, exit 2: [setting_locked], [versioning_unsaved_agents].`;

export const agentVersioningFamily: Record<string, Node> = {
  get: {
    summary: "whether the agent serves saved versions, where that comes from, and its published version",
    usage: "Usage: polyant-cli agent versioning get <slug>",
    action: agentGet,
  },
  set: {
    summary: "store the agent's own Versioning value",
    usage: `Usage: polyant-cli agent versioning set <slug> --on|--off [--yes] [--confirm <slug>]

${CHANGE_NOTE} Needs agent:write.`,
    action: agentSet,
    mutates: true,
  },
  unset: {
    summary: "remove the agent's own Versioning value: it follows the levels above",
    usage: `Usage: polyant-cli agent versioning unset <slug> [--yes] [--confirm <slug>]

${CHANGE_NOTE} Needs agent:write.`,
    action: agentUnset,
    mutates: true,
  },
};

/** `org versioning` and `workspace versioning`, merged into those families. */
export const VERSIONING_FAMILY_EXTRAS: Record<string, Record<string, Node>> = {
  org: {
    versioning: {
      get: {
        summary: "the organisation's own Versioning value",
        usage: "Usage: polyant-cli org versioning get",
        action: orgGet,
      },
      set: {
        summary: "store the organisation's Versioning value, optionally locked",
        usage: `Usage: polyant-cli org versioning set --on|--off [--lock] [--yes] [--confirm <org>]

--lock makes workspaces and agents follow it; without it they may override it.
${CHANGE_NOTE} Needs org.governance:write.`,
        action: orgSet,
        mutates: true,
      },
      unset: {
        summary: "remove the organisation's Versioning value",
        usage: `Usage: polyant-cli org versioning unset [--yes] [--confirm <org>]

${CHANGE_NOTE} Needs org.governance:write.`,
        action: orgUnset,
        mutates: true,
      },
    },
  },
  workspace: {
    versioning: {
      get: {
        summary: "one workspace's Versioning value, with the organisation's above it",
        usage: "Usage: polyant-cli workspace versioning get <workspace>",
        action: workspaceGet,
      },
      set: {
        summary: "store one workspace's Versioning value, optionally locked",
        usage: `Usage: polyant-cli workspace versioning set <workspace> --on|--off [--lock] [--yes] [--confirm <workspace>]

--lock makes its agents follow it; without it they may override it.
${CHANGE_NOTE} Needs agent.governance:write in that workspace.`,
        action: workspaceSet,
        mutates: true,
      },
      unset: {
        summary: "remove one workspace's Versioning value",
        usage: `Usage: polyant-cli workspace versioning unset <workspace> [--yes] [--confirm <workspace>]

${CHANGE_NOTE} Needs agent.governance:write in that workspace.`,
        action: workspaceUnset,
        mutates: true,
      },
    },
  },
};
