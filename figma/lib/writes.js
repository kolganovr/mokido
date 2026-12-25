// ------------------------------------------------------------------
// Writes that a plain search for `.x =` does not see: node[key] = value, Object.assign(node, ...),
// ({ x: node.x } = src), node["remove"](), const b = bridge; b.shift(...).
// The read guard answers a read script itself, without running it, so a write taken for a read is an
// edit that is lost. Hence the rule here: a write unless the target is clearly data of the script
// itself (a map, a list, an accumulator).
// Not a parser: tokens, bracket pairs, and what each name was given. A source that cannot be read
// with certainty counts as a write.
// ------------------------------------------------------------------
const WORD_RE = /[\w$\u0080-\uffff]+/y;
const NUMBER_RE = /(?:0[xXbBoO][\da-fA-F_]+|(?:\d[\d_]*\.?[\d_]*|\.\d[\d_]*)(?:[eE][+-]?\d+)?)n?/y;
const PUNCT = [">>>=", "...", "===", "!==", "**=", "<<=", ">>=", ">>>", "&&=", "||=", "??=", "=>", "==", "!=", "<=", ">=", "&&", "||", "??",
  "?.", "++", "--", "+=", "-=", "*=", "/=", "%=", "&=", "|=", "^=", "<<", ">>", "**"];
const ASSIGN = new Set(["=", "+=", "-=", "*=", "/=", "%=", "**=", "<<=", ">>=", ">>>=", "&=", "|=", "^=", "&&=", "||=", "??="]);
const REGEX_AFTER = new Set(["return", "typeof", "case", "in", "of", "delete", "void", "throw", "new", "else", "do", "instanceof", "await", "yield"]);
const NOT_A_VALUE = new Set([...REGEX_AFTER, "if", "while", "for", "const", "let", "var", "function", "switch", "catch", "class", "extends", "break", "continue"]);
const CLOSER = { "(": ")", "[": "]", "{": "}" };

// -> [{ t: word|str|num|re|punct, v, pair }] or null. A template literal is a string token followed by
// "(" its expressions ")", so what is inside ${} is looked at too.
function tokenize(code) {
  const out = [];
  const open = [];
  let i = 0;
  const push = (t, v) => { out.push({ t, v, pair: -1 }); };
  const openAt = (v, tpl) => { open.push({ at: out.length, v, tpl }); push("punct", v); };
  const template = () => { // from inside the text up to "`" or "${"
    let text = "";
    while (i < code.length) {
      if (code[i] === "\\") { text += code[i + 1] || ""; i += 2; }
      else if (code[i] === "`") { i++; return { text, end: true }; }
      else if (code[i] === "$" && code[i + 1] === "{") { i += 2; return { text, end: false }; }
      else text += code[i++];
    }
    return null;
  };
  while (i < code.length) {
    const c = code[i];
    if (/\s/.test(c)) { i++; continue; }
    if (c === "/" && code[i + 1] === "/") { while (i < code.length && !/[\n\r\u2028\u2029]/.test(code[i])) i++; continue; }
    if (c === "/" && code[i + 1] === "*") { const e = code.indexOf("*/", i + 2); if (e === -1) return null; i = e + 2; continue; }
    if (/\d/.test(c) || (c === "." && /\d/.test(code[i + 1] || ""))) {
      NUMBER_RE.lastIndex = i; i += NUMBER_RE.exec(code)[0].length; push("num", "0"); continue;
    }
    WORD_RE.lastIndex = i;
    const word = WORD_RE.exec(code);
    if (word) { i += word[0].length; push("word", word[0]); continue; }
    if (c === "#" || c === "\\" || c === "@") return null; // private fields, escaped names, decorators
    if (c === "\"" || c === "'") {
      let v = "";
      for (i++; code[i] !== c; i++) {
        if (i >= code.length || code[i] === "\n") return null;
        if (code[i] === "\\") i++;
        v += code[i];
      }
      i++; push("str", v); continue;
    }
    if (c === "`") {
      i++;
      const part = template();
      if (!part) return null;
      push("str", part.end ? part.text : null);
      if (!part.end) openAt("(", true);
      continue;
    }
    const p = out[out.length - 1];
    if (c === "/") {
      const afterDot = p && isDot(out[out.length - 2]);
      const divides = p && (p.t === "num" || p.t === "str" || p.t === "re" || (p.t === "word" && (afterDot || !REGEX_AFTER.has(p.v))) ||
        (p.t === "punct" && (p.v === "]" || p.v === "}" || p.v === "++" || p.v === "--" || (p.v === ")" && !controlParen(out, p.pair)))));
      if (!divides) {
        let inClass = false;
        for (i++; inClass || code[i] !== "/"; i++) {
          if (i >= code.length || code[i] === "\n") return null;
          if (code[i] === "\\") i++;
          else if (code[i] === "[") inClass = true;
          else if (code[i] === "]") inClass = false;
        }
        i++;
        while (/\w/.test(code[i] || "")) i++;
        push("re", "/"); continue;
      }
    }
    if (c === "(" || c === "[" || c === "{") { i++; openAt(c, false); continue; }
    if (c === ")" || c === "]" || c === "}") {
      const top = open.pop();
      if (!top || (top.tpl ? c !== "}" : CLOSER[top.v] !== c)) return null;
      i++;
      out[top.at].pair = out.length;
      push("punct", top.tpl ? ")" : c);
      out[out.length - 1].pair = top.at;
      if (top.tpl) {
        const part = template();
        if (!part) return null;
        if (!part.end) openAt("(", true);
      }
      continue;
    }
    const v = PUNCT.find((x) => code.startsWith(x, i) && !(x === "?." && /\d/.test(code[i + 2] || ""))) || c;
    i += v.length;
    push("punct", v);
  }
  return open.length ? null : out;
}

const isDot = (tok) => !!tok && tok.t === "punct" && (tok.v === "." || tok.v === "?.");
const is = (tok, v) => !!tok && tok.t === "punct" && tok.v === v;
const isWord = (tok, v) => !!tok && tok.t === "word" && (v === undefined || tok.v === v);
const isName = (tok) => isWord(tok) && !NOT_A_VALUE.has(tok.v);
const controlParen = (toks, at) => at > 0 && isWord(toks[at - 1]) && /^(if|while|for|with)$/.test(toks[at - 1].v) && !isDot(toks[at - 2]);

// `a?.["x"]?.(1)` and `a["x"](1)` both read as `a.x(1)`; strings, comments and regexes are gone.
function plainText(toks) {
  let out = "";
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (is(t, "?.")) { if (!is(toks[i + 1], "(") && !is(toks[i + 1], "[")) out += "."; continue; }
    if (is(t, "[") && isAccess(toks, i) && t.pair === i + 2 && toks[i + 1].t === "str" && /^[\w$]+$/.test(toks[i + 1].v || "")) {
      out += "." + toks[i + 1].v; i += 2; continue;
    }
    if (t.t === "word" && toks[i - 1] && (toks[i - 1].t === "word" || toks[i - 1].t === "num")) out += " ";
    out += t.t === "str" ? '""' : t.t === "re" ? "/ /" : is(t, ".") ? "." : t.t === "punct" && !/^[()[\]{},;]$/.test(t.v) ? " " + t.v + " " : t.v;
  }
  return out;
}

// Is the "[" at `i` a property access (not a list)?
function isAccess(toks, i) {
  const p = toks[i - 1];
  if (!p) return false;
  if (is(p, "?.")) return true;
  if (p.t === "str" || is(p, "]")) return true;
  if (is(p, ")")) return !controlParen(toks, p.pair);
  return p.t === "word" && (isDot(toks[i - 2]) || !NOT_A_VALUE.has(p.v));
}

// The member chain that ends at token `end`: { root, start, steps: [name | null for a computed key | "()"] }.
function chainBack(toks, end) {
  const steps = [];
  let i = end;
  for (;;) {
    const t = toks[i];
    if (!t) return null;
    if (is(t, "]") && isAccess(toks, t.pair)) {
      const key = t.pair === i - 2 && toks[i - 1].t === "str" ? toks[i - 1].v : null;
      steps.unshift(key);
      i = t.pair - 1;
      if (is(toks[i], "?.")) i--;
      continue;
    }
    if (is(t, ")") && t.pair > 0 && (isName(toks[t.pair - 1]) || isDot(toks[t.pair - 1]) || is(toks[t.pair - 1], "]") || is(toks[t.pair - 1], ")"))) {
      steps.unshift("()");
      i = t.pair - 1;
      if (is(toks[i], "?.")) i--;
      continue;
    }
    if (isWord(t) && isDot(toks[i - 1])) { steps.unshift(t.v); i -= 2; continue; }
    return { root: isWord(t) ? t.v : null, start: is(t, ")") || is(t, "]") || is(t, "}") ? t.pair : i, steps };
  }
}

// End (exclusive) of the expression that starts at `i`.
function expressionEnd(toks, i) {
  for (; i < toks.length; i++) {
    const t = toks[i];
    if (t.t !== "punct") {
      if (i > 0 && isWord(t) && /^(const|let|var|for|if|return|while|throw|function)$/.test(t.v) && !isDot(toks[i - 1]) && endsValue(toks[i - 1])) return i;
      if (t.t === "word" && endsValue(toks[i - 1]) && !/^(in|of|instanceof)$/.test(t.v)) return i; // a new line without ";"
      continue;
    }
    if (t.v === "," || t.v === ";" || t.v === ")" || t.v === "]" || t.v === "}") return i;
    if (t.pair > i) i = t.pair;
  }
  return i;
}
const endsValue = (t) => !!t && (t.t === "num" || t.t === "str" || t.t === "re" || is(t, ")") || is(t, "]") || is(t, "}") || is(t, "++") || is(t, "--") || isName(t));

// Calls that return a new list or object of the script's own (its items may still be nodes).
const FRESH = new Set(["map", "filter", "slice", "split", "concat", "flat", "flatMap", "from", "of", "fromEntries", "entries", "keys", "values",
  "parse", "create", "fill", "match", "getOwnPropertyNames"]);

// Properties and calls that give text, a number or a boolean, never a node.
const SCALAR = new Set(["id", "name", "type", "x", "y", "width", "height", "characters", "length", "size", "visible", "opacity", "rotation", "key",
  "fontSize", "itemSpacing", "layoutMode", "cornerRadius", "strokeWeight", "description"]);
const SCALAR_CALL = new Set(["join", "toFixed", "toString", "toUpperCase", "toLowerCase", "trim", "replace", "round", "stringify", "indexOf",
  "includes", "startsWith", "endsWith", "padStart", "substring", "charAt", "some", "every", "test", "has", "now"]);

function analyse(toks) {
  const given = new Map();  // name -> [[from, to] of a value | "node" for anything]
  const give = (name, value) => { if (!given.has(name)) given.set(name, []); given.get(name).push(value); };
  const functions = [];     // { name, params: [name | null], body... }
  const patternNames = (from, to) => {
    for (let i = from; i < to; i++) if (isName(toks[i]) && !isDot(toks[i - 1]) && !is(toks[i + 1], ":")) give(toks[i].v, "node");
  };
  const addParams = (from, to, name, at) => { // tokens between the parentheses
    const params = [];
    for (let i = from; i < to;) {
      let end = i;
      while (end < to && !is(toks[end], ",")) end = toks[end].pair > end ? toks[end].pair + 1 : end + 1;
      if (isName(toks[i])) params.push({ name: toks[i].v, init: is(toks[i + 1], "=") ? [i + 2, end] : null });
      else { params.push(null); patternNames(i, end); }
      i = end + 1;
    }
    functions.push({ name, params, at });
  };

  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (isWord(t) && /^(const|let|var)$/.test(t.v) && !isDot(toks[i - 1])) {
      const loop = is(toks[i - 1], "(") && (isWord(toks[i - 2], "for") || isWord(toks[i - 2], "await"));
      let j = i + 1;
      for (;;) {
        const pattern = is(toks[j], "{") || is(toks[j], "[");
        const end = pattern ? toks[j].pair + 1 : j + 1;
        if (!toks[j]) break;
        const next = toks[end];
        if (pattern) patternNames(j + 1, end - 1);
        else if (loop && isWord(next) && (next.v === "of" || next.v === "in")) give(toks[j].v, "node");
        else if (is(next, "=")) give(toks[j].v, [end + 1, expressionEnd(toks, end + 1)]);
        else give(toks[j].v, [end, end]);
        const stop = is(next, "=") ? expressionEnd(toks, end + 1) : end;
        if (!is(toks[stop], ",")) break;
        j = stop + 1;
      }
    } else if (is(t, "=") && isName(toks[i - 1]) && !isDot(toks[i - 2]) && !/^(const|let|var)$/.test((toks[i - 2] || {}).v)) {
      give(toks[i - 1].v, [i + 1, expressionEnd(toks, i + 1)]);
    } else if ((is(t, "||=") || is(t, "??=") || is(t, "&&=")) && isName(toks[i - 1]) && !isDot(toks[i - 2])) {
      give(toks[i - 1].v, [i + 1, expressionEnd(toks, i + 1)]);
    } else if (isWord(t, "function") && !isDot(toks[i - 1])) {
      let j = i + 1;
      if (is(toks[j], "*")) j++;
      let name = null;
      if (isWord(toks[j])) { name = toks[j].v; j++; }
      else name = nameBefore(toks, i);
      if (is(toks[j], "(")) addParams(j + 1, toks[j].pair, name, i);
    } else if (is(t, "=>")) {
      if (is(toks[i - 1], ")")) addParams(toks[i - 1].pair + 1, i - 1, nameBefore(toks, toks[i - 1].pair), toks[i - 1].pair);
      else if (isWord(toks[i - 1])) addParams(i - 1, i, nameBefore(toks, i - 1), i - 1);
    } else if (is(t, "{") && is(toks[i - 1], ")") && isWord(toks[toks[i - 1].pair - 1]) && !controlParen(toks, toks[i - 1].pair) &&
        !isWord(toks[toks[i - 1].pair - 2], "function") && !/^(switch|catch|function)$/.test(toks[toks[i - 1].pair - 1].v)) {
      addParams(toks[i - 1].pair + 1, i - 1, null, i); // a method: paint(n) { ... }
    } else if (isWord(t, "catch") && is(toks[i + 1], "(")) patternNames(i + 2, toks[i + 1].pair);
  }

  // What each parameter gets: the arguments of the calls of its function.
  for (const f of functions) {
    const calls = [];
    let known = !!f.name;
    if (f.name) {
      for (let i = 0; i < toks.length; i++) {
        if (!isWord(toks[i], f.name) || isDot(toks[i - 1]) || isWord(toks[i - 1], "function") || is(toks[i + 1], "=")) continue;
        if (is(toks[i + 1], "(")) calls.push(argumentsOf(toks, i + 1));
        else known = false; // passed on: list.forEach(paint)
      }
      if (functions.filter((g) => g.name === f.name).length > 1) known = false;
    }
    // list.reduce((acc, n) => ..., {}): the first parameter is the last argument
    let reduce = null;
    let from = f.at;
    if (isWord(toks[from - 1], "async")) from--;
    if (!f.name && is(toks[from - 1], "(") && isWord(toks[from - 2]) && /^reduce(Right)?$/.test(toks[from - 2].v)) {
      const args = argumentsOf(toks, from - 1);
      reduce = args.length > 1 ? args[1] : null;
    }
    f.params.forEach((p, n) => {
      if (!p) return;
      if (n === 0 && reduce) return give(p.name, reduce);
      if (!known || !calls.length) return give(p.name, "node");
      if (p.init) give(p.name, p.init);
      calls.forEach((args) => {
        if (args.some((a) => is(toks[a[0]], "..."))) give(p.name, "node");
        else if (args[n]) give(p.name, args[n]);
        else if (!p.init) give(p.name, [0, 0]);
      });
    });
  }

  const busy = new Set();
  const cache = new Map();
  // Is the name always a value made by the script itself?
  function ownName(name) {
    if (cache.has(name)) return cache.get(name);
    if (busy.has(name)) return true; // walk(kid, out) inside walk(): decided by the other calls
    const values = given.get(name);
    if (!values) return false;
    busy.add(name);
    const own = values.every((v) => v !== "node" && ownValue(v[0], v[1]));
    busy.delete(name);
    if (!busy.size) cache.set(name, own);
    return own;
  }
  function ownValue(from, to) {
    if (from >= to) return true; // let x;
    if (isWord(toks[from], "await")) return ownValue(from + 1, to);
    if (is(toks[from], "(") && toks[from].pair === to - 1) {
      let last = from + 1;
      for (let i = from + 1; i < to - 1; i++) { if (is(toks[i], ",")) last = i + 1; if (toks[i].pair > i) i = toks[i].pair; }
      return ownValue(last, to - 1);
    }
    const at = (test) => { // the first operator of this kind outside brackets
      for (let i = from; i < to; i++) { if (toks[i].pair > i) i = toks[i].pair; else if (toks[i].t === "punct" && test(toks[i].v)) return i; }
      return -1;
    };
    if (at((v) => v === "=>") !== -1 && at((v) => v === "?") === -1) return true; // a function
    let i = at((v) => ASSIGN.has(v)); // a = b = {}
    if (i !== -1) return ownValue(i + 1, to);
    i = at((v) => v === "?");
    if (i !== -1) {
      let depth = 0, colon = i + 1;
      for (; colon < to; colon++) {
        if (toks[colon].pair > colon) colon = toks[colon].pair;
        else if (is(toks[colon], "?")) depth++;
        else if (is(toks[colon], ":") && depth-- === 0) break;
      }
      return ownValue(i + 1, colon) && ownValue(colon + 1, to);
    }
    i = at((v) => v === "||" || v === "??");
    if (i !== -1) return ownValue(from, i) && ownValue(i + 1, to);
    i = at((v) => v === "&&");
    if (i !== -1) return ownValue(i + 1, to);
    if (at((v) => /^([-+*/%<>]|[=!]==?|[<>]=|\*\*)$/.test(v)) !== -1) return true; // a number, a string or a boolean
    const first = toks[from];
    if (to - from === 1) return first.t !== "word" || /^(null|undefined|true|false|NaN|Infinity)$/.test(first.v) || ownName(first.v);
    if (isWord(first, "function") || isWord(first, "typeof") || is(first, "!") || (isWord(first, "async") && !is(toks[from + 1], "("))) return true;
    if ((is(first, "{") || is(first, "[")) && first.pair === to - 1) return true;
    if (isWord(first, "new")) return true;
    const chain = chainBack(toks, to - 1);
    if (!chain || chain.start !== from) return false;
    const steps = chain.steps;
    if (first.t === "str" && steps[steps.length - 1] === "()" && steps.length <= 2) return true;
    if (steps[steps.length - 1] !== "()") return !!chain.root && chain.root === "bridge" && steps[0] === "state" && stateOwn(steps[1]);
    if (steps.length === 1) return /^(String|Number|Boolean|Array|Set|Map|parseInt|parseFloat)$/.test(chain.root || "");
    const method = steps[steps.length - 2];
    if (method === "assign" && chain.root === "Object") { const a = argumentsOf(toks, toks[to - 1].pair); return !!a[0] && ownValue(a[0][0], a[0][1]); }
    if (method === "reduce") { // reduce(fn, {}) gives back the {} it was given
      const init = argumentsOf(toks, toks[to - 1].pair)[1];
      return !!init && (is(toks[init[0]], "{") || is(toks[init[0]], "[") || isWord(toks[init[0]], "new")) && ownValue(init[0], init[1]);
    }
    return typeof method === "string" && FRESH.has(method) && chain.root !== "figma" && chain.root !== "bridge";
  }
  // bridge.state.sizes = {}: the script's own notes, unless something else was put there.
  function stateOwn(key) {
    if (typeof key !== "string") return false;
    let found = false;
    for (let i = 4; i < toks.length; i++) {
      if (!(is(toks[i], "=") || is(toks[i], "||=") || is(toks[i], "??="))) continue;
      const chain = chainBack(toks, i - 1);
      if (!chain || chain.root !== "bridge" || chain.steps.length !== 2 || chain.steps[0] !== "state" || chain.steps[1] !== key) continue;
      found = true;
      const from = i + 1, to = expressionEnd(toks, i + 1);
      const again = chainBackAt(from, to); // bridge.state.sizes = bridge.state.sizes || {}
      if (!ownValue(again, to)) return false;
    }
    return found;
  }
  function chainBackAt(from, to) {
    for (let i = from; i < to; i++) {
      if (toks[i].pair > i) { i = toks[i].pair; continue; }
      if ((is(toks[i], "||") || is(toks[i], "??")) && isWord(toks[from], "bridge") && isWord(toks[from + 2], "state")) return i + 1;
    }
    return from;
  }
  // Text, numbers and literals made of them: no node can hide inside.
  function plainValue(from, to, name) {
    if (from >= to) return true;
    const t = toks[from];
    if ((is(t, "(") || is(t, "[") || is(t, "{")) && t.pair === to - 1) {
      return argumentsOf(toks, from).every((a) => {
        let at = a[0];
        if (is(t, "{")) {
          at = is(toks[at], "[") ? toks[at].pair + 1 : at + 1;
          if (!is(toks[at], ":")) return a[0] === a[1];
          at++;
        }
        return plainValue(at, a[1], name);
      });
    }
    let depth = 0, compared = false;
    for (let i = from; i < to; i++) {
      if (toks[i].pair > i) { i = toks[i].pair; continue; }
      if (toks[i].t !== "punct") continue;
      if (is(toks[i], "=>")) return false;
      if (is(toks[i], "?")) { // a ? b : c
        for (let j = i + 1; j < to; j++) {
          if (toks[j].pair > j) j = toks[j].pair;
          else if (is(toks[j], "?")) depth++;
          else if (is(toks[j], ":") && depth-- === 0) return plainValue(i + 1, j, name) && plainValue(j + 1, to, name);
        }
        return false;
      }
    }
    for (let i = from; i < to; i++) {
      if (toks[i].pair > i) { i = toks[i].pair; continue; }
      if (is(toks[i], "||") || is(toks[i], "??") || is(toks[i], "&&")) return plainValue(from, i, name) && plainValue(i + 1, to, name);
      if (toks[i].t === "punct" && /^([-+*/%<>]|[=!]==?|[<>]=|\*\*)$/.test(toks[i].v)) compared = true;
    }
    if (compared || is(t, "!") || isWord(t, "typeof")) return true;
    if (to - from === 1) return t.t !== "word" || /^(null|undefined|true|false|NaN|Infinity)$/.test(t.v);
    const chain = chainBack(toks, to - 1);
    if (!chain || chain.start !== from) return false;
    if (chain.root === name && name) return !chain.steps.includes("()"); // out[id] = out[id] || {}
    const last = chain.steps[chain.steps.length - 1];
    if (last === "()") return chain.root === "Math" || SCALAR_CALL.has(chain.steps[chain.steps.length - 2]) || (chain.steps.length === 1 && /^(String|Number|Boolean)$/.test(chain.root));
    return SCALAR.has(last);
  }
  // out[id][k] = ...: is everything that was ever put into `out` plain?
  const plainCache = new Map();
  function ownItems(name) {
    if (plainCache.has(name)) return plainCache.get(name);
    const values = given.get(name);
    let ok = !!values && values.every((v) => v !== "node" && plainValue(v[0], v[1], name));
    for (let i = 0; ok && i < toks.length; i++) {
      const t = toks[i];
      if (t.t === "punct" && ASSIGN.has(t.v)) {
        const chain = chainBack(toks, i - 1);
        if (chain && chain.root === name && chain.steps.length && !plainValue(i + 1, expressionEnd(toks, i + 1), name)) ok = false;
      } else if (isWord(t) && /^(push|unshift|splice|set|add|fill|concat)$/.test(t.v) && isDot(toks[i - 1]) && is(toks[i + 1], "(")) {
        const chain = chainBack(toks, i);
        const target = chain && (chain.root === name || (chain.root === null && toks.slice(chain.start, i).some((x) => isWord(x, name))));
        if (target && !argumentsOf(toks, i + 1).every((a) => plainValue(a[0], a[1], name))) ok = false;
      } else if (isWord(t, name) && !isDot(toks[i - 1]) && (is(toks[i + 1], ",") || is(toks[i + 1], ")"))) {
        // handed to a function that may put anything into it
        let open = i - 1;
        while (open >= 0 && !(toks[open].t === "punct" && toks[open].pair > i)) open--;
        const caller = is(toks[open], "(") ? toks[open - 1] : null;
        if (caller && (isName(caller) || is(caller, "]") || is(caller, ")")) && !(isDot(toks[open - 2]) && isWord(toks[open - 3]) && /^(JSON|Object|Array)$/.test(toks[open - 3].v))) ok = false;
      }
    }
    plainCache.set(name, ok);
    return ok;
  }
  // The object a member write lands on: is it the script's own data?
  function ownTarget(chain) {
    if (!chain || !chain.root) return false;
    let { root, steps } = chain;
    if (root === "bridge" && steps[0] === "state") {
      if (steps.length === 2) return true;
      return steps.length === 3 && stateOwn(steps[1]);
    }
    if (steps.includes("()")) return false;
    return steps.length === 1 ? ownName(root) : ownItems(root);
  }
  return { ownTarget, ownValue };
}

function nameBefore(toks, at) { // const paint = (n) => ... / const paint = async function (n) ...
  let i = at - 1;
  if (isWord(toks[i], "async")) i--;
  return is(toks[i], "=") && isWord(toks[i - 1]) && !isDot(toks[i - 2]) ? toks[i - 1].v : null;
}

function argumentsOf(toks, paren) {
  const out = [];
  for (let i = paren + 1; i < toks[paren].pair;) {
    let end = i;
    while (end < toks[paren].pair && !is(toks[end], ",")) end = toks[end].pair > end ? toks[end].pair + 1 : end + 1;
    out.push([i, end]);
    i = end + 1;
  }
  return out;
}

// nodeProps: names of the properties a node lets you set. listed(text): does the text hold a listed
// write (figma.create..., .appendChild(, .fills = ...)? methods: names whose call changes the document.
function hiddenWrite(code, { nodeProps, listed, methods }) {
  const toks = tokenize(code);
  if (!toks) return true;
  const text = plainText(toks);
  if (listed(text)) return true;
  const { ownTarget, ownValue } = analyse(toks);

  // Would setting this member change a node?
  const setsNode = (chain) => {
    if (!chain || !chain.steps.length) return false;
    const last = chain.steps[chain.steps.length - 1];
    if (last === "()") return false;
    if (typeof last === "string" && !nodeProps.has(last)) return false; // node.note = 1 throws in Figma
    return !ownTarget(chain);
  };

  const aliases = [];
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (t.t === "punct" && ASSIGN.has(t.v)) {
      const p = toks[i - 1];
      if (is(p, "}") || (is(p, "]") && !isAccess(toks, p.pair))) { // [a.x, b.x] = [1, 2]
        for (let j = p.pair + 1; j < i - 1; j++) {
          if ((isWord(toks[j]) && isDot(toks[j - 1])) || (is(toks[j], "]") && isAccess(toks, toks[j].pair))) {
            const next = toks[j + 1];
            if ((is(next, ",") || is(next, "}") || is(next, "]") || is(next, "=")) && setsNode(chainBack(toks, j))) return true;
          }
        }
        // const { setText } = bridge / const { createFrame } = figma / const { assign } = Object
        const from = toks[i + 1];
        if (is(p, "}") && isWord(from) && /^(bridge|figma|Object|Reflect)$/.test(from.v) && !isDot(toks[i + 2])) {
          for (let j = p.pair + 1; j < i - 1; j++) if (isWord(toks[j]) && (methods(from.v, toks[j].v) || is(toks[j - 1], "..."))) return true;
        }
      } else if (setsNode(chainBack(toks, i - 1))) return true;
      // const b = bridge
      if (t.v === "=" && isName(p) && isWord(toks[i + 1]) && /^(bridge|figma|Object|Reflect)$/.test(toks[i + 1].v) && !isDot(toks[i + 2]) && !is(toks[i + 2], "[") && !is(toks[i + 2], "?.")) aliases.push([p.v, toks[i + 1].v]);
    } else if (is(t, "++") || is(t, "--")) {
      if (isWord(toks[i - 1]) || is(toks[i - 1], "]")) { if (setsNode(chainBack(toks, i - 1))) return true; }
      let j = i + 1; // ++node.x
      if (isWord(toks[j]) || is(toks[j], "(")) {
        if (toks[j].pair > j) j = toks[j].pair;
        for (;;) {
          if (isDot(toks[j + 1]) && isWord(toks[j + 2])) j += 2;
          else if (is(toks[j + 1], "[") || is(toks[j + 1], "(")) j = toks[j + 1].pair;
          else break;
        }
        if (setsNode(chainBack(toks, j))) return true;
      }
    } else if (isWord(t) && (t.v === "of" || t.v === "in") && (isDot(toks[i - 2]) || is(toks[i - 1], "]"))) {
      const chain = chainBack(toks, i - 1); // for (node.x of list)
      if (chain && is(toks[chain.start - 1], "(") && isWord(toks[chain.start - 2], "for") && setsNode(chain)) return true;
    } else if (is(t, "(") && is(toks[i - 1], "]") && isAccess(toks, toks[i - 1].pair)) { // node[method]()
      const chain = chainBack(toks, i - 1);
      if (chain && chain.steps[chain.steps.length - 1] === null && !ownTarget(chain)) return true;
    } else if (is(t, "(") && is(toks[i - 1], "?.") && is(toks[i - 2], "]")) {
      const chain = chainBack(toks, i - 2);
      if (chain && chain.steps[chain.steps.length - 1] === null && !ownTarget(chain)) return true;
    } else if (isWord(t) && /^(Object|Reflect)$/.test(t.v) && !isDot(toks[i - 1])) {
      const method = isDot(toks[i + 1]) ? toks[i + 2] : null;
      if (!method) { if (is(toks[i + 1], "[")) return true; continue; }
      if (!methods(t.v, method.v)) continue;
      let paren = is(toks[i + 3], "?.") ? i + 4 : i + 3;
      if (!is(toks[paren], "(")) return true; // const put = Object.assign
      const first = argumentsOf(toks, paren)[0];
      if (!first) continue;
      if (is(toks[first[0]], "...")) return true;
      if (!ownValue(first[0], first[1])) {
        const chain = chainBack(toks, first[1] - 1); // Object.assign(out[id], ...)
        if (!(chain && chain.start === first[0] && chain.steps.length === 1 && ownTarget({ root: chain.root, steps: [chain.steps[0], null] }))) return true;
      }
    } else if (isWord(t) && isDot(toks[i - 1]) && isDot(toks[i + 1]) && isWord(toks[i + 2]) && /^(call|apply|bind)$/.test(toks[i + 2].v)) {
      if (methods("node", t.v)) return true; // node.resize.call(node, 1, 1)
    } else if (isWord(t) && !isDot(toks[i - 1]) && /^(eval|Function)$/.test(t.v) && is(toks[i + 1], "(")) return true;
    else if (isWord(t, "with") && is(toks[i + 1], "(") && !isDot(toks[i - 1])) return true;
  }
  // const b = bridge; b.shift(...): the same text with the name put back
  if (aliases.length) {
    const names = new Map(aliases);
    const same = toks.map((t, i) => (isWord(t) && names.has(t.v) && !isDot(toks[i - 1]) && !is(toks[i + 1], "=") ? { ...t, v: names.get(t.v) } : t));
    if (listed(plainText(same))) return true;
    if (aliases.some((a) => a[1] === "Object" || a[1] === "Reflect")) return true;
  }
  return false;
}

module.exports = { hiddenWrite, tokenize, plainText };
