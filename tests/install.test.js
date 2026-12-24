// Contract test for install.mjs — the Node installer/updater/doctor. Run:
// node tests/install.test.js
//
// installOrUpdate always copies from the REAL figma/ + figma-plugin/ source
// next to install.mjs — pkgRoot is not test-injectable, mirroring the
// installer's own design (only home/appdata are, so a test can never risk
// touching a real machine's actual MCP configs — see the comment on
// getConfigTargets in install.mjs). Every test below points home/appdata at
// a throwaway temp directory instead.
const fs = require("fs");
const os = require("os");
const path = require("path");
const { pathToFileURL } = require("url");

let failures = 0;
function check(name, cond, extra) {
  if (cond) console.log("  ok   " + name);
  else { failures++; console.log("  FAIL " + name + (extra !== undefined ? "  -> " + JSON.stringify(extra) : "")); }
}

function mkTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// Mirrors getConfigTargets' own per-platform Claude Desktop detection so
// this suite behaves the same on Windows, macOS, and Linux.
function seedClaudeDesktopConfigPath(home, appdata) {
  if (process.platform === "win32") {
    const dir = path.join(appdata, "Claude");
    fs.mkdirSync(dir, { recursive: true });
    return path.join(dir, "claude_desktop_config.json");
  }
  if (process.platform === "darwin") {
    const dir = path.join(home, "Library", "Application Support", "Claude");
    fs.mkdirSync(dir, { recursive: true });
    return path.join(dir, "claude_desktop_config.json");
  }
  const dir = path.join(home, ".config", "Claude");
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, "claude_desktop_config.json");
}

async function main() {
  const installerPath = path.join(__dirname, "..", "install.mjs");
  const installer = await import(pathToFileURL(installerPath).href);
  const {
    getConfigTargets,
    copyTreeClean,
    injectBridgeToken,
    atomicWriteJson,
    installOrUpdate,
    installLocations,
    legacyLocations,
    removeLegacyCopy,
    CANONICAL_KEY,
    figmaSettingsPath,
    checkFigmaPluginRegistration,
  } = installer;

  console.log("\n== fresh install ==");
  {
    const home = mkTempDir("figma-mcp-home-");
    const appdata = path.join(home, "AppData", "Roaming");
    const cfgPath = seedClaudeDesktopConfigPath(home, appdata);

    installOrUpdate({ token: "", isUpdate: false, home, appdata });

    check("config file was created", fs.existsSync(cfgPath));
    const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf-8"));
    check("mokido server registered", !!(cfg.mcpServers && cfg.mcpServers.mokido) && !cfg.mcpServers.figma);
    // Desktop apps on macOS and Linux do not see the shell's PATH: they get the full path of this Node.
    const command = cfg.mcpServers.mokido.command;
    check("command is node on Windows, the full path of this Node elsewhere", process.platform === "win32" ? command === "node"
      : path.isAbsolute(command) && fs.realpathSync(command) === fs.realpathSync(process.execPath), command);
    const bridgeToken = cfg.mcpServers.mokido.env.FIGMA_BRIDGE_TOKEN;
    check("bridge token generated", typeof bridgeToken === "string" && bridgeToken.length > 0);

    const canonicalMcp = installLocations(home)[CANONICAL_KEY];
    check("server copied to canonical location", fs.existsSync(path.join(canonicalMcp, "figma", "index.js")));
    check("plugin copied to canonical location", fs.existsSync(path.join(canonicalMcp, "figma-plugin", "ui.html")));
    check("version marker written", fs.existsSync(path.join(canonicalMcp, "version.json")));
    const marker = JSON.parse(fs.readFileSync(path.join(canonicalMcp, "version.json"), "utf-8"));
    const pkgVer = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "package.json"), "utf-8")).version;
    check("T-140: version marker has a build label (release or dev)", typeof marker.build === "string" && (marker.build === pkgVer || /-dev\.\d+\+[0-9a-f]+/.test(marker.build)), marker);

    const uiHtml = fs.readFileSync(path.join(canonicalMcp, "figma-plugin", "ui.html"), "utf-8");
    check("bridge token baked into ui.html", uiHtml.includes(bridgeToken));

    fs.rmSync(home, { recursive: true, force: true });
  }

  console.log("\n== --update reuses the token and preserves unrelated config ==");
  {
    const home = mkTempDir("figma-mcp-home-");
    const appdata = path.join(home, "AppData", "Roaming");
    const cfgPath = seedClaudeDesktopConfigPath(home, appdata);

    installOrUpdate({ token: "", isUpdate: false, home, appdata });
    const firstCfg = JSON.parse(fs.readFileSync(cfgPath, "utf-8"));
    const firstToken = firstCfg.mcpServers.mokido.env.FIGMA_BRIDGE_TOKEN;

    // Simulate the user already having an unrelated MCP server configured.
    firstCfg.mcpServers.other_tool = { command: "node", args: ["/somewhere/else.js"] };
    fs.writeFileSync(cfgPath, JSON.stringify(firstCfg, null, 2));

    installOrUpdate({ token: "", isUpdate: true, home, appdata });
    const secondCfg = JSON.parse(fs.readFileSync(cfgPath, "utf-8"));

    check("bridge token unchanged across --update", secondCfg.mcpServers.mokido.env.FIGMA_BRIDGE_TOKEN === firstToken);
    fs.rmSync(path.join(home, ".mokido", "bridge_token.txt"));
    installOrUpdate({ token: "", isUpdate: true, home, appdata });
    check("token from a config is saved to ~/.mokido/bridge_token.txt",
      fs.readFileSync(path.join(home, ".mokido", "bridge_token.txt"), "utf-8").trim() === firstToken);
    check("unrelated mcp server survives --update", !!secondCfg.mcpServers.other_tool);
    check("a .bak backup was written", fs.existsSync(`${cfgPath}.bak`));

    fs.rmSync(home, { recursive: true, force: true });
  }

  console.log("\n== T-141: our 'figma' entry becomes 'mokido', a foreign one stays ==");
  {
    const home = mkTempDir("figma-mcp-home-");
    const appdata = path.join(home, "AppData", "Roaming");
    const desktopCfg = seedClaudeDesktopConfigPath(home, appdata);
    fs.writeFileSync(desktopCfg, JSON.stringify({ mcpServers: {
      figma: { command: "node", args: [path.join(home, ".figma-mcp-bridge", "mcp", "figma", "index.js")],
        env: { FIGMA_PERSONAL_ACCESS_TOKEN: "pat-old", FIGMA_BRIDGE_TOKEN: "tok-old", EXTRA: "1" }, disabledTools: ["figma_rollback"] },
    } }));
    const codeCfg = path.join(home, ".claude.json");
    fs.writeFileSync(codeCfg, JSON.stringify({ numStartups: 3, mcpServers: {
      figma: { command: "node", args: ["C:/u/.mokido/mcp/figma/index.js"], env: { FIGMA_BRIDGE_TOKEN: "tok-old" } },
    } }));
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
    const settings = path.join(home, ".claude", "settings.json");
    fs.writeFileSync(settings, JSON.stringify({ theme: "dark", permissions: {
      allow: ["mcp__figma__figma_inspect", "mcp__figmatic__x", "Bash(ls)", "mcp__mokido__figma_inspect"], deny: ["mcp__figma"] } }));
    const cursorDir = path.join(home, ".cursor");
    fs.mkdirSync(cursorDir, { recursive: true });
    const cursorCfg = path.join(cursorDir, "mcp.json");
    fs.writeFileSync(cursorCfg, JSON.stringify({ mcpServers: { figma: { url: "https://mcp.figma.com/mcp" } } }));

    installOrUpdate({ token: "", isUpdate: true, home, appdata });

    const d = JSON.parse(fs.readFileSync(desktopCfg, "utf-8")).mcpServers;
    check("old 'figma' key gone, 'mokido' added", !d.figma && !!d.mokido, Object.keys(d));
    check("PAT, bridge token and extra env carried over", d.mokido.env.FIGMA_PERSONAL_ACCESS_TOKEN === "pat-old" && d.mokido.env.FIGMA_BRIDGE_TOKEN === "tok-old" && d.mokido.env.EXTRA === "1", d.mokido.env);
    check("client keys of the old entry carried over", Array.isArray(d.mokido.disabledTools) && d.mokido.disabledTools[0] === "figma_rollback");
    const c = JSON.parse(fs.readFileSync(codeCfg, "utf-8"));
    check("~/.claude.json renamed, other settings kept", !c.mcpServers.figma && !!c.mcpServers.mokido && c.numStartups === 3);
    const s = JSON.parse(fs.readFileSync(settings, "utf-8"));
    check("permission rules renamed and deduplicated", JSON.stringify(s.permissions.allow) === JSON.stringify(["mcp__mokido__figma_inspect", "mcp__figmatic__x", "Bash(ls)"]), s.permissions.allow);
    check("whole-server rule renamed", s.permissions.deny[0] === "mcp__mokido", s.permissions.deny);
    check("settings.json backed up, other keys kept", fs.existsSync(settings + ".bak") && s.theme === "dark");
    const cur = JSON.parse(fs.readFileSync(cursorCfg, "utf-8")).mcpServers;
    check("foreign 'figma' server (Figma's own) is left alone", cur.figma && cur.figma.url === "https://mcp.figma.com/mcp" && !!cur.mokido);

    // A foreign 'figma' in ~/.claude.json: the permission rules may be its, so they stay.
    fs.writeFileSync(codeCfg, JSON.stringify({ mcpServers: { figma: { type: "http", url: "https://mcp.figma.com/mcp" } } }));
    fs.writeFileSync(settings, JSON.stringify({ permissions: { allow: ["mcp__figma__get_code"] } }));
    installOrUpdate({ token: "", isUpdate: true, home, appdata });
    const c2 = JSON.parse(fs.readFileSync(codeCfg, "utf-8")).mcpServers;
    check("foreign figma kept next to mokido in ~/.claude.json", !!c2.figma && !!c2.mokido);
    check("rules untouched while a foreign figma server is there",
      JSON.parse(fs.readFileSync(settings, "utf-8")).permissions.allow[0] === "mcp__figma__get_code");

    fs.rmSync(home, { recursive: true, force: true });
  }

  console.log("\n== unparsable existing config is skipped, not clobbered ==");
  {
    const home = mkTempDir("figma-mcp-home-");
    const appdata = path.join(home, "AppData", "Roaming");
    const cfgPath = seedClaudeDesktopConfigPath(home, appdata);
    const brokenContent = "{ not valid json ][";
    fs.writeFileSync(cfgPath, brokenContent);

    installOrUpdate({ token: "", isUpdate: false, home, appdata });

    check("broken config file left untouched", fs.readFileSync(cfgPath, "utf-8") === brokenContent);
    check("no .bak written for a config that was never touched", !fs.existsSync(`${cfgPath}.bak`));

    fs.rmSync(home, { recursive: true, force: true });
  }

  console.log("\n== empty, BOM and symlinked configs ==");
  {
    const other = { command: "x" };
    const run = (prepare) => {
      const home = mkTempDir("figma-mcp-home-");
      const file = path.join(home, ".cursor", "mcp.json");
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const real = prepare(file, home) || file;
      installOrUpdate({ token: "", isUpdate: true, home, appdata: path.join(home, "AppData", "Roaming") });
      return { home, file, real };
    };
    const servers = (file) => { try { return JSON.parse(fs.readFileSync(file, "utf-8")).mcpServers; } catch (e) { return {}; } };
    const done = (r) => fs.rmSync(r.home, { recursive: true, force: true });

    let r = run((file) => { fs.writeFileSync(file, "\r\n"); fs.writeFileSync(`${file}.bak`, "earlier backup"); });
    check("an empty config gets the server", !!servers(r.file).mokido);
    check("an empty config does not replace an earlier backup", fs.readFileSync(`${r.file}.bak`, "utf-8") === "earlier backup");
    done(r);

    const bom = "\ufeff" + JSON.stringify({ mcpServers: { other } });
    r = run((file) => fs.writeFileSync(file, bom));
    check("a config with a byte order mark gets the server, others stay", !!servers(r.file).mokido && servers(r.file).other?.command === "x");
    check("its backup is the original", fs.existsSync(`${r.file}.bak`) && fs.readFileSync(`${r.file}.bak`, "utf-8") === bom);
    done(r);

    let canLink = true;
    r = run((file, home) => {
      const real = path.join(home, "dotfiles-mcp.json");
      fs.writeFileSync(real, JSON.stringify({ mcpServers: { other } }));
      try { fs.symlinkSync(real, file, "file"); } catch (e) { canLink = false; }
      return real;
    });
    if (canLink) {
      check("a symlinked config stays a symlink", fs.lstatSync(r.file).isSymbolicLink());
      check("the server is written behind the link", !!servers(r.real).mokido && servers(r.real).other?.command === "x");
    } else console.log("  skip symlinks: this Windows account may not create them");
    done(r);

    if (canLink) {
      r = run((file, home) => { fs.symlinkSync(path.join(home, "dotfiles", "mcp.json"), file, "file"); return path.join(home, "dotfiles", "mcp.json"); });
      check("a link to a file that is not there yet creates that file", fs.lstatSync(r.file).isSymbolicLink() && !!servers(r.real).mokido);
      done(r);
    }

    if (process.platform !== "win32") {
      r = run((file) => { fs.writeFileSync(file, "{}"); fs.chmodSync(file, 0o600); });
      check("a private config stays private, its backup too", [r.file, `${r.file}.bak`].every((f) => (fs.statSync(f).mode & 0o777) === 0o600));
      done(r);
    }
  }

  console.log("\n== copyTreeClean removes files no longer in the source ==");
  {
    const src = mkTempDir("figma-mcp-src-");
    const dst = mkTempDir("figma-mcp-dst-");
    fs.writeFileSync(path.join(src, "keep.js"), "// keep");
    fs.mkdirSync(path.join(src, "sub"));
    fs.writeFileSync(path.join(src, "sub", "keep2.js"), "// keep2");

    copyTreeClean(src, dst);
    check(
      "initial copy landed",
      fs.existsSync(path.join(dst, "keep.js")) && fs.existsSync(path.join(dst, "sub", "keep2.js"))
    );

    // Simulate files that used to ship but were since removed upstream.
    fs.writeFileSync(path.join(dst, "stale.js"), "// stale");
    fs.mkdirSync(path.join(dst, "stale-dir"));
    fs.writeFileSync(path.join(dst, "stale-dir", "stale2.js"), "// stale2");

    copyTreeClean(src, dst);
    check("stale top-level file removed", !fs.existsSync(path.join(dst, "stale.js")));
    check("stale nested file removed", !fs.existsSync(path.join(dst, "stale-dir", "stale2.js")));
    check("now-empty stale directory removed", !fs.existsSync(path.join(dst, "stale-dir")));
    check(
      "legitimate files untouched",
      fs.existsSync(path.join(dst, "keep.js")) && fs.existsSync(path.join(dst, "sub", "keep2.js"))
    );

    fs.rmSync(src, { recursive: true, force: true });
    fs.rmSync(dst, { recursive: true, force: true });
  }

  console.log("\n== injectBridgeToken ==");
  {
    const dir = mkTempDir("figma-mcp-plugin-");
    fs.writeFileSync(path.join(dir, "ui.html"), '<script>const BRIDGE_TOKEN = "";</script>');
    injectBridgeToken(dir, "deadbeef1234567890");
    const text = fs.readFileSync(path.join(dir, "ui.html"), "utf-8");
    check("token baked into placeholder", text.includes('const BRIDGE_TOKEN = "deadbeef1234567890";'));
    fs.rmSync(dir, { recursive: true, force: true });

    const dirNoMarker = mkTempDir("figma-mcp-plugin-");
    fs.writeFileSync(path.join(dirNoMarker, "ui.html"), "<script>// no marker here</script>");
    let threw = false;
    try {
      injectBridgeToken(dirNoMarker, "sometoken");
    } catch (e) {
      threw = true;
    }
    check("missing marker warns instead of throwing", !threw);
    fs.rmSync(dirNoMarker, { recursive: true, force: true });
  }

  console.log("\n== atomicWriteJson ==");
  {
    const dir = mkTempDir("figma-mcp-json-");
    const target = path.join(dir, "nested", "config.json");
    atomicWriteJson(target, { hello: "world" });
    check("file written through missing parent dirs", JSON.parse(fs.readFileSync(target, "utf-8")).hello === "world");
    check(
      "no leftover .tmp files",
      fs.readdirSync(path.join(dir, "nested")).every((f) => !f.endsWith(".tmp"))
    );
    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log("\n== getConfigTargets only registers apps that already exist ==");
  {
    const home = mkTempDir("figma-mcp-home-");
    const targets = getConfigTargets(home, undefined);
    check("nothing detected on a bare home dir", targets.length === 0, targets);
    fs.rmSync(home, { recursive: true, force: true });
  }

  console.log("\n== which plugin copy Figma runs ==");
  {
    const home = mkTempDir("figma-mcp-home-");
    const appdata = path.join(home, "AppData", "Roaming");
    check("no Figma settings -> unknown, not a false alarm", checkFigmaPluginRegistration(home, appdata).status === "unknown");

    const settingsPath = figmaSettingsPath(home, appdata);
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    const writeSettings = (manifestPaths) => fs.writeFileSync(settingsPath, JSON.stringify({
      localFileExtensions: [
        { id: 1, manifestPath: path.join(home, "other-plugin", "manifest.json") },
        ...manifestPaths.map((p, i) => ({ id: 10 + i, manifestPath: p }))
      ]
    }));
    const seedManifest = (dir, id) => {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ id }));
      return path.join(dir, "manifest.json");
    };
    seedManifest(path.join(home, "other-plugin"), "someone-else");

    writeSettings([]);
    check("Figma without our plugin -> none", checkFigmaPluginRegistration(home, appdata).status === "none");

    const repoManifest = seedManifest(path.join(home, "src", "figma-mcp-bridge", "figma-plugin"), "antigravity-figma-bridge");
    writeSettings([repoManifest]);
    const wrong = checkFigmaPluginRegistration(home, appdata);
    check("repo checkout registered -> wrong, naming it", wrong.status === "wrong" && wrong.wrong[0] === repoManifest, wrong);
    check("...and pointing at the installed manifest", wrong.manifest === path.join(installLocations(home)[CANONICAL_KEY], "figma-plugin", "manifest.json"), wrong.manifest);

    const legacyManifest = seedManifest(path.join(legacyLocations(home)["figma-mcp-bridge"], "figma-plugin"), "antigravity-figma-bridge");
    writeSettings([legacyManifest]);
    const legacy = checkFigmaPluginRegistration(home, appdata);
    check("old ~/.figma-mcp-bridge copy registered -> wrong, marked legacy", legacy.status === "wrong" && legacy.legacy[0] === legacyManifest, legacy);

    const installedManifest = seedManifest(path.join(installLocations(home)[CANONICAL_KEY], "figma-plugin"), "antigravity-figma-bridge");
    writeSettings([installedManifest]);
    check("installed ~/.mokido copy registered -> ok", checkFigmaPluginRegistration(home, appdata).status === "ok");

    fs.rmSync(home, { recursive: true, force: true });
  }

  console.log("\n== one copy: every config points at ~/.mokido, old copies are removed ==");
  {
    const home = mkTempDir("figma-mcp-home-");
    const appdata = path.join(home, "AppData", "Roaming");
    const old = legacyLocations(home);

    // A 4.3 machine: Antigravity + IDE with their own copies, the shared copy
    // in ~/.figma-mcp-bridge, its token file, Figma loading the plugin from it.
    const seedOldCopy = (mcpDir) => {
      fs.mkdirSync(path.join(mcpDir, "figma", "optimizer"), { recursive: true });
      fs.writeFileSync(path.join(mcpDir, "figma", "index.js"), "// old");
      fs.writeFileSync(path.join(mcpDir, "figma", "optimizer", "a.js"), "// old");
      fs.mkdirSync(path.join(mcpDir, "figma-plugin"), { recursive: true });
      fs.writeFileSync(path.join(mcpDir, "figma-plugin", "manifest.json"), JSON.stringify({ id: "antigravity-figma-bridge" }));
      fs.writeFileSync(path.join(mcpDir, "version.json"), "{}");
    };
    for (const app of ["antigravity", "antigravity-ide"]) {
      const cfg = path.join(home, ".gemini", app, "mcp_config.json");
      fs.mkdirSync(path.dirname(cfg), { recursive: true });
      fs.writeFileSync(cfg, JSON.stringify({ mcpServers: { other: { command: "x" } } }));
      seedOldCopy(old[app]);
      // Antigravity's own tool list and a neighbouring MCP server must survive.
      fs.writeFileSync(path.join(old[app], "figma", "figma_inspect.json"), "{}");
      fs.mkdirSync(path.join(old[app], "sequential-thinking"));
    }
    seedOldCopy(old["figma-mcp-bridge"]);
    const cliCfg = path.join(home, ".gemini", "antigravity-cli", "mcp_config.json");
    fs.mkdirSync(path.dirname(cliCfg), { recursive: true });
    fs.writeFileSync(cliCfg, JSON.stringify({ mcpServers: { figma: { command: "node" } } }));
    fs.writeFileSync(path.join(home, ".figma-mcp-bridge", "bridge_token.txt"), "oldtoken123");
    const settingsPath = figmaSettingsPath(home, appdata);
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify({
      localFileExtensions: [{ id: 1, manifestPath: path.join(old["figma-mcp-bridge"], "figma-plugin", "manifest.json") }]
    }));
    // A folder that merely looks similar but is not ours is never touched.
    const foreign = legacyLocations(path.join(home, "x"))["antigravity"];
    fs.mkdirSync(path.join(foreign, "figma"), { recursive: true });
    fs.writeFileSync(path.join(foreign, "figma", "index.js"), "// someone else's");
    check("folder without our marker is not removed", removeLegacyCopy(foreign) === false && fs.existsSync(path.join(foreign, "figma", "index.js")));

    installOrUpdate({ token: "", isUpdate: true, home, appdata });

    const canonicalIndex = path.join(installLocations(home)[CANONICAL_KEY], "figma", "index.js").split(path.sep).join("/");
    for (const app of ["antigravity", "antigravity-ide"]) {
      const cfg = JSON.parse(fs.readFileSync(path.join(home, ".gemini", app, "mcp_config.json"), "utf-8"));
      check(`${app} config points at ~/.mokido`, cfg.mcpServers.mokido.args[0] === canonicalIndex, cfg.mcpServers.mokido.args);
      check(`${app}: other server in config kept`, !!cfg.mcpServers.other);
      check(`${app}: old server copy removed`, !fs.existsSync(path.join(old[app], "figma", "index.js")) && !fs.existsSync(path.join(old[app], "figma", "optimizer")));
      check(`${app}: old plugin copy and marker removed`, !fs.existsSync(path.join(old[app], "figma-plugin")) && !fs.existsSync(path.join(old[app], "version.json")));
      check(`${app}: Antigravity's tool json and other servers kept`, fs.existsSync(path.join(old[app], "figma", "figma_inspect.json")) && fs.existsSync(path.join(old[app], "sequential-thinking")));
    }
    check("bridge token carried over from ~/.figma-mcp-bridge",
      fs.readFileSync(path.join(home, ".mokido", "bridge_token.txt"), "utf-8").trim() === "oldtoken123");
    const keptPlugin = path.join(old["figma-mcp-bridge"], "figma-plugin");
    check("plugin Figma still loads is kept and refreshed with the token",
      fs.existsSync(path.join(keptPlugin, "ui.html")) && fs.readFileSync(path.join(keptPlugin, "ui.html"), "utf-8").includes("oldtoken123"));
    check("unused antigravity-cli config with only our entry is removed", !fs.existsSync(cliCfg));
    check("old shared server copy removed", !fs.existsSync(path.join(old["figma-mcp-bridge"], "figma")));

    // After re-importing from ~/.mokido the next --update clears the rest.
    fs.writeFileSync(settingsPath, JSON.stringify({
      localFileExtensions: [{ id: 1, manifestPath: path.join(installLocations(home)[CANONICAL_KEY], "figma-plugin", "manifest.json") }]
    }));
    fs.writeFileSync(path.join(old["figma-mcp-bridge"], "version.json"), "{}");
    installOrUpdate({ token: "", isUpdate: true, home, appdata });
    check("~/.figma-mcp-bridge gone once Figma uses ~/.mokido", !fs.existsSync(path.join(home, ".figma-mcp-bridge")));

    fs.rmSync(home, { recursive: true, force: true });
  }

  console.log("\n== repository plugin carries no token ==");
  {
    // install.mjs bakes the token into the INSTALLED copies only. A token in
    // the source ui.html would be committed and pushed.
    const ui = fs.readFileSync(path.join(__dirname, "..", "figma-plugin", "ui.html"), "utf-8");
    check("figma-plugin/ui.html keeps the empty BRIDGE_TOKEN placeholder", ui.includes('const BRIDGE_TOKEN = "";'));
  }

  console.log("\n== running server older than the update (T-079) ==");
  {
    // A master started before --update keeps the old code in memory and holds :8765.
    const run = (status, pid) => installer.checkRunningServer({
      expectedVersion: "4.4.0",
      fetchStatus: async () => { if (status instanceof Error) throw status; return status; },
      findPid: () => pid,
    });
    const none = await run(new Error("ECONNREFUSED"), null);
    check("no server on the port -> none", none.status === "none", none);
    const same = await run({ serverVersion: "4.4.0", pid: 11 }, null);
    check("same version -> ok", same.status === "ok" && same.version === "4.4.0", same);
    const staleOwn = await run({ serverVersion: "4.3.0", pid: 42 }, 99);
    check("older master -> stale with the pid it reports", staleOwn.status === "stale" && staleOwn.version === "4.3.0" && staleOwn.pid === 42, staleOwn);
    const staleOld = await run({ serverVersion: "4.3.0" }, 77);
    check("master without pid in /status -> pid from the port owner", staleOld.status === "stale" && staleOld.pid === 77, staleOld);
    const forbidden = await run({ httpStatus: 403 }, null);
    check("wrong token -> unknown, no false alarm", forbidden.status === "unknown", forbidden);

    // T-099: same version, different code.
    const runH = (status, pid) => installer.checkRunningServer({
      expectedVersion: "4.4.0", expectedCodeHash: "aaaaaaaaaaaa",
      fetchStatus: async () => status, findPid: () => pid,
    });
    const sameCode = await runH({ serverVersion: "4.4.0", pid: 5, codeHash: "aaaaaaaaaaaa" }, null);
    check("same version, same code hash -> ok", sameCode.status === "ok", sameCode);
    const oldCode = await runH({ serverVersion: "4.4.0", pid: 5, codeHash: "bbbbbbbbbbbb" }, null);
    check("same version, other code hash -> stale (reason code, pid)", oldCode.status === "stale" && oldCode.reason === "code" && oldCode.pid === 5, oldCode);
    const noHash = await runH({ serverVersion: "4.4.0" }, 88);
    check("same version, master without codeHash -> stale, pid from port owner", noHash.status === "stale" && noHash.reason === "code" && noHash.pid === 88, noHash);
    const verOnly = await run({ serverVersion: "4.4.0" }, null);
    check("no expected hash given -> version-only check still ok", verOnly.status === "ok", verOnly);

    const { computeCodeHash } = require("../figma/lib/codehash.js");
    const figmaSrc = path.join(__dirname, "..", "figma");
    const h1 = computeCodeHash(figmaSrc);
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "codehash-"));
    fs.cpSync(figmaSrc, tmp, { recursive: true });
    check("codeHash: a copy of figma/ hashes the same", h1.length === 12 && computeCodeHash(tmp) === h1);
    fs.appendFileSync(path.join(tmp, "lib", "config.js"), "\n// changed\n");
    check("codeHash: one changed byte changes it", computeCodeHash(tmp) !== h1);
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  console.log("\n== command line: --help and unknown arguments write nothing ==");
  {
    const { spawnSync } = require("child_process");
    const cli = (...argv) => {
      const home = mkTempDir("figma-mcp-cli-");
      const env = Object.assign({}, process.env, { HOME: home, USERPROFILE: home, APPDATA: path.join(home, "AppData", "Roaming"), LOCALAPPDATA: path.join(home, "AppData", "Local"), XDG_CONFIG_HOME: path.join(home, ".config") });
      const r = spawnSync(process.execPath, [installerPath, ...argv], { encoding: "utf8", env, timeout: 30000 });
      const left = fs.readdirSync(home);
      fs.rmSync(home, { recursive: true, force: true });
      return { code: r.status, out: r.stdout, err: r.stderr, left };
    };
    for (const flag of ["--help", "-h"]) {
      const r = cli(flag);
      check(flag + " prints the usage, exits 0, writes nothing", r.code === 0 && /--update/.test(r.out) && /--doctor/.test(r.out) && r.left.length === 0, r);
    }
    for (const argv of [["--dry-run"], ["--updte"], ["update"], ["--update", "--force"], ["--doctor", "--fix"], ["--token"], ["--token", "--update"]]) {
      const r = cli(...argv);
      const named = argv[0] === "--token" ? "--token" : argv[argv.length - 1];
      check("\"" + argv.join(" ") + "\" names the argument, prints the usage, exits 2, writes nothing", r.code === 2 && r.err.includes(named) && /Usage/.test(r.err) && r.left.length === 0, r);
    }
    const both = cli("--update", "--help");
    check("--help wins over --update", both.code === 0 && both.left.length === 0, both);
    const parsed = installer.parseArgs(["--token=abc", "--update"]);
    check("known flags are parsed as before", parsed.token === "abc" && parsed.update && !parsed.doctor && !parsed.help && parsed.errors.length === 0 && installer.parseArgs(["--token", "abc"]).token === "abc", parsed);
  }

  console.log("\n== started through a link, as npm does on macOS and Linux (T-192) ==");
  {
    const { spawnSync } = require("child_process");
    const root = path.dirname(installerPath);
    const linkDir = mkTempDir("figma-mcp-link-");
    // A file symlink needs extra rights on Windows, a junction to the folder does not.
    let viaLink;
    if (process.platform === "win32") {
      fs.symlinkSync(root, path.join(linkDir, "pkg"), "junction");
      viaLink = path.join(linkDir, "pkg", "install.mjs");
    } else {
      viaLink = path.join(linkDir, "mokido");
      fs.symlinkSync(installerPath, viaLink);
    }
    const run = (script, home, ...argv) => {
      const env = Object.assign({}, process.env, { HOME: home, USERPROFILE: home, APPDATA: path.join(home, "AppData", "Roaming"), LOCALAPPDATA: path.join(home, "AppData", "Local"), XDG_CONFIG_HOME: path.join(home, ".config") });
      const r = spawnSync(process.execPath, [script, ...argv], { encoding: "utf8", env, timeout: 60000 });
      return { code: r.status, out: r.stdout, err: r.stderr };
    };
    const files = (dir) => fs.readdirSync(dir, { recursive: true }).map(String).sort();
    const homes = [mkTempDir("figma-mcp-direct-"), mkTempDir("figma-mcp-linked-")];
    const direct = run(installerPath, homes[0]);
    const linked = run(viaLink, homes[1]);
    check("a link installs: exit 0 and the same files as a direct run", linked.code === 0 && files(homes[1]).length > 10 && files(homes[1]).join() === files(homes[0]).join(), linked);
    check("a link: --help prints the usage", /Usage/.test(run(viaLink, homes[1], "--help").out));
    check("a link: an unknown argument still exits 2", run(viaLink, homes[1], "--updte").code === 2);

    check("no client found: says so and names the file to copy from", direct.code === 0 && /No AI client/.test(direct.out) && direct.out.includes(path.join(homes[0], ".gemini", "config", "mcp_config.json")) && !/Detected/.test(direct.out), direct.out);
    check("no client found, second run: the folder made by the first run is not a client", /No AI client/.test(run(installerPath, homes[0]).out));
    fs.writeFileSync(path.join(homes[1], ".claude.json"), "{}");
    fs.mkdirSync(path.join(homes[1], ".cursor"));
    const named = run(installerPath, homes[1]).out;
    check("clients found: they are named", /Restart [^\n]*Claude Code, Cursor to load/.test(named), named);
    for (const h of [...homes, linkDir]) fs.rmSync(h, { recursive: true, force: true });

    const broken = mkTempDir("figma-mcp-broken-");
    fs.writeFileSync(path.join(broken, ".claude.json"), "{ not json");
    const b = run(installerPath, broken).out;
    check("the only config is broken: not reported as registered", /No client config could be changed/.test(b) && !/Restart Claude Code/.test(b), b);
    check("the broken config is left alone", fs.readFileSync(path.join(broken, ".claude.json"), "utf8") === "{ not json");
    fs.rmSync(broken, { recursive: true, force: true });

    check("importing the installer does not run it", !installer.isMainScript(__filename) && !installer.isMainScript(undefined));
    const steps = (platform) => installer.nextSteps({ manifestPath: "/x/manifest.json", clients: ["Claude Code"], platform }).join("\n");
    check("macOS: hidden folder hint and Cmd shortcut", /Cmd \+ Shift \+ G/.test(steps("darwin")) && /Cmd \+ Option \+ P/.test(steps("darwin")) && !/Ctrl \+ Alt/.test(steps("darwin")), steps("darwin"));
    check("Windows and Linux: Ctrl shortcut, no macOS hint", ["win32", "linux"].every((p) => /Ctrl \+ Alt \+ P/.test(steps(p)) && !/Cmd/.test(steps(p))));
  }

  console.log("\n== the Node a client config starts ==");
  {
    const links = {
      "/opt/homebrew/bin/node": "/opt/homebrew/Cellar/node/22.1.0/bin/node",
      "/run/fnm_multishells/12_3/bin/node": "/home/u/.fnm/node-versions/v22.1.0/installation/bin/node",
    };
    const at = (platform, execPath, pathEnv, extra = []) => {
      const known = new Set([execPath, ...Object.keys(links), ...extra]);
      const exists = (f) => known.has(f);
      const real = (f) => { if (!exists(f)) throw new Error("ENOENT " + f); return links[f] || f; };
      return (cfg, prev) => installer.nodeCommand(cfg, prev, { platform, execPath, pathEnv, exists, real });
    };
    const cursor = "/home/u/.cursor/mcp.json";
    const brew = at("darwin", "/opt/homebrew/Cellar/node/22.1.0/bin/node", "/tmp/x/node_modules/.bin:/usr/bin:/opt/homebrew/bin", ["/my/node"]);
    check("Homebrew: the link that survives an upgrade, not Cellar", brew(cursor) === "/opt/homebrew/bin/node", brew(cursor));
    const nvm = "/home/u/.nvm/versions/node/v22.1.0/bin/node";
    check("nvm: the full path of the running Node", at("darwin", nvm, "/usr/bin:/home/u/.nvm/versions/node/v22.1.0/bin")(cursor) === nvm);
    const fnm = links["/run/fnm_multishells/12_3/bin/node"];
    check("fnm: not the folder of one shell", at("linux", fnm, "/run/fnm_multishells/12_3/bin:/usr/bin")(cursor) === fnm);
    check("another Node first in PATH is not taken", at("linux", nvm, "/usr/bin", ["/usr/bin/node"])(cursor) === nvm);
    check("Claude Code keeps node", brew("/home/u/.claude.json") === "node");
    check("Windows keeps node", at("win32", "C:\\node\\node.exe", "C:\\node")("C:/u/.cursor/mcp.json", "node") === "node");
    check("a full path set by hand stays, also for Claude Code", brew(cursor, "/my/node") === "/my/node" && brew("/home/u/.claude.json", "/my/node") === "/my/node");
    check("a full path to a Node that is gone is replaced", brew(cursor, "/gone/node") === "/opt/homebrew/bin/node");
    check("another program as command is replaced", brew(cursor, "/opt/homebrew/bin/npx") === "/opt/homebrew/bin/node");

    const home = mkTempDir("figma-mcp-node-");
    const cfg = path.join(home, ".cursor", "mcp.json");
    fs.mkdirSync(path.dirname(cfg));
    installer.installOrUpdate({ home, appdata: null });
    const first = JSON.parse(fs.readFileSync(cfg, "utf8"));
    check("the installed config starts a Node that runs", require("child_process").execFileSync(first.mcpServers.mokido.command, ["-p", "1"], { encoding: "utf8" }).trim() === "1", first.mcpServers.mokido.command);
    first.mcpServers.mokido.command = process.execPath;
    fs.writeFileSync(cfg, JSON.stringify(first));
    installer.installOrUpdate({ home, appdata: null, isUpdate: true });
    check("--update keeps a full path set by hand", JSON.parse(fs.readFileSync(cfg, "utf8")).mcpServers.mokido.command === process.execPath);
    first.mcpServers.mokido.command = path.join(home, "gone", "node");
    fs.writeFileSync(cfg, JSON.stringify(first));
    const lines = [];
    const log = console.log;
    console.log = (...a) => lines.push(a.join(" "));
    try { installer.runDoctor(home, null); } finally { console.log = log; }
    check("--doctor names a Node path that is gone", lines.some((l) => l.includes("Node is gone from")), lines);
    fs.rmSync(home, { recursive: true, force: true });
  }

  console.log("\n== VS Code (Copilot), Codex, Gemini CLI ==");
  {
    const quiet = (fn) => {
      const lines = [];
      const log = console.log;
      console.log = (...a) => lines.push(a.join(" "));
      try { fn(); } finally { console.log = log; }
      return lines.join("\n");
    };
    const home = mkTempDir("figma-mcp-clients-");
    const at = (...p) => path.join(home, ...p);
    for (const dir of [".copilot", ".codex", ".gemini"]) fs.mkdirSync(at(dir));
    fs.writeFileSync(at(".gemini", "settings.json"), JSON.stringify({ theme: "Dark" }));
    const out = quiet(() => installer.installOrUpdate({ home, appdata: null }));
    const token = fs.readFileSync(at(".mokido", "bridge_token.txt"), "utf8");
    const index = at(".mokido", "mcp", "figma", "index.js").split(path.sep).join("/");
    check("all three are named in the closing text", /Restart GitHub Copilot \(VS Code, CLI\), Codex, Gemini CLI to load/.test(out), out);

    const copilot = JSON.parse(fs.readFileSync(at(".copilot", "mcp-config.json"), "utf8")).mcpServers.mokido;
    check("Copilot entry has the type and tools its format wants", copilot.type === "stdio" && copilot.tools.join() === "*" && copilot.args[0] === index && copilot.env.FIGMA_BRIDGE_TOKEN === token, copilot);
    const gemini = JSON.parse(fs.readFileSync(at(".gemini", "settings.json"), "utf8"));
    check("Gemini CLI settings keep other keys", gemini.theme === "Dark" && gemini.mcpServers.mokido.command === "node", gemini);
    const codexFile = at(".codex", "config.toml");
    const codex = installer.readCodexServer(fs.readFileSync(codexFile, "utf8"), "mokido");
    check("Codex table is written", codex.env.FIGMA_BRIDGE_TOKEN === token && !!codex.command, codex);
    check("--doctor sees the Codex entry", /config\.toml \[canonical\] \(mokido entry: YES, .*bridge token set/.test(quiet(() => installer.runDoctor(home, null))));

    const once = fs.readFileSync(codexFile, "utf8");
    quiet(() => installer.installOrUpdate({ home, appdata: null, isUpdate: true }));
    check("a second run leaves config.toml as it is", fs.readFileSync(codexFile, "utf8") === once);
    const inline = 'mcp_servers = { other = { command = "x" } }\n';
    fs.writeFileSync(codexFile, inline);
    const refused = quiet(() => installer.installOrUpdate({ home, appdata: null, isUpdate: true }));
    check("a layout the editor cannot handle stays untouched, with a way out", fs.readFileSync(codexFile, "utf8") === inline && /Skipping .*config\.toml.*codex mcp add/.test(refused), refused);
    fs.rmSync(home, { recursive: true, force: true });

    const bare = mkTempDir("figma-mcp-clients-");
    fs.mkdirSync(path.join(bare, ".gemini"));
    check("no client folders, no targets", getConfigTargets(bare, null).length === 0);
    const support = process.platform === "win32" ? path.join(bare, "Roaming")
      : path.join(bare, ...(process.platform === "darwin" ? ["Library", "Application Support"] : [".config"]));
    fs.mkdirSync(path.join(support, "Code", "User"), { recursive: true });
    check("VS Code alone is enough for the Copilot file", getConfigTargets(bare, support).map((t) => t.path).join() === path.join(bare, ".copilot", "mcp-config.json"));
    fs.mkdirSync(path.join(bare, "cx"));
    fs.mkdirSync(path.join(bare, "cp"));
    const moved = getConfigTargets(bare, null, { COPILOT_HOME: path.join(bare, "cp"), CODEX_HOME: path.join(bare, "cx") }).map((t) => t.path);
    check("COPILOT_HOME and CODEX_HOME are respected", moved.includes(path.join(bare, "cx", "config.toml")) && moved.includes(path.join(bare, "cp", "mcp-config.json")), moved);
    fs.rmSync(bare, { recursive: true, force: true });
  }

  console.log("\n== config.toml is edited in place ==");
  {
    const { readCodexServer: read, writeCodexServer: write } = installer;
    const values = { command: "node", args: ["C:/a b/index.js"], env: { FIGMA_BRIDGE_TOKEN: "new" } };
    const before = [
      "# my settings", 'model = "some-model"  # keep', 'notes = """', "[mcp_servers.mokido]", 'command = "fake"', '"""',
      "", "[mcp_servers.other]", 'args = [', '  "[mcp_servers.mokido]", # trap', "]", "",
    ].join("\n");
    const mine = ["[mcp_servers.mokido] # ours", 'command = "old"', "args = [", '  "a",', '  "b",', "]", "tool_timeout_sec = 120", ""].join("\n");
    const env = ["[mcp_servers.mokido.env]", 'FIGMA_BRIDGE_TOKEN = "old"', 'FIGMA_PERSONAL_ACCESS_TOKEN = "pat"', ""].join("\n");
    const after = ["", "[profiles.x]", 'model = "y"', ""].join("\n");

    const added = write(before, "mokido", values);
    check("a new server is appended, the rest stays byte for byte", added.startsWith(before) && read(added, "mokido").command === "node", added);
    const updated = write(before + mine + env + after, "mokido", values);
    check("an update changes only our three values", updated === before
      + '[mcp_servers.mokido] # ours\ncommand = "node"\nargs = ["C:/a b/index.js"]\ntool_timeout_sec = 120\n'
      + env.replace('"old"', '"new"') + after, updated);
    const crlf = write((before + mine + env).replace(/\n/g, "\r\n"), "mokido", values);
    check("CRLF files stay CRLF", !/[^\r]\n/.test(crlf) && read(crlf, "mokido").env.FIGMA_BRIDGE_TOKEN === "new", crlf);
    check("no newline at the end of the file", write('a = 1', "mokido", values).startsWith("a = 1\n\n[mcp_servers.mokido]\n"));
    check("a quoted table name is the same server", !write('[mcp_servers."mokido"]\ncommand = "x"\n', "mokido", values).includes("[mcp_servers.mokido]\n"));
    const refuses = (text) => { try { write(text, "mokido", values); return false; } catch (e) { return true; } };
    check("inline, dotted, remote and unreadable layouts are refused", [
      '[mcp_servers]\nmokido = { command = "x" }\n', '[mcp_servers]\nmokido.command = "x"\n', 'mcp_servers.mokido.command = "x"\n',
      '[mcp_servers.mokido]\nenv = { A = "b" }\n', '[mcp_servers.mokido]\nurl = "https://example.com"\n', "[[mcp_servers.mokido]]\n", "not toml\n",
    ].every(refuses));
  }

  console.log("\n== --uninstall takes back what the installer did ==");
  {
    const { spawnSync } = require("child_process");
    const home = mkTempDir("figma-mcp-uninstall-");
    const at = (...p) => path.join(home, ...p);
    const appdata = at("AppData", "Roaming");
    const env = Object.assign({}, process.env, { HOME: home, USERPROFILE: home, APPDATA: appdata, LOCALAPPDATA: at("AppData", "Local"), XDG_CONFIG_HOME: at(".config") });
    delete env.CODEX_HOME;
    delete env.COPILOT_HOME;
    const cli = (...argv) => {
      const r = spawnSync(process.execPath, [installerPath, ...argv], { encoding: "utf8", env, timeout: 30000 });
      return { code: r.status, out: r.stdout + r.stderr };
    };
    const put = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
    const other = { mcpServers: { other: { command: "x", args: ["figma"] }, figma: { url: "https://example.com/mcp" } }, theme: "dark" };
    const json = [seedClaudeDesktopConfigPath(home, appdata), at(".claude.json"), at(".cursor", "mcp.json"), at(".codeium", "windsurf", "mcp_config.json"),
      at(".copilot", "mcp-config.json"), at(".gemini", "settings.json"), at(".gemini", "antigravity", "mcp_config.json")];
    const toml = at(".codex", "config.toml");
    const tomlText = '# mine\nmodel = "m"\n\n[mcp_servers.other]\ncommand = "x" # keep\n';
    for (const f of json) put(f, JSON.stringify(other));
    put(toml, tomlText);

    const never = cli("--uninstall");
    check("nothing installed: says so, exits 0, configs untouched", never.code === 0 && /Nothing to remove/.test(never.out)
      && json.every((f) => fs.readFileSync(f, "utf8") === JSON.stringify(other)) && !fs.existsSync(at(".cursor", "mcp.json.bak")), never);

    cli("--token", "figd_example");
    check("setup: every config has the entry", [...json, toml].every((f) => fs.readFileSync(f, "utf8").includes("figd_example")));
    put(at(".mokido", "mcp", "notes.txt"), "mine");
    const gone = cli("--uninstall");
    check("exits 0 and names the clients to restart", gone.code === 0 && /Restart [^\n]*Claude Desktop[^\n]*Codex/.test(gone.out), gone);
    check("JSON configs are back to what they were, a foreign figma server included", json.every((f) => JSON.stringify(JSON.parse(fs.readFileSync(f, "utf8"))) === JSON.stringify(other)));
    check("config.toml is back byte for byte", fs.readFileSync(toml, "utf8") === tomlText, fs.readFileSync(toml, "utf8"));
    check("our files are gone, a foreign one stays and is named", fs.readdirSync(at(".mokido")).join() === "mcp" && fs.readdirSync(at(".mokido", "mcp")).join() === "notes.txt" && /left in place: [^\n]*notes\.txt/.test(gone.out), gone.out);
    check("a saved Figma token is mentioned, not printed", /personal access token was in these configs/.test(gone.out) && !gone.out.includes("figd_example"), gone.out);
    const again = cli("--uninstall");
    check("a second run is harmless", again.code === 0 && /Nothing to remove/.test(again.out), again);

    fs.rmSync(at(".mokido"), { recursive: true });
    cli();
    put(at(".cursor", "mcp.json"), '{ "mcpServers": { "mokido": { } ');
    put(at(".gemini", "settings.json"), "{ broken");
    const partly = cli("--uninstall");
    check("a broken config that names Mokido: untouched, reported, exit 1", partly.code === 1 && /Could not edit [^\n]*mcp\.json/.test(partly.out) && fs.readFileSync(at(".cursor", "mcp.json"), "utf8") === '{ "mcpServers": { "mokido": { } ', partly);
    check("a broken config without Mokido is not our business", !/settings\.json/.test(partly.out), partly.out);
    check("the rest is still removed", !fs.existsSync(at(".mokido")) && !fs.readFileSync(at(".claude.json"), "utf8").includes("mokido"));

    const checkout = at("checkout");
    put(path.join(checkout, "figma", "index.js"), "// source");
    fs.mkdirSync(at(".mokido"));
    fs.symlinkSync(checkout, at(".mokido", "mcp"), "junction");
    cli("--uninstall");
    check("a linked checkout: the link goes, the files behind it stay", !fs.existsSync(at(".mokido")) && fs.existsSync(path.join(checkout, "figma", "index.js")));
    fs.rmSync(home, { recursive: true, force: true });

    fs.mkdirSync(home);
    cli();
    const alone = cli("--uninstall");
    check("installed without any client: nothing is left at all", alone.code === 0 && fs.readdirSync(home).length === 0, { alone, left: fs.readdirSync(home) });
    const mixed = cli("--uninstall", "--update");
    check("--uninstall with another option changes nothing", mixed.code === 2 && /goes alone/.test(mixed.out) && fs.readdirSync(home).length === 0, mixed);
    fs.rmSync(home, { recursive: true, force: true });

    const { removeCodexServer: drop, writeCodexServer: add } = installer;
    const values = { command: "node", args: ["i.js"], env: { FIGMA_BRIDGE_TOKEN: "t" } };
    const samples = ["", "a = 1\n", "a = 1\r\n\r\n[t]\r\nb = 2\r\n", "a = 1\n\n\n", '[mcp_servers.mokido2]\ncommand = "x"\n'];
    check("Codex: add, then remove gives the same text", samples.every((s) => drop(add(s, "mokido", values), "mokido") === s), samples.map((s) => drop(add(s, "mokido", values), "mokido")));
    const middle = "a = 1\n\n[mcp_servers.mokido]\ncommand = \"n\"\n# note\n\n[mcp_servers.mokido.tools.x]\ny = 1\n\n# next\n[z]\nc = 3\n";
    check("Codex: sub-tables go, comments and neighbours stay", drop(middle, "mokido") === "a = 1\n# note\n\n# next\n[z]\nc = 3\n", drop(middle, "mokido"));
  }

  console.log(`\n${failures === 0 ? "All install.mjs checks passed." : failures + " check(s) FAILED."}`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
