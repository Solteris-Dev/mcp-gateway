# mcp-gateway

A gateway that lets AI apps (Claude, ChatGPT, scripts, other machines) use selected MCP servers on your own computer, without opening the computer to the internet in general.

This is a fork of [kyle-nahrgang/mcp-gateway](https://github.com/kyle-nahrgang/mcp-gateway), which does the hard part. The fork adds:

- **Sign-in without Google.** Leave `google` out of the config, and an app that connects with OAuth gets an approval page that asks for your *owner key*.
- **Device tokens** for anything that can send an `Authorization: Bearer` header. Each opens one MCP, expires, and can be revoked on its own.
- **ChatGPT's callback** is allowed by default next to Claude's.
- **An optional LM Studio MCP**, so other agents can hand questions to your local models. It is a separate program and off unless you start it.

## Quick start (no Google account)

```sh
npm ci && npm run build && npm test
mkdir -p -m 700 ~/.config/mcp-gateway ~/.local/share/mcp-gateway
cp config.owner.example.json ~/.config/mcp-gateway/config.json   # edit the paths
export GATEWAY_CONFIG=~/.config/mcp-gateway/config.json
npm run -s access -- owner-key                     # for apps that sign in with OAuth
npm run -s access -- token add phone lmstudio      # for apps that take a token
npm run -s access -- token list
npm run -s access -- token revoke phone
npm run -s access -- app list                      # apps signed in with OAuth
npm run -s access -- app revoke <id>
```

Both secrets are shown once and stored only as hashes. `deploy/mcp-gateway.service` and `deploy/lmstudio-mcp.service` run the two parts; both listen on loopback only until you put a tunnel in front (step 5 below).

Device tokens keep working when `publicUrl` changes; OAuth sign-ins do not. An app that signed in with OAuth stays signed in for as long as it keeps renewing, also after you make a new owner key; `app revoke` ends it. Removing an MCP ends its tokens for good: at once for a manifest, at the next start for an entry in `config.json`. (If a manifest can't be read at start, nothing is dropped until a start where all of them can.)

## Hardening

Before going online, this fork was checked against the published advisories of mcphub, docker/mcp-gateway, mcp-proxy, FastMCP, ContextForge and the MCP TypeScript SDK, plus issue titles, open and closed, from related gateways (2026-12-25). That added:

- Requests are forwarded as the gateway parsed them, so a doubled key can't show the tool policy one name and the MCP another. Keys the protocol doesn't define are left out, because some MCPs read `Name` as `name`.
- With `tools` rules, hidden tools are taken out of every reply and stream event, whatever it answers. Each is held in memory to do that, up to 16 MB. Without rules, replies pass straight through.
- An MCP that answers with a redirect is refused, so its `headers` go nowhere else.
- Revoking a token ends its open streams within seconds. Expiry also closes streams.
- Disconnecting an app ends its access and refresh tokens together. A refresh token used twice ends the sign-in, with ten seconds of grace for apps that double-send.
- Unapproved registrations and sign-ins are capped, and five wrong owner keys end a request.

If an app says it can't register, look for `register_refused` in `audit.log`: it shows the callback addresses the app wanted. Add them to `allowedRedirectUris` in full (that list replaces the default one, so keep the entries you need from it). Gemini sends several under `oauth-redirect.googleusercontent.com`; don't use a `*` there, because other people's Google apps share that host.

Both sign-in modes ask for approval of the client, callback and MCP address. Google mode needs a short-lived browser cookie for the return trip. The gateway supports the `mcp` scope. Before publishing, set `publicUrl` to the canonical HTTPS origin of the tunnel without a trailing slash. Keep the listener on loopback behind exactly one HTTP proxy.

Then two reviews of the code itself, by other AI agents (GPT and Claude), found and fixed more; `test/findings.test.ts` has a test for each finding of the second. No person has audited it.

Gateway audit entries rotate at 8 MiB with one previous file (`audit.log.1`). Long names in them are cut short, and a request may hold at most 20 messages, so a call can't hide behind padding. Someone with a working token can still push old entries out over hours. Per source address (for IPv6, per /56 block), the gateway allows 60 requests a minute across approval, callback and credential forms, and 600 a minute across other routes. The SDK's endpoint limits and the 240 requests per minute per account per MCP also apply. Shared addresses share the source limits.

Known limits: `tools` rules cover tools, not an MCP's resources or prompts. The gateway can't tell a wise tool call from a foolish one; that is still up to whoever reads the approval.

## The LM Studio MCP (optional)

The gateway neither starts nor needs it. To turn it on, install `deploy/lmstudio-mcp.service` and list it under `upstreams`, as `config.owner.example.json` does; to do without, skip both.

Needs LM Studio 0.4.0 or newer with its local server on. Five tools: `list_models`, `ask_model`, `get_answer`, `stop_answer`, `unload_model`.

- **Slow answers are fine.** After 45 seconds `ask_model` returns an id, and `get_answer` picks the answer up later, even from a new connection.
- **It shares the GPU politely.** One question at a time. It never unloads a model you loaded on its own initiative, swaps only its own, and unloads those after 10 idle minutes.
- **Freeing the GPU is one request away.** Any connected app may call `unload_model` on any model, yours included. Hide it with the gateway's `tools.deny` if you would rather not.
- **Long answers can stay on your computer (off by default).** See below.
- **It stays in its lane.** The models get only the prompt: no files and none of the MCP servers set up in LM Studio.

### Asking not to be interrupted

A program that uses a local model can ask for it to stay loaded, much as `systemd-inhibit` does for sleep. Wrap the command:

```sh
npm run -s hold -- --model qwen3-4b --why "live captions" -- ./captions.sh
```

or, from any language, keep one request open for as long as you need the model:

```sh
curl -N http://127.0.0.1:8096/hold --json '{"who":"captions","why":"live talk","model":"qwen3-4b"}'
```

The hold ends when the connection does, so a crash can't leave one behind. Leave `model` out to cover whatever is loaded. A model that isn't loaded yet gets its room kept free.

An ordinary hold is a request: `unload_model` reports who is holding the model and why, and unloads it anyway if called again with `force`. For work that must not be cut off, add `--firm` (or `"firm":true`), and no agent can unload the model until the program ends. You still can, by closing the program or in LM Studio. Agents can't place holds; only programs on this computer can. Only this server knows about holds: LM Studio's own app, `lms unload` and other programs don't look at them. Questions may still be sent to a held model, which can slow it down.

### Saved answers

Set `LMSTUDIO_SAVE_DIR` to a folder, and `ask_model` gains `save_as`: the answer is written there, and the app gets only the file's name, size and first words. Apps then work on it in place:

- `ask_model` with `files`: a local model reads saved answers, to summarize or compare them.
- `find_answers`: list them, or search their text. Returns short excerpts.
- `read_answer`: load one part.
- `keep_answer`: move one to the `kept` folder.

**Every connected app can find and read every saved answer**, so one can carry on where another stopped. They are named by title rather than by a code, so an app's permission prompt shows what is being read; but these are read-only tools, which many apps run without asking unless you tell them to. To take a file out of reach, move it out of the folder. Files with other names are never touched.

A saved answer is deleted 30 days after it was last changed, unless it is in `kept`. `LMSTUDIO_SAVE_DAYS` changes that; 0 turns it off.

### Stopping everything

Revoking a token doesn't stop questions it already asked. To end every question, waiting or running, whoever asked:

```sh
curl http://127.0.0.1:8096/stop --json '{}'
```

This works only on this computer; the gateway doesn't pass it on.

Answers live in memory for 2 hours and are lost on restart. LM Studio itself also keeps the conversation, so follow-ups work.

Settings, from the environment: `PORT` (8096), `LMSTUDIO_URL`, `LMSTUDIO_API_KEY` (if LM Studio requires a token), `LMSTUDIO_MAX_GB` (26: total model file size it may load up to), `LMSTUDIO_CONTEXT` (16384), `LMSTUDIO_IDLE_MINUTES` (10), `LMSTUDIO_SAVE_DAYS` (30), `LMSTUDIO_SAVE_DIR` (unset: no saving; under systemd the folder also needs a `ReadWritePaths` line, see the unit file).

---

The rest is the original README, written for the author's own host. `google` and `allowedEmails` are now optional, and the callback list is longer; everything else applies.

An OAuth gateway that lets claude.ai (web, phone, desktop) use selected MCP servers running on node1, without opening node1 to the internet in general.

```
claude.ai ──https──▶ Tailscale Funnel ──▶ mcp-gateway :8092 ──▶ 127.0.0.1:<port>/mcp  (one entry per upstream)
```

Only the gateway is published. Each upstream is named in `config.json`, gets its own connector URL (`https://HOST/<name>/mcp`) and its own tool policy. Nothing else on node1 is reachable, and the upstream's own HTTP API (for the life timeline: the viewer and the confirm/accept endpoints) is never exposed.

## What it does

- **OAuth authorization server** for Claude's connector flow (MCP authorization spec, 2025-11): protected-resource and authorization-server metadata, dynamic client registration, authorization code with S256 PKCE, refresh tokens that rotate. Built on the MCP TypeScript SDK's auth handlers.
- **Login with Google**, restricted to `allowedEmails`. No other account gets a token.
- **Registration is locked** to Claude's callback, `https://claude.ai/api/mcp/auth_callback` (override with `allowedRedirectUris`).
- **Tokens are bound to one upstream** (RFC 8707 `resource`): a token for `/anylist/mcp` is useless on `/life-timeline/mcp`. Tokens and codes are stored hashed in SQLite.
- **Tool policy per upstream** (`allow` / `deny`, trailing `*` matches a prefix): hidden tools are removed from `tools/list` (JSON or SSE replies) and refused on `tools/call`, including inside batches. A refused call never reaches the upstream.
- **Credentials never cross over**: Claude's bearer token is not forwarded; the gateway can add its own headers per upstream (`headers`).
- **Audit log** (`audit.log` in `dataDir`): one JSON line per call with the upstream, account and tool names. Never arguments or results.
- **Config refuses** upstreams that aren't loopback or tailnet addresses, so it can't be turned into an open proxy. Rate limit: 240 calls a minute per account, plus the SDK's limits on the OAuth endpoints.

## Credentials entered at connect time

An upstream can ask for its own credentials (see `anylist` in `config.example.json`). After Google sign-in the gateway shows a form; the values never go through claude.ai or Anthropic. They are stored AES-256-GCM encrypted (key in `secret.key` in the data directory, mode 600), tied to that connector's tokens, sent to the upstream only on loopback in `x-upstream-credentials`, never logged, and deleted when the connector is disconnected (token revocation) or if the tokens expire. `deploy/anylist-http.mjs` is an example upstream that builds a per-user AnyList client from that header (`ANYLIST_MCP_DIR` points at a checkout of the AnyList MCP project). For a single user, it can instead read the login from a local file (`ANYLIST_CREDENTIALS_FILE`, mode 600); then leave `credentials` off that upstream.

## Set up

1. Google Cloud console → APIs & Services → Credentials → Create OAuth client ID, type **Web application**. Authorized redirect URI: `https://HOST/google/callback`. Consent screen: external, in "testing" mode with your own account as the only test user. Scopes: `openid`, `email`.
2. `cp config.example.json ~/.config/mcp-gateway/config.json`, fill in the client ID and secret and `allowedEmails`, then `chmod 600` it. It holds the Google secret and stays out of git.
3. `npm ci && npm run build && npm test`
4. `mkdir -p ~/.local/share/mcp-gateway && cp deploy/mcp-gateway.service ~/.config/systemd/user/ && systemctl --user enable --now mcp-gateway`
5. Publish **only after the tests pass and the config is in place**: `sudo tailscale funnel --bg --https=443 http://127.0.0.1:8092`. Check with `tailscale funnel status`. Turn off with `sudo tailscale funnel --https=443 off`.
6. claude.ai → Settings → Connectors → Add custom connector → `https://HOST/life-timeline/mcp`. Sign in with Google once.

Add another MCP with `mcpctl add` (below), or drop a manifest in `upstreams.d/`, then add its URL as a new connector. No restart. Never put a shell or filesystem MCP behind it.

## Upstream manifests (`upstreams.d/`)

One file per upstream, `upstreams.d/<name>.json`, in the directory named by `upstreamsDir` in config.json (default: `upstreams.d` next to config.json). The file name is the upstream name (lowercase letters, digits, dashes) and the connector URL is `https://HOST/<name>/mcp`. Manifests hold no secrets; `headers` values are the only sensitive thing they can carry, so keep the directory private (mode 700).

```json
{
  "title": "Books",
  "url": "http://127.0.0.1:8094/mcp",
  "tools": { "allow": ["search", "get_*"], "deny": ["delete_*"] },
  "headers": { "x-upstream-key": "..." },
  "credentials": { "title": "Connect Books", "fields": [{ "name": "username", "label": "Email" }, { "name": "password", "label": "Password", "secret": true }] }
}
```

- `url` (required): loopback or tailnet only, http or https; anything else is refused. Of the `*.ts.net` names only your own tailnet's count. It is taken from `publicUrl`; with your own domain there, set `"tailnet": "your-tailnet.ts.net"` in config.json.
- `title`, `tools` (`allow` / `deny`, same rules as above), `headers`, `credentials`: exactly as in the `upstreams` block of config.json.
- `name` (optional): if present it must equal the file name.
- Written and read by `mcpctl add`, type-checked and otherwise ignored by the gateway: `source`, `run`, `port`, `envFile`, `unit`, `http`, `install`, `autoOk`.
- `snapshot`, `approved` and `tools.strict`: tool review state, see [Managing tools](#managing-tools-mcpctl).
- Unknown fields are an error, so a typo such as `tool` can never silently drop a policy.

The gateway watches the directory and reloads on its own (a short delay, no restart). Adding a file publishes the connector; editing it changes the policy for existing sign-ins at once; deleting it removes the connector and deletes every token, refresh token and stored credential bound to it, even if the same name is added again later. Other connectors' sessions and tokens are never touched. A file that fails validation is logged with its name and the reason and ignored: the last good version stays in force (a file that was never valid adds nothing). Reloads are recorded in the audit log by upstream name only.

The `upstreams` block in config.json keeps working. If a manifest and a config.json entry share a name, the manifest wins and the gateway logs it; deleting the manifest brings the config.json entry back.

## Adding and removing upstreams (`mcpctl add`)

```
mcpctl add books --git https://github.com/example/books-mcp --run "node src/server.js" --env-key BOOKS_TOKEN
mcpctl add web --npm some-mcp@1 --run "some-mcp --port {port}" --http
mcpctl list
mcpctl remove books                    # keeps the env file; --delete-env removes it
```

`add` installs into `~/mcp/<name>` (git: clone, then `npm ci` or `npm install`; npm: `npm install --prefix`), creates `~/.config/<name>/env` (mode 600) if it is missing, picks a free loopback port from 8101 that no manifest or config.json entry claims, writes a user unit `mcp-up-<name>.service` (see Sandboxing) and the manifest, starts the unit, waits for `initialize`, and prints the connector URL. **The new upstream has `tools.allow: []`: nothing is visible until `mcpctl allow`.**

- **Installing runs third-party code** (install scripts and the server) as your user. Only add what you trust. The install itself is not sandboxed.
- **Sandboxing is not guaranteed.** The units ask for `ProtectSystem=strict` and `ProtectHome=read-only`, but systemd skips these in user units on some systems, without an error (Ubuntu 23.10 and later restrict unprivileged user namespaces). There the server can read and change anything your user can, including this gateway's config and tokens. `mcpctl doctor` warns when a unit has no sandbox.
- The git URL or package and the `--run` command come only from your command line, never from the downloaded files. Nothing goes through a shell. Never put a secret in `--run`, `--install` or the URL: use the env file.
- A stdio server (the default) runs behind the runner. With `--http` the command serves streamable HTTP itself: it gets `PORT`, `HOST=127.0.0.1` and the env file, `{port}` in `--run` is replaced, and `--path` changes the URL path from `/mcp`. A server found listening beyond loopback on its port is stopped.
- `--install "<cmd>"` (repeatable) replaces the default dependency step for git, and runs after it for npm.
- Running `add` again for the same name updates it (flags you leave out are kept), restarts it and prints the tool diff. Port, tool policy and env file stay. `add` does not roll back; use `update` for new versions.
- `--claude` also registers the loopback URL with Claude Code on this host (`claude mcp add -s user`). Local use is not filtered by the gateway's policy.
- `remove` deletes the manifest (the gateway unpublishes it and its sign-ins are revoked), the unit and `~/mcp/<name>`. It only touches what `add` created.
- `--dry-run` on `add` and `remove` prints the plan and changes nothing.
- A gateway older than this rejects manifests that use `http`, `install` or `autoOk`: update and restart it first.
- Directories and programs can be redirected with `MCPCTL_APPS_DIR`, `MCPCTL_UNIT_DIR`, `MCPCTL_ENV_DIR`, `MCPCTL_PORTS` (`from-to`), `MCPCTL_SYSTEMCTL`, `MCPCTL_NPM`, `MCPCTL_CLAUDE`, `MCPCTL_TAILSCALE`, `MCPCTL_GATEWAY_UNIT`.

## Admin pages (optional)

A small web UI to list, add, configure and remove upstreams, and to enter their keys. Values are write-only: the pages show which keys are set, never what they hold.

It is a separate process (`deploy/mcp-admin.service`) that listens on loopback and has no login of its own. Publish it to your tailnet only, which also tells it who is asking:

```
sudo tailscale serve --bg --https=8445 http://127.0.0.1:8095
```

Put `admin.json` next to config.json: `{ "origin": "https://your-host.your-tailnet.ts.net:8445", "users": ["your-tailscale-login"] }`. **Never put it on Funnel**: whoever reaches these pages can install code on the host. It refuses requests that Funnel forwards, requires one of the listed logins, and checks Host, Origin and a form token. A process already running on the host can imitate Tailscale's headers, so this does not protect against local users or against the upstreams themselves.

## Updating (`mcpctl update`)

```
mcpctl outdated                        # installed version against the remote or registry; changes nothing
mcpctl update books                    # or --all; --dry-run prints the plan
mcpctl rollback books                  # back to the version before the last update
mcpctl update books --auto-ok          # let unattended runs update it
mcpctl update --all --auto             # for a timer: only --auto-ok ones, only if the tool list stays the same
```

- Only upstreams that `add` installed are changed. Entries in config.json and hand-written manifests are reported as unmanaged and left alone.
- **Updating runs third-party code** as your user. The source and the `--run` and `--install` commands come from the manifest, never from the new files (npm's own install scripts do run). Git submodules follow the URLs the repository records, over https or ssh only (local paths only when the repository is local).
- A clone with local changes (anything but `node_modules`) or another remote is refused.
- `update` records the old version, checks out (git) or installs (npm) the new one, installs dependencies, restarts only that upstream's unit, and waits for `initialize` and `tools/list` on loopback. If any step fails, the old version is checked out, reinstalled and restarted. It then prints the commit subjects and the tool diff.
- New tools stay hidden: `update` never changes the allow list. (An allow pattern such as `get_*` does match new tools; `update` warns when that happens.)
- It updates in place, so a stdio server's new sessions can use the new files before the health check. With `--auto`, a version that changes the tool list is tried and then taken out again ("HELD"); it was live during the check. Unattended runs do not retry a version that was held, failed or rolled back.
- If the old version cannot be restored (for example the network is down), fix the cause and run `mcpctl rollback <name>`.
- An upstream that takes per-user credentials cannot be health checked and is refused.

## Finding what is broken (`mcpctl doctor`)

`mcpctl doctor [<name>|gateway]` prints one line per check (`OK`, `INFO`, `WARN`, `FAIL` with a fix hint) and exits 1 if anything failed. It changes nothing. It checks the gateway unit, its port and sign-in metadata, and that Funnel publishes only 443 to the gateway; for each upstream the unit, `initialize` and `tools/list`, loopback binding, whether the unit really got a file system sandbox, the env file (mode 600, no empty values), tool drift, the gateway route (401 plus metadata) and the time of the last call. It prints no secrets, env values, upstream error bodies, host names or tool arguments.

## Managing tools (`mcpctl`)

`mcpctl` is a command line tool on the gateway host. It serves nothing: no HTTP endpoint, no MCP tool. It finds the manifest directory through the same config as the gateway (`GATEWAY_CONFIG`, default `~/.config/mcp-gateway/config.json`). After `npm ci && npm run build`, run `node dist/src/mcpctl.js` (or `npm link` to get `mcpctl`).

```
mcpctl tools books                     # allowed or HIDDEN, description, hints, and what changed
mcpctl allow books search 'get_*'      # make visible and mark reviewed
mcpctl allow books --allow-readonly    # every tool the upstream marks readOnlyHint (printed for you to check)
mcpctl deny books delete_book          # hide and block; works while the upstream is down
mcpctl allow books --strict            # also hide anything unreviewed or changed (--no-strict undoes it)
```

- The manifest keeps `snapshot` (tool name to a hash of its title, description, schemas and hints, as last listed) and `approved` (the hash at the time you allowed it). `tools` and `allow` ask the upstream directly and refresh the snapshot, reporting added, removed and changed tools. `tools --no-save` writes nothing.
- With an allow list, a new tool stays hidden until allowed. Without one, every tool not denied is visible (`tools` warns). A prefix such as `get_*` also covers future tools that match it.
- A tool that changed after you allowed it is flagged for review but keeps working. With `tools.strict`, it is hidden until you `allow` it again, and so is any tool never reviewed through `mcpctl`.
- The gateway compares stored hashes; it does not hash live `tools/list` replies. Strict mode therefore notices a change when the snapshot is next refreshed, so run `mcpctl tools <name>` after updating an upstream.
- Only manifests are edited (atomically, keeping the file mode). Upstreams inline in config.json can be listed, not changed.
- `mcpctl` does not have per-user credentials, so an upstream that needs them to list its tools cannot be inspected.
- A gateway older than `mcpctl` rejects manifests with these fields and keeps the last good version: update and restart the gateway first.

## Running a stdio-only MCP (`runner`)

Many MCP servers only speak stdio. The runner spawns one and serves it as streamable HTTP on `127.0.0.1`, so it can sit behind the gateway with no hand-written wrapper:

```
node dist/src/runner-cli.js --port 8101 --env-file ~/.config/books/env -- node /path/to/server.js
```

Then point a manifest at it (`"url": "http://127.0.0.1:8101/mcp"`). Options: `--cwd DIR`, `--idle-minutes N` (default 30), `--max-sessions N` (default 8).

- Binds to loopback only and rejects requests whose `Host` header is not loopback.
- One child process per MCP session: the child starts on `initialize` and stops on session end (DELETE), idle timeout, or runner shutdown, so per-user state in a server (a logged-in client, a cache) is never shared between sessions. Beyond the session cap new sessions get 503.
- The child gets a minimal default environment plus the `KEY=VALUE` lines of the env file, which is read again for each new session (rotate a login without restarting the runner). The path is the only thing configured; values never appear in manifests, logs or the command line. Keep the file mode 600 (the runner warns otherwise).
- `GET /healthz` answers without starting a child.
- Library use: `startRunner({ command, args, port, envFile })` from `src/runner.ts`.

## Tests

`npm test` runs the whole flow against a fake Google and a fake upstream: discovery, locked registration, PKCE, single-use codes, rotation, audience binding, allowlist refusal, tool filtering (JSON and SSE), batch refusal, manifest add / edit / remove / invalid / name clash / loopback guard with live reload, and that no Claude credential or tool argument leaks upstream or into the log.

Requires Node 22.13+ (`node:sqlite`).
