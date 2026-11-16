/**
 * How the blocks look: Blockly block definitions, the toolbox, and the theme.
 *
 * The names of the blocks and their inputs are the contract with convert.js — see
 * the table at the top of that file. Everything here is appearance and editing
 * behaviour. `Blockly` is passed in (not imported) so the same definitions run in
 * the browser and, headless, in the tests.
 *
 * Design choices worth knowing:
 *
 *  - LABELS ARE THE STRUDEL WORDS. A block says `s`, `stack`, `.fast` — the same
 *    words the text uses — with a plain-language tooltip. Switching views should
 *    teach the text, not hide it behind a second vocabulary.
 *  - OPEN DROPDOWNS. A dropdown offers a curated list but accepts any value, so a
 *    method this file has never heard of still round-trips (it just shows its own
 *    name). The subset is defined by shape (subset.js), not by these lists.
 *  - GROUPS GROW. Sequences and calls always keep one empty slot at the end, and
 *    close gaps when something is pulled out. No mutator dialogs.
 *  - A SOUND BLOCK KNOWS ITS SOUND. A kit sound carries its spectrogram, and
 *    clicking the picture plays it. `env` supplies both (see below).
 *
 * env = {
 *   kitNames():   string[]            current kit sample names
 *   specFor(name): string|null         spectrogram URL for a kit sound, if loaded
 *   onAudition(name): void             play a kit sound
 * }
 */

import { SOURCE_FNS, FIXED_VALUES } from './subset.js';

const COLOUR = {
  stmt: '#2f9e73',     // play / tempo
  source: '#1c8db5',   // s() note() n()
  call: '#3d6fd6',     // stack() cat() …
  method: '#8a63d2',   // .fast() .lpf() …
  value: '#56607a',    // numbers, names, strings
  obj: '#a8543a',      // { name: value } settings
  mini: '#b8761f',     // sequence / alternate / together
  sound: '#12755f',    // a kit sound
  word: '#7b5a2e',     // a word or note
  mod: '#b14f7a',      // *2  /2  (3,8) …
};

// Method names offered in the dropdown, by how many arguments they take. This is
// the "dozen or so people use most" starter list — add to it freely.
export const METHODS = {
  0: [['rev', 'play it backwards'], ['palindrome', 'forwards, then backwards'], ['degrade', 'drop some events at random'],
      ['brak', 'squash every other cycle into a breakbeat'], ['s', 'use the sound named by the pattern']],
  1: [['fast', 'speed up by'], ['slow', 'slow down by'], ['gain', 'volume'], ['lpf', 'low-pass filter (cut highs above)'],
      ['hpf', 'high-pass filter (cut lows below)'], ['room', 'reverb amount'], ['delay', 'echo amount'], ['pan', 'left (0) to right (1)'],
      ['speed', 'playback speed (negative = reversed)'], ['ply', 'repeat each event in place'], ['s', 'play with this sound'],
      ['n', 'sample number or scale step'], ['note', 'pitch'], ['clip', 'note length, in steps'], ['cut', 'cut group (stops the previous sound)'],
      ['jux', 'apply to the right channel only'], ['add', 'add to the values'], ['scale', 'snap to a scale'], ['bank', 'sample bank'],
      ['superimpose', 'layer a changed copy on top'], ['segment', 'sample a signal N times a cycle'], ['crush', 'bit-crush'], ['shape', 'distortion'],
      ['fp', 'set a Faust instrument\u2019s sliders: { name: value }'], ['rp', 'set several rack params: { \'device/param\': value }'],
      ['lfo', 'wobble a rack param: { rate, depth, shape }'], ['env', 'envelope on a rack param: { a, d, s, r }']],
  2: [['rp', 'set one rack param: \'device/param\', value'], ['every', 'every N cycles, do'], ['off', 'layer a shifted, changed copy'], ['range', 'scale a signal between'],
      ['euclid', 'N hits spread over M steps'], ['sometimesBy', 'with this probability, do'], ['when', 'when true, do']],
  3: [['echo', 'repeats, time, feedback'], ['euclidRot', 'hits, steps, shift']],
  4: [['adsr', 'attack, decay, sustain, release']],
};

const CALLS = [['stack', 'play together'], ['cat', 'one per cycle, in turn'], ['seq', 'all within one cycle'],
               ['fastcat', 'all within one cycle'], ['slowcat', 'one per cycle, in turn'], ['arrange', 'sections with lengths']];

const NAMES = [['silence', 'nothing'], ['rev', 'reverse (as a function)'], ['sine', 'smooth up-and-down signal'],
               ['saw', 'ramp signal'], ['square', 'on/off signal'], ['tri', 'triangle signal'], ['rand', 'random signal'],
               ['perlin', 'smooth random signal'], ['press', 'push events to the off-beat (as a function)']];

const MOD_OPS = [['× faster', '*'], ['÷ slower', '/'], ['! repeat', '!'], ['@ hold for', '@'], ['? maybe', '?']];

const BLANK = 'data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==';

export function defineBlocks(Blockly, env) {
  if (Blockly.Blocks.strudel_play) { Blockly.Blocks.strudel_play.env_ = env; return; }

  // A dropdown that offers `options()` but accepts any string.
  class OpenDropdown extends Blockly.FieldDropdown {
    doClassValidation_(v) { return typeof v === 'string' ? v : null; }
  }
  function openDropdown(options) {
    let self = null;
    const generator = () => {
      const opts = options().map(([value, label]) => [label, value]);
      const cur = self?.getValue?.();
      if (cur != null && cur !== '' && !opts.some((o) => o[1] === cur)) opts.push([String(cur), String(cur)]);
      return opts.length ? opts : [['—', '']];
    };
    self = new OpenDropdown(generator);
    return self;
  }
  const named = (pairs) => () => pairs.map(([name]) => [name, name]);
  const tipFor = (pairs, name, fallback) => {
    const hit = pairs.find(([n]) => n === name);
    return hit ? `${name} — ${hit[1]}` : fallback;
  };

  // Value inputs NAME0…NAMEn that keep exactly one empty slot at the end.
  function growing({ prefix, check, min = 1 }) {
    return {
      itemCount_: 2,
      saveExtraState() { return { itemCount: this.itemCount_ }; },
      loadExtraState(state) { this.itemCount_ = Math.max(min, state?.itemCount ?? 2); this.syncInputs_(); },
      syncInputs_() {
        let have = 0;
        while (this.getInput(prefix + have)) have++;
        for (let k = have; k < this.itemCount_; k++) this.appendValueInput(prefix + k).setCheck(check);
        for (let k = have - 1; k >= this.itemCount_; k--) this.removeInput(prefix + k);
      },
      onchange() {
        if (!this.workspace || this.isInFlyout || this.workspace.isDragging?.()) return;
        const filled = [];
        for (let k = 0; k < this.itemCount_; k++) {
          const t = this.getInputTargetBlock(prefix + k);
          if (t) filled.push(t);
        }
        const want = Math.max(min, filled.length + 1);
        const packed = filled.every((t, k) => this.getInputTargetBlock(prefix + k) === t);
        if (packed && want === this.itemCount_) return;
        if (!packed) {
          const outs = filled.map((t) => t.outputConnection);
          outs.forEach((c) => c.disconnect());
          this.itemCount_ = want;
          this.syncInputs_();
          outs.forEach((c, k) => this.getInput(prefix + k).connection.connect(c));
        } else {
          this.itemCount_ = want;
          this.syncInputs_();
        }
      },
    };
  }

  const EXPR = ['Expr', 'Mini'];

  // ---- statements ----------------------------------------------------------
  Blockly.Blocks.strudel_play = {
    env_: env,
    init() {
      this.appendValueInput('EXPR').setCheck(EXPR)
        .appendField(new Blockly.FieldDropdown([['play', 'play'], ['$: also play', '$'], ['_$: muted', '_$']]), 'MODE');
      this.appendStatementInput('METHODS').setCheck('Method');
      this.setPreviousStatement(true, 'Stmt');
      this.setNextStatement(true, 'Stmt');
      this.setColour(COLOUR.stmt);
      this.setTooltip('A pattern that plays. Only the LAST plain "play" sounds; use "$: also play" for patterns that play together. Stack changes underneath it.');
    },
  };
  Blockly.Blocks.strudel_tempo = {
    init() {
      this.appendDummyInput()
        .appendField(new Blockly.FieldDropdown([['setcpm', 'setcpm'], ['setcps', 'setcps']]), 'FN')
        .appendField(new Blockly.FieldTextInput('30'), 'VALUE');
      this.setPreviousStatement(true, 'Stmt');
      this.setNextStatement(true, 'Stmt');
      this.setColour(COLOUR.stmt);
      this.setTooltip('Tempo: cycles per minute (setcpm) or per second (setcps).');
    },
  };

  // ---- expressions ---------------------------------------------------------
  Blockly.Blocks.pat_source = {
    init() {
      this.appendValueInput('PAT').setCheck(EXPR).appendField(openDropdown(() => SOURCE_FNS.map((f) => [f, f])), 'FN');
      this.setOutput(true, 'Expr');
      this.setColour(COLOUR.source);
      this.setTooltip('s / sound: play sounds by name.  note: pitches.  n: sample numbers or scale steps.');
    },
  };
  Blockly.Blocks.pat_call = {
    ...growing({ prefix: 'ITEM', check: EXPR }),
    init() {
      this.appendDummyInput().appendField(openDropdown(named(CALLS)), 'FN');
      this.itemCount_ = 3;
      this.syncInputs_();
      this.setInputsInline(false);
      this.setOutput(true, 'Expr');
      this.setColour(COLOUR.call);
      this.setTooltip(() => tipFor(CALLS, this.getFieldValue('FN'), 'A function called on patterns.'));
    },
  };
  Blockly.Blocks.pat_ident = {
    init() {
      this.appendDummyInput().appendField(openDropdown(named(NAMES)), 'NAME');
      this.setOutput(true, 'Expr');
      this.setColour(COLOUR.value);
      this.setTooltip(() => tipFor(NAMES, this.getFieldValue('NAME'), 'A name.'));
    },
  };
  Blockly.Blocks.pat_chain = {
    init() {
      this.appendValueInput('SOURCE').setCheck(EXPR);
      this.appendStatementInput('METHODS').setCheck('Method').appendField('then');
      this.setOutput(true, 'Expr');
      this.setColour(COLOUR.method);
      this.setTooltip('A pattern with changes applied to it, in order.');
    },
  };
  Blockly.Blocks.arg_num = {
    init() {
      this.appendDummyInput().appendField(new Blockly.FieldTextInput('2', (v) => (/^[-+*/().\d\s]*$/.test(v) ? v : null)), 'NUM');
      this.setOutput(true, 'Expr');
      this.setColour(COLOUR.value);
      this.setTooltip('A number. Fractions like 1/8 are fine.');
    },
  };
  Blockly.Blocks.arg_str = {
    init() {
      this.appendDummyInput().appendField("'").appendField(new Blockly.FieldTextInput(''), 'TEXT').appendField("'");
      this.setOutput(true, 'Expr');
      this.setColour(COLOUR.value);
      this.setTooltip('Plain text (single quotes): a name, not a pattern.');
    },
  };
  Blockly.Blocks.arg_lit = {
    init() {
      this.appendDummyInput().appendField(new Blockly.FieldDropdown(FIXED_VALUES.map((v) => [v, v])), 'VALUE');
      this.setOutput(true, 'Expr');
      this.setColour(COLOUR.value);
      this.setTooltip('true = on, false = off, null = no value. Used for switches such as { sync: true }.');
    },
  };
  Blockly.Blocks.arg_fn = {
    init() {
      this.appendDummyInput().appendField(new Blockly.FieldTextInput('x', (v) => (/^[A-Za-z_$][\w$]*$/.test(v) ? v : null)), 'PARAM').appendField('⇒ do to it');
      this.appendStatementInput('METHODS').setCheck('Method');
      this.setOutput(true, 'Expr');
      this.setColour(COLOUR.method);
      this.setTooltip('A change to apply: written  x => x.fast(2)  in text. Stack the changes inside.');
    },
  };

  // ---- settings: { name: value, … } ----------------------------------------
  Blockly.Blocks.arg_obj = {
    init() {
      this.appendDummyInput().appendField('{ }');
      this.appendStatementInput('PROPS').setCheck('Prop');
      this.setOutput(true, 'Expr');
      this.setColour(COLOUR.obj);
      this.setTooltip('Named settings, written  { name: value, other: value }  in text. Stack one "name : value" block inside for each. Used by .fp() for a Faust instrument\u2019s sliders, and by .rp() .lfo() .env() for rack params.');
    },
  };
  Blockly.Blocks.obj_prop = {
    init() {
      this.appendValueInput('VALUE').setCheck(EXPR)
        .appendField(new Blockly.FieldTextInput('name', (v) => (String(v ?? '').length ? String(v) : null)), 'KEY')
        .appendField(':');
      this.setInputsInline(true);
      this.setPreviousStatement(true, 'Prop');
      this.setNextStatement(true, 'Prop');
      this.setColour(COLOUR.obj);
      this.setTooltip('One setting: its name, and the value to give it. The value can be a number, text, or a pattern like "<2 6 12>". A setting with no value plugged in is left out of the text.');
    },
  };

  // ---- methods -------------------------------------------------------------
  Blockly.Blocks.m_call = {
    argCount_: 1,
    saveExtraState() { return { argCount: this.argCount_ }; },
    loadExtraState(state) { this.argCount_ = Math.max(0, Math.min(4, state?.argCount ?? 1)); this.syncArgs_(); },
    syncArgs_() {
      let have = 0;
      while (this.getInput(`ARG${have}`)) have++;
      for (let k = have; k < this.argCount_; k++) this.appendValueInput(`ARG${k}`).setCheck(EXPR);
      for (let k = have - 1; k >= this.argCount_; k--) this.removeInput(`ARG${k}`);
    },
    init() {
      const block = this;
      this.appendDummyInput()
        .appendField('.')
        .appendField(openDropdown(() => (METHODS[block.argCount_] || []).map(([n]) => [n, n])), 'NAME');
      this.syncArgs_();
      this.setInputsInline(true);
      this.setPreviousStatement(true, 'Method');
      this.setNextStatement(true, 'Method');
      this.setColour(COLOUR.method);
      this.setTooltip(() => tipFor(METHODS[this.argCount_] || [], this.getFieldValue('NAME'), `.${this.getFieldValue('NAME')}()`));
    },
  };

  // ---- mini-notation -------------------------------------------------------
  const group = (label, tooltip) => ({
    ...growing({ prefix: 'ITEM', check: 'Mini' }),
    init() {
      this.appendDummyInput().appendField(label);
      this.itemCount_ = 2;
      this.syncInputs_();
      this.setInputsInline(true);
      this.setOutput(true, 'Mini');
      this.setColour(COLOUR.mini);
      this.setTooltip(tooltip);
    },
  });
  Blockly.Blocks.mini_seq = group('[ ]', 'A sequence: these share the time evenly, one after another.  "a b c"  or  "[a b]" inside another.');
  Blockly.Blocks.mini_alt = group('< >', 'Take turns: one of these per cycle.  "<a b c>"');
  Blockly.Blocks.mini_stack = group(' , ', 'Together: these play at the same time.  "a, b"');

  Blockly.Blocks.mini_sound = {
    init() {
      const block = this;
      const image = new Blockly.FieldImage(BLANK, 44, 22, 'spectrogram', () => block.env_().onAudition?.(block.getFieldValue('NAME')));
      this.appendDummyInput()
        .appendField(image, 'SPEC')
        .appendField(openDropdown(() => block.env_().kitNames().map((n) => [n, n])), 'NAME');
      this.setOutput(true, 'Mini');
      this.setColour(COLOUR.sound);
      this.setTooltip(() => `Kit sound "${this.getFieldValue('NAME')}". Click the picture to hear it.`);
    },
    env_() { return Blockly.Blocks.strudel_play.env_ || { kitNames: () => [], specFor: () => null }; },
    // The picture follows the name: called on change and whenever spectrograms load.
    refreshSpec() {
      const url = this.env_().specFor?.(this.getFieldValue('NAME')) || BLANK;
      const f = this.getField('SPEC');
      if (f && f.getValue() !== url) f.setValue(url);
    },
    onchange(e) {
      if (!this.workspace || this.isInFlyout) { if (this.isInFlyout) this.refreshSpec(); return; }
      if (!e || e.blockId === this.id || e.type === 'finished_loading') this.refreshSpec();
    },
  };
  Blockly.Blocks.mini_word = {
    init() {
      this.appendDummyInput().appendField(new Blockly.FieldTextInput('bd'), 'TEXT');
      this.setOutput(true, 'Mini');
      this.setColour(COLOUR.word);
      this.setTooltip('A word: a sound name (bd), a note (c3) or a number (0).');
    },
  };
  Blockly.Blocks.mini_rest = {
    init() {
      this.appendDummyInput().appendField('~');
      this.setOutput(true, 'Mini');
      this.setColour(COLOUR.value);
      this.setTooltip('A rest: one silent step.');
    },
  };
  Blockly.Blocks.mini_mod = {
    init() {
      this.appendValueInput('ITEM').setCheck('Mini');
      this.appendDummyInput()
        .appendField(new Blockly.FieldDropdown(MOD_OPS), 'OP')
        .appendField(new Blockly.FieldTextInput('2'), 'ARG');
      this.setInputsInline(true);
      this.setOutput(true, 'Mini');
      this.setColour(COLOUR.mod);
      this.setTooltip('×2 plays it twice as fast (a*2), ÷2 half as fast (a/2), !3 repeats it (a!3), @3 holds it for three steps (a@3), ? plays it only sometimes (a?).');
    },
  };
  Blockly.Blocks.mini_euclid = {
    init() {
      this.appendValueInput('ITEM').setCheck('Mini');
      this.appendDummyInput()
        .appendField('(')
        .appendField(new Blockly.FieldTextInput('3'), 'K').appendField('hits in')
        .appendField(new Blockly.FieldTextInput('8'), 'N').appendField('shift')
        .appendField(new Blockly.FieldTextInput(''), 'R').appendField(')');
      this.setInputsInline(true);
      this.setOutput(true, 'Mini');
      this.setColour(COLOUR.mod);
      this.setTooltip('Euclidean rhythm: spread the hits as evenly as possible over the steps.  a(3,8)');
    },
  };
  Blockly.Blocks.mini_raw = {
    init() {
      this.appendDummyInput().appendField('"').appendField(new Blockly.FieldTextInput(''), 'TEXT').appendField('"');
      this.setOutput(true, 'Mini');
      this.setColour(COLOUR.value);
      this.setTooltip('Pattern text the blocks don’t break down (polymeter { }, random choice |, …). Edit it as text here.');
    },
  };
}

// ---------------------------------------------------------------------------
// Toolbox
// ---------------------------------------------------------------------------

const seq = (...words) => ({
  type: 'mini_seq',
  extraState: { itemCount: words.length + 1 },
  inputs: Object.fromEntries(words.map((w, i) => [`ITEM${i}`, { block: typeof w === 'string' ? { type: 'mini_word', fields: { TEXT: w } } : w }])),
});
const num = (n) => ({ block: { type: 'arg_num', fields: { NUM: String(n) } } });
const prop = (key, value, next) => ({ type: 'obj_prop', fields: { KEY: key }, inputs: { VALUE: value }, ...(next ? { next: { block: next } } : {}) });
const obj = (first) => ({ block: { type: 'arg_obj', inputs: { PROPS: { block: first } } } });
const method = (name, ...args) => ({
  kind: 'block', type: 'm_call', fields: { NAME: name }, extraState: { argCount: args.length },
  inputs: Object.fromEntries(args.map((a, i) => [`ARG${i}`, a])),
});

export function makeToolbox(env) {
  const names = env?.kitNames?.() || [];
  const a = names[0] || 'bd';
  const b = names[1] || 'hh';
  const sound = (name) => (names.includes(name) ? { type: 'mini_sound', fields: { NAME: name } } : { type: 'mini_word', fields: { TEXT: name } });
  const src = (fn, pat) => ({ type: 'pat_source', fields: { FN: fn }, inputs: { PAT: { block: pat } } });
  return {
    kind: 'categoryToolbox',
    contents: [
      {
        kind: 'category', name: 'Play', colour: COLOUR.stmt,
        contents: [
          { kind: 'block', type: 'strudel_play', fields: { MODE: 'play' }, inputs: { EXPR: { block: src('s', seq(sound(a), sound(b))) } } },
          { kind: 'block', type: 'strudel_play', fields: { MODE: '$' }, inputs: { EXPR: { block: src('s', seq(sound(a))) } } },
          { kind: 'block', type: 'strudel_tempo', fields: { FN: 'setcpm', VALUE: '30' } },
          { kind: 'block', ...src('s', seq(sound(a), sound(b))) },
          { kind: 'block', ...src('note', seq('c3', 'e3', 'g3')) },
          { kind: 'block', ...src('n', seq('0', '2', '4')) },
        ],
      },
      { kind: 'category', name: 'Kit sounds', colour: COLOUR.sound, custom: 'SYNTHIS_KIT' },
      {
        kind: 'category', name: 'Rhythm', colour: COLOUR.mini,
        contents: [
          { kind: 'block', type: 'mini_seq', extraState: { itemCount: 2 } },
          { kind: 'block', type: 'mini_alt', extraState: { itemCount: 2 } },
          { kind: 'block', type: 'mini_stack', extraState: { itemCount: 2 } },
          { kind: 'block', type: 'mini_word', fields: { TEXT: 'bd' } },
          { kind: 'block', type: 'mini_rest' },
          { kind: 'block', type: 'mini_mod', fields: { OP: '*', ARG: '2' } },
          { kind: 'block', type: 'mini_mod', fields: { OP: '/', ARG: '2' } },
          { kind: 'block', type: 'mini_mod', fields: { OP: '?', ARG: '' } },
          { kind: 'block', type: 'mini_euclid', fields: { K: '3', N: '8', R: '' } },
          { kind: 'block', type: 'mini_raw', fields: { TEXT: '{bd sd, hh hh hh}' } },
        ],
      },
      {
        kind: 'category', name: 'Change', colour: COLOUR.method,
        contents: [
          method('fast', num(2)), method('slow', num(2)), method('gain', num(0.8)), method('lpf', num(800)),
          method('hpf', num(400)), method('room', num(0.4)), method('delay', num(0.5)), method('pan', num(0.25)),
          method('speed', num(-1)), method('ply', num(2)), method('rev'),
          method('s', { block: seq(sound(a)) }),
          method('jux', { block: { type: 'pat_ident', fields: { NAME: 'rev' } } }),
          method('every', num(4), { block: { type: 'arg_fn', fields: { PARAM: 'x' }, inputs: { METHODS: { block: { type: 'm_call', fields: { NAME: 'fast' }, extraState: { argCount: 1 }, inputs: { ARG0: num(2) } } } } } }),
          method('fp', obj(prop('name', num(0.5)))),
          method('lfo', obj(prop('rate', num(0.5), prop('depth', num(0.5))))),
          method('lpf', { block: { type: 'pat_chain', inputs: { SOURCE: { block: { type: 'pat_ident', fields: { NAME: 'sine' } } }, METHODS: { block: { type: 'm_call', fields: { NAME: 'range' }, extraState: { argCount: 2 }, inputs: { ARG0: num(200), ARG1: num(2000) } } } } } }),
        ],
      },
      {
        kind: 'category', name: 'Combine', colour: COLOUR.call,
        contents: [
          { kind: 'block', type: 'pat_call', fields: { FN: 'stack' }, extraState: { itemCount: 3 } },
          { kind: 'block', type: 'pat_call', fields: { FN: 'cat' }, extraState: { itemCount: 3 } },
          { kind: 'block', type: 'pat_chain' },
          { kind: 'block', type: 'arg_fn', fields: { PARAM: 'x' } },
          { kind: 'block', type: 'pat_ident', fields: { NAME: 'silence' } },
          { kind: 'block', type: 'pat_ident', fields: { NAME: 'sine' } },
          { kind: 'block', type: 'arg_num', fields: { NUM: '2' } },
          { kind: 'block', type: 'arg_str', fields: { TEXT: 'C:minor' } },
          { kind: 'block', type: 'arg_lit', fields: { VALUE: 'true' } },
          { kind: 'block', ...obj(prop('name', num(0.5))).block },
          { kind: 'block', ...prop('name', num(0.5)) },
        ],
      },
    ],
  };
}

/** The "Kit sounds" flyout: one sound block per kit entry. */
export function kitFlyout(env) {
  const names = env?.kitNames?.() || [];
  if (!names.length) {
    return [{ kind: 'label', text: 'Add sounds to the kit — they show up here as blocks.' }];
  }
  return names.map((name) => ({ kind: 'block', type: 'mini_sound', fields: { NAME: name } }));
}

export function makeTheme(Blockly) {
  // Registering a theme name twice throws; a hot reload of this module would.
  try {
    const existing = Blockly.registry.getObject(Blockly.registry.Type.THEME, 'synthis-dark', false);
    if (existing) return existing;
  } catch { /* not registered yet */ }
  return Blockly.Theme.defineTheme('synthis-dark', {
    name: 'synthis-dark',
    base: Blockly.Themes.Zelos || Blockly.Themes.Classic,
    componentStyles: {
      workspaceBackgroundColour: '#0f1117',
      toolboxBackgroundColour: '#171a22',
      toolboxForegroundColour: '#e6e8ee',
      flyoutBackgroundColour: '#1e222c',
      flyoutForegroundColour: '#c9cedb',
      flyoutOpacity: 0.97,
      scrollbarColour: '#3a4050',
      scrollbarOpacity: 0.6,
      insertionMarkerColour: '#ffffff',
      insertionMarkerOpacity: 0.3,
      cursorColour: '#6ee7b7',
    },
    fontStyle: { family: 'ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif', size: 11 },
  });
}
