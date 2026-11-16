import React, { useEffect, useRef, useState } from 'react';
import * as api from '../lib/api.js';

/**
 * The block view of the Strudel buffer — the same composition as the text editor,
 * drawn as Blockly blocks, kept in step both ways.
 *
 * The text is the source of truth (see lib/blocks/subset.js and sync.js): this
 * component only hosts a workspace and feeds the sync controller. It
 *
 *   - polls the editor's text and hands it to sync.textChanged(), which rebuilds
 *     the blocks when the text changed from outside. Polling, rather than a
 *     CodeMirror listener, because <strudel-editor> owns its CodeMirror and every
 *     way code gets into it (typing, setCode, undo) ends up in the same string;
 *   - lets the controller write block edits back through `setCode`;
 *   - shows the paused state when the text is outside the subset.
 *
 * Blockly, acorn and the block definitions are imported on first show, so a
 * session that stays in the text view never downloads them.
 */
export default function BlocksView({ visible, getCode, setCode, kit, onAudition, onEdited }) {
  const hostRef = useRef(null);
  const rt = useRef(null);         // { Blockly, ws, sync, defs, env } once loaded
  const started = useRef(false);
  const specs = useRef({});         // kit name -> spectrogram URL
  const latest = useRef({});        // always-current props for callbacks created once
  latest.current = { getCode, setCode, kit, onAudition, onEdited };

  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState('');
  const [status, setStatus] = useState({ paused: false, statements: 0 });

  // --- create the workspace the first time the view is shown -----------------
  useEffect(() => {
    if (!visible || started.current) return undefined;
    started.current = true;
    let cancelled = false;
    (async () => {
      const [core, en, defs, syncMod] = await Promise.all([
        import('blockly/core'),
        import('blockly/msg/en'),
        import('../lib/blocks/definitions.js'),
        import('../lib/blocks/sync.js'),
      ]);
      if (cancelled || !hostRef.current) return;
      const Blockly = core.Blocks ? core : core.default;
      Blockly.setLocale(en.default && !en.ADD_COMMENT ? en.default : en);

      const env = {
        kitNames: () => (latest.current.kit || []).map((k) => k.name),
        specFor: (name) => specs.current[name] || null,
        onAudition: (name) => latest.current.onAudition?.(name),
      };
      defs.defineBlocks(Blockly, env);
      const ws = Blockly.inject(hostRef.current, {
        toolbox: defs.makeToolbox(env),
        renderer: 'zelos',
        theme: defs.makeTheme(Blockly),
        media: '/vendor/blockly-media/',
        sounds: false,
        trashcan: false,
        zoom: { controls: false, wheel: false, pinch: true, startScale: 0.8 },
        move: { scrollbars: true, drag: true, wheel: true },
      });
      ws.registerToolboxCategoryCallback('SYNTHIS_KIT', () => defs.kitFlyout(env));
      const sync = syncMod.createBlocksSync({
        Blockly,
        workspace: ws,
        setCode: (text) => latest.current.setCode(text),
        getKitNames: env.kitNames,
        onStatus: (s) => setStatus((prev) => ({ ...prev, ...s })),
        onWrote: () => latest.current.onEdited?.(),
      });
      rt.current = { Blockly, ws, sync, defs, env, kitKey: env.kitNames().join(' ') };
      sync.textChanged(latest.current.getCode());
      setReady(true);
    })().catch((e) => {
      console.error('[BlocksView] failed to start:', e);
      setFailed(e?.message || String(e));
    });
    return () => { cancelled = true; };
  }, [visible]);

  useEffect(() => () => {
    try { rt.current?.sync.dispose(); rt.current?.ws.dispose(); } catch { /* ignore */ }
    rt.current = null;
  }, []);

  // --- follow the text -------------------------------------------------------
  useEffect(() => {
    if (!visible || !ready || !rt.current) return undefined;
    const { Blockly, ws, sync } = rt.current;
    Blockly.svgResize(ws);
    const read = () => sync.textChanged(latest.current.getCode());
    read();
    const id = window.setInterval(read, 300);
    return () => window.clearInterval(id);
  }, [visible, ready]);

  // --- follow the size of the pane ------------------------------------------
  useEffect(() => {
    if (!ready || !rt.current || !hostRef.current || typeof ResizeObserver === 'undefined') return undefined;
    const { Blockly, ws } = rt.current;
    const ro = new ResizeObserver(() => Blockly.svgResize(ws));
    ro.observe(hostRef.current);
    return () => ro.disconnect();
  }, [ready]);

  // --- follow the kit: names decide which words are sound blocks; pictures load late
  useEffect(() => {
    if (!ready || !rt.current) return undefined;
    const r = rt.current;
    const key = r.env.kitNames().join(' ');
    if (key !== r.kitKey) {
      r.kitKey = key;
      r.ws.updateToolbox(r.defs.makeToolbox(r.env));
      r.sync.kitChanged();
    }
    let live = true;
    for (const k of kit || []) {
      if (!k.soundId || specs.current[k.name]) continue;
      api.fetchSpectrogramUrl(k.soundId).then((url) => {
        if (!live || !url) return;
        specs.current[k.name] = url;
        rt.current?.sync.refreshSounds();
      }).catch(() => { /* a sound block without a picture is still a sound block */ });
    }
    return () => { live = false; };
  }, [kit, ready]);

  return (
    <div className="blocks-view" style={{ display: visible ? 'flex' : 'none' }}>
      <div className={status.paused ? 'blocks-status paused' : 'blocks-status'}>
        {failed ? (
          <span>Blocks could not load: {failed}</span>
        ) : !ready ? (
          <span className="muted">loading blocks…</span>
        ) : status.paused ? (
          <span>
            <b>Blocks paused</b> — line {status.line}: {status.kind === 'syntax' ? status.reason : `${status.reason} — not in blocks yet`}.{' '}
            <span className="muted">The text still plays. Fix or remove that line and the blocks come back.</span>
          </span>
        ) : (
          <span className="muted">
            In step with the text · {status.statements} {status.statements === 1 ? 'pattern' : 'patterns'}
            {status.loose ? ` · ${status.loose} loose ${status.loose === 1 ? 'block is' : 'blocks are'} not in the text` : ''}
          </span>
        )}
      </div>
      <div className="blocks-stage">
        <div ref={hostRef} className="blocks-host" />
        {status.paused && ready && <div className="blocks-veil" title="Blocks are paused while the text is outside what blocks can show" />}
      </div>
    </div>
  );
}
