// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it, vi } from "vitest";
import type { ApiResponse, RequestOptions } from "../api/client.js";
import type { Command, CommandContext } from "../command.js";
import type { WorkspaceConfig } from "../config.js";
import { ExitCode, RemoteError } from "../exit.js";
import type { GlobalOptions } from "../runtime/global-options.js";
import { createAgentCommand, type AgentCommandDependencies } from "./agent.js";

/** Saved versions of an agent's configuration (Enterprise, versioned configuration). */

const CONFIG: WorkspaceConfig = {
  default: "dev",
  targets: { dev: { baseUrl: "http://localhost:4000", keyEnv: "POLYANT_KEY_DEV" } },
  contexts: { dev: { target: "dev", org: "acme", workspace: "ws-1" } },
  defaultContext: "dev",
};

function response(body: unknown, status = 200): ApiResponse {
  return { status, raw: JSON.stringify(body), body };
}

function harness(responses: (ApiResponse | Error)[]) {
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
  const command = createAgentCommand({
    request: request as unknown as AgentCommandDependencies["request"],
    loadConfig: async () => CONFIG,
    env: { POLYANT_KEY_DEV: "pat_dev_secret" },
    io: {
      stdout: (text) => out.push(text),
      stderr: (text) => err.push(text),
      input: { isTTY: false, readLine: async () => "" },
    },
  });
  return { command, out, err, calls };
}

function context(global: Partial<GlobalOptions> = {}): CommandContext {
  return { path: ["agent"], global: { json: false, yes: false, dryRun: false, ...global } };
}

function leaf(command: Command, action: string) {
  const node = command.children?.versions?.children?.[action];
  if (node?.run === undefined) throw new Error(`No such action: agent versions ${action}`);
  return node.run.bind(node);
}

const HASH = "a".repeat(64);

/** A version list, as `GET /versions` answers it: every version carries a label. */
function listOf(...versions: { number: number; label: string; id?: string }[]): ApiResponse {
  return response({
    versions: versions.map((v) => ({
      id: v.id ?? `id-${v.number}`,
      number: v.number,
      label: v.label,
      author: { kind: "user", userId: "u-1", name: "Ada", email: null },
      context: { source: "panel" },
      sections: {},
      createdAt: "2026-12-01T10:00:00.000Z",
    })),
  });
}

const LIST = listOf({ number: 4, label: "Summer" }, { number: 3, label: "spring" }, { number: 2, label: "before-launch" }, { number: 1, label: "Initial version" });

describe("agent versions list", () => {
  const VERSIONS = {
    versions: [
      {
        number: 2,
        label: "before-launch",
        author: { kind: "user", userId: "u-1", name: "Ada", email: "ada@example.com" },
        context: { source: "cli", reason: "freeze" },
        sections: {},
        createdAt: "2026-12-01T10:00:00.000Z",
      },
      {
        number: 1,
        label: "Initial version",
        author: { kind: "system", name: "migration" },
        context: { source: "migration" },
        sections: {},
        createdAt: "2026-11-01T10:00:00.000Z",
      },
    ],
  };

  it("tables each version by label, with its author and source, and no number", async () => {
    const h = harness([response(VERSIONS)]);

    await leaf(h.command, "list")(["acme"], context());

    expect(h.calls[0]).toMatchObject({ path: "/api/instances/acme/versions" });
    const table = h.out.join("");
    expect(table).toMatch(/^LABEL\s+AUTHOR/);
    expect(table).toMatch(/\nbefore-launch\s+Ada\s+cli\s+2026-12-01T10:00:00\.000Z\s+freeze/);
    expect(table).toMatch(/\nInitial version\s+system:migration\s+migration/);
    expect(table).not.toMatch(/VERSION|\bv\d/);
  });

  it("passes the body through with --json", async () => {
    const h = harness([response(VERSIONS)]);

    await leaf(h.command, "list")(["acme"], context({ json: true }));

    expect(h.out.join("")).toBe(JSON.stringify(VERSIONS));
  });
});

describe("agent versions show", () => {
  const version = { number: 3, sectionData: { prompt: { version: 1, data: {} } } };

  it("reads one version by label, whatever its case", async () => {
    const h = harness([LIST, response(version)]);

    await leaf(h.command, "show")(["acme", "SPRING"], context());

    expect(h.calls[0]).toMatchObject({ path: "/api/instances/acme/versions" });
    expect(h.calls[1]).toMatchObject({ path: "/api/instances/acme/versions/3" });
    expect(h.out.join("")).toBe(JSON.stringify(version));
  });

  it("reads one version by number, for scripts", async () => {
    const h = harness([LIST, response(version)]);

    await leaf(h.command, "show")(["acme", "3"], context());

    expect(h.calls[1]).toMatchObject({ path: "/api/instances/acme/versions/3" });
  });

  it.each(["0", "two", "1.5", "9"])("refuses %j, which names no version, before reading it", async (value) => {
    const h = harness([LIST]);

    await expect(leaf(h.command, "show")(["acme", value], context())).rejects.toThrow(/has no version labelled/);
    expect(h.calls).toHaveLength(1);
  });

  it("refuses a number that is also another version's label", async () => {
    const h = harness([listOf({ number: 3, label: "spring" }, { number: 2, label: "3" })]);

    await expect(leaf(h.command, "show")(["acme", "3"], context())).rejects.toThrow(/ambiguous/);
    expect(h.calls).toHaveLength(1);
  });
});

describe("agent versions diff", () => {
  it("asks the compare route with the numbers of both labels", async () => {
    const result = { from: 1, to: 2, sections: [] };
    const h = harness([LIST, LIST, response(result)]);

    await leaf(h.command, "diff")(["acme", "Initial version", "before-launch"], context());

    expect(h.calls[2]).toMatchObject({ path: "/api/instances/acme/versions/compare", query: { from: "1", to: "2" } });
    expect(h.out.join("")).toBe(JSON.stringify(result));
  });

  it("needs both versions", async () => {
    const h = harness([]);

    await expect(leaf(h.command, "diff")(["acme", "spring"], context())).rejects.toThrow(/<to> version label/);
    expect(h.calls).toHaveLength(0);
  });
});

describe("agent versions notes", () => {
  it("lists the notes on a version", async () => {
    const h = harness([
      LIST,
      response({
        notes: [
          {
            id: "n-1",
            versionNumber: 2,
            author: { kind: "user", userId: null, name: null, email: null },
            text: "approved by legal",
            createdAt: "2026-12-02T09:00:00.000Z",
          },
        ],
      }),
    ]);

    await leaf(h.command, "notes")(["acme", "before-launch"], context());

    expect(h.calls[1]).toMatchObject({ path: "/api/instances/acme/versions/2/notes" });
    expect(h.out.join("")).toMatch(/2026-12-02T09:00:00\.000Z\s+\(deleted user\)\s+approved by legal/);
  });

  it("adds a note after the recap", async () => {
    const h = harness([LIST, response({ id: "n-2", text: "ok" }, 201)]);

    await leaf(h.command, "notes")(["acme", "before-launch", "--add", "ok"], context({ yes: true }));

    expect(h.calls[1]).toMatchObject({ method: "POST", path: "/api/instances/acme/versions/2/notes", body: { text: "ok" } });
    expect(h.err.join("")).toContain('Add a note to "before-launch" of acme');
    expect(h.out.join("")).toContain('Added a note to "before-launch" of acme.');
  });

  it("writes nothing under --dry-run", async () => {
    const h = harness([LIST]);

    await leaf(h.command, "notes")(["acme", "before-launch", "--add", "ok"], context({ dryRun: true }));

    expect(h.calls.map((c) => c.method ?? "GET")).toEqual(["GET"]);
  });
});

describe("agent versions save", () => {
  it("sends the trimmed label and the reason and names the version saved by its label", async () => {
    const h = harness([response({ version: { number: 4, label: "launch day" }, created: true }, 201)]);

    await leaf(h.command, "save")(["acme", "--label", " launch day ", "--reason", "launch"], context({ yes: true }));

    expect(h.calls[0]).toMatchObject({ method: "POST", path: "/api/instances/acme/versions", body: { label: "launch day", reason: "launch" } });
    expect(h.out.join("")).toBe('Saved "launch day" of acme.\n');
  });

  it.each([[[]], [["--label", "   "]], [["--label", "x".repeat(101)]]])("refuses a missing, blank or too long label before sending (%#)", async (extra) => {
    const h = harness([]);

    await expect(leaf(h.command, "save")(["acme", ...extra], context({ yes: true }))).rejects.toThrow(/--label/);
    expect(h.calls).toHaveLength(0);
  });

  it("explains a label already in use", async () => {
    const h = harness([refusal(409, "label_taken", "Refused")]);

    const run = leaf(h.command, "save")(["acme", "--label", "spring"], context({ yes: true }));

    await expect(run).rejects.toThrow(/\[label_taken\] Refused — another version of the agent already holds that label/);
    await expect(run).rejects.toMatchObject({ code: ExitCode.Config, status: 409 });
  });

  it("refuses an unknown option before sending", async () => {
    const h = harness([]);

    await expect(leaf(h.command, "save")(["acme", "--tag", "x"], context({ yes: true }))).rejects.toThrow(/Unknown/);
    expect(h.calls).toHaveLength(0);
  });
});

describe("agent versions restore", () => {
  const PREVIEW = {
    version: 2,
    liveHash: HASH,
    warnings: [
      { kind: "credential_missing", section: "secrets", key: "API_KEY", message: "no value stored", blocking: false },
    ],
    changes: [{ section: "prompt", changes: [] }],
  };

  it("previews, prints the warnings, then restores with the preview's liveHash", async () => {
    const h = harness([LIST, response(PREVIEW), response({ version: 2, sectionsRestored: ["prompt"], sectionsSkipped: [], warnings: [] })]);

    await leaf(h.command, "restore")(["acme", "before-launch", "--reason", "rollback", "--confirm", "acme"], context({ yes: true }));

    expect(h.calls[1]).toMatchObject({ method: "POST", path: "/api/instances/acme/versions/2/restore/preview" });
    expect(h.calls[2]).toMatchObject({
      method: "POST",
      path: "/api/instances/acme/versions/2/restore",
      body: { expectedLiveHash: HASH, reason: "rollback" },
    });
    expect(h.err.join("")).toContain("warning [credential_missing] secrets API_KEY: no value stored");
    expect(h.err.join("")).toContain('Rewrite the live configuration from "before-launch": prompt.');
    expect(h.out.join("")).toBe('Restored "before-launch" of acme.\n');
  });

  it("refuses to restore when a warning is blocking, after printing it", async () => {
    const blocked = {
      ...PREVIEW,
      warnings: [
        ...PREVIEW.warnings,
        { kind: "plugin_release_refused", section: "tools", key: "crm", message: "release revoked", blocking: true },
      ],
    };
    const h = harness([LIST, response(blocked)]);

    await expect(leaf(h.command, "restore")(["acme", "2", "--confirm", "acme"], context({ yes: true }))).rejects.toThrow(
      /"before-launch" of acme cannot be restored: 1 blocking warning/,
    );
    expect(h.calls).toHaveLength(2);
    expect(h.err.join("")).toContain("BLOCKING [plugin_release_refused] tools crm: release revoked");
  });

  it("explains a 409: the configuration changed after the preview", async () => {
    const conflict = new RemoteError("The agent's configuration changed since the preview", ExitCode.Config, 409);
    const h = harness([LIST, response(PREVIEW), conflict]);

    const run = leaf(h.command, "restore")(["acme", "2", "--confirm", "acme"], context({ yes: true }));

    await expect(run).rejects.toThrow(/changed after the preview, so nothing was restored/);
    await expect(run).rejects.toMatchObject({ status: 409, code: ExitCode.Config });
  });

  it("is destructive: it needs --confirm <slug>", async () => {
    const h = harness([LIST, response(PREVIEW)]);

    await expect(leaf(h.command, "restore")(["acme", "2"], context({ yes: true }))).rejects.toThrow(/--confirm acme is required/);
    expect(h.calls).toHaveLength(2);
  });

  it("previews but does not restore under --dry-run", async () => {
    const h = harness([LIST, response(PREVIEW)]);

    await leaf(h.command, "restore")(["acme", "2"], context({ dryRun: true }));

    expect(h.calls).toHaveLength(2);
    expect(h.calls[1].path).toBe("/api/instances/acme/versions/2/restore/preview");
  });
});

const PROD_ID = "11111111-1111-4111-8111-111111111111";
const V1_ID = "22222222-2222-4222-8222-222222222222";

function refusal(status: number, engineCode: string, message: string): RemoteError {
  return new RemoteError(message, ExitCode.Config, status, engineCode);
}

describe("agent versions publish", () => {
  const PREVIEW = {
    productionVersion: { id: PROD_ID, number: 3, label: "spring" },
    draftHash: HASH,
    changes: [
      {
        section: "prompts",
        changes: [{ op: "changed", path: ["90-extra"] }],
        authors: [{ kind: "user", userId: "u-1", name: "Ada", email: "ada@example.com", lastChangedAt: "2026-12-08T10:00:00.000Z" }],
      },
      { section: "tools", changes: [{ op: "added", path: ["crm"] }], authors: [] },
    ],
    warnings: [{ id: "no-knowledge", severity: "warning", bodyKey: "noKnowledge", section: "knowledge" }],
  };
  const PUBLISHED = {
    version: { id: "v-4", number: 4, label: "summer" },
    previousProductionVersion: { id: PROD_ID, number: 3, label: "spring" },
    note: null,
  };

  it("previews, prints who changed what and the checks, then publishes with the preview's draftHash", async () => {
    const h = harness([response(PREVIEW), response(PUBLISHED)]);

    await leaf(h.command, "publish")(["acme", "--label", "summer", "--note", "new wording", "--confirm", "acme"], context({ yes: true }));

    expect(h.calls[0]).toMatchObject({ method: "POST", path: "/api/instances/acme/versions/publish/preview" });
    expect(h.calls[1]).toMatchObject({
      method: "POST",
      path: "/api/instances/acme/versions/publish",
      body: { expectedDraftHash: HASH, label: "summer", note: "new wording" },
    });
    const err = h.err.join("");
    expect(err).toContain("changed prompts: by Ada at 2026-12-08T10:00:00.000Z");
    expect(err).toContain("changed tools: by unknown");
    expect(err).toContain("check [warning] no-knowledge: noKnowledge");
    expect(err).toContain('Save the draft as a new version labelled "summer" and publish it in place of "spring".');
    expect(err).toContain("Sections that change: prompts, tools.");
    expect(err).not.toMatch(/production/i);
    expect(h.out.join("")).toBe('Published "summer" of acme in place of "spring".\n');
  });

  it("passes the publish body through with --json", async () => {
    const h = harness([response(PREVIEW), response(PUBLISHED)]);

    await leaf(h.command, "publish")(["acme", "--label", "summer", "--confirm", "acme"], context({ yes: true, json: true }));

    expect(h.calls[1].body).toEqual({ expectedDraftHash: HASH, label: "summer" });
    expect(h.out.join("")).toBe(JSON.stringify(PUBLISHED));
  });

  it("names a first publish as such", async () => {
    const h = harness([response({ ...PREVIEW, productionVersion: null }), response({ ...PUBLISHED, previousProductionVersion: null })]);

    await leaf(h.command, "publish")(["acme", "--label", "summer", "--confirm", "acme"], context({ yes: true }));

    expect(h.err.join("")).toContain("the agent's first published version");
    expect(h.out.join("")).toBe('Published "summer" of acme.\n');
  });

  it.each([[[]], [["--label", " "]], [["--label", "x".repeat(101)]]])("refuses a missing, blank or too long label before sending (%#)", async (extra) => {
    const h = harness([]);

    await expect(leaf(h.command, "publish")(["acme", ...extra, "--confirm", "acme"], context({ yes: true }))).rejects.toThrow(/--label/);
    expect(h.calls).toHaveLength(0);
  });

  it("stops before writing when the draft equals the published version", async () => {
    const h = harness([response({ ...PREVIEW, changes: [] })]);

    const run = leaf(h.command, "publish")(["acme", "--label", "summer", "--confirm", "acme"], context({ yes: true }));

    await expect(run).rejects.toThrow(/\[nothing_to_publish\].*equals the published version "spring".*Nothing was written/);
    await expect(run).rejects.toMatchObject({ code: ExitCode.Config });
    expect(h.calls).toHaveLength(1);
  });

  it("notes that the checks were not read without analytics:read", async () => {
    const h = harness([response({ ...PREVIEW, warnings: null }), response(PUBLISHED)]);

    await leaf(h.command, "publish")(["acme", "--label", "summer", "--confirm", "acme"], context({ yes: true }));

    expect(h.err.join("")).toContain("the agent's checks need analytics:read");
  });

  it("is destructive: it needs --confirm <slug>", async () => {
    const h = harness([response(PREVIEW)]);

    await expect(leaf(h.command, "publish")(["acme", "--label", "summer"], context({ yes: true }))).rejects.toThrow(/--confirm acme is required/);
    expect(h.calls).toHaveLength(1);
  });

  it("previews but does not publish under --dry-run", async () => {
    const h = harness([response(PREVIEW)]);

    await leaf(h.command, "publish")(["acme", "--label", "summer"], context({ dryRun: true }));

    expect(h.calls.map((c) => c.path)).toEqual(["/api/instances/acme/versions/publish/preview"]);
  });

  it.each([
    ["draft_changed", 409, /changed after the preview, so nothing was published/],
    ["nothing_to_publish", 409, /equals the published version/],
    ["versioning_off", 409, /Versioning is off for this agent/],
    ["label_taken", 409, /already holds that label/],
    ["label_required", 400, /needs a label/],
  ])("explains a %s refusal, keeping exit 2 and naming the code", async (code, status, explained) => {
    const h = harness([response(PREVIEW), refusal(status, code, "Refused")]);

    const run = leaf(h.command, "publish")(["acme", "--label", "summer", "--confirm", "acme"], context({ yes: true }));

    await expect(run).rejects.toThrow(explained);
    await expect(run).rejects.toThrow(`[${code}] Refused`);
    await expect(run).rejects.toMatchObject({ code: ExitCode.Config, status, engineCode: code });
  });

  it("passes another refusal through unchanged", async () => {
    const forbidden = new RemoteError("Saving ... is done by a signed-in person, not by a key.", ExitCode.Config, 403, "agent_version_requires_person");
    const h = harness([response(PREVIEW), forbidden]);

    await expect(leaf(h.command, "publish")(["acme", "--label", "summer", "--confirm", "acme"], context({ yes: true }))).rejects.toBe(forbidden);
  });
});

describe("agent versions publish --version (a saved version, the rollback)", () => {
  const VERSIONS = listOf({ number: 3, label: "spring", id: PROD_ID }, { number: 1, label: "Initial version", id: V1_ID });
  const PREVIEW = {
    version: { id: V1_ID, number: 1, label: "Initial version" },
    productionVersion: { id: PROD_ID, number: 3, label: "spring" },
    productionVersionId: PROD_ID,
    warnings: [{ kind: "credential_missing", section: "channels", key: "telegram", message: "no stored credentials", blocking: false }],
    changes: [{ section: "prompts", changes: [] }],
  };
  const PROMOTED = {
    version: { id: V1_ID, number: 1, label: "Initial version" },
    previousProductionVersion: { id: PROD_ID, number: 3, label: "spring" },
  };

  it("resolves the label, previews, prints the warnings, then publishes with the preview's published version", async () => {
    const h = harness([VERSIONS, response(PREVIEW), response(PROMOTED)]);

    await leaf(h.command, "publish")(["acme", "--version", "initial version", "--reason", "rollback", "--confirm", "acme"], context({ yes: true }));

    expect(h.calls[0]).toMatchObject({ path: "/api/instances/acme/versions" });
    expect(h.calls[1]).toMatchObject({ method: "POST", path: "/api/instances/acme/versions/1/promote/preview" });
    expect(h.calls[2]).toMatchObject({
      method: "POST",
      path: "/api/instances/acme/versions/1/promote",
      body: { expectedProductionVersionId: PROD_ID, reason: "rollback" },
    });
    const err = h.err.join("");
    expect(err).toContain("warning [credential_missing] channels telegram: no stored credentials");
    expect(err).toContain('Publish "Initial version" in place of "spring".');
    expect(err).not.toMatch(/production|deprecated/i);
    expect(h.out.join("")).toBe('Published "Initial version" of acme in place of "spring".\n');
  });

  it("takes a version number, for scripts", async () => {
    const h = harness([VERSIONS, response(PREVIEW), response(PROMOTED)]);

    await leaf(h.command, "publish")(["acme", "--version", "1", "--confirm", "acme"], context({ yes: true }));

    expect(h.calls[1].path).toBe("/api/instances/acme/versions/1/promote/preview");
  });

  it("sends a null published version when the agent had none", async () => {
    const h = harness([VERSIONS, response({ ...PREVIEW, productionVersion: null, productionVersionId: null }), response(PROMOTED)]);

    await leaf(h.command, "publish")(["acme", "--version", "1", "--confirm", "acme"], context({ yes: true }));

    expect(h.calls[2].body).toEqual({ expectedProductionVersionId: null });
  });

  it.each(["--label", "--note"])("refuses %s, which names a new version, before sending", async (flag) => {
    const h = harness([]);

    await expect(leaf(h.command, "publish")(["acme", "--version", "1", flag, "x", "--confirm", "acme"], context({ yes: true }))).rejects.toThrow(
      /keeps its label/,
    );
    expect(h.calls).toHaveLength(0);
  });

  it("refuses an unknown label before any preview", async () => {
    const h = harness([VERSIONS]);

    await expect(leaf(h.command, "publish")(["acme", "--version", "autumn", "--confirm", "acme"], context({ yes: true }))).rejects.toThrow(
      /has no version labelled "autumn"/,
    );
    expect(h.calls).toHaveLength(1);
  });

  it("refuses before changing anything when a warning is blocking", async () => {
    const blocked = {
      ...PREVIEW,
      warnings: [...PREVIEW.warnings, { kind: "model_unavailable", section: "settings", key: "provider", message: "not admitted", blocking: true }],
    };
    const h = harness([VERSIONS, response(blocked)]);

    const run = leaf(h.command, "publish")(["acme", "--version", "1", "--confirm", "acme"], context({ yes: true }));

    await expect(run).rejects.toThrow(/\[promote_blocked\] "Initial version" of acme cannot be published: 1 blocking warning/);
    await expect(run).rejects.toMatchObject({ code: ExitCode.Config });
    expect(h.calls).toHaveLength(2);
    expect(h.err.join("")).toContain("BLOCKING [model_unavailable] settings provider: not admitted");
  });

  it("refuses before changing anything when the version is already published", async () => {
    const h = harness([VERSIONS, response({ ...PREVIEW, productionVersionId: V1_ID })]);

    await expect(leaf(h.command, "publish")(["acme", "--version", "1", "--confirm", "acme"], context({ yes: true }))).rejects.toThrow(
      /\[already_in_production\] "Initial version" of acme is already published/,
    );
    expect(h.calls).toHaveLength(2);
  });

  it("is destructive: it needs --confirm <slug>", async () => {
    const h = harness([VERSIONS, response(PREVIEW)]);

    await expect(leaf(h.command, "publish")(["acme", "--version", "1"], context({ yes: true }))).rejects.toThrow(/--confirm acme is required/);
    expect(h.calls).toHaveLength(2);
  });

  it.each([
    ["production_changed", 409, /the published version changed after the preview/],
    ["already_in_production", 409, /that version is already published/],
    ["versioning_off", 409, /Versioning is off for this agent/],
    ["promote_blocked", 422, /would refuse every turn/],
  ])("explains a %s refusal, keeping exit 2 and naming the code", async (code, status, explained) => {
    const h = harness([VERSIONS, response(PREVIEW), refusal(status, code, "Refused")]);

    const run = leaf(h.command, "publish")(["acme", "--version", "1", "--confirm", "acme"], context({ yes: true }));

    await expect(run).rejects.toThrow(explained);
    await expect(run).rejects.toThrow(`[${code}] Refused`);
    await expect(run).rejects.toMatchObject({ code: ExitCode.Config, status, engineCode: code });
  });

  it("is what the deprecated promote does, with a note on stderr", async () => {
    const h = harness([VERSIONS, response(PREVIEW), response(PROMOTED)]);

    await leaf(h.command, "promote")(["acme", "Initial version", "--reason", "rollback", "--confirm", "acme"], context({ yes: true }));

    expect(h.calls[2]).toMatchObject({
      method: "POST",
      path: "/api/instances/acme/versions/1/promote",
      body: { expectedProductionVersionId: PROD_ID, reason: "rollback" },
    });
    expect(h.err.join("")).toContain("`agent versions promote` is deprecated; use `agent versions publish acme --version <label>`");
    expect(h.out.join("")).toBe('Published "Initial version" of acme in place of "spring".\n');
  });
});
