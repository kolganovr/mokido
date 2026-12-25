// ------------------------------------------------------------------
// A script as tokens and bracket pairs, for writes.js. Not a parser: what cannot be read with
// certainty gives null.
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
        (p.t === "punct" && (p.v === "]" || (p.v === "}" && !blockEnd(out, p.pair)) || p.v === "++" || p.v === "--" || (p.v === ")" && !controlParen(out, p.pair)))));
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

// Does the "{" at `at` open a block or a function body, not an object? After it "/" starts a regular expression.
function blockEnd(toks, at) {
  const p = toks[at - 1];
  return !p || is(p, ")") || is(p, "=>") || is(p, ";") || is(p, "{") || is(p, "}") || (isWord(p) && /^(else|do|try|finally)$/.test(p.v) && !isDot(toks[at - 2]));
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

module.exports = { ASSIGN, tokenize, isDot, is, isWord, isName, controlParen, plainText, isAccess };
