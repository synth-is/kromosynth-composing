/**
 * The Strudel subset the block view understands — parse, print, and the rule
 * that keeps the text as the source of truth.
 *
 * TEXT IS THE SOURCE OF TRUTH; BLOCKS ARE A VIEW OF IT. Blocks are only ever
 * rebuilt from text that parsed, so they can't silently disagree with it:
 *
 *   - parseProgram(code) parses with acorn and walks the tree. Everything it meets
 *     must be a shape listed below. The first thing that isn't makes it return
 *     { ok:false, line, reason } — the "Blocks paused: line 4 …" state. Nothing is
 *     guessed or dropped. Fix the line and the next parse brings the blocks back.
 *   - Mini-notation strings are a second, softer level: one we can't parse stays a
 *     single "pattern text" block (see mini.js). That never pauses anything.
 *
 * WHAT IS IN THE SUBSET (by shape, not by a list of function names — an unknown
 * method with ordinary arguments round-trips fine, it just gets a plain label):
 *
 *   statements   expr            the pattern that plays
 *                $: expr         a pattern that plays alongside   (_$: = muted)
 *                setcpm(n) / setcps(n)
 *   expressions  s("…") sound("…") note("…") n("…")       a source
 *                stack(a, b) cat(a, b) anyFn(a, b)          a call on patterns
 *                silence, sine, rev, …                      a bare name
 *                "…" or `…`                                 a mini-notation string
 *                '…'                                        a plain string
 *                2, -1, 1/8                                 a number
 *                true, false, null                          a fixed value
 *                x => x.fast(2)                             a one-parameter function
 *                                                           whose body is a chain on it
 *                { cutoff: 800, 'fx/size': "<.2 .6>" }      named settings: plain keys,
 *                                                           any of the above as values
 *                <any of the above>.method(args).method()   a method chain
 *
 * NOT in it, and reported by name: variables, function definitions, list
 * arguments, await, property access without a call, anything else.
 *
 * REGENERATION KEEPS YOUR FORMATTING. Each statement remembers its original source
 * text and the comments around it. When blocks are turned back into text, a
 * statement whose meaning did not change is written back VERBATIM; only statements
 * that actually changed are reprinted in the canonical style below. So editing one
 * block never reflows or strips comments from the rest of the buffer.
 */

import { parse } from 'acorn';
import { canonMini } from './mini.js';

export const SOURCE_FNS = ['s', 'sound', 'note', 'n'];
export const TEMPO_FNS = ['setcpm', 'setcps'];
export const PLAY_LABELS = ['$', '_$'];
/** Functions/methods whose string argument names SOUNDS (so atoms are kit sounds). */
export const SOUND_FNS = new Set(['s', 'sound']);
export const MAX_METHOD_ARGS = 4;
/** Values written as a bare word that are not names: on, off, and "nothing". */
export const FIXED_VALUES = ['true', 'false', 'null'];

class Unsupported extends Error {
  constructor(reason, node) { super(reason); this.pos = node?.start ?? 0; }
}

const FRIENDLY = {
  VariableDeclaration: 'variables (const / let)',
  FunctionDeclaration: 'function definitions',
  FunctionExpression: 'function definitions',
  ClassDeclaration: 'classes',
  ImportDeclaration: 'imports',
  ExportNamedDeclaration: 'exports',
  IfStatement: 'if statements',
  ForStatement: 'loops',
  ForOfStatement: 'loops',
  WhileStatement: 'loops',
  ReturnStatement: 'return',
  ArrayExpression: 'lists ([ … ])',
  AwaitExpression: 'await',
  MemberExpression: 'property access without a call',
  ArrowFunctionExpression: 'this kind of function',
  TemplateLiteral: 'strings with ${ } in them',
  ConditionalExpression: 'a ? b : c',
  LogicalExpression: 'and / or expressions',
  AssignmentExpression: 'assignments',
  NewExpression: 'new',
  SpreadElement: 'spread (…)',
  ChainExpression: 'optional chaining (?.)',
  BlockStatement: 'code blocks ({ … })',
};
const friendly = (type) => FRIENDLY[type] || type.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();

function lineAt(code, pos) {
  let line = 1;
  for (let i = 0; i < pos && i < code.length; i++) if (code[i] === '\n') line++;
  return line;
}

// ---------------------------------------------------------------------------
// Parse
// ---------------------------------------------------------------------------

/**
 * @returns {{ ok:true, program:{ stmts, tail, canon:string[] } } |
 *           { ok:false, kind:'syntax'|'unsupported', line:number, reason:string }}
 */
export function parseProgram(code) {
  const src = String(code ?? '');
  let ast;
  try {
    ast = parse(src, { ecmaVersion: 'latest', sourceType: 'module', allowAwaitOutsideFunction: true });
  } catch (e) {
    return {
      ok: false, kind: 'syntax',
      line: e.loc?.line ?? lineAt(src, e.pos ?? 0),
      reason: String(e.message || 'syntax error').replace(/\s*\(\d+:\d+\)\s*$/, ''),
    };
  }

  const stmts = [];
  try {
    for (const node of ast.body) {
      if (node.type === 'EmptyStatement') continue; // a stray ";" lives in the trivia
      stmts.push({ ...convStatement(node, src), start: node.start, end: node.end });
    }
  } catch (e) {
    if (!(e instanceof Unsupported)) throw e;
    return { ok: false, kind: 'unsupported', line: lineAt(src, e.pos), reason: e.message };
  }

  // Trivia: whatever sits between statements (comments, blank lines). The rest of
  // a statement's own line trails it; everything after that leads the next one.
  let prevEnd = 0;
  stmts.forEach((st, idx) => {
    const gap = src.slice(prevEnd, st.start);
    const nl = gap.indexOf('\n');
    if (idx === 0 || nl < 0) {
      st.lead = gap;
    } else {
      stmts[idx - 1].trail = gap.slice(0, nl);
      st.lead = gap.slice(nl);
    }
    st.trail = '';
    st.src = src.slice(st.start, st.end);
    st.ord = idx; // position in the text it was parsed from (see printProgram)
    prevEnd = st.end;
  });
  const tail = src.slice(prevEnd);
  for (const st of stmts) { st.canon = printStatement(st); delete st.start; delete st.end; }
  return { ok: true, program: { stmts, tail, canon: stmts.map((s) => s.canon) } };
}

function convStatement(node, src) {
  let label = null;
  let body = node;
  if (node.type === 'LabeledStatement') {
    if (!PLAY_LABELS.includes(node.label.name)) {
      throw new Unsupported(`the label "${node.label.name}:" (only $: and _$: are in blocks)`, node);
    }
    label = node.label.name;
    body = node.body;
  }
  if (body.type !== 'ExpressionStatement') throw new Unsupported(friendly(body.type), body);
  const ex = body.expression;

  if (!label && ex.type === 'CallExpression' && ex.callee.type === 'Identifier'
      && TEMPO_FNS.includes(ex.callee.name) && ex.arguments.length === 1 && isNumeric(ex.arguments[0])) {
    return { kind: 'tempo', fn: ex.callee.name, value: src.slice(ex.arguments[0].start, ex.arguments[0].end) };
  }

  const expr = convExpr(ex, src);
  if (!canChain(expr)) {
    throw new Unsupported('a statement that is not a pattern', ex);
  }
  return { kind: 'play', label, expr };
}

/** Values a method can be called on. Numbers, plain strings, functions and settings are not. */
const canChain = (e) => e.kind !== 'num' && e.kind !== 'str' && e.kind !== 'fn' && e.kind !== 'obj' && e.kind !== 'lit';

function isNumeric(node) {
  if (node.type === 'Literal') return typeof node.value === 'number';
  if (node.type === 'UnaryExpression') return (node.operator === '-' || node.operator === '+') && isNumeric(node.argument);
  if (node.type === 'BinaryExpression') return ['+', '-', '*', '/'].includes(node.operator) && isNumeric(node.left) && isNumeric(node.right);
  return false;
}

function convExpr(node, src) {
  // Peel the method chain off the outside: a.b(1).c(2) is c(b(a)).
  const chain = [];
  let cur = node;
  while (cur.type === 'CallExpression' && cur.callee.type === 'MemberExpression') {
    const m = cur.callee;
    if (m.computed || m.property.type !== 'Identifier') throw new Unsupported('computed method names (a[b]())', cur);
    if (cur.arguments.length > MAX_METHOD_ARGS) {
      throw new Unsupported(`.${m.property.name}() with more than ${MAX_METHOD_ARGS} arguments`, cur);
    }
    chain.unshift({ name: m.property.name, args: cur.arguments.map((a) => convExpr(a, src)) });
    cur = m.object;
  }
  const base = convBase(cur, src);
  if (chain.length) {
    if (!canChain(base)) {
      throw new Unsupported('a method call on a number, plain string, true / false, function or { … }', node);
    }
    base.chain = chain;
  }
  return base;
}

function convBase(node, src) {
  if (isNumeric(node)) return { kind: 'num', text: src.slice(node.start, node.end) };
  switch (node.type) {
    case 'Literal': {
      if (FIXED_VALUES.includes(node.raw)) return { kind: 'lit', text: node.raw };
      if (typeof node.value !== 'string') throw new Unsupported(`the value ${node.raw}`, node);
      return node.raw[0] === "'" ? { kind: 'str', text: node.value } : { kind: 'mini', text: node.value };
    }
    case 'TemplateLiteral': {
      if (node.expressions.length) throw new Unsupported(friendly('TemplateLiteral'), node);
      return { kind: 'mini', text: node.quasis[0].value.cooked ?? '' };
    }
    case 'Identifier':
      return { kind: 'ident', name: node.name };
    case 'CallExpression': {
      if (node.callee.type !== 'Identifier') throw new Unsupported('calling the result of a call', node);
      const fn = node.callee.name;
      const args = node.arguments.map((a) => convExpr(a, src));
      if (SOURCE_FNS.includes(fn) && args.length === 1 && args[0].kind !== 'fn') {
        return { kind: 'source', fn, arg: args[0] };
      }
      return { kind: 'call', fn, args };
    }
    case 'ArrowFunctionExpression': {
      const p = node.params;
      if (p.length !== 1 || p[0].type !== 'Identifier' || node.async || node.body.type === 'BlockStatement') {
        throw new Unsupported('functions other than  x => x.something()', node);
      }
      const body = convExpr(node.body, src);
      if (body.kind !== 'ident' || body.name !== p[0].name) {
        throw new Unsupported(`a function whose body is not a chain on its parameter (${p[0].name}.something())`, node);
      }
      return { kind: 'fn', param: p[0].name, chain: body.chain || [] };
    }
    case 'ObjectExpression':
      return { kind: 'obj', props: node.properties.map((p) => convProp(p, src)) };
    default:
      throw new Unsupported(friendly(node.type), node);
  }
}

/** One `key: value` of a { … }. Keys are kept as plain strings; quotes are the printer's business. */
function convProp(p, src) {
  if (p.type !== 'Property') throw new Unsupported(friendly(p.type), p);
  if (p.computed) throw new Unsupported('computed names inside { … }  ([name]: value)', p);
  if (p.kind !== 'init' || p.method) throw new Unsupported('functions defined inside { … }', p);
  let key;
  if (p.key.type === 'Identifier') key = p.key.name;
  else if (p.key.type === 'Literal' && (typeof p.key.value === 'string' || typeof p.key.value === 'number')) key = String(p.key.value);
  else throw new Unsupported('this kind of name inside { … }', p.key);
  return { key, value: convExpr(p.value, src) }; // shorthand { a } arrives as a: a
}

// ---------------------------------------------------------------------------
// Print (the canonical style, used only for statements that changed)
// ---------------------------------------------------------------------------

function quoteMini(text) {
  const canon = canonMini(text);
  if (/["\n]/.test(canon)) return `\`${canon.replace(/\\/g, '\\\\').replace(/`/g, '\\`').replace(/\$\{/g, '\\${')}\``;
  return `"${canon.replace(/\\/g, '\\\\')}"`;
}

function quotePlain(text) {
  return `'${String(text).replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\n/g, '\\n')}'`;
}

const printKey = (key) => (/^[A-Za-z_$][\w$]*$/.test(key) ? key : quotePlain(key));

const isSimple = (e) => !e.chain?.length && (e.kind === 'num' || e.kind === 'str' || e.kind === 'lit' || e.kind === 'ident' || e.kind === 'mini');

export function printExpr(e, ind = '') {
  let base;
  switch (e.kind) {
    case 'num': return String(e.text).trim() || '0';
    case 'str': return quotePlain(e.text);
    case 'lit': return FIXED_VALUES.includes(e.text) ? e.text : 'null';
    case 'fn': return `${e.param} => ${e.param}${(e.chain || []).map((m) => printMethod(m, ind)).join('')}`;
    case 'obj': {
      const props = e.props || [];
      if (!props.length) return '{}';
      const inline = `{ ${props.map((p) => `${printKey(p.key)}: ${printExpr(p.value, ind)}`).join(', ')} }`;
      if (!inline.includes('\n') && ind.length + inline.length <= 72) return inline;
      const inner = `${ind}  `;
      return `{\n${props.map((p) => `${inner}${printKey(p.key)}: ${printExpr(p.value, inner)}`).join(',\n')}\n${ind}}`;
    }
    case 'mini': base = quoteMini(e.text); break;
    case 'ident': base = e.name; break;
    case 'source': base = `${e.fn}(${printExpr(e.arg, ind)})`; break;
    case 'call': {
      const args = e.args || [];
      if (args.length < 2 || args.every(isSimple)) {
        base = `${e.fn}(${args.map((a) => printExpr(a, ind)).join(', ')})`;
      } else {
        const inner = `${ind}  `;
        base = `${e.fn}(\n${args.map((a) => inner + printExpr(a, inner)).join(',\n')}\n${ind})`;
      }
      break;
    }
    default: throw new Error(`cannot print ${e.kind}`);
  }
  const chain = e.chain || [];
  if (!chain.length) return base;
  const inline = base + chain.map((m) => printMethod(m, ind)).join('');
  if (!inline.includes('\n') && chain.length <= 2 && ind.length + inline.length <= 72) return inline;
  const inner = `${ind}  `;
  return base + chain.map((m) => `\n${inner}${printMethod(m, inner)}`).join('');
}

function printMethod(m, ind) {
  return `.${m.name}(${(m.args || []).map((a) => printExpr(a, ind)).join(', ')})`;
}

export function printStatement(st) {
  if (st.kind === 'tempo') return `${st.fn}(${String(st.value).trim() || '60'})`;
  return `${st.label ? `${st.label}: ` : ''}${printExpr(st.expr)}`;
}

/**
 * Statements back to text. A statement that still means what its original source
 * meant (`canon` unchanged) is written back verbatim, comments and all.
 */
export function printProgram(stmts, tail = '') {
  let out = '';
  stmts.forEach((st, idx) => {
    const now = printStatement(st);
    const text = st.src != null && st.canon === now ? st.src : now;
    let lead = st.lead ?? (idx === 0 ? '' : '\n');
    // `ord` is where the statement stood in the text it was parsed from. Standing
    // where it stood, after the statement it followed, its spacing is kept exactly
    // (even "a; b" on one line). Moved, or new, it gets a line of its own.
    const inPlace = st.ord != null && (idx === 0 ? st.ord === 0 : stmts[idx - 1].ord === st.ord - 1);
    if (!inPlace) {
      if (idx === 0) lead = lead.replace(/^[ \t]*\n/, '');
      else if (!/^[ \t]*\n/.test(lead)) lead = `\n${lead}`;
    }
    out += lead + text + (st.trail || '');
  });
  if (!stmts.length) return tail.replace(/^\s+/, '');
  return out + tail;
}
