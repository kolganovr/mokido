// Closes one undo step in Figma: without it consecutive plugin edits merge into a single
// Ctrl+Z. The edit is already on the canvas, so a failure here must not fail the call.
function commitUndoStep() {
  try {
    if (typeof figma.commitUndo === 'function') figma.commitUndo();
  } catch (e) {}
}

// Moves the viewport to nodes an action created or changed. Skips ids that no longer exist
// and nodes on other pages: scrollAndZoomIntoView only accepts nodes of the current page.
function zoomToNodes(nodeIds) {
  if (!autoZoomEnabled) return;
  try {
    const nodes = [];
    for (const nid of new Set(nodeIds)) {
      const node = figma.getNodeById(nid);
      if (!node || node.removed || node.type === 'PAGE') continue;
      let page = node.parent;
      while (page && page.type !== 'PAGE') page = page.parent;
      if (page && page.id === figma.currentPage.id) nodes.push(node);
    }
    if (nodes.length > 0) figma.viewport.scrollAndZoomIntoView(nodes);
  } catch (e) {}
}

async function onExecute(msg) {
  const {
    id, code, description, capture, scale = 1, max_px, autoZoom = true, startTime,
    capture_node_ids, diff, writes, layers
  } = msg;
  const actionLabel = description || "AI Command Execution";
  const execStart = Date.now();

  let runningToast = null;
  if (allowCanvasToast()) {
    try { runningToast = figma.notify(`${actionLabel}...`, { timeout: 30000 }); } catch (e) {}
  }

  const logToUi = (text) => {
    figma.ui.postMessage({ type: 'LOG', text: String(text) });
  };

  const notifyCanvas = (text, opts) => {
    try {
      return figma.notify(text, opts);
    } catch (e) {
      return null;
    }
  };

  const reportProgress = (step, of, note) => {
    try {
      figma.ui.postMessage({ type: 'PROGRESS', id, step, of, note: note ? String(note) : undefined, ts: Date.now() });
    } catch (e) {}
  };

  // Every figma.create*() call the sandboxed code makes is journaled here so
  // rollback and the default capture target both know what this call did,
  // without requiring the agent to opt in. See "Checkpoint Journal" above.
  const cp = beginCheckpoint(actionLabel);
  const trackingFigma = createTrackingFigma();

  // A direct edit can miss the journal (node[key] = ...), so the server's flag decides for it.
  // No flag (an older server) counts as a write.
  let undoCommitted = false;
  const commitUndoIfWrote = (journal) => {
    const wrote = writes !== false || !!journal.checkpoint_id;
    if (wrote && !undoCommitted) {
      undoCommitted = true;
      commitUndoStep();
    }
  };

  let beforeShot = null;
  let beforeShotNote = null;
  if (diff === true && Array.isArray(capture_node_ids) && capture_node_ids.length > 0) {
    const before = capture_node_ids.map(nid => figma.getNodeById(nid)).filter(Boolean);
    if (before.length > 0) {
      // The first export of a page Figma has not rendered yet took 45-85 s
      // (bench 15.10): that pushed a trivial write past the escalation limit
      // and cost the agent a figma_job_status turn. The "before" image is a
      // nice-to-have; never let it hold the write.
      const shot = await Promise.race([
        exportCaptureTargets(before, scale, max_px),
        new Promise(resolve => setTimeout(() => resolve(null), BEFORE_SHOT_TIMEOUT_MS))
      ]);
      if (shot && shot.images.length > 0) beforeShot = shot.images[0];
      else if (!shot) beforeShotNote = "diff: the \"before\" screenshot took over " + (BEFORE_SHOT_TIMEOUT_MS / 1000) + " s (Figma still rendering), skipped; the change itself ran.";
    }
  }

  try {
    await Promise.all([ensureFont("Inter", "Regular"), ensureFont("Inter", "Medium"), ensureFont("Inter", "Bold")]);

    const AsyncFunction = Object.getPrototypeOf(async function(){}).constructor;
    // No wrapper newline/indent: keeps reported error line numbers aligned
    // with the code the agent actually sent.
    const bridgeApi = createBridgeApi();
    const fn = compileTracked(AsyncFunction, EXECUTE_PARAM_NAMES, code);

    const result = await fn(
      trackingFigma, ensureFont, notifyCanvas, logToUi,
      getFreeCanvasPosition, getFreeCanvasPosition, bridgeApi, reportProgress
    );

    const cpResult = cp.commit();

    // The server may shrink an oversized result before it reaches the model;
    // keeping the full value here lets the next call filter it instead of
    // re-running (and re-paying for) the whole traversal.
    BRIDGE_STATE.lastResult = result;

    const selection = figma.currentPage.selection;
    const journaled = cpResult.created.concat(cpResult.modified);
    // Placement moves nodes: a read, or a script that only selects or zooms, must not trigger it.
    if (smartPlacementEnabled && ((writes !== false && layers !== false) || journaled.length > 0)) {
      for (const selNode of selection) {
        if (selNode.parent === figma.currentPage && selNode.x === 0 && selNode.y === 0) {
          autoPositionIfColliding(selNode, 80);
        }
      }
    }
    commitUndoIfWrote(cpResult);
    if (writes === true && layers !== false) cp.noteGap(); // no flag (an older server): the script may have been a read
    if (autoZoom) zoomToNodes(journaled);

    let screenshot = null;
    let screenshots = null;
    let targetName = null;
    let targetId = null;
    let captureNote = null;

    if (capture) {
      const targets = resolveCaptureTargets(capture_node_ids, cpResult.created, cpResult.modified, selection);
      if (targets.length > 0) {
        const shot = await exportCaptureTargets(targets, scale, max_px);
        targetName = shot.targetName;
        targetId = shot.targetId;
        captureNote = shot.note;
        if (shot.images.length === 1) {
          screenshot = shot.images[0].base64;
        } else if (shot.images.length > 1) {
          screenshots = shot.images.map(img => ({ base64: img.base64, label: img.label }));
        }
      } else {
        // Never auto-export figma.currentPage: on a real file that is the
        // entire canvas, which is both enormous and almost never what the
        // agent meant to look at.
        captureNote =
          "Nothing was created, modified, selected, or passed via capture_node_ids, so no screenshot was taken " +
          "(capturing the whole page is disabled). Pass capture_node_ids, or select a node before returning.";
      }
    }

    const warnings = Array.from(cp.blocked).concat(lintNodes(
      (capture_node_ids || []).map(nid => figma.getNodeById(nid)).filter(Boolean)
        .concat(cpResult.created.map(nid => figma.getNodeById(nid)).filter(Boolean))
        .concat(cpResult.modified.map(nid => figma.getNodeById(nid)).filter(Boolean))
    ));

    if (runningToast) runningToast.cancel();
    if (allowCanvasToast()) {
      if (capture && (screenshot || screenshots)) {
        figma.notify(`${actionLabel} + capture sent to AI`, { timeout: 3000 });
      } else {
        figma.notify(`${actionLabel} — done!`, { timeout: 2500 });
      }
    }

    // The mutation already happened, so nothing below may turn into a failure
    // envelope: an untransferable value (figma.mixed, nodes, ...) degrades to a
    // placeholder and the call still reports success.
    let safeResult = result;
    let transferNote = null;
    try {
      safeResult = sanitizeForTransfer(result);
    } catch (sanErr) {
      safeResult = "[unserializable result]";
      transferNote = "Result could not be sanitized: " + ((sanErr && sanErr.message) || String(sanErr));
    }
    const envelope = {
      type: 'RESULT',
      id: id,
      success: true,
      description: actionLabel,
      result: safeResult !== undefined ? safeResult : "Execution finished successfully",
      resultStashed: result !== undefined,
      screenshot: screenshot,
      screenshots: screenshots,
      beforeScreenshot: beforeShot ? beforeShot.base64 : null,
      captureNote: [beforeShotNote, captureNote, transferNote].filter(Boolean).join(' ') || null,
      targetName: targetName,
      targetId: targetId,
      checkpointId: cpResult.checkpoint_id,
      created: cpResult.created,
      modified: cpResult.modified,
      overlays: cpResult.overlays && cpResult.overlays.length ? cpResult.overlays : undefined,
      warnings: warnings,
      durationMs: Date.now() - execStart,
      startTime: startTime
    };
    try {
      figma.ui.postMessage(envelope);
    } catch (postErr) {
      envelope.result = "[unserializable result]";
      envelope.captureNote = [captureNote, `Result could not be transferred (${(postErr && postErr.message) || String(postErr)}); the canvas changes above did apply.`].filter(Boolean).join(' ');
      figma.ui.postMessage(envelope);
    }
  } catch (err) {
    // Whatever was changed before the throw is still on the canvas: rollback-eligible, one undo step.
    const left = cp.commit();
    commitUndoIfWrote(left);
    if (writes === true && layers !== false) cp.noteGap(true);
    if (runningToast) runningToast.cancel();
    const enriched = enrichBridgeError(err);
    try { figma.notify(`Error: ${enriched.message}`, { error: true, timeout: 6000 }); } catch (e) {}

    // Where in the agent's code it failed (best effort — the stack format is engine-dependent).
    let loc = null;
    try {
      const AsyncFn = Object.getPrototypeOf(async function(){}).constructor;
      loc = locateErrorInCode(err && err.stack, code, await getAnonCalibration(AsyncFn));
    } catch (locErr) {}
    const atText = loc ? `\n  at line ${loc.line}: ${loc.at}` : '';

    const failure = {
      type: 'RESULT',
      id: id,
      success: false,
      description: actionLabel,
      error: enriched.hint ? `${enriched.message}${atText}\n\nHINT: ${enriched.hint}` : enriched.message + atText,
      code: enriched.code,
      durationMs: Date.now() - execStart,
      startTime: startTime
    };
    if (loc) { failure.line = loc.line; failure.column = loc.column; failure.at = loc.at; }
    // The ids the agent needs to finish or undo a half-done script, minus what it removed itself.
    const onCanvas = (nid) => { try { const n = figma.getNodeById(nid); return !!n && !n.removed; } catch (e) { return false; } };
    const created = left.created.filter(onCanvas);
    const modified = left.modified.filter(onCanvas);
    // Plain edits (node.x = ...) are in the checkpoint but not in `modified`: the id alone says so.
    if (created.length || modified.length || (left.checkpoint_id && left.edited > left.modified.length)) {
      failure.created = created;
      failure.modified = modified;
      failure.checkpointId = left.checkpoint_id;
    }
    figma.ui.postMessage(failure);
  } finally {
    restoreMessageHandler();
  }
}

async function onScreenshot(msg) {
  const { id, nodeIds, scale = 1, max_px, description = "Screenshot capture", startTime } = msg;

  let targets = [];
  if (nodeIds && typeof nodeIds === 'string' && nodeIds.trim().length > 0) {
    const ids = nodeIds.split(',').map(s => s.trim().replace(/-/g, ":"));
    for (const nid of ids) {
      const node = figma.getNodeById(nid);
      if (node) targets.push(node);
    }
  }

  if (targets.length === 0) {
    targets = figma.currentPage.selection.length > 0 ? figma.currentPage.selection : [figma.currentPage];
  }

  figma.notify(`Capturing screenshot (${targets.map(t => t.name).join(', ')})...`, { timeout: 2500 });

  try {
    const screenshots = [];
    for (const target of targets) {
      const shot = await captureSafe(target, scale, max_px);
      screenshots.push({
        id: target.id,
        name: target.name || "Node",
        base64: shot.base64,
        error: shot.error || undefined
      });
    }

    figma.ui.postMessage({
      type: 'RESULT',
      id: id,
      success: true,
      description: description,
      result: `Captured ${screenshots.length} node(s)`,
      screenshots: screenshots,
      startTime: startTime
    });
  } catch (err) {
    figma.ui.postMessage({
      type: 'RESULT',
      id: id,
      success: false,
      description: description,
      error: err.message || String(err),
      startTime: startTime
    });
  }
}
