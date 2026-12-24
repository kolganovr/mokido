
// ==========================================================================
// clone() / createInstance() tracking
// --------------------------------------------------------------------------
// createTrackingFigma() sees figma.create*() calls only. clone() and createInstance() are
// methods of a NODE, and in Figma node methods are read-only, node objects are not extensible:
// nothing can be patched in place. What does work is a method on Object.prototype (nodes
// inherit from it) under a Symbol key, invisible to for-in, Object.keys and JSON. So before
// a script or a bridge.define module is compiled, its calls
//     node.clone(              ->  node[$_c ](
//     node?.clone(             ->  node?.[$_c](
//     comp.createInstance(     ->  comp[$_i          ](
// are rewritten to go through that method: it calls the real one and journals the new node.
// The replacement has the length of the original, so line numbers in errors stay right and
// columns point into the same call.
// Only code is touched, never strings, comments, template text or regular expressions; when
// the scanner is not sure about anything, the whole source runs untouched (and untracked).
// Known gaps: node["clone"](), node.clone?.(), const { clone } = node.
// ==========================================================================
const CREATION_PARAMS = ["$_c", "$_i"];
const CREATION_KEYS = { clone: Symbol("clone"), createInstance: Symbol("createInstance") };
const CREATION_CALL = {
  clone: { plain: "$_c ]", optional: "[$_c]" },
  createInstance: { plain: "$_i          ]", optional: "[$_i         ]" }
};

function isNodeLike(v) {
  return !!v && typeof v === "object" && typeof v.id === "string" && typeof v.type === "string";
}

let creationKeysReady = null;
function installCreationKeys() {
  if (creationKeysReady !== null) return creationKeysReady;
  try {
    for (const name of Object.keys(CREATION_KEYS)) {
      Object.defineProperty(Object.prototype, CREATION_KEYS[name], {
        enumerable: false, configurable: true, writable: true,
        value: function (...args) {
          const method = this[name];
          if (typeof method !== "function") {
            const what = isNodeLike(this) ? " (" + this.type + " \"" + this.name + "\")" : "";
            throw new TypeError("node." + name + " is not a function" + what);
          }
          const made = method.apply(this, args);
          // Any object may have a clone() of its own: only a node that came out of a node counts.
          if (isNodeLike(this) && isNodeLike(made) && made.id !== this.id) recordCreated(made);
          return made;
        }
      });
    }
    creationKeysReady = true;
  } catch (e) {
    creationKeysReady = false; // a frozen Object.prototype: scripts run as they are, untracked
  }
  return creationKeysReady;
}

const REGEX_AFTER_WORD = new Set(["return", "typeof", "case", "in", "delete", "void", "throw", "new", "else", "do", "instanceof", "await"]);
const REGEX_AFTER_PAREN = new Set(["if", "while", "for", "with"]);
const CREATION_WS = /\s/;
const CREATION_WORD_START = /[A-Za-z_$\u0080-\uffff]/;
const CREATION_WORD = /[\w$\u0080-\uffff]*/y;
const CREATION_NUMBER = /(?:0[xXbBoO][\da-fA-F_]+|(?:\d[\d_]*\.?[\d_]*|\.\d[\d_]*)(?:[eE][+-]?\d+)?)n?/y;

// Finds the calls in `code`. Returns [{ at, name, optional, dot }] (at = the method name, dot = the
// "." before it), or null when the source cannot be read with certainty.
function findCreationCalls(code) {
  const hits = [];
  const open = [];          // brackets: "{", "[", "${", "(" or "(re" (a "/" after its ")" starts a regex)
  const len = code.length;
  let p1 = null, p2 = null, p3 = null; // last three tokens: { t: word|num|str|re|punct, v, at }
  let i = 0;
  let inNew = false;        // inside the "a.b.c" of "new a.b.c("
  const isDot = (tok) => !!tok && tok.t === "punct" && (tok.v === "." || tok.v === "?.");
  const push = (t, v, at) => {
    if (t === "word" && !isDot(p1)) inNew = v === "new" || (inNew && p1.v === "new");
    else if (t !== "word" && v !== ".") inNew = false;
    p3 = p2; p2 = p1; p1 = { t, v, at };
  };

  // From just after "`" or the "}" that closes "${": to after the closing "`" (true), or
  // into the next "${" (false); null = unterminated.
  const template = () => {
    while (i < len) {
      const c = code[i];
      if (c === "\\") i += 2;
      else if (c === "`") { i++; return true; }
      else if (c === "$" && code[i + 1] === "{") { i += 2; open.push("${"); return false; }
      else i++;
    }
    return null;
  };
  const afterTemplate = (closed, at) => {
    if (closed === null) return false;
    if (closed) push("str", "`", at); else push("punct", "${", at);
    return true;
  };

  while (i < len) {
    const c = code[i];
    const at = i;
    if (CREATION_WS.test(c)) { i++; continue; }
    if (c === "/" && code[i + 1] === "/") {
      while (i < len && !/[\n\r\u2028\u2029]/.test(code[i])) i++;
      continue;
    }
    if (c === "/" && code[i + 1] === "*") {
      const end = code.indexOf("*/", i + 2);
      if (end === -1) return null;
      i = end + 2;
      continue;
    }
    if (c === "<" && code.startsWith("<!--", i)) return null;                 // a comment in sloppy scripts
    if (c === "-" && code.startsWith("-->", i)) return null;
    if (CREATION_WORD_START.test(c)) {
      CREATION_WORD.lastIndex = i;
      const v = CREATION_WORD.exec(code)[0];
      i += v.length;
      push("word", v, at);
      continue;
    }
    if (/\d/.test(c) || (c === "." && /\d/.test(code[i + 1] || ""))) {
      CREATION_NUMBER.lastIndex = i;
      i += CREATION_NUMBER.exec(code)[0].length;
      push("num", "0", at);
      continue;
    }
    if (c === "\"" || c === "'") {
      i++;
      while (i < len && code[i] !== c) {
        if (code[i] === "\n" || code[i] === "\r") return null;
        if (code[i] === "\\") i += code[i + 1] === "\r" && code[i + 2] === "\n" ? 3 : 2;
        else i++;
      }
      if (i >= len) return null;
      i++;
      push("str", c, at);
      continue;
    }
    if (c === "`") {
      i++;
      if (!afterTemplate(template(), at)) return null;
      continue;
    }
    if (c === "/") {
      let regex;
      if (!p1) regex = true;
      else if (p1.t === "num" || p1.t === "str" || p1.t === "re") regex = false;
      else if (p1.t === "word") {
        if (isDot(p2)) regex = false;
        else if (p1.v === "of" || p1.v === "yield") return null;              // a keyword or a name
        else regex = REGEX_AFTER_WORD.has(p1.v);
      }
      else if (p1.v === "}") return null;                                     // a block or an object
      else if (p1.v === ")" || p1.v === "]" || p1.v === "++" || p1.v === "--") regex = false;
      else regex = true;                                                      // operators, "(", ")re"
      if (!regex) { i += code[i + 1] === "=" ? 2 : 1; push("punct", "/", at); continue; }
      let inClass = false;
      for (i++; ; i++) {
        if (i >= len || code[i] === "\n" || code[i] === "\r") return null;
        if (code[i] === "\\") i++;
        else if (code[i] === "[") inClass = true;
        else if (code[i] === "]") inClass = false;
        else if (code[i] === "/" && !inClass) break;
      }
      i++;
      CREATION_WORD.lastIndex = i;
      i += CREATION_WORD.exec(code)[0].length;
      push("re", "/", at);
      continue;
    }
    if (c === "\\" || c === "@") return null;                                 // escaped names, decorators

    if (c === "(") {
      // name( after a dot: the call we are looking for, unless it is super.clone( (the
      // key is not on the parent class) or new x.clone( (it constructs).
      if (p1 && p1.t === "word" && Object.prototype.hasOwnProperty.call(CREATION_CALL, p1.v) && isDot(p2)) {
        const isSuper = p3 && p3.t === "word" && p3.v === "super";
        if (!isSuper && !inNew) {
          hits.push({ at: p1.at, name: p1.v, optional: p2.v === "?.", dot: p2.at });
        }
      }
      open.push(p1 && p1.t === "word" && REGEX_AFTER_PAREN.has(p1.v) && !isDot(p2) ||
        (p1 && p1.t === "word" && p1.v === "await" && p2 && p2.t === "word" && p2.v === "for") ? "(re" : "(");
      i++; push("punct", "(", at);
      continue;
    }
    if (c === "[" || c === "{") { open.push(c); i++; push("punct", c, at); continue; }
    if (c === ")" || c === "]" || c === "}") {
      const top = open.pop();
      i++;
      if (c === "}" && top === "${") {
        if (!afterTemplate(template(), at)) return null;
        continue;
      }
      const pairs = c === ")" ? top === "(" || top === "(re" : c === "]" ? top === "[" : top === "{";
      if (!pairs) return null;
      push("punct", top === "(re" ? ")re" : c, at);
      continue;
    }
    let v = c;
    if (code.startsWith("...", i)) v = "...";
    else if (c === "?" && code[i + 1] === "." && !/\d/.test(code[i + 2] || "")) v = "?.";
    else if ((c === "+" || c === "-") && code[i + 1] === c) v = c + c;
    i += v.length;
    push("punct", v, at);
  }
  return open.length === 0 ? hits : null;
}

// Undoes trackCreationCalls in text: a rewritten function can come back as source through
// fn.toString(), and what is saved in the document must be the code the agent wrote.
function untrackCreationCalls(text) {
  if (typeof text !== "string" || text.indexOf("$_") === -1) return text;
  return text
    .replace(/\[\$_c\]/g, "clone").replace(/\[\$_i {9}\]/g, "createInstance")
    .replace(/\[((?:\s|\/\*[\s\S]*?\*\/|\/\/[^\n]*\n)*)\$_c \]/g, ".$1clone")
    .replace(/\[((?:\s|\/\*[\s\S]*?\*\/|\/\/[^\n]*\n)*)\$_i {10}\]/g, ".$1createInstance");
}

// The source to compile: rewritten, or the original when there is nothing to do or any doubt.
function trackCreationCalls(code) {
  if (typeof code !== "string" || !/\b(clone|createInstance)\b/.test(code)) return code;
  if (CREATION_PARAMS.some(p => code.indexOf(p) !== -1)) return code;
  // Source text compiled by the script itself does not see the two parameters.
  if (/\bFunction\s*\(|\beval\s*\(/.test(code)) return code;
  const hits = findCreationCalls(code);
  if (!hits || hits.length === 0 || !installCreationKeys()) return code;
  let out = "", from = 0;
  for (const h of hits) {
    if (h.optional) out += code.slice(from, h.at) + CREATION_CALL[h.name].optional;
    else out += code.slice(from, h.dot) + "[" + code.slice(h.dot + 1, h.at) + CREATION_CALL[h.name].plain;
    from = h.at + h.name.length;
  }
  return out + code.slice(from);
}

// Compiles `code` with `Ctor` (Function or AsyncFunction) so that its clone() and
// createInstance() calls are journaled. The original is compiled first: syntax errors are
// about the code the agent sent, and a rewrite that does not compile is dropped.
function compileTracked(Ctor, params, code) {
  const original = new Ctor(...params, code);
  const tracked = trackCreationCalls(code);
  if (tracked === code) return original;
  let fn;
  try { fn = new Ctor(...CREATION_PARAMS, ...params, tracked); } catch (e) { return original; }
  return function (...args) {
    return fn.call(this, CREATION_KEYS.clone, CREATION_KEYS.createInstance, ...args);
  };
}
