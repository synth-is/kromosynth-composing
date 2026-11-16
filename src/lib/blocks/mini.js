/**
 * Mini-notation, as a tree — the subset the block view can show.
 *
 * Mini-notation is where blocks help most: "bd*2 [sn cp]" has a tree structure
 * that the text hides and nested blocks make visible. This is a small parser and
 * printer for the part of it people use most:
 *
 *   a b c        sequence            [a b]      sub-sequence
 *   <a b>        one per cycle       a, b       together (at the root or in [ ])
 *   a*2  a/2     faster / slower     a!3  a@3   repeat / hold
 *   a?  a?0.3    sometimes           a(3,8,2)   euclidean rhythm
 *   ~            rest                a:3        (part of the word)
 *
 * Anything else (polymeter { }, random choice |, comma inside < >, …) throws
 * MiniError, and the caller shows that string as ONE "pattern text" block. That is
 * a fallback at the level of a single string — the text is kept verbatim, so the
 * two-way link holds; you just edit that string as text.
 *
 * Deliberately NOT Strudel's own parser (@strudel/mini's krill): its AST is richer
 * than we can print back faithfully, and a round trip must never change what a
 * pattern means. Here every node the parser can produce, the printer can print,
 * and parse(print(tree)) is the same tree (see test/blocks.test.mjs).
 *
 * Nodes:
 *   { t:'seq', items }  { t:'alt', items }  { t:'stack', items }
 *   { t:'atom', text }  { t:'rest' }
 *   { t:'mod', op:'*'|'/'|'!'|'@'|'?', arg: string|null, item }
 *   { t:'euclid', item, args:[k, n] | [k, n, rotation] }
 */

export class MiniError extends Error {}

const WORD_CHAR = /[A-Za-z0-9_.#:^-]/;
const NUM_CHAR = /[0-9.]/;

export function parseMini(source) {
  const s = String(source ?? '');
  let i = 0;
  const fail = (msg) => { throw new MiniError(`${msg} at ${i}`); };
  const ws = () => { while (i < s.length && /\s/.test(s[i])) i++; };

  // seq (',' seq)* up to `close` (or the end of the string when close is null).
  function body(close) {
    const parts = [seq(close)];
    while (s[i] === ',') { i++; parts.push(seq(close)); }
    if (close ? s[i] !== close : i < s.length) fail(close ? `expected ${close}` : `unexpected '${s[i]}'`);
    if (parts.length === 1) return parts[0];
    return { t: 'stack', items: parts.map(single) };
  }

  function seq(close) {
    const items = [];
    for (;;) {
      ws();
      if (i >= s.length || s[i] === ',' || s[i] === close) break;
      items.push(step());
    }
    if (!items.length) fail('nothing here');
    return { t: 'seq', items };
  }

  function step() {
    let node = primary();
    for (;;) {
      const c = s[i];
      if (c === '*' || c === '/' || c === '@') {
        i++;
        node = { t: 'mod', op: c, arg: operand(), item: node };
      } else if (c === '!' || c === '?') {
        i++;
        const start = i;
        while (i < s.length && NUM_CHAR.test(s[i])) i++;
        node = { t: 'mod', op: c, arg: i > start ? s.slice(start, i) : null, item: node };
      } else if (c === '(') {
        i++;
        const args = [];
        for (;;) {
          ws(); args.push(operand()); ws();
          if (s[i] === ',') { i++; continue; }
          break;
        }
        if (s[i] !== ')') fail('expected )');
        i++;
        if (args.length < 2 || args.length > 3) fail('a rhythm needs (hits, steps) or (hits, steps, shift)');
        node = { t: 'euclid', item: node, args };
      } else break;
    }
    return node;
  }

  // The value after * / @ or inside ( ): a number or word, or a bracketed group
  // (kept as its source text — "bd*<2 3>" is common and not worth a subtree).
  function operand() {
    const start = i;
    if (s[i] === '[' || s[i] === '<') { primary(); return s.slice(start, i); }
    while (i < s.length && WORD_CHAR.test(s[i])) i++;
    if (i === start) fail('expected a value');
    return s.slice(start, i);
  }

  function primary() {
    const c = s[i];
    if (c === '[') {
      i++;
      const b = body(']');
      i++;
      return single(b);
    }
    if (c === '<') {
      i++;
      const b = body('>');
      i++;
      // "<a b, c>" layers two alternations; it has no honest block shape yet.
      if (b.t === 'stack') fail('a comma inside < >');
      return { t: 'alt', items: b.items };
    }
    if (c === '~') { i++; return { t: 'rest' }; }
    const start = i;
    while (i < s.length && WORD_CHAR.test(s[i])) i++;
    if (i === start) fail(i < s.length ? `unexpected '${c}'` : 'unexpected end');
    return { t: 'atom', text: s.slice(start, i) };
  }

  ws();
  if (i >= s.length) return { t: 'seq', items: [] }; // the empty pattern ""
  return single(body(null));
}

// A sequence of one thing is that thing: "[a]" and "a" mean the same.
function single(node) {
  return node.t === 'seq' && node.items.length === 1 ? node.items[0] : node;
}

/**
 * Tidy a tree built from blocks so it prints canonically: empty groups become a
 * rest (an empty [ ] is not valid mini-notation), one-item sequences collapse.
 */
export function normalizeMini(node) {
  if (!node) return { t: 'rest' };
  switch (node.t) {
    case 'seq':
    case 'alt':
    case 'stack': {
      const items = (node.items || []).map(normalizeMini);
      if (!items.length) return { t: 'rest' };
      if (node.t === 'seq' && items.length === 1) return items[0];
      return { t: node.t, items };
    }
    case 'mod':
      return { ...node, arg: node.arg === '' ? null : node.arg ?? null, item: normalizeMini(node.item) };
    case 'euclid':
      return { ...node, item: normalizeMini(node.item), args: node.args.filter((a) => a !== '' && a != null) };
    case 'atom':
      return String(node.text ?? '').trim() ? { t: 'atom', text: String(node.text).trim() } : { t: 'rest' };
    default:
      return node;
  }
}

/** Print a tree as the content of a mini-notation string. */
export function printMini(node) {
  if (node.t === 'seq') return node.items.map(printStep).join(' ');
  if (node.t === 'stack') return node.items.map(printBare).join(', ');
  return printStep(node);
}

// Inside a stack, a sequence needs no brackets: "bd*2, hh*4".
function printBare(node) {
  return node.t === 'seq' ? node.items.map(printStep).join(' ') : printStep(node);
}

function printStep(node) {
  switch (node.t) {
    case 'atom': return node.text;
    case 'rest': return '~';
    case 'seq': return `[${node.items.map(printStep).join(' ')}]`;
    case 'alt': return `<${node.items.map(printStep).join(' ')}>`;
    case 'stack': return `[${node.items.map(printBare).join(', ')}]`;
    case 'mod': return `${printStep(node.item)}${node.op}${node.arg ?? ''}`;
    case 'euclid': return `${printStep(node.item)}(${node.args.join(',')})`;
    default: throw new MiniError(`cannot print ${node.t}`);
  }
}

/** Parse, or null when the string is outside the subset. */
export function tryParseMini(source) {
  try { return parseMini(source); } catch (e) {
    if (e instanceof MiniError) return null;
    throw e;
  }
}

/**
 * The canonical spelling of a mini-notation string: reprinted when we understand
 * it, verbatim when we don't. Two strings with the same canon mean the same.
 */
export function canonMini(source) {
  const tree = tryParseMini(source);
  return tree ? printMini(tree) : String(source ?? '');
}
