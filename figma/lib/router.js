const fs = require("fs");
const path = require("path");
const { TIMEOUTS, ECONOMY } = require("./config");
const { normalizeNodeIds, toJson } = require("./hints");
const { DIFF_OFF_NOTE, shieldParams, withFontMemo, stripFontMemo } = require("./script-prep");
const { state } = require("./state");
const { readJobSnapshot, takeLate, errorDetails } = require("./jobs");
const { attachLate, noteIssued, jobStatusError, jobStatusSnap } = require("./late");
const { listTargets, sendCommandToPlugin, proxyToMaster } = require("./dispatch");
const { budgetOptions, similarHint } = require("./budget");
const { collectImages, renderPluginResponse, captureOptions, buildErrorEnvelope, checkAgentSyntax, applyLineOffset, jsonResult, applyTokenBudget, budgetBytesFromTokens } = require("./result");
const { buildInspectCode } = require("./inspect-code");
const { SLOW_CALL_HINT, rewriteComponentize, fontLoadLint, mayWrite, mayEditLayers } = require("./classify");
const { OVERLAY_LINKED, linkedOverlay, unlinkCheckpoint, callFile, OVERLAY_HEADER_RE, OVERLAY_HEADER_DONE } = require("./overlay");
const { macroGuard, readGuard, guardRefusal, resetReadStreak } = require("./guards");
const { postWrite } = require("./post-write");
const { normalizeToolArgs, withArgNotes } = require("./args");
const { createUiCard } = require("./route-ui-card");
const { routeRest } = require("./route-rest");

async function routeTool(name, args = {}) {
  try {
    switch (name) {
      case "figma_execute_code": {
        const desc = args.description || "Execute JS Code";
        const capture = args.capture === true;
        const wantsAsync = args.async === true;
        const normalizedCaptureIds = normalizeNodeIds(args.capture_node_ids);

        // A syntax error costs a plugin round trip and comes back without a
        // line number: catch it here (throws SCRIPT_SYNTAX_ERROR + line/at).
        checkAgentSyntax(args.code);

        const rewrite = rewriteComponentize(args.code);
        const code = rewrite.code;
        const macro = macroGuard(code, callFile(args.target));
        if (macro) return { isError: macro.type === "overlay", content: [{ type: "text", text: toJson(macro.body) }] };
        const guard = readGuard(code);
        if (guard && guard.type === "heavy") return guardRefusal(guard);
        if (guard && guard.type === "refuse") return guardRefusal(guard);
        if (guard) {
          // 2nd read in a row: answer with what figma_inspect returns for it.
          const inspected = await sendCommandToPlugin({
            code: buildInspectCode({ ...guard.args, target: args.target }),
            description: "Inspect",
            writes: false,
            target: args.target
          }, TIMEOUTS.normal);
          return renderPluginResponse(
            { result: applyLineOffset(inspected.result, guard.args.offset), resultStashed: inspected.resultStashed },
            null,
            {
              ...budgetOptions(args),
              lead: { redirected: `Hand-written read #${guard.n} in a row: your script was NOT run; below is ${guard.call}, which reads the same nodes. Read with figma_inspect (it pages long replies); use figma_execute_code only to change things.` }
            }
          );
        }

        const response = await sendCommandToPlugin({
          code: withFontMemo(shieldParams(code)),
          description: desc,
          writes: mayWrite(code),
          ...(mayEditLayers(code) || !mayWrite(code) ? {} : { layers: false }), // a selection, a zoom, a stored note
          capture: capture,
          capture_node_ids: normalizedCaptureIds ? normalizedCaptureIds.split(",") : null,
          diff: false, // H5: see DIFF_OFF_NOTE
          ...captureOptions(args),
          target: args.target
        }, TIMEOUTS.heavy, { escalateMs: wantsAsync ? 50 : TIMEOUTS.escalate });
        stripFontMemo(response);

        if (response.__escalated) {
          noteIssued(response.job_id);
          return {
            content: [{
              type: "text",
              text: toJson({
                ok: true,
                status: "running",
                job_id: response.job_id,
                note: `Still running in Figma after ${Math.round(response.elapsed_ms / 1000)}s. Call figma_job_status({ job_id: "${response.job_id}" }) once — it waits for the result.`,
                hint: SLOW_CALL_HINT
              })
            }]
          };
        }

        const lead = await postWrite(code, response, {
          target: args.target,
          lint: [rewrite.lint, args.diff === true ? DIFF_OFF_NOTE : null, fontLoadLint(code)]
        });
        return renderPluginResponse(response, null, { ...budgetOptions(args), lead });
      }

      case "figma_html": {
        const HTML_MAX_BYTES = 2 * 1024 * 1024;
        let html = args.html;
        if (typeof args.path === "string" && args.path.trim()) {
          if (typeof html === "string" && html.trim()) throw new Error("figma_html: pass either html or path, not both.");
          const file = path.resolve(args.path.trim());
          let st;
          try { st = fs.statSync(file); } catch (e) { throw new Error(`figma_html: cannot read ${path.basename(file)}: ${e.code || e.message}`); }
          if (!st.isFile()) throw new Error(`figma_html: ${path.basename(file)} is not a file.`);
          if (st.size > HTML_MAX_BYTES) throw new Error(`figma_html: ${path.basename(file)} is ${st.size} bytes, over the ${HTML_MAX_BYTES} limit.`);
          html = fs.readFileSync(file, "utf8");
        }
        if (typeof html !== "string" || !html.trim()) throw new Error("figma_html: pass html (a string) or path (a local .html file).");
        if (Buffer.byteLength(html) > HTML_MAX_BYTES) throw new Error(`figma_html: html is over the ${HTML_MAX_BYTES} byte limit; save it to a file and pass path.`);
        const opts = {};
        for (const k of ["width", "widths", "height", "name", "parent", "x", "y"]) if (args[k] !== undefined) opts[k] = args[k];
        return routeTool("figma_execute_code", {
          code: `return await bridge.fromHtml(${JSON.stringify(html)}, ${JSON.stringify(opts)});`,
          description: args.name ? `HTML to Figma: ${String(args.name).slice(0, 60)}` : "HTML to Figma",
          capture: args.capture === true,
          max_output_bytes: args.max_output_bytes,
          target: args.target
        });
      }

      case "figma_inspect": {
        resetReadStreak();
        const response = await sendCommandToPlugin({
          code: buildInspectCode(args),
          description: "Inspect",
          writes: false,
          target: args.target
        }, TIMEOUTS.normal);
        // A read has nothing to roll back or lint — keep only what was read.
        const plain = !args.compare && !args.like && !args.props && !args.check && (!args.view || args.view === "outline");
        const found = plain && response.result && args.find && !args.find_text ? response.result.found : null; // find hits: many alike -> like/compare
        const similar = plain && response.result ? (found ? similarHint(found, true) : similarHint(response.result.outline)) : null;
        // a flow re-read after bridge.openOverlay: say the look is the manual step, not a miss
        if (response.result && typeof response.result.flow === "string" && OVERLAY_LINKED.size &&
            [...OVERLAY_LINKED.values()].some(v => linkedOverlay(response.__file || args.target, v.overlay) === v && response.result.flow.indexOf("#" + v.overlay + ":") !== -1)) {
          response.result.flow = response.result.flow.replace(OVERLAY_HEADER_RE, OVERLAY_HEADER_DONE);
        }
        return renderPluginResponse(
          { result: applyLineOffset(response.result, args.offset), resultStashed: response.resultStashed },
          null,
          { ...budgetOptions(args), kind: plain ? "inspect" : "inspect-list", lead: similar ? { similar: similar } : null }
        );
      }

      case "figma_job_status": {
        const waitMs = args.wait_ms != null && Number.isFinite(Number(args.wait_ms)) ? Number(args.wait_ms) : ECONOMY.jobWaitMs;
        let snap;
        try {
          snap = state.isBridgeMaster
            ? await readJobSnapshot(args.job_id, waitMs)
            : await proxyToMaster(`/job?id=${encodeURIComponent(args.job_id || "")}&wait_ms=${Math.round(waitMs)}`, {
                timeoutMs: Math.min(waitMs, ECONOMY.jobWaitMaxMs) + 10000
              });
        } catch (e) {
          snap = jobStatusError(e, args.job_id);
          if (!snap) throw e;
        }
        snap = jobStatusSnap(snap, args.job_id);
        if (snap.code === "JOB_STATE_UNKNOWN") return { content: [{ type: "text", text: toJson(snap) }] };

        if (snap.status === "done") {
          // a write that ran long gets the same reply as one that did not (h13 T6: job_status, then a verify turn)
          let lead = null;
          try {
            if (snap.script) lead = await postWrite(snap.script, snap.response, { target: snap.target || undefined, file: snap.target || null });
          } catch (e) { lead = null; }
          return renderPluginResponse(snap.response, { status: "done", job_id: snap.job_id, ...(snap.late ? { late: true } : {}) }, { ...budgetOptions(args), lead });
        }
        if (snap.ok === false) {
          return {
            isError: true,
            content: [{ type: "text", text: toJson(snap.code === "JOB_NOT_FOUND" ? snap : { ...buildErrorEnvelope({ message: snap.error, code: snap.code, ...errorDetails(snap) }), job_id: snap.job_id, ...(snap.late ? { late: true } : {}) }) }]
          };
        }
        return { content: [{ type: "text", text: toJson(snap) }] };
      }

      case "figma_read_canvas": {
        const nodeIds = normalizeNodeIds(args.node_ids || args.node_id || args.nodeIds || args.nodeId || args.ids);
        const format = args.format || "jsx";
        const requestedDepth = Number.isFinite(args.depth) ? args.depth : 6;
        const includeHidden = args.include_hidden === true;
        const budgetBytes = budgetBytesFromTokens(args.budget_tokens);

        const response = await sendCommandToPlugin({
          type: "READ_CANVAS",
          node_ids: nodeIds,
          depth: requestedDepth,
          include_hidden: includeHidden,
          target: args.target
        }, TIMEOUTS.normal);

        const rawData = response.result;
        let output = applyTokenBudget(rawData, { format, includeHidden, maxDepth: requestedDepth, budgetBytes });
        if (rawData && rawData.truncatedTop) {
          output += `\n\n<!-- canvas traversal capped at 4000 nodes; some siblings were not sent. Narrow with node_ids. -->`;
        }

        return { content: [{ type: "text", text: output }] };
      }

      case "figma_rollback": {
        const response = await sendCommandToPlugin({
          type: "ROLLBACK",
          checkpoint_id: args.checkpoint_id || "last",
          target: args.target
        }, TIMEOUTS.normal);
        // the links that write made are gone from the canvas: forget them (review 4.2.7 #47)
        unlinkCheckpoint(response && response.result && response.result.checkpoint_id);
        return { content: [{ type: "text", text: toJson({ ok: true, ...response.result }) }] };
      }

      case "figma_list_targets": {
        // A proxy has no plugin sockets of its own — the master does.
        let targets = listTargets();
        if (!state.isBridgeMaster) {
          try {
            const status = await proxyToMaster("/status", { timeoutMs: 5000 });
            if (status && Array.isArray(status.targets)) targets = status.targets;
          } catch (e) {
            if (e.code === "PORT_TAKEN") throw e;
          }
        }
        // Session 9672b93e: an empty list sent the model grepping the server
        // source for 8 turns. Nothing is broken — the plugin just isn't running.
        const body = { ok: true, targets };
        if (!targets.length) body.hint = "No Figma file is connected. Ask the user to open the file in Figma DESKTOP and run the Mokido plugin (Ctrl+Alt+P / Cmd+Option+P) until it shows CONNECTED, then call figma_list_targets again. Nothing to debug in the server.";
        return { content: [{ type: "text", text: toJson(body) }] };
      }

      case "figma_screenshot": {
        const desc = args.description || "Figma Screenshot";
        // Models reach for node_id / nodeId often enough; ignoring the alias
        // silently captured the SELECTION instead — a wasted image and turn.
        const nodeIds = normalizeNodeIds(args.node_ids || args.node_id || args.nodeIds || args.nodeId || args.ids);
        const response = await sendCommandToPlugin({
          type: "SCREENSHOT",
          nodeIds,
          ...captureOptions(args),
          description: desc,
          target: args.target
        }, TIMEOUTS.normal);

        const images = collectImages(response);
        const body = { ok: true, result: response.result || "Captured", images: images.meta };
        if (images.skipped) body.images_skipped = `${images.skipped} more image(s) not sent (max ${ECONOMY.maxImages} per call).`;
        if (images.errors.length) body.image_errors = images.errors;
        return { content: [{ type: "text", text: toJson(body) }, ...images.parts] };
      }


      case "figma_get_selection": {
        // Runs as plugin-sandbox JS (not Node), so it inlines its own compact
        // fill formatter rather than reaching for figma/optimizer/styles.js —
        // that module only exists on the server side of the WebSocket.
        // Compact by design: a solid fill becomes one hex string instead of
        // the full paint object (gradient stops, boundVariables, matrices),
        // and text is previewed rather than dumped in full. Parent/page and
        // AutoLayout context are included since "what is this inside of" is
        // usually the actual question behind checking a selection.
        const code = `
          function hex(c) {
            const b = (n) => Math.round(Math.max(0, Math.min(1, n)) * 255).toString(16).padStart(2, '0').toUpperCase();
            return '#' + b(c.r) + b(c.g) + b(c.b);
          }
          function fillsSummary(fills) {
            if (!fills || fills === figma.mixed || !Array.isArray(fills) || fills.length === 0) return null;
            return fills.filter(f => f.visible !== false).map(f => f.type === 'SOLID' ? hex(f.color) : f.type).join('; ') || null;
          }
          const selection = figma.currentPage.selection;
          return selection.map(node => ({
            id: node.id,
            name: node.name,
            type: node.type,
            width: Math.round(node.width || 0),
            height: Math.round(node.height || 0),
            x: Math.round(node.x || 0),
            y: Math.round(node.y || 0),
            page: figma.currentPage.name,
            parentId: node.parent ? node.parent.id : null,
            parentName: node.parent ? node.parent.name : null,
            layoutMode: ('layoutMode' in node && node.layoutMode !== 'NONE') ? node.layoutMode : undefined,
            fills: fillsSummary(node.fills),
            characters: node.type === 'TEXT' ? String(node.characters || '').slice(0, 200) : undefined
          }));
        `;
        const response = await sendCommandToPlugin({ code, description: "Get Selected Nodes", writes: false, target: args.target }, TIMEOUTS.normal);
        return jsonResult(response.result, args);
      }

      case "figma_create_ui_card":
        return await createUiCard(args);

      // Design System Tools
      case "figma_find_components": {
        const response = await sendCommandToPlugin({
          type: "FIND_COMPONENTS",
          query: args.query || "",
          page_name: args.page_name,
          include_variants: args.include_variants !== false,
          limit: args.limit || 30,
          refresh_index: args.refresh_index === true,
          target: args.target
        }, TIMEOUTS.fast);

        return jsonResult(response.result, args);
      }

      case "figma_insert_component_instance": {
        // Capture is opt-in: the auto-lint `warnings` catch the mechanical
        // defects, and an image per inserted instance adds up fast.
        const capture = args.capture === true;
        const response = await sendCommandToPlugin({
          type: "INSERT_COMPONENT_INSTANCE",
          component_name: args.component_name,
          component_id: args.component_id,
          properties: args.properties || {},
          text_overrides: args.text_overrides || {},
          target_parent_id: args.target_parent_id,
          position: args.position,
          capture: capture,
          ...captureOptions(args),
          target: args.target
        }, TIMEOUTS.normal);

        return renderPluginResponse(response);
      }

      case "figma_get_variables": {
        const response = await sendCommandToPlugin({
          type: "GET_VARIABLES",
          collection_name: args.collection_name,
          limit: args.limit || 300,
          target: args.target
        }, TIMEOUTS.fast);

        return jsonResult(response.result, args);
      }

      case "figma_set_variables_mode": {
        const capture = args.capture === true;
        const response = await sendCommandToPlugin({
          type: "SET_VARIABLES_MODE",
          collection_name: args.collection_name,
          mode_name: args.mode_name,
          target_id: args.target_id,
          capture: capture,
          ...captureOptions(args),
          target: args.target
        }, TIMEOUTS.normal);

        return renderPluginResponse(response);
      }

      case "figma_insert_svg": {
        const capture = args.capture === true;
        const response = await sendCommandToPlugin({
          type: "INSERT_SVG",
          svg_code: args.svg_code,
          name: args.name,
          width: args.width,
          height: args.height,
          fill_override: args.fill_override,
          stroke_override: args.stroke_override,
          color_override: args.color_override,
          target_parent_id: args.target_parent_id,
          position: args.position,
          as_component: args.as_component === true,
          capture: capture,
          // Icons are tiny, so they keep a 2x default; max_px still bounds it.
          ...captureOptions(args, 2),
          target: args.target
        }, TIMEOUTS.normal);

        return renderPluginResponse(response);
      }

      case "figma_get_canvas_layout": {
        const response = await sendCommandToPlugin({
          type: "GET_CANVAS_LAYOUT",
          direction: args.direction || "RIGHT",
          gap: args.gap || 80,
          limit: args.limit || 200,
          layout: args.layout,
          columns: args.columns,
          target: args.target
        }, TIMEOUTS.fast);

        return jsonResult(response.result, args);
      }

      default:
        return await routeRest(name, args); // REST API tools, or "Unknown tool"
    }
  } catch (error) {
    return {
      isError: true,
      content: [{ type: "text", text: toJson(buildErrorEnvelope(error)) }]
    };
  }
}

// The one entry point: the routed answer plus, when a job finished after nobody was
// waiting, late_result first in the reply (see late.js).
// Argument names are normalized first (T-166): aliases mapped, unknown ones named in the reply.
async function handleCallTool(name, args = {}) {
  const norm = normalizeToolArgs(name, args || {});
  return withArgNotes(attachLate(await routeTool(name, norm.args), name, norm.args, takeLate), norm.notes);
}

module.exports = { handleCallTool };
