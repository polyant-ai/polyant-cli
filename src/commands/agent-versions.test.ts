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
        label: null,
        author: { kind: "system", name: "migration" },
        context: { source: "migration" },
        sections: {},
        createdAt: "2026-11-01T10:00:00.000Z",
      },
    ],
  };

  it("tables each version with its author and source", async () => {
    const h = harness([response(VERSIONS)]);

    await leaf(h.command, "list")(["acme"], context());

    expect(h.calls[0]).toMatchObject({ path: "/api/instances/acme/versions" });
    const table = h.out.join("");
    expect(table).toMatch(/2\s+before-launch\s+Ada\s+cli\s+2026-12-01T10:00:00\.000Z\s+freeze/);
    expect(table).toMatch(/1\s+-\s+system:migration\s+migration/);
  });

  it("passes the body through with --json", async () => {
    const h = harness([response(VERSIONS)]);

    await leaf(h.command, "list")(["acme"], context({ json: true }));

    expect(h.out.join("")).toBe(JSON.stringify(VERSIONS));
  });
});

describe("agent versions show", () => {
  it("reads one version by number", async () => {
    const version = { number: 3, sectionData: { prompt: { version: 1, data: {} } } };
    const h = harness([response(version)]);

    await leaf(h.command, "show")(["acme", "3"], context());

    expect(h.calls[0]).toMatchObject({ path: "/api/instances/acme/versions/3" });
    expect(h.out.join("")).toBe(JSON.stringify(version));
  });

  it.each(["0", "two", "1.5"])("refuses version %j before sending", async (value) => {
    const h = harness([]);

    await expect(leaf(h.command, "show")(["acme", value], context())).rejects.toThrow(/positive integer/);
    expect(h.calls).toHaveLength(0);
  });
});

describe("agent versions diff", () => {
  it("asks the compare route with both numbers", async () => {
    const result = { from: 1, to: 2, sections: [] };
    const h = harness([response(result)]);

    await leaf(h.command, "diff")(["acme", "1", "2"], context());

    expect(h.calls[0]).toMatchObject({ path: "/api/instances/acme/versions/compare", query: { from: "1", to: "2" } });
    expect(h.out.join("")).toBe(JSON.stringify(result));
  });

  it("needs both version numbers", async () => {
    const h = harness([]);

    await expect(leaf(h.command, "diff")(["acme", "1"], context())).rejects.toThrow(/<to> version number/);
    expect(h.calls).toHaveLength(0);
  });
});

describe("agent versions notes", () => {
  it("lists the notes on a version", async () => {
    const h = harness([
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

    await leaf(h.command, "notes")(["acme", "2"], context());

    expect(h.calls[0]).toMatchObject({ path: "/api/instances/acme/versions/2/notes" });
    expect(h.out.join("")).toMatch(/2026-12-02T09:00:00\.000Z\s+\(deleted user\)\s+approved by legal/);
  });

  it("adds a note after the recap", async () => {
    const h = harness([response({ id: "n-2", text: "ok" }, 201)]);

    await leaf(h.command, "notes")(["acme", "2", "--add", "ok"], context({ yes: true }));

    expect(h.calls[0]).toMatchObject({ method: "POST", path: "/api/instances/acme/versions/2/notes", body: { text: "ok" } });
    expect(h.err.join("")).toContain("Add a note to version 2 of acme");
    expect(h.out.join("")).toContain("Added a note to version 2 of acme.");
  });

  it("sends nothing under --dry-run", async () => {
    const h = harness([]);

    await leaf(h.command, "notes")(["acme", "2", "--add", "ok"], context({ dryRun: true }));

    expect(h.calls).toHaveLength(0);
  });
});

describe("agent versions save", () => {
  it("sends the label and reason and names the version saved", async () => {
    const h = harness([response({ version: { number: 4 }, created: true }, 201)]);

    await leaf(h.command, "save")(["acme", "--label", "v4", "--reason", "launch"], context({ yes: true }));

    expect(h.calls[0]).toMatchObject({ method: "POST", path: "/api/instances/acme/versions", body: { label: "v4", reason: "launch" } });
    expect(h.out.join("")).toBe("Saved version 4 of acme.\n");
  });

  it("says when nothing changed and no version was created", async () => {
    const h = harness([response({ version: { number: 3 }, created: false }, 201)]);

    await leaf(h.command, "save")(["acme"], context({ yes: true }));

    expect(h.calls[0].body).toEqual({});
    expect(h.out.join("")).toBe("Nothing changed since version 3 of acme; no new version saved.\n");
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
    const h = harness([response(PREVIEW), response({ version: 2, sectionsRestored: ["prompt"], sectionsSkipped: [], warnings: [] })]);

    await leaf(h.command, "restore")(["acme", "2", "--reason", "rollback", "--confirm", "acme"], context({ yes: true }));

    expect(h.calls[0]).toMatchObject({ method: "POST", path: "/api/instances/acme/versions/2/restore/preview" });
    expect(h.calls[1]).toMatchObject({
      method: "POST",
      path: "/api/instances/acme/versions/2/restore",
      body: { expectedLiveHash: HASH, reason: "rollback" },
    });
    expect(h.err.join("")).toContain("warning [credential_missing] secrets API_KEY: no value stored");
    expect(h.err.join("")).toContain("Rewrite the live configuration from version 2: prompt.");
    expect(h.out.join("")).toBe("Restored version 2 of acme.\n");
  });

  it("refuses to restore when a warning is blocking, after printing it", async () => {
    const blocked = {
      ...PREVIEW,
      warnings: [
        ...PREVIEW.warnings,
        { kind: "plugin_release_refused", section: "tools", key: "crm", message: "release revoked", blocking: true },
      ],
    };
    const h = harness([response(blocked)]);

    await expect(leaf(h.command, "restore")(["acme", "2", "--confirm", "acme"], context({ yes: true }))).rejects.toThrow(
      /cannot be restored: 1 blocking warning/,
    );
    expect(h.calls).toHaveLength(1);
    expect(h.err.join("")).toContain("BLOCKING [plugin_release_refused] tools crm: release revoked");
  });

  it("explains a 409: the configuration changed after the preview", async () => {
    const conflict = new RemoteError("The agent's configuration changed since the preview", ExitCode.Config, 409);
    const h = harness([response(PREVIEW), conflict]);

    const run = leaf(h.command, "restore")(["acme", "2", "--confirm", "acme"], context({ yes: true }));

    await expect(run).rejects.toThrow(/changed after the preview, so nothing was restored/);
    await expect(run).rejects.toMatchObject({ status: 409, code: ExitCode.Config });
  });

  it("is destructive: it needs --confirm <slug>", async () => {
    const h = harness([response(PREVIEW)]);

    await expect(leaf(h.command, "restore")(["acme", "2"], context({ yes: true }))).rejects.toThrow(/--confirm acme is required/);
    expect(h.calls).toHaveLength(1);
  });

  it("previews but does not restore under --dry-run", async () => {
    const h = harness([response(PREVIEW)]);

    await leaf(h.command, "restore")(["acme", "2"], context({ dryRun: true }));

    expect(h.calls).toHaveLength(1);
    expect(h.calls[0].path).toBe("/api/instances/acme/versions/2/restore/preview");
  });
});
