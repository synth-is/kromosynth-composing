import React, { useEffect, useRef, useState } from 'react';
import * as api from '../lib/api.js';
import {
  WALK_MODES, WALK_DEFAULTS, WALK_LIMITS, runWalk, randomSeed, describeWalk,
} from '../lib/walks.js';

/**
 * The walk block's editor: pick how to walk from a kit sound, see the path as a
 * strip of spectrograms, hear it, then pin it into the kit (and the code).
 *
 * Nothing here touches the kit until "Add to kit". Until then the path is a
 * proposal you can re-roll freely; after it, the sounds are pinned by id and the
 * code refers to them by name (see lib/walks.js on reproducibility).
 *
 * Opened two ways:
 *   - from a kit sound (`group` null): start a new walk from `seed`;
 *   - from an existing walk chip (`group` set): shows the pinned path. Re-rolling
 *     and adding again REPLACES that walk under the same names, so code that
 *     already plays it picks up the new sounds without an edit.
 */
export default function WalkPanel({
  seed,            // { id, label, name, previewUrl, duration, evoRunId } — the sound walked from
  group,           // { id, mode, targetLabel, rngSeed, sounds: [...] } | null
  targets,         // [{ name, id, label, previewUrl, duration, evoRunId }] — other kit sounds
  encoder,
  canInsert,       // does the active environment know how to write a walk?
  envLabel,
  auditionId, playingKey, playingStep,
  onAuditionSound, onPlaySequence,
  onCommit,        // ({ path, mode, targetLabel, rngSeed, layout, insert })
  onInsertExisting, // (layout) — re-insert the code for the pinned walk
  onClose,
}) {
  const [mode, setMode] = useState(group?.mode || WALK_DEFAULTS.mode);
  const [steps, setSteps] = useState(group?.sounds?.length || WALK_DEFAULTS.steps);
  const [jump, setJump] = useState(WALK_DEFAULTS.jump);
  const [targetName, setTargetName] = useState(targets[0]?.name || '');
  const [layout, setLayout] = useState('cycle');
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState('');
  const [error, setError] = useState('');
  // result: { path, rngSeed, mode, targetLabel } — a proposal, not yet in the kit.
  const [result, setResult] = useState(null);
  const runRef = useRef(0);

  // A different seed or walk means a different panel: drop the old proposal.
  useEffect(() => {
    runRef.current++;
    setResult(null); setError(''); setBusy(false); setProgress('');
    setMode(group?.mode || WALK_DEFAULTS.mode);
    setSteps(group?.sounds?.length || WALK_DEFAULTS.steps);
  }, [seed.id, group?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const modeInfo = WALK_MODES.find((m) => m.id === mode) || WALK_MODES[0];
  const target = mode === 'toward' ? targets.find((t) => t.name === targetName) || null : null;
  const shown = result?.path || group?.sounds || null;
  const pinned = !result && !!group; // showing what's already in the kit
  // A proposal is not the pinned walk, even when re-rolling one: its own key, so the
  // kit chip doesn't light up for sounds it doesn't hold.
  const seqKey = `walk:${pinned ? group.id : 'proposal'}`;

  const run = async (rngSeed) => {
    if (mode === 'toward' && !target) { setError('Add another sound to the kit to walk toward.'); return; }
    const mine = ++runRef.current;
    setBusy(true); setError(''); setProgress('');
    try {
      const out = await runWalk({
        mode, seed, target, steps, jump, rngSeed,
        fetchers: api.walkFetchers({ encoder }),
        onProgress: (t) => { if (mine === runRef.current) setProgress(t); },
      });
      if (mine !== runRef.current) return; // superseded by a later run
      if (out.path.length < 2) {
        setResult(null);
        setError({
          ancestors: 'This sound has no ancestors in the community tree — it is where its line starts.',
          descendants: 'Nothing has been bred from this sound yet, so there is nowhere to walk down to.',
          toward: 'Could not find a way toward that sound in this space.',
          drift: 'No similar sounds found in this space. Try another encoder in the search box.',
        }[mode]);
        return;
      }
      setResult({ path: out.path, rngSeed: out.rngSeed, mode, targetLabel: target?.name || target?.label || null });
    } catch (e) {
      if (mine !== runRef.current) return;
      const msg = e.message || 'unknown error';
      // Seen on real data: sounds newer than the last embedding backfill have no
      // vector, so nothing can be "near" them yet. Say that, not the raw JSON.
      if (/has no \S+ vector|no audio_features/i.test(msg)) {
        setError('This sound has not been placed in this timbre space yet (new sounds are added in batches), so nothing can be near it. Try an older sound, another encoder in the search box, or a lineage walk.');
      } else {
        setError(`Walk failed: ${msg.slice(0, 160)}`);
      }
    } finally {
      if (mine === runRef.current) { setBusy(false); setProgress(''); }
    }
  };

  const commit = (insert) => {
    if (!result) return;
    onCommit({ path: result.path, mode: result.mode, targetLabel: result.targetLabel, rngSeed: result.rngSeed, layout, insert });
    setResult(null); // the kit now holds it; the panel falls back to showing `group`
  };

  // Stored as typed; runWalk clamps. Clamping on every keystroke makes "12"
  // untypeable when the minimum is 2 (the "1" snaps to 2 first).
  const num = (setter) => (e) => setter(e.target.value);

  const summary = shown
    ? describeWalk({
        mode: result?.mode || group?.mode || mode,
        seedLabel: seed.name || seed.label,
        targetLabel: result?.targetLabel || group?.targetLabel,
        count: shown.length,
      })
    : null;

  return (
    <div className="settings-panel walk-panel">
      <div className="settings-title">
        Walk from <code>{seed.name || seed.label}</code>
        {pinned && <span className="muted"> — pinned in the kit</span>}
      </div>
      <div className="muted small" style={{ marginBottom: 8 }}>
        A walk is a path of sounds instead of one sound. It is resolved once and pinned, so your
        code plays the same sounds every time — re-roll when you want a different path.
      </div>

      <div className="walk-modes">
        {WALK_MODES.map((m) => (
          <button
            key={m.id}
            className={m.id === mode ? 'walk-mode active' : 'walk-mode'}
            title={m.explain}
            onClick={() => { setMode(m.id); setError(''); }}
          >
            {m.label}
          </button>
        ))}
      </div>
      <div className="muted small" style={{ margin: '6px 0 8px' }}>{modeInfo.explain}</div>

      <div className="settings-grid">
        <label className="field">Steps
          <input type="number" min={WALK_LIMITS.steps[0]} max={WALK_LIMITS.steps[1]} step="1"
            value={steps} onChange={num(setSteps)} />
        </label>
        {mode === 'drift' && (
          <label className="field" title="How far each step moves: 1 stays among the nearest neighbours, higher numbers take bigger jumps">Jump
            <input type="number" min={WALK_LIMITS.jump[0]} max={WALK_LIMITS.jump[1]} step="1"
              value={jump} onChange={num(setJump)} />
          </label>
        )}
        {mode === 'toward' && (
          <label className="field">Toward
            <select value={targetName} onChange={(e) => setTargetName(e.target.value)}>
              {targets.length === 0 && <option value="">(add another kit sound)</option>}
              {targets.map((t) => <option key={t.name} value={t.name}>{t.name}</option>)}
            </select>
          </label>
        )}
        <label className="field" title="How the inserted pattern plays the walk">Plays as
          <select value={layout} onChange={(e) => setLayout(e.target.value)}>
            <option value="cycle">one sound per cycle</option>
            <option value="bar">all in one cycle</option>
          </select>
        </label>
      </div>

      {shown && (
        <>
          <div className="walk-summary muted small">
            {summary}{result ? ' · not in the kit yet' : ''}
          </div>
          <div className="walk-strip">
            {shown.map((s, i) => (
              <WalkStep
                key={`${s.id}-${i}`}
                sound={s}
                index={i}
                isSeed={s.id === seed.id}
                playing={auditionId === s.id || (playingKey === seqKey && playingStep === i)}
                onAudition={() => onAuditionSound(s)}
              />
            ))}
          </div>
        </>
      )}

      {error && <div className="walk-error small">{error}</div>}

      <div className="settings-actions">
        <span className="muted small">{busy ? (progress || 'walking…') : ''}</span>
        <span className="spacer" />
        {shown && (
          <button className="btn tiny ghost" onClick={() => onPlaySequence(seqKey, shown)} title="Play the sounds one after another">
            {playingKey === seqKey ? '❚❚ Stop' : '▶ Hear it'}
          </button>
        )}
        <button className="btn tiny" disabled={busy} onClick={() => run(shown ? randomSeed() : undefined)}
          title={shown ? 'Resolve a different path with the same settings' : 'Resolve the path'}>
          {shown ? '↻ Re-roll' : 'Walk'}
        </button>
        {result && (
          <>
            <button className="btn tiny ghost" onClick={() => commit(false)}>{group ? 'Replace in kit' : 'Add to kit'}</button>
            <button className="btn tiny" disabled={!canInsert} onClick={() => commit(true)}
              title={canInsert ? 'Pin the sounds in the kit and write the pattern' : `No walk pattern for ${envLabel} yet — add to the kit and use the names`}>
              {group ? 'Replace + insert' : 'Add + insert'}
            </button>
          </>
        )}
        {pinned && (
          <button className="btn tiny" disabled={!canInsert} onClick={() => onInsertExisting(layout)}>Insert pattern</button>
        )}
        <button className="btn tiny ghost" onClick={onClose}>Done</button>
      </div>
    </div>
  );
}

/** One step of the path: spectrogram thumbnail, click to audition. */
function WalkStep({ sound, index, isSeed, playing, onAudition }) {
  const [spec, setSpec] = useState(sound.spec ?? undefined); // undefined = not fetched, null = none
  useEffect(() => {
    if (sound.spec) { setSpec(sound.spec); return undefined; }
    let live = true;
    api.fetchSpectrogramUrl(sound.id).then((u) => { if (live) setSpec(u); }).catch(() => { if (live) setSpec(null); });
    return () => { live = false; };
  }, [sound.id, sound.spec]);

  const sub = sound.descriptors || sound.soundType || sound.class || '';
  return (
    <button
      className={`walk-step${playing ? ' playing' : ''}${isSeed ? ' seed' : ''}`}
      onClick={onAudition}
      title={`${sound.name ? `${sound.name} · ` : ''}${sound.label || sound.id}${sub ? ` · ${sub}` : ''}\n${sound.id}`}
    >
      {spec
        ? <img className="walk-step-img" src={spec} alt="" loading="lazy" />
        : <span className={`walk-step-img ph${spec === undefined ? ' loading' : ''}`} />}
      <span className="walk-step-n">{playing ? '❚❚' : index + 1}{isSeed ? ' ●' : ''}</span>
    </button>
  );
}
