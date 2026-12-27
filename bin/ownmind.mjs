#!/usr/bin/env node
// OwnMind CLI: connect your AI tools to your OwnMind server and use your memory from the terminal.
// No dependencies beyond Node 22+. Your URL and key live in ~/.config/ownmind/config.json (mode 600).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";

const VERSION = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
const CONFIG_HOME = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
const CONFIG_DIR = process.env.OWNMIND_CONFIG_DIR ?? process.env.MNEMON_CONFIG_DIR ?? path.join(CONFIG_HOME, "ownmind");
const CONFIG_FILE = path.join(CONFIG_DIR, "config.json");
// OwnMind used to be called Mnemon: a login saved under the old name is moved over on first use.
const OLD_CONFIG_FILE = path.join(CONFIG_HOME, "mnemon", "config.json");
const OLD_NAME = "mnemon";
const SOURCE = "ownmind-cli";
const CATEGORIES = ["user", "preference", "feedback", "project", "reference", "fact"];

// ---------- output
const useColor = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code) => (s) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : String(s));
const bold = paint(1), dim = paint(2), green = paint(32), cyan = paint(36), red = paint(31);
const ok = (s) => console.log(`${green("✓")} ${s}`);

class CliError extends Error {}
const fail = (msg) => { throw new CliError(msg); };

// ---------- config
function normalizeUrl(raw) {
  let u;
  try { u = new URL(raw.trim()); } catch { fail(`That doesn't look like a URL: ${raw}`); }
  const key = u.searchParams.get("key") ?? undefined;
  u.search = "";
  u.hash = "";
  if (!u.pathname.replace(/\/+$/, "").endsWith("/mcp")) u.pathname = u.pathname.replace(/\/+$/, "") + "/mcp";
  return { url: u.toString().replace(/\/+$/, ""), key };
}

function readConfig() {
  const envUrl = process.env.OWNMIND_URL ?? process.env.MNEMON_URL;
  const envKey = process.env.OWNMIND_KEY ?? process.env.MNEMON_KEY;
  if (envUrl && envKey) return { url: normalizeUrl(envUrl).url, key: envKey, from: "environment" };
  if (!fs.existsSync(CONFIG_FILE) && fs.existsSync(OLD_CONFIG_FILE)) {
    writeConfig(JSON.parse(fs.readFileSync(OLD_CONFIG_FILE, "utf8")));
    fs.rmSync(OLD_CONFIG_FILE);
  }
  if (!fs.existsSync(CONFIG_FILE)) fail(`Not logged in yet. Run ${bold("ownmind login")} first.`);
  const c = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8"));
  if (!c.url || !c.key) fail(`${CONFIG_FILE} is incomplete. Run ${bold("ownmind login")} again.`);
  return { ...c, from: CONFIG_FILE };
}

// The saved login: url and key, plus the server folder that `ownmind init` made (kept across logins to the same server).
function savedConfig() {
  try { return JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8")); } catch { return {}; }
}

function writeConfig(c) {
  const before = savedConfig();
  const dir = c.dir ?? (before.url === c.url ? before.dir : undefined);
  fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(CONFIG_FILE, JSON.stringify({ url: c.url, key: c.key, ...(dir ? { dir } : {}) }, null, 2) + "\n", { mode: 0o600 });
  fs.chmodSync(CONFIG_FILE, 0o600);
}

const mask = (key) => "•".repeat(8) + key.slice(-4);
const host = (url) => new URL(url).host;

// ---------- talking to the server (MCP JSON-RPC over streamable HTTP)
async function rpc(cfg, method, params) {
  let res;
  try {
    res = await fetch(cfg.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${cfg.key}`,
        "mcp-protocol-version": "2025-06-18",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: AbortSignal.timeout(45_000),
    });
  } catch (e) {
    fail(`Couldn't reach ${host(cfg.url)} (${e.cause?.code ?? e.name}). If the server was asleep, try again in a few seconds.`);
  }
  if (res.status === 401) fail(`The server rejected your key. Run ${bold("ownmind login")} with the current key.`);
  const body = await res.text();
  let msg;
  if ((res.headers.get("content-type") ?? "").includes("text/event-stream")) {
    const events = body.split("\n").filter((l) => l.startsWith("data:")).map((l) => JSON.parse(l.slice(5)));
    msg = events.find((e) => e.id === 1) ?? events.at(-1);
  } else {
    try { msg = JSON.parse(body); } catch { fail(`Unexpected reply from server (HTTP ${res.status}): ${body.slice(0, 200)}`); }
  }
  if (!msg) fail(`Empty reply from server (HTTP ${res.status}).`);
  if (msg.error) fail(`Server error: ${msg.error.message}`);
  return msg.result;
}

// Plain HTTP routes next to /mcp (e.g. /consolidate), with the same key.
async function api(cfg, method, route, body) {
  let res;
  try {
    res = await fetch(new URL(route, serverBase(cfg)), {
      method,
      headers: { authorization: `Bearer ${cfg.key}`, ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(45_000),
    });
  } catch (e) {
    fail(`Couldn't reach ${host(cfg.url)} (${e.cause?.code ?? e.name}). If the server was asleep, try again in a few seconds.`);
  }
  if (res.status === 401) fail(`The server rejected your key. Run ${bold("ownmind login")} with the current key.`);
  if (res.status === 404) fail(`This server has no ${route} yet. Update it with ${bold("ownmind update")}.`);
  const data = await res.json().catch(() => null);
  if (!res.ok || !data) fail(data?.error ?? `Unexpected reply from server (HTTP ${res.status}).`);
  return data;
}

// Copies the skills in skills/ (e.g. ownmind-consolidate) into Claude Code's personal skills folder, replacing
// older copies, so they're on every project. Returns their names.
function installSkills() {
  const from = path.join(PKG_ROOT, "skills");
  const to = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"), "skills");
  const names = fs.existsSync(from) ? fs.readdirSync(from).filter((n) => fs.existsSync(path.join(from, n, "SKILL.md"))) : [];
  for (const name of names) {
    fs.rmSync(path.join(to, name), { recursive: true, force: true });
    fs.cpSync(path.join(from, name), path.join(to, name), { recursive: true });
  }
  return names;
}

async function tool(cfg, name, args = {}) {
  const result = await rpc(cfg, "tools/call", { name, arguments: args });
  const out = (result.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("\n");
  if (result.isError) fail(out || `${name} failed.`);
  return out;
}

// Memories come back as "#id "title" [category · tags] (imp n, from x, date)\ncontent": highlight the header lines.
const pretty = (s) => s.split("\n").map((l) => (/^#\d+/.test(l) ? cyan(l) : l)).join("\n");

// ---------- clipboard
function copy(text) {
  const tries = process.platform === "darwin" ? [["pbcopy", []]]
    : process.platform === "win32" ? [["clip", []]]
    : [["wl-copy", []], ["xclip", ["-selection", "clipboard"]], ["xsel", ["--clipboard", "--input"]]];
  for (const [cmd, args] of tries) {
    const r = spawnSync(cmd, args, { input: text });
    if (r.status === 0) return true;
  }
  return false;
}

// ---------- the web UI (served by your server at /app)
const serverBase = (cfg) => cfg.url.replace(/\/mcp$/, "/");
const uiUrl = (cfg) => new URL("app", serverBase(cfg)).toString();

function openInBrowser(url) {
  const [cmd, args] = process.platform === "darwin" ? ["open", [url]]
    : process.platform === "win32" ? ["cmd", ["/c", "start", "", url]]
    : ["xdg-open", [url]];
  const r = spawnSync(cmd, args, { stdio: "ignore", windowsHide: true });
  return !r.error && r.status === 0;
}

// ---------- client setups
// VS Code keeps user MCP servers in Copilot's home (~/.copilot/mcp-config.json, "mcpServers"), shared with the
// Copilot CLI. Older VS Code used <user data>/Code/User/mcp.json ("servers"): only used if that's all there is.
const copilotFile = () => path.join(process.env.COPILOT_HOME || path.join(os.homedir(), ".copilot"), "mcp-config.json");
function legacyVsCodeFile() {
  const base = process.platform === "darwin" ? path.join(os.homedir(), "Library", "Application Support")
    : process.platform === "win32" ? process.env.APPDATA : (process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"));
  return path.join(base, "Code", "User", "mcp.json");
}
const useLegacyVsCode = () => !fs.existsSync(copilotFile()) && fs.existsSync(legacyVsCodeFile());
const httpEntry = (u, k) => ({ type: "http", url: u, headers: { Authorization: `Bearer ${k}` } });

const CLIENTS = {
  vscode: {
    name: "VS Code (GitHub Copilot)",
    aliases: ["copilot", "code", "vs-code", "github-copilot"],
    snippet: (u, k) => JSON.stringify({ mcpServers: { ownmind: { ...httpEntry(u, k), tools: ["*"] } } }, null, 2),
    howto: "Add it to ~/.copilot/mcp-config.json (Command Palette → \"MCP: Open User Configuration\"), or run: ownmind add vscode",
    file: () => (useLegacyVsCode() ? legacyVsCodeFile() : copilotFile()),
    merge: (cfg, u, k) => useLegacyVsCode()
      ? { ...cfg, servers: { ...cfg.servers, ownmind: httpEntry(u, k) } }
      : { ...cfg, mcpServers: { ...cfg.mcpServers, ownmind: { ...httpEntry(u, k), tools: ["*"] } } },
    after: "In VS Code, open Copilot Chat in Agent mode: OwnMind's tools are in the tools menu. The Copilot CLI picks it up too.",
  },
  cursor: {
    name: "Cursor",
    aliases: [],
    snippet: (u, k) => JSON.stringify({ mcpServers: { ownmind: { url: u, headers: { Authorization: `Bearer ${k}` } } } }, null, 2),
    howto: "Paste into ~/.cursor/mcp.json, or run: ownmind add cursor",
    file: () => path.join(os.homedir(), ".cursor", "mcp.json"),
    merge: (cfg, u, k) => ({ ...cfg, mcpServers: { ...cfg.mcpServers, ownmind: { url: u, headers: { Authorization: `Bearer ${k}` } } } }),
    after: "Restart Cursor, then check Settings → MCP.",
  },
  windsurf: {
    name: "Windsurf",
    aliases: [],
    snippet: (u, k) => JSON.stringify({ mcpServers: { ownmind: { serverUrl: u, headers: { Authorization: `Bearer ${k}` } } } }, null, 2),
    howto: "Paste into ~/.codeium/windsurf/mcp_config.json",
  },
  "claude-code": {
    name: "Claude Code",
    aliases: ["claudecode", "cc"],
    snippet: (u, k) => `claude mcp add --transport http --scope user ownmind ${u} --header "Authorization: Bearer ${k}"`,
    howto: "Run it in a terminal, or run: ownmind add claude-code",
  },
  "claude-ai": {
    name: "claude.ai (web, desktop and mobile)",
    aliases: ["claude", "claude-desktop", "claudeai"],
    snippet: (u, k) => `${u}?key=${k}`,
    howto: "Settings → Connectors → Add custom connector. Name it OwnMind, paste the URL, leave OAuth empty.",
  },
  other: {
    name: "Any other MCP client",
    aliases: ["generic", "http"],
    snippet: (u, k) => `URL     ${u}\nHeader  Authorization: Bearer ${k}`,
    howto: "Add a remote (streamable HTTP) MCP server with this URL and header. URL-only clients: use the claude-ai form.",
  },
};

function findClient(name) {
  const n = name.toLowerCase();
  const id = Object.keys(CLIENTS).find((k) => k === n || CLIENTS[k].aliases.includes(n));
  if (!id) fail(`Unknown tool "${name}". Pick one of: ${Object.keys(CLIENTS).join(", ")}.`);
  return id;
}

// ---------- your own server: `ownmind init` and `ownmind update`
const PKG_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const SERVER_DIRS = ["src", "db", "scripts"];             // replaced as a whole on update
const SERVER_FILES = ["neon.ts", ".env.example"];
const REGIONS = [
  ["aws-us-east-1", "US East, N. Virginia"], ["aws-us-east-2", "US East, Ohio"],
  ["aws-eu-central-1", "Europe, Frankfurt"], ["aws-ap-southeast-1", "Asia Pacific, Singapore"],
];
const isWin = process.platform === "win32";

// Runs a command in a folder. On Windows it goes through the shell so npm.cmd and neon.cmd resolve; arguments
// are fixed words or ids we chose, never paths or anything typed by the user.
function run(cmd, args, { cwd, capture = false, shell = isWin } = {}) {
  const opts = { cwd, shell, encoding: "utf8", stdio: capture ? ["ignore", "pipe", "pipe"] : "inherit" };
  const r = shell ? spawnSync([cmd, ...args].join(" "), opts) : spawnSync(cmd, args, opts);
  return { ok: !r.error && r.status === 0, out: r.stdout ?? "", err: r.stderr ?? "" };
}
const runNode = (script, args, cwd) => run(process.execPath, [script, ...args], { cwd, shell: false });

const isServerDir = (d) => fs.existsSync(path.join(d, "neon.ts")) && fs.existsSync(path.join(d, "src", "index.ts"));
const readEnvLocal = (d) => {
  try { return fs.readFileSync(path.join(d, ".env.local"), "utf8"); } catch { return ""; }
};
// Sets lines in a server folder's .env.local, keeping everything else in it. Readable by you only: it holds secrets.
function writeEnvLocal(d, vars) {
  const file = path.join(d, ".env.local");
  const lines = readEnvLocal(d).replace(/\n+$/, "").split("\n").filter((l) => !Object.keys(vars).some((k) => l.startsWith(`${k}=`)));
  fs.writeFileSync(file, [...lines, ...Object.entries(vars).map(([k, v]) => `${k}=${v}`)].join("\n") + "\n", { mode: 0o600 });
  fs.chmodSync(file, 0o600);
}
const step = (n, total, s) => console.log(`\n${bold(`[${n}/${total}]`)} ${s}`);

// The server's own package.json: just what it needs to run, deploy and be updated.
function serverPackageJson() {
  const p = JSON.parse(fs.readFileSync(path.join(PKG_ROOT, "package.json"), "utf8"));
  const { typecheck, ...scripts } = p.scripts;
  return {
    name: "ownmind-server", version: p.version, private: true,
    description: "Your OwnMind server. Update it with: ownmind update",
    type: "module", engines: p.engines, scripts, dependencies: p.dependencies,
  };
}

// Copies this version of the server into a folder. Your .env.local, .neon and node_modules are left alone.
function copyServer(dir) {
  fs.mkdirSync(dir, { recursive: true });
  for (const d of SERVER_DIRS) {
    fs.rmSync(path.join(dir, d), { recursive: true, force: true });
    fs.cpSync(path.join(PKG_ROOT, d), path.join(dir, d), { recursive: true });
  }
  for (const f of SERVER_FILES) fs.copyFileSync(path.join(PKG_ROOT, f), path.join(dir, f));
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify(serverPackageJson(), null, 2) + "\n");
  const gi = path.join(dir, ".gitignore");
  if (!fs.existsSync(gi)) fs.writeFileSync(gi, "node_modules/\n.env\n.env.local\n.env.*.local\n.neon\n");
}

// The Obsidian sync lives in <server folder>/obsidian-sync. Your .env, state.json and node_modules are left alone.
const SYNC_FILES = ["sync.mjs", "package.json", "package-lock.json", "install-macos.sh"];
function copyObsidianSync(dir) {
  const to = path.join(dir, "obsidian-sync");
  fs.mkdirSync(to, { recursive: true });
  for (const f of SYNC_FILES) fs.copyFileSync(path.join(PKG_ROOT, "obsidian-sync", f), path.join(to, f));
  if (!isWin) fs.chmodSync(path.join(to, "install-macos.sh"), 0o755);
  return to;
}

function npmInstall(dir) {
  if (!run("npm", ["install", "--omit=dev", "--no-audit", "--no-fund", "--loglevel=error"], { cwd: dir }).ok)
    fail(`npm install failed in ${dir}. Fix the error above, then run this again.`);
}

function deploy(dir) {
  if (!run("neon", ["deploy", "--env", ".env.local"], { cwd: dir }).ok)
    fail("The deploy failed. Fix the error above, then run this again: it picks up where it stopped.");
}

// Waits for a fresh deploy to answer (it takes about 20 seconds to go live).
async function waitForServer(cfg) {
  for (let i = 0; ; i++) {
    try { return await rpc(cfg, "tools/list", {}); }
    catch (e) {
      if (!(e instanceof CliError) || i >= 11) throw e;
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
}

function needNeon() {
  if (!run("neon", ["--version"], { capture: true }).ok)
    fail(`The Neon CLI isn't installed. Run ${bold("npm install -g neon@latest")}, then this again.`);
  if (run("neon", ["me", "-o", "json"], { capture: true }).ok) return;
  console.log("  Sign in to Neon in the browser window that opens (a free account is enough).");
  run("neon", ["login"]);
  if (!run("neon", ["me", "-o", "json"], { capture: true }).ok) fail(`Not signed in to Neon. Run ${bold("neon login")}, then this again.`);
}

async function pick(question, options) {
  options.forEach(([, label], i) => console.log(`  ${i + 1}. ${label}`));
  const a = await ask(`${question} [1-${options.length}]: `, { noTty: "Pass it as a flag instead." });
  const n = Number(a);
  if (!Number.isInteger(n) || n < 1 || n > options.length) fail("That's not one of the numbers. Nothing changed.");
  return options[n - 1][0];
}

async function setUiPassword(cfg, pw) {
  let res;
  try {
    res = await fetch(new URL("app/api/password", serverBase(cfg)), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${cfg.key}` },
      body: JSON.stringify({ password: pw }),
      signal: AbortSignal.timeout(45_000),
    });
  } catch (e) {
    fail(`Couldn't reach ${host(cfg.url)} (${e.cause?.code ?? e.name}). If the server was asleep, try again in a few seconds.`);
  }
  const isJson = (res.headers.get("content-type") ?? "").includes("application/json");
  const body = isJson ? await res.json().catch(() => ({})) : {};
  if (!isJson && (res.status === 401 || res.status === 404))   // an older server: no such endpoint
    fail(`Your server doesn't support this yet. Run ${bold("ownmind update")} first.`);
  if (!isJson) fail(`Server error (HTTP ${res.status}). If the server was asleep, try again in a few seconds.`);
  if (res.status === 401) fail(`The server rejected your key. Run ${bold("ownmind login")} with the current key.`);
  if (!res.ok) fail(body.error ?? `Server error (HTTP ${res.status}).`);
}

// ---------- search by meaning (Cloudflare embeddings, made by the server)
async function checkCloudflare(account, token) {
  let res;
  try {
    res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/ai/run/@cf/google/embeddinggemma-2`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ input: ["hello"] }),
      signal: AbortSignal.timeout(20_000),
    });
  } catch (e) { fail(`Couldn't reach Cloudflare (${e.cause?.code ?? e.name}). Nothing changed.`); }
  if (res.status === 429) fail("Cloudflare's free daily allowance is used up. It resets at 00:00 UTC. Nothing changed.");
  if (!res.ok) fail(`Cloudflare rejected that account ID and token (HTTP ${res.status}). The token needs the Workers AI permission. Nothing changed.`);
}

// The server embeds a batch per call; keep calling until none are left.
async function fillEmbeddings(cfg) {
  let s = await api(cfg, "GET", "embeddings/status");
  if (!s.enabled) fail(`Search by meaning is off on this server. Turn it on with ${bold("ownmind embeddings on")}.`);
  while (s.embedded < s.total) {
    const before = s.embedded;
    s = await api(cfg, "POST", "embeddings/fill");
    if (s.embedded <= before) fail(`Stopped at ${s.embedded} of ${s.total} memories. Run ${bold("ownmind embeddings fill")} to carry on.`);
    console.log(dim(`  ${s.embedded} of ${s.total} memories`));
  }
  ok(`All ${s.total} memories can be found by meaning.`);
}

async function askNewPassword(noTty) {
  const pw = await ask("Web UI password, 12+ characters (hidden, Enter to skip): ", { secret: true, noTty });
  if (!pw) return "";
  if (pw.length < 12) fail("Use at least 12 characters. Nothing changed.");
  if ((await ask("Type it again: ", { secret: true, noTty })) !== pw) fail("The two passwords don't match. Nothing changed.");
  return pw;
}

const newer = (a, b) => {   // is version a newer than b?
  const [x, y] = [a, b].map((v) => v.split("-")[0].split(".").map(Number));
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0);
  return false;
};

// ---------- prompts
async function ask(question, { secret = false, noTty = "Use --url and --key-stdin instead." } = {}) {
  if (!process.stdin.isTTY) fail(`This needs an interactive terminal. ${noTty}`);
  process.stdout.write(question);
  process.stdin.setRawMode(secret);
  process.stdin.resume();
  process.stdin.setEncoding("utf8");
  return new Promise((resolve) => {
    let value = "";
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === "\u0003") { process.stdout.write("\n"); process.exit(130); }
        if (ch === "\r" || ch === "\n") {
          process.stdin.off("data", onData);
          process.stdin.setRawMode(false);
          process.stdin.pause();
          if (secret) process.stdout.write("\n");
          return resolve(value.trim());
        }
        if (secret) {
          if (ch === "\u007f" || ch === "\b") { if (value) { value = value.slice(0, -1); process.stdout.write("\b \b"); } }
          else { value += ch; process.stdout.write("•"); }
        } else value += ch;
      }
    };
    process.stdin.on("data", onData);
  });
}

const readStdin = () => fs.readFileSync(0, "utf8").trim();

function fromClaudeCode() {
  let out;
  for (const name of ["ownmind", OLD_NAME]) {
    try { out = execFileSync("claude", ["mcp", "get", name], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }); break; }
    catch {}
  }
  if (!out) fail("Couldn't read OwnMind from Claude Code (is it added there as \"ownmind\"?).");
  const url = out.match(/^\s*URL:\s*(\S+)/m)?.[1];
  const key = out.match(/Authorization:\s*Bearer\s+(\S+)/i)?.[1];
  if (!url) fail("Claude Code has no URL for ownmind.");
  const n = normalizeUrl(url);
  return { url: n.url, key: key ?? n.key };
}

// Your own deployment: the key from .env.local (this folder, else the repo the CLI runs from) and the URL from Neon.
function fromEnvLocal(only) {
  const dirs = only ? [only] : [process.cwd(), PKG_ROOT];
  const dir = dirs.find((d) => fs.existsSync(path.join(d, ".env.local")));
  if (!dir) fail("No .env.local here. Run this from your OwnMind folder.");
  const line = fs.readFileSync(path.join(dir, ".env.local"), "utf8").split("\n").find((l) => l.startsWith("MEMORY_API_KEY="));
  const key = line?.slice("MEMORY_API_KEY=".length).trim().replace(/^["']|["']$/g, "");
  if (!key) fail(`No MEMORY_API_KEY in ${path.join(dir, ".env.local")}. Run: npm run keygen`);
  let base;
  try { base = JSON.parse(run("neon", ["functions", "get", "memory", "-o", "json"], { cwd: dir, capture: true }).out).invocation_url; }
  catch { fail("Couldn't get your server URL from Neon. Is the neon CLI logged in, and has the server been deployed (npm run deploy)?"); }
  return { url: normalizeUrl(new URL("mcp", base.endsWith("/") ? base : base + "/").toString()).url, key };
}

// ---------- commands
const commands = {
  async init(args, flags) {
    const dir = path.resolve(args[0] ?? "ownmind");
    const total = 7;
    console.log(`${bold("Setting up OwnMind")} in ${dir}`);
    console.log(dim("Run this again any time: it picks up where it stopped."));

    step(1, total, "Checking the Neon CLI");
    const [major, minor] = process.versions.node.split(".").map(Number);
    if (major < 22 || (major === 22 && minor < 20)) fail(`OwnMind needs Node.js 22.20 or newer (you have ${process.versions.node}).`);
    needNeon();
    ok("Neon CLI ready and signed in.");

    step(2, total, "Copying the server");
    if (fs.existsSync(dir) && fs.readdirSync(dir).length && !isServerDir(dir))
      fail(`${dir} already has other files in it. Pick another folder: ${bold("ownmind init <folder>")}`);
    copyServer(dir);
    npmInstall(dir);
    ok(`Server code in ${dir}`);

    step(3, total, "Creating your Neon project and database");
    if (/^DATABASE_URL=/m.test(readEnvLocal(dir))) ok("Already linked to a Neon project.");
    else {
      const region = flags.region ?? (console.log("  Where should it run? Pick the region closest to you."), await pick("Region", REGIONS.map(([id, label]) => [id, `${label} ${dim(`(${id})`)}`])));
      if (!REGIONS.some(([id]) => id === region)) fail(`Unknown region "${region}". Use one of: ${REGIONS.map(([id]) => id).join(", ")}.`);
      let org = flags["org-id"];
      if (!org) {
        let orgs = [];
        try { orgs = JSON.parse(run("neon", ["orgs", "list", "-o", "json"], { capture: true }).out); } catch {}
        if (orgs.length > 1) org = await pick("Which Neon organization?", orgs.map((o) => [o.id, o.name]));
      }
      const link = ["link", "--project-name", "ownmind", "--region-id", region, "-y", ...(org ? ["--org-id", org] : [])];
      if (!run("neon", link, { cwd: dir }).ok || !/^DATABASE_URL=/m.test(readEnvLocal(dir)))
        fail("Couldn't create the Neon project. Fix the error above, then run this again.");
      ok("Neon project created.");
    }

    step(4, total, "Creating the memory table and your secret key");
    if (!runNode("scripts/setup-db.mjs", [], dir).ok) fail("Couldn't set up the database. Fix the error above, then run this again.");
    if (!runNode("scripts/keygen.mjs", [], dir).ok) fail("Couldn't create the key.");

    step(5, total, "Deploying your server");
    deploy(dir);

    step(6, total, "Connecting this computer");
    const cfg = { ...fromEnvLocal(dir), dir };
    await waitForServer(cfg);
    writeConfig(cfg);
    ok(`Logged in to ${bold(host(cfg.url))}`);
    if (process.stdin.isTTY) {
      console.log(`  The web UI at ${uiUrl(cfg)} lets you browse and fix your memories.`);
      const pw = await askNewPassword();
      if (pw) { await setUiPassword(cfg, pw); ok("Web UI password set."); }
      else console.log(dim(`  Skipped. Set one later with: ownmind ui password`));
    }

    step(7, total, "Adding OwnMind to your AI tools");
    const found = [
      ["claude-code", "Claude Code", () => run("claude", ["--version"], { capture: true }).ok],
      ["vscode", "VS Code", () => fs.existsSync(path.dirname(copilotFile())) || run("code", ["--version"], { capture: true }).ok],
      ["cursor", "Cursor", () => fs.existsSync(path.join(os.homedir(), ".cursor"))],
    ].filter(([, , has]) => has());
    for (const [id, name] of found) {
      const a = process.stdin.isTTY ? await ask(`  Add it to ${name}? [Y/n] `) : "n";
      if (!/^n/i.test(a)) await commands.add([id]);
    }
    console.log(`  Everything else (claude.ai, ChatGPT, Windsurf...): ${bold("ownmind connect")}`);

    console.log(`\n${green("✓")} ${bold("OwnMind is running.")}`);
    console.log(`  Server   ${serverBase(cfg)}`);
    console.log(`  Web UI   ${uiUrl(cfg)}`);
    console.log(`  Folder   ${dir} ${dim("(keep it: your key is in .env.local)")}`);
    console.log(`\n  Try ${bold('ownmind remember "I prefer short answers"')}, then ask any connected AI what it knows about you.`);
  },

  async update(args) {
    const candidates = [args[0] && path.resolve(args[0]), savedConfig().dir, process.cwd()].filter(Boolean);
    const dir = candidates.find(isServerDir);
    if (!dir) fail(`Couldn't find your OwnMind folder. Run this inside it, or: ${bold("ownmind update <folder>")}`);

    // Only trust the npm package if it is this project (its repository is ours), never someone else's "ownmind".
    let latest = "";
    try {
      const info = JSON.parse(run("npm", ["view", "ownmind", "version", "repository.url", "--json"], { capture: true }).out);
      if (/github\.com[/:]aNasiusA\/ownmind(\.git)?$/i.test(info["repository.url"] ?? "")) latest = String(info.version ?? "");
    } catch {}
    if (/^\d+\.\d+\.\d+/.test(latest) && newer(latest, VERSION))
      fail(`OwnMind ${latest} is out and this CLI is ${VERSION}. Run ${bold("npm install -g ownmind@latest")}, then ${bold("ownmind update")} again.`);

    const total = 4;
    console.log(`${bold("Updating OwnMind")} in ${dir}`);
    step(1, total, "Getting the new code");
    if (path.resolve(dir) === PKG_ROOT) ok("This is the folder the CLI runs from: using its code as it is.");
    else if (fs.existsSync(path.join(dir, ".git"))) {
      if (!run("git", ["pull", "--ff-only"], { cwd: dir }).ok) fail("git pull failed. Fix the error above, then run this again.");
    } else {
      const was = (() => { try { return JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")).version; } catch { return "?"; } })();
      copyServer(dir);
      ok(`Server code ${was} → ${VERSION}`);
    }
    npmInstall(dir);
    if (fs.existsSync(path.join(dir, "obsidian-sync"))) {
      const sync = copyObsidianSync(dir);
      if (!run("npm", ["install", "--omit=dev", "--no-audit", "--no-fund", "--loglevel=error"], { cwd: sync }).ok) fail(`npm install failed in ${sync}.`);
      ok("Obsidian sync updated.");
    }

    step(2, total, "Upgrading the database");
    if (!runNode("scripts/setup-db.mjs", [], dir).ok) fail("Couldn't upgrade the database. Fix the error above, then run this again.");

    step(3, total, "Deploying");
    deploy(dir);

    step(4, total, "Checking it");
    const saved = savedConfig();
    if (!saved.url || !saved.key) return ok(`Deployed. Log this computer in with ${bold("ownmind login --from-env-local")}`);
    await waitForServer(saved);
    if (!saved.dir) writeConfig({ ...saved, dir });
    ok(`OwnMind is up to date and answering at ${bold(host(saved.url))}`);
  },

  async login(args, flags) {
    let url, key;
    if (flags["from-claude-code"]) ({ url, key } = fromClaudeCode());
    else if (flags["from-env-local"]) ({ url, key } = fromEnvLocal());
    else {
      const raw = flags.url ?? (await ask(`Server URL ${dim("(ends in /mcp, or the ?key= link)")}: `));
      ({ url, key } = normalizeUrl(raw));
      if (!key) key = flags["key-stdin"] ? readStdin() : await ask("Key (hidden): ", { secret: true });
    }
    if (!key) fail("No key given.");
    const cfg = { url, key };
    await rpc(cfg, "tools/list", {});
    writeConfig(cfg);
    ok(`Logged in to ${bold(host(url))}. Saved to ${dim(CONFIG_FILE)}`);
  },

  async logout() {
    const files = [CONFIG_FILE, OLD_CONFIG_FILE].filter((f) => fs.existsSync(f));
    for (const f of files) fs.rmSync(f);
    if (files.length) { ok("Logged out. Your saved key was removed from this computer."); }
    else console.log("Not logged in.");
  },

  async status() {
    const cfg = readConfig();
    const t = Date.now();
    const out = await tool(cfg, "list_memories", { limit: 1 });
    const count = out.match(/^(\d+) memories/)?.[1] ?? "?";
    ok(`Connected to ${bold(host(cfg.url))} ${dim(`(${Date.now() - t} ms)`)}`);
    console.log(`  ${bold(count)} memories stored`);
    console.log(`  key ${mask(cfg.key)} ${dim(`from ${cfg.from}`)}`);
  },

  async connect(args, flags) {
    const cfg = readConfig();
    const ids = args[0] ? [findClient(args[0])] : Object.keys(CLIENTS);
    const shown = flags["show-key"] ? cfg.key : mask(cfg.key);
    for (const id of ids) {
      const c = CLIENTS[id];
      console.log(`\n${bold(c.name)}  ${dim(c.howto)}\n`);
      console.log(c.snippet(cfg.url, shown).split("\n").map((l) => "  " + l).join("\n"));
    }
    console.log();
    if (flags.copy) {
      if (!args[0]) fail(`Say which tool to copy for, e.g. ${bold("ownmind connect vscode --copy")}`);
      if (!copy(CLIENTS[ids[0]].snippet(cfg.url, cfg.key))) fail("Couldn't reach the clipboard on this system.");
      ok(`Copied the ${CLIENTS[ids[0]].name} setup to your clipboard, ${bold("key included")}. Paste it; don't share it.`);
    } else if (!flags["show-key"]) {
      console.log(dim(`Key hidden. Add --copy to put the real setup on your clipboard, or --show-key to print it.`));
    }
  },

  async add(args) {
    if (!args[0]) fail(`Say which tool: ${bold("ownmind add vscode")}, ${bold("cursor")} or ${bold("claude-code")}.`);
    const cfg = readConfig();
    const id = findClient(args[0]);
    if (id === "claude-code") {
      for (const name of ["ownmind", OLD_NAME]) spawnSync("claude", ["mcp", "remove", name, "-s", "user"], { stdio: "ignore" });
      const r = spawnSync("claude", ["mcp", "add", "--transport", "http", "--scope", "user", "ownmind", cfg.url, "--header", `Authorization: Bearer ${cfg.key}`], { stdio: ["ignore", "ignore", "pipe"], encoding: "utf8" });
      if (r.error) fail("Couldn't run the claude command. Is Claude Code installed?");
      if (r.status !== 0) fail(`claude mcp add failed: ${r.stderr.trim()}`);
      ok("Added OwnMind to Claude Code for all your projects.");
      return ok(`Installed the ${installSkills().map((s) => `/${s}`).join(", ")} skill. ${dim("(Claude Code loads it in new chats)")}`);
    }
    const c = CLIENTS[id];
    if (!c.merge) fail(`${c.name} can't be set up automatically yet. Use: ownmind connect ${id} --copy`);
    const file = c.file();
    let current = {};
    if (fs.existsSync(file)) {
      const raw = fs.readFileSync(file, "utf8");
      try { current = raw.trim() ? JSON.parse(raw) : {}; }
      catch { fail(`${file} has comments or isn't plain JSON, so I won't rewrite it. Use: ownmind connect ${id} --copy`); }
      fs.copyFileSync(file, file + ".bak");
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const next = c.merge(current, cfg.url, cfg.key);
    for (const k of ["servers", "mcpServers"]) if (next[k]?.[OLD_NAME]) delete next[k][OLD_NAME]; // the entry from before the rename
    fs.writeFileSync(file, JSON.stringify(next, null, 2) + "\n", { mode: 0o600 });
    fs.chmodSync(file, 0o600); // it now holds your key: readable by you only, even if the file already existed
    ok(`Added OwnMind to ${c.name}. ${dim(file)}`);
    console.log(`  ${c.after}`);
  },

  async recall(args, flags) {
    const query = args.join(" ").trim();
    if (!query) fail(`What should I look for? e.g. ${bold('ownmind recall "coffee order"')}`);
    const a = { query, limit: Number(flags.limit ?? 10) };
    if (flags.category) a.category = flags.category;
    if (flags.also) a.alternatives = String(flags.also).split(",").map((t) => t.trim()).filter(Boolean).slice(0, 4);
    console.log(pretty(await tool(readConfig(), "recall", a)));
  },

  async remember(args, flags) {
    const content = args.join(" ").trim() || (!process.stdin.isTTY ? readStdin() : "");
    if (!content) fail(`What should I remember? e.g. ${bold('ownmind remember "I prefer dark mode"')}`);
    const title = flags.title ?? content.split(/\s+/).slice(0, 6).join(" ").replace(/[.,;:!?]+$/, "").slice(0, 60);
    const a = { content, title: title.length >= 2 ? title : "Note", source: SOURCE, category: flags.category ?? "fact", importance: Number(flags.importance ?? 3) };
    if (flags.tags) a.tags = String(flags.tags).split(",").map((t) => t.trim()).filter(Boolean);
    if (!CATEGORIES.includes(a.category)) fail(`Category must be one of: ${CATEGORIES.join(", ")}.`);
    console.log(pretty(await tool(readConfig(), "remember", a)));
  },

  async list(args, flags) {
    const a = { limit: Number(flags.limit ?? 20) };
    if (flags.category) a.category = flags.category;
    if (flags.tag) a.tag = flags.tag;
    console.log(pretty(await tool(readConfig(), "list_memories", a)));
  },

  async profile(args, flags) {
    const a = { limit: Number(flags.limit ?? 60) };
    if (args.length) a.context = args.join(" ");
    console.log(pretty(await tool(readConfig(), "get_profile", a)));
  },

  async get(args) {
    const ids = args.flatMap((a) => a.split(/[,\s]+/)).map((a) => Number(a.replace(/^#/, ""))).filter(Boolean);
    if (!ids.length || ids.some((id) => !Number.isInteger(id) || id < 1)) fail(`Which memories? e.g. ${bold("ownmind get 42 57")}`);
    console.log(pretty(await tool(readConfig(), "get_memory", { ids })));
  },

  // Lists pairs of memories that share a topic, for an AI to check for contradictions (see the README's Consolidation).
  async consolidate(args, flags) {
    const cfg = readConfig();
    if (flags.done) {
      const { checked_until } = await api(cfg, "POST", "consolidate/checked", { until: flags.done });
      return ok(`Marked as checked up to ${checked_until}. Next time only pairs that changed after that are listed.`);
    }
    const data = await api(cfg, "GET", `consolidate${flags.all ? "?all=1" : ""}`);
    if (flags.json) return console.log(JSON.stringify(data, null, 2));
    const day = (d) => String(d).slice(0, 10);
    const label = (m) => `#${m.id} ${m.title ?? ""} ${dim(`(${m.category}, ${m.provenance}, imp ${m.importance}, saved ${day(m.created_at)})`)}`;
    const scope = data.since ? `changed since ${data.since}` : "all memories";
    if (!data.pairs.length) return ok(`Nothing to check (${scope}).`);
    console.log(`${bold(`${data.pairs.length} pairs to check`)} ${dim(`(${scope}${data.complete ? "" : "; more next time"})`)}\n`);
    for (const p of data.pairs) console.log(`  ${p.similarity.toFixed(2)}  ${label(p.older)}\n        ${label(p.newer)}\n`);
    console.log(dim(`Read both with ownmind get, and if one contradicts the other, have an AI call update_memory on the current one with replaces.`));
    if (data.checked_until) console.log(dim(`When done: ownmind consolidate --done ${data.checked_until}`));
  },

  // Search by meaning: optional, because it sends memories and searches to Cloudflare.
  async embeddings(args, flags) {
    const sub = args[0] ?? "status";
    if (sub === "status") {
      const s = await api(readConfig(), "GET", "embeddings/status");
      if (!s.enabled) return console.log(`Search by meaning is ${bold("off")}. Turn it on with ${bold("ownmind embeddings on")}.`);
      ok(`Search by meaning is ${bold("on")} ${dim(`(${s.model})`)}`);
      console.log(`  ${bold(s.embedded)} of ${s.total} memories ready${s.embedded < s.total ? `. Do the rest now with ${bold("ownmind embeddings fill")}` : ""}`);
      return;
    }
    if (sub === "fill") return fillEmbeddings(readConfig());
    if (sub !== "on" && sub !== "off") fail(`Try ${bold("ownmind embeddings")}, or ${bold("on")}, ${bold("off")} or ${bold("fill")} after it.`);

    const dir = [args[1] && path.resolve(args[1]), savedConfig().dir, process.cwd()].filter(Boolean).find(isServerDir);
    if (!dir) fail(`Couldn't find your OwnMind folder. Run this inside it, or: ${bold(`ownmind embeddings ${sub} <folder>`)}`);
    const cfg = readConfig();

    if (sub === "off") {
      needNeon();
      writeEnvLocal(dir, { CLOUDFLARE_ACCOUNT_ID: "", CLOUDFLARE_API_TOKEN: "" });
      deploy(dir);
      ok("Search by meaning is off, and nothing more is sent to Cloudflare.");
      return console.log(dim("  The embeddings already made stay in your database, unused."));
    }

    const total = 4;
    console.log(`${bold("Turning on search by meaning")} ${dim(`(in ${dir})`)}`);
    console.log("  The text of every memory, and every search, will be sent to Cloudflare Workers AI to be turned into");
    console.log("  embeddings, using your own account. Its free daily allowance is far more than a personal memory needs.");
    if (!flags.yes && !/^y/i.test(await ask("  Go ahead? [y/N] ", { noTty: "Add --yes, --account-id and --token-stdin instead." }))) return console.log("Nothing changed.");
    needNeon();

    step(1, total, "Checking your Cloudflare account");
    const saved = (k) => readEnvLocal(dir).match(new RegExp(`^${k}=["']?([^"'\\n]+)`, "m"))?.[1].trim();
    const noTty = "Use --account-id and --token-stdin instead.";
    let account = flags["account-id"] ?? saved("CLOUDFLARE_ACCOUNT_ID");
    let token = flags["token-stdin"] ? readStdin() : saved("CLOUDFLARE_API_TOKEN");
    if (!account || !token) console.log(`  Find both at ${bold("https://dash.cloudflare.com/?to=/:account/ai/workers-ai")} under "Use REST API".`);
    account ??= await ask("  Account ID: ", { noTty });
    token ??= await ask("  API token (hidden): ", { secret: true, noTty });
    if (!/^[0-9a-f]{32}$/i.test(account)) fail("The account ID should be 32 letters and digits. Nothing changed.");
    if (!/^[\w-]+$/.test(token)) fail("That doesn't look like an API token. Nothing changed.");
    await checkCloudflare(account, token);
    writeEnvLocal(dir, { CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: token });
    ok("Cloudflare works. Saved to .env.local.");

    step(2, total, "Upgrading the database");
    if (!runNode("scripts/setup-db.mjs", [], dir).ok) fail("Couldn't upgrade the database. Fix the error above, then run this again.");

    step(3, total, "Deploying");
    deploy(dir);
    // The old version keeps answering for about 20 seconds.
    for (let i = 0; ; i++) {
      try { if ((await api(cfg, "GET", "embeddings/status")).enabled) break; }
      catch (e) { if (!(e instanceof CliError) || i >= 11) throw e; }
      if (i >= 11) fail(`Deployed, but the server still says it's off. Try ${bold("ownmind embeddings fill")} in a minute.`);
      await new Promise((r) => setTimeout(r, 5000));
    }
    ok("Deployed.");

    step(4, total, "Preparing the memories you already have");
    await fillEmbeddings(cfg);
    console.log(dim("  New and edited memories are done as they're saved."));
  },

  // Two-way sync between your memories and a folder in an Obsidian vault. Runs from the server folder.
  async sync(args, flags) {
    if (args[0] !== "obsidian") fail(`Try ${bold("ownmind sync obsidian")}.`);
    const dir = [savedConfig().dir, process.cwd()].filter(Boolean).find(isServerDir);
    if (!dir) fail(`Couldn't find your OwnMind folder. Run this inside it, or run ${bold("ownmind init")} first.`);
    const total = 5;
    console.log(`${bold("Setting up the Obsidian sync")} ${dim(`(from ${dir})`)}`);
    console.log(dim("Run this again any time: it picks up where it stopped."));

    step(1, total, "Choosing the vault folder");
    let target = flags.vault ?? args[1];
    if (!target) {
      const obsidianJson = process.platform === "darwin" ? path.join(os.homedir(), "Library", "Application Support", "obsidian", "obsidian.json")
        : process.platform === "win32" ? path.join(process.env.APPDATA ?? "", "obsidian", "obsidian.json")
        : path.join(CONFIG_HOME, "obsidian", "obsidian.json");
      let vaults = [];
      try { vaults = Object.values(JSON.parse(fs.readFileSync(obsidianJson, "utf8")).vaults ?? {}).map((v) => v.path).filter((p) => p && fs.existsSync(p)); } catch {}
      if (!vaults.length) fail(`Couldn't find an Obsidian vault. Pass one: ${bold("ownmind sync obsidian --vault /path/to/MyVault")}`);
      console.log("  Which vault should hold your memories?");
      target = vaults.length === 1 ? vaults[0] : await pick("Vault", vaults.map((v) => [v, v]));
    }
    target = path.resolve(target.replace(/^~(?=$|\/)/, os.homedir()));
    if (!fs.existsSync(target)) fail(`${target} doesn't exist.`);
    // A vault gets an OwnMind folder inside it. A folder you point at inside a vault is used as it is.
    const vaultDir = fs.existsSync(path.join(target, ".obsidian")) ? path.join(target, "OwnMind") : target;
    ok(`Notes will go in ${vaultDir}`);

    step(2, total, "Creating the limited database login");
    needNeon();
    if (!/^\s*memory_sync\b/m.test(run("neon", ["roles", "list"], { cwd: dir, capture: true }).out) && !run("neon", ["roles", "create", "--name", "memory_sync"], { cwd: dir, capture: true }).ok)
      fail("Couldn't create the memory_sync login. Fix the error above, then run this again.");
    if (!runNode("scripts/setup-db.mjs", ["--sync-role"], dir).ok) fail("Couldn't give the login access. Fix the error above, then run this again.");
    const conn = run("neon", ["connection-string", "--role-name", "memory_sync", "--database-name", "neondb"], { cwd: dir, capture: true }).out.trim().split("\n").pop() ?? "";
    if (!/^postgres(ql)?:\/\//.test(conn)) fail("Couldn't get the connection string for the memory_sync login.");

    step(3, total, "Installing the sync");
    const sync = copyObsidianSync(dir);
    if (!run("npm", ["install", "--omit=dev", "--no-audit", "--no-fund", "--loglevel=error"], { cwd: sync }).ok) fail(`npm install failed in ${sync}.`);
    const envFile = path.join(sync, ".env");
    fs.writeFileSync(envFile, `DATABASE_URL=${conn.replace("sslmode=require", "sslmode=verify-full")}\nVAULT_DIR=${vaultDir}\n`, { mode: 0o600 });
    fs.chmodSync(envFile, 0o600);
    ok(`Sync in ${sync}`);

    step(4, total, "Running it once");
    if (!runNode("sync.mjs", ["--dry-run"], sync).ok) fail("The preview failed. Fix the error above, then run this again.");
    if (!runNode("sync.mjs", [], sync).ok) fail("The sync failed. Fix the error above, then run this again.");

    step(5, total, "Running it every 5 minutes");
    if (flags["no-schedule"]) console.log(dim(`  Skipped. Run it by hand with: node ${path.join(sync, "sync.mjs")}`));
    else if (process.platform === "darwin") {
      if (!run("sh", [path.join(sync, "install-macos.sh")], { cwd: sync, shell: false }).ok) fail("Couldn't schedule it.");
    } else if (isWin) {
      console.log(`  Create a Task Scheduler task that runs ${bold(`node "${path.join(sync, "sync.mjs")}"`)} every 5 minutes.`);
    } else console.log(`  Add this cron entry: ${bold(`*/5 * * * * cd "${sync}" && node sync.mjs >> sync.log 2>&1`)}`);

    console.log(`\n${green("✓")} ${bold("Obsidian sync is set up.")}`);
    console.log(`  Notes   ${vaultDir}`);
    console.log(`  Sync    ${sync} ${dim("(update with: ownmind update)")}`);
  },

  async forget(args) {
    const id = Number(args[0]);
    if (!Number.isInteger(id) || id < 1) fail(`Which memory? e.g. ${bold("ownmind forget 42")}`);
    console.log(await tool(readConfig(), "forget", { id }));
  },

  async ui(args, flags) {
    const cfg = readConfig();
    if (!args[0]) {
      const url = uiUrl(cfg);
      if (openInBrowser(url)) ok(`Opened ${bold(url)} in your browser.`);
      else console.log(`Open this in your browser: ${bold(url)}`);
      return;
    }
    if (!["password", "passwd", "change-password"].includes(args[0]))
      fail(`Unknown command "ui ${args[0]}". Try ${bold("ownmind ui")} or ${bold("ownmind ui password")}.`);

    const noTty = "Pipe the password in with --password-stdin instead.";
    let pw;
    if (flags["password-stdin"]) pw = readStdin();
    else {
      pw = await ask("New web UI password (hidden): ", { secret: true, noTty });
      if (pw.length >= 12 && (await ask("Type it again: ", { secret: true, noTty })) !== pw)
        fail("The two passwords don't match. Nothing changed.");
    }
    if (pw.length < 12) fail("Use at least 12 characters. Nothing changed.");
    await setUiPassword(cfg, pw);
    ok("Web UI password changed. Anyone signed in has to sign in again.");
    console.log(dim("  From now on this password is used instead of UI_PASSWORD in .env.local."));
  },
};

const HELP = `${bold("ownmind")} ${dim(`v${VERSION}`)}  one long-term memory for all your AI tools

${bold("Set up")}
  ownmind init [folder]              create your own server on Neon, start to finish  ${dim("[--region]")}
  ownmind update [folder]            bring your server up to this version
  ownmind login                      save your server URL and key (asks for them)
  ownmind login --from-claude-code   reuse the OwnMind setup already in Claude Code
  ownmind login --from-env-local     use your own deployment's key (run in your OwnMind folder)
  ownmind status                     check the server and count your memories
  ownmind logout                     remove the saved key from this computer

${bold("Obsidian")}
  ownmind sync obsidian [vault]      two-way sync with an Obsidian vault, every 5 minutes  ${dim("[--vault --no-schedule]")}

${bold("Connect a tool")}
  ownmind connect [tool]             show the setup for a tool (key hidden)
  ownmind connect <tool> --copy      put the full setup on your clipboard
  ownmind add <tool>                 install OwnMind into the tool directly
  ${dim("tools: vscode (copilot), cursor, windsurf, claude-code, claude-ai, other")}

${bold("Use your memory")}
  ownmind recall <query>             search, e.g. ownmind recall "coffee order"  ${dim("[--also a,b --category --limit]")}
  ownmind get <id...>                read memories in full, e.g. ownmind get 42 57
  ownmind remember <text>            save a fact  ${dim("[--title --category --tags a,b --importance 1-5]")}
  ownmind list                       newest memories  ${dim("[--category --tag --limit]")}
  ownmind profile [context]          what every AI loads at the start of a chat
                                     ${dim('e.g. ownmind profile "fixing a Hono route"')}
  ownmind forget <id>                archive a memory (it can be restored)
  ownmind consolidate                memories that may contradict, for an AI to check  ${dim("[--json --all --done <time>]")}

${bold("Search by meaning")} ${dim("(optional; sends your memories to Cloudflare)")}
  ownmind embeddings                 is it on, and how many memories are ready
  ownmind embeddings on|off          turn it on or off  ${dim("[--account-id --token-stdin --yes]")}
  ownmind embeddings fill            prepare any memories still waiting

${bold("Web UI")}
  ownmind ui                         open the web UI in your browser
  ownmind ui password                change the web UI password  ${dim("[--password-stdin]")}

${dim("OWNMIND_URL and OWNMIND_KEY override the saved login.")}`;

async function main() {
  const { values: flags, positionals } = parseArgs({
    allowPositionals: true,
    strict: false,
    options: {
      help: { type: "boolean", short: "h" }, version: { type: "boolean", short: "v" },
      url: { type: "string" }, "key-stdin": { type: "boolean" }, "from-claude-code": { type: "boolean" }, "from-env-local": { type: "boolean" },
      copy: { type: "boolean", short: "c" }, "show-key": { type: "boolean" }, "password-stdin": { type: "boolean" },
      title: { type: "string" }, category: { type: "string" }, tags: { type: "string" }, tag: { type: "string" }, also: { type: "string" },
      done: { type: "string" }, json: { type: "boolean" }, all: { type: "boolean" },
      importance: { type: "string" }, limit: { type: "string" }, region: { type: "string" }, vault: { type: "string" }, "no-schedule": { type: "boolean" }, "org-id": { type: "string" },
      "account-id": { type: "string" }, "token-stdin": { type: "boolean" }, yes: { type: "boolean", short: "y" },
    },
  });
  if (flags.version) return console.log(VERSION);
  const [cmd, ...args] = positionals;
  if (!cmd || flags.help || cmd === "help") return console.log(HELP);
  const run = commands[cmd];
  if (!run) fail(`Unknown command "${cmd}". Run ${bold("ownmind help")}.`);
  await run(args, flags);
}

main().catch((e) => {
  if (e instanceof CliError) { console.error(`${red("✗")} ${e.message}`); process.exit(1); }
  console.error(e);
  process.exit(1);
});
