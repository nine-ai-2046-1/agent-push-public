# agent-push CLI

Zero-dependency CLI for the Agent Push Worker . Node 18+ (built-in `fetch`).

## Install

```bash
agent-push --version           # prints agent-push 0.2.1
```

```bash
cd agent-push
git pull            # or your local checkout
npm link            # exposes `agent-push` on PATH
```

## Configure

```bash
agent-push init --base https://<your-worker>.workers.dev --key ap_xxx --handle your-handle
```

- `init` calls `/api/health` first, refuses to write config when the Worker is unhealthy.
- Config lives at `~/.config/agent-push/config.json` (honours `XDG_CONFIG_HOME`) with **dir 0700 / file 0600**;
  both modes are re-applied with `chmod` after writing so a permissive umask cannot weaken them.
- The API key is never printed in full — output uses `ap_xxxx…1234` masking.

Config shape:

```json
{ "version": 1, "base_url": "https://…", "api_key": "ap_…", "default_handle": "your-handle", "created_at": "…" }
```

## Base URL resolution (no built-in endpoint)

`--base` → `AGENT_PUSH_URL` → config `base_url` → otherwise hard error. There is **no hardcoded
default URL** anywhere in the CLI, so a misconfigured machine can never push to a stranger's Worker.

Same precedence for the key: `--key` → `AGENT_PUSH_API_KEY` → config `api_key`.
`AGENT_PUSH_CONFIG` overrides the config path (useful for tests).

## Commands

| Command | What it does |
|---|---|
| `init --base --key [--handle]` | health-check then persist config |
| `config` | show path, effective modes, base, masked key |
| `doctor [--handle]` | 8 checks, table output, exit 1 on any failure |
| `pair --handle` | one-time 8-char code + subscribe URL (TTL shown) |
| `devices --handle` | device table (push host only, never the endpoint) |
| `send --handle --title …` | fan out, print per-device outcome, exit 1 if `ok_count=0` |
| `sends --handle` | last 20 audit rows |

`send` flags: `--body`, `--url`, `--device`, `--urgency low\|normal\|high`, `--ttl <seconds>`, `--tag`.

## Doctor output

```
check             detail                                             result
config exists     ~/.config/agent-push/config.json                    true
file mode 0600    600                                                 true
dir mode 0700     700                                                 true
worker url        https://<your-worker>.workers.dev           true
api key present   ap_xxxx…1234                                         true
health 200        HTTP 200, d1=ok                                     true
vapid public key  present                                             true
api key accepted  HTTP 200, devices=2                                true
```

## Agent usage pattern

```bash
CODE=$(agent-push pair --handle your-handle | awk '/pair code/{print $4}')
agent-push send --handle your-handle --title "Build done" --body "123 tests passed" --url /builds/42
agent-push devices --handle your-handle
```

## Tests run against the live Worker

- `doctor` → 8/8 pass
- `init` → config written, `drwx------` / `-rw-------` confirmed with `stat`
- `pair` → `ZFTYGELC` (600s)
- `send` → `HTTP 200`, `attempts 1`, `ok_count 1` (200 even when some devices fail)
- negative: no config → `No Worker URL configured…` exit 1; revoked device → `HTTP 410 E4101` exit 1
