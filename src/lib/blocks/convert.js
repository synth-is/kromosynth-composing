/**
 * The subset model (subset.js) <-> Blockly's saved workspace state.
 *
 * Both directions are plain functions over JSON, with no Blockly import: the
 * model goes in as `Blockly.serialization.workspaces.load()` input and comes back
 * out of `.save()` output. That keeps the mapping testable without a browser, and
 * keeps Blockly itself a detail of the view (definitions.js).
 *
 * BLOCK TYPES (definitions.js draws them; the names and inputs are fixed here)
 *
 *   statements   strudel_play    MODE, EXPR, METHODS     strudel_tempo  FN, VALUE
 *   expressions  pat_source      FN, PAT                 pat_call       FN, ITEMn
 *                pat_ident       NAME                    pat_chain      SOURCE, METHODS
 *                arg_num NUM     arg_str TEXT            arg_fn         PARAM, METHODS
 *                arg_obj         PROPS   (obj_prop KEY, VALUE stacked under PROPS)
 *                arg_lit         VALUE   (true / false / null)
 *   methods      m_call          NAME, ARGn  (stacked under METHODS)
 *   mini         mini_seq / mini_alt / mini_stack  ITEMn
 *                mini_sound NAME   mini_word TEXT   mini_rest   mini_raw TEXT
 *                mini_mod OP, ARG, ITEM            mini_euclid K, N, R, ITEM
 *
 * A mini block plugged straight into an expression input IS a "…" string — there
 * is no wrapper block for the quotes.
 *
 * A top-level statement block carries, in its `data`, what the text had that
 * blocks can't show: the comments around the statement, its original source and
 * the canonical form it parsed to. printProgram() uses those to write unchanged
 * statements back verbatim.
 */

import { tryParseMini, printMini, normalizeMini } from './mini.js';
import { SOUND_FNS } from './subset.js';

export const STATEMENT_TYPES = new Set(['strudel_play', 'strudel_tempo']);
const GROUP_TYPE = { seq: 'mini_seq', alt: 'mini_alt', stack: 'mini_stack' };
const GROUP_KIND = { mini_seq: 'seq', mini_alt: 'alt', mini_stack: 'stack' };

// ---------------------------------------------------------------------------
// model -> blocks
// ---------------------------------------------------------------------------

/**
 * @param program  from parseProgram()
 * @param ctx      { kitNames: Set<string> } — atoms naming a kit sound become sound blocks
 */
export function programToBlocks(program, ctx = {}) {
  const kitNames = ctx.kitNames || new Set();
  let top = null;
  let prev = null;
  for (const st of program.stmts) {
    const block = statementBlock(st, kitNames);
    if (!top) top = block; else prev.next = { block };
    prev = block;
  }
  if (top) { top.x = 24; top.y = 24; }
  return { blocks: { languageVersion: 0, blocks: top ? [top] : [] } };
}

function statementBlock(st, kitNames) {
  const data = JSON.stringify({ lead: st.lead ?? null, trail: st.trail || '', src: st.src ?? null, canon: st.canon ?? null, ord: st.ord ?? null });
  if (st.kind === 'tempo') {
    return { type: 'strudel_tempo', fields: { FN: st.fn, VALUE: st.value }, data };
  }
  const { chain, ...base } = st.expr;
  const inputs = { EXPR: { block: exprBlock(base, kitNames, false) } };
  if (chain?.length) inputs.METHODS = { block: methodBlocks(chain, kitNames) };
  return { type: 'strudel_play', fields: { MODE: st.label || 'play' }, inputs, data };
}

function methodBlocks(chain, kitNames) {
  let first = null;
  let prev = null;
  for (const m of chain) {
    const inputs = {};
    (m.args || []).forEach((a, i) => { inputs[`ARG${i}`] = { block: exprBlock(a, kitNames, SOUND_FNS.has(m.name)) }; });
    const block = { type: 'm_call', fields: { NAME: m.name }, extraState: { argCount: (m.args || []).length }, inputs };
    if (!first) first = block; else prev.next = { block };
    prev = block;
  }
  return first;
}

function propBlocks(props, kitNames) {
  let first = null;
  let prev = null;
  for (const p of props) {
    // { s: "kick" } names a sound, exactly as .s("kick") does.
    const block = { type: 'obj_prop', fields: { KEY: p.key }, inputs: { VALUE: { block: exprBlock(p.value, kitNames, SOUND_FNS.has(p.key)) } } };
    if (!first) first = block; else prev.next = { block };
    prev = block;
  }
  return first;
}

function exprBlock(e, kitNames, soundCtx) {
  const { chain, ...base } = e;
  let block;
  switch (base.kind) {
    case 'num': return { type: 'arg_num', fields: { NUM: base.text } };
    case 'str': return { type: 'arg_str', fields: { TEXT: base.text } };
    case 'lit': return { type: 'arg_lit', fields: { VALUE: base.text } };
    case 'fn': {
      block = { type: 'arg_fn', fields: { PARAM: base.param } };
      if (chain?.length) block.inputs = { METHODS: { block: methodBlocks(chain, kitNames) } };
      return block;
    }
    case 'obj': {
      block = { type: 'arg_obj' };
      if (base.props?.length) block.inputs = { PROPS: { block: propBlocks(base.props, kitNames) } };
      return block;
    }
    case 'mini': block = miniBlock(base.text, kitNames, soundCtx); break;
    case 'ident': block = { type: 'pat_ident', fields: { NAME: base.name } }; break;
    case 'source':
      block = { type: 'pat_source', fields: { FN: base.fn }, inputs: { PAT: { block: exprBlock(base.arg, kitNames, SOUND_FNS.has(base.fn)) } } };
      break;
    case 'call': {
      const inputs = {};
      base.args.forEach((a, i) => { inputs[`ITEM${i}`] = { block: exprBlock(a, kitNames, false) }; });
      // One spare, empty input: the block grows as you fill it (definitions.js).
      block = { type: 'pat_call', fields: { FN: base.fn }, extraState: { itemCount: base.args.length + 1 }, inputs };
      break;
    }
    default: throw new Error(`no block for ${base.kind}`);
  }
  if (!chain?.length) return block;
  return { type: 'pat_chain', inputs: { SOURCE: { block }, METHODS: { block: methodBlocks(chain, kitNames) } } };
}

/** A mini-notation string as blocks, or one "pattern text" block if we can't parse it. */
export function miniBlock(text, kitNames = new Set(), soundCtx = false) {
  const tree = tryParseMini(text);
  if (!tree) return { type: 'mini_raw', fields: { TEXT: String(text) } };
  return miniNodeBlock(tree, kitNames, soundCtx);
}

function miniNodeBlock(node, kitNames, soundCtx) {
  switch (node.t) {
    case 'seq':
    case 'alt':
    case 'stack': {
      const inputs = {};
      node.items.forEach((it, i) => { inputs[`ITEM${i}`] = { block: miniNodeBlock(it, kitNames, soundCtx) }; });
      return { type: GROUP_TYPE[node.t], extraState: { itemCount: node.items.length + 1 }, inputs };
    }
    case 'atom':
      return soundCtx && kitNames.has(node.text)
        ? { type: 'mini_sound', fields: { NAME: node.text } }
        : { type: 'mini_word', fields: { TEXT: node.text } };
    case 'rest':
      return { type: 'mini_rest' };
    case 'mod':
      return { type: 'mini_mod', fields: { OP: node.op, ARG: node.arg ?? '' }, inputs: { ITEM: { block: miniNodeBlock(node.item, kitNames, soundCtx) } } };
    case 'euclid':
      return {
        type: 'mini_euclid',
        fields: { K: node.args[0], N: node.args[1], R: node.args[2] ?? '' },
        inputs: { ITEM: { block: miniNodeBlock(node.item, kitNames, soundCtx) } },
      };
    default: throw new Error(`no block for mini ${node.t}`);
  }
}

// ---------------------------------------------------------------------------
// blocks -> model
// ---------------------------------------------------------------------------

const child = (block, name) => block?.inputs?.[name]?.block || block?.inputs?.[name]?.shadow || null;
const field = (block, name, dflt = '') => (block?.fields?.[name] ?? dflt);

function numbered(block, prefix) {
  const out = [];
  const keys = Object.keys(block.inputs || {})
    .filter((k) => k.startsWith(prefix) && /^\d+$/.test(k.slice(prefix.length)))
    .sort((a, b) => Number(a.slice(prefix.length)) - Number(b.slice(prefix.length)));
  for (const k of keys) { const b = child(block, k); if (b) out.push(b); }
  return out;
}

/**
 * @param state  from Blockly.serialization.workspaces.save()
 * @returns {{ stmts, loose:number }}  `loose` counts top-level blocks that are not
 *   part of a statement — scraps on the canvas, which are not in the text.
 */
export function blocksToProgram(state) {
  const tops = [...(state?.blocks?.blocks || [])].sort((a, b) => ((a.y ?? 0) - (b.y ?? 0)) || ((a.x ?? 0) - (b.x ?? 0)));
  const stmts = [];
  let loose = 0;
  for (const top of tops) {
    if (!STATEMENT_TYPES.has(top.type)) { loose++; continue; }
    for (let b = top; b; b = b.next?.block) stmts.push(statementFromBlock(b));
  }
  return { stmts, loose };
}

function statementFromBlock(b) {
  let meta = {};
  try { meta = b.data ? JSON.parse(b.data) : {}; } catch { meta = {}; }
  const carried = { lead: meta.lead ?? undefined, trail: meta.trail || '', src: meta.src ?? undefined, canon: meta.canon ?? undefined, ord: meta.ord ?? undefined };
  if (b.type === 'strudel_tempo') {
    return { kind: 'tempo', fn: field(b, 'FN', 'setcpm'), value: String(field(b, 'VALUE', '60')), ...carried };
  }
  const mode = field(b, 'MODE', 'play');
  const exprB = child(b, 'EXPR');
  const expr = exprB ? exprFromBlock(exprB) : { kind: 'ident', name: 'silence' };
  const chain = [...(expr.chain || []), ...methodsFrom(child(b, 'METHODS'))];
  const out = { ...expr };
  delete out.chain;
  if (chain.length) out.chain = chain;
  return { kind: 'play', label: mode === 'play' ? null : mode, expr: out, ...carried };
}

function methodsFrom(first) {
  const out = [];
  for (let b = first; b; b = b.next?.block) {
    if (b.type !== 'm_call') continue;
    out.push({ name: String(field(b, 'NAME', 'fast')), args: numbered(b, 'ARG').map(exprFromBlock) });
  }
  return out;
}

/** A setting with no value plugged in, or no name, is not in the text yet — like an empty slot. */
function propsFrom(first) {
  const out = [];
  for (let b = first; b; b = b.next?.block) {
    if (b.type !== 'obj_prop') continue;
    const key = String(field(b, 'KEY'));
    const v = child(b, 'VALUE');
    if (key && v) out.push({ key, value: exprFromBlock(v) });
  }
  return out;
}

function exprFromBlock(b) {
  if (b.type.startsWith('mini_')) {
    return b.type === 'mini_raw'
      ? { kind: 'mini', text: String(field(b, 'TEXT')) }
      : { kind: 'mini', text: printMini(normalizeMini(miniFromBlock(b))) };
  }
  switch (b.type) {
    case 'arg_num': return { kind: 'num', text: String(field(b, 'NUM', '0')) };
    case 'arg_str': return { kind: 'str', text: String(field(b, 'TEXT')) };
    case 'arg_lit': return { kind: 'lit', text: String(field(b, 'VALUE', 'true')) };
    case 'arg_obj': return { kind: 'obj', props: propsFrom(child(b, 'PROPS')) };
    case 'arg_fn': return { kind: 'fn', param: String(field(b, 'PARAM', 'x')) || 'x', chain: methodsFrom(child(b, 'METHODS')) };
    case 'pat_ident': return { kind: 'ident', name: String(field(b, 'NAME', 'silence')) };
    case 'pat_source': {
      const a = child(b, 'PAT');
      return { kind: 'source', fn: String(field(b, 'FN', 's')), arg: a ? exprFromBlock(a) : { kind: 'mini', text: '~' } };
    }
    case 'pat_call':
      return { kind: 'call', fn: String(field(b, 'FN', 'stack')), args: numbered(b, 'ITEM').map(exprFromBlock) };
    case 'pat_chain': {
      const srcB = child(b, 'SOURCE');
      const base = srcB ? exprFromBlock(srcB) : { kind: 'ident', name: 'silence' };
      if (['num', 'str', 'lit', 'fn', 'obj'].includes(base.kind)) return base; // nothing to chain onto
      const chain = [...(base.chain || []), ...methodsFrom(child(b, 'METHODS'))];
      const out = { ...base };
      delete out.chain;
      if (chain.length) out.chain = chain;
      return out;
    }
    default: throw new Error(`unknown block ${b.type}`);
  }
}

function miniFromBlock(b) {
  switch (b.type) {
    case 'mini_seq':
    case 'mini_alt':
    case 'mini_stack':
      return { t: GROUP_KIND[b.type], items: numbered(b, 'ITEM').map(miniFromBlock) };
    case 'mini_sound': return { t: 'atom', text: String(field(b, 'NAME')) };
    case 'mini_word': return { t: 'atom', text: String(field(b, 'TEXT')) };
    case 'mini_rest': return { t: 'rest' };
    case 'mini_mod': {
      const item = child(b, 'ITEM');
      return { t: 'mod', op: String(field(b, 'OP', '*')), arg: String(field(b, 'ARG')).trim() || null, item: item ? miniFromBlock(item) : { t: 'rest' } };
    }
    case 'mini_euclid': {
      const item = child(b, 'ITEM');
      const r = String(field(b, 'R')).trim();
      const args = [String(field(b, 'K', '3')).trim() || '3', String(field(b, 'N', '8')).trim() || '8'];
      if (r) args.push(r);
      return { t: 'euclid', item: item ? miniFromBlock(item) : { t: 'rest' }, args };
    }
    // A pattern-text block nested inside a group: its text is spliced in as a
    // sub-sequence when it parses, else kept as one word (it will re-pause nothing).
    case 'mini_raw': {
      const text = String(field(b, 'TEXT'));
      return tryParseMini(text) || { t: 'atom', text };
    }
    default: throw new Error(`unknown mini block ${b.type}`);
  }
}
