// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it, vi } from "vitest";
import type { ApiResponse, RequestOptions } from "../api/client.js";
import type { Command, CommandContext } from "../command.js";
import type { WorkspaceConfig } from "../config.js";
import { ExitCode, RemoteError } from "../exit.js";
import type { GlobalOptions } from "../runtime/global-options.js";
import type { ServiceDependencies } from "../runtime/service.js";
import { createAdminCommands } from "./admin.js";
import { createAgentCommand, type AgentCommandDependencies } from "./agent.js";

/** The Versioning setting at its three levels (Enterprise, versioned configuration). */

const CONFIG: WorkspaceConfig = {
  default: "dev",
  targets: { dev: { baseUrl: "http://localhost:4000", keyEnv: "POLYANT_KEY_DEV" } },
  contexts: { dev: { target: "dev", org: "acme-org", workspace: "ws-1" } },
  defaultContext: "dev",
};

function response(body: unknown, status = 200): ApiResponse {
  return { status, raw: JSON.stringify(body), body };
}

function deps(responses: (ApiResponse | Error)[]) {
  const out: string[] = [];
  const err: string[] = [];
  const calls: RequestOptions[] = [];
  const queue = [...responses];
  const request = vi.fn(async (_target: unknown, opts: RequestOptions) => {
    calls.push(opts);
    const next = queue.shift();
    if (next === undefined) throw new Error(`Unexpected request: ${opts.method ?? "GET"} ${opts.path}`);
    if (next instanceof Error) throw next;
    return next;
  });
  const overrides = {
    request: request as unknown as ServiceDependencies["request"],
    loadConfig: async () => CONFIG,
    env: { POLYANT_KEY_DEV: "pat_dev_secret" },
    io: {
      stdout: (text: string) => out.push(text),
      stderr: (text: string) => err.push(text),
      input: { isTTY: false, readLine: async () => "" },
    },
  };
  return { overrides, out, err, calls };
}

function context(global: Partial<GlobalOptions> = {}): CommandContext {
  return { path: [], global: { json: false, yes: false, dryRun: false, ...global } };
}

function leafOf(node: Command | undefined, path: string[]) {
  for (const segment of path) node = node?.children?.[segment];
  if (node?.run === undefined) throw new Error(`No such action: ${path.join(" ")}`);
  return node.run.bind(node);
}

function agentLeaf(responses: (ApiResponse | Error)[], action: string) {
  const h = deps(responses);
  const command = createAgentCommand(h.overrides as unknown as Partial<AgentCommandDependencies>);
  return { ...h, run: leafOf(command, ["versioning", action]) };
}

function adminLeaf(responses: (ApiResponse | Error)[], path: string[]) {
  const h = deps(responses);
  const commands = createAdminCommands(h.overrides);
  return { ...h, run: leafOf(commands[path[0]], path.slice(1)) };
}

const NOTHING = { changed: false, turningOff: [], agentsWithUnpublishedChanges: 0, turningOn: [], unserializable: [] };

const TURNING_OFF = {
  changed: true,
  turningOff: [
    { agentSlug: "acme", productionVersion: { number: 3, label: null }, changes: [{ section: "prompts", changes: [], authors: [] }], error: null },
  ],
  agentsWithUnpublishedChanges: 1,
  turningOn: [],
  unserializable: [],
};

const TURNING_ON = {
  changed: true,
  turningOff: [],
  agentsWithUnpublishedChanges: 0,
  turningOn: [{ agentSlug: "acme", agentName: "Acme", outcome: "reuses_version", versionNumber: 5, versionLabel: "spring" }],
  unserializable: [],
};

describe("agent versioning get", () => {
  const BODY = {
    own: { enabled: true },
    effective: { enabled: true, source: "agent", lockedBy: null },
    ownInactive: false,
    productionVersionId: "11111111-1111-4111-8111-111111111111",
  };

  const VERSIONS = { versions: [{ id: "11111111-1111-4111-8111-111111111111", number: 3, label: "spring" }] };

  it("reads the agent's value, what is in force and its published version by label", async () => {
    const h = agentLeaf([response(BODY), response(VERSIONS)], "get");

    await h.run(["acme"], context());

    expect(h.calls[0]).toMatchObject({ path: "/api/instances/acme/versioning" });
    expect(h.calls[1]).toMatchObject({ path: "/api/instances/acme/versions" });
    const out = h.out.join("");
    expect(out).toMatch(/in force:\s+on/);
    expect(out).toMatch(/from:\s+agent/);
    expect(out).toMatch(/published version:\s+"spring"/);
  });

  it("reads no version list when nothing is published", async () => {
    const h = agentLeaf([response({ ...BODY, productionVersionId: null })], "get");

    await h.run(["acme"], context());

    expect(h.calls).toHaveLength(1);
    expect(h.out.join("")).toMatch(/published version:\s+\(none\)/);
  });

  it("passes the body through with --json", async () => {
    const h = agentLeaf([response(BODY)], "get");

    await h.run(["acme"], context({ json: true }));

    expect(h.out.join("")).toBe(JSON.stringify(BODY));
  });
});

describe("agent versioning set", () => {
  it("previews, then turns Versioning on with a plain --yes when no draft goes live", async () => {
    const h = agentLeaf([response(TURNING_ON), response({ saved: true, turnedOn: [] })], "set");

    await h.run(["acme", "--on"], context({ yes: true }));

    expect(h.calls[0]).toMatchObject({ method: "POST", path: "/api/instances/acme/versioning/preview", body: { enabled: true } });
    expect(h.calls[1]).toMatchObject({ method: "PUT", path: "/api/instances/acme/versioning", body: { enabled: true } });
    expect(h.err.join("")).toContain('turning on acme: publishes its latest saved version, equal to its configuration ("spring")');
    expect(h.out.join("")).toBe("Versioning is on for acme.\n");
  });

  it("needs --confirm <slug> when turning off puts unpublished changes live", async () => {
    const h = agentLeaf([response(TURNING_OFF)], "set");

    await expect(h.run(["acme", "--off"], context({ yes: true }))).rejects.toThrow(/--confirm acme is required/);
    expect(h.calls).toHaveLength(1);
    expect(h.err.join("")).toContain("turning off acme: draft goes live: prompts");
  });

  it("turns off with --confirm", async () => {
    const h = agentLeaf([response(TURNING_OFF), response({ saved: true, turnedOn: [] })], "set");

    await h.run(["acme", "--off", "--confirm", "acme"], context({ yes: true }));

    expect(h.calls[1]).toMatchObject({ method: "PUT", body: { enabled: false } });
  });

  it("needs exactly one of --on and --off before sending", async () => {
    const h = agentLeaf([], "set");

    await expect(h.run(["acme"], context({ yes: true }))).rejects.toThrow(/exactly one of --on or --off/);
    await expect(h.run(["acme", "--on", "--off"], context({ yes: true }))).rejects.toThrow(/exactly one of --on or --off/);
    expect(h.calls).toHaveLength(0);
  });

  it("stops before writing when an agent's configuration cannot be saved as a version", async () => {
    const h = agentLeaf([response({ ...TURNING_ON, unserializable: [{ agentSlug: "acme", error: "bad section" }] })], "set");

    const run = h.run(["acme", "--on"], context({ yes: true }));

    await expect(run).rejects.toThrow(/\[versioning_unsaved_agents\].*acme \(bad section\)/);
    await expect(run).rejects.toMatchObject({ code: ExitCode.Config });
    expect(h.calls).toHaveLength(1);
  });

  it("explains a setting_locked refusal, keeping exit 2", async () => {
    const locked = new RemoteError("Versioning is locked by the organization", ExitCode.Config, 409, "setting_locked");
    const h = agentLeaf([response(NOTHING), locked], "set");

    const run = h.run(["acme", "--on"], context({ yes: true }));

    await expect(run).rejects.toThrow(/\[setting_locked\].*a level above locks Versioning/);
    await expect(run).rejects.toMatchObject({ code: ExitCode.Config, status: 409 });
  });

  it("previews but writes nothing under --dry-run", async () => {
    const h = agentLeaf([response(TURNING_OFF)], "set");

    await h.run(["acme", "--off"], context({ dryRun: true }));

    expect(h.calls.map((c) => c.method)).toEqual(["POST"]);
  });
});

describe("agent versioning unset", () => {
  it("previews the removal and deletes the agent's own value", async () => {
    const h = agentLeaf([response(NOTHING), response({ deleted: true, turnedOn: [] })], "unset");

    await h.run(["acme"], context({ yes: true }));

    expect(h.calls[0]).toMatchObject({ method: "POST", path: "/api/instances/acme/versioning/preview", body: { remove: true } });
    expect(h.calls[1]).toMatchObject({ method: "DELETE", path: "/api/instances/acme/versioning" });
    expect(h.out.join("")).toBe("acme follows the Versioning of the levels above.\n");
  });
});

describe("org versioning", () => {
  it("reads the organisation's value", async () => {
    const h = adminLeaf([response({ versioning: { enabled: true, allowOverride: false } })], ["org", "versioning", "get"]);

    await h.run([], context());

    expect(h.calls[0]).toMatchObject({ path: "/api/organizations/acme-org/versioning" });
    expect(h.out.join("")).toMatch(/organisation:\s+on, locked/);
  });

  it("sets it locked, previewing with the same body", async () => {
    const h = adminLeaf([response(TURNING_ON), response({ versioning: { enabled: true, allowOverride: false }, turnedOn: [] })], [
      "org",
      "versioning",
      "set",
    ]);

    await h.run(["--on", "--lock"], context({ yes: true }));

    expect(h.calls[0]).toMatchObject({ method: "POST", path: "/api/organizations/acme-org/versioning/preview", body: { enabled: true, allowOverride: false } });
    expect(h.calls[1]).toMatchObject({ method: "PUT", path: "/api/organizations/acme-org/versioning", body: { enabled: true, allowOverride: false } });
  });

  it("needs --confirm <org> to remove a value whose removal puts drafts live", async () => {
    const h = adminLeaf([response(TURNING_OFF)], ["org", "versioning", "unset"]);

    await expect(h.run([], context({ yes: true }))).rejects.toThrow(/--confirm acme-org is required/);
    expect(h.calls).toHaveLength(1);
  });
});

describe("workspace versioning", () => {
  it("reads the workspace's value with the organisation's above it", async () => {
    const h = adminLeaf(
      [response({ versioning: null, organizationVersioning: { enabled: true, allowOverride: true }, lockedBy: null })],
      ["workspace", "versioning", "get"],
    );

    await h.run(["labs"], context());

    expect(h.calls[0]).toMatchObject({ path: "/api/organizations/acme-org/workspaces/labs/versioning" });
    expect(h.out.join("")).toMatch(/workspace:\s+\(not set\)/);
    expect(h.out.join("")).toMatch(/organisation:\s+on/);
  });

  it("sets it open to its agents by default", async () => {
    const h = adminLeaf([response(NOTHING), response({ versioning: { enabled: false, allowOverride: true }, turnedOn: [] })], [
      "workspace",
      "versioning",
      "set",
    ]);

    await h.run(["labs", "--off"], context({ yes: true }));

    expect(h.calls[1]).toMatchObject({ method: "PUT", path: "/api/organizations/acme-org/workspaces/labs/versioning", body: { enabled: false, allowOverride: true } });
  });

  it("removes its value", async () => {
    const h = adminLeaf([response(NOTHING), response({ deleted: true, turnedOn: [] })], ["workspace", "versioning", "unset"]);

    await h.run(["labs"], context({ yes: true }));

    expect(h.calls[1]).toMatchObject({ method: "DELETE", path: "/api/organizations/acme-org/workspaces/labs/versioning" });
  });
});
