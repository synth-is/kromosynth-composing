/**
 * The two-way link between the text editor and a Blockly workspace.
 *
 *   text  --parse-->  blocks      textChanged(code): whenever the editor's text is
 *                                 not the text we last wrote or read
 *   blocks --print-->  text       on any real change to the workspace
 *
 * The text is the source of truth, so the two directions are not symmetric:
 *
 *  - Blocks are REBUILT from the text every time the text changes from outside
 *    (typing, Insert starter, an AI edit, opening a composition). They are never
 *    patched, so they cannot drift from it.
 *  - When the text is outside the subset the link is PAUSED: the blocks keep
 *    showing the last text that parsed, edits to them are ignored, and
 *    onStatus({ paused:true, line, reason }) says why. The next text that parses
 *    resumes it. That is the whole "warning about breaking the two-way link".
 *  - A block edit writes text only if it changed what the program MEANS (its
 *    canonical form). Dragging a block around, or an edit that reprints to the
 *    same code, writes nothing — so comments and formatting are never touched
 *    for no reason.
 *
 * No Blockly import and no DOM here: `Blockly` and the workspace are passed in,
 * which is what lets test/blocks-headless.test.mjs drive the whole loop.
 */

import { parseProgram, printProgram, printStatement } from './subset.js';
import { programToBlocks, blocksToProgram } from './convert.js';

const sameList = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);

export function createBlocksSync({ Blockly, workspace, setCode, getKitNames, onStatus, onWrote, debounceMs = 120 }) {
  let lastText = null;      // the editor text the blocks currently correspond to
  let canon = [];           // canonical form of each statement in that text
  let tail = '';
  let paused = false;
  let loading = false;
  let timer = null;
  let disposed = false;

  const kitNames = () => new Set(getKitNames?.() || []);

  function refreshSounds() {
    for (const b of workspace.getAllBlocks(false)) b.refreshSpec?.();
  }

  function load(program) {
    const state = programToBlocks(program, { kitNames: kitNames() });
    loading = true;
    Blockly.Events.disable();
    try {
      workspace.clear();
      Blockly.serialization.workspaces.load(state, workspace, { recordUndo: false });
    } finally {
      Blockly.Events.enable();
      loading = false;
    }
    workspace.clearUndo?.();
    refreshSounds();
  }

  /** The editor's text is `code`. Rebuild the blocks if that is news. */
  function textChanged(code, { force = false } = {}) {
    if (disposed) return;
    const text = String(code ?? '');
    if (!force && text === lastText) return;
    lastText = text;
    const res = parseProgram(text);
    if (!res.ok) {
      paused = true;
      onStatus?.({ paused: true, kind: res.kind, line: res.line, reason: res.reason });
      return;
    }
    paused = false;
    canon = res.program.canon;
    tail = res.program.tail;
    load(res.program);
    onStatus?.({ paused: false, statements: res.program.stmts.length });
  }

  /** Blocks -> text, if the blocks now mean something else. Returns the text written, or null. */
  function flush() {
    clearTimeout(timer);
    timer = null;
    if (disposed || paused || loading) return null;
    const { stmts, loose } = blocksToProgram(Blockly.serialization.workspaces.save(workspace));
    const now = stmts.map(printStatement);
    onStatus?.({ paused: false, statements: stmts.length, loose });
    if (sameList(now, canon)) return null;
    const text = printProgram(stmts, tail);
    canon = now;
    if (text === lastText) return null;
    lastText = text;
    setCode(text);
    onWrote?.(text);
    return text;
  }

  function onChange(e) {
    if (loading || disposed || e.isUiEvent) return;
    clearTimeout(timer);
    const fire = () => {
      // Mid-drag the workspace is in a half-connected state; wait for the drop.
      if (workspace.isDragging?.()) { timer = setTimeout(fire, debounceMs); return; }
      flush();
    };
    timer = setTimeout(fire, debounceMs);
  }
  workspace.addChangeListener(onChange);

  return {
    textChanged,
    flush,
    refreshSounds,
    /** The kit changed: which atoms are sound blocks may have changed with it. */
    kitChanged() {
      if (paused || lastText == null) { refreshSounds(); return; }
      flush(); // don't lose a block edit that hasn't been written yet
      textChanged(lastText, { force: true });
    },
    isPaused: () => paused,
    dispose() { disposed = true; clearTimeout(timer); workspace.removeChangeListener(onChange); },
  };
}
