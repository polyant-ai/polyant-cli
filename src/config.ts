// SPDX-License-Identifier: Apache-2.0
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { parse, stringify } from "yaml";
import { ConfigError } from "./exit.js";

export const CONFIG_FILE = "polyant.yaml";

export interface TargetSpec {
  baseUrl: string;
  /** NAME of the environment variable holding the key — never the value. */
  keyEnv: string;
  /**
   * Where to find the key when `keyEnv` is unset: a macOS Keychain generic
   * password. Only the lookup coordinates live here, never the value.
   */
  keychain?: KeychainRef;
  prod?: boolean;
}

export interface KeychainRef {
  service: string;
  account: string;
}

/** A non-secret, named selection of target and management scope. */
export interface ContextSpec {
  target: string;
  org: string;
  workspace: string;
}

export interface WorkspaceConfig {
  default?: string;
  defaultContext?: string;
  targets: Record<string, TargetSpec>;
  contexts?: Record<string, ContextSpec>;
}

export interface ResolvedTarget {
  name: string;
  baseUrl: string;
  key: string;
  prod: boolean;
}

export interface ResolveOptions {
  config?: WorkspaceConfig;
  env: Record<string, string | undefined>;
  target?: string;
  url?: string;
  /** Injected by tests; defaults to the macOS `security` tool. */
  readKeychain?: (ref: KeychainRef) => string | undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Trailing slashes make `baseUrl + path` ambiguous, so they are dropped here once. */
function normaliseBaseUrl(value: string): string {
  return value.replace(/\/+$/, "");
}

/** A literal secret in a versioned file is the one mistake worth refusing outright. */
function rejectLiteralKey(location: string, raw: Record<string, unknown>): void {
  if (!("key" in raw)) return;
  throw new ConfigError(
    `${CONFIG_FILE}: ${location} declares "key". ${CONFIG_FILE} is versioned — ` +
      `use "keyEnv: <ENV_VAR_NAME>" and keep the value in .env.`,
  );
}

/**
 * Shared so a URL from a flag or an env var is validated exactly like one from
 * the config file. Skipping this for the flag path meant a malformed URL failed
 * as a network error — exit 3, which the contract defines as retryable, so an
 * agent would retry a permanently broken URL forever.
 */
function requireHttpUrl(context: string, value: unknown): string {
  if (typeof value !== "string" || !/^https?:\/\//.test(value)) {
    throw new ConfigError(
      `${context} must be a URL starting with http:// or https:// (got ${JSON.stringify(value)}).`,
    );
  }
  return normaliseBaseUrl(value);
}

function requireBaseUrl(name: string, value: unknown): string {
  return requireHttpUrl(`${CONFIG_FILE}: target "${name}" baseUrl`, value);
}

function requireKeyEnv(name: string, value: unknown): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new ConfigError(
      `${CONFIG_FILE}: target "${name}" needs "keyEnv", the NAME of the env var holding the key.`,
    );
  }
  return value;
}

function optionalProd(name: string, value: unknown): boolean | undefined {
  if (value !== undefined && typeof value !== "boolean") {
    throw new ConfigError(`${CONFIG_FILE}: target "${name}" has a non-boolean "prod".`);
  }
  return value;
}

/** Keychain items the CLI may read: only those created for it. */
export const KEYCHAIN_SERVICE_PREFIX = "polyant-cli";

function optionalKeychain(name: string, value: unknown): KeychainRef | undefined {
  if (value === undefined) return undefined;
  const valid = (field: unknown): field is string => typeof field === "string" && field.trim().length > 0;
  if (!isRecord(value) || !valid(value.service) || !valid(value.account)) {
    throw new ConfigError(
      `${CONFIG_FILE}: target "${name}" "keychain" needs non-empty strings "service" and "account".`,
    );
  }
  // The coordinates come from a versioned file: without this limit a cloned
  // repository could name any Keychain item, such as another tool's token, and
  // have it sent as the bearer key to a baseUrl of its choosing.
  if (!value.service.startsWith(KEYCHAIN_SERVICE_PREFIX)) {
    throw new ConfigError(
      `${CONFIG_FILE}: target "${name}" "keychain.service" must start with "${KEYCHAIN_SERVICE_PREFIX}" ` +
        `(got ${JSON.stringify(value.service)}); the CLI reads only its own Keychain items.`,
    );
  }
  return { service: value.service, account: value.account };
}

function validateTarget(name: string, raw: unknown): TargetSpec {
  if (!isRecord(raw)) throw new ConfigError(`${CONFIG_FILE}: target "${name}" must be a mapping.`);
  rejectLiteralKey(`target "${name}"`, raw);
  const prod = optionalProd(name, raw.prod);
  const keychain = optionalKeychain(name, raw.keychain);
  return {
    baseUrl: requireBaseUrl(name, raw.baseUrl),
    keyEnv: requireKeyEnv(name, raw.keyEnv),
    ...(keychain === undefined ? {} : { keychain }),
    ...(prod === undefined ? {} : { prod }),
  };
}

function requireContextString(name: string, field: "org" | "workspace", value: unknown): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new ConfigError(`${CONFIG_FILE}: context "${name}" needs a non-empty string "${field}".`);
  }
  return value;
}

function validateContext(name: string, raw: unknown, targets: Record<string, TargetSpec>): ContextSpec {
  if (!isRecord(raw)) throw new ConfigError(`${CONFIG_FILE}: context "${name}" must be a mapping.`);
  rejectLiteralKey(`context "${name}"`, raw);

  const target = raw.target;
  if (typeof target !== "string" || !Object.hasOwn(targets, target)) {
    throw new ConfigError(`${CONFIG_FILE}: context "${name}" references unknown target ${JSON.stringify(target)}.`);
  }

  return {
    target,
    org: requireContextString(name, "org", raw.org),
    workspace: requireContextString(name, "workspace", raw.workspace),
  };
}

export function parseWorkspaceConfig(text: string): WorkspaceConfig {
  let doc: unknown;
  try {
    doc = parse(text);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new ConfigError(`${CONFIG_FILE}: invalid YAML — ${reason}`);
  }

  if (!isRecord(doc)) throw new ConfigError(`${CONFIG_FILE}: expected a mapping at the top level.`);
  if (!isRecord(doc.targets) || Object.keys(doc.targets).length === 0) {
    throw new ConfigError(`${CONFIG_FILE}: expected a non-empty "targets" mapping.`);
  }

  const targets: Record<string, TargetSpec> = {};
  for (const [name, raw] of Object.entries(doc.targets)) targets[name] = validateTarget(name, raw);

  const fallback = doc.default;
  if (fallback !== undefined && (typeof fallback !== "string" || !(fallback in targets))) {
    throw new ConfigError(
      `${CONFIG_FILE}: "default" must name one of: ${Object.keys(targets).join(", ")}.`,
    );
  }

  let contexts: Record<string, ContextSpec> | undefined;
  if (doc.contexts !== undefined) {
    if (!isRecord(doc.contexts)) throw new ConfigError(`${CONFIG_FILE}: "contexts" must be a mapping.`);
    contexts = {};
    for (const [name, raw] of Object.entries(doc.contexts)) contexts[name] = validateContext(name, raw, targets);
  }

  const defaultContext = doc.defaultContext;
  if (
    defaultContext !== undefined &&
    (typeof defaultContext !== "string" || contexts === undefined || !Object.hasOwn(contexts, defaultContext))
  ) {
    throw new ConfigError(`${CONFIG_FILE}: "defaultContext" must name a declared context.`);
  }

  return {
    ...(fallback === undefined ? {} : { default: fallback }),
    ...(defaultContext === undefined ? {} : { defaultContext }),
    targets,
    ...(contexts === undefined ? {} : { contexts }),
  };
}

/** Serializes only the validated, non-secret local configuration schema. */
export function serializeWorkspaceConfig(config: WorkspaceConfig): string {
  return stringify(config);
}

/** Absent file is not an error: the CLI then runs on POLYANT_URL + POLYANT_KEY alone. */
export async function loadWorkspaceConfig(path: string = CONFIG_FILE): Promise<WorkspaceConfig | undefined> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    // Only "not there" means "no workspace". A file that exists but cannot be
    // read (EACCES, EISDIR) must not masquerade as an absent one, or the user
    // is told to create a file they already have.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    const reason = error instanceof Error ? error.message : String(error);
    throw new ConfigError(`Cannot read ${path} — ${reason}`);
  }
  return parseWorkspaceConfig(text);
}

function onlyTargetName(config: WorkspaceConfig): string {
  const names = Object.keys(config.targets);
  if (names.length === 1) return names[0];
  throw new ConfigError(
    `No target selected and no "default" in ${CONFIG_FILE}. ` +
      `Pass --target <name> or set POLYANT_TARGET. Declared: ${names.join(", ")}.`,
  );
}

function resolveFromEnvOnly(opts: ResolveOptions): ResolvedTarget {
  const hint = `Create ${CONFIG_FILE}, or set POLYANT_URL and POLYANT_KEY.`;

  // Silently dropping an explicit --target is the worst failure this module
  // could have: the user names one instance and the CLI writes to another.
  // POLYANT_TARGET is treated leniently by contrast — a shell may export it
  // for a different workspace — but a flag is unambiguous intent.
  if (opts.target !== undefined) {
    throw new ConfigError(
      `--target "${opts.target}" needs a ${CONFIG_FILE} declaring that target, and none was found. ${hint}`,
    );
  }

  const url = opts.url ?? opts.env.POLYANT_URL;
  const key = opts.env.POLYANT_KEY;
  if (!url) throw new ConfigError(`No ${CONFIG_FILE} found and POLYANT_URL is unset. ${hint}`);
  if (!key) throw new ConfigError(`No ${CONFIG_FILE} found and POLYANT_KEY is unset. ${hint}`);
  return {
    name: "env",
    baseUrl: requireHttpUrl(opts.url === undefined ? "POLYANT_URL" : "--url", url),
    key,
    prod: false,
  };
}

/**
 * Reads a generic password through `/usr/bin/security`, a fixed system binary:
 * a Keychain item granted "Always Allow" to it is then read without a prompt by
 * every new process, whatever Node version runs the CLI. The coordinates come
 * from the versioned config, so they are passed as argv, never through a shell.
 * A missing item (exit 44) is undefined; any other failure is reported.
 */
export function readMacKeychain(ref: KeychainRef): string | undefined {
  if (process.platform !== "darwin") {
    throw new ConfigError(`"keychain" in ${CONFIG_FILE} reads the macOS Keychain, which is not available on ${process.platform}.`);
  }
  try {
    const out = execFileSync(
      "/usr/bin/security",
      ["find-generic-password", "-s", ref.service, "-a", ref.account, "-w"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
    return out.replace(/\r?\n$/, "");
  } catch (error) {
    if ((error as { status?: number }).status === 44) return undefined;
    const stderr = String((error as { stderr?: unknown }).stderr ?? "").trim();
    throw new ConfigError(
      `Cannot read the Keychain item service "${ref.service}" account "${ref.account}"` +
        (stderr ? ` — ${stderr}` : "."),
    );
  }
}

function keychainHint(ref: KeychainRef): string {
  return (
    ` Neither is the Keychain item service "${ref.service}" account "${ref.account}" present;` +
    ` store it with: security add-generic-password -s ${ref.service} -a ${ref.account} -w`
  );
}

export function resolveTarget(opts: ResolveOptions): ResolvedTarget {
  const { config, env } = opts;
  if (!config) return resolveFromEnvOnly(opts);

  const name = opts.target ?? env.POLYANT_TARGET ?? config.default ?? onlyTargetName(config);
  const spec = config.targets[name];
  if (!spec) {
    throw new ConfigError(
      `Unknown target "${name}". Declared: ${Object.keys(config.targets).join(", ")}.`,
    );
  }

  // The environment wins, so CI and a one-off export keep working unchanged.
  const fromEnv = env[spec.keyEnv];
  const key = fromEnv || (spec.keychain ? (opts.readKeychain ?? readMacKeychain)(spec.keychain) : undefined);
  if (!key) {
    // Naming the discarded POLYANT_URL here is the point: an operator who
    // exported it is trying to retarget, and the bare key error sends them
    // looking at the key instead of at the override that never applied.
    throw new ConfigError(
      `Target "${name}" reads its key from $${spec.keyEnv}, which is unset or empty.` +
        (spec.keychain ? keychainHint(spec.keychain) : "") +
        (env.POLYANT_URL === undefined
          ? ""
          : ` POLYANT_URL is set, and ${CONFIG_FILE} takes precedence over it — ` +
            `it applies only when no ${CONFIG_FILE} is found. Pass --url ${env.POLYANT_URL} to retarget this invocation.`),
    );
  }

  return {
    name,
    // POLYANT_URL is deliberately NOT consulted here. It exists for the
    // no-config case. Letting a stray export retarget a *named* target would
    // keep that target's key and its `prod` flag while pointing somewhere else,
    // so a write reaching a production host could be labelled `prod: false`.
    // An explicit `--url` is per-invocation intent, so it is honoured.
    baseUrl: opts.url === undefined ? spec.baseUrl : requireHttpUrl("--url", opts.url),
    key,
    prod: spec.prod === true,
  };
}
