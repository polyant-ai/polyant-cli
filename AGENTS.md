# polyant-cli for agents

`polyant-cli` is the management console for a Polyant platform: agents, their
prompts, tools, channels, hooks and secrets, plus observability, analytics and
organisation administration. It is built to be driven by a coding agent, not only
by a person.

Read this file before running it. Then discover the surface from the tool itself
rather than from this document:

```bash
polyant-cli --json
```

That prints the whole command tree, the global flags and the exit codes as JSON.
It is derived from the dispatcher, so it cannot describe a command that does not
exist or omit one that does — which is why it, not this file, is the source of
truth for what is available.

## The five rules that matter

**1. `--json` for anything you parse.** Response bodies pass through
byte-for-byte: large integers keep their precision, `1.0` stays `1.0`, key order
survives. Never parse the human tables — they are aligned for eyes and their
columns will change.

One field to read rather than assume: `monitor ai-logs`, `monitor traces` and
`agent messages` carry `totalIsCapped`. The engine counts over at most 10001
matching rows, so when that is `true` the `total` beside it is a **floor**, not
the number of matching rows. Narrow the window if you need the real figure. The
human output says "at least 10001" for the same reason.

**2. Exit codes carry the outcome.** Branch on them instead of matching on stderr:

| code | meaning |
|---|---|
| `0` | success |
| `1` | a difference or a failed assertion — the tool worked, the check did not |
| `2` | configuration, usage or authentication; any 4xx except 429 |
| `3` | remote failure: 5xx, 429, timeout, unreachable. **Retryable** |

Only `3` is worth retrying. A `2` will fail again identically.

**3. stdout is the answer, stderr is everything else.** Recaps, progress,
warnings and notes go to stderr. `agent chat` puts the reply on stdout and the
reasoning, tool calls and step markers on stderr, so `agent chat … | tee` captures
the answer alone.

**4. A write needs an explicit workspace; a read does not.** Pass `--org <slug>`
and `--workspace <slug>`, or select a context. A read without one falls back to
the organisation's default workspace and says so on stderr. Workspaces are
addressed by **slug**, never by id.

**5. Rehearse before writing.** Every mutation prints a recap and then requires
confirmation. In automation you have three options, in increasing order of
commitment:

```bash
polyant-cli --dry-run agent update acme --model gpt-4.1   # recap only, sends no writes
polyant-cli --yes     agent update acme --model gpt-4.1   # accept the recap
polyant-cli --yes --confirm acme agent delete acme        # destructive: name it twice
```

`--dry-run` is the cheap way to check you have the arguments right. Destructive
actions — `agent delete`, `channels remove`, `channels whatsapp rotate`,
`hooks remove`, `secrets unset`, `events rotate`, `mcp remove`, `memory remove`,
`memory clear`, `optouts opt-in`, `workspace delete`, `role delete`,
`member remove`, `workspace skills revoke`, `workspace plugins revoke`,
`dev token revoke`, `agent provider-roles unbind`, `agent connections delete`,
`org provider-roles unbind`, `org ambient-aws revoke`, `agent versions restore`, `agent versions publish` (and its deprecated alias `agent versions promote`), a `versioning set|unset` that puts unpublished drafts live, and any non-GET `api` DELETE — additionally require
`--confirm <name>` matching the thing being destroyed.

## Before the first command

Know which engine you face. The open-source engine serves the agent families and
basic monitoring; organisations, workspaces, roles, keys, governance, retention,
providers, `agent chat` and dev mode need Polyant Enterprise and answer `404`
against OSS. The README's "OSS and Enterprise" section lists every command.

The CLI needs a target and a management key. `polyant.yaml` declares the target
and the **name** of the environment variable holding the key; the value only ever
comes from the environment.

```bash
polyant-cli config doctor      # is the config valid, is the key variable set?
polyant-cli whoami             # does the instance answer, what may this key do?
```

If `doctor` reports a key variable as `unset — is it exported?`, that is the usual
failure: `VAR=value` without `export` is a shell variable a child process never
sees. There is no `--key` flag, deliberately: argv is visible in `ps` and lands in
shell history.

`whoami` exits `0` even against an unreachable instance, because reporting that is
its job. Use `monitor status` when you need a gate that fails.

## Where to start

| goal | command |
|---|---|
| bootstrap an organisation | `org create <slug> --name <name>` — creates its `general` workspace |
| what exists | `agent list`, `workspace list`, `org list`, `org tasks list` |
| one agent in detail | `agent show <slug>` — reports stored and effective provider/model separately |
| is it healthy | `agent checkup <slug> [--fail-on broken\|warning\|note]` for operational checks; `monitor status` for probes, the scheduler included |
| what happened | `monitor events --limit 50`, `agent logs <slug>` |
| why one turn took what it took | `agent conversations debug <slug> <conversationId> <messageId>` |
| review a phone call | `agent conversations recordings <slug> <conversationId>`, `agent conversations export-call <slug> <conversationId> <callSid>` (Enterprise) |
| watch it live | `monitor events --follow [--instance <slug>] [--max <n>]`, one conversation with `agent conversations show <slug> <id> --follow --max <n>` |
| cost and latency | `analytics overview`, `analytics agent <slug>`, `analytics org` |
| cap what an agent spends | `agent budget show <slug>`, `agent budget set <slug> --file -` (Enterprise) |
| answer phone calls | `agent channels voice status <slug>`, `agent channels voice settings show\|set <slug>` (Enterprise) |
| which models an agent may run | `agent providers <slug>`, `agent models` |
| which credential an agent runs on | `agent provider-roles show <slug>`, `agent provider-roles bind <slug> <role> <connectionId>` (Enterprise) |
| try an agent | `agent chat <slug> --message "…" [--expect "…"]` — needs the agent's Web channel on and, from engine 1.4.0, the agent active |
| what an agent knows | `agent knowledge list <slug>`, `agent skills show <slug>`, `agent memory list <slug>` |
| tools from elsewhere | `agent mcp show <slug>`, `agent mcp test <slug> --file -` |
| is it exposed to other agents | `agent a2a show <slug>` |
| who asked to be left alone | `agent optouts list <slug>` |
| what governs an agent | `agent governance show <slug>`, `governance policy list` |
| how long an agent's data is kept | `agent retention show <slug>` (a window per kind of data from engine 1.4.0), `agent retention set <slug> --file -` |
| move an agent between instances | `agent export <slug>` → `agent import --file - [--slug <new>]` (a slug in use answers `409`) |
| who may do what | `role list`, `workspace bindings`, `apikey list` |
| what a workspace may use | `workspace skills list <ws>`, `workspace plugins list <ws>`, every workspace at once with `org workspace-assignments` |
| run your local tools against a remote agent | `dev token issue <slug>` → `dev init` → `dev connect <slug> --watch` |
| install your own plugin builds in an Organization | `marketplace serve [<plugin-dir>...]`, exposed over HTTPS and added as an unsigned marketplace (Enterprise 1.4.0-ee) |
| anything not covered | `api <METHOD> <path>` |

`org tasks list` is all-or-nothing at the CLI output boundary, but its sequential
API reads are eventually consistent rather than a server-side snapshot.

`--follow` has no deadline: bound it with `--max <n>` or you will wait forever.
The engine ends a live stream after 15 minutes; the follow reconnects on its own
and notes it on stderr.
`dev connect` and `marketplace serve` never return at all — they hold a session
or a server open until interrupted, and exit `0` when you interrupt them.

`agent chat --expect <text>` exits `1` when the reply does not contain that text,
which makes a scenario check a one-liner.

## Secrets and payloads

Anything sensitive is read from a file or stdin, never from a flag:

```bash
printf %s "$TAVILY_KEY" | polyant-cli agent secrets set acme --key tavily_api_key --file - --yes
```

That holds for `agent secrets set`, `org secrets set`, `org connections
create|update`, `agent connections create|update`, `agent skills env set`, `channels set`, `mcp set|test`,
`memory add`, `hooks add|update`, `prompt set`, `dev connect --token-file` (whose
token otherwise comes from the environment) and `api --data`. Every structured
payload — a hook, a channel, a scheduled task, a retention policy, a governance
assignment, an import bundle — arrives the same way, as `--file <path|->`. The
two library uploads (`org knowledge add`, `workspace knowledge add`) are the
exception on the `-` half alone: they are multipart, a part carries a filename,
and stdin has none, so they take a real path and refuse `-` rather than inventing
a name. Recaps report a payload's **length and source**,
never its content. `secrets show` and `channels show` report key *names* and
whether they are configured — those routes never serve a stored value and neither
does the CLI. One exception, from engine 1.2.0: `agent export` carries the
values of settings a tool or hook declares non-sensitive (a bucket name, an
allowlist), and `agent import` writes them back. Credentials still travel as
names only, and the export names on stderr which keys carry a value.

The selected target serves interactive API documentation at `/api/docs` and the
raw OpenAPI contract at `/api/openapi.json`. Some request body schemas are not
yet published there; use the route documentation or engine source for those
payloads rather than inventing a body.

## The escape hatch

`api` forwards any request with the target and auth resolved:

```bash
polyant-cli api GET /api/instances
polyant-cli api PUT /api/instances/acme/secrets --data - --yes
```

Paths start with `/`, and not everything is under `/api`: `/health`, `/v1`,
`/memories`, `/a2a`, `/channels/http`, `/webhooks` and `/oauth` are top level. Both
directions are byte-for-byte, so it is the right tool for a route with no product
command yet — and the wrong one when a product command exists, because the
product command validates arguments locally and names what it is about to change.

## Two things not to do

**Do not treat a `2` as transient.** Retrying a usage or permission error just
repeats it. Read the message: it names the flag, the missing scope component, or
the permission.

**Do not confuse `--dry-run` with an engine dry run.** `--dry-run` is the CLI's:
it prints the recap and sends no writes. It may perform reads needed for an
accurate recap: `prompt set`, for example, reads current state before reporting
the change. `agent retention run --count-only` is the
engine's: it really calls the engine, which reports what it *would* delete. Only
the second one tells you anything about the data.

**Do not reach for `--yes` to get past a refusal you have not read.** A refusal on
a production target, or a missing `--confirm`, is the one place where the tool is
deliberately in your way. `--dry-run` first, read the recap, then commit.

Changing polyant-cli itself rather than driving it? Read `CONTRIBUTING.md` and
`CLAUDE.md` in the repository first.
