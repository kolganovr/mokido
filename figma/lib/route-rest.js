const { optimizeFigmaData } = require("../optimizer");
const { parseFigmaUrlOrKey, figmaApiRequest } = require("./rest");
const { normalizeNodeIds, toJson } = require("./hints");
const { applyTokenBudget, budgetBytesFromTokens } = require("./result");

// Figma REST API tools (they need a personal access token). The router sends here every name it
// does not know itself, so this is also where an unknown tool ends.
async function routeRest(name, args) {
  switch (name) {
    case "get_me": {
      const data = await figmaApiRequest("/me");
      return { content: [{ type: "text", text: toJson(data) }] };
    }
    case "get_file": {
      const { fileKey } = parseFigmaUrlOrKey(args.file_key);
      const depth = args.depth || 2;
      const data = await figmaApiRequest(`/files/${encodeURIComponent(fileKey)}?depth=${depth}`);
      const format = args.format || "jsx";
      const simplify = args.simplify !== false;
      const maxDepth = args.max_depth || 25;
      const includeHidden = args.include_hidden === true;
      const output = (simplify && format !== "raw" && Number.isFinite(args.budget_tokens))
        ? applyTokenBudget(data, { format, includeHidden, maxDepth, budgetBytes: budgetBytesFromTokens(args.budget_tokens) })
        : optimizeFigmaData(data, { format, simplify, maxDepth, includeHidden });
      return { content: [{ type: "text", text: output }] };
    }
    case "get_node": {
      const parsed = parseFigmaUrlOrKey(args.file_key);
      const fileKey = parsed.fileKey;
      const nodeIds = normalizeNodeIds(args.node_ids) || normalizeNodeIds(parsed.nodeId);
      if (!nodeIds) throw new Error("No node_ids provided.");
      const depth = args.depth || 3;
      const data = await figmaApiRequest(`/files/${encodeURIComponent(fileKey)}/nodes?ids=${encodeURIComponent(nodeIds)}&depth=${depth}`);
      const format = args.format || "jsx";
      const simplify = args.simplify !== false;
      const maxDepth = args.max_depth || 25;
      const includeHidden = args.include_hidden === true;
      const output = (simplify && format !== "raw" && Number.isFinite(args.budget_tokens))
        ? applyTokenBudget(data, { format, includeHidden, maxDepth, budgetBytes: budgetBytesFromTokens(args.budget_tokens) })
        : optimizeFigmaData(data, { format, simplify, maxDepth, includeHidden });
      return { content: [{ type: "text", text: output }] };
    }
    case "get_image": {
      const parsed = parseFigmaUrlOrKey(args.file_key);
      const fileKey = parsed.fileKey;
      const nodeIds = normalizeNodeIds(args.node_ids) || normalizeNodeIds(parsed.nodeId);
      if (!nodeIds) throw new Error("No node_ids provided.");
      const format = args.format || "png";
      const scale = args.scale || 2;
      const data = await figmaApiRequest(`/images/${encodeURIComponent(fileKey)}?ids=${encodeURIComponent(nodeIds)}&format=${format}&scale=${scale}`);
      return { content: [{ type: "text", text: toJson(data) }] };
    }
    case "get_image_fills": {
      const { fileKey } = parseFigmaUrlOrKey(args.file_key);
      const data = await figmaApiRequest(`/files/${encodeURIComponent(fileKey)}/images`);
      return { content: [{ type: "text", text: toJson(data) }] };
    }
    case "get_styles": {
      const { fileKey } = parseFigmaUrlOrKey(args.file_key);
      const data = await figmaApiRequest(`/files/${encodeURIComponent(fileKey)}/styles`);
      return { content: [{ type: "text", text: toJson(data) }] };
    }
    case "get_components": {
      const { fileKey } = parseFigmaUrlOrKey(args.file_key);
      const data = await figmaApiRequest(`/files/${encodeURIComponent(fileKey)}/components`);
      return { content: [{ type: "text", text: toJson(data) }] };
    }
    case "get_comments": {
      const { fileKey } = parseFigmaUrlOrKey(args.file_key);
      const data = await figmaApiRequest(`/files/${encodeURIComponent(fileKey)}/comments`);
      return { content: [{ type: "text", text: toJson(data) }] };
    }
    case "post_comment": {
      const parsed = parseFigmaUrlOrKey(args.file_key);
      const fileKey = parsed.fileKey;
      const body = { message: args.message };
      if (args.node_id) body.client_meta = { node_id: args.node_id.replace(/-/g, ":") };
      const data = await figmaApiRequest(`/files/${encodeURIComponent(fileKey)}/comments`, {
        method: "POST",
        body: JSON.stringify(body)
      });
      return { content: [{ type: "text", text: toJson(data) }] };
    }
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

module.exports = { routeRest };
