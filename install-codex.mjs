// Codex (CLI, IDE extension, ChatGPT desktop app) keeps its MCP servers in
// ~/.codex/config.toml. The file is written by hand and full of comments, so
// it is edited in place: only the values of our own table change, every other
// byte stays. A layout this editor does not handle (inline tables, dotted
// keys) is refused with an error, never guessed at.

/** Splits a dotted TOML key into parts, or null when it is not a key. */
function splitKey(text) {
  const parts = [];
  let rest = text.trim();
  for (;;) {
    const m = /^(?:([A-Za-z0-9_-]+)|"((?:[^"\\]|\\.)*)"|'([^']*)')\s*/.exec(rest);
    if (!m) return null;
    parts.push(m[1] ?? m[2] ?? m[3]);
    rest = rest.slice(m[0].length);
    if (rest === "") return parts;
    if (rest[0] !== ".") return null;
    rest = rest.slice(1).trimStart();
  }
}

/** Position after the statement that starts at `i`: the end of its line, or
 * of the last line of a multi-line string or array. */
function statementEnd(text, i) {
  let depth = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === "#") {
      while (i < text.length && text[i] !== "\n") i++;
    } else if (c === '"' || c === "'") {
      const triple = c.repeat(3);
      if (text.startsWith(triple, i)) {
        i += 3;
        while (i < text.length && !text.startsWith(triple, i)) i += c === '"' && text[i] === "\\" ? 2 : 1;
        i += 3;
        while (text[i] === c) i++; // a string may end in one or two quotes of its own
      } else {
        i++;
        while (i < text.length && text[i] !== c && text[i] !== "\n") i += c === '"' && text[i] === "\\" ? 2 : 1;
        if (text[i] === c) i++;
      }
    } else {
      if (c === "[" || c === "{") depth++;
      if (c === "]" || c === "}") depth--;
      i++;
      if (c === "\n" && depth <= 0) return i;
    }
  }
  return text.length;
}

/** Headers and key/value statements with their offsets. `table` is the path
 * of the table a statement belongs to. */
function parseStatements(text) {
  const out = [];
  let table = [];
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  while (i < text.length) {
    const end = statementEnd(text, i);
    const body = text.slice(i, end);
    const header = /^\s*(\[\[?)((?:[^\]"'#]|"(?:[^"\\\n]|\\.)*"|'[^'\n]*')+)\]\]?\s*(?:#.*)?$/.exec(body.trimEnd());
    if (header) {
      const path = splitKey(header[2]);
      if (!path) throw new Error(`cannot read the table header ${body.trim()}`);
      table = path;
      out.push({ kind: header[1] === "[" ? "table" : "array", start: i, end, table });
    } else if (body.trim() && !body.trim().startsWith("#")) {
      const kv = /^\s*((?:[A-Za-z0-9_-]+|"(?:[^"\\\n]|\\.)*"|'[^'\n]*'|\s*\.\s*)+?)\s*=\s*([\s\S]*)$/.exec(body);
      const key = kv && splitKey(kv[1]);
      if (!key) throw new Error(`cannot read the line ${body.trim().split("\n")[0]}`);
      out.push({ kind: "value", start: i, end, table, key, value: kv[2] });
    }
    i = end;
  }
  return out;
}

const startsWith = (path, prefix) => prefix.every((p, i) => path[i] === p);
const samePath = (a, b) => a.length === b.length && startsWith(a, b);

/** The string a value holds, or undefined for anything but a plain string. */
function stringValue(raw) {
  const m = /^(?:"((?:[^"\\\n]|\\.)*)"|'([^'\n]*)')\s*(?:#.*)?$/.exec(raw.trim());
  if (!m) return undefined;
  if (m[2] !== undefined) return m[2];
  try { return JSON.parse(`"${m[1]}"`); } catch (e) { return undefined; }
}

/** Reads [mcp_servers.<name>]: { command, env } with plain string values, or
 * null when there is no such server. Throws on a layout it cannot edit. */
function readCodexServer(text, name) {
  const root = ["mcp_servers", name];
  const statements = parseStatements(text);
  const server = { command: undefined, env: {} };
  let found = false;
  for (const s of statements) {
    const full = s.kind === "value" ? [...s.table, ...s.key] : s.table;
    if (s.kind === "value" && samePath(full, ["mcp_servers"])) throw new Error("mcp_servers is an inline table");
    if (!startsWith(full, root)) continue;
    found = true;
    if (s.kind === "array") throw new Error(`mcp_servers.${name} is an array of tables`);
    if (s.kind !== "value") continue;
    if (s.table.length < 2 || (s.key[0] === "env" && samePath(s.table, root))) {
      throw new Error(`mcp_servers.${name} uses inline or dotted keys`);
    }
    if (samePath(s.table, root) && s.key[0] === "url") throw new Error(`mcp_servers.${name} is a remote server`);
    if (samePath(full, [...root, "command"])) server.command = stringValue(s.value);
    if (samePath(s.table, [...root, "env"]) && s.key.length === 1) server.env[s.key[0]] = stringValue(s.value);
  }
  return found ? server : null;
}

/** Returns `text` with our values in [mcp_servers.<name>] and its env table.
 * Other keys of the server (timeouts, tool approvals) stay. */
function writeCodexServer(text, name, { command, args, env }) {
  readCodexServer(text, name); // throws on a layout that must not be edited
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const root = ["mcp_servers", name];
  const setTable = (source, table, values) => {
    const lines = Object.entries(values).map(([k, v]) => [k, `${k} = ${JSON.stringify(v)}${eol}`]);
    const statements = parseStatements(source);
    const header = statements.find((s) => s.kind === "table" && samePath(s.table, table));
    if (!header) {
      const gap = source === "" ? "" : (source.endsWith("\n") ? "" : eol) + eol;
      return `${source}${gap}[${table.join(".")}]${eol}${lines.map((l) => l[1]).join("")}`;
    }
    const edits = [];
    let added = "";
    for (const [key, line] of lines) {
      const old = statements.find((s) => s.kind === "value" && samePath(s.table, table) && samePath(s.key, [key]));
      if (old) edits.push({ start: old.start, end: old.end, line });
      else added += line;
    }
    if (added) edits.push({ start: header.end, end: header.end, line: (source[header.end - 1] === "\n" ? "" : eol) + added });
    edits.sort((a, b) => b.start - a.start);
    for (const e of edits) source = source.slice(0, e.start) + e.line + source.slice(e.end);
    return source;
  };
  return setTable(setTable(text, root, { command, args }), [...root, "env"], env);
}

/** Returns `text` without [mcp_servers.<name>] and its sub-tables, and without
 * the blank line above each of them. Comments and all other lines stay. */
function removeCodexServer(text, name) {
  if (!readCodexServer(text, name)) return text; // throws on a layout that must not be edited
  const root = ["mcp_servers", name];
  const ours = parseStatements(text).filter((s) => startsWith(s.table, root));
  for (const s of ours.reverse()) {
    let start = s.start;
    if (s.kind === "table") start -= /(?:^|\n)(\r?\n)$/.exec(text.slice(0, start))?.[1].length ?? 0;
    text = text.slice(0, start) + text.slice(s.end);
  }
  return text;
}

export { readCodexServer, writeCodexServer, removeCodexServer };
