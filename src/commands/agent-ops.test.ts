// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it, vi } from "vitest";
import type { ApiResponse, RequestOptions } from "../api/client.js";
import type { Command, CommandContext } from "../command.js";
import type { WorkspaceConfig } from "../config.js";
import { ExitCode, RemoteError } from "../exit.js";
import type { GlobalOptions } from "../runtime/global-options.js";
import type { AgentCommandDependencies } from "./agent.js";
import { createAgentCommand } from "./agent.js";

const CONFIG: WorkspaceConfig = {
  default: "dev",
  targets: { dev: { baseUrl: "http://localhost:4000", keyEnv: "POLYANT_KEY_DEV" } },
  contexts: { dev: { target: "dev", org: "acme", workspace: "ws-1" } },
  defaultContext: "dev",
};
const ENV = { POLYANT_KEY_DEV: "pk_dev_secret" };

function response(body: unknown, status = 200): ApiResponse {
  return { status, raw: JSON.stringify(body), body };
}

function harness(responses: (ApiResponse | Error)[], overrides: Partial<AgentCommandDependencies> = {}) {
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
    env: ENV,
    io: {
      stdout: (text) => out.push(text),
      stderr: (text) => err.push(text),
      input: { isTTY: false, readLine: async () => "" },
    },
    ...overrides,
  });
  return { command, request, out, err, calls };
}

function context(global: Partial<GlobalOptions> = {}): CommandContext {
  return { path: ["agent"], global: { json: false, yes: false, dryRun: false, ...global } };
}

function leaf(command: Command, path: string[]) {
  let node: Command | undefined = command;
  for (const segment of path) node = node?.children?.[segment];
  if (node?.run === undefined) throw new Error(`No such agent action: ${path.join(" ")}`);
  return node.run.bind(node);
}

describe("agent skills", () => {
  const SKILLS = {
    skills: [
      { name: "triage", description: "d", enabled: true, autoLoad: false, envConfigured: false, currentVersion: "1.0.0", hasUpdate: true },
      { name: "billing", description: "d", enabled: false, autoLoad: false, envConfigured: true, currentVersion: null, hasUpdate: false },
    ],
  };

  it("shows which skills are on, and which want an upgrade", async () => {
    const h = harness([response(SKILLS)]);

    await leaf(h.command, ["skills", "show"])(["acme"], context());

    const table = h.out.join("");
    expect(table).toMatch(/triage\s+yes\s+no\s+1\.0\.0\s+yes\s+no/);
    expect(table).toMatch(/billing\s+no/);
  });

  // The engine REPLACES the selection, so an omitted skill is a disabled one.
  it("says the write replaces the selection, not adds to it", async () => {
    const h = harness([response({ skills: [], toolsChanged: false })]);

    await leaf(h.command, ["skills", "set"])(["acme", "--enable", "triage, billing"], context({ yes: true }));

    expect(h.err.join("")).toContain("Anything not listed is disabled");
    expect(h.calls[0]).toMatchObject({
      method: "PATCH",
      path: "/api/instances/acme/skills",
      body: { enabled: ["triage", "billing"] },
    });
  });

  it("sends an empty selection for --none", async () => {
    const h = harness([response({ skills: [] })]);

    await leaf(h.command, ["skills", "set"])(["acme", "--none"], context({ yes: true }));

    expect(h.calls[0]).toMatchObject({ body: { enabled: [] } });
  });

  it("refuses both --enable and --none, and neither", async () => {
    for (const args of [["acme"], ["acme", "--none", "--enable", "triage"]]) {
      const h = harness([]);
      await expect(leaf(h.command, ["skills", "set"])(args, context({ yes: true }))).rejects.toThrow(
        /either --enable <name,name> or --none/,
      );
    }
  });

  it("requires --on or --off for autoload", async () => {
    const h = harness([]);

    await expect(leaf(h.command, ["skills", "autoload"])(["acme", "triage"], context({ yes: true }))).rejects.toThrow(
      /needs --on or --off/,
    );
  });

  it("points at the command that lists version ids when rolling back", async () => {
    const h = harness([]);

    await expect(leaf(h.command, ["skills", "rollback"])(["acme", "triage"], context({ yes: true }))).rejects.toThrow(
      /skill versions <name>/,
    );
  });

  const DECLARED = {
    env: [
      { key: "ZENDESK_TOKEN", value: "", sensitive: true, configured: false },
      { key: "ZENDESK_HOST", value: "acme.zendesk.com", sensitive: false, configured: true },
    ],
  };

  it("keeps a skill env value out of the recap and out of stdout", async () => {
    const h = harness([response(DECLARED), response({ env: [] })], { readPayload: async () => "tok-secret\n" });

    await leaf(h.command, ["skills", "env", "set"])(
      ["acme", "triage", "--key", "ZENDESK_TOKEN", "--file", "t.txt", "--sensitive"],
      context({ yes: true }),
    );

    expect(h.err.join("")).toContain("10 characters from t.txt");
    expect(h.err.join("")).not.toContain("tok-secret");
    expect(h.calls[1]).toMatchObject({
      method: "PUT",
      path: "/api/instances/acme/skills/triage/env",
      body: { env: [{ key: "ZENDESK_TOKEN", value: "tok-secret", sensitive: true }] },
    });
  });

  // Engine 1.3.6 answers 400 for a key the skill does not declare.
  it("refuses a key the skill does not declare, naming the ones it does, before writing", async () => {
    const h = harness([response(DECLARED)], { readPayload: async () => "x" });

    await expect(
      leaf(h.command, ["skills", "env", "set"])(["acme", "triage", "--key", "ZENDESK_TOKN", "--file", "t.txt"], context({ yes: true })),
    ).rejects.toThrow(/declares no ZENDESK_TOKN on acme\. It declares: ZENDESK_TOKEN, ZENDESK_HOST/);
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]).toMatchObject({ path: "/api/instances/acme/skills/triage/env" });
  });

  // ... and encrypts a key the skill declares sensitive whatever the request says.
  it("says a declared-sensitive key is stored encrypted without --sensitive, and sends it so", async () => {
    const h = harness([response(DECLARED), response({ env: [] })], { readPayload: async () => "tok" });

    await leaf(h.command, ["skills", "env", "set"])(["acme", "triage", "--key", "ZENDESK_TOKEN", "--file", "t.txt"], context({ yes: true }));

    expect(h.err.join("")).toContain("Stored encrypted as sensitive (triage declares ZENDESK_TOKEN sensitive)");
    expect(h.calls[1].body).toEqual({ env: [{ key: "ZENDESK_TOKEN", value: "tok", sensitive: true }] });
  });

  it("says a plain key replaces the stored value and stays readable", async () => {
    const h = harness([response(DECLARED)], { readPayload: async () => "other.zendesk.com" });

    await leaf(h.command, ["skills", "env", "set"])(["acme", "triage", "--key", "ZENDESK_HOST", "--file", "h.txt"], context({ dryRun: true }));

    const recap = h.err.join("");
    expect(recap).toContain("Replaces the value stored now.");
    expect(recap).toContain("Stored as plain configuration");
  });

  // A sensitive value is never served back, so `value` alone read a set secret as unset.
  it("reports a set sensitive key as set from the engine's configured flag", async () => {
    const h = harness([response({ env: [{ key: "ZENDESK_TOKEN", value: "", sensitive: true, configured: true }] })]);

    await leaf(h.command, ["skills", "env", "show"])(["acme", "triage"], context());

    expect(h.out.join("")).toMatch(/ZENDESK_TOKEN\s+yes\s+yes/);
  });
});

describe("agent knowledge", () => {
  it("shows a failed ingestion's reason next to its status", async () => {
    const h = harness([
      response({
        documents: [
          { id: "d-1", filename: "faq.md", status: "ready", chunkCount: 12, sizeBytes: 900, errorMessage: null, updatedAt: null },
          { id: "d-2", filename: "big.pdf", status: "error", chunkCount: null, sizeBytes: 1, errorMessage: "too large", updatedAt: null },
        ],
      }),
    ]);

    await leaf(h.command, ["knowledge", "list"])(["acme"], context());

    expect(h.out.join("")).toContain("error: too large");
  });

  const doc = (id: string) => ({ id, filename: `${id}.md`, status: "ready", chunkCount: 1, sizeBytes: 1, errorMessage: null, updatedAt: null });

  // Engine 1.3.6 pages the list at 500 with nextOffset; total and failed count the whole agent.
  it("reads every page and reports the total and the failed count", async () => {
    const h = harness([
      response({ nextOffset: 500, total: 502, failed: 1, documents: [doc("d-1"), doc("d-2")] }),
      response({ nextOffset: null, total: 502, failed: 1, documents: [doc("d-3")] }),
    ]);

    await leaf(h.command, ["knowledge", "list"])(["acme"], context());

    expect(h.calls[0].query).toBeUndefined();
    expect(h.calls[1].query).toEqual({ offset: "500" });
    expect(h.out.join("")).toContain("d-3.md");
    expect(h.err.join("")).toContain("3 of 502 documents; 1 failed to index.");
  });

  it("passes a single page through byte for byte with --json", async () => {
    const page = response({ nextOffset: null, total: 1, failed: 0, documents: [doc("d-1")] });
    const h = harness([page]);

    await leaf(h.command, ["knowledge", "list"])(["acme"], context({ json: true }));

    expect(h.out.join("")).toBe(page.raw);
  });

  it("joins several pages into one object of the same shape with --json", async () => {
    const h = harness([
      response({ nextOffset: 500, total: 2, failed: 0, documents: [doc("d-1")] }),
      response({ nextOffset: null, total: 2, failed: 0, documents: [doc("d-2")] }),
    ]);

    await leaf(h.command, ["knowledge", "list"])(["acme"], context({ json: true }));

    const joined = JSON.parse(h.out.join("")) as { nextOffset: unknown; total: number; documents: { id: string }[] };
    expect(joined.nextOffset).toBeNull();
    expect(joined.total).toBe(2);
    expect(joined.documents.map((row) => row.id)).toEqual(["d-1", "d-2"]);
  });

  it("defaults the filename to the file's own", async () => {
    const h = harness([response({ document: {} }, 201)], { readPayload: async () => "content" });

    await leaf(h.command, ["knowledge", "add"])(["acme", "--file", "docs/faq.md"], context({ yes: true }));

    expect(h.calls[0]).toMatchObject({ body: { filename: "faq.md", content: "content" } });
  });

  it("needs a filename when the content comes from stdin", async () => {
    const h = harness([], { readPayload: async () => "content" });

    await expect(leaf(h.command, ["knowledge", "add"])(["acme", "--file", "-"], context({ yes: true }))).rejects.toThrow(
      /needs --filename/,
    );
  });
});

describe("agent tasks", () => {
  it("names the field the payload is missing", async () => {
    const h = harness([], { readPayload: async () => JSON.stringify({ name: "digest" }) });

    await expect(leaf(h.command, ["tasks", "create"])(["acme", "--file", "-"], context({ yes: true }))).rejects.toThrow(
      /needs a prompt/,
    );
  });

  it("warns that running a task now really delivers", async () => {
    const h = harness([response({ run: {} })]);

    await leaf(h.command, ["tasks", "run"])(["acme", "t-1"], context({ yes: true }));

    expect(h.err.join("")).toContain("delivers to its outbound channel");
    expect(h.calls[0]).toMatchObject({ method: "POST", path: "/api/instances/acme/scheduled-tasks/t-1/run" });
  });

  it("passes the paging and filter flags through as query", async () => {
    const h = harness([response({ runs: [] })]);

    await leaf(h.command, ["tasks", "runs"])(["acme", "--task", "t-1", "--status", "error", "--limit", "5"], context());

    expect(h.calls[0].query).toEqual({ limit: "5", taskId: "t-1", status: "error" });
  });
});

describe("agent events", () => {
  it("prints the create response whole, because it carries the only copy of the token", async () => {
    const h = harness([response({ source: { id: "s-1" }, token: "es_abc" }, 201)], {
      readPayload: async () => JSON.stringify({ name: "crm" }),
    });

    await leaf(h.command, ["events", "add"])(["acme", "--file", "-"], context({ yes: true }));

    expect(h.out.join("")).toContain("es_abc");
  });

  it("warns that rotating breaks every current producer", async () => {
    const h = harness([response({ token: "es_new" })]);

    await leaf(h.command, ["events", "rotate"])(["acme", "s-1", "--confirm", "s-1"], context({ yes: true }));

    expect(h.err.join("")).toContain("Update every producer before rotating");
  });

  // Since 1.1.0 the list is a DTO that deliberately omits the token, so the URL
  // has one route of its own and the CLI needs a command for it.
  it("reveals one source's ingest URL through the dedicated route", async () => {
    const h = harness([response({ webhookUrl: "http://localhost:4000/webhooks/es_abc" })]);

    await leaf(h.command, ["events", "url"])(["acme", "s-1"], context());

    expect(h.calls[0]).toMatchObject({ path: "/api/instances/acme/event-sources/s-1/webhook-url" });
    expect(h.out.join("")).toContain("es_abc");
  });

  it("reads definitions without --file and writes with it", async () => {
    const read = harness([response({ definitions: [] })]);
    await leaf(read.command, ["events", "definitions"])(["acme", "s-1"], context());
    expect(read.calls[0].method).toBeUndefined();

    const write = harness([response({ definition: {} }, 201)], { readPayload: async () => JSON.stringify({ name: "d" }) });
    await leaf(write.command, ["events", "definitions"])(["acme", "s-1", "--file", "-"], context({ yes: true }));
    expect(write.calls[0].method).toBe("POST");
  });
});

describe("agent retention", () => {
  // There is no deployment-wide window any more, so no policy means no purging.
  it("says nothing is purged when there is no policy", async () => {
    const h = harness([response({ policy: null })]);

    await leaf(h.command, ["retention", "show"])(["acme"], context());

    expect(h.out.join("")).toContain("no retention policy: nothing is purged on a schedule");
  });

  it("refuses a null retentionDays, which the route no longer accepts", async () => {
    const h = harness([], {
      readPayload: async () =>
        JSON.stringify({ enabled: true, schedule: { type: "cron", expression: "0 3 * * *" }, retentionDays: null, preserveGovernance: true }),
    });

    await expect(leaf(h.command, ["retention", "set"])(["acme", "--file", "-"], context({ yes: true }))).rejects.toThrow(
      /retentionDays as a positive integer/,
    );
  });

  it("names the field a retention payload is missing", async () => {
    const h = harness([], { readPayload: async () => JSON.stringify({ enabled: true, retentionDays: 30 }) });

    await expect(leaf(h.command, ["retention", "set"])(["acme", "--file", "-"], context({ yes: true }))).rejects.toThrow(
      /needs a schedule/,
    );
  });

  // Engine 1.4.0: category windows replace preserveGovernance, which is optional.
  it("sends a policy with categoryWindows and no preserveGovernance, and recaps each window", async () => {
    const policy = {
      enabled: true,
      schedule: { type: "cron", expression: "0 3 * * *" },
      retentionDays: 90,
      categoryWindows: { debug: 7, governance: "forever" },
    };
    const h = harness([response({ policy })], { readPayload: async () => JSON.stringify(policy) });

    await leaf(h.command, ["retention", "set"])(["acme", "--file", "-"], context({ yes: true }));

    expect(h.calls[0]).toMatchObject({ method: "PUT", path: "/api/instances/acme/retention", body: policy });
    const recap = h.err.join("");
    expect(recap).toContain("Keep debug for 7 days.");
    expect(recap).toContain("Keep governance forever.");
    expect(recap).toContain("toolActivity, automations, memories, telemetry follow the conversations' window.");
  });

  it("says a payload without categoryWindows keeps the stored windows", async () => {
    const policy = { enabled: true, schedule: { type: "cron", expression: "0 3 * * *" }, retentionDays: 30, preserveGovernance: true };
    const h = harness([response({ policy })], { readPayload: async () => JSON.stringify(policy) });

    await leaf(h.command, ["retention", "set"])(["acme", "--file", "-"], context({ yes: true }));

    const recap = h.err.join("");
    expect(recap).toContain("Governance records are kept forever (legacy preserveGovernance).");
    expect(recap).toContain("keeps the category windows already stored");
  });

  it("shows each category's window and the deployment's longest window", async () => {
    const h = harness([
      response({
        policy: {
          enabled: true,
          retentionDays: 90,
          preserveGovernance: true,
          categoryWindows: { memories: 30, governance: "forever" },
          schedule: { type: "cron", expression: "0 3 * * *" },
        },
        maxWindowDays: 3650,
      }),
    ]);

    await leaf(h.command, ["retention", "show"])(["acme"], context());

    const out = h.out.join("");
    expect(out).toMatch(/memories:\s+30 days/);
    expect(out).toMatch(/governance:\s+forever/);
    expect(out).toMatch(/debug:\s+follows conversations/);
    expect(out).toMatch(/maxWindowDays:\s+3650/);
    expect(out).not.toContain("preserveGovernance");
  });

  it("keeps preserveGovernance for an engine that predates category windows", async () => {
    const h = harness([
      response({ policy: { enabled: true, retentionDays: 90, preserveGovernance: false, schedule: { type: "cron", expression: "0 3 * * *" } } }),
    ]);

    await leaf(h.command, ["retention", "show"])(["acme"], context());

    expect(h.out.join("")).toMatch(/preserveGovernance:\s+false/);
  });

  // --count-only is the ENGINE's dry run; --dry-run is the CLI's.
  it("asks the engine to count instead of delete under --count-only, without needing --confirm", async () => {
    const h = harness([response({ dryRun: true, conversationsScanned: 4 })]);

    await leaf(h.command, ["retention", "run"])(["acme", "--count-only"], context({ yes: true }));

    expect(h.calls[0]).toMatchObject({ method: "POST", path: "/api/instances/acme/retention/run", body: { dryRun: true } });
  });

  it("requires a matching --confirm for a real purge", async () => {
    const h = harness([]);

    await expect(leaf(h.command, ["retention", "run"])(["acme"], context({ yes: true }))).rejects.toThrow(
      /--confirm acme is required/,
    );
  });
});

const BUNDLE = {
  version: 1,
  type: "agent",
  instance: {
    slug: "acme",
    secrets: [
      { key: "s3_bucket_name", configured: true, value: "acme-attachments" },
      { key: "openai_api_key", configured: true },
    ],
  },
};

describe("agent export", () => {
  // Since 1.2.0 a non-sensitive setting travels with its value; the file is then
  // not safe to paste anywhere, and stderr says which keys made it so.
  it("prints the bundle unchanged and names the keys that carry a value", async () => {
    const h = harness([response(BUNDLE)]);

    await leaf(h.command, ["export"])(["acme"], context());

    expect(h.out.join("")).toBe(JSON.stringify(BUNDLE));
    expect(h.err.join("")).toContain("carries the values of 1 non-sensitive setting(s): s3_bucket_name");
    expect(h.err.join("")).toContain("Credentials travel as names only (openai_api_key)");
  });

  it("says nothing when no key carries a value", async () => {
    const h = harness([response({ version: 1, instance: { secrets: [{ key: "openai_api_key", configured: true }] } })]);

    await leaf(h.command, ["export"])(["acme"], context());

    expect(h.err.join("")).not.toContain("carries the values");
  });
});

describe("agent import", () => {
  it("says which settings it writes and which credentials are left to set", async () => {
    const h = harness([], { readPayload: async () => JSON.stringify(BUNDLE) });

    await leaf(h.command, ["import"])(["--file", "-"], context({ dryRun: true }));

    const recap = h.err.join("");
    expect(recap).toContain("Write the settings the bundle carries values for: s3_bucket_name.");
    expect(recap).toContain("Credentials to set afterwards, which travel as names only: openai_api_key.");
    // The value itself stays out of the recap.
    expect(recap).not.toContain("acme-attachments");
  });

  // Same body, opposite blast radius, told apart by whether a slug is named.
  it("creates in the addressed workspace when no slug is named", async () => {
    const h = harness([response({ instance: {} }, 201)], { readPayload: async () => JSON.stringify({ version: 1 }) });

    await leaf(h.command, ["import"])(["--file", "-"], context({ yes: true }));

    expect(h.calls[0].path).toBe("/api/instances/import");
  });

  it("says provider connections do not travel with the bundle", async () => {
    const h = harness([], { readPayload: async () => JSON.stringify({ version: 1 }) });

    await leaf(h.command, ["import"])(["--file", "-"], context({ dryRun: true }));

    expect(h.err.join("")).toContain("Provider connections do not travel");
  });

  // stdout stays the engine's response; the warnings are repeated on stderr, and
  // an unbound role (engine 1.2.0-ee) points at the command that binds it.
  it("repeats the engine's warnings on stderr, provider_role_required included", async () => {
    const result = {
      slug: "acme-copy",
      instanceId: "i-2",
      warnings: [
        { type: "secret_required", message: "Set tavily_api_key." },
        {
          type: "provider_role_required",
          role: "chat",
          message: 'Bind the agent\'s "chat" role to a provider connection: PUT /api/instances/acme-copy/provider-roles/chat',
        },
        { type: "provider_role_required", role: "voice_tts", message: "Bind the agent's \"voice_tts\" role." },
      ],
      sectionsReplaced: [],
      sectionsSkipped: [],
    };
    const h = harness([response(result, 201)], { readPayload: async () => JSON.stringify({ version: 1 }) });

    await leaf(h.command, ["import"])(["--file", "-"], context({ yes: true }));

    expect(JSON.parse(h.out.join(""))).toEqual(result);
    const err = h.err.join("");
    expect(err).toContain("warning (secret_required): Set tavily_api_key.");
    expect(err).toContain('warning (provider_role_required): Bind the agent\'s "chat" role');
    // Built from the structured role field, one command per role.
    expect(err).toContain("polyant-cli agent provider-roles bind acme-copy chat <connectionId>");
    expect(err).toContain("polyant-cli agent provider-roles bind acme-copy voice_tts <connectionId>");
  });

  // Engine 1.3.6 refuses a taken slug with 409 instead of importing as <slug>-imported.
  it("rewrites the bundle's slug and name with --slug and --name, and names the slug in the recap", async () => {
    const h = harness([response({ slug: "acme-copy", warnings: [] }, 201)], { readPayload: async () => JSON.stringify(BUNDLE) });

    await leaf(h.command, ["import"])(["--file", "-", "--slug", "acme-copy", "--name", "Acme copy"], context({ yes: true }));

    expect(h.err.join("")).toContain("Import a new agent as acme-copy");
    expect(h.calls[0].body).toMatchObject({ instance: { slug: "acme-copy", name: "Acme copy", secrets: BUNDLE.instance.secrets } });
  });

  it("names the bundle's own slug in the recap without --slug", async () => {
    const h = harness([], { readPayload: async () => JSON.stringify(BUNDLE) });

    await leaf(h.command, ["import"])(["--file", "-"], context({ dryRun: true }));

    expect(h.err.join("")).toContain("Create agent acme from stdin");
  });

  it("explains a 409 and points at --slug", async () => {
    const h = harness([new RemoteError('Slug "acme" already exists', ExitCode.Config, 409)], {
      readPayload: async () => JSON.stringify(BUNDLE),
    });

    const failure = leaf(h.command, ["import"])(["--file", "-"], context({ yes: true }));

    await expect(failure).rejects.toThrow(/Slug "acme" already exists — .*--slug <new-slug>/);
    await expect(failure).rejects.toMatchObject({ code: ExitCode.Config, status: 409 });
  });

  // Engine 1.4.0 quarantines a deleted agent's slug for 24 hours: the slug is
  // free of agents, so "slugs are unique" would send the operator looking for one.
  it("explains a quarantined slug without claiming another agent holds it", async () => {
    const message = 'Slug "acme" was used by a deleted agent and can be reused after 2026-12-16T15:00:00.000Z.';
    const h = harness([new RemoteError(message, ExitCode.Config, 409)], { readPayload: async () => JSON.stringify(BUNDLE) });

    const failure = leaf(h.command, ["import"])(["--file", "-"], context({ yes: true }));

    await expect(failure).rejects.toThrow(/can be reused after .*--slug <new-slug>.*or wait/);
    await expect(failure).rejects.not.toThrow(/unique across the deployment/);
  });

  it("refuses a malformed --slug before sending", async () => {
    const h = harness([], { readPayload: async () => JSON.stringify(BUNDLE) });

    await expect(leaf(h.command, ["import"])(["--file", "-", "--slug", "Acme Copy"], context({ yes: true }))).rejects.toThrow(
      /is not an agent slug/,
    );
    expect(h.calls).toHaveLength(0);
  });

  it("refuses --slug on an overwrite, which keeps the named agent's slug", async () => {
    const h = harness([], { readPayload: async () => JSON.stringify(BUNDLE) });

    await expect(
      leaf(h.command, ["import"])(["acme", "--file", "-", "--slug", "other", "--confirm", "acme"], context({ yes: true })),
    ).rejects.toThrow(/an overwrite keeps acme's slug/);
  });

  it("overwrites the named agent, and refuses without a matching --confirm", async () => {
    const h = harness([], { readPayload: async () => JSON.stringify({ version: 1 }) });

    await expect(leaf(h.command, ["import"])(["acme", "--file", "-"], context({ yes: true }))).rejects.toThrow(
      /--confirm acme is required/,
    );
    expect(h.err.join("")).toContain("overwritten, not merged");
  });
});

describe("agent models", () => {
  it("flattens the provider map into rows, and filters by provider", async () => {
    const body = {
      providers: {
        anthropic: { models: [{ id: "claude-sonnet-4", tier: "balanced", costInput: 3, costOutput: 15, supportsThinking: true }] },
        openai: { models: [{ id: "gpt-4.1", tier: null, costInput: 2, costOutput: 8, supportsThinking: false }] },
      },
    };
    const all = harness([response(body)]);
    await leaf(all.command, ["models"])([], context());
    expect(all.out.join("")).toContain("claude-sonnet-4");
    expect(all.out.join("")).toContain("gpt-4.1");

    const one = harness([response(body)]);
    await leaf(one.command, ["models"])(["--provider", "openai"], context());
    expect(one.out.join("")).not.toContain("claude-sonnet-4");
  });

  // Engine 1.4.0 lists an organization's own endpoints only when the request
  // names the organization; each one is `custom-<uuid>` with the connection's name.
  it("names the organization and labels an organization's own endpoint", async () => {
    const h = harness([
      response({
        providers: {
          "custom-0b0e": { label: "Local vLLM", models: [{ id: "qwen3", tier: null, costInput: 0, costOutput: 0 }] },
        },
      }),
    ]);

    await leaf(h.command, ["models"])([], context());

    expect(h.calls[0]).toMatchObject({ path: "/api/instances/models", orgSlug: "acme" });
    expect(h.out.join("")).toContain("custom-0b0e (Local vLLM)");
  });

  // VISION is what decides whether a channel may hand a model an image. It comes
  // from the engine's catalog, and a model without it drops attachments.
  it("reports vision per model, and an engine that does not say reads as no", async () => {
    const body = {
      providers: {
        openai: {
          models: [
            { id: "gpt-4o", tier: null, costInput: 2, costOutput: 8, costCacheWrite: 2, supportsThinking: false, supportsVision: true },
            { id: "gpt-3.5", tier: null, costInput: 1, costOutput: 2, costCacheWrite: 1, supportsThinking: false, supportsVision: false },
            { id: "legacy", tier: null, costInput: 1, costOutput: 2, costCacheWrite: 1, supportsThinking: false },
          ],
        },
      },
    };
    const h = harness([response(body)]);

    await leaf(h.command, ["models"])([], context());

    const table = h.out.join("");
    expect(table).toContain("VISION");
    // PROVIDER MODEL TIER IN OUT CACHE-WRITE THINKING VISION
    expect(table).toMatch(/gpt-4o\s+-\s+2\s+8\s+2\s+no\s+yes/);
    expect(table).toMatch(/gpt-3\.5\s+-\s+1\s+2\s+1\s+no\s+no/);
    expect(table).toMatch(/legacy\s+-\s+1\s+2\s+1\s+no\s+no/);
    // An engine before 1.2.0 sends no embedders, and the section is left out.
    expect(table).not.toContain("EMBEDDER");
  });

  it("shows the five-minute write rate and the embedders a 1.2.0 engine serves", async () => {
    const body = {
      providers: {
        anthropic: {
          models: [
            { id: "claude-sonnet-5-5", tier: null, costInput: 2, costOutput: 10, costCacheWrite: 4, costCacheWrite5m: 2.5, supportsThinking: true, supportsVision: true },
          ],
        },
      },
      embedders: [
        { id: "openai", supportedDims: [1024, 1536] },
        { id: "regolo", supportedDims: [1024] },
      ],
    };
    const h = harness([response(body)]);

    await leaf(h.command, ["models"])([], context());

    const table = h.out.join("");
    expect(table).toMatch(/claude-sonnet-5-5\s+-\s+2\s+10\s+4 \(5m 2\.5\)\s+yes\s+yes/);
    expect(table).toMatch(/openai\s+1024, 1536/);
    expect(table).toMatch(/regolo\s+1024/);
  });
});

describe("agent governance", () => {
  it("reads the assignment list as a bare array, which is what the engine sends", async () => {
    const h = harness([
      response([
        {
          assignmentId: "a-1",
          policyName: "PII redaction",
          category: "privacy",
          gateType: "regex",
          enforcement: "block",
          enabled: true,
        },
      ]),
    ]);

    await leaf(h.command, ["governance", "show"])(["acme"], context());

    expect(h.out.join("")).toMatch(/a-1\s+PII redaction\s+privacy\s+regex\s+block\s+yes/);
  });

  it("needs an assignments array", async () => {
    const h = harness([], { readPayload: async () => JSON.stringify({ policies: [] }) });

    await expect(leaf(h.command, ["governance", "set"])(["acme", "--file", "-"], context({ yes: true }))).rejects.toThrow(
      /needs a non-empty "assignments" array/,
    );
  });

  // Engine 1.3.6 answers 400 for a policyId that is not the catalog row's UUID.
  it("refuses a catalog key in place of the row id, pointing at the ID column", async () => {
    const h = harness([], {
      readPayload: async () => JSON.stringify({ assignments: [{ policyId: "pii:email", enforcement: "block" }] }),
    });

    await expect(leaf(h.command, ["governance", "set"])(["acme", "--file", "-"], context({ yes: true }))).rejects.toThrow(
      /ID column of `polyant-cli governance policy list`.*"pii:email"/,
    );
    expect(h.calls).toHaveLength(0);
  });

  it("sends assignments that name row ids", async () => {
    const body = { assignments: [{ policyId: "2f0e8a61-5d0b-4c39-9a3e-0d4b7f3c2a11", enforcement: "warn" }] };
    const h = harness([response([])], { readPayload: async () => JSON.stringify(body) });

    await leaf(h.command, ["governance", "set"])(["acme", "--file", "-"], context({ yes: true }));

    expect(h.calls[0]).toMatchObject({ method: "PATCH", path: "/api/instances/acme/governance/policies", body });
  });
});

describe("agent compliance system", () => {
  it("reads the computed system description and prints it as sent", async () => {
    const description = { agent: { slug: "acme" }, provider: { id: "nebius", model: "m-1" } };
    const h = harness([response(description)]);

    await leaf(h.command, ["compliance", "system"])(["acme"], context({ yes: true }));

    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]).toMatchObject({ path: "/api/instances/acme/compliance/system" });
    expect(h.calls[0].method ?? "GET").toBe("GET");
    expect(h.out.join("")).toBe(JSON.stringify(description));
  });

  it("refuses an option before sending", async () => {
    const h = harness([]);

    await expect(leaf(h.command, ["compliance", "system"])(["acme", "--set", "x"], context({ yes: true }))).rejects.toThrow();
    expect(h.calls).toHaveLength(0);
  });
});

describe("agent compliance reports", () => {
  // The engine's report schema is strict: since reports cover a period it answers 400 for
  // periodFrom, periodTo, version, snapshotVersion or type.
  it("sends the period as from and to", async () => {
    const h = harness([response({ id: "r-1" }, 201)]);

    await leaf(h.command, ["compliance", "reports"])(
      ["acme", "--from", "2026-11-01", "--to", "2026-11-30"],
      context({ yes: true }),
    );

    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]).toMatchObject({ method: "POST", path: "/api/instances/acme/compliance/reports" });
    expect(h.calls[0].body).toEqual({ from: "2026-11-01", to: "2026-11-30" });
    expect(h.out.join("")).toBe(JSON.stringify({ id: "r-1" }));
  });

  it("sends an ISO date-time period as given", async () => {
    const h = harness([response({ id: "r-1" }, 201)]);

    await leaf(h.command, ["compliance", "reports"])(
      ["acme", "--from", "2026-11-01T08:00:00Z", "--to", "2026-11-02T08:00:00Z"],
      context({ yes: true }),
    );

    expect(h.calls[0].body).toEqual({ from: "2026-11-01T08:00:00Z", to: "2026-11-02T08:00:00Z" });
  });

  it("needs both ends of the period before sending", async () => {
    const h = harness([]);

    await expect(
      leaf(h.command, ["compliance", "reports"])(["acme", "--from", "2026-11-01"], context({ yes: true })),
    ).rejects.toThrow(/needs both --from and --to/);
    expect(h.calls).toHaveLength(0);
  });

  it.each(["--version", "--snapshot"])("refuses the old %s flag and points at the period, before sending", async (flag) => {
    const h = harness([]);

    await expect(
      leaf(h.command, ["compliance", "reports"])(
        ["acme", "--from", "2026-01-01", "--to", "2026-02-01", flag, "3"],
        context({ yes: true }),
      ),
    ).rejects.toThrow(new RegExp(`${flag} is gone: a report covers a period, --from to --to`));
    expect(h.calls).toHaveLength(0);
  });

  it("refuses the removed --type flag, saying every report is complete, before sending", async () => {
    const h = harness([]);

    await expect(
      leaf(h.command, ["compliance", "reports"])(
        ["acme", "--from", "2026-01-01", "--to", "2026-02-01", "--type", "full"],
        context({ yes: true }),
      ),
    ).rejects.toThrow(/--type was removed: every report is complete/);
    expect(h.calls).toHaveLength(0);
  });

  // Reports generated before periods are stored as they were: listing and showing pass them through.
  it("lists the reports, old ones included, and shows one by id, as sent", async () => {
    const reports = [
      { id: "r-2", periodFrom: "2026-11-01T00:00:00.000Z", periodTo: "2026-12-01T00:00:00.000Z", contentSha256: "ab12" },
      { id: "r-1", periodFrom: "2026-09-01T00:00:00.000Z", periodTo: "2026-09-30T00:00:00.000Z", contentSha256: null },
    ];
    const h = harness([response(reports), response(reports[1])]);

    await leaf(h.command, ["compliance", "reports"])(["acme"], context());
    await leaf(h.command, ["compliance", "reports"])(["acme", "--id", "r-1"], context());

    expect(h.calls.map((c) => [c.method ?? "GET", c.path])).toEqual([
      ["GET", "/api/instances/acme/compliance/reports"],
      ["GET", "/api/instances/acme/compliance/reports/r-1"],
    ]);
    expect(h.out.join("")).toBe(JSON.stringify(reports) + JSON.stringify(reports[1]));
  });

  it("no longer serves compliance snapshots", () => {
    const h = harness([]);

    expect(h.command.children?.compliance?.children?.snapshots).toBeUndefined();
  });
});
