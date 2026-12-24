#!/usr/bin/env node
// Mokido & Live Canvas Multi-Tool Installer & Updater
// Author: Roman Kolganov
// License: MIT

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { readCodexServer, writeCodexServer, removeCodexServer } from "./install-codex.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const { computeCodeHash } = createRequire(import.meta.url)("./figma/lib/codehash.js");
const { buildLabel } = createRequire(import.meta.url)("./figma/lib/buildinfo.js");
const { portOwner, probePort, describeOwner } = createRequire(import.meta.url)("./figma/lib/port-owner.js");

// ==========================================================================
// ONE physical copy of the server/plugin, ~/.mokido/mcp, and every MCP config
// points at it. Up to 4.3 the installer also kept private copies under
// ~/.gemini/antigravity{,-ide}/mcp/ and the shared one under the pre-rename
// ~/.figma-mcp-bridge/mcp/. Three copies meant three places to go stale and
// several "Mokido" servers of different versions fighting for :8765, with the
// plugin asking to update because the master was the old one. Antigravity
// does not need its own copy: it writes its <tool>.json files into
// ~/.gemini/<app>/mcp/<server name>/ wherever the server itself lives.
// ==========================================================================
const CANONICAL_KEY = "canonical";

const COPILOT = "GitHub Copilot (VS Code, CLI)";
const CODEX = "Codex";

// ==========================================================================
// MCP server name in client configs. Up to 4.5 it was "figma", so Claude
// Code saw the tools as mcp__figma__* and they clashed with Figma's own MCP
// server, also usually named "figma". Now it is "mokido" (mcp__mokido__*).
// An entry under an old name is moved only when it is ours (our bridge
// token or our figma/index.js); a foreign "figma" server is left alone.
// ==========================================================================
const SERVER_KEY = "mokido";
const LEGACY_SERVER_KEYS = ["figma"];

/** True when a config entry is a Mokido server: it carries our bridge token
 * or runs a figma/index.js (our install layout). Figma's own MCP server is a
 * URL or another command and never matches. */
function isMokidoEntry(entry) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
  if (entry.env && typeof entry.env === "object" && "FIGMA_BRIDGE_TOKEN" in entry.env) return true;
  const args = Array.isArray(entry.args) ? entry.args : [];
  return args.some((a) => typeof a === "string" && /[\\/]figma[\\/]index\.js$/i.test(a));
}

/** Our entry in an mcpServers object: the new key first, then an old key
 * that holds our server. Returns { key, entry } or null. */
function findMokidoEntry(servers) {
  if (!servers || typeof servers !== "object") return null;
  if (servers[SERVER_KEY] && typeof servers[SERVER_KEY] === "object") return { key: SERVER_KEY, entry: servers[SERVER_KEY] };
  for (const key of LEGACY_SERVER_KEYS) {
    if (isMokidoEntry(servers[key])) return { key, entry: servers[key] };
  }
  return null;
}

/** Claude Code permission rules name the server: mcp__figma (whole server)
 * or mcp__figma__<tool>. Renames them to mcp__mokido... in the user settings
 * files, so tools allowed before the rename stay allowed. Called only when
 * no foreign "figma" server is left in ~/.claude.json, so the old rules can
 * only have meant ours. Returns the files changed. */
function migrateClaudePermissions(home) {
  const changed = [];
  const re = new RegExp("^mcp__(" + LEGACY_SERVER_KEYS.join("|") + ")(?=$|__|\\()");
  for (const name of ["settings.json", "settings.local.json"]) {
    const file = path.join(home, ".claude", name);
    if (!fs.existsSync(file)) continue;
    let data;
    try { data = readJson(file); } catch (e) {
      console.log(`[!] Skipping ${file}: could not read it (${e.message}).`);
      continue;
    }
    const perms = data?.permissions;
    if (!perms || typeof perms !== "object") continue;
    let touched = false;
    for (const list of ["allow", "ask", "deny"]) {
      if (!Array.isArray(perms[list])) continue;
      const next = [];
      for (const rule of perms[list]) {
        const renamed = typeof rule === "string" ? rule.replace(re, "mcp__" + SERVER_KEY) : rule;
        if (renamed !== rule) touched = true;
        if (!next.includes(renamed)) next.push(renamed);
      }
      perms[list] = next;
    }
    if (!touched) continue;
    try {
      fs.copyFileSync(file, `${file}.bak`);
      atomicWriteJson(file, data);
      changed.push(file);
      console.log(`[✓] Permission rules mcp__figma* renamed to mcp__${SERVER_KEY}* in ${file}`);
    } catch (e) {
      console.log(`[!] Failed to write ${file}: ${e.message}`);
    }
  }
  return changed;
}

/** Maps an install location key -> the directory its server+plugin copy
 * lives in. Only the canonical copy is installed now. */
function installLocations(home) {
  return {
    [CANONICAL_KEY]: path.join(home, ".mokido", "mcp"),
  };
}

/** Config files earlier versions wrote our entry into although no
 * client reads them: agy CLI reads ~/.gemini/config/mcp_config.json, its
 * antigravity-cli/ folder only gets tool schemas and conversations. */
function legacyConfigs(home) {
  return [path.join(home, ".gemini", "antigravity-cli", "mcp_config.json")];
}

/** Drops our entry (under the new or an old name) from a config nothing
 * reads; the file goes too when nothing else is left in it. */
function removeLegacyConfigEntry(configFile) {
  let data;
  try { data = readJson(configFile); } catch (e) { return false; }
  const keys = [SERVER_KEY, ...LEGACY_SERVER_KEYS].filter((k) => data?.mcpServers?.[k]);
  if (keys.length === 0) return false;
  for (const k of keys) delete data.mcpServers[k];
  try {
    const onlyEmptyServers = Object.keys(data).length === 1 && Object.keys(data.mcpServers).length === 0;
    if (onlyEmptyServers) fs.rmSync(configFile);
    else atomicWriteJson(configFile, data);
    return true;
  } catch (e) {
    console.log(`[!] Warning: could not clean ${configFile}: ${e.message}`);
    return false;
  }
}

/** Copies earlier versions installed and nothing references any more. An
 * --update removes the files install.mjs put there (see removeLegacyCopy). */
function legacyLocations(home) {
  return {
    antigravity: path.join(home, ".gemini", "antigravity", "mcp"),
    "antigravity-ide": path.join(home, ".gemini", "antigravity-ide", "mcp"),
    "figma-mcp-bridge": path.join(home, ".figma-mcp-bridge", "mcp"),
  };
}

/** Warn if the Node running this script is too old for the server's global
 * `fetch` (Node < 18 doesn't have it). No subprocess needed — this script
 * already runs inside the exact runtime that will run the server. */
function checkNodeVersion() {
  const major = parseInt(process.versions.node.split(".")[0], 10);
  if (major < 18) {
    console.log(`[!] Warning: Node.js v${process.versions.node} detected, but this server needs Node 18+ (uses global fetch).`);
    console.log("    Upgrade from https://nodejs.org before running the MCP server.");
    return false;
  }
  console.log(`[✓] Node.js runtime detected: v${process.versions.node}`);
  return true;
}

/** Finds every supported AI assistant MCP config file that already looks
 * installed, and which server copy each one should reference.
 *
 * Returns a list of {path, location} objects. A config is only included
 * when the *application's own* directory already exists — we don't want to
 * scatter mcp_config.json files for tools the user has never run. The one
 * exception is the Gemini fallback, added later if nothing else was
 * detected at all.
 *
 * `home` and `appdata` are explicit parameters rather than read from
 * os.homedir()/process.env internally, specifically so tests can point this
 * at a throwaway directory without any risk of touching the real machine's
 * actual MCP configs — a real install once got clobbered during manual
 * testing precisely because reaching for the real home dir/env inside a
 * helper defeats whatever a caller thinks it patched. `env` (COPILOT_HOME,
 * CODEX_HOME) is empty by default for the same reason. */
function getConfigTargets(home, appdata, env = {}) {
  const targets = [];

  const geminiRoot = path.join(home, ".gemini");
  if (fs.existsSync(path.join(geminiRoot, "antigravity"))) {
    targets.push({ path: path.join(geminiRoot, "antigravity", "mcp_config.json"), location: CANONICAL_KEY });
  }
  if (fs.existsSync(path.join(geminiRoot, "antigravity-ide"))) {
    targets.push({ path: path.join(geminiRoot, "antigravity-ide", "mcp_config.json"), location: CANONICAL_KEY });
  }
  if (fs.existsSync(path.join(geminiRoot, "config"))) {
    targets.push({ path: path.join(geminiRoot, "config", "mcp_config.json"), location: CANONICAL_KEY });
  }

  // Claude Desktop
  if (process.platform === "win32") {
    if (appdata) {
      const claudeDir = path.join(appdata, "Claude");
      if (fs.existsSync(claudeDir)) {
        targets.push({ path: path.join(claudeDir, "claude_desktop_config.json"), location: CANONICAL_KEY });
      }
    }
  } else if (process.platform === "darwin") {
    const claudeDir = path.join(home, "Library", "Application Support", "Claude");
    if (fs.existsSync(claudeDir)) {
      targets.push({ path: path.join(claudeDir, "claude_desktop_config.json"), location: CANONICAL_KEY });
    }
  } else {
    const claudeDir = path.join(home, ".config", "Claude");
    if (fs.existsSync(claudeDir)) {
      targets.push({ path: path.join(claudeDir, "claude_desktop_config.json"), location: CANONICAL_KEY });
    }
  }

  // Claude Code CLI. Its settings file lives directly at ~/.claude.json with
  // no dedicated directory, so existence of the FILE (not just $HOME) is
  // what tells us the tool has actually been run before.
  const claudeCodeConfig = path.join(home, ".claude.json");
  if (fs.existsSync(claudeCodeConfig)) {
    targets.push({ path: claudeCodeConfig, location: CANONICAL_KEY });
  }

  // Cursor
  if (fs.existsSync(path.join(home, ".cursor"))) {
    targets.push({ path: path.join(home, ".cursor", "mcp.json"), location: CANONICAL_KEY });
  }

  // Windsurf
  if (fs.existsSync(path.join(home, ".codeium", "windsurf"))) {
    targets.push({ path: path.join(home, ".codeium", "windsurf", "mcp_config.json"), location: CANONICAL_KEY });
  }

  // GitHub Copilot: VS Code and Copilot CLI read the same user file. VS Code
  // alone may not have made ~/.copilot yet, its own user folder counts too.
  const copilotRoot = env.COPILOT_HOME || path.join(home, ".copilot");
  const appSupport = process.platform === "win32" ? appdata
    : path.join(home, ...(process.platform === "darwin" ? ["Library", "Application Support"] : [".config"]));
  if (fs.existsSync(copilotRoot) || (appSupport && fs.existsSync(path.join(appSupport, "Code", "User")))) {
    targets.push({ path: path.join(copilotRoot, "mcp-config.json"), location: CANONICAL_KEY, client: COPILOT });
  }

  // Codex: the CLI, the IDE extension and the ChatGPT desktop app share it.
  const codexRoot = env.CODEX_HOME || path.join(home, ".codex");
  if (fs.existsSync(codexRoot)) {
    targets.push({ path: path.join(codexRoot, "config.toml"), location: CANONICAL_KEY, client: CODEX });
  }

  // Gemini CLI. Antigravity shares ~/.gemini, so only its settings file counts.
  const geminiSettings = path.join(geminiRoot, "settings.json");
  if (fs.existsSync(geminiSettings)) {
    targets.push({ path: geminiSettings, location: CANONICAL_KEY });
  }

  return targets;
}

/** The WebSocket/HTTP bridge on :8765 is shared by every agent's copy of
 * this server, but only one process ever binds the port; the rest proxy to
 * it. All of them — and the plugin copies install.mjs bakes a token into —
 * must agree on the SAME token, or the owning process rejects everyone
 * else's requests. Reuse whatever token is already configured anywhere (so
 * an --update doesn't invalidate a plugin the user already has open) before
 * generating a new one. */
function getOrCreateBridgeToken(home, existingTargets) {
  const tokenFile = path.join(home, ".mokido", "bridge_token.txt");
  for (const target of existingTargets) {
    const cfgPath = target.path;
    if (!fs.existsSync(cfgPath)) continue;
    try {
      const data = readJson(cfgPath);
      const token = findMokidoEntry(data?.mcpServers)?.entry?.env?.FIGMA_BRIDGE_TOKEN || "";
      if (token) {
        if (!fs.existsSync(tokenFile)) persistBridgeToken(tokenFile, token);
        return token;
      }
    } catch {
      continue;
    }
  }

  // The pre-rename ~/.figma-mcp-bridge file still counts, so moving to
  // ~/.mokido keeps the token an already-open plugin was built with.
  const legacyTokenFile = path.join(home, ".figma-mcp-bridge", "bridge_token.txt");
  for (const file of [tokenFile, legacyTokenFile]) {
    if (!fs.existsSync(file)) continue;
    try {
      const saved = fs.readFileSync(file, "utf-8").trim();
      if (saved) {
        if (file !== tokenFile) persistBridgeToken(tokenFile, saved);
        return saved;
      }
    } catch {
      // try the next file, then generate a new one
    }
  }

  const token = crypto.randomBytes(24).toString("hex");
  persistBridgeToken(tokenFile, token);
  return token;
}

function persistBridgeToken(tokenFile, token) {
  try {
    fs.mkdirSync(path.dirname(tokenFile), { recursive: true });
    fs.writeFileSync(tokenFile, token, "utf-8");
  } catch (e) {
    console.log(`[!] Warning: could not persist bridge token to ${tokenFile}: ${e.message}`);
  }
}

function listFilesRelative(root) {
  const result = new Set();
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) result.add(path.relative(root, full));
    }
  }
  if (fs.existsSync(root)) walk(root);
  return result;
}

/** Copies src over dst AND removes anything left behind by a previous
 * version (an old optimizer module, a retired schema) that could otherwise
 * still be `require()`-d by whatever else is in the directory.
 *
 * This deliberately never wipes the destination wholesale before copying.
 * An earlier version (in the Python predecessor of this script) did
 * rmtree(dst) then copytree(src, dst), and on Windows that routinely raised
 * a transient permission error mid-delete — a search indexer or antivirus
 * holds a handle open for a moment right after a file's content is gone but
 * before its directory entry can be removed. This is not hypothetical: it
 * reproduced on the very first real test, deleting index.js and every schema
 * out of a live install before failing partway through. Copying new/changed
 * files first (fs.cpSync never needs to remove anything) and only then
 * best-effort-deleting files that genuinely don't exist upstream anymore
 * means the common case — nothing removed upstream — never deletes the
 * destination wholesale, and the rare case degrades to "a stale file
 * survives one more update" instead of "the live install is missing files". */
function copyTreeClean(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  fs.cpSync(src, dst, { recursive: true });

  const srcFiles = listFilesRelative(src);
  const dstFiles = listFilesRelative(dst);

  for (const rel of dstFiles) {
    if (srcFiles.has(rel)) continue;
    try {
      fs.unlinkSync(path.join(dst, rel));
    } catch (e) {
      console.log(`[!] Warning: could not remove stale file ${path.join(dst, rel)}: ${e.message}`);
    }
  }

  // Clean up any directories that are now empty because their only contents
  // were stale files, deepest first so parents empty out in turn.
  const dirs = [];
  (function collect(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        const full = path.join(dir, entry.name);
        collect(full);
        dirs.push(full);
      }
    }
  })(dst);
  dirs.sort((a, b) => b.split(path.sep).length - a.split(path.sep).length);
  for (const d of dirs) {
    try {
      if (fs.readdirSync(d).length === 0) fs.rmdirSync(d);
    } catch {
      // not empty (race with something else) or already gone — fine either way
    }
  }
}

/** Bakes the shared bridge token into the installed copy of ui.html. The
 * plugin runs inside Figma's sandboxed iframe with no access to environment
 * variables, so this is the only way it learns the token the server
 * expects. */
function injectBridgeToken(pluginDir, token) {
  const uiPath = path.join(pluginDir, "ui.html");
  if (!fs.existsSync(uiPath)) return;
  let text = fs.readFileSync(uiPath, "utf-8");
  const marker = 'const BRIDGE_TOKEN = "";';
  if (!text.includes(marker)) {
    // Already patched by a previous install, or the source changed shape —
    // don't silently fail to secure the bridge.
    if (/const BRIDGE_TOKEN = "[0-9a-f]{10,}";/.test(text)) return;
    console.log(`[!] Warning: could not find the BRIDGE_TOKEN placeholder in ${uiPath}; plugin will run without a token.`);
    return;
  }
  text = text.replace(marker, `const BRIDGE_TOKEN = "${token}";`);
  fs.writeFileSync(uiPath, text, "utf-8");
}

/** A config as text, without the byte order mark Windows PowerShell puts in
 * front of UTF-8: neither JSON.parse nor several clients accept it. */
function readText(filePath) {
  return fs.readFileSync(filePath, "utf-8").replace(/^\ufeff/, "");
}

/** A config as JSON. An empty file, which some clients create and leave for
 * the user to fill, has nothing to lose and reads as {}. */
function readJson(filePath) {
  const text = readText(filePath);
  return text.trim() === "" ? {} : JSON.parse(text);
}

/** Keeps the previous version next to the file. An empty one is not worth
 * replacing an earlier backup with. */
function backUp(filePath) {
  if (readText(filePath).trim() !== "") fs.copyFileSync(filePath, `${filePath}.bak`);
}

/** Where a write to `filePath` has to land: configs kept in a dotfiles
 * repository are symlinks, and a rename over the link would replace it. */
function linkTarget(filePath) {
  try {
    return fs.realpathSync(filePath);
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
  try {
    return path.resolve(path.dirname(filePath), fs.readlinkSync(filePath)); // the target is not there yet
  } catch (e) {
    return filePath;
  }
}

/** Writes via a temp file + rename so a crash mid-write can never leave
 * the file half-written or truncated. */
function atomicWriteJson(filePath, data) {
  atomicWrite(filePath, JSON.stringify(data, null, 2));
}

function atomicWrite(filePath, text) {
  const target = linkTarget(filePath);
  const dir = path.dirname(target);
  fs.mkdirSync(dir, { recursive: true });
  // The new file takes over the permissions: a config with tokens is often 0600.
  const mode = fs.existsSync(target) ? fs.statSync(target).mode & 0o777 : undefined;
  const tmpPath = path.join(dir, `${path.basename(target)}.${process.pid}.${Date.now()}.tmp`);
  try {
    fs.writeFileSync(tmpPath, text, { encoding: "utf-8", mode });
    if (mode !== undefined && process.platform !== "win32") fs.chmodSync(tmpPath, mode);
    fs.renameSync(tmpPath, target);
  } catch (e) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // tmp file never got created — nothing to clean up
    }
    throw e;
  }
}

/** Best-effort commit hash of the cloned repo this installer is running
 * from. Returns null if it isn't a git checkout (e.g. downloaded as a zip)
 * or git isn't installed — callers must treat null as "unknown", not as a
 * commit that differs from everything. */
function getRepoCommit(pkgRoot) {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: pkgRoot,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return null;
  }
}

/** `git describe` of the checkout this installer runs from, only when the
 * package root IS the repository root (an npx copy sitting inside some other
 * repository must not borrow its tags). null when unknown. */
function getRepoDescribe(pkgRoot) {
  const git = (args) => execFileSync("git", args, { cwd: pkgRoot, encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  try {
    if (!samePath(git(["rev-parse", "--show-toplevel"]), pkgRoot)) return null;
    return git(["describe", "--tags", "--long", "--dirty", "--abbrev=7", "--match", "v[0-9]*"]);
  } catch {
    return null;
  }
}

/** Bakes the build label (T-140) into the installed ui.html, so the plugin
 * window shows 4.5.0-dev.58 + commit between releases. */
function injectPluginBuild(pluginDir, build) {
  const uiPath = path.join(pluginDir, "ui.html");
  if (!fs.existsSync(uiPath)) return;
  const text = fs.readFileSync(uiPath, "utf-8");
  const marker = 'const PLUGIN_BUILD = "";';
  if (!text.includes(marker)) return;
  fs.writeFileSync(uiPath, text.replace(marker, `const PLUGIN_BUILD = ${JSON.stringify(build)};`), "utf-8");
}

/** Records which commit an installed copy came from, so the server can
 * later notice when main has moved on. Lives beside figma/ and
 * figma-plugin/, not inside either — it's install metadata, not source. */
function writeVersionMarker(mcpDir, commit, build) {
  try {
    atomicWriteJson(path.join(mcpDir, "version.json"), { commit, build, installedAt: new Date().toISOString() });
  } catch (e) {
    console.log(`[!] Warning: could not write version marker in ${mcpDir}: ${e.message}`);
  }
}

function samePath(a, b) {
  const norm = (p) => {
    const r = path.resolve(p);
    return process.platform === "win32" ? r.toLowerCase() : r;
  };
  return norm(a) === norm(b);
}

/** Deletes what install.mjs put into an old install location, and nothing
 * else: ~/.gemini/<app>/mcp/ also holds other MCP servers, and Antigravity
 * keeps its own <tool>.json files inside mcp/figma/ (top-level non-.js files
 * there are left alone). A folder without our version.json or plugin
 * manifest is not ours and is skipped. A plugin copy Figma still loads is
 * refreshed instead of deleted, so the open plugin keeps connecting until it
 * is re-imported from ~/.mokido. Returns true when something was removed. */
function removeLegacyCopy(mcpDir, { keepPlugin = false, pkgRoot = __dirname, bridgeToken = "" } = {}) {
  const figmaDir = path.join(mcpDir, "figma");
  const pluginDir = path.join(mcpDir, "figma-plugin");
  const marker = path.join(mcpDir, "version.json");
  let pluginId = null;
  try { pluginId = JSON.parse(fs.readFileSync(path.join(pluginDir, "manifest.json"), "utf-8")).id; } catch (e) {}
  if (!fs.existsSync(marker) && pluginId !== PLUGIN_ID) return false;

  const rm = (p) => {
    try {
      fs.rmSync(p, { recursive: true, force: true });
    } catch (e) {
      console.log(`[!] Warning: could not remove ${p}: ${e.message}`);
    }
  };
  if (fs.existsSync(figmaDir)) {
    for (const entry of fs.readdirSync(figmaDir, { withFileTypes: true })) {
      if (entry.isDirectory() || entry.name.endsWith(".js")) rm(path.join(figmaDir, entry.name));
    }
    try { if (fs.readdirSync(figmaDir).length === 0) fs.rmdirSync(figmaDir); } catch (e) {}
  }
  if (keepPlugin) {
    copyTreeClean(path.join(pkgRoot, "figma-plugin"), pluginDir);
    injectBridgeToken(pluginDir, bridgeToken);
  } else {
    rm(pluginDir);
  }
  rm(marker);
  try { if (fs.readdirSync(mcpDir).length === 0) fs.rmdirSync(mcpDir); } catch (e) {}
  return true;
}

/** Removes `dir` when it holds nothing but the named leftover files. */
function removeIfOnlyLeftovers(dir, leftovers) {
  let entries;
  try { entries = fs.readdirSync(dir); } catch (e) { return; }
  if (!entries.every((name) => leftovers.includes(name))) return;
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {}
}

/** The name a person knows the config file by. */
function clientName(configFile, client) {
  if (client) return client;
  const p = configFile.split(path.sep).join("/");
  if (p.endsWith("/claude_desktop_config.json")) return "Claude Desktop";
  if (p.endsWith("/.claude.json")) return "Claude Code";
  if (p.endsWith("/.cursor/mcp.json")) return "Cursor";
  if (p.includes("/.codeium/windsurf/")) return "Windsurf";
  if (p.endsWith("/.gemini/settings.json")) return "Gemini CLI";
  if (p.includes("/.gemini/")) return "Antigravity";
  return configFile;
}

/** `command` for a client config. Apps started from the Dock or a desktop
 * menu do not get the shell's PATH, so with Node from nvm or Homebrew a bare
 * "node" fails there with ENOENT; they get a full path. On Windows apps see
 * the same PATH as a terminal, Claude Code and Gemini CLI start from one: they keep
 * "node", which also survives switching Node versions. A full path to an
 * existing Node that is already in the config stays. */
function nodeCommand(configFile, prevCommand, {
  platform = process.platform, execPath = process.execPath, pathEnv = process.env.PATH || "",
  exists = fs.existsSync, real = (p) => fs.realpathSync(p),
} = {}) {
  const p = platform === "win32" ? path.win32 : path.posix;
  if (typeof prevCommand === "string" && p.isAbsolute(prevCommand)
      && /^node(\.exe)?$/i.test(p.basename(prevCommand)) && exists(prevCommand)) return prevCommand;
  if (platform === "win32" || ["Claude Code", "Gemini CLI"].includes(clientName(configFile))) return "node";
  // execPath has links resolved: for Homebrew that is Cellar/node/<version>,
  // gone after the next upgrade. Prefer the PATH entry leading to the same
  // file, except fnm's folders, which live as long as one shell.
  for (const dir of pathEnv.split(p.delimiter)) {
    if (!p.isAbsolute(dir) || dir.includes("fnm_multishells") || dir.includes("node_modules")) continue;
    const candidate = p.join(dir, "node");
    try { if (exists(candidate) && real(candidate) === real(execPath)) return candidate; } catch (e) {}
  }
  return execPath;
}

/** Is the only client found the ~/.gemini/config folder an earlier run of this
 * installer made for want of a client? Antigravity itself leaves more there. */
function onlyOwnFallback(home, targets) {
  const root = path.join(home, ".gemini");
  if (targets.length !== 1 || !samePath(targets[0].path, path.join(root, "config", "mcp_config.json"))) return false;
  try {
    return fs.readdirSync(root).every((name) => name === "config")
      && fs.readdirSync(path.join(root, "config")).every((name) => /^mcp_config\.json(\.bak)?$/.test(name));
  } catch (e) {
    return false;
  }
}

/** What to do after a first install, for the system it ran on. `clients` are
 * the names of the clients registered; null when none was found and the entry
 * only went to `fallbackConfig`, empty when no config could be written. */
function nextSteps({ manifestPath, clients, fallbackConfig, platform = process.platform }) {
  const mac = platform === "darwin";
  const lines = [
    "Next steps:",
    "1. In Figma Desktop:",
    "   - Menu > Plugins > Development > Import plugin from manifest...",
    `   - Select: ${manifestPath}`,
  ];
  if (mac) lines.push("     (.mokido is a hidden folder: press Cmd + Shift + G in the file dialog and paste the path)");
  lines.push(
    "   - Menu > Plugins > Development > Mokido starts the plugin.",
    `     Next time ${mac ? "Cmd + Option + P" : "Ctrl + Alt + P"} runs it again.`,
  );
  if (clients && clients.length === 0) {
    lines.push("2. No client config could be changed: see the [!] lines above, fix the file, then run this installer again.");
  } else if (clients) {
    lines.push(`2. Restart ${clients.join(", ")} to load the new MCP tools.`);
  } else {
    lines.push(
      "2. No AI client this installer knows was found (Claude Desktop, Claude Code, Cursor, Windsurf, Antigravity, VS Code, Codex, Gemini CLI).",
      "   - Installed one of them later? Start it once, then run this installer again.",
      `   - Another MCP client: copy the "${SERVER_KEY}" entry into its config from`,
      `     ${fallbackConfig}`,
    );
  }
  return lines;
}

/** Our entry in Codex's config.toml. Returns true when the file was written. */
function registerInCodex(configFile, { indexJsPath, cliToken, bridgeToken }) {
  try {
    const exists = fs.existsSync(configFile);
    const text = exists ? readText(configFile) : "";
    const prev = readCodexServer(text, SERVER_KEY);
    const env = { FIGMA_BRIDGE_TOKEN: bridgeToken };
    if (cliToken) env.FIGMA_PERSONAL_ACCESS_TOKEN = cliToken;
    const next = writeCodexServer(text, SERVER_KEY, { command: nodeCommand(configFile, prev?.command), args: [indexJsPath], env });
    if (exists) backUp(configFile);
    atomicWrite(configFile, next);
    console.log(`[✓] MCP Config updated: ${configFile}`);
    return true;
  } catch (e) {
    console.log(`[!] Skipping ${configFile}: ${e.message}. Add the server by hand: codex mcp add ${SERVER_KEY} --env FIGMA_BRIDGE_TOKEN=<~/.mokido/bridge_token.txt> -- node "${indexJsPath}"`);
    return false;
  }
}

function installOrUpdate({ token = "", isUpdate = false, home, appdata, env } = {}) {
  env = env ?? (home === undefined ? process.env : {});
  home = home ?? os.homedir();
  appdata = appdata !== undefined ? appdata : process.env.APPDATA;
  const pkgRoot = __dirname;
  const actionStr = isUpdate ? "updated" : "installed";

  // 1. Figure out which config targets exist BEFORE writing anything, so we
  // can look up any already-configured bridge token from them.
  const targets = getConfigTargets(home, appdata, env);
  const noClientFound = targets.length === 0 || onlyOwnFallback(home, targets);
  const registeredConfigs = [];
  if (targets.length === 0) {
    targets.push({ path: path.join(home, ".gemini", "config", "mcp_config.json"), location: CANONICAL_KEY });
  }

  const bridgeToken = getOrCreateBridgeToken(home, targets);

  // 2. Copy the server + plugin into every location referenced by at least
  // one detected config, always including the canonical shared copy.
  const locations = installLocations(home);
  const neededLocations = new Set([...targets.map((t) => t.location), CANONICAL_KEY]);
  const repoCommit = getRepoCommit(pkgRoot);
  const pkgVersion = JSON.parse(fs.readFileSync(path.join(pkgRoot, "package.json"), "utf-8")).version;
  const build = buildLabel(pkgVersion, getRepoDescribe(pkgRoot));

  const indexJsPaths = {};
  for (const locKey of neededLocations) {
    const mcpDir = locations[locKey];
    const targetFigma = path.join(mcpDir, "figma");
    const targetPlugin = path.join(mcpDir, "figma-plugin");

    copyTreeClean(path.join(pkgRoot, "figma"), targetFigma);
    copyTreeClean(path.join(pkgRoot, "figma-plugin"), targetPlugin);
    injectBridgeToken(targetPlugin, bridgeToken);
    if (build !== pkgVersion) injectPluginBuild(targetPlugin, build);
    writeVersionMarker(mcpDir, repoCommit, build);

    indexJsPaths[locKey] = path.join(targetFigma, "index.js").split(path.sep).join("/");
    console.log(`[✓] MCP Server + Plugin ${actionStr} (${locKey}): ${mcpDir}${build !== pkgVersion ? ` (build ${build})` : ""}`);
  }

  // 3. Update MCP config files, each pointing at its own server copy.
  const cliToken = token.trim();
  let claudeCodeClean = false;

  for (const target of targets) {
    const configFile = target.path;
    const indexJsPath = indexJsPaths[target.location];

    if (target.client === CODEX) {
      if (registerInCodex(configFile, { indexJsPath, cliToken, bridgeToken })) registeredConfigs.push(target);
      continue;
    }

    let configData = { mcpServers: {} };
    if (fs.existsSync(configFile)) {
      try {
        configData = readJson(configFile);
      } catch (e) {
        // A config we cannot parse must NOT be blindly overwritten — writing
        // a fresh {"mcpServers": {"mokido": ...}} over it would silently
        // destroy every other MCP server (and any other settings) the user
        // had configured there.
        console.log(
          `[!] Skipping ${configFile}: could not read it (${e.message}). ` +
            `Fix or remove the file, then re-run install.mjs to add the mokido server.`
        );
        continue;
      }
    }

    if (typeof configData !== "object" || configData === null || Array.isArray(configData)) {
      console.log(`[!] Skipping ${configFile}: root of the file is not a JSON object.`);
      continue;
    }

    if (typeof configData.mcpServers !== "object" || configData.mcpServers === null || Array.isArray(configData.mcpServers)) {
      configData.mcpServers = {};
    }

    // Our entry, maybe still under the old "figma" name (T-141). Its
    // personal access token, extra env vars and client keys (Antigravity's
    // disabledTools and the like) carry over to the "mokido" entry.
    const servers = configData.mcpServers;
    const found = findMokidoEntry(servers);
    const { command: prevCommand, args: _a, env: prevEnv, ...prevExtra } = found?.entry || {};
    let finalToken = cliToken;
    if (!finalToken) finalToken = prevEnv?.FIGMA_PERSONAL_ACCESS_TOKEN || "";

    const entry = {
      ...(target.client === COPILOT ? { type: "stdio", tools: ["*"] } : {}),
      ...prevExtra,
      command: nodeCommand(configFile, prevCommand),
      args: [indexJsPath],
      env: {
        ...(prevEnv && typeof prevEnv === "object" ? prevEnv : {}),
        FIGMA_PERSONAL_ACCESS_TOKEN: finalToken,
        FIGMA_BRIDGE_TOKEN: bridgeToken,
      },
    };
    const moved = [];
    for (const key of LEGACY_SERVER_KEYS) {
      if (isMokidoEntry(servers[key])) { delete servers[key]; moved.push(key); }
    }
    servers[SERVER_KEY] = entry;
    if (moved.length) console.log(`[✓] Server entry renamed ${moved.join(", ")} -> ${SERVER_KEY} in ${configFile} (tools are now mcp__${SERVER_KEY}__*)`);
    if (path.basename(configFile) === ".claude.json" && !LEGACY_SERVER_KEYS.some((k) => servers[k])) claudeCodeClean = true;

    try {
      // Back up whatever was there before touching it — this file may hold
      // unrelated settings and other MCP servers.
      if (fs.existsSync(configFile)) backUp(configFile);
      atomicWriteJson(configFile, configData);
      registeredConfigs.push(target);
      console.log(`[✓] MCP Config updated: ${configFile}`);
    } catch (e) {
      console.log(`[!] Failed to write ${configFile}: ${e.message}`);
    }
  }

  // Claude Code permission rules follow the server's new name, unless a
  // foreign "figma" server is still in ~/.claude.json and may own them.
  if (claudeCodeClean) migrateClaudePermissions(home);

  // 4. Remove the copies older versions installed, now that no config we
  // wrote points at them.
  const registered = findBridgePluginRegistrations(figmaSettingsPath(home, appdata)) || [];
  for (const [locKey, mcpDir] of Object.entries(legacyLocations(home))) {
    const pluginDir = path.join(mcpDir, "figma-plugin");
    const pluginInUse = registered.some((p) => samePath(path.dirname(p), pluginDir));
    if (removeLegacyCopy(mcpDir, { keepPlugin: pluginInUse, pkgRoot, bridgeToken })) {
      console.log(`[✓] Old copy removed (${locKey}): ${mcpDir}` + (pluginInUse ? " (plugin kept until Figma re-imports it)" : ""));
    }
  }
  for (const cfg of legacyConfigs(home)) {
    if (removeLegacyConfigEntry(cfg)) console.log(`[✓] Unused config cleaned: ${cfg}`);
  }
  removeIfOnlyLeftovers(path.join(home, ".figma-mcp-bridge"), ["bridge_token.txt", "update-check.json"]);

  const canonicalPlugin = path.join(locations[CANONICAL_KEY], "figma-plugin");
  const manifestPath = path.join(canonicalPlugin, "manifest.json");

  console.log("\n==================================================");
  if (isUpdate) {
    console.log("\u{1F389} Mokido successfully updated!");
    console.log("==================================================");
    console.log("1. In Figma: Close and re-open the plugin (or press Ctrl + Alt + P / Cmd + Option + P).");
    console.log("2. In your AI IDE: Restart the session to apply any server changes.");
  } else {
    console.log("\u{1F389} Mokido successfully installed!");
    console.log("==================================================");
    const clients = noClientFound ? null : [...new Set(registeredConfigs.map((t) => clientName(t.path, t.client)))];
    console.log(nextSteps({ manifestPath, clients, fallbackConfig: targets[0].path }).join("\n"));
  }
  console.log("==================================================");
  reportFigmaPluginRegistration(home, appdata);
}

/** Takes our entry out of one client config. Returns { removed, hadPat };
 * throws when the file may still name Mokido but cannot be edited. */
function unregister(configFile, client) {
  const text = readText(configFile);
  let next, pat;
  try {
    if (client === CODEX) {
      const server = readCodexServer(text, SERVER_KEY);
      if (!server) return { removed: false };
      pat = server.env.FIGMA_PERSONAL_ACCESS_TOKEN;
      next = removeCodexServer(text, SERVER_KEY);
    } else {
      const data = readJson(configFile);
      const servers = data?.mcpServers;
      const keys = [SERVER_KEY, ...LEGACY_SERVER_KEYS].filter((k) => servers?.[k] && (k === SERVER_KEY || isMokidoEntry(servers[k])));
      if (keys.length === 0) return { removed: false };
      pat = keys.some((k) => servers[k].env?.FIGMA_PERSONAL_ACCESS_TOKEN);
      for (const k of keys) delete servers[k];
      next = JSON.stringify(data, null, 2);
    }
  } catch (e) {
    if (!/mokido|FIGMA_BRIDGE_TOKEN/i.test(text)) return { removed: false }; // broken, but not our business
    throw e;
  }
  backUp(configFile);
  atomicWrite(configFile, next);
  return { removed: true, hadPat: !!pat };
}

/** The reverse of installOrUpdate: our entry leaves every client config, then
 * the files this installer and the server wrote are deleted. Anything else in
 * those folders stays and is named. Returns false when something of ours is
 * left behind. */
function uninstall({ home, appdata, env } = {}) {
  env = env ?? (home === undefined ? process.env : {});
  home = home ?? os.homedir();
  appdata = appdata !== undefined ? appdata : process.env.APPDATA;
  const clients = new Set();
  let clean = true;
  let done = false;
  let hadPat = false;
  const pluginImported = (findBridgePluginRegistrations(figmaSettingsPath(home, appdata)) || []).length > 0;

  const found = getConfigTargets(home, appdata, env);
  const ownFallback = onlyOwnFallback(home, found) ? found[0].path : null;
  const targets = [...found, ...legacyConfigs(home).map((p) => ({ path: p }))];
  for (const { path: configFile, client } of targets) {
    if (!fs.existsSync(configFile)) continue;
    try {
      const result = unregister(configFile, client);
      if (!result.removed) continue;
      done = true;
      hadPat = hadPat || result.hadPat;
      clients.add(clientName(configFile, client));
      console.log(`[✓] Entry removed: ${configFile}`);
    } catch (e) {
      clean = false;
      console.log(`[!] Could not edit ${configFile}: ${e.message}. Remove the "${SERVER_KEY}" server from it by hand.`);
    }
  }

  // The config an install without any client made for itself goes too.
  if (ownFallback && done && fs.readFileSync(ownFallback, "utf-8").replace(/\s/g, "") === '{"mcpServers":{}}') {
    for (const p of [ownFallback, `${ownFallback}.bak`]) fs.rmSync(p, { force: true });
    for (const dir of [path.dirname(ownFallback), path.join(home, ".gemini")]) {
      try { fs.rmdirSync(dir); } catch (e) {} // only when empty
    }
  }

  const remove = (p) => {
    const stat = fs.lstatSync(p, { throwIfNoEntry: false });
    if (!stat) return;
    try {
      // A link (a developer's checkout) goes, what it points at stays.
      if (stat.isSymbolicLink()) fs.unlinkSync(p);
      else fs.rmSync(p, { recursive: true });
      done = true;
    } catch (e) {
      clean = false;
      console.log(`[!] Could not remove ${p}: ${e.message}`);
    }
  };
  for (const mcpDir of Object.values(legacyLocations(home))) {
    if (removeLegacyCopy(mcpDir)) done = true;
  }
  removeIfOnlyLeftovers(path.join(home, ".figma-mcp-bridge"), ["bridge_token.txt", "update-check.json"]);
  const mcpDir = installLocations(home)[CANONICAL_KEY];
  const root = path.dirname(mcpDir);
  if (fs.lstatSync(mcpDir, { throwIfNoEntry: false })?.isSymbolicLink()) remove(mcpDir);
  else for (const name of ["figma", "figma-plugin", "version.json"]) remove(path.join(mcpDir, name));
  for (const name of ["bridge_token.txt", "update-check.json"]) remove(path.join(root, name));
  for (const dir of [mcpDir, root]) {
    try { fs.rmdirSync(dir); } catch (e) {} // only when empty
  }
  if (!fs.existsSync(root)) {
    if (done) console.log(`[✓] Files removed: ${root}`);
  } else if (clean) {
    const left = [root, mcpDir].flatMap((dir) => {
      try { return fs.readdirSync(dir).map((name) => path.join(dir, name)); } catch (e) { return []; }
    }).filter((p) => p !== mcpDir);
    console.log(`[*] Not written by this installer, left in place: ${left.join(", ")}`);
  }

  if (!done && clean) {
    console.log("Nothing to remove: Mokido is not installed for this user.");
    return true;
  }
  console.log(clean ? "\nMokido is removed." : "\nMokido is removed only in part: see the [!] lines above.");
  if (clients.size) console.log(`- Restart ${[...clients].join(", ")}: a server that is already running stops with them.`);
  if (pluginImported) console.log("- Figma keeps its own list of development plugins: remove Mokido from it there.");
  if (hadPat) console.log("- Your Figma personal access token was in these configs and is still in their .bak copies. Not used elsewhere? Revoke it in the Figma settings.");
  return clean;
}

// ==========================================================================
// Which plugin copy Figma actually runs. Figma Desktop remembers every
// imported dev plugin in its settings.json (localFileExtensions[].manifestPath)
// and loads it from exactly there. Only the copies this installer writes carry
// the bridge token, so a registration pointing anywhere else — typically the
// repository checkout, imported by hand — can never connect. Agents that only
// saw "not connected" have "fixed" that by writing the token into the repo's
// ui.html; saying where Figma looks, and what to import instead, prevents it.
// ==========================================================================
const PLUGIN_ID = "antigravity-figma-bridge";

function figmaSettingsPath(home, appdata) {
  if (process.platform === "win32") return appdata ? path.join(appdata, "Figma", "settings.json") : null;
  if (process.platform === "darwin") return path.join(home, "Library", "Application Support", "Figma", "settings.json");
  return path.join(home, ".config", "Figma", "settings.json"); // unofficial Linux builds
}

/** Manifest paths Figma has registered for this plugin, or null when Figma's
 * settings can't be found/read (Figma not installed, unknown layout). */
function findBridgePluginRegistrations(settingsPath) {
  if (!settingsPath || !fs.existsSync(settingsPath)) return null;
  let data;
  try {
    data = JSON.parse(fs.readFileSync(settingsPath, "utf-8"));
  } catch (e) {
    return null;
  }
  const entries = Array.isArray(data?.localFileExtensions) ? data.localFileExtensions : [];
  const found = [];
  for (const entry of entries) {
    const manifestPath = entry?.manifestPath;
    if (typeof manifestPath !== "string") continue;
    let id = null;
    try { id = JSON.parse(fs.readFileSync(manifestPath, "utf-8")).id; } catch (e) {}
    // A manifest that no longer exists can still be ours if it sat in a figma-plugin/ folder.
    if (id === PLUGIN_ID || (id === null && /figma-plugin[\\/]manifest\.json$/i.test(manifestPath))) {
      found.push(manifestPath);
    }
  }
  return found;
}

/** -> { status: "ok" | "wrong" | "none" | "unknown", registered, wrong, manifest } */
function checkFigmaPluginRegistration(home, appdata) {
  const locations = installLocations(home);
  const manifest = path.join(locations[CANONICAL_KEY], "figma-plugin", "manifest.json");
  const registered = findBridgePluginRegistrations(figmaSettingsPath(home, appdata));
  if (registered === null) return { status: "unknown", registered: [], wrong: [], manifest };
  if (registered.length === 0) return { status: "none", registered, wrong: [], manifest };
  const installedDirs = Object.values(locations).map((dir) => path.join(dir, "figma-plugin"));
  const legacyDirs = Object.values(legacyLocations(home)).map((dir) => path.join(dir, "figma-plugin"));
  const isIn = (dirs) => (p) => dirs.some((d) => samePath(path.dirname(p), d));
  const wrong = registered.filter((p) => !isIn(installedDirs)(p));
  const legacy = wrong.filter(isIn(legacyDirs));
  return { status: wrong.length ? "wrong" : "ok", registered, wrong, legacy, manifest };
}

function reportFigmaPluginRegistration(home, appdata) {
  const reg = checkFigmaPluginRegistration(home, appdata);
  if (reg.status === "wrong") {
    for (const p of reg.wrong) {
      console.log(`[!] Figma loads the 'Mokido' plugin from ${p}`);
    }
    if (reg.legacy.length === reg.wrong.length) {
      console.log("    That is the old install folder: it still works, but the next updates go to ~/.mokido.");
    } else {
      console.log("    That copy was not written by install.mjs, so it has no bridge token and cannot connect.");
    }
    console.log("    In Figma: Plugins > Development > Import plugin from manifest... >");
    console.log(`      ${reg.manifest}`);
    console.log("    then remove the old entry. Never paste the token into that copy's ui.html.");
  } else if (reg.status === "ok") {
    console.log(`[✓] Figma runs the installed plugin copy: ${reg.registered.join(", ")}`);
  } else if (reg.status === "none") {
    console.log(`[*] Figma has no 'Mokido' plugin imported yet — import ${reg.manifest}`);
  }
  return reg;
}

function runDoctor(home, appdata, env) {
  env = env ?? (home === undefined ? process.env : {});
  console.log("==================================================");
  console.log("\u{1FA7A} Mokido Diagnostic Report");
  console.log("==================================================");
  checkNodeVersion();
  home = home ?? os.homedir();
  appdata = appdata !== undefined ? appdata : process.env.APPDATA;
  const locations = installLocations(home);

  for (const [locKey, mcpDir] of Object.entries(locations)) {
    const targetFigma = path.join(mcpDir, "figma");
    const targetPlugin = path.join(mcpDir, "figma-plugin");
    console.log(`[*] [${locKey}] Server Path: ${targetFigma} ${fs.existsSync(targetFigma) ? "[EXISTS]" : "[NOT INSTALLED]"}`);
    console.log(`[*] [${locKey}] Plugin Path: ${targetPlugin} ${fs.existsSync(targetPlugin) ? "[EXISTS]" : "[NOT INSTALLED]"}`);
  }
  for (const [locKey, mcpDir] of Object.entries(legacyLocations(home))) {
    if (fs.existsSync(path.join(mcpDir, "figma", "index.js")) || fs.existsSync(path.join(mcpDir, "figma-plugin"))) {
      console.log(`[!] [${locKey}] Old copy still on disk: ${mcpDir} (run install.mjs --update to remove it)`);
    }
  }

  const configs = getConfigTargets(home, appdata, env);
  console.log("\n[*] Detected MCP Config Targets:");
  if (configs.length === 0) {
    console.log("  (none detected — run install.mjs to create one)");
  }
  for (const target of configs) {
    const cfg = target.path;
    if (fs.existsSync(cfg)) {
      try {
        const text = readText(cfg);
        const found = target.client === CODEX
          ? { key: SERVER_KEY, entry: readCodexServer(text, SERVER_KEY) }
          : findMokidoEntry(readJson(cfg)?.mcpServers);
        const figmaEntry = found?.entry || {};
        const hasFigma = Object.keys(figmaEntry).length > 0;
        const pat = figmaEntry.env?.FIGMA_PERSONAL_ACCESS_TOKEN || "";
        const bridgeTok = figmaEntry.env?.FIGMA_BRIDGE_TOKEN || "";
        if (found && found.key !== SERVER_KEY) {
          console.log(`  [!] ${cfg}: Mokido is still under the old name "${found.key}" (run install.mjs --update to rename it to "${SERVER_KEY}")`);
        }
        const cmd = figmaEntry.command;
        if (typeof cmd === "string" && path.isAbsolute(cmd) && !fs.existsSync(cmd)) {
          console.log(`  [!] ${cfg}: Node is gone from ${cmd}, the server cannot start (run install.mjs --update to fix the path)`);
        }
        const tokStatus = pat ? "PAT configured" : "no PAT (Live canvas only)";
        const bridgeStatus = bridgeTok ? "bridge token set" : "NO bridge token (insecure)";
        console.log(`  - ${cfg} [${target.location}] (${SERVER_KEY} entry: ${hasFigma ? "YES" : "NO"}, ${tokStatus}, ${bridgeStatus})`);
      } catch (e) {
        console.log(`  - ${cfg} (Error reading: ${e.message})`);
      }
    } else {
      console.log(`  - ${cfg} [NOT CREATED YET]`);
    }
  }
  console.log("\n[*] Figma plugin registration:");
  if (reportFigmaPluginRegistration(home, appdata).status === "unknown") {
    console.log("  (Figma Desktop settings not found — import the plugin manually)");
  }
  console.log("==================================================");
}

/** Only one server process owns :8765 (the "master"); the others proxy to it.
 * A master started before this --update keeps running the old code from
 * memory, so the plugin keeps saying "Update needed" although the files on
 * disk are new. Ask the running master for its version and say which
 * process to restart. fetchStatus/findPid are injectable for tests. */
async function checkRunningServer({ port = 8765, token = "", expectedVersion = "", expectedCodeHash = "", fetchStatus, findPid } = {}) {
  fetchStatus = fetchStatus || (async () => {
    const res = await fetch(`http://127.0.0.1:${port}/status`, {
      headers: token ? { "X-Bridge-Token": token } : {},
      signal: AbortSignal.timeout(1500),
    });
    if (!res.ok) return { httpStatus: res.status };
    return res.json();
  });
  findPid = findPid || (() => findListeningPid(port));
  let status;
  try {
    status = await fetchStatus();
  } catch {
    return { status: "none" };
  }
  if (!status || !status.serverVersion) return { status: "unknown", httpStatus: status && status.httpStatus };
  const version = status.serverVersion;
  // Same version is not enough: 4.4.0 before and after an update is the same
  // number. A master without codeHash predates the check, so it is old code too.
  const versionDiffers = !!expectedVersion && version !== expectedVersion;
  const codeDiffers = !!expectedCodeHash && status.codeHash !== expectedCodeHash;
  if (!versionDiffers && !codeDiffers) return { status: "ok", version, codeHash: status.codeHash || "" };
  let pid = status.pid || null;
  if (!pid) {
    try { pid = findPid() || null; } catch { pid = null; }
  }
  return { status: "stale", version, pid, reason: versionDiffers ? "version" : "code", codeHash: status.codeHash || "", expectedCodeHash };
}

/** PID listening on the port, best effort (masters before 4.4.0 don't report it in /status). */
function findListeningPid(port) {
  if (process.platform === "win32") {
    const out = execFileSync("netstat", ["-ano", "-p", "TCP"], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] });
    for (const line of out.split(/\r?\n/)) {
      const cols = line.trim().split(/\s+/);
      if (cols.length >= 5 && cols[1].endsWith(":" + port) && cols[3] === "LISTENING") return Number(cols[4]) || null;
    }
    return null;
  }
  const out = execFileSync("lsof", ["-tiTCP:" + port, "-sTCP:LISTEN"], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] });
  return Number(out.trim().split(/\s+/)[0]) || null;
}

function reportRunningServer(result, expectedVersion) {
  if (result.status === "stale") {
    console.log(`[!] A Mokido server v${result.version} is still running${result.pid ? ` (PID ${result.pid})` : ""} and holds port 8765;`);
    if (result.reason === "code") {
      console.log(`    The version is the same (v${expectedVersion}) but the code is not the code on disk (running ${result.codeHash || "no code hash: older build"}, on disk ${result.expectedCodeHash}).`);
      console.log("    Measurements taken now would run on the OLD code.");
    } else {
      console.log(`    it was started before this update, so the plugin will report it instead of v${expectedVersion}.`);
    }
    console.log("    Restart the MCP server in the agent session that started it (Claude Code: /mcp > mokido > Reconnect),");
    console.log(`    or close that session${result.pid ? `, or stop the process: ${process.platform === "win32" ? `taskkill /PID ${result.pid}` : `kill ${result.pid}`}` : ""}.`);
  } else if (result.status === "ok") {
    console.log(`[✓] Running server on port 8765 is v${result.version}${result.codeHash ? ` (code ${result.codeHash})` : ""}`);
  }
}

/** Says who holds the bridge port when it is not Mokido. Returns the probe result. */
async function reportPort(port, token) {
  const who = await probePort(port, token);
  if (who === "stranger" || who === "silent") {
    console.log(`[!] ${describeOwner(port, who, await portOwner(port))}`);
    console.log("    The plugin cannot connect until the port is free: close that program or change its port.");
  }
  return who;
}

const USAGE = `Usage: npx mokido [options]        (from a clone: node install.mjs [options])

  (no options)      install the server and the plugin, register them in the MCP clients found
  --update          replace the installed copy with this one, keep tokens and settings
  --doctor          check the installation, change nothing
  --uninstall       remove Mokido from the client configs and delete its files
  --token <token>   save a Figma personal access token for the cloud REST tools
  --help, -h        show this text`;

/** Anything not listed in USAGE goes to args.errors: a typo must never run a full install. */
function parseArgs(argv) {
  const args = { token: "", update: false, doctor: false, uninstall: false, help: false, errors: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--token") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) args.errors.push("--token needs a value");
      else { args.token = value; i++; }
    } else if (a.startsWith("--token=")) {
      args.token = a.slice("--token=".length);
    } else if (a === "--update") {
      args.update = true;
    } else if (a === "--doctor") {
      args.doctor = true;
    } else if (a === "--uninstall") {
      args.uninstall = true;
    } else if (a === "--help" || a === "-h") {
      args.help = true;
    } else {
      args.errors.push(`Unknown argument: ${a}`);
    }
  }
  if (args.uninstall && (args.update || args.doctor || args.token)) args.errors.push("--uninstall goes alone, without other options");
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  if (args.help) {
    console.log(USAGE);
    return;
  }
  if (args.errors.length > 0) {
    console.error(`${args.errors.join("\n")}\nNothing was changed.\n\n${USAGE}`);
    process.exitCode = 2;
    return;
  }

  if (args.doctor) {
    runDoctor();
    const port = Number(process.env.FIGMA_BRIDGE_PORT) || 8765;
    const who = await reportPort(port, savedBridgeToken());
    if (who === "none") console.log(`[✓] Port ${port} is free (the server takes it when an AI client starts it)`);
    if (who === "mokido") console.log(`[✓] Port ${port} is held by a Mokido server`);
    return;
  }
  if (args.uninstall) {
    if (!uninstall()) process.exitCode = 1;
    return;
  }

  console.log("==================================================");
  console.log(`⚡ ${args.update ? "Updating" : "Installing"} Mokido + Visual Feedback Loop`);
  console.log("==================================================");

  checkNodeVersion();
  installOrUpdate({ token: args.token, isUpdate: args.update });
  const token = savedBridgeToken();
  const expectedVersion = JSON.parse(fs.readFileSync(path.join(__dirname, "package.json"), "utf-8")).version;
  reportRunningServer(await checkRunningServer({ token, expectedVersion, expectedCodeHash: computeCodeHash(path.join(__dirname, "figma")) }), expectedVersion);
  await reportPort(8765, token);
}

function savedBridgeToken() {
  const tokenFile = path.join(os.homedir(), ".mokido", "bridge_token.txt");
  return fs.existsSync(tokenFile) ? fs.readFileSync(tokenFile, "utf-8").trim() : "";
}

/** Is this file the script Node was started with? npm on macOS and Linux
 * starts it through a symlink (node_modules/.bin/mokido): argv[1] is then the
 * link while import.meta.url is the real file, so both are resolved first. */
function isMainScript(argv1, moduleUrl = import.meta.url) {
  if (!argv1) return false;
  const real = (p) => {
    try { return fs.realpathSync.native(p); } catch (e) { return path.resolve(p); }
  };
  return samePath(real(argv1), real(fileURLToPath(moduleUrl)));
}

if (isMainScript(process.argv[1])) {
  main();
}

export {
  readCodexServer,
  writeCodexServer,
  removeCodexServer,
  uninstall,
  nodeCommand,
  isMainScript,
  clientName,
  nextSteps,
  CANONICAL_KEY,
  SERVER_KEY,
  LEGACY_SERVER_KEYS,
  isMokidoEntry,
  findMokidoEntry,
  migrateClaudePermissions,
  installLocations,
  legacyLocations,
  removeLegacyCopy,
  checkNodeVersion,
  getConfigTargets,
  getOrCreateBridgeToken,
  copyTreeClean,
  injectBridgeToken,
  atomicWriteJson,
  getRepoCommit,
  getRepoDescribe,
  injectPluginBuild,
  writeVersionMarker,
  installOrUpdate,
  runDoctor,
  parseArgs,
  figmaSettingsPath,
  findBridgePluginRegistrations,
  checkFigmaPluginRegistration,
  checkRunningServer,
  findListeningPid,
};
