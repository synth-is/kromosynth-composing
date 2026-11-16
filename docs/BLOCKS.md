# Blocks — the Strudel buffer as Blockly blocks, both ways

The Strudel pad has three views of the one buffer: **Text**, **Blocks**, **Both**. Edit
either side and the other follows. The idea came from watching Scratch: a block view
makes the structure of a pattern visible, can suggest other angles on it, and is a way in
for people who do not read code yet.

## The rule

**The text is the source of truth. Blocks are a view of it.**

- Blocks are rebuilt from the text every time the text changes from outside (typing,
  Insert starter, an AI edit, opening a composition). They are never patched, so they
  cannot drift.
- A block edit writes text, and the text is what plays and what is saved. Nothing about
  blocks is stored in a composition.
- When the text uses something blocks cannot show, the link is **paused**, not broken:

  > Blocks paused — line 7: variables (const / let) — not in blocks yet. The text still
  > plays. Fix or remove that line and the blocks come back.

  The blocks dim and stop accepting edits. The next text that parses brings them back.

## What blocks can show

The subset is defined by **shape**, not by a list of function names. A method the app has
never heard of still round-trips; it just shows its own name.

| In text | As a block |
| --- | --- |
| `expr` / `$: expr` / `_$: expr` | play / also play / muted, with changes stacked under it |
| `setcpm(n)` / `setcps(n)` | tempo |
| `s("…")` `sound("…")` `note("…")` `n("…")` | a source holding the pattern |
| `stack(a, b)` `cat(a, b)` `anyFn(a, b)` | a call with one slot per pattern, growing as filled |
| `.fast(2)` `.lpf(800)` `.anything(…)` up to 4 arguments | a change block, stacked like Scratch |
| `x => x.fast(2)` | "x ⇒ do to it", with changes stacked inside |
| `{ cutoff: 800, 'fx/size': "<.2 .6>" }` | `{ }` settings, with one "name : value" block stacked inside per setting |
| `silence` `sine` `rev` … | a name |
| `2` `-1` `1/8` · `'text'` | a number · plain text |
| `"…"` or `` `…` `` | the mini-notation, as nested blocks (below) |

Mini-notation is where blocks help most, because it makes the rhythm's tree visible:

| In the string | As a block |
| --- | --- |
| `a b c` and `[a b]` | `[ ]` sequence |
| `<a b>` | `< >` take turns, one per cycle |
| `a, b` | `,` together |
| `a*2` `a/2` `a!3` `a@3` `a?` | faster, slower, repeat, hold, maybe |
| `a(3,8)` `a(3,8,2)` | euclidean rhythm |
| `~` | rest |
| a kit sound's name, where a sound is named | **a sound block**: spectrogram and name; click the picture to hear it |
| anything else (`c3`, `0`, `bd:3`) | a word |

A string outside that (polymeter `{ }`, random choice `|`, a comma inside `< >`) becomes
**one "pattern text" block**. That is a fallback for a single string and pauses nothing.

**Pauses the link**, each reported by name and line: variables, function definitions,
list arguments (`[1, 2]`), `await`, property access without a call, labels other than
`$:` and `_$:`, functions that are not `x => x.something()`, and syntax errors while you
type.

### Settings: `{ name: value }`

The app's own Faust and rack code passes named settings in curly braces:
`.fp({ cutMul: "<2 6 12>" })`, `.rp({ '1/Size': 0.6 })`, `.lfo({ rate: 0.5, shape: 'saw' })`.
In blocks that is a `{ }` block holding one "name : value" block per setting.

- A value is anything blocks can show: a number, plain text, a pattern, a name, a call,
  even another `{ }`.
- A name is kept without its quotes. When text is written, a name that needs quotes
  (`1/Size`, `wet mix`) gets them and a plain one (`cutoff`) does not.
- A setting with no value plugged in yet is left out of the text, like an empty slot.
- `{ s: "kick" }` names a sound, so a kit sound there is a sound block.
- Still pausing: spread (`{ ...more }`), computed names (`{ [name]: 1 }`) and functions
  defined inside the braces.

## What happens to my formatting and comments

Regenerating text from blocks is where block editors usually destroy a file. Here:

- Every statement remembers its **original source** and the **comments around it**.
- When blocks are turned into text, a statement whose **meaning did not change** is
  written back **verbatim**. Only the statement you actually edited is reprinted, in a
  plain canonical style (one change per line once there are more than two).
- An edit that reprints to the same code, or just dragging blocks around, writes nothing.
- Comments travel with the statement they sit above when you reorder blocks.

What is lost: formatting and comments **inside** the one statement you edit with blocks.

## Sounds and walks as blocks

- The toolbox has a **Kit sounds** category: one draggable block per kit sound.
- A sound block's dropdown lists the kit, so swapping a sound is one click.
- A walk (`docs/WALKS.md`) is `s("<name_w1 … name_wN>")`, so in blocks it is a take-turns
  group of sound blocks: the walk's spectrogram strip, inside the pattern.

## Playing

Play and Stop work the same in every view. With **hear block edits** on (the default),
a block edit re-runs the pattern if it is already playing, after a short pause. Each
re-run is a trajectory step, like any other evaluation.

## Where the code is

Everything under `src/lib/blocks/` except `definitions.js` is plain JavaScript with no
Blockly and no DOM, which is why it can be tested from Node.

| File | Role |
| --- | --- |
| `mini.js` | mini-notation parser and printer for the subset; `parse(print(tree))` is the same tree |
| `subset.js` | acorn parse of the buffer into the subset model, or `{ line, reason }`; canonical printer; verbatim preservation |
| `convert.js` | the model to and from Blockly's saved workspace JSON; fixes the block names and inputs |
| `definitions.js` | how blocks look and behave, the toolbox, the theme; `Blockly` is passed in |
| `sync.js` | the two-way controller: rebuild from text, write on change of meaning, pause |
| `components/BlocksView.jsx` | hosts the workspace; loads Blockly on first show; polls the editor text |
| `components/StrudelPad.jsx` | the Text / Blocks / Both switch |

Tests (`npm test`): `test/blocks.test.mjs` covers the pure layers, including byte-for-byte
round trips. `test/blocks-headless.test.mjs` runs the real Blockly headless (its Node build
brings jsdom) and drives the whole loop: load, edit, grow, pause, resume.

Blockly (Apache-2.0) and acorn load only when the block view is first opened: separate
chunks of about 230 KB gzipped in total. Its few media files are served from `node_modules` by the
`serve-blockly-media` plugin in `vite.config.js`, so the page does not call Google's host.

## Growing the subset

1. A new shape: teach `convBase` / `convExpr` in `subset.js`, the printer beside it, both
   directions in `convert.js`, and a block in `definitions.js`. Add the code to the
   `PROGRAMS` lists in both test files; the round-trip tests then cover it.
2. A new method name in the dropdown: one line in `METHODS` in `definitions.js`. Not needed
   for it to work, only for it to be offered.

Likely next shapes: `const name = pattern` with the name used later, list arguments
(`arrange([4, "…"], …)`), and `<a b, c>`.

## Known limits

- Long sequences get wide; blocks do not wrap.
- Loose blocks on the canvas are not in the text. The status line counts them, and they are
  gone the next time the text changes from outside.
- Strudel only. Csound has no block view.
- Not yet tried with children or teachers, which is the audience this is for.
