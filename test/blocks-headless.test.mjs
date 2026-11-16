// The real Blockly, headless (its node build brings jsdom): proves the block
// definitions accept what convert.js produces, and drives the whole two-way loop.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as BlocklyNs from 'blockly/core';
import { defineBlocks, makeToolbox, kitFlyout } from '../src/lib/blocks/definitions.js';
import { createBlocksSync } from '../src/lib/blocks/sync.js';
import { blocksToProgram } from '../src/lib/blocks/convert.js';
import { printProgram, parseProgram } from '../src/lib/blocks/subset.js';

const kit = ['kick', 'hat', 'kick_w1', 'kick_w2'];
const env = { kitNames: () => kit, specFor: (n) => `spec:${n}`, onAudition: () => {} };
// Node resolves blockly/core to its CommonJS build, which arrives as a default export.
const Blockly = BlocklyNs.Blocks ? BlocklyNs : BlocklyNs.default;
defineBlocks(Blockly, env);

const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));

function setup() {
  const workspace = new Blockly.Workspace();
  const editor = { text: '', writes: 0 };
  const statuses = [];
  const sync = createBlocksSync({
    Blockly, workspace,
    setCode: (t) => { editor.text = t; editor.writes++; },
    getKitNames: () => kit,
    onStatus: (s) => statuses.push(s),
    debounceMs: 5,
  });
  const type = (code) => { editor.text = code; sync.textChanged(code); };
  return { workspace, editor, statuses, sync, type };
}

const PROGRAMS = [
  's("kick hat kick hat")',
  '// hello\nsilence',
  'stack(\n  s("kick*2"),\n  s("hat hat")\n)',
  's("<kick_w1 kick_w2>").fast(2).lpf(800)',
  'setcpm(120/4)\n\n$: s("kick*2, hat*4")   // drums\n$: note("<c2 g2>").s("bass").lpf("<400 800>")\n',
  's("kick hat")\n  .jux(rev)\n  .every(4, x => x.fast(2).speed(-1))\n  .room(.4)',
  'n("0 2 4").scale(\'C:minor\').s("piano").lpf(sine.range(200, 2000).slow(4))',
  's("{kick hat, hat hat hat}").someUnknownMethod(1, "a b", \'c\', rev)',
  's("kick(3,8,2) hat? ~ kick:2!2 [hat hat]/2 kick@3")',
  'weirdFn(s("kick"), "hat*2", 3).gain(.5)',
  'note("c3 e3").s("bell").fp({ ratio: 2, cutMul: "<2 6 12>" })',
  "note(\"c3\").s(\"wclap-rack\").rack('/racks/x.tar.gz')\n  .rp({ 'a.b/Speed': 5, '1/Size': 0.6 })\n  .lfo({ c: 'a.b/Speed', rate: 0.25, shape: 'saw' })\n  .env({})",
  's("kick").x({ nested: { deep: x => x.fast(2) }, sig: sine.range(1, 2) })',
  's("kick").lfo({ rate: 0.25, sync: true, retrigger: false, c: null }).loop(true)',
];

test('headless: every block definition loads what the converter produces, and saves it back unchanged', () => {
  for (const code of PROGRAMS) {
    const { workspace, type, statuses } = setup();
    type(code);
    assert.equal(statuses.at(-1).paused, false, code);
    const back = blocksToProgram(Blockly.serialization.workspaces.save(workspace));
    assert.equal(printProgram(back.stmts, parseProgram(code).program.tail), code, 'real Blockly state must round-trip');
    workspace.dispose();
  }
});

test('headless: loading text writes nothing back', async () => {
  const { editor, type, sync } = setup();
  for (const code of PROGRAMS) { type(code); await tick(); sync.flush(); }
  assert.equal(editor.writes, 0);
});

test('headless: kit sounds are sound blocks with their picture; other words are word blocks', () => {
  const { workspace, type } = setup();
  type('s("kick snare").note("kick")');
  const sounds = workspace.getBlocksByType('mini_sound');
  assert.equal(sounds.length, 1);
  assert.equal(sounds[0].getFieldValue('NAME'), 'kick');
  assert.equal(sounds[0].getField('SPEC').getValue(), 'spec:kick');
  assert.deepEqual(workspace.getBlocksByType('mini_word').map((b) => b.getFieldValue('TEXT')).sort(), ['kick', 'snare']);
});

test('headless: editing a field rewrites only that statement', async () => {
  const { workspace, editor, type } = setup();
  type('// drums\ns("kick*2,   hat*4")  // keep my spacing\n\n// tune\nnote("c3 e3").s("kick")\n');
  const word = workspace.getBlocksByType('mini_word').find((b) => b.getFieldValue('TEXT') === 'c3');
  word.setFieldValue('g3', 'TEXT');
  await tick();
  assert.equal(editor.text, '// drums\ns("kick*2,   hat*4")  // keep my spacing\n\n// tune\nnote("g3 e3").s("kick")\n');
  assert.equal(editor.writes, 1);
});

test('headless: choosing a different kit sound in a sound block changes the text and the picture', async () => {
  const { workspace, editor, type } = setup();
  type('s("kick hat")');
  const [first] = workspace.getBlocksByType('mini_sound');
  first.setFieldValue('kick_w2', 'NAME');
  await tick();
  assert.equal(editor.text, 's("kick_w2 hat")');
  assert.equal(first.getField('SPEC').getValue(), 'spec:kick_w2');
});

test('headless: a sequence grows a slot when filled and closes the gap when emptied', async () => {
  const { workspace, editor, type } = setup();
  type('s("kick hat")');
  const seq = workspace.getBlocksByType('mini_seq')[0];
  assert.equal(seq.itemCount_, 3, 'two items and one spare slot');
  const extra = workspace.newBlock('mini_word');
  extra.setFieldValue('cp', 'TEXT');
  seq.getInput('ITEM2').connection.connect(extra.outputConnection);
  await tick();
  assert.equal(editor.text, 's("kick hat cp")');
  assert.equal(seq.itemCount_, 4, 'a new spare slot appeared');
  // pull the first one out
  seq.getInputTargetBlock('ITEM0').outputConnection.disconnect();
  await tick();
  assert.equal(seq.itemCount_, 3);
  assert.equal(seq.getInputTargetBlock('ITEM0').getFieldValue('NAME'), 'hat', 'the rest moved up');
  assert.equal(editor.text, 's("hat cp")');
});

test('headless: adding a method block appends to the chain; a new statement block adds a line', async () => {
  const { workspace, editor, type } = setup();
  type('s("kick")\n');
  const play = workspace.getBlocksByType('strudel_play')[0];
  const fast = Blockly.serialization.blocks.append({ type: 'm_call', fields: { NAME: 'fast' }, extraState: { argCount: 1 }, inputs: { ARG0: { block: { type: 'arg_num', fields: { NUM: '2' } } } } }, workspace);
  play.getInput('METHODS').connection.connect(fast.previousConnection);
  await tick();
  assert.equal(editor.text, 's("kick").fast(2)\n');
  const also = Blockly.serialization.blocks.append({ type: 'strudel_play', fields: { MODE: '$' }, inputs: { EXPR: { block: { type: 'pat_source', fields: { FN: 's' }, inputs: { PAT: { block: { type: 'mini_sound', fields: { NAME: 'hat' } } } } } } } }, workspace);
  play.nextConnection.connect(also.previousConnection);
  await tick();
  assert.equal(editor.text, 's("kick").fast(2)\n$: s("hat")\n');
});

test('headless: settings — edit a value, rename one, add one, and the text follows', async () => {
  const { workspace, editor, type } = setup();
  type('// bell\nnote("c3").s("bell").fp({ ratio: 2 })\n');
  const [first] = workspace.getBlocksByType('obj_prop');
  assert.equal(first.getFieldValue('KEY'), 'ratio');
  first.getInputTargetBlock('VALUE').setFieldValue('3', 'NUM');
  await tick();
  assert.equal(editor.text, '// bell\nnote("c3").s("bell").fp({ ratio: 3 })\n');
  first.setFieldValue('1/ratio', 'KEY');
  await tick();
  assert.equal(editor.text, "// bell\nnote(\"c3\").s(\"bell\").fp({ '1/ratio': 3 })\n");
  first.setFieldValue('', 'KEY');
  assert.equal(first.getFieldValue('KEY'), '1/ratio', 'a setting cannot lose its name');
  // a second setting: nothing is written until it has a value
  const second = workspace.newBlock('obj_prop');
  second.setFieldValue('gain', 'KEY');
  first.nextConnection.connect(second.previousConnection);
  await tick();
  assert.equal(editor.text, "// bell\nnote(\"c3\").s(\"bell\").fp({ '1/ratio': 3 })\n");
  const half = Blockly.serialization.blocks.append({ type: 'arg_num', fields: { NUM: '.5' } }, workspace);
  second.getInput('VALUE').connection.connect(half.outputConnection);
  await tick();
  assert.equal(editor.text, "// bell\nnote(\"c3\").s(\"bell\").fp({ '1/ratio': 3, gain: .5 })\n");
});

test('headless: a true / false block flips from its dropdown and refuses anything else', async () => {
  const { workspace, editor, type } = setup();
  type('s("kick").lfo({ sync: true })');
  const [lit] = workspace.getBlocksByType('arg_lit');
  lit.setFieldValue('false', 'VALUE');
  await tick();
  assert.equal(editor.text, 's("kick").lfo({ sync: false })');
  lit.setFieldValue('maybe', 'VALUE');
  assert.equal(lit.getFieldValue('VALUE'), 'false');
});

test('headless: text outside the subset pauses the link; fixing it resumes', async () => {
  const { workspace, editor, type, statuses, sync } = setup();
  type('s("kick")');
  type('s("kick")\nconst x = 1');
  assert.equal(sync.isPaused(), true);
  assert.deepEqual({ ...statuses.at(-1) }, { paused: true, kind: 'unsupported', line: 2, reason: 'variables (const / let)' });
  // the blocks still show the last good text, and editing them must not touch the editor
  const before = editor.text;
  workspace.getBlocksByType('mini_sound')[0].setFieldValue('hat', 'NAME');
  await tick();
  assert.equal(editor.text, before);
  assert.equal(editor.writes, 0);
  type('s("hat*2")');
  assert.equal(sync.isPaused(), false);
  assert.equal(workspace.getBlocksByType('mini_mod').length, 1);
});

test('headless: dragging blocks around (no change in meaning) writes nothing', async () => {
  const { workspace, editor, type } = setup();
  type('  s("kick")  ;  s("hat")  ');
  workspace.getBlocksByType('strudel_play')[0].moveBy(40, 60);
  workspace.newBlock('mini_rest'); // a loose scrap
  await tick();
  assert.equal(editor.writes, 0);
});

test('headless: the toolbox and the kit flyout only name blocks that exist', () => {
  const types = new Set();
  const walk = (o) => {
    if (!o || typeof o !== 'object') return;
    if (typeof o.type === 'string') types.add(o.type);
    for (const v of Object.values(o)) walk(v);
  };
  walk(makeToolbox(env));
  walk(kitFlyout(env));
  for (const t of types) assert.ok(Blockly.Blocks[t], `toolbox names an undefined block: ${t}`);
  // and each toolbox block can actually be created from its JSON
  const workspace = new Blockly.Workspace();
  const items = [...makeToolbox(env).contents.flatMap((c) => c.contents || []), ...kitFlyout(env)].filter((i) => i.kind === 'block');
  for (const item of items) {
    const { kind, ...json } = item;
    assert.doesNotThrow(() => Blockly.serialization.blocks.append(json, workspace), `cannot create ${json.type}`);
  }
  assert.ok(items.length > 30);
});
