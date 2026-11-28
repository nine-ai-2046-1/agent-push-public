#!/usr/bin/env node
/**
 * agent-push CLI 
 *
 * Zero built-in endpoint: the Worker base URL must come from --base, env
 * AGENT_PUSH_URL, or ~/.config/agent-push/config.json. There is no default.
 *
 *   agent-push init --base https://<worker>.workers.dev --key ap_xxx [--handle your-handle]
 *   agent-push config
 *   agent-push doctor
 *   agent-push pair --handle your-handle
 *   agent-push devices --handle your-handle
 *   agent-push send --handle your-handle --title "Build done" --body "123 tests" [--url /]
 *   agent-push sends --handle your-handle
 *
 * Config file: XDG config dir, mode 0700 / 0600.
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const VERSION = JSON.parse(readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8")).version;

const CONFIG_PATH =
  process.env.AGENT_PUSH_CONFIG ??
  join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "agent-push", "config.json");

const FLAGS_WITH_VALUE = new Set([
  "base",
  "key",
  "handle",
  "title",
  "body",
  "url",
  "device",
  "urgency",
  "ttl",
  "tag",
  "name",
]);

function parseArgs(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const [rawName, inlineValue] = arg.slice(2).split("=");
      if (inlineValue !== undefined) {
        flags[rawName] = inlineValue;
      } else if (FLAGS_WITH_VALUE.has(rawName)) {
        flags[rawName] = argv[++i];
      } else {
        flags[rawName] = true;
      }
    } else {
      positional.push(arg);
    }
  }
  return { flags, positional };
}

const mask = (secret, visible = 6) =>
  !secret ? "(none)" : secret.length <= visible + 4 ? "***" : `${secret.slice(0, visible)}…${secret.slice(-4)}`;

function readConfig() {
  if (!existsSync(CONFIG_PATH)) return null;
  try {
    return JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
  } catch (error) {
    throw new Error(`Config at ${CONFIG_PATH} is not valid JSON: ${error.message}`);
  }
}

function writeConfig(config) {
  const dir = dirname(CONFIG_PATH);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700); // mkdir mode is weakened by umask; enforce
  writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2) + "\n", { mode: 0o600 });
  chmodSync(CONFIG_PATH, 0o600);
}

/** Precedence: flag > env > config. Never a built-in URL. */
function resolve(flags) {
  const config = readConfig() ?? {};
  const base = flags.base ?? process.env.AGENT_PUSH_URL ?? config.base_url;
  const key = flags.key ?? process.env.AGENT_PUSH_API_KEY ?? config.api_key;
  const handle = flags.handle ?? config.default_handle;
  if (!base) {
    throw new Error(
      "No Worker URL configured. Pass --base https://<worker>.workers.dev, set AGENT_PUSH_URL, or run init.",
    );
  }
  return { base: base.replace(/\/+$/, ""), key, handle, config };
}

async function callApi({ base, key }, path, { method = "GET", body } = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(key ? { authorization: `Bearer ${key}` } : {}),
      ...(body ? { "content-type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({ ok: false, error: { message: `HTTP ${res.status}` } }));
  return { status: res.status, data };
}

function printTable(rows, columns) {
  const widths = columns.map((c) => Math.max(c.label.length, ...rows.map((r) => String(r[c.key] ?? "").length)));
  const line = (cells) => cells.map((cell, i) => String(cell).padEnd(widths[i])).join("  ");
  console.log(line(columns.map((c) => c.label)));
  console.log(line(widths.map((w) => "─".repeat(w))));
  for (const row of rows) console.log(line(columns.map((c) => row[c.key] ?? "")));
}

const ok = (text) => `\x1b[32m${text}\x1b[0m`;
const bad = (text) => `\x1b[31m${text}\x1b[0m`;

const commands = {
  async init(flags) {
    const base = flags.base ?? process.env.AGENT_PUSH_URL;
    const key = flags.key ?? process.env.AGENT_PUSH_API_KEY;
    if (!base) throw new Error("init needs --base https://<worker>.workers.dev (no built-in default)");
    if (!key) throw new Error("init needs --key ap_xxx (mint one with POST /api/admin/keys)");
    if (!/^https:\/\//.test(base)) throw new Error("--base must be https://");

    const probe = await callApi({ base: base.replace(/\/+$/, ""), key }, "/api/health");
    if (probe.status !== 200 || !probe.data.ok) {
      throw new Error(`health check failed (HTTP ${probe.status}): ${JSON.stringify(probe.data)}`);
    }

    const config = {
      version: 1,
      base_url: base.replace(/\/+$/, ""),
      api_key: key,
      default_handle: flags.handle ?? undefined,
      created_at: new Date().toISOString(),
    };
    writeConfig(config);
    console.log(`config written: ${CONFIG_PATH} (dir 0700 / file 0600)`);
    console.log(`worker: ${config.base_url}  (health ${ok("ok")}, d1 ${probe.data.d1?.status})`);
    if (config.default_handle) console.log(`default handle: ${config.default_handle}`);
  },

  async config() {
    const config = readConfig();
    if (!config) {
      console.log(`no config at ${CONFIG_PATH}`);
      return;
    }
    const fileMode = (statSync(CONFIG_PATH).mode & 0o777).toString(8);
    const dirMode = (statSync(dirname(CONFIG_PATH)).mode & 0o777).toString(8);
    console.log(`path      : ${CONFIG_PATH}`);
    console.log(`mode      : file ${fileMode} / dir ${dirMode} ${fileMode === "600" && dirMode === "700" ? ok("(tight)") : bad("(too open)")}`);
    console.log(`base_url  : ${config.base_url}`);
    console.log(`api_key   : ${mask(config.api_key)}`);
    console.log(`handle    : ${config.default_handle ?? "(unset)"}`);
    console.log(`created_at: ${config.created_at ?? "(unknown)"}`);
  },

  async doctor(flags) {
    const checks = [];
    const add = (name, pass, detail) => checks.push({ name, pass, detail });

    const configExists = existsSync(CONFIG_PATH);
    add("config exists", configExists, CONFIG_PATH);
    if (configExists) {
      const fileMode = (statSync(CONFIG_PATH).mode & 0o777).toString(8);
      const dirMode = (statSync(dirname(CONFIG_PATH)).mode & 0o777).toString(8);
      add("file mode 0600", fileMode === "600", fileMode);
      add("dir mode 0700", dirMode === "700", dirMode);
    }

    let ctx = null;
    try {
      ctx = resolve(flags);
      add("worker url", true, ctx.base);
      add("api key present", Boolean(ctx.key), mask(ctx.key));
    } catch (error) {
      add("worker url", false, error.message);
    }

    if (ctx?.base) {
      const health = await callApi(ctx, "/api/health");
      add("health 200", health.status === 200 && health.data.ok === true, `HTTP ${health.status}, d1=${health.data.d1?.status}`);
      const cfg = await callApi(ctx, "/api/config");
      add("vapid public key", Boolean(cfg.data.vapidPublicKey), cfg.data.vapidPublicKey ? "present" : "missing");
      if (ctx.key && ctx.handle) {
        const devices = await callApi(ctx, `/api/devices?handle=${encodeURIComponent(ctx.handle)}`);
        add("api key accepted", devices.status === 200, `HTTP ${devices.status}, devices=${devices.data.devices?.length ?? 0}`);
      } else {
        add("api key accepted", false, "needs handle (--handle) to probe");
      }
    }

    printTable(checks, [
      { key: "name", label: "check" },
      { key: "detail", label: "detail" },
      { key: "pass", label: "result" },
    ]);
    const failed = checks.filter((c) => !c.pass);
    if (failed.length) {
      console.log(bad(`\n${failed.length} check(s) failed`));
      process.exitCode = 1;
    } else {
      console.log(ok("\nall checks passed"));
    }
  },

  async pair(flags) {
    const ctx = resolve(flags);
    if (!ctx.handle) throw new Error("pair needs --handle (or default_handle in config)");
    const res = await callApi(ctx, "/api/pair", { method: "POST", body: { handle: ctx.handle } });
    if (res.status !== 201) throw new Error(`pair failed (HTTP ${res.status}): ${JSON.stringify(res.data)}`);
    const { pair_code, subscribe_url, expires_in_seconds } = res.data;
    console.log(`handle      : ${ctx.handle}`);
    console.log(`pair code   : \x1b[1m${pair_code}\x1b[0m`);
    console.log(`subscribe   : ${ctx.base}${subscribe_url}`);
    console.log(`expires in  : ${expires_in_seconds}s (single use)`);
    console.log(`\nNext: open the URL on the device, then Add to Home Screen on iOS before subscribing.`);
  },

  async devices(flags) {
    const ctx = resolve(flags);
    if (!ctx.handle) throw new Error("devices needs --handle");
    const res = await callApi(ctx, `/api/devices?handle=${encodeURIComponent(ctx.handle)}`);
    if (res.status !== 200) throw new Error(`devices failed (HTTP ${res.status}): ${JSON.stringify(res.data)}`);
    if (!res.data.devices.length) {
      console.log(`no devices for ${ctx.handle}`);
      return;
    }
    printTable(
      res.data.devices.map((d) => ({
        id: d.id,
        label: d.label ?? "-",
        host: d.endpoint_host,
        revoked: d.revoked ? "yes" : "no",
        created: (d.created_at ?? "").slice(0, 16).replace("T", " "),
      })),
      [
        { key: "id", label: "device" },
        { key: "label", label: "label" },
        { key: "host", label: "push host" },
        { key: "revoked", label: "revoked" },
        { key: "created", label: "created (UTC)" },
      ],
    );
  },

  async send(flags) {
    const ctx = resolve(flags);
    if (!ctx.handle) throw new Error("send needs --handle");
    if (!flags.title) throw new Error("send needs --title");
    const body = {
      handle: ctx.handle,
      title: flags.title,
      body: flags.body ?? "",
      url: flags.url ?? "/",
    };
    if (flags.device) body.device_id = flags.device;
    if (flags.urgency) body.urgency = flags.urgency;
    if (flags.tag) body.tag = flags.tag;
    if (flags.ttl) body.ttl_seconds = Number(flags.ttl);

    const res = await callApi(ctx, "/api/send", { method: "POST", body });
    if (res.status !== 200) throw new Error(`send failed (HTTP ${res.status}): ${JSON.stringify(res.data)}`);
    console.log(`send_id     : ${res.data.send_id}`);
    console.log(`devices     : ${res.data.device_count}  ok ${res.data.ok_count}  fail ${res.data.fail_count}`);
    for (const r of res.data.results) {
      const mark = r.outcome === "ok" ? ok("ok") : r.outcome === "gone" ? bad("gone (pruned)") : bad(r.outcome);
      console.log(`  ${r.device_id}  ${mark}  HTTP ${r.status}  attempts ${r.attempts}`);
    }
    if (res.data.ok_count === 0) process.exitCode = 1;
  },

  async sends(flags) {
    const ctx = resolve(flags);
    if (!ctx.handle) throw new Error("sends needs --handle");
    const res = await callApi(ctx, `/api/sends?handle=${encodeURIComponent(ctx.handle)}`);
    if (res.status !== 200) throw new Error(`sends failed (HTTP ${res.status}): ${JSON.stringify(res.data)}`);
    if (!res.data.sends.length) {
      console.log(`no send records for ${ctx.handle}`);
      return;
    }
    printTable(res.data.sends, [
      { key: "id", label: "send" },
      { key: "device_count", label: "dev" },
      { key: "ok_count", label: "ok" },
      { key: "fail_count", label: "fail" },
      { key: "payload_bytes", label: "bytes" },
      { key: "created_at", label: "at (UTC)" },
    ]);
  },

  async help() {
    console.log(`agent-push — Web Push for an Agent

usage:
  agent-push init --base <url> --key <api_key> [--handle <handle>]
  agent-push config
  agent-push doctor [--handle <handle>]
  agent-push pair --handle <handle>
  agent-push devices --handle <handle>
  agent-push send --handle <handle> --title <text> [--body <text>] [--url <link>]
                   [--device <device_id>] [--urgency low|normal|high] [--ttl <seconds>] [--tag <tag>]
  agent-push sends --handle <handle>

env:
  AGENT_PUSH_URL, AGENT_PUSH_API_KEY, AGENT_PUSH_CONFIG

config file: ${CONFIG_PATH}
`);
  },
};

async function main() {
  const { flags, positional } = parseArgs(process.argv.slice(2));
  if (flags.version || flags.v || positional[0] === "version") {
    console.log(`agent-push ${VERSION}`);
    return;
  }
  const name = positional[0] ?? "help";
  const command = commands[name];
  if (!command) {
    console.error(`unknown command: ${name}\n`);
    await commands.help();
    process.exitCode = 2;
    return;
  }
  try {
    await command(flags);
  } catch (error) {
    console.error(bad(`error: ${error.message}`));
    process.exitCode = 1;
  }
}

await main();
