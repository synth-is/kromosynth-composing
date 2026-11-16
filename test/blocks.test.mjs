import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseMini, printMini, tryParseMini, canonMini, normalizeMini } from '../src/lib/blocks/mini.js';
import { parseProgram, printProgram, printStatement } from '../src/lib/blocks/subset.js';
import { programToBlocks, blocksToProgram, miniBlock } from '../src/lib/blocks/convert.js';

// ---------------------------------------------------------------------------
// mini-notation
// ---------------------------------------------------------------------------

const MINI_OK = [
  'bd', 'bd hh sd hh', 'bd*2 [sn cp]', '<bd sn> hh', 'bd*2, hh*4', '[bd sd, hh hh hh]',
  'bd(3,8)', 'bd(3,8,2)', 'bd(<3 5>,8)', 'bd:3 sd:1', 'bd? sd?0.3', 'bd!3 sd', 'bd@3 sd',
  'bd*<2 3>', 'hh*[2 4]', '~ bd ~ sd', 'c3 e3 g3 b3', '<c3 [e3 g3]>*2', 'bd*2?', '[bd [sd [hh hh]]]',
  '<kick_w1 kick_w2 kick_w3 kick_w4>', '0 .. 3', 'bd _ _ sd', 'c#4 eb3 -1 0.25', '<[bd sd] [hh, cp]>',
];

test('mini: everything in the subset prints back to a string that parses to the same tree', () => {
  for (const src of MINI_OK) {
    const tree = parseMini(src);
    const printed = printMini(tree);
    assert.deepEqual(parseMini(printed), tree, `"${src}" -> "${printed}"`);
    assert.equal(printMini(parseMini(printed)), printed, `printing "${src}" is not stable`);
  }
});

test('mini: canonical strings are left exactly as written', () => {
  for (const src of ['bd hh sd hh', 'bd*2 [sn cp]', '<bd sn> hh', 'bd*2, hh*4', 'bd(3,8,2)', 'bd [sd, hh hh hh]', 'bd*2?', '~ bd ~ sd']) {
    assert.equal(canonMini(src), src);
  }
});

test('mini: spacing is normalised and one-item groups collapse, nothing else', () => {
  assert.equal(canonMini('  bd   hh  '), 'bd hh');
  assert.equal(canonMini('[bd]'), 'bd');
  assert.equal(canonMini('[bd hh]'), 'bd hh');
  assert.equal(canonMini('bd [hh]'), 'bd hh');
  assert.equal(canonMini('bd( 3 , 8 )'), 'bd(3,8)');
  assert.equal(canonMini('bd*2 ,hh*4'), 'bd*2, hh*4');
  assert.equal(canonMini('[bd sd, hh hh hh]'), 'bd sd, hh hh hh', 'brackets around the whole string add nothing');
});

test('mini: the tree has the shape blocks need', () => {
  assert.deepEqual(parseMini('bd*2 [sn cp]'), {
    t: 'seq',
    items: [
      { t: 'mod', op: '*', arg: '2', item: { t: 'atom', text: 'bd' } },
      { t: 'seq', items: [{ t: 'atom', text: 'sn' }, { t: 'atom', text: 'cp' }] },
    ],
  });
  assert.deepEqual(parseMini('<a b>'), { t: 'alt', items: [{ t: 'atom', text: 'a' }, { t: 'atom', text: 'b' }] });
  assert.deepEqual(parseMini('a, b c'), { t: 'stack', items: [{ t: 'atom', text: 'a' }, { t: 'seq', items: [{ t: 'atom', text: 'b' }, { t: 'atom', text: 'c' }] }] });
  assert.deepEqual(parseMini('a(3,8)'), { t: 'euclid', item: { t: 'atom', text: 'a' }, args: ['3', '8'] });
});

test('mini: what is outside the subset is refused, never half-understood', () => {
  for (const src of ['{bd sd, hh hh hh}', 'bd | sd', '<a b, c>', 'bd [sd', 'bd sd]', 'bd ! !', 'bd(3)', 'bd*', 'a "b"']) {
    assert.equal(tryParseMini(src), null, `"${src}" should be refused`);
    assert.equal(canonMini(src), src, 'and kept verbatim');
  }
});

test('mini: a tree built from half-finished blocks still prints something valid', () => {
  assert.equal(printMini(normalizeMini({ t: 'seq', items: [] })), '~');
  assert.equal(printMini(normalizeMini({ t: 'seq', items: [{ t: 'atom', text: 'bd' }, { t: 'alt', items: [] }] })), 'bd ~');
  assert.equal(printMini(normalizeMini({ t: 'mod', op: '*', arg: '2', item: null })), '~*2');
  assert.equal(printMini(normalizeMini({ t: 'atom', text: '  ' })), '~');
  assert.equal(printMini(normalizeMini({ t: 'mod', op: '?', arg: '', item: { t: 'atom', text: 'bd' } })), 'bd?');
});

// ---------------------------------------------------------------------------
// the Strudel subset
// ---------------------------------------------------------------------------

const roundTrip = (code, ctx) => {
  const res = parseProgram(code);
  assert.ok(res.ok, `should parse: ${res.reason} (line ${res.line})\n${code}`);
  const state = programToBlocks(res.program, ctx);
  const back = blocksToProgram(state);
  return { res, state, back, text: printProgram(back.stmts, res.program.tail) };
};

const PROGRAMS = [
  's("bd hh sd hh")',
  '// Synth.is composing — add sounds, then write a pattern\nsilence',
  'stack(\n  s("kick*2"),\n  s("hat hat")\n)',
  's("<kick_w1 kick_w2 kick_w3>").fast(2).lpf(800)',
  'note("c3 e3 g3").s("pad").clip(2)',
  'setcpm(120/4)\n\n$: s("bd*2, hh*4")   // drums\n$: note("<c2 g2>").s("bass").lpf("<400 800>")\n',
  's("bd sd")\n  .jux(rev)\n  .every(4, x => x.fast(2).speed(-1))\n  .room(.4)',
  '// Walk: 8-step timbre drift from kick.\n// < > steps through the 8 sounds one per cycle.\ns("<a_w1 a_w2>")\n\n// second\ns("a_w1 a_w2")',
  'n("0 2 4").scale(\'C:minor\').s("piano").lpf(sine.range(200, 2000).slow(4))',
  's(`bd*2,\n   hh*4`).bank("RolandTR909")',
  '  s("bd")  ;  s("hh")  ',
  '_$: s("bd")\n$: s("hh").gain(0.5)',
  's("{bd sd, hh hh hh}")',
  'cat("bd sd", "hh*4").s()',
  's("bd").off(1/8, x => x.speed(2)).echo(3, 1/8, .5)',
  'note("c3 e3").s("bell").fp({ ratio: 2 })',
  'note("c3").s("bell").fp({ cutMul: "<2 6 12>", gain: .5 })',
  "note(\"c3\").s(\"wclap-rack\").rack('/racks/synth-fx-rack.wclap-rack.tar.gz')\n  .rp({ 'studio.opendaw.commons.wet-chorus/Speed': 5, '1/Size': 0.6 })\n  .lfo({ c: 'studio.opendaw.commons.wet-chorus/Speed', rate: 0.25, depth: 0.8 }) // wobble",
  's("bd").env({\n  a: 0.05,   // attack\n  d: 0.4,\n}).set({})',
  's("bd").x({ "quoted": 1, 2: sine.range(1, 2), nested: { deep: x => x.fast(2) }, short })',
  's("bd").lfo({ rate: 0.25, sync: true, retrigger: false, c: null }).loop(true)',
  'stack(s("bd"), true, null)',
];

test('subset: an untouched program comes back byte for byte', () => {
  for (const code of PROGRAMS) assert.equal(roundTrip(code).text, code);
});

test('subset: the canonical print of every statement parses back to itself', () => {
  for (const code of PROGRAMS) {
    const { res } = roundTrip(code);
    for (const st of res.program.stmts) {
      const again = parseProgram(st.canon);
      assert.ok(again.ok, `canon does not parse: ${st.canon}`);
      assert.equal(again.program.stmts.length, 1);
      assert.equal(printStatement(again.program.stmts[0]), st.canon, 'canonical print is not stable');
    }
  }
});

test('subset: editing one statement leaves the others, and their comments, verbatim', () => {
  const code = '// tempo\nsetcpm(30)   // slow\n\n// drums — do not touch\ns("bd*2,   hh*4")  // odd spacing stays\n\n// melody\nnote("c3 e3").s("pad")\n';
  const { state, res } = roundTrip(code);
  // third statement: change the note pattern's first word
  const play = state.blocks.blocks[0].next.block.next.block;
  const noteSeq = play.inputs.EXPR.block.inputs.PAT.block;
  noteSeq.inputs.ITEM0.block.fields.TEXT = 'g3';
  const text = printProgram(blocksToProgram(state).stmts, res.program.tail);
  assert.equal(text, '// tempo\nsetcpm(30)   // slow\n\n// drums — do not touch\ns("bd*2,   hh*4")  // odd spacing stays\n\n// melody\nnote("g3 e3").s("pad")\n');
});

test('subset: a changed statement is reprinted in the canonical multi-line style', () => {
  const { state, res } = roundTrip('s("bd").fast(2).lpf(800).room(.3)');
  state.blocks.blocks[0].inputs.METHODS.block.inputs.ARG0.block.fields.NUM = '4';
  assert.equal(printProgram(blocksToProgram(state).stmts, res.program.tail), 's("bd")\n  .fast(4)\n  .lpf(800)\n  .room(.3)');
});

test('subset: new, moved and removed statement blocks produce sensible text', () => {
  const { state, res } = roundTrip('// one\ns("bd")\n// two\ns("hh")\n');
  const [a] = state.blocks.blocks;
  const b = a.next.block;
  // swap them
  const swapped = { blocks: { blocks: [{ ...b, x: 0, y: 0, next: { block: { ...a, next: undefined } } }] } };
  assert.equal(printProgram(blocksToProgram(swapped).stmts, res.program.tail), '// two\ns("hh")\n// one\ns("bd")\n');
  // remove the first
  assert.equal(printProgram(blocksToProgram({ blocks: { blocks: [{ ...b, x: 0, y: 0 }] } }).stmts, res.program.tail), '// two\ns("hh")\n');
  // add a brand-new block at the end
  const fresh = { type: 'strudel_play', fields: { MODE: '$' }, inputs: { EXPR: { block: { type: 'pat_source', fields: { FN: 's' }, inputs: { PAT: { block: miniBlock('cp*2') } } } } } };
  const added = { blocks: { blocks: [{ ...a, next: { block: { ...b, next: { block: fresh } } } }] } };
  assert.equal(printProgram(blocksToProgram(added).stmts, res.program.tail), '// one\ns("bd")\n// two\ns("hh")\n$: s("cp*2")\n');
});

test('subset: loose blocks are not part of the text', () => {
  const { state } = roundTrip('s("bd")');
  state.blocks.blocks.push({ type: 'mini_word', x: 300, y: 300, fields: { TEXT: 'scrap' } });
  const back = blocksToProgram(state);
  assert.equal(back.stmts.length, 1);
  assert.equal(back.loose, 1);
});

test('subset: kit sounds become sound blocks only where a sound is named', () => {
  const ctx = { kitNames: new Set(['kick', 'c3']) };
  const { state } = roundTrip('note("c3 e3").s("kick snare")', ctx);
  const play = state.blocks.blocks[0];
  const noteItems = play.inputs.EXPR.block.inputs.PAT.block.inputs;
  assert.equal(noteItems.ITEM0.block.type, 'mini_word', 'c3 in note() is a note, even if a kit sound has that name');
  const sItems = play.inputs.METHODS.block.inputs.ARG0.block.inputs;
  assert.equal(sItems.ITEM0.block.type, 'mini_sound');
  assert.equal(sItems.ITEM1.block.type, 'mini_word', 'snare is not in the kit');
});

test('subset: a mini string outside the subset is one text block, and does not pause anything', () => {
  const { state, text } = roundTrip('s("{bd sd, hh hh hh}").fast(2)');
  assert.equal(state.blocks.blocks[0].inputs.EXPR.block.inputs.PAT.block.type, 'mini_raw');
  assert.equal(text, 's("{bd sd, hh hh hh}").fast(2)');
});

test('subset: code outside it pauses with the line and a reason in plain words', () => {
  const cases = [
    ['s("bd")\nconst x = 3\ns("hh")', 2, /variables/],
    ['s("bd").fp({ ...more })', 1, /spread/],
    ['s("bd").fp({ [name]: 1 })', 1, /computed names inside/],
    ['s("bd").fp({ f() {} })', 1, /functions defined inside/],
    ['s("bd").fp({ a: 1 }.b())', 1, /method call on a number, plain string, true \/ false, function or \{/],
    ['({ a: 1 })', 1, /not a pattern/],
    ['true', 1, /not a pattern/],
    ['s("bd").x(true.fast(2))', 1, /method call on a number, plain string, true \/ false/],
    ['s("bd").x(/re/)', 1, /the value \/re\//],
    ['s("bd").x(10n)', 1, /the value 10n/],
    ['s("bd").arrange([1, 2])', 1, /lists/],
    ['s("bd")\n\nawait samples("github:x/y")', 3, /await/],
    ['s("bd").every(4, x => { return x })', 1, /functions other than/],
    ['s("bd").every(4, x => y.fast(2))', 1, /not a chain on its parameter/],
    ['d1: s("bd")', 1, /label "d1:"/],
    ['function f() {}', 1, /function definitions/],
    ['s("bd").foo', 1, /property access/],
    ['42', 1, /not a pattern/],
    ['s("bd").a(1,2,3,4,5)', 1, /more than 4 arguments/],
    ['s(`bd ${x}`)', 1, /\$\{ \}/],
  ];
  for (const [code, line, re] of cases) {
    const res = parseProgram(code);
    assert.equal(res.ok, false, `should pause: ${code}`);
    assert.equal(res.kind, 'unsupported');
    assert.equal(res.line, line, code);
    assert.match(res.reason, re, code);
  }
});

test('subset: { … } settings become a block with one stacked block per setting', () => {
  const ctx = { kitNames: new Set(['kick']) };
  const { state } = roundTrip('note("c3").fp({ cutMul: "<2 6>", \'1/Size\': .6, s: "kick" })', ctx);
  const objB = state.blocks.blocks[0].inputs.METHODS.block.inputs.ARG0.block;
  assert.equal(objB.type, 'arg_obj');
  const p0 = objB.inputs.PROPS.block;
  assert.equal(p0.type, 'obj_prop');
  assert.equal(p0.fields.KEY, 'cutMul');
  assert.equal(p0.inputs.VALUE.block.type, 'mini_alt');
  const p1 = p0.next.block;
  assert.equal(p1.fields.KEY, '1/Size', 'the key is held without its quotes');
  assert.equal(p1.inputs.VALUE.block.type, 'arg_num');
  assert.equal(p1.next.block.inputs.VALUE.block.type, 'mini_sound', '{ s: "kick" } names a sound, like .s("kick")');
});

test('subset: editing a setting reprints the statement; names that need quotes get them', () => {
  const { state, res } = roundTrip('s("bd").rp({ \'1/Size\': 0.6, depth: 1 })   // keep\n');
  const p0 = state.blocks.blocks[0].inputs.METHODS.block.inputs.ARG0.block.inputs.PROPS.block;
  p0.inputs.VALUE.block.fields.NUM = '0.9';
  p0.next.block.fields.KEY = 'wet mix';
  assert.equal(printProgram(blocksToProgram(state).stmts, res.program.tail), 's("bd").rp({ \'1/Size\': 0.9, \'wet mix\': 1 })   // keep\n');
});

test('subset: a setting with no value yet is left out; an empty { } prints as {}; long ones go one per line', () => {
  const { state, res } = roundTrip('s("bd").fp({ a: 1, b: 2 })');
  const objB = state.blocks.blocks[0].inputs.METHODS.block.inputs.ARG0.block;
  delete objB.inputs.PROPS.block.next.block.inputs.VALUE;
  assert.equal(printProgram(blocksToProgram(state).stmts, res.program.tail), 's("bd").fp({ a: 1 })');
  delete objB.inputs;
  assert.equal(printProgram(blocksToProgram(state).stmts, res.program.tail), 's("bd").fp({})');
  const long = parseProgram('s("bd").fp({ firstLongSettingName: "<200 400 800 1600>", secondLongSettingName: sine.range(200, 2000) })');
  assert.equal(long.program.canon[0], 's("bd")\n  .fp({\n    firstLongSettingName: "<200 400 800 1600>",\n    secondLongSettingName: sine.range(200, 2000)\n  })');
});

test('subset: true, false and null are a value block, and flipping one reprints the statement', () => {
  const { state, res } = roundTrip('s("bd").lfo({ sync:true })  // keep\n');
  const lit = state.blocks.blocks[0].inputs.METHODS.block.inputs.ARG0.block.inputs.PROPS.block.inputs.VALUE.block;
  assert.deepEqual(lit, { type: 'arg_lit', fields: { VALUE: 'true' } });
  lit.fields.VALUE = 'false';
  assert.equal(printProgram(blocksToProgram(state).stmts, res.program.tail), 's("bd").lfo({ sync: false })  // keep\n');
});

test('subset: a syntax error (you are mid-typing) pauses too, and says where', () => {
  const res = parseProgram('s("bd")\ns("hh"');
  assert.equal(res.ok, false);
  assert.equal(res.kind, 'syntax');
  assert.equal(res.line, 2);
  assert.ok(res.reason.length > 0);
});

test('subset: an empty buffer is zero statements, not an error', () => {
  const res = parseProgram('// nothing yet\n');
  assert.ok(res.ok);
  assert.equal(res.program.stmts.length, 0);
  assert.equal(printProgram([], res.program.tail), '// nothing yet\n');
});
