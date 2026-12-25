# Changelog

## 4.6.1 -- Undo sees every edit, clearer connection errors

**In short.** Undo now covers what agents do most: plain edits of existing layers. Before, undoing the last action could leave such an edit in place and take back the step before it. It also returns the parent, order, sizing, component properties and text styles, and names what it could not put back. A script can no longer cut the plugin off from its own window, and a foreign program on port 8765 is named instead of asking you to reopen the plugin. To update, run `npx mokido@latest --update`, restart your AI client and reopen the plugin.

- **Undo puts back everything the macros change.** `figma_rollback` and the Undo button answered `restored` while part of the edit stayed: a hugging frame or an auto-width text came back with a fixed size, `bridge.setProps` and `bridge.setText` inside an instance were not undone at all, `bridge.moveInto` left the layers in the new container, a text with several styles came back in one. Now the parent and order, sizing modes, component properties and text styles return too, and only what differs is written. What cannot be put back is named in `incomplete` instead of passing for restored.
- **Undo sees plain edits.** A script that changed layers with `node.x = ...`, `node.fills = ...`, `node.resize(...)` or `box.appendChild(node)` left nothing in the journal unless it called `bridge.snapshot` first, and `figma_rollback` with `"last"` then took back the write before it. Now each layer is remembered right before its first edit, up to 2000 layers or 6 s of remembering per call (about 3 ms a layer, so a script that edits hundreds of layers runs longer); past that the reply counts `not_tracked`. A layer moved into a new frame goes back to its old parent, so the new frame can be removed too. Still invisible: `node[key] = ...`, `Object.assign(node, ...)` and deletions.
- **Undo is honest about what it undid.** Three cases found while testing the above. A script that only collected a report with rows like `{ id, type, parent, name }` was journaled as an edit of those layers, and undoing it wrote the numbers of the report into them. A variable the script had bound stayed bound, while the reply said `restored`. And after a write the journal cannot see (a deleted layer, `node[key] = value`, a variable mode) `figma_rollback` with `"last"` silently took back the write before it; now it stops, names that write and gives the checkpoint id of the earlier one. A script that only selects or zooms no longer moves a selected layer away from 0,0 and no longer hides the Undo button. After a script that failed, the undo of the write before it says that the failed one may have left changes. Covered by tests/undo-honest.test.js.
- **One reply is one JSON.** A late result of an earlier job and the note about ignored arguments came as extra text blocks, and a script that read the reply with one `JSON.parse` failed. Both now sit inside the answer as `late_result` and `ignored_args`; a separate block stays only when the answer is not a JSON object.
- **`bridge.shift` and `bridge.setPosition` no longer claim to move an Auto Layout child.** Figma ignores `x`/`y` there without an error, so the agent was told the layer had moved. Now the call fails before anything is moved, names the layer and says what to change instead.
- **The package says what it is.** The npm and MCP Registry descriptions and the README title now start with "Figma MCP server", so a search for these words can find Mokido. Nothing changes in how it works.
- **A script can no longer disconnect the plugin.** Code written for an ordinary Figma plugin sets `figma.ui.onmessage`, calls `figma.showUI()` or ends with `figma.closePlugin()`; here that cut the bridge off from its own window, and every later call hung until the plugin was reopened. In `figma_execute_code` and `bridge.define` modules these calls, and `figma.ui.close()`, now do nothing, and the reply names the ignored call in `warnings`. Covered by tests/window-guard.test.js.
- **A program that holds port 8765 is named.** When another program listened on the bridge port (AnkiConnect uses 8765 by default), the tools answered with its raw reply or "open the plugin", and `figma_list_targets` said there was nothing to debug, so reopening the plugin went on forever. The tools now fail with `PORT_TAKEN` and name the program and its PID; once it is closed, the server takes the port by itself within 5 seconds. `--doctor` reports who holds the port, and an install or update warns about a foreign program. The advice in `AGENTS.md` to stop every `node` process is gone.
- **A script that writes in a roundabout way is run.** After one hand-written read, the server answers the next read script itself instead of running it. A script whose only edits were `node[key] = value`, `Object.assign(node, ...)`, `node["remove"]()`, a destructuring target, or a bridge call through another name was taken for such a read, and the edit was lost. The script is now read token by token, and anything that is not clearly the script's own data counts as a write. Covered by tests/hidden-writes.test.js.
- **An agent with another bridge token is not mistaken for a plugin.** Its rejected call made the other agents answer `PLUGIN_TOKEN_REJECTED` for 10 minutes and ask to import the plugin again.
- **Connection errors name the right port and the right culprit.** With another `FIGMA_BRIDGE_PORT` the message still said `:8765`, and when no plugin was connected, or another Mokido server had just closed, the reply also claimed that the plugin did not answer.

## 4.6.0 -- Moki comes alive, safer undo, installer for more clients

**In short.** Moki, the mascot in the plugin window, now has 15 moods and shows at a glance whether the agent is working, waiting, stuck or done. Undo and Pause stay at hand after the work, undo covers copies and instances too and no longer takes older layers with it, and the canvas moves only to what the agent changed. The installer adds VS Code and Copilot CLI, Codex and Gemini CLI, gets `--uninstall` and `--help`, and no longer silently does nothing when `npx mokido` is started through a symlink, as npm does on macOS and Linux. `figma_html` keeps margins, font weights and pills closer to the browser. To update, run `npx mokido@latest --update`, restart your AI client and reopen the plugin.


- **Moki is alive: 15 moods instead of one picture.** The mascot now shows what is going on without reading the text: it looks around while connecting, sleeps when the server is off, tosses shapes while the agent works, balances one shape per queued command, sweats on a long task, takes a photo for a screenshot, braces while stopping, rests on pause, gets puzzled when a task looks stuck, cries next to a red "!" after a failure, peeks at a page when the agent works in another file. The droplet beside it turns into the sign of the state. Every mood flows into any other one (springs, no cuts); in calm Moki yawns, hums, plays with the droplet, follows the pointer and likes to be petted. The system "reduce motion" setting turns the motion off and keeps the poses.
- **"Done!" after the work.** When the agent has changed the file and stays quiet for 2.5 s, the window says what was finished for about 3 s. Not after reads or a failed action. Short gaps between quick commands no longer flip the title back to "Connected".
- **`bridge.replaceWithInstance` keeps the component's own size.** In an AutoLayout parent the sketch's HUG or FIXED sizing was copied to the instance: a 312x48 button put in place of a hugging sketch became 312x19, and a hugging component in place of a fixed one stopped following its label. Only FILL carries over now, since it belongs to the slot; `keepSize: true` still takes the sketch's size.
- **A failed script names what it left on the canvas.** The error reply of `figma_execute_code` (and `figma_job_status`) now carries `created`, `modified` (tracked ids, at most 20 of each, with the total) and `checkpoint_id` when the script changed something before it threw, so the agent finishes or rolls it back instead of running it again and doubling the layers. Two failures got codes and hints: `FILL_BEFORE_APPEND` (FILL set before `appendChild` or outside Auto Layout) and `FIGMA_NETWORK` ("Unable to establish connection to Figma after 10 seconds": Figma's own connection, not the bridge).
- **Server instructions list the arguments of the main tools.** In clients where the model writes scripts against the tools it sees only the instructions, not the schemas, and guessed argument names. One line now gives the arguments of figma_inspect, figma_execute_code, figma_screenshot and figma_job_status; the rest is worded shorter to stay under 2000 characters, and a test checks the names against the schemas.
- **`figma_html`: margins across the axis, in wrapping rows and with `space-between`.** Only margins along a plain row or column were translated; the others moved the children, and the container fell back to ABSOLUTE positions. The walker now reads the margins of flex children: what all children share becomes the container's padding (and the spacing of a wrapping row, as in `margin: 0 8px 8px 0` chips), the rest is the child's own padding or a wrapper with a `margin-wrapper` warning, and `margin: 0 auto` in a column centers the children. Negative margins still end in the position check. A wrapper around a translucent child no longer applies its opacity twice.
- **The canvas moves only to what your agent changed.** Auto-zoom used to jump to your own selection after every command, reads and screenshots included. Now it goes to the layers the call created or changed (tracked ones: direct property edits without `bridge.snapshot` do not move it) and stays still after reads and screenshots.
- **Layers a script creates are journaled again.** In Figma the methods of the `figma` object are read-only, so the wrappers that record `figma.create*()` calls were silently not installed: no `created` ids, no checkpoint, nothing for Undo or figma_rollback. They are now defined as own properties; `createSection` and `createTable` are recorded too. `clone()` and `createInstance()` called on a node, and everything a `bridge.define` module creates, are recorded as well: node methods cannot be wrapped in Figma, so these calls are routed through the journal when a script is compiled (strings, comments and regular expressions are left alone, line numbers in errors stay the same, a script the scanner is not sure about runs as is). Not recorded: `node["clone"]()`, `node.clone?.()`, and `bridge.replaceWithInstance` over an older layer, because rollback could not bring that layer back. The ten or so throwaway layers the plugin used to create and delete on its first command are gone. Rollback no longer deletes older layers together with a new container: a created frame, group or component that holds content from before the call stays, and the reply says so (`kept`, or an error that points to Ctrl+Z). The plugin hides Undo when the last write is not in the journal, so it never reverts an older action instead.
- **Installer: `--help`, and unknown arguments no longer install.** `install.mjs` ignored arguments it did not know, so `--help` or a mistyped `--updte` ran a full install. Now `--help` / `-h` print the options, an unknown argument or `--token` without a value prints them with exit code 2, and nothing is written.
- **Installer: `npx mokido` works when started through a symlink.** npm on macOS and Linux starts a package through a link in `node_modules/.bin`; `install.mjs` compared that path with its real one, took itself for an imported module and exited with code 0 without printing or installing anything. Both paths are resolved now. The closing text names the clients it registered (it said `Detected: canonical`), says so when no known client was found and where to copy the entry from, gives the first start of the plugin through the menu, and on macOS how to reach the hidden folder and the Cmd shortcut. Covered by tests/install.test.js, on Linux in CI with a real file symlink.
- **Installer: desktop apps on macOS and Linux get the full path to Node.** Apps started from the Dock do not see the shell's PATH, so with Node from nvm or Homebrew the entry `"command": "node"` fails there with `spawn node ENOENT`. Configs of Claude Desktop, Cursor, Windsurf and Antigravity now name the Node that ran the installer (for Homebrew the link in `bin`, which survives upgrades). Windows and Claude Code keep `node`. `--update` no longer resets a full path set by hand, and `--doctor` says when that Node is gone. Covered by tests/install.test.js; not tried on a real Mac.
- **Installer: VS Code and Copilot CLI, Codex, Gemini CLI.** `install.mjs` now registers the server in `~/.copilot/mcp-config.json` (read by VS Code and Copilot CLI), `~/.codex/config.toml` (Codex CLI, IDE extension, desktop app) and `~/.gemini/settings.json`; `COPILOT_HOME` and `CODEX_HOME` are respected. `config.toml` is edited in place: only our command, args and tokens change, comments and other keys stay byte for byte, and a layout with inline or dotted keys is left alone with a `codex mcp add` command to run by hand.
- **Installer: existing configs are read and written with more care.** An empty config and one saved by Windows PowerShell with a byte order mark were skipped as broken; now the server is added. A config that is a symlink (dotfiles) was replaced with a regular file; now the write goes to the file behind the link. On macOS and Linux the file keeps its permissions (a `0600` config with tokens became readable by others). Covered by tests/install.test.js, permissions only on macOS and Linux.
- **Installer: `--uninstall`.** There was no way back: deleting `~/.mokido` by hand left a server that cannot start in every client config. `npx mokido --uninstall` takes the entry out of all of them (other servers, settings and the comments in Codex's `config.toml` stay, a `.bak` is kept), deletes the installed files, names what it did not write and leaves it, and exits with code 1 when a config could not be edited. Covered by tests/install.test.js.
- **`figma.loadFontAsync('Inter')` says FONT_BAD_ARGS.** A wrong argument used to come back as FONT_NOT_LOADED with Figma's validation text. The plugin's own check now runs in Figma, also in scripts that go through the server's font prelude and in `bridge.define` modules.
- **Internal.** `router.js` is split: REST tools and the UI card live in `route-rest.js` and `route-ui-card.js`. `build-plugin.mjs` keeps the line endings of the files it writes, whatever the sources have. `node scripts/run-tests.mjs` runs all suites and names why a red one failed; tests/plugin-messages.test.js no longer depends on the speed of the machine. Test ports depend on the checkout folder (tests/helpers/test-port.js), so suites run in two worktrees at once no longer break each other.
- **One undo step per agent write.** The plugin calls `figma.commitUndo()` after every write, a script that failed halfway included, so Ctrl+Z is meant to take back one action at a time. The server marks each script with `writes: true/false`; a command without the mark (an older server) counts as a write.
- **Plugin window: Pause (header) and Undo (next to the last action) stay after the work is done**, Undo also on pause and after a failure. Pausing a running command says "Stopping..." until that command ends; a write with a screenshot is shown as work, not as a screenshot; the "Looks stuck" text warns that reopening the plugin clears undo steps; a window that collapsed by itself opens again after 2.5 s of quiet; icon buttons and switches have tooltips and accessible names.
- **`figma_html`: font weights with another spelling.** `font-weight: 600` asked Figma for "Semi Bold" only, so families that call it "SemiBold" or "Demi Bold" lost the font and the weight (Inter Regular). The style is now looked up among the styles Figma has for the family; a weight the family does not have becomes its nearest one, as in CSS; a missing family falls back to Inter of the same weight (both with a `font_fallback` warning). Weights of variable fonts above 900 are Black, not Regular. Text styles match by the same rule. Covered by tests/html-build.test.js and tests/html-text-style.test.js.
- **`figma_html`: pills keep hugging their text.** A hugging frame of one-line texts was frozen at the browser width when the fonts differed, and the text stuck out of the badge. Its width now follows the text: with an icon, several texts, a border, in an absolute badge (it keeps its right edge) and in a row that hugs its pills; a `min-width` still holds. Neighbours pushed along by a wider text are no longer taken for misplaced ones, so rows of pills and links stay in Auto Layout instead of `absolute_fallback`. Covered by tests/html-layout.test.js.
- **`figma_html`: `text-align` of mixed content.** Lines split by `<br>`, loose text next to a block, text in a padded box and a one-line text with `text-overflow: ellipsis` lost an inherited `center` / `right` (LEFT, or a label that wrapped under a wider font). They are now aligned by the container. Covered by tests/html-map.test.js and tests/html-layout.test.js.
- **Wrong argument names are mapped or named, undefined values are no longer called a lost scope.** In Claude sessions 01.10-10.12.2026 agents sent 14 calls with argument names the tools don't declare (Claude Code refuses those before sending: `node_id` on figma_screenshot x3 and figma_read_canvas x1, `mode: "context"` on figma_inspect x3, `offset` on figma_execute_code x3, `max_size` / `max_side` x2, `timeout_ms` on figma_job_status x1); other clients sent them and the server dropped them silently. figma_screenshot and figma_read_canvas now declare `node_id`, figma_inspect declares `mode` (`"context"` = `context: true`, `"map"` / `"table"` / `"flow"` = `view`). Every call goes through `figma/lib/args.js` first: common aliases are mapped to the real name (`node_id`/`nodeId`/`ids` -> `node_ids`, `max_size`/`max_side` -> `max_px`, `timeout_ms` -> `wait_ms`, camelCase forms), and an argument no tool knows adds a text part `ignored_args: ...` to the reply with the closest real name or the list of what the tool takes (`offset` on figma_execute_code: it has none, the full value is in `bridge.state.lastResult`, figma_inspect pages). Options the router honours on tools that don't declare them (`max_output_bytes`, `scale`, `max_px`, `max_output_chars`) pass untouched. All 6 `SCOPE_LOST` errors in those logs were `cannot read property 'x' of undefined` (a node not found, `children[i]` past the end, a missing field), and the hint about helpers from an earlier call sent the agent the wrong way: such errors now come back as `UNDEFINED_VALUE` with a hint about missing nodes, `x.y is not a function` as `NOT_A_FUNCTION`; only `x is not defined` / `x is not a function` stay `SCOPE_LOST`. `READ_REFUSED` now says nothing was read and that `/* run-anyway */` is for a script that writes or needs what figma_inspect cannot return (other pages, variables, computed totals). Covered by tests/tool-args.test.js, tests/bridge-runtime.test.js, tests/output-shrink.test.js and the golden fixtures.
- **Reads in Claude clients: 12000 B by default, pages at full depth with `next_offset`.** A `figma_inspect` reply over 3500 B used to be shrunk by collapsing whole deeper levels first (`… +N deeper`), so a 42 KB tree came back as 553 B and the model re-read the same nodes deeper; the server instructions told every client "max 3900", and models passed `max_output_bytes: 3900` themselves. Now Claude clients (claude-code, Claude Desktop) get a default of 12000 B (`ECONOMY.claudeOutputBytes`, env `FIGMA_MCP_CLAUDE_OUTPUT_BYTES`; an explicit `FIGMA_MCP_MAX_OUTPUT_BYTES` still wins for everyone): in 180 cut replies from 63 logged sessions the median full size was 6064 B, 84% needed more than one 3500 B reply, 18% need more than one 12000 B reply. Clients that keep big outputs inline (Claude Code, Cursor, …) get the rest of a long `figma_inspect` reply as pages of whole lines at full depth: the reply carries `next_offset`, the next page is the same call with `offset: next_offset`, no `next_offset` means nothing is left; a page fills at least 80% of the budget (a single long line is cut rather than ending the page early). Their server instructions no longer mention 3900. Clients that spill big outputs to a file (Antigravity, unknown) keep 3500 / 3900 and the old shrink and instructions. Replies of tools without `offset` (`figma_execute_code`, `figma_job_status`, list tools) no longer suggest one: their cut-line marker, read nudges, refusals and the cap note name `bridge.state.lastResult` or figma_inspect instead. Covered by tests/read-paging.test.js (paging loop over 18 tree shapes incl. exact-fit and one-line-over, page fill on 4 budgets, both client kinds through a real server). The budget is chosen from logs, not from bench runs; a bench comparison of 3500 / 12000 / 24000 is still to do.

## 4.5.0 -- HTML pages into Figma (figma_html), stalled jobs end polling loops

**In short.** The main news is `figma_html`: give it an HTML page (inline or a file) and it builds editable Figma layers in one call, with Auto Layout instead of absolute positions, text that keeps the browser's line breaks, CSS grids, images and SVG, breakpoints, and links to your design system (`var(--token)` binds to Figma variables, text gets matching text styles, `data-component` becomes a component instance). Also new: the server is registered in client configs as `mokido` instead of `figma` (no clash with Figma's own MCP server; `--update` renames it, reconnect the server in your client after updating), a build label between releases, an update check that spots a server still running old code, a late result is no longer lost, and `figma_job_status` on a frozen job now answers `status: "stalled"` so polling loops stop. Details below.

- **figma_job_status on a frozen job: status `stalled`, a repeat poll waits.** A job silent past the stalled threshold (120 s) used to come back as `status: "running"` with `stalled: true`, and every poll after the first stalled one returned at once (`waited_ms: 0`). A Code Mode script looping `while (r.status === "running")` spun 1051 times in 7 minutes (logs 03.12). Now the reply says `status: "stalled"` (the `stalled: true` / `stop: true` fields stay), so such a loop ends after one poll, and a repeat poll waits `wait_ms` like the first one (it still returns as soon as the job finishes, with `late: true`). Covered by tests/job-lifecycle.test.js and tests/output-shrink.test.js.
- **figma_html: page frame clips, underline, letter-spacing, text line boxes.** The root frame of a converted page now clips its content like a browser window, so card shadows no longer grow the frame and its export (08 mobile feed: 414x1275 -> 390x1269). `text-decoration` underline / line-through reaches the TEXT node, or a range of it when a link sits inside a sentence; it and `letter-spacing` (px, from the computed style) are applied after the design-system text style, which used to reset them, and only where the style disagrees. A one-line text box is grown from the glyph area to its line box, so padding derived from it is the CSS padding instead of 1 px more per block (05 profile list drifted down). Covered by tests/html-map.test.js.
- **MCP server name `mokido` instead of `figma`.** Client configs used to register the server as `figma`, so Claude Code saw the tools as `mcp__figma__*` and they collided with Figma's own MCP server, usually also named `figma`. `install.mjs` now writes the entry as `mokido` (tools become `mcp__mokido__figma_*`; the tool names themselves are unchanged). On install and `--update` an old `figma` entry is renamed only when it is ours (our bridge token or our `figma/index.js`); its personal access token, extra env vars and client keys (`disabledTools` and the like) carry over, a foreign `figma` server (Figma's remote MCP, another bridge) stays. When no foreign `figma` is left in `~/.claude.json`, Claude Code permission rules `mcp__figma` / `mcp__figma__<tool>` in `~/.claude/settings.json` and `settings.local.json` are renamed to `mcp__mokido...` (backup `.bak`). `--doctor` reports an entry still under the old name. After the update reconnect the server in the client (Claude Code: `/mcp`). Scripts and prompts that call `mcp__figma__*` or read `mcpServers.figma` need the new name. Covered by tests/install.test.js.
- **Build label between releases.** The plugin settings card and `/status` used to show `4.4.0` for any code after that release. `install.mjs` from a git checkout now computes a label from `git describe`: `4.5.0-dev.58+b4ffd0c` (58 commits after v4.4.0, commit b4ffd0c, `.dirty` for uncommitted edits), stores it in `version.json` as `build`, bakes it into the installed `ui.html` (`PLUGIN_BUILD`) and the server reports it as `serverBuild` in `/status` and in the journal start line. The plugin shows the number with the commit on a small line under it. On the release tag and in an npm install the label is the plain version and `serverBuild` is absent. Version checks (update pill, npm update notice) still compare `PLUGIN_VERSION` / `SERVER_VERSION`. Covered by tests/buildinfo.test.js.
- **`figma_html`: fewer emergency ABSOLUTE layouts on the landing and the dashboard.** (a) A margin before the first child and after the last one of a flex container now goes to its padding (leading when the row is aligned to the start or hugs, trailing when aligned to the end or hugging; a centered row or free space is not a margin), equal margins between children still make `itemSpacing`; the navbar links (`margin-left: 32px` on every link) become spacing 32 + padding-left 32 instead of ABSOLUTE. (b) Block flow with different margins between children (hero: 24, 20, 36, 64) used to fall back to ABSOLUTE: the smallest margin is the spacing, a bigger one goes to the next child's padding (an unpainted Auto Layout child) or to a thin wrapper layer with a warning, as for flex. (c) A flex row whose children all grow with unequal `flex-grow` (`flex: 2` and `flex: 1`) is built as a native Figma GRID (`layoutMode GRID`, FLEX column sizes, `gridColumnGap`, `setGridChildPosition`) because Auto Layout FILL splits the space equally; when the children have padding the track values are the measured widths (css adds the grow share on top of padding), otherwise the grow values. Equal grows, fixed widths mixed with grow, wrap and hugging rows stay plain rows; a Figma that rejects GRID gets the plain row and a `grid_unsupported` warning. Padding that came from a margin is marked in the plan (`build.marginPad`) and never bound to a token. Checked on the stub with a small Auto Layout model (`tests/helpers/al-sim.js`, `tests/html-layout.test.js`), not in live Figma.
- **`figma_html`: svg `currentColor` takes the element's color.** Checkmarks (green in the etalon) and grey logos came out black because `createNodeFromSvg` has no CSS color context. When the walker serializes an `<svg>`, `fill` / `stroke` / `stop-color` / `flood-color` / `lighting-color` set to `currentColor` (attribute, inline `style`, a `<style>` inside the svg) are replaced with the computed `color` of that very element, nested ones included (a translucent color adds `fill-opacity` / `stroke-opacity`). The page DOM is not touched (a clone is edited). Colors set only by an external CSS rule on svg parts are still not carried over.
- **`figma_html`: inherited `text-align` reaches the TEXT.** On the landing etalon `.hero { text-align: center }` left the h1 and the lead paragraph LEFT in Figma. The walker now reads the computed `text-align` (inherited from any ancestor; `start`/`end` follow `direction`) into `style.textAlign`, and a multi-line text takes it as `textAlignHorizontal` (center, right, justified). One-line text is still aligned by where its box sits in the container.
- **`figma_html`: an `<img>` with an SVG source is a vector, not an image fill.** `figma.createImage` takes PNG/JPEG/GIF only, so on the mobile feed etalon the covers (`data:image/svg+xml`, 100% x 100%, `object-fit: cover`) became grey placeholders with `img_failed`. Now a `data:` SVG (base64 or url-encoded) goes through `createNodeFromSvg`, fitted into the img box by `object-fit` (cover: bigger scale, centered, in a clipping frame; contain / scale-down: smaller scale; none: as is; fill, the default: stretched), the layer is named from `alt` (else `image`), and such an img is no longer merged into the container fill. Raster images are unchanged. New module `html-img.js`. An external `.svg` URL is still a placeholder with a warning (the walker cannot fetch it).
- **Test: tool size limits count what the model gets.** tests/output-shrink.test.js now measures `getActiveTools()` in both modes (no REST token / with token): description chars (limit 9000) and full JSON bytes incl. parameter schemas (limits 29000 / 34000 B), and prints the headroom; figma_html description <= 450 chars.
- **`install.mjs --update` detects a running server on old code.** The same version number before and after an update (4.4.0) left a master on :8765 running old code unnoticed. `/status` now also returns `codeHash` (12 hex of sha256 over every `figma/**/*.js`, taken at server start) and `startedAt`; the update compares `codeHash` with the files it just installed and, on a mismatch (or a master without the field), says the server is old, shows its PID and how to restart it. Nothing is killed. Check by hand: `curl -H "X-Bridge-Token: <token>" http://127.0.0.1:8765/status`. The fields are not part of any tool reply. Covered by tests/install.test.js.
- **figma_html: CSS grid without native GRID.** One row of tracks becomes HORIZONTAL (fr track FILL, px track FIXED); several rows of equal tracks without span become HORIZONTAL + WRAP with both gaps and FIXED children; spans or unequal tracks become a VERTICAL stack of `row N` frames with the warning `grid_rows` (gap tokens by meaning: row-gap to the stack, column-gap to every row frame). Never ABSOLUTE. Rules live in `html-grid.js` (`htmlGridStrategy` is the place for native GRID later); the walker also hands over `grid-template-columns`.
- **figma_html: text styles by exact match.** A text whose family, font style, size and line height (0.5 px; AUTO = browser normal) equal a local text style gets it (`setTextStyleIdAsync` on the whole TEXT, before the ranges, which stay as edits on top); several matches: the one named like the element class (prefix `t-` dropped), else the first by name; a class like a style name whose values differ sets nothing and warns `text_style_differs`. Texts inside instances are not touched. The reply gets the counter `text_styles`. Covered by tests/html-text-style.test.js (all DS etalons: every text with exact values got its style).
- **figma_html: breakpoints.** `widths` roots are named `<name>@<width>`, at most 4 widths per call (more is an error), the reply carries one counter line per root (`per_root`); covered by tests (order, gap 80, page height, hidden `display:none` elements make no layers, two-width reply under 1500 B).
- **figma_html: `data-component` becomes a component instance.** An element with `data-component="Button"` (optional `data-variant="Variant=Primary, Size=M"`, `data-prop="Label"` on a text element inside) is looked up among local component sets, single components, then the same ignoring case and separators, then library components already used in the file; the default variant is instantiated and one `setProperties` sets the variant (names and values without case, BOOLEAN as true/false), the texts go into TEXT properties by `data-prop`, else in order, else into the visible text layers. Children are not built, only size (a px the CSS declared), opacity and visibility are overridden, an instance is never detached or stretched. Not found: plain frames as before. The reply gets an `instances` counter; warnings `component_not_found`, `variant_unknown`, `text_override_mismatch`, `instance_size_differs`. New plugin part `html-inst.js`; the walker reads `data-prop`. Stub only, not yet measured in a live file.
- **figma_html: `var(--token)` binds to Figma variables.** A CSS variable in a fill, border color, text color, padding, gap, corner radius or border width is looked up among the file's local variables (name normalized: `--status-ok-bg` = `status/ok-bg` = `Status/OK bg`, also collection + name) and bound with `setBoundVariableForPaint` / `setBoundVariable`; a missing, ambiguous or wrong-type variable keeps the raw value and adds one merged warning (`var_not_found`, `var_ambiguous`, `var_type_mismatch`, `var_expr`; a stale value is bound and reported as `var_value_differs`). The reply gets a `bound` counter. New plugin part `html-ds.js`. Stub only, not yet measured in a live file.
- **HTML to Figma in one call.** New tool `figma_html` and macro `bridge.fromHtml(html, { width | widths, height, parent, name, x, y })`
  build a screen from one HTML document (or a local `.html` path): the plugin window lays it out in a hidden iframe, flex becomes
  Auto Layout, text keeps its font and mixed styles, fills, gradients, borders, radii, shadows, svg and `data:` images are kept, and
  the reply (under 3500 bytes) reports layers, Auto Layout share, `absolute_fallback`, a 1 px box self-check and up to 10 warnings.
  Components and variables from `data-component` / `var(--token)` arrive in the next slice. Checked on a stub and fixtures only,
  not yet in live Figma.
- **`figma_html`: text keeps the browser's line count.** When the box self-check placed a container's children
  ABSOLUTE, one-line labels got the browser's exact width, and Inter in Figma is a little wider, so "Pricing" or
  "Log out" broke onto a second line. One-line text now stays hug-width, and after the build every text is compared
  with its line count in the browser: a one-line text that wrapped goes back to hug, a multi-line one is widened by
  up to 4%, and whatever still wraps is reported as `text_wrapped` (in the reply) with a warning naming the text.
- **`figma_html`: box self-check no longer cascades.** It used to compare absolute coordinates top-down, so one text a few px
  taller shifted its neighbours and ancestors and half the screen went ABSOLUTE. Now size and position (relative to the real parent) are
  judged apart, bottom-up, with a 2 px threshold: a leaf with a wrong size is resized on the spot (one-line text is left alone), a container
  with right children and a wrong size is fixed in place, and only the children of a container that has right sizes but wrong positions go
  ABSOLUTE. The reply still reports the share of boxes within 1 px. The converter iframe also hides its scrollbar (it ate 15 px of width on tall pages).
- **`figma_html`: cover images and truncated text.** An `<img>` that fills its container is now really turned into an IMAGE fill of
  that container (before, the fill came out empty and the cover vanished); if the image cannot be created (not a `data:` URI, bad bytes)
  the container gets a grey placeholder and a warning, never nothing. `white-space: nowrap` + `text-overflow: ellipsis` becomes one line with an
  ending ellipsis at the container width, `-webkit-line-clamp: N` becomes `maxLines: N` with an ending ellipsis, so headlines no longer wrap into 2-3 lines.
- **`figma_html`: margins and absolute children.** A margin on a flex child is no longer lost: equal gaps become the container's spacing, a bigger one
  goes into the child's padding (unpainted Auto Layout) or a wrapper layer with a warning. Absolute children get their size by the rule: declared px fixed,
  undeclared Auto Layout frame or one-line text hug, undeclared leaf fixed, 100% or both opposite sides fixed with STRETCH constraints.
- **Internal split, no behavior change.** The server moved from one 213 KB `figma/index.js` into modules under
  `figma/lib/` (`index.js` stays the entry point and re-exports the same names for tests). The plugin is now
  edited in `figma-plugin-src/` and built into `figma-plugin/code.js` by `node scripts/build-plugin.mjs`; the
  built `code.js` is still in the repository and in the npm package. `tests/structure.test.js` fails when
  `code.js` is out of date with its sources.
- **The update notice now reaches npx installs.** The startup check compared the installed git commit with
  `main`, and an `npx mokido` install has no commit, so it never said anything. It now compares the server
  version with the latest `mokido` release on npm (once a day, cached in `~/.mokido/update-check.json`), so
  it works for npx and clone installs alike and no longer fires on docs-only commits. The notice gives both
  commands: `npx mokido@latest` and `git pull` + `node install.mjs --update`.
- **`npx mokido@latest --update` everywhere.** The plugin's "Update needed" hint and Copy command said
  `npx mokido --update`, which can rerun the version npx cached last time.
- **README: an "Updating" section** under Quickstart; AGENTS.md says to `git pull` before `--update`.
- **A result that arrives late is not lost.** When a job finishes after nobody is waiting (the call timed out,
  or `figma_job_status` had already said `stalled`), the next Mokido call in the same process starts with a
  `late_result` block (a short line, 300 bytes at most). `figma_job_status` hands the finished result out once,
  marked `late: true`.
- **`figma_job_status` never reports a link error as a job error.** If the bridge that ran the job restarted,
  it answers `JOB_STATE_UNKNOWN` (outcome unknown; make one cheap read, do not rerun blind) instead of a
  misleading failure.
- **Clearer `stalled` and `PLUGIN_BUSY` texts.** `stalled` says STOP, names the silence in seconds, and tells
  the model not to poll or rerun (a late finish arrives as `late_result`); a second poll says the same, short.
  `PLUGIN_BUSY` with a silent job tells the model to ask the user to look at Figma.
  Env: `FIGMA_MCP_STALLED_MS` (default 120000), `FIGMA_MCP_JOB_EXPIRE_MS` (default 30 min, `0` = never).
- **Process journal `mokido-server.log`** in the OS temp folder, on by default: start, master/proxy role
  changes, why the process exited, stack of an uncaught error. Never written: script code, Figma file
  names, the bridge token. Capped at 256 KB. `FIGMA_MCP_LOG_FILE=<path>` moves it, `FIGMA_MCP_LOG_FILE=0`
  turns it off.
- **Fonts: a named timeout and one load per font.** A font load that does not finish in `FONT_LOAD_TIMEOUT_MS`
  (4900 ms) is taken as done, and if the next write then fails on an unloaded font the error is
  `FONT_LOAD_TIMEOUT` naming the font. `loadFontAsync` with bad arguments fails at once with `FONT_BAD_ARGS`.
  The three Inter styles load in parallel: worst case about 5 s instead of 15. A new lint warns about a font
  load in a script that never edits text.
- **The plugin UI keeps results it could not send.** The last 5 (images stripped) are resent when the socket
  reconnects.
- **A write through `bridge.require(...)` is no longer refused as a read.** A script that calls a method on a
  saved module counts as a write unless every called method has a read name (`get`, `find`, `list`...), so it
  runs and gets the after-write capture.
- **Second instance without the bridge token gets a clear hint.** Instead of a bare 403 (or a misleading
  `REST_TOKEN_MISSING`) it answers `BRIDGE_TOKEN_REQUIRED`: set the same `FIGMA_BRIDGE_TOKEN` in every MCP
  client, or remove it everywhere.
- **`figma_inspect` with `find` suggests `like`/`compare`** when it returns many alike hits.

## 4.4.0 -- new plugin window with Moki, one install folder

- **One install folder, `~/.mokido/mcp`.** Every client config (Antigravity, Antigravity IDE, Claude Code,
  Claude Desktop, Cursor, Windsurf) now points at this single copy. Before, Antigravity got its own copies
  under `~/.gemini/antigravity*/mcp/` and the shared one sat in the pre-rename `~/.figma-mcp-bridge/mcp`:
  copies of different versions ended up running side by side, and the plugin asked to update because the
  oldest one held port 8765. `--update` moves the bridge token over and removes the old copies (only the
  files it installed there; Antigravity's own files and other MCP servers stay).
- **Re-import the plugin once** from `~/.mokido/mcp/figma-plugin/manifest.json`. Until then the old plugin copy
  in `~/.figma-mcp-bridge` is kept and refreshed, so it keeps connecting; the next `--update` after the
  re-import removes `~/.figma-mcp-bridge` altogether.
- **The server exits with its session.** Besides stdin `close`, it now exits on stdin `end` and when its
  parent process is gone (checked every 2 s; `FIGMA_MCP_PARENT_CHECK_MS=0` turns that off), so a server left
  behind by a closed agent no longer holds port 8765 and the plugin socket; a live server takes the port over.

- **New plugin window with Moki.** The old HUD (tabs, log, metrics) is replaced by a 360x240 companion window:
  Moki on the left, a speech bubble with what is happening right now, at most two buttons, and a trace line
  ("Done: Rename layers · 5 min ago", click to select the node). 12 states, each with its own text: connecting,
  ready, working (step N of M and a real progress bar), screenshot, queued, long task, looks stuck, paused,
  last action failed (Copy error), server not running (retry countdown, `npx mokido --doctor`), token mismatch,
  agent working in another file. A version mismatch with the server is an "Update needed" pill in the header.
- **Window:** resizable by the corner (320x220 to 640x600, size remembered); long titles, errors and file names
  are trimmed instead of growing the window. Compact view: Square (big Moki, resizable) or Bar 280x48, expands by
  itself when something fails. Pause / Resume and Undo (with how many checkpoints are left) sit next to the task.
- **Settings** behind the gear: server address (reconnects on change), plugin and server versions, real ping,
  theme (Auto follows Figma / Light / Dark), language (English / Russian), open as Full or Compact, compact style,
  auto-zoom, smart placement, collapse while the agent works. Auto-zoom and smart placement now apply on start.
- **Fixes in the plugin UI:** no more "CONNECTED" before the socket is open; reconnect backs off 1.5 to 10 s
  instead of every 1.5 s forever; several commands at once are tracked by id (one finishing no longer shows idle);
  no Google Fonts (works offline); no `install.py` / port hardcoded in texts.
- **Server:** answers `CLIENT_READY` with `CLIENT_ACK { clientId }` and adds `limits` (`escalateMs`,
  `stalledAfterMs`) to `GET /status`, so the plugin shows "long task" / "looks stuck" at the server's thresholds.
- **`figma_inspect` props/variant on sets and masters.** `props` on a COMPONENT_SET or COMPONENT returns the property definitions (`{type, default, options}`, `#id` dropped) instead of null; a variant inside a set reads its parent set's. `variant` on a set lists each variant property with its values. Instances are unchanged.
- **`figma_inspect` props:["texts"].** All TEXT descendants of a frame as `id characters` lines, full text (no 40-char cut), paged with `offset=K` like the outline. `props:["text"]` on a non-TEXT node now answers with a hint to use "texts" instead of null.
- **`figma_inspect` find with no match names the page.** Without node_ids, "no matches" now says which page was searched and lists the match count on the other pages (loads at most 8 of them), since a find only covers the current page.
- **`install.mjs` names a server left running from before the update.** Only one server process owns port 8765; one started before `--update` keeps the old code in memory, so the plugin kept asking to update. The installer now asks the running server for its version and, if it differs, prints the version, the PID and how to restart it (`/mcp` reconnect, close that session, or stop the process). `/status` reports `pid`.

## 4.3.0 -- renamed to Mokido

- **New name: Mokido.** Two other projects are also called "Figma MCP Bridge", and Figma's brand guidelines ask
  third-party products not to use "Figma" or "Fig" in their names. The npm package is now `mokido`
  (`npx mokido`), the repo is `kolganovr/mokido` (old links redirect), the MCP Registry name is
  `io.github.kolganovr/mokido`, and the Figma plugin is called "Mokido".
- **Nothing to migrate:** tool names (`figma_*`), the plugin id, the install folder `~/.figma-mcp-bridge` and the
  token file stay the same. After `npx mokido --update` Figma may list the plugin under its old name
  "Antigravity Bridge" until you re-import the manifest.
- `@kolganovr/figma-mcp-bridge` is deprecated in favor of `mokido`.

- **MCP tool annotations:** every tool now declares `readOnlyHint`, `destructiveHint`, `idempotentHint` and
  `openWorldHint` (live tools never leave the machine; `figma_execute_code` and `figma_rollback` can delete nodes).
  Clients can use them for permission prompts; tool descriptions are unchanged, so no extra tokens per turn.
- **CI:** GitHub Actions runs all seven suites on Node 18 and 22, Ubuntu and Windows.

## 4.2.7 -- self-contained compare, find with subtree, setText for mixed fonts

Measured on the internal bench stand (Antigravity CLI, Gemini Flash low, seeded tasks in a live Figma file, pass
checked against the file state): model turns per series on seven tasks 112 -> 83 (-26%, k=3 equivalent), sum of
medians 36 -> 28, verify turns after a write 11 -> 1 per series, pass 21/21 -> 35/35 (k=5). On three new control
tasks (table, instance variants across breakpoints, overlay) the gain is small: 77 -> 74 turns, pass 8/9 -> 9/9.

- **`compare` / `like` are self-contained:** the diff shows height (`height 40 (ref 44)`), `strokeAlign` and
  per-side stroke weights (`stroke sides 0,0,1,0 (ref 1,1,1,1)`), and ends with a `REF #id: ...` line of exact
  reference values to copy in `figma_execute_code`, so no `props` read is needed after it.
- **`find` returns a subtree:** with 1-8 root hits (nested hits inside a found container are not roots) the reply
  is their outline at auto depth; `find_text` names the direct parent layer and the screen.
- **`view:"flow"` without `node_ids`** walks the top-level screens of the current page, with an honest
  "scanned N of M" line when the walk is cut.
- **Outline:** a TEXT line no longer repeats the layer name when it equals the text; mixed fonts show as
  `mixed(Family/Style+Family/Style) size`; auto depth reserves 300 B for the reply envelope (measured) instead
  of 500, so outlines go one level deeper within the same 3500 B.
- **`bridge.setText(textNode, "text")`** loads every font range and keeps styles by words (first word keeps the
  first word's style, the rest the tail's); tool descriptions point to it instead of `characters =`.
- **Font memo** also wraps `ensureFont`, so a loop of loads fetches each font once.
- **After a write:** overlay ids are taken from the `openOverlay` result when the script keeps them in
  variables; flow in `after` covers the whole top-level screen of the trigger; a write into an instance layer
  reports that the main component and other instances are untouched; up to 8 nodes are shown at depth 1;
  `figma_job_status` of a finished write carries `after` too; the misleading "Nothing was created" note is gone
  when `after` is not empty.
- **Hints:** `similar` ignores instance internals, bare containers and reference frames and does not mix
  variants; the table hint needs row/cell/column words, not a lone `header`; `figma_inspect` accepts
  `node_id` and `ids` as aliases of `node_ids`; tool descriptions spell out `a:start/center` and mention
  `like` / `compare` in the read-script nudge.
- **Plugin reload needed** (`figma-plugin/code.js`).

## 4.2.6 -- fewer model turns per task (measured on the bench stand)

Measured on an internal bench stand (Antigravity CLI, Gemini Flash low, seven seeded tasks in a live Figma file, k=3,
pass checked against the file state): median model turns summed over the seven tasks 60.5 -> 50 (-17%),
input tokens 1.06 M -> 0.83 M (-22%), pass 15/17 -> 21/21 (before -> after this release).

- **Write replies re-read for the model (`after`):** a write reply now leads with a compact outline of the
  nodes the code touched and of new ids from its result ("Already re-read for you ... no verify call
  needed"), up to 12 ids within 1400 bytes; after a prototype macro it is `view:"flow"` of those ids.
  Verify reads after a write dropped from most runs to almost none.
- **Macro signatures from the server:** a script that only looks at a macro (`bridge.X.toString()`,
  `String(bridge.X)`, `typeof bridge.X`, `Object.keys(bridge)`) is not sent to the plugin; the reply is the
  call signature (`componentize`, `setProps`, `setText`, `replaceWithInstance`, `shift`, `moveInto`,
  `fitSection`, `setPosition`, `setReaction`, `openOverlay`, `closeOverlay`).
- **Overlay guard:** assigning `overlayPositionType` / `overlayBackground*` or writing a raw OVERLAY
  reaction without `bridge.openOverlay` is refused up front (`USE_OPEN_OVERLAY`) with a ready call built
  from the script's ids. When `openOverlay` reports MANUAL STEP, the lead says the link is done and the
  overlay look is set by the user in the Prototype panel (a `done` field), so the model stops.
- **Plugin `bridge.openOverlay`:** overlay position / background / background interaction are read-only in
  the Plugin API; the reaction is set first, the look is tried field by field, and the result reports
  MANUAL STEP instead of failing with `no setter`. Rollback of the snapshot no longer throws.
- **Font loads in agent code memoized:** repeated `figma.loadFontAsync` of an already loaded font could
  hang 20-150 s (after `exportAsync` or a series of loads), sending simple writes into a job. Scripts that
  call `loadFontAsync` get a one-line prelude loading each family/style once (line numbers unchanged).
  Runs with `figma_job_status`: 3 of 7 -> 0 of 9.
- **`diff` is ignored for now:** the plugin's before-snapshot for `diff:true` could hang the same way; the
  server does not pass it and says so in the lead. (The plugin also caps the before-snapshot at 5 s.)
- **inspect hints:** `similar` points to `compare` when an outline shows several nodes of the same
  structure that differ; the shrink note for inspect leads to narrower `node_ids` / `compare` / `props` /
  `offset=K` instead of a `bridge.state.lastResult` read script.
- **Plugin reload needed** for the `openOverlay` and before-snapshot changes (`figma-plugin/code.js`).

## 4.2.5 -- read guard, prototype reactions, safe componentize

Measured on two Antigravity prototype sessions of a second user (Gemini Flash, plugin 4.2.2, intranet file
with thousands of nodes): 60-64% of input tokens went into hand-written read scripts in execute_code
(ignoring the use_instead nudge up to 54 times in a row); page-wide scans froze the plugin for 2-12 minutes;
prototype reactions and overlays caused repeated union validation errors.

- **Read guard (server-side, works with older plugins):** the first hand-written read in `figma_execute_code`
  runs with `use_instead`; the 2nd read in a row is NOT run, returning the result of the equivalent
  `figma_inspect` call (a `redirected` note leads the reply); the 3rd and later are refused (`code: "READ_REFUSED"`).
  A `figma_inspect` call or any write resets the streak. Comment `/* run-anyway */` lifts the guard.
- **Page-wide scans blocked:** read scripts calling `figma.currentPage.findAll`, `figma.root.findAll`, or a
  whole-page reaction walk are refused up front (`PAGE_SCAN_BLOCKED`) with a scoped `figma_inspect` call;
  write scripts with such scans run but receive a `lint` field. After a job reports `stalled`, the reply
  sets `stop: true`, and repeated `figma_job_status` checks return immediately.
- **Prototype reactions (`figma_inspect view: "flow"`):** inspects source nodes, triggers, actions, targets,
  transitions, and overlay frame settings scoped to `node_ids` with node and time caps. New macros:
  `bridge.setReaction(node, {trigger,to,nav,transition,action,replace})`,
  `bridge.openOverlay(node, overlayFrame, {position,dim,closeOnOutside,transition})`, and
  `bridge.closeOverlay(node)`. Reaction and overlay changes are snapshotted for `figma_rollback`.
  `bridge.info().reactions` provides a schema cheat sheet. Union validation errors on `set_reactions`
  (3-6 KB) are compressed to the closest branch (~300-550 B).
- **Safe componentize rewrite:** raw `figma.createComponentFromNode(` in scripts is rewritten by the server
  to `bridge.componentize(` to avoid forcing AutoLayout frames to FIXED, reporting a `lint` notice.
- **Tool description and instructions:** `figma_execute_code` description notes `bridge.componentize`,
  reaction macros, and forbids page-wide `findAll`. Server instructions fit within 1993 chars (under 2000 limit).

## 4.2.4 — find the copies of a reference, not just diff given ones

Measured on Antigravity session `87bd6b0a` (Gemini Flash, 4.2.3, one task: redo the dropdowns of one
scenario after two reference links): 90 MCP calls, 67 `figma_inspect`. About 34 of them only paired
references with their copies on 1366/768/360 (the target was a whole screen, the menu copy had another
name), ~14 more read a nested instance's variant, and a series of `props` read the reference values
`compare` reported only as "missing in target". `compare` was used once before the write.

- **`figma_inspect like: "<ref id>"`** (and `bridge.like(refs, roots)`): finds every copy of the
  reference under `node_ids` (default: its top section) — instances of the same component set, or the
  same type+name, or (renamed copies) the same child names — and diffs each. Copies with the same diff
  set form one group (the diff printed once, the ids listed), the shared screen-name prefix is said
  once, matching copies end on one line. One call answers "where are the broken ones and what is off".
- **`compare` gives the reference's own line for a missing child** (`missing in target (ref #id TEXT
  …size:fill/hug font …)`), so the write needs no extra read of the reference.
- **An extra wrapper is one line** (`wrapper not in ref (FRAME) — ref holds "Title" directly`), and the
  wrapped children are still compared, instead of a `missing` per child plus an `extra` per frame.
- **Another variant is one line**: `compare` no longer walks into an instance whose component/variant
  differs (its children follow the variant; a section-wide `like` went from 23 lines per copy to 1).
- Server instructions: a screenshot to orient beats a series of reads (a turn re-sends the whole chat).

## 4.2.3 — read a section in one call, diff against a reference

Measured on Antigravity session `9672b93e` (Gemini Flash, 4.2.2, one task: fix six dropdowns after a
correct one): 75 MCP calls, 66 of them `figma_inspect` — reads now went through inspect, but in small
steps: depth 1, then deeper, then `props` for stroke weights, corner radii, effects, sizing.

- **`figma_inspect compare: "<ref id>"`** (and `bridge.compare(ref, targets)` in code): per node only
  what differs from the reference — layout, alignment, sizing, per-side stroke, per-corner radius,
  effects, clip, font, component/variant; children matched by name; geometry and text content skipped.
  `identical` when done, so the same call verifies the write.
- **The outline goes as deep as fits** when `depth` is omitted; a node cut by the depth ends with
  `children:N`. Wide nodes list up to 200 children, so `offset` paging reaches all of them (it used to
  page over a list already capped at 15).
- **The outline line carries the non-default facts** that cost separate `props` calls: `a:start/center`
  alignment, `size:fill/hug` for children of AutoLayout, `abs`, per-side stroke `stroke:#E8EAF0/0,1,1,1`,
  per-corner `r0,0,3,3`, `shadow:0,4/20 #000@0.1`; instances show their component set instead of
  repeating the variant list.
- `context: true` comes back as one-line strings (siblings were shrunk to `{object with 2 keys}`).
- `figma_list_targets` with nothing connected says what to ask the user (the model spent 8 turns
  grepping the server source instead).

## 4.2.2

Theme: reads go through `figma_inspect`, not hand-written scripts. Measured on Antigravity session
`e6524905` (Gemini Flash, 3 tasks on 4.2.1): 76 MCP calls, ~69 of them read-only `figma_execute_code`
scripts plus 15 calls slicing `bridge.state.lastResult`; `figma_inspect` was never called.

- **`use_instead` — a ready read call in every hand-written read.** A `figma_execute_code` script
  that only reads (no canvas writes, nothing created or modified) gets, as the FIRST field of the
  reply, the `figma_inspect` call that reads the same nodes — node ids, the `find` query, `find_type`
  and `props` lifted from the script, `view: "table"` for walks into rows / headers / cells — plus a
  count of read turns spent in a row. Slicing `bridge.state.lastResult` gets the call that replaces the
  walk it came from. The 4.2.1 one-time generic tip is gone: replayed on that session, the new
  classifier flags all 63 reads and none of the 3 writes.
- **`figma_inspect view: "table"`.** Tables are found by structure (rows in one column with the same
  cell count), never by layer names: per table the header, every column's title, width, sizing and
  contents (text samples, component + variant counts such as `checkbox State=Default×6 State=Disabled×2`),
  and the ids of the first row and its cells. Several `node_ids` = several screens compared in one call.
- **Tool texts say it first.** `figma_execute_code` is described as the WRITE tool and routes reads to
  `figma_inspect`; the server instructions' rule 1 is now "READ with figma_inspect", rule 2 "WRITE the
  whole change in ONE figma_execute_code call" (they used to say read, change and verify in one script).
- **Shrinking keeps the most that fits.** Plain data is pruned on a grid (depth × array length ×
  string length) and the largest result under the budget wins, instead of fixed levels that dropped a
  4444-byte reply to 651 bytes. A cut hand-written read points at `use_instead`, not at slicing.
- **Reads leave no checkpoints.** A call that journaled nothing no longer gets a `checkpoint_id`, so
  60 reads can't push real writes out of the 50-slot ring or become `figma_rollback("last")`.

## 4.2.1

Theme: fewer model turns per task. Server side:

- **An outline is no longer cut mid-string.** Multi-line results (the `figma_inspect` outline) shrink
  by whole lines: the deepest indent levels collapse first (`… +N deeper`), then the tail is cut on a
  line boundary and ends with `… +N more lines (T total) — pass offset=K`. A 25-line outline now
  arrives whole; before, one long string was chopped at 400 characters and the child tree was lost.
- **`figma_inspect` grows without a new tool:** `offset` pages a cut outline, `view: "map"` returns
  a canvas map, `context: true` adds ancestor sections / breakpoints / component variants,
  `find_text` searches text content, `props` also accepts `reactions` and `connector`.
- **Output ceiling, per client.** In clients that spill large tool output to a file (Antigravity,
  and any client that doesn't identify itself as one that keeps it inline) a requested
  `max_output_bytes` above 3900 — or `0` — is capped to 3900 with a short note, so a reply never
  crosses the ~4.1 KB spill line. Claude Code, Cursor, Windsurf, Cline and similar keep the old
  behaviour. The client comes from `initialize` `clientInfo.name` (logged to stderr);
  `FIGMA_MCP_MAX_OUTPUT_CEILING` forces a value for every client (`0` = off).
- **Truncation notes point at the cheap next step:** `return bridge.state.lastResult.slice(40, 80)`
  (or `offset` for an outline) — they no longer advertise `max_output_bytes: 0` where it would spill.
- **A one-time tip in the reply.** Antigravity never shows the model the server instructions, but the
  model reads every response: the first read-only script with a hand-written tree walk gets one line
  pointing at `figma_inspect` `view` / `context` / `find_text` and the write macros.
- **`figma/instructions.md` opens with "Fewest calls"** — the 3–5-call path for a typical task (agents
  in Antigravity read this file when stuck).
- **Syntax errors never reach the plugin.** `figma_execute_code` compiles the code first and
  answers `SCRIPT_SYNTAX_ERROR` with `line` and `at` (the offending line) at once.
- **Located errors.** A runtime failure reports the `line`, `column` and `at` sent by the plugin.
- Up to 4 images per response (was 3); a call that escalates to a background job carries a hint to
  scope `findAll` / `find` to a section.

Plugin side:

- **Result sanitizing.** `figma.mixed` and other unserializable values no longer sink the response
  after a mutation has already happened.
- **Fewer wasted retries.** A call to a `bridge` helper that does not exist now names the helper
  (and lists the ones that exist) instead of failing as `undefined is not a function`.
- **Screenshots per node.** Each `capture_node_ids` entry is rendered on its own (downscaled)
  instead of one shared section image.
- **Fast search.** `bridge.find` turns on `skipInvisibleInstanceChildren` for its duration and uses
  `findAllWithCriteria` where it can; `find` also matches text content (`text: true`).
- **New reads and macros.** `bridge.context(id)`, `bridge.summarize(..., { view: "map" })`,
  `reactions` / `connector` in `props`, the `conventions` key of `bridge.store` (breakpoints, working section — returned by `bridge.context`), and the macros
  `replaceWithInstance`, `setProps`, `setText`, `shift`, `moveInto`, `fitSection`.
