// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it, vi } from "vitest";
import type { ApiResponse, RequestOptions, StreamEvent, StreamResponse } from "../api/client.js";
import type { CommandContext } from "../command.js";
import type { WorkspaceConfig } from "../config.js";
import { ConfigError, ExitCode, RemoteError } from "../exit.js";
import type { GlobalOptions } from "../runtime/global-options.js";
import { createAgentCommand, type AgentCommandDependencies } from "./agent.js";

const CONFIG: WorkspaceConfig = {
  default: "dev",
  targets: {
    dev: { baseUrl: "http://localhost:4000", keyEnv: "POLYANT_KEY_DEV" },
    prod: { baseUrl: "https://acme.polyant.ai", keyEnv: "POLYANT_KEY_PROD", prod: true },
  },
  contexts: { dev: { target: "dev", org: "acme", workspace: "ws-1" }, live: { target: "prod", org: "acme", workspace: "ws-9" } },
  defaultContext: "dev",
};

const ENV = { POLYANT_KEY_DEV: "pk_dev_secret", POLYANT_KEY_PROD: "pk_prod_secret" };

/** Fixture shapes were read from the engine's response DTOs, redacted of values. */
const AGENT = {
  id: "11111111-1111-4111-8111-111111111111",
  slug: "acme",
  workspaceSlug: "general",
  name: "Acme",
  description: "Support agent",
  status: "active",
  provider: "anthropic",
  model: "claude-sonnet-4",
  effectiveProvider: "anthropic",
  effectiveModel: "claude-sonnet-4",
  authEnabled: true,
  memoryEnabled: true,
  memoryScope: "agent",
  knowledgeEnabled: false,
  createdAt: "2026-07-01T00:00:00.000Z",
  updatedAt: "2026-07-20T10:00:00.000Z",
};

function response(body: unknown, status = 200): ApiResponse {
  const raw = JSON.stringify(body);
  return { status, raw, body };
}

interface Harness {
  command: ReturnType<typeof createAgentCommand>;
  request: ReturnType<typeof vi.fn>;
  out: string[];
  err: string[];
  calls: RequestOptions[];
}

function harness(
  // An Error in the queue is thrown, the way the client throws a non-2xx answer.
  responses: (ApiResponse | Error)[],
  overrides: Partial<AgentCommandDependencies> & { answers?: string[]; isTTY?: boolean } = {},
): Harness {
  const out: string[] = [];
  const err: string[] = [];
  const queue = [...responses];
  const calls: RequestOptions[] = [];
  const answers = [...(overrides.answers ?? [])];
  const request = vi.fn(async (_target: unknown, opts: RequestOptions) => {
    calls.push(opts);
    const next = queue.shift();
    if (next === undefined) throw new Error(`Unexpected request: ${opts.method ?? "GET"} ${opts.path}`);
    if (next instanceof Error) throw next;
    return next;
  });

  const command = createAgentCommand({
    request: request as unknown as AgentCommandDependencies["request"],
    loadConfig: overrides.loadConfig ?? (async () => CONFIG),
    env: ENV,
    io: {
      stdout: (text) => out.push(text),
      stderr: (text) => err.push(text),
      input: { isTTY: overrides.isTTY ?? false, readLine: async () => answers.shift() ?? "" },
    },
    ...(overrides.readPayload === undefined ? {} : { readPayload: overrides.readPayload }),
    ...(overrides.requestStream === undefined ? {} : { requestStream: overrides.requestStream }),
    ...(overrides.writeOutput === undefined ? {} : { writeOutput: overrides.writeOutput }),
    sleep: async () => {},
  });

  return { command, request, out, err, calls };
}

function context(global: Partial<GlobalOptions> = {}): CommandContext {
  return { path: ["agent"], global: { json: false, yes: false, dryRun: false, ...global } };
}

function leaf(command: ReturnType<typeof createAgentCommand>, path: string[]) {
  let node = command;
  for (const segment of path) {
    const child = node.children?.[segment];
    if (child === undefined) throw new Error(`No such agent action: ${path.join(" ")}`);
    node = child;
  }
  if (node.run === undefined) throw new Error(`${path.join(" ")} is not runnable`);
  return node.run.bind(node);
}

describe("agent list", () => {
  it("renders an aligned table and sends the workspace header", async () => {
    const h = harness([response({ instances: [AGENT, { ...AGENT, slug: "beta", model: null, status: "paused" }] })]);

    await leaf(h.command, ["list"])([], context());

    expect(h.calls[0]).toMatchObject({ path: "/api/instances", workspaceSlug: "ws-1" });
    const table = h.out.join("");
    expect(table).toContain("SLUG");
    expect(table).toContain("acme");
    expect(table).toMatch(/beta {2}paused/);
    // A null model must read as absent, not as the string "null".
    expect(table).toContain("-");
  });

  it("passes the response body through unchanged with --json", async () => {
    const body = { instances: [AGENT] };
    const h = harness([response(body)]);

    await leaf(h.command, ["list"])([], context({ json: true }));

    expect(h.out.join("")).toBe(JSON.stringify(body));
  });

  // A management key has no route that lists its workspaces, so a read falls
  // back to the engine's own default resolution — but says so.
  it("reads the default workspace and says so when none is selected", async () => {
    const h = harness([response({ instances: [AGENT] })], {
      loadConfig: async () => ({ default: "dev", targets: CONFIG.targets }),
    });

    await leaf(h.command, ["list"])([], context());

    expect(h.calls[0].workspaceSlug).toBeUndefined();
    expect(h.err.join("")).toContain("no workspace selected");
  });
});

describe("agent write scope", () => {
  // The read fallback must not extend to writes: landing a change in a workspace
  // the operator never chose is the failure worth refusing.
  it("refuses a write when no context or flag selects a workspace", async () => {
    const h = harness([], { loadConfig: async () => ({ default: "dev", targets: CONFIG.targets }) });

    await expect(leaf(h.command, ["create"])(["acme", "--name", "Acme"], context({ yes: true })))
      .rejects.toThrow(ConfigError);
    expect(h.request).not.toHaveBeenCalled();
  });

  it("refuses a delete when no context or flag selects a workspace", async () => {
    const h = harness([], { loadConfig: async () => ({ default: "dev", targets: CONFIG.targets }) });

    await expect(leaf(h.command, ["delete"])(["acme", "--confirm", "acme"], context({ yes: true })))
      .rejects.toThrow(/Missing required scope component/);
    expect(h.request).not.toHaveBeenCalled();
  });
});

describe("agent show", () => {
  it("shows stored and effective model configuration independently", async () => {
    const h = harness([response({ instance: AGENT })]);

    await leaf(h.command, ["show"])(["acme"], context());

    expect(h.calls[0].path).toBe("/api/instances/acme");
    expect(h.out.join("")).toMatch(/provider \(stored\): +anthropic/);
    expect(h.out.join("")).toMatch(/model \(stored\): +claude-sonnet-4/);
    expect(h.out.join("")).toMatch(/provider \(effective\): +anthropic/);
    expect(h.out.join("")).toMatch(/model \(effective\): +claude-sonnet-4/);
  });

  it("reveals fallback values when provider and model are not stored", async () => {
    const h = harness([response({
      instance: {
        ...AGENT,
        provider: null,
        model: null,
        effectiveProvider: "openai",
        effectiveModel: "gpt-4o",
      },
    })]);

    await leaf(h.command, ["show"])(["acme"], context());

    expect(h.out.join("")).toMatch(/provider \(stored\): +-/);
    expect(h.out.join("")).toMatch(/model \(stored\): +-/);
    expect(h.out.join("")).toMatch(/provider \(effective\): +openai/);
    expect(h.out.join("")).toMatch(/model \(effective\): +gpt-4o/);
  });

  // `instances.slug` is unique per deployment, so --workspace cannot change which
  // agent comes back. The detail route reports where the agent actually lives, so
  // a wrong assumption is corrected by the data instead of surviving the read.
  it("reports the workspace the agent actually lives in, not the one requested", async () => {
    const h = harness([response({ instance: { ...AGENT, workspaceSlug: "general" } })]);

    await leaf(h.command, ["show"])(["acme"], context({ workspace: "sales", org: "acme" }));

    expect(h.calls[0].workspaceSlug).toBe("sales");
    expect(h.out.join("")).toMatch(/workspace: +general/);
  });

  it("shows the workspace as absent when the engine does not report one", async () => {
    const { workspaceSlug: _omitted, ...withoutWorkspace } = AGENT;
    const h = harness([response({ instance: withoutWorkspace })]);

    await leaf(h.command, ["show"])(["acme"], context());

    expect(h.out.join("")).toMatch(/workspace: +-/);
    expect(h.out.join("")).not.toContain("undefined");
  });

  it("reports a missing slug as a usage error", async () => {
    const h = harness([]);
    await expect(leaf(h.command, ["show"])([], context())).rejects.toThrow(/needs an agent slug/);
  });
});

describe("agent create", () => {
  it("recaps the plan on stderr and posts once confirmed", async () => {
    const h = harness([response({ instance: AGENT }, 201)]);

    await leaf(h.command, ["create"])(["acme", "--name", "Acme", "--model", "claude-sonnet-4"], context({ yes: true }));

    expect(h.err.join("")).toContain("Create agent acme");
    expect(h.err.join("")).toContain('Set model to "claude-sonnet-4"');
    // Engine 1.2.0 defaults, said because both used to be on.
    expect(h.err.join("")).toContain("Memory starts off and speech transcription disabled");
    expect(h.calls[0]).toMatchObject({
      method: "POST",
      path: "/api/instances",
      body: { slug: "acme", name: "Acme", model: "claude-sonnet-4" },
      workspaceSlug: "ws-1",
    });
  });

  it("writes nothing on a dry run", async () => {
    const h = harness([]);

    await leaf(h.command, ["create"])(["acme", "--name", "Acme"], context({ dryRun: true }));

    expect(h.request).not.toHaveBeenCalled();
    expect(h.err.join("")).toContain("dry-run");
  });

  it("requires --yes against a production target", async () => {
    const h = harness([]);

    await expect(leaf(h.command, ["create"])(["acme", "--name", "Acme"], context({ context: "live" })))
      .rejects.toThrow(/targets production; --yes is required/);
    expect(h.request).not.toHaveBeenCalled();
  });

  it("rejects an unknown option instead of forwarding it", async () => {
    const h = harness([]);
    await expect(leaf(h.command, ["create"])(["acme", "--name", "Acme", "--tools", "x"], context({ yes: true })))
      .rejects.toThrow(/Unknown agent create option --tools/);
  });
});

describe("agent update", () => {
  it("names the previous value of every changed field", async () => {
    const h = harness([response({ instance: AGENT }), response({ instance: { ...AGENT, model: "claude-opus-5" } })]);

    await leaf(h.command, ["update"])(["acme", "--model", "claude-opus-5", "--status", "active"], context({ yes: true }));

    const recap = h.err.join("");
    expect(recap).toContain('Change model from "claude-sonnet-4" to "claude-opus-5"');
    expect(recap).toContain('Leave status unchanged at "active"');
    expect(h.calls[1]).toMatchObject({ method: "PATCH", path: "/api/instances/acme", body: { model: "claude-opus-5", status: "active" } });
  });

  // A flag per writable field would be a wall of options; a hand-written list of
  // them would be the drift that let six settings reach the API unpersisted.
  it("reaches a field with no flag of its own through --set, typing the value as JSON", async () => {
    const h = harness([
      response({ instance: AGENT }),
      response({ instance: { ...AGENT, datetimeTimezone: "Europe/Rome", cacheEnabled: true, messageTypingDelayMs: 250 } }),
    ]);

    await leaf(h.command, ["update"])(
      ["acme", "--set", "datetimeTimezone=Europe/Rome", "--set", "cacheEnabled=true", "--set", "messageTypingDelayMs=250"],
      context({ yes: true }),
    );

    expect(h.calls[1]).toMatchObject({
      method: "PATCH",
      body: { datetimeTimezone: "Europe/Rome", cacheEnabled: true, messageTypingDelayMs: 250 },
    });
  });

  // The engine copies a PATCH through its own list of writable keys and ignores
  // the rest with a 200 — which is the bug that let a panel report a save that
  // never happened. The CLI checks the answer instead of trusting the status.
  it("fails when the engine answers 200 and did not write the field", async () => {
    const h = harness([response({ instance: AGENT }), response({ instance: AGENT })]);

    const failure = leaf(h.command, ["update"])(["acme", "--set", "datetimeTimezone=Europe/Rome"], context({ yes: true }));

    // Exit 1: the request went through, the check on its answer did not.
    await expect(failure).rejects.toThrow(/left datetimeTimezone as it was/);
    await expect(failure).rejects.toMatchObject({ code: ExitCode.Difference });
  });

  // The engine trims and deduplicates keywords and never stores confirmWipe, so
  // the answer differs from the request on writes that did happen.
  it("accepts a value the engine normalised and a parameter it does not store", async () => {
    const h = harness([
      response({ instance: { ...AGENT, optoutStopKeywords: ["STOP"], embeddingProvider: "openai" } }),
      response({ instance: { ...AGENT, optoutStopKeywords: ["basta"], embeddingProvider: "bedrock" } }),
    ]);

    await leaf(h.command, ["update"])(
      ["acme", "--set", 'optoutStopKeywords=[" basta ","BASTA"]', "--set", "embeddingProvider=bedrock", "--set", "confirmWipe=true"],
      context({ yes: true }),
    );

    expect(h.out.join("")).toContain("Updated agent acme.");
  });

  // Engine 1.3.6 types every PATCH field: a name that looks like a number is still a string.
  it("types each --set value after the field's current value", async () => {
    const current = { ...AGENT, cacheTtl: "1h", messageSoftDebounceMs: 0, temperature: null };
    const h = harness([
      response({ instance: current }),
      response({ instance: { ...current, name: "2025", cacheTtl: "5m", messageSoftDebounceMs: 1500, authEnabled: false, temperature: 0.4 } }),
    ]);

    await leaf(h.command, ["update"])(
      [
        "acme",
        "--set", "name=2025",
        "--set", "cacheTtl=5m",
        "--set", "messageSoftDebounceMs=1500",
        "--set", "authEnabled=false",
        "--set", "temperature=0.4",
      ],
      context({ yes: true }),
    );

    expect(h.calls[1].body).toEqual({ name: "2025", cacheTtl: "5m", messageSoftDebounceMs: 1500, authEnabled: false, temperature: 0.4 });
  });

  it("sends null to clear a field, and a quoted JSON string for a field that holds null", async () => {
    const current = { ...AGENT, datetimeLocale: null, description: null };
    const h = harness([
      response({ instance: { ...current, description: "Old" } }),
      response({ instance: { ...current, description: null } }),
    ]);

    await leaf(h.command, ["update"])(["acme", "--set", "description=null"], context({ yes: true }));
    expect(h.calls[1].body).toEqual({ description: null });

    const quoted = harness([response({ instance: current }), response({ instance: { ...current, description: "2025" } })]);
    await leaf(quoted.command, ["update"])(["acme", "--set", 'description="2025"'], context({ yes: true }));
    expect(quoted.calls[1].body).toEqual({ description: "2025" });
  });

  it("refuses a value of another type than the field holds, before writing", async () => {
    const h = harness([response({ instance: AGENT })]);

    await expect(leaf(h.command, ["update"])(["acme", "--set", "authEnabled=yes"], context({ yes: true }))).rejects.toThrow(
      /--set authEnabled takes a boolean \(it holds true\); got "yes"/,
    );
    expect(h.calls).toHaveLength(1);
  });

  it("refuses a field given by its own flag and by --set", async () => {
    const h = harness([response({ instance: AGENT })]);

    await expect(
      leaf(h.command, ["update"])(["acme", "--name", "A", "--set", "name=B"], context({ yes: true })),
    ).rejects.toThrow(/name is given twice/);
  });

  it("refuses --set on a field the engine only reports", async () => {
    const h = harness([]);

    await expect(leaf(h.command, ["update"])(["acme", "--set", "createdAt=now"], context({ yes: true }))).rejects.toThrow(
      /createdAt is reported by the engine but cannot be written/,
    );
  });

  // Engine 1.2.0-ee answers 400 for providerConnectionId: the chat connection is
  // a role binding. The flag fails before any request, naming its replacement.
  it("refuses the removed --provider-connection, naming the role binding that replaced it", async () => {
    const h = harness([]);

    await expect(leaf(h.command, ["update"])(["acme", "--provider-connection", "c-1"], context({ yes: true }))).rejects.toThrow(
      /--provider-connection was removed.*agent provider-roles bind acme chat c-1/,
    );
    expect(h.calls).toEqual([]);
  });

  it("says a provider change needs the chat role rebound", async () => {
    const h = harness([response({ instance: AGENT }), response({ instance: { ...AGENT, provider: "openai" } })]);

    await leaf(h.command, ["update"])(["acme", "--provider", "openai"], context({ yes: true }));

    expect(h.err.join("")).toContain("The chat role must be bound to a connection for openai");
  });

  // Engine 1.4.0: deactivating stops the agent's channels and its public routes.
  it("says what a status change does to the agent's traffic", async () => {
    const off = harness([response({ instance: { ...AGENT, status: "active" } }), response({ instance: { ...AGENT, status: "inactive" } })]);
    await leaf(off.command, ["update"])(["acme", "--status", "inactive"], context({ yes: true }));
    expect(off.err.join("")).toContain("Its channels stop and their provider webhooks are removed");

    const on = harness([response({ instance: { ...AGENT, status: "inactive" } }), response({ instance: { ...AGENT, status: "active" } })]);
    await leaf(on.command, ["update"])(["acme", "--status", "active"], context({ yes: true }));
    expect(on.err.join("")).toContain("Its enabled channels start");
  });

  it("says a deleted agent's slug stays reserved for a day", async () => {
    const h = harness([response({ ok: true })]);
    await leaf(h.command, ["delete"])(["acme", "--confirm", "acme"], context({ yes: true }));
    expect(h.err.join("")).toContain("stays reserved for 24 hours");
  });

  it("refuses an update with no field to change", async () => {
    const h = harness([]);
    await expect(leaf(h.command, ["update"])(["acme"], context({ yes: true }))).rejects.toThrow(/at least one field/);
  });

  it("sets the speech-to-text provider, disabled included", async () => {
    // The PATCH answers with the instance AS WRITTEN — which is what `update`
    // verifies its request against, so a fixture that echoed the old row would
    // be describing an engine that silently ignored the field.
    const h = harness([response({ instance: AGENT }), response({ instance: { ...AGENT, sttProvider: "disabled" } })]);

    await leaf(h.command, ["update"])(["acme", "--stt-provider", "disabled"], context({ yes: true }));

    expect(h.calls[1]).toMatchObject({ method: "PATCH", path: "/api/instances/acme", body: { sttProvider: "disabled" } });
  });

  it("refuses a speech-to-text provider the engine does not have", async () => {
    const h = harness([]);

    await expect(leaf(h.command, ["update"])(["acme", "--stt-provider", "whisper"], context({ yes: true }))).rejects.toThrow(
      /openai, aws, deepgram, disabled/,
    );
  });

  it("narrows memory to one conversation, and names the previous scope in the recap", async () => {
    const h = harness([response({ instance: AGENT }), response({ instance: { ...AGENT, memoryScope: "conversation" } })]);

    await leaf(h.command, ["update"])(["acme", "--memory-scope", "conversation"], context({ yes: true }));

    expect(h.err.join("")).toContain('Change memoryScope from "agent" to "conversation"');
    expect(h.calls[1]).toMatchObject({
      method: "PATCH",
      path: "/api/instances/acme",
      body: { memoryScope: "conversation" },
    });
  });

  // `principal` is a third value the engine STORES but refuses to be set, so
  // offering it here would offer a write that always 400s.
  it("refuses a memory scope the engine will not accept, principal included", async () => {
    const h = harness([]);

    await expect(leaf(h.command, ["update"])(["acme", "--memory-scope", "principal"], context({ yes: true }))).rejects.toThrow(
      /agent, conversation/,
    );
    expect(h.request).not.toHaveBeenCalled();
  });
});

describe("agent show", () => {
  it("reports how wide the agent's memory reaches", async () => {
    const h = harness([response({ instance: { ...AGENT, memoryScope: "conversation" } })]);

    await leaf(h.command, ["show"])(["acme"], context());

    expect(h.out.join("")).toMatch(/memoryScope:\s+conversation/);
  });

  it("reports an absent scope as absent rather than inventing the default", async () => {
    const { memoryScope: _dropped, ...withoutScope } = AGENT;
    const h = harness([response({ instance: withoutScope })]);

    await leaf(h.command, ["show"])(["acme"], context());

    expect(h.out.join("")).toMatch(/memoryScope:\s+-/);
  });
});

describe("agent delete", () => {
  it("requires a matching --confirm before any request", async () => {
    const h = harness([]);

    await expect(leaf(h.command, ["delete"])(["acme"], context({ yes: true }))).rejects.toThrow(/--confirm acme is required/);
    expect(h.request).not.toHaveBeenCalled();
  });

  it("deletes once --yes and --confirm agree with the slug", async () => {
    const h = harness([response({ deleted: true })]);

    await leaf(h.command, ["delete"])(["acme", "--confirm", "acme"], context({ yes: true }));

    expect(h.calls[0]).toMatchObject({ method: "DELETE", path: "/api/instances/acme" });
    expect(h.out.join("")).toContain("Deleted agent acme.");
  });
});

describe("agent prompt", () => {
  const prompts = { prompts: [{ key: "identity", title: "Identity", content: "You are Acme.\n" }] };

  it("prints one section's content verbatim", async () => {
    const h = harness([response(prompts)]);

    await leaf(h.command, ["prompt", "show"])(["acme", "--section", "identity"], context());

    expect(h.out.join("")).toBe("You are Acme.\n");
  });

  it("names the declared sections when the requested one is absent", async () => {
    const h = harness([response(prompts)]);

    await expect(leaf(h.command, ["prompt", "show"])(["acme", "--section", "tone"], context()))
      .rejects.toThrow(/no prompt section "tone". Declared: identity/);
  });

  it("recaps the character delta before patching a section", async () => {
    const h = harness([response(prompts), response(prompts)], { readPayload: async () => "You are the Acme agent." });

    await leaf(h.command, ["prompt", "set"])(["acme", "--section", "identity", "--file", "-"], context({ yes: true }));

    expect(h.err.join("")).toContain("14 characters become 23");
    expect(h.calls[1]).toMatchObject({
      method: "PATCH",
      path: "/api/instances/acme/prompts",
      body: { sections: [{ key: "identity", content: "You are the Acme agent." }] },
    });
  });

  it("reads current state but sends no PATCH on a dry run", async () => {
    const h = harness([response(prompts)], { readPayload: async () => "New identity" });

    await leaf(h.command, ["prompt", "set"])(
      ["acme", "--section", "identity", "--file", "-"],
      context({ dryRun: true }),
    );

    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]).toMatchObject({ path: "/api/instances/acme/prompts" });
    expect(h.calls.some((call) => call.method === "PATCH")).toBe(false);
  });
});

describe("agent tools", () => {
  const tools = {
    tools: [
      { name: "web_search", description: null, category: "research", enabled: true, source: "manual" },
      { name: "calendar", description: null, category: "office", enabled: false, source: null },
      { name: "crm", description: null, category: "office", enabled: true, source: "manual" },
    ],
  };

  it("reports added, removed and unchanged tools as a full replacement", async () => {
    const h = harness([response(tools), response(tools)]);

    await leaf(h.command, ["tools", "set"])(["acme", "--enable", "web_search, calendar"], context({ yes: true }));

    const recap = h.err.join("");
    expect(recap).toContain("Enable: calendar.");
    expect(recap).toContain("Disable: crm.");
    expect(recap).toContain("Leave enabled: web_search.");
    expect(h.calls[1]).toMatchObject({ method: "PATCH", body: { enabled: ["web_search", "calendar"] } });
  });

  it("refuses a tool the agent does not offer", async () => {
    const h = harness([response(tools)]);

    await expect(leaf(h.command, ["tools", "set"])(["acme", "--enable", "typo"], context({ yes: true })))
      .rejects.toThrow(/no tool named: typo/);
    expect(h.request).toHaveBeenCalledTimes(1);
  });

  it("filters to the enabled selection on request", async () => {
    const h = harness([response(tools)]);

    await leaf(h.command, ["tools", "show"])(["acme", "--enabled-only"], context());

    expect(h.out.join("")).not.toContain("calendar");
    expect(h.out.join("")).toContain("web_search");
  });
});

describe("agent channels", () => {
  const channels = {
    channels: [{ channelType: "telegram", enabled: true, config: { botToken: "••••1234", chatId: "-100" } }],
  };

  it("prints config key names and never a stored value", async () => {
    const h = harness([response(channels)]);

    await leaf(h.command, ["channels", "show"])(["acme"], context());

    const table = h.out.join("");
    expect(table).toContain("botToken, chatId");
    expect(table).not.toContain("••••");
    expect(table).not.toContain("-100");
  });

  // The distinction the engine added `configReadable` for: a config that failed
  // to decrypt has no readable keys, and reporting "-" for it would read as an
  // unconfigured channel — the opposite of what happened.
  it("says a config is unreadable rather than showing it as empty", async () => {
    const h = harness([
      response({ channels: [{ channelType: "telegram", enabled: true, config: {}, configReadable: false }] }),
    ]);

    await leaf(h.command, ["channels", "show"])(["acme"], context());

    const table = h.out.join("");
    expect(table).toContain("(unreadable)");
  });

  it("names why the engine disabled a channel, and stays quiet when nobody did", async () => {
    const h = harness([
      response({
        channels: [
          { channelType: "telegram", enabled: false, config: {}, configReadable: true, disabledReason: "webhook rejected 5 times" },
          { channelType: "whatsapp", enabled: true, config: {}, configReadable: true, disabledReason: null },
        ],
      }),
    ]);

    await leaf(h.command, ["channels", "show"])(["acme"], context());

    const table = h.out.join("");
    expect(table).toContain("webhook rejected 5 times");
    expect(table).toMatch(/whatsapp\s+yes\s+-\s+-/);
  });

  // An engine that predates the field reports neither, and absent must read as
  // readable: treating it as unreadable would flag every channel as broken.
  it("treats an absent configReadable as readable", async () => {
    const h = harness([response(channels)]);

    await leaf(h.command, ["channels", "show"])(["acme"], context());

    expect(h.out.join("")).not.toContain("(unreadable)");
  });

  it("takes configuration from a payload and recaps keys only", async () => {
    const h = harness([response(channels), response({ channel: channels.channels[0] })], {
      readPayload: async () => JSON.stringify({ botToken: "real-secret" }),
    });

    await leaf(h.command, ["channels", "set"])(["acme", "telegram", "--file", "-"], context({ yes: true }));

    const recap = h.err.join("");
    expect(recap).toContain("Set config keys: botToken.");
    expect(recap).toContain("Keep unlisted stored keys: chatId.");
    expect(recap).not.toContain("real-secret");
    expect(h.calls[1]).toMatchObject({
      method: "PUT",
      path: "/api/instances/acme/channels/telegram",
      body: { config: { botToken: "real-secret" }, enabled: true },
    });
  });

  it("rejects a payload that is not a JSON object", async () => {
    const h = harness([], { readPayload: async () => "not json" });

    await expect(leaf(h.command, ["channels", "set"])(["acme", "telegram", "--file", "cfg.json"], context({ yes: true })))
      .rejects.toThrow(/cfg\.json is not valid JSON/);
  });

  it("requires --confirm with the channel type before removing it", async () => {
    const h = harness([]);

    await expect(leaf(h.command, ["channels", "remove"])(["acme", "telegram"], context({ yes: true })))
      .rejects.toThrow(/--confirm telegram is required/);
  });

  // A WhatsApp channel authenticating with a Twilio API Key receives on a URL
  // carrying a server-generated secret. It is withheld from `channels show`, so
  // it has a reveal route of its own.
  describe("whatsapp", () => {
    it("reveals the inbound webhook URL", async () => {
      const h = harness([response({ webhookUrl: "http://localhost:4000/webhooks/twilio/acme/whatsapp/s3cret" })]);

      await leaf(h.command, ["channels", "whatsapp", "url"])(["acme"], context());

      expect(h.calls[0]).toMatchObject({ path: "/api/instances/acme/channels/whatsapp/webhook-url" });
      expect(h.out.join("")).toContain("s3cret");
    });

    it("warns that rotating breaks the URL Twilio currently posts to", async () => {
      const h = harness([response({ webhookUrl: "http://localhost:4000/webhooks/twilio/acme/whatsapp/new" })]);

      await leaf(h.command, ["channels", "whatsapp", "rotate"])(["acme", "--confirm", "acme"], context({ yes: true }));

      expect(h.err.join("")).toContain("Twilio Console");
      expect(h.calls[0]).toMatchObject({
        method: "POST",
        path: "/api/instances/acme/channels/whatsapp/rotate-webhook-secret",
      });
    });

    it("needs the agent named twice before rotating", async () => {
      const h = harness([]);

      await expect(leaf(h.command, ["channels", "whatsapp", "rotate"])(["acme"], context({ yes: true }))).rejects.toThrow(
        /--confirm acme/,
      );
    });
  });
});

describe("agent secrets", () => {
  const secrets = {
    secrets: [
      { key: "openai_api_key", configured: true },
      { key: "anthropic_api_key", configured: false },
      { key: "aws_provider_region", configured: false },
    ],
  };
  // What the agent's enabled tools declare: listed by /secrets only once stored.
  const required = {
    requiredSecrets: [
      { key: "s3_use_task_role", type: "select", sensitive: false },
      { key: "openai_api_key", type: "text", sensitive: true },
    ],
  };

  it("reports presence only, never a value", async () => {
    const h = harness([response(secrets), response(required)]);

    await leaf(h.command, ["secrets", "show"])(["acme"], context());

    expect(h.calls[0].path).toBe("/api/instances/acme/secrets");
    const table = h.out.join("");
    expect(table).toMatch(/openai_api_key\s+yes/);
    expect(table).toMatch(/anthropic_api_key\s+no/);
    expect(table).toContain("CONFIGURED");
    // A tool-declared key appears once, unconfigured; one /secrets already lists is not repeated.
    expect(table).toMatch(/s3_use_task_role\s+no/);
    expect(table.match(/openai_api_key/g)).toHaveLength(1);
  });

  it("filters to what is configured on request", async () => {
    const h = harness([response(secrets), response(required)]);

    await leaf(h.command, ["secrets", "show"])(["acme", "--configured-only"], context());

    expect(h.out.join("")).toContain("openai_api_key");
    expect(h.out.join("")).not.toContain("anthropic_api_key");
  });

  it("takes the value from stdin and keeps it out of the recap", async () => {
    const h = harness([response(secrets), response(required), response(secrets)], { readPayload: async () => "sk-super-secret-value\n" });

    await leaf(h.command, ["secrets", "set"])(["acme", "--key", "openai_api_key", "--file", "-"], context({ yes: true }));

    const recap = h.err.join("");
    expect(recap).toContain("Replace the stored openai_api_key.");
    expect(recap).toContain("21 characters from stdin, never shown");
    // The one thing this command must never do.
    expect(recap).not.toContain("sk-super-secret-value");
    expect(h.out.join("")).not.toContain("sk-super-secret-value");
    expect(h.calls[2]).toMatchObject({
      method: "PUT",
      path: "/api/instances/acme/secrets",
      body: { secrets: [{ key: "openai_api_key", value: "sk-super-secret-value" }] },
    });
  });

  it("says when a key is being set for the first time", async () => {
    const h = harness([response(secrets), response(required), response(secrets)], { readPayload: async () => "eu-west-1" });

    await leaf(h.command, ["secrets", "set"])(["acme", "--key", "aws_provider_region", "--file", "-"], context({ yes: true }));

    expect(h.err.join("")).toContain("which is not configured yet");
  });

  it("accepts a key an enabled tool declares before it was ever stored", async () => {
    const h = harness([response(secrets), response(required), response(secrets)], { readPayload: async () => "true" });

    await leaf(h.command, ["secrets", "set"])(["acme", "--key", "s3_use_task_role", "--file", "-"], context({ yes: true }));

    expect(h.calls[1].path).toBe("/api/instances/acme/tools/required-secrets");
    expect(h.calls[2]).toMatchObject({ method: "PUT", body: { secrets: [{ key: "s3_use_task_role", value: "true" }] } });
  });

  it("falls back to /secrets alone against an engine without the tools route", async () => {
    const h = harness(
      [response(secrets), new RemoteError("Not Found", ExitCode.Config, 404), response(secrets)],
      { readPayload: async () => "eu-west-1" },
    );

    await leaf(h.command, ["secrets", "set"])(["acme", "--key", "aws_provider_region", "--file", "-"], context({ yes: true }));

    expect(h.calls[2]).toMatchObject({ method: "PUT" });
  });

  // The tools route needs tool:read; a key scoped to secrets must still manage
  // the secrets it is allowed to, and be told why a tool key is missing.
  it("still lists and sets secrets when the key may not read the agent's tools", async () => {
    const forbidden = () => new RemoteError("Forbidden", ExitCode.Config, 403);
    const show = harness([response(secrets), forbidden()]);
    await leaf(show.command, ["secrets", "show"])(["acme"], context());
    expect(show.out.join("")).toMatch(/openai_api_key\s+yes/);
    expect(show.err.join("")).toContain("need tool:read");

    const set = harness([response(secrets), forbidden(), response(secrets)], { readPayload: async () => "sk-x" });
    await leaf(set.command, ["secrets", "set"])(["acme", "--key", "openai_api_key", "--file", "-"], context({ yes: true }));
    expect(set.calls[2]).toMatchObject({ method: "PUT" });

    const unknown = harness([response(secrets), forbidden()], { readPayload: async () => "true" });
    await expect(
      leaf(unknown.command, ["secrets", "set"])(["acme", "--key", "s3_use_task_role", "--file", "-"], context({ yes: true })),
    ).rejects.toThrow(/declares no secret named "s3_use_task_role".*need tool:read/);
  });

  // A typo would otherwise be accepted by the engine as a brand-new key, leaving
  // the real credential untouched while the command reported success.
  it("refuses a key the agent does not declare, naming the declared ones", async () => {
    const h = harness([response(secrets), response(required)], { readPayload: async () => "x" });

    await expect(
      leaf(h.command, ["secrets", "set"])(["acme", "--key", "openai_api_kye", "--file", "-"], context({ yes: true })),
    ).rejects.toThrow(/declares no secret named "openai_api_kye". Declared: openai_api_key, anthropic.*s3_use_task_role/);
    expect(h.request).toHaveBeenCalledTimes(2);
  });

  // Engine 1.2.0-ee: the listing stops offering a provider key, so the local
  // refusal says where such a key went instead of only naming the declared ones.
  it("points an undeclared key at provider connections", async () => {
    const h = harness([response(secrets), response(required)], { readPayload: async () => "x" });

    await expect(
      leaf(h.command, ["secrets", "set"])(["acme", "--key", "deepgram_api_key", "--file", "-"], context({ yes: true })),
    ).rejects.toThrow(/no longer a secret.*agent connections create.*agent provider-roles bind/);
  });

  // A copy the upgrade left behind is still listed, so the write reaches the
  // engine, whose 400 already names the connection routes.
  it("surfaces the engine's refusal of a provider key a connection now holds", async () => {
    const refusal = new RemoteError(
      "openai_api_key is a provider credential held by provider connections, not secrets: use a connection the organization lends to the workspace, or create one for this agent with POST /api/instances/acme/provider-connections, then bind it with PUT /api/instances/acme/provider-roles/<role>.",
      ExitCode.Config,
      400,
    );
    const h = harness([response(secrets), response(required), refusal], { readPayload: async () => "sk-x" });

    await expect(
      leaf(h.command, ["secrets", "set"])(["acme", "--key", "openai_api_key", "--file", "-"], context({ yes: true })),
    ).rejects.toThrow(/held by provider connections.*\/provider-roles\/<role>/);
  });

  it("refuses an empty value instead of storing one", async () => {
    const h = harness([], { readPayload: async () => "  \n " });

    await expect(
      leaf(h.command, ["secrets", "set"])(["acme", "--key", "openai_api_key", "--file", "creds.txt"], context({ yes: true })),
    ).rejects.toThrow(/creds\.txt contained no value/);
    expect(h.request).not.toHaveBeenCalled();
  });

  it("has no inline value flag at all", async () => {
    const h = harness([]);

    await expect(
      leaf(h.command, ["secrets", "set"])(["acme", "--key", "openai_api_key", "--value", "sk-oops"], context({ yes: true })),
    ).rejects.toThrow(/Unknown agent secrets set option --value/);
  });

  describe("unset", () => {
    it("requires --confirm with the key name", async () => {
      const h = harness([response(secrets)]);

      await expect(leaf(h.command, ["secrets", "unset"])(["acme", "--key", "openai_api_key"], context({ yes: true })))
        .rejects.toThrow(/--confirm openai_api_key is required/);
    });

    it("removes a configured secret once confirmed", async () => {
      const h = harness([response(secrets), response({ deleted: true })]);

      await leaf(h.command, ["secrets", "unset"])(
        ["acme", "--key", "openai_api_key", "--confirm", "openai_api_key"],
        context({ yes: true }),
      );

      expect(h.calls[1]).toMatchObject({ method: "DELETE", path: "/api/instances/acme/secrets/openai_api_key" });
      expect(h.out.join("")).toContain("Removed secret openai_api_key");
    });

    // The engine answers 200 for a key it never held, so the check has to be here.
    it("refuses a key that is not configured rather than reporting a success", async () => {
      const h = harness([response(secrets)]);

      await expect(
        leaf(h.command, ["secrets", "unset"])(
          ["acme", "--key", "anthropic_api_key", "--confirm", "anthropic_api_key"],
          context({ yes: true }),
        ),
      ).rejects.toThrow(/not configured on acme; there is nothing to remove/);
      expect(h.request).toHaveBeenCalledTimes(1);
    });
  });
});

describe("agent hooks", () => {
  const hooks = {
    hooks: [
      { id: "22222222-2222-4222-8222-222222222222", event: "preToolUse", actionType: "function", enabled: true, position: 0, timeoutMs: 10000 },
    ],
  };

  it("lists hooks as a table", async () => {
    const h = harness([response(hooks)]);

    await leaf(h.command, ["hooks", "show"])(["acme"], context());

    expect(h.out.join("")).toContain("preToolUse");
  });

  it("recaps each patched field against its previous value", async () => {
    const h = harness([response(hooks), response({ hook: hooks.hooks[0] })], {
      readPayload: async () => JSON.stringify({ enabled: false }),
    });

    await leaf(h.command, ["hooks", "update"])(["acme", hooks.hooks[0].id, "--file", "-"], context({ yes: true }));

    expect(h.err.join("")).toContain("Set enabled to false (was true).");
    expect(h.calls[1]).toMatchObject({ method: "PATCH", path: `/api/instances/acme/hooks/${hooks.hooks[0].id}`, body: { enabled: false } });
  });

  it("refuses to patch a hook the agent does not have", async () => {
    const h = harness([response(hooks)], { readPayload: async () => "{}" });

    await expect(leaf(h.command, ["hooks", "update"])(["acme", "33333333-3333-4333-8333-333333333333", "--file", "-"], context({ yes: true })))
      .rejects.toThrow(/has no hook 33333333/);
  });
});

describe("agent conversations", () => {
  const conversations = {
    conversations: [
      {
        conversationId: "conv-1",
        title: "Refund request",
        channel: "telegram",
        instanceId: "acme",
        messageCount: 4,
        totalTokens: 1200,
        totalCost: 0.02,
        updatedAt: "2026-07-20T10:00:00.000Z",
      },
    ],
    total: 1,
  };

  it("filters by the agent slug and validates --limit", async () => {
    const h = harness([response(conversations)]);

    await leaf(h.command, ["conversations", "list"])(["acme", "--limit", "10"], context());

    expect(h.calls[0]).toMatchObject({ path: "/api/conversations", query: { instanceId: "acme", limit: "10" }, workspaceSlug: "ws-1" });
    expect(h.out.join("")).toContain("Refund request");

    const bad = harness([]);
    await expect(leaf(bad.command, ["conversations", "list"])(["acme", "--limit", "0"], context()))
      .rejects.toThrow(/--limit needs a positive integer/);
  });

  it("maps --from/--to onto the route's own window parameter names", async () => {
    const h = harness([response(conversations)]);

    await leaf(h.command, ["conversations", "list"])(["acme", "--from", "2026-09-03", "--to", "2026-09-04"], context());

    expect(h.calls[0]).toMatchObject({
      path: "/api/conversations",
      query: { instanceId: "acme", updatedSince: "2026-09-03", updatedUntil: "2026-09-04" },
    });
  });

  it("refuses a window combined with a search the engine would not window", async () => {
    const h = harness([]);

    await expect(
      leaf(h.command, ["conversations", "list"])(["acme", "--search", "refund", "--from", "2026-09-03"], context()),
    ).rejects.toThrow(/cannot combine --search with --from\/--to/);
    expect(h.calls).toHaveLength(0);
  });

  it("emits both source bodies unchanged as a composite JSON object", async () => {
    const detail = { conversation: conversations.conversations[0] };
    const messages = { messages: [{ id: "m1", role: "user", content: "hi", createdAt: "2026-07-20T10:00:00.000Z" }] };
    const h = harness([response(detail), response(messages)]);

    await leaf(h.command, ["conversations", "show"])(["acme", "conv-1"], context({ json: true }));

    expect(h.out.join("")).toBe(`{"conversation":${JSON.stringify(detail)},"messages":${JSON.stringify(messages)}}\n`);
  });

  it("renders the detail and its messages when not asked for JSON", async () => {
    const detail = { conversation: conversations.conversations[0] };
    const messages = { messages: [{ id: "m1", role: "user", content: "line one\nline two", createdAt: null }] };
    const h = harness([response(detail), response(messages)]);

    await leaf(h.command, ["conversations", "show"])(["acme", "conv-1"], context());

    const text = h.out.join("");
    expect(text).toContain("conversationId:");
    // A multi-line message must not break the table's column alignment.
    expect(text).toContain("line one line two");
  });

  it("names the tools a turn invoked, and marks a call left without a result", async () => {
    const detail = { conversation: conversations.conversations[0] };
    const messages = {
      messages: [
        {
          id: "m1",
          role: "assistant",
          content: "done",
          createdAt: null,
          steps: [
            {
              toolCalls: [
                { toolCallId: "c1", toolName: "search_orders", args: {} },
                { toolCallId: "c2", toolName: "issue_refund", args: {} },
              ],
              toolResults: [{ toolCallId: "c1", result: {} }],
            },
          ],
        },
        { id: "m2", role: "user", content: "hi", createdAt: null, steps: null },
      ],
    };
    const h = harness([response(detail), response(messages)]);

    await leaf(h.command, ["conversations", "show"])(["acme", "conv-1"], context());

    const text = h.out.join("");
    expect(text).toContain("TOOLS");
    expect(text).toContain("search_orders, issue_refund?");
  });
});

describe("agent messages", () => {
  const messages = {
    items: [{ id: "m1", conversationId: "conv-1", role: "user", content: "hello there", createdAt: "2026-07-20T10:00:00.000Z" }],
    total: 1,
    limit: 100,
    offset: 0,
  };

  it("requests the cross-conversation route for one agent", async () => {
    const h = harness([response(messages)]);

    await leaf(h.command, ["messages"])(["acme", "--role", "user", "--limit", "100"], context());

    expect(h.calls[0]).toMatchObject({
      path: "/api/messages",
      query: { instanceId: "acme", role: "user", limit: "100" },
      workspaceSlug: "ws-1",
    });
    expect(h.out.join("")).toContain("hello there");
    expect(h.err.join("")).toContain("1 of 1 messages");
  });

  it("passes the response body through unchanged with --json", async () => {
    const h = harness([response(messages)]);

    await leaf(h.command, ["messages"])(["acme"], context({ json: true }));

    expect(h.out.join("")).toBe(JSON.stringify(messages));
  });

  it("reports a capped total as a floor, not as the message count", async () => {
    const h = harness([response({ ...messages, total: 10001, totalIsCapped: true })]);

    await leaf(h.command, ["messages"])(["acme"], context());

    expect(h.err.join("")).toContain("1 of at least 10001 messages");
  });

  // Usage errors (a missing agent slug) surface as ConfigError, which the CLI's
  // top-level dispatcher maps to exit code 2 — this test file exercises actions
  // directly, below that mapping.
  it("without a slug is a usage error", async () => {
    const h = harness([]);

    await expect(leaf(h.command, ["messages"])([], context())).rejects.toThrow(ConfigError);
    expect(h.request).not.toHaveBeenCalled();
  });

  it("truncates table content to 80 characters and points the reader to --json", async () => {
    const tail = "TAIL-NOT-SHOWN-IN-TABLE";
    const long = {
      ...messages,
      items: [{ id: "m1", conversationId: "conv-1", role: "user", content: `${"A".repeat(80)}${tail}`, createdAt: "2026-07-20T10:00:00.000Z" }],
    };
    const h = harness([response(long)]);

    await leaf(h.command, ["messages"])(["acme"], context());

    const table = h.out.join("");
    // Pins the actual cutoff: the first 80 characters must survive, and the tail
    // — anything past the cutoff — must not, so a wrong-length regression fails.
    expect(table).toContain("A".repeat(80));
    expect(table).not.toContain(tail);
    // The disclosure that content is truncated must itself be tested, not just
    // the count next to it — otherwise the pointer to --json can be dropped
    // silently.
    expect(h.err.join("")).toContain("--json");
  });

  it("does not truncate content in the --json path", async () => {
    const tail = "TAIL-NOT-SHOWN-IN-TABLE";
    const long = {
      ...messages,
      items: [{ id: "m1", conversationId: "conv-1", role: "user", content: `${"A".repeat(80)}${tail}`, createdAt: "2026-07-20T10:00:00.000Z" }],
    };
    const h = harness([response(long)]);

    await leaf(h.command, ["messages"])(["acme"], context({ json: true }));

    expect(h.out.join("")).toContain(tail);
  });
});

describe("agent channels slack url", () => {
  it("prints the Request URL alone, so it pastes cleanly", async () => {
    const h = harness([response({ webhookUrl: "https://polyant.example/webhooks/slack/acme" })]);

    await leaf(h.command, ["channels", "slack", "url"])(["acme"], context());

    expect(h.calls[0].path).toBe("/api/instances/acme/channels/slack/webhook-url");
    expect(h.out.join("")).toBe("https://polyant.example/webhooks/slack/acme\n");
  });
});

describe("agent tools show, plugin tools", () => {
  it("names the plugin behind a namespaced tool", async () => {
    const h = harness([
      response({
        tools: [
          { name: "readFile", description: null, category: "dev", enabled: true, source: null },
          { name: "github:issue", description: null, category: "dev", enabled: false, source: null },
        ],
        notAssignedCount: 0,
        plugins: [{ namespace: "github", name: "polyant-github", version: "1.0.0" }],
      }),
    ]);

    await leaf(h.command, ["tools", "show"])(["acme"], context());

    const table = h.out.join("");
    expect(table).toMatch(/github:issue\s+no\s+dev\s+-\s+polyant-github@1\.0\.0/);
    expect(table).toMatch(/readFile\s+yes\s+dev\s+-\s+-/);
  });
});

async function* framesOf(frames: StreamEvent[]): AsyncGenerator<StreamEvent> {
  for (const frame of frames) yield frame;
}

describe("agent conversations show --follow", () => {
  const FRAMES: StreamEvent[] = [
    { data: JSON.stringify({ ts: "2026-10-01T10:00:00Z", instance: { slug: "acme" }, category: "inbound", status: "success", text: "web: ciao" }) },
    { event: "persisted", data: "{}" },
    { data: JSON.stringify({ ts: "2026-10-01T10:00:02Z", instance: { slug: "acme" }, category: "outbound", text: "reply" }) },
  ];
  const streamOf = (calls: RequestOptions[]) =>
    (async (_target: unknown, opts: RequestOptions): Promise<StreamResponse> => {
      calls.push(opts);
      return { status: 200, events: framesOf(FRAMES) };
    }) as unknown as AgentCommandDependencies["requestStream"];

  it("prints the transcript, then the live events up to --max", async () => {
    const streamCalls: RequestOptions[] = [];
    const h = harness([response({ conversation: { conversationId: "c-1" } }), response({ messages: [] })], {
      requestStream: streamOf(streamCalls),
    });

    await leaf(h.command, ["conversations", "show"])(["acme", "c-1", "--follow", "--max", "2"], context());

    // The route takes the agent SLUG in a parameter named instanceId.
    expect(streamCalls[0]).toMatchObject({
      path: "/api/activity-stream/conversation",
      query: { conversationId: "c-1", instanceId: "acme" },
    });
    const text = h.out.join("");
    expect(text).toContain("web: ciao");
    expect(text).toContain("persisted  a message or hook run was stored");
    expect(text).not.toContain("reply");
  });

  it("streams JSON Lines alone with --json, without the composite transcript", async () => {
    const streamCalls: RequestOptions[] = [];
    const h = harness([], { requestStream: streamOf(streamCalls) });

    await leaf(h.command, ["conversations", "show"])(["acme", "c-1", "--follow", "--max", "2"], context({ json: true }));

    expect(h.calls).toEqual([]);
    const lines = h.out.join("").trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[1])).toEqual({ event: "persisted" });
  });

  // Engine 1.3.6 ends the stream after 15 minutes; the follow reconnects and does
  // not repeat what the engine replays. `persisted` carries no id and is never replayed.
  it("reconnects when the stream ends before --max, without repeating replayed events", async () => {
    const streamCalls: RequestOptions[] = [];
    const first: StreamEvent[] = [{ data: JSON.stringify({ id: "e1", text: "one" }) }];
    const second: StreamEvent[] = [{ data: JSON.stringify({ id: "e1", text: "one" }) }, { event: "persisted", data: "{}" }];
    const requestStream = (async (_target: unknown, opts: RequestOptions): Promise<StreamResponse> => {
      streamCalls.push(opts);
      return { status: 200, events: framesOf(streamCalls.length === 1 ? first : second) };
    }) as unknown as AgentCommandDependencies["requestStream"];
    const h = harness([], { requestStream });

    await leaf(h.command, ["conversations", "show"])(["acme", "c-1", "--follow", "--max", "2"], context({ json: true }));

    expect(streamCalls).toHaveLength(2);
    expect(streamCalls[1]).toMatchObject({ path: "/api/activity-stream/conversation", query: { conversationId: "c-1", instanceId: "acme" } });
    expect(h.out.join("")).toBe(`${first[0].data}\n{"event":"persisted"}\n`);
    expect(h.err.join("")).toContain("the engine closed the conversation stream; reconnected");
  });

  it("refuses --max without --follow", async () => {
    const h = harness([]);

    await expect(leaf(h.command, ["conversations", "show"])(["acme", "c-1", "--max", "2"], context())).rejects.toThrow(
      /--max bounds --follow/,
    );
  });
});
