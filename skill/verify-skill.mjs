#!/usr/bin/env node
/**
 * skill/verify-skill.mjs — self-verification for the nine-agent-push skill.
 *
 * Checks that the SKILL.md we ship is internally consistent with the CLI and
 * with the live Worker, and that the installed copy matches the repo copy.
 *
 *   node skill/verify-skill.mjs
 *
 * Exit 0 = all checks pass. Exit 1 = at least one failed.
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "..");
const SKILL_MD = join(HERE, "SKILL.md");
const CLI = join(REPO, "cli", "agent-push.mjs");
const CONFIG =
  process.env.AGENT_PUSH_CONFIG ??
  join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "agent-push", "config.json");
const INSTALLED = join(homedir(), "Library", "Application Support", "Doubao", "Default", ".doubao",
  "agent_mode", "workspace", ".user_skills", "nine-agent-push", "SKILL.md");

const results = [];
const check = (name, pass, detail) => results.push({ check: name, detail, pass });

const md5 = (path) => createHash("md5").update(readFileSync(path)).digest("hex");

// 1. SKILL.md exists and has valid front matter.
let skill = "";
check("SKILL.md exists", existsSync(SKILL_MD), SKILL_MD);
if (existsSync(SKILL_MD)) skill = readFileSync(SKILL_MD, "utf8");
const fm = /^---\n([\s\S]*?)\n---/.exec(skill);
const fmBody = fm?.[1] ?? "";
check("front matter", Boolean(fm), fm ? "present" : "missing");
check("name: nine-agent-push", /^name:\s*nine-agent-push\s*$/m.test(fmBody), fmBody.match(/^name:.*$/m)?.[0] ?? "(none)");
const description = (fmBody.match(/^description:\s*(.+)$/m)?.[1] ?? "").trim();
check("description length", description.length >= 40 && description.length <= 400, `${description.length} chars`);

// 2. Every `agent-push <cmd>` documented in SKILL.md must exist in the CLI.
const documented = [...new Set([...skill.matchAll(/agent-push ([a-z]+)/g)].map((m) => m[1]))];
const helpOut = readFileSync(CLI, "utf8");
const missing = documented.filter((cmd) => !new RegExp(`async ${cmd}\\(`).test(helpOut) && cmd !== "help");
check("documented commands exist in CLI", missing.length === 0, missing.length ? `missing: ${missing.join(", ")}` : documented.join(", "));
check("CLI is executable", (statSync(CLI).mode & 0o111) !== 0, (statSync(CLI).mode & 0o777).toString(8));

// 3. Local config is present and tight.
check("config exists", existsSync(CONFIG), CONFIG);
if (existsSync(CONFIG)) {
  const fileMode = (statSync(CONFIG).mode & 0o777).toString(8);
  const dirMode = (statSync(dirname(CONFIG)).mode & 0o777).toString(8);
  check("config modes 600/700", fileMode === "600" && dirMode === "700", `file ${fileMode} / dir ${dirMode}`);
}

// 4. Live Worker answers, and the documented endpoints match reality.
const base = (() => {
  try {
    return JSON.parse(readFileSync(CONFIG, "utf8")).base_url;
  } catch {
    return process.env.AGENT_PUSH_URL;
  }
})();
check("base url resolved", Boolean(base), base ?? "(none)");
if (base) {
  const health = await fetch(`${base}/api/health`).then((r) => r.json().catch(() => ({})));
  check("live health ok", health.ok === true && health.d1?.status === "ok", `HTTP d1=${health.d1?.status}`);
  const cfg = await fetch(`${base}/api/config`).then((r) => r.json().catch(() => ({})));
  check("vapid key served", typeof cfg.vapidPublicKey === "string" && cfg.vapidPublicKey.length > 80, "present");
  const page = await fetch(`${base}/`).then((r) => r.text());
  check("subscribe page serves A2HS hint", page.includes("加入主畫面"), "i18n hint present");
  check("page has no demo pair placeholder", !page.includes("ABCD2345"), "no placeholder trap");
}

// 5. Installed copy in sync with repo copy (user keeps both Mac and VM).
if (existsSync(INSTALLED)) {
  check("installed copy in sync", md5(INSTALLED) === md5(SKILL_MD), `md5 ${md5(SKILL_MD).slice(0, 8)}`);
} else {
  check("installed copy in sync", false, `${INSTALLED} not installed`);
}

// Report.
const width = Math.max(...results.map((r) => r.check.length), 8);
console.log("check".padEnd(width), "detail".padEnd(52), "result");
console.log("─".repeat(width), "─".repeat(52), "──────");
for (const r of results) {
  console.log(r.check.padEnd(width), String(r.detail).slice(0, 52).padEnd(52), r.pass ? "\x1b[32mpass\x1b[0m" : "\x1b[31mFAIL\x1b[0m");
}
const failed = results.filter((r) => !r.pass).length;
console.log(failed ? `\n\x1b[31m${failed} check(s) failed\x1b[0m` : "\n\x1b[32mall checks passed\x1b[0m");
process.exitCode = failed ? 1 : 0;
