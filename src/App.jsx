import React, { useCallback, useEffect, useRef, useState } from 'react';
import StrudelPad from './components/StrudelPad.jsx';
import RackVizPanel from './components/RackVizPanel.jsx';
import WalkPanel from './components/WalkPanel.jsx';
import * as api from './lib/api.js';
import { getEvoRunId, isDefaultSettings, DEFAULT_RENDER } from './lib/render.js';
import { makeSnapshot, appendSnapshot, snapshotLabel } from './lib/trajectory.js';
import { isAbletonHost, buildStemsSelection, sendToLive } from './lib/ableton.js';
import { bytesToBase64 } from './lib/wav.js';
import { downloadWav, DEFAULT_BOUNCE } from './lib/offlineRender.js';
import { renderToWavUrl } from './lib/renderClient.js';
import { playAudition, playAuditionSequence, stopAudition } from './lib/audition.js';
import { walkNames, describeWalk } from './lib/walks.js';
import { prewarmBrowserRenderer, hasGpu } from './lib/browserRender.js';
import {
  loadRenderMode, saveRenderMode, resolveRenderMode,
  RENDER_MODE_OPTIONS, RENDER_MODE_HINTS,
} from './lib/renderMode.js';
import { getEnvironment, ENVIRONMENT_IDS } from './lib/environments.js';
import { conceptsByCategory, conceptNames, transforms as conceptTransforms, explainConcepts, hasConcepts } from './lib/concepts.js';
import * as llm from './lib/llm.js';
import {
  looksLikeFaustSound, addFaustInstrumentFromSound, removeFaustInstrument,
  serialiseFaustInstruments, restoreFaustInstruments,
} from './lib/faustInstruments.js';
import './lib/rackSounds.js'; // self-installs the wclap-rack sound + .rack() into the editor's Strudel

const ABLETON = isAbletonHost();

// LAZY on purpose. CsoundPad pulls in @csound/browser, which is 2.6 MB with the
// wasm inlined — a static import puts all of it in the main bundle for people who
// only ever open the Strudel tab. It loads the first time the Csound tab is
// selected (or a saved Csound composition is opened) and stays mounted after that,
// which is what the "both pads stay mounted" rule actually requires: never
// UNmount, not mount both up front.
const CsoundPad = React.lazy(() => import('./components/CsoundPad.jsx'));

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/** Group sounds into month buckets (newest first; undated last) for a navigable list. */
function groupByMonth(sounds) {
  const map = new Map();
  for (const s of sounds) {
    let key = 'undated';
    let label = 'Undated';
    if (s.createdAt) {
      const d = new Date(s.createdAt);
      if (!isNaN(d.getTime())) {
        key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
        label = `${MONTHS[d.getMonth()]} ${d.getFullYear()}`;
      }
    }
    if (!map.has(key)) map.set(key, { key, label, items: [] });
    map.get(key).items.push(s);
  }
  const groups = [...map.values()];
  groups.sort((a, b) => {
    if (a.key === 'undated') return 1;
    if (b.key === 'undated') return -1;
    return a.key < b.key ? 1 : a.key > b.key ? -1 : 0;
  });
  return groups;
}

/** Group by sound type/role (always present; the most navigable default for picking). */
function groupByType(sounds) {
  const map = new Map();
  for (const s of sounds) {
    const key = String(s.soundType || s.class || 'other').toLowerCase();
    const label = key.charAt(0).toUpperCase() + key.slice(1);
    if (!map.has(key)) map.set(key, { key, label, items: [] });
    map.get(key).items.push(s);
  }
  const groups = [...map.values()];
  groups.sort((a, b) => (b.items.length - a.items.length) || a.label.localeCompare(b.label));
  return groups;
}

function groupSounds(sounds, mode) {
  return mode === 'month' ? groupByMonth(sounds) : groupByType(sounds);
}

export default function App() {
  // Both pads stay MOUNTED and the inactive one is hidden by the tabs. StrudelPad's
  // web component is built once for the page's lifetime (see its header) and
  // CsoundPad guards its CodeMirror the same way, so unmounting on a tab switch
  // would leave a dead editor behind.
  const strudelPadRef = useRef(null);
  const csoundPadRef = useRef(null);
  // Code destined for a pad that hasn't mounted yet (the lazy Csound one). Applied
  // by that pad's onReady — otherwise opening a saved Csound composition would
  // setCode on a null ref and silently lose the buffer.
  const pendingCodesRef = useRef({});
  const replayAfterRenderRef = useRef(false);
  // Lets an AI (or other labelled) edit stamp the next trajectory snapshot; consumed by handleEval.
  const pendingLabelRef = useRef(null);
  // Set when code that names NEW kit entries was just inserted: play once the kit
  // state has committed, or the pad would register the previous kit's samples.
  const playAfterKitRef = useRef(false);
  // Opcodes the surprise action has already offered this session, so pressing it
  // repeatedly keeps moving instead of circling the same few.
  const surprisedWithRef = useRef([]);

  const [user, setUser] = useState(null);
  // Active live-coding environment. ONE per composition; tabs will switch this when
  // Csound/WebChucK land. Each environment keeps its own trajectory (below), so
  // scrubbing never drops one language's code into another's editor.
  const [environmentId, setEnvironmentId] = useState('strudel');
  const [source, setSource] = useState('public'); // 'public' | 'garden'
  const [sounds, setSounds] = useState([]);
  const [loadingSounds, setLoadingSounds] = useState(false);
  const [soundsError, setSoundsError] = useState('');
  const [query, setQuery] = useState('');
  const [groupMode, setGroupMode] = useState('month'); // 'month' | 'type' — dates decoded from ULIDs
  const [encoder, setEncoder] = useState('clap');
  const [searchResults, setSearchResults] = useState(null); // null = browse; array = semantic results
  const [searching, setSearching] = useState(false);
  const [searchDesc, setSearchDesc] = useState(''); // what the current results are for (header)
  // kit entry: { name, soundId, evoRunId, previewUrl, url, duration, label, settings, rendering }
  const [kit, setKit] = useState([]);
  // Faust instruments — a SEPARATE list from the kit, on purpose. A kit entry is a
  // rendered WAV at a URL and every kit consumer assumes it: getKitMap, the render
  // settings (duration/noteDelta/velocity bake pitch and length INTO a sample), the
  // Ableton stems export, makeSnapshot's field whitelist. None of that means
  // anything for a synth, where pitch is note(), level is .gain() and length is the
  // event — an instrument in `kit` would be silently dropped from every trajectory
  // snapshot, because trajectory.js copies sample fields only. Keeping the two apart
  // makes "instruments never reach getKitMap()" true by construction rather than by
  // a filter that eight call sites have to remember.
  const [instruments, setInstruments] = useState([]);
  const [addingInstrument, setAddingInstrument] = useState(null); // soundId currently compiling
  const [settingsFor, setSettingsFor] = useState(null);
  // The walk panel (lib/walks.js): { seedName } starts a walk from a kit sound,
  // { groupId } reopens one already pinned in the kit. null = closed.
  const [walkPanel, setWalkPanel] = useState(null);
  const [walkStep, setWalkStep] = useState(null); // which step of a walk is sounding
  const [auditionId, setAuditionId] = useState(null);
  const [status, setStatus] = useState('');

  const [trajectories, setTrajectories] = useState({}); // { [envId]: snapshot[] } — one timeline per environment
  const [scrubIndex, setScrubIndex] = useState(null);

  const [showLogin, setShowLogin] = useState(false);
  const [showSave, setShowSave] = useState(false);
  const [showOpen, setShowOpen] = useState(false);
  const [showBounce, setShowBounce] = useState(false);
  const [bouncing, setBouncing] = useState(false);
  const [bounceProgress, setBounceProgress] = useState(0);
  const [currentSequence, setCurrentSequence] = useState(null); // { id, title, description, visibility, tags }
  const [saveInitialTitle, setSaveInitialTitle] = useState('');
  const [pendingOpenId, setPendingOpenId] = useState(null); // ?seq=<id> deep link
  // Ready per environment. The ?seq deep link waits for both, since a saved
  // composition can carry a buffer for either.
  const [padsReady, setPadsReady] = useState({});
  const [csoundLoaded, setCsoundLoaded] = useState(false); // has the lazy pad been pulled in?
  const [showConcepts, setShowConcepts] = useState(false);
  const [selection, setSelection] = useState(null); // { from, to, text } | null (editor selection)
  const [explainItems, setExplainItems] = useState(null); // concept[] | null ("explain this")

  // Where on-demand renders run: 'auto' | 'client' | 'server' — see lib/renderMode.js.
  const [renderMode, setRenderMode] = useState(() => loadRenderMode());
  const [showRenderMode, setShowRenderMode] = useState(false);
  const effectiveRenderMode = resolveRenderMode(renderMode);

  // Load the render engine ahead of the first render when we'll be rendering here,
  // so the first kit render isn't also paying the module-load cost.
  useEffect(() => {
    if (effectiveRenderMode === 'client') prewarmBrowserRenderer();
  }, [effectiveRenderMode]);

  // Nothing should keep playing after the app goes away.
  useEffect(() => () => stopAudition(), []);

  // Ask-AI (bring-your-own-endpoint) state — see lib/llm.js.
  const [aiEndpoint, setAiEndpoint] = useState(() => llm.loadEndpoint());
  const [showAiSettings, setShowAiSettings] = useState(false);
  const [aiBusy, setAiBusy] = useState(false);
  const [aiStatus, setAiStatus] = useState(null); // { kind:'info'|'error', text } | null

  const env = getEnvironment(environmentId);

  // Reads like a ref, but resolves to whichever pad the active tab owns. Both pads
  // are mounted at once, so a single `ref` can't be moved between them — and this
  // keeps every `padRef.current?.x` call site below correct without threading the
  // environment through all of them.
  const padRef = {
    get current() { return environmentId === 'csound' ? csoundPadRef.current : strudelPadRef.current; },
  };
  const padReady = !!padsReady.strudel && (!csoundLoaded || !!padsReady.csound);
  const markPadReady = (id) => setPadsReady((p) => (p[id] ? p : { ...p, [id]: true }));
  const padRefFor = (id) => (id === 'csound' ? csoundPadRef : strudelPadRef);

  /** setCode now, or as soon as that pad exists. */
  const applyCode = (id, code) => {
    if (code == null) return;
    const ref = padRefFor(id);
    if (ref.current) ref.current.setCode(code);
    else pendingCodesRef.current[id] = code;
  };

  // Handlers bound to a specific pad. The environment check matters because the
  // hidden pad is still mounted: an eval or selection leaking from it would land in
  // the wrong environment's trajectory.
  const padEvents = (id) => ({
    onEval: (code) => { if (id === environmentId) handleEval(code); },
    onReady: () => {
      markPadReady(id);
      const pending = pendingCodesRef.current[id];
      if (pending != null) {
        pendingCodesRef.current[id] = undefined;
        padRefFor(id).current?.setCode(pending);
      }
    },
    onSelectionChange: (sel) => {
      if (id !== environmentId) return;
      setSelection(sel);
      if (!sel) setExplainItems(null);
    },
  });

  // ONE environment sounds at a time (docs/CSOUND_PLAN.md §6) — reconciling two
  // clocks and two graphs is explicitly out of scope for v1. `padRef` still
  // resolves to the OUTGOING pad here, which is exactly the one to stop.
  const switchEnvironment = (id) => {
    if (id === environmentId) return;
    try { padRef.current?.stop?.(); } catch { /* ignore */ }
    if (id === 'csound') setCsoundLoaded(true);
    setEnvironmentId(id);
    setSelection(null);
    setExplainItems(null);
    setScrubIndex(null);
  };

  // Timeline of the active environment. setTrajectory keeps the existing call
  // signature (value or updater) so nothing downstream had to change.
  const trajectory = trajectories[environmentId] || [];
  const setTrajectory = useCallback((updater) => {
    setTrajectories((prev) => {
      const current = prev[environmentId] || [];
      const next = typeof updater === 'function' ? updater(current) : updater;
      return { ...prev, [environmentId]: next };
    });
  }, [environmentId]);

  // `ms` because a failure you can't finish reading is barely better than none:
  // errors get longer than the 3s a confirmation needs.
  const flash = useCallback((msg, ms = 3000) => {
    setStatus(msg);
    window.clearTimeout(flash._t);
    flash._t = window.setTimeout(() => setStatus(''), ms);
  }, []);

  // On load: adopt an SSO token handed off from the main app (#token=…), else
  // restore any existing same-origin session. Also pick up a ?seq=<id> deep link.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      // Diagnostic for the Ableton resume handoff: did the token and ?seq survive?
      const hadToken = /[?&#]token=/.test(window.location.href);
      console.log('[resume] search:', window.location.search || '(none)',
        '| hash:', window.location.hash ? '(present)' : '(none)');
      const adopted = await api.adoptTokenFromHash();
      if (cancelled) return;
      const restored = adopted || api.restoreSession();
      console.log('[resume] signed in:', restored ? (restored.username || restored.email || 'yes') : 'no');
      setUser(restored);
      // The modal has no reachable console — surface a failed hand-off in the UI.
      if ((hadToken || api.sawHandoffToken?.()) && !restored) {
        flash(`Sign-in hand-off failed: ${api.getLastAdoptError?.() || 'unknown'}`);
      }
      try {
        // Keep ?seq in the URL so it stays shareable (composing.synth.is/?seq=<id>).
        const seq = new URLSearchParams(window.location.search).get('seq');
        if (seq) setPendingOpenId(seq);
      } catch { /* ignore */ }
    })();
    return () => { cancelled = true; };
  }, []);

  // Open a deep-linked composition once the editor is ready (setCode needs it).
  useEffect(() => {
    if (!padReady || !pendingOpenId) return;
    let cancelled = false;
    (async () => {
      try {
        const seq = await api.getSequence(pendingOpenId);
        if (!cancelled && seq) handleOpen(seq);
      } catch (e) {
        if (!cancelled) flash(`Couldn't open that composition: ${(e.message || '').slice(0, 80)}`);
      } finally {
        if (!cancelled) setPendingOpenId(null);
      }
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [padReady, pendingOpenId]);

  // After a kit sound is re-rendered, re-apply it to the live session (if playing)
  // so changed render settings are heard without a manual re-Play.
  useEffect(() => {
    if (!replayAfterRenderRef.current) return;
    replayAfterRenderRef.current = false;
    padRef.current?.reevaluate?.();
  }, [kit]);

  useEffect(() => {
    if (!playAfterKitRef.current) return;
    playAfterKitRef.current = false;
    padRef.current?.play();
  }, [kit]);

  useEffect(() => {
    let cancelled = false;
    async function load() {
      setLoadingSounds(true);
      setSoundsError('');
      try {
        const list = source === 'garden'
          ? await api.fetchGardenSounds(user.id)
          : await api.fetchPublicSounds({ orderBy: 'recent', limit: 200 });
        if (!cancelled) setSounds(list);
      } catch (err) {
        if (!cancelled) { setSounds([]); setSoundsError(err.message || 'Failed to load sounds'); }
      } finally {
        if (!cancelled) setLoadingSounds(false);
      }
    }
    if (source === 'garden' && !user) return;
    if (source === 'search') return; // results come from runSearch, not this loader
    load();
    return () => { cancelled = true; };
  }, [source, user]);

  const chooseSource = (next) => {
    if (next === 'garden' && !user) { setShowLogin(true); return; }
    setSource(next);
  };

  // --- kit ---
  const getKitMap = useCallback(
    () => Object.fromEntries(kit.filter((k) => k.url).map((k) => [k.name, k.url])),
    [kit]
  );

  // Duplicates are allowed on purpose: the same genome can be added again to get a
  // second Strudel key rendered at different settings.
  const addToKit = (sound) => {
    // One namespace: both kinds are referenced as s("name") in the same buffer.
    const taken = new Set([...kit.map((k) => k.name), ...instruments.map((i) => i.name)]);
    const name = api.uniqueSampleName(sound, taken);
    const entry = {
      name,
      soundId: sound.id,
      evoRunId: getEvoRunId(sound),
      previewUrl: sound.previewUrl || null,
      url: sound.previewUrl || null,
      duration: sound.duration ?? null,
      label: sound.label,
      settings: null,
      rendering: false,
    };
    setKit((prev) => [...prev, entry]);
    flash(`Added as ${env.sampleToken(name)}`);
    // Use the pre-rendered preview WAV when the sound has one (instant); only render
    // on demand when it doesn't. (Preview presence comes from audio_preview_url.)
    if (!entry.previewUrl) renderKitEntry(entry);
  };

  const removeFromKit = (name) => {
    setKit((prev) => prev.filter((k) => k.name !== name));
    if (settingsFor === name) setSettingsFor(null);
    if (walkPanel?.seedName === name) setWalkPanel(null);
  };

  // Changing settings reverts the key to the preview render until it's re-rendered
  // (rendering is a network call, triggered explicitly via the panel's Render button).
  const updateKitSettings = (name, patch) => {
    setKit((prev) => prev.map((k) => {
      if (k.name !== name) return k;
      const merged = { ...DEFAULT_RENDER, ...(k.settings || {}), ...patch };
      const settings = isDefaultSettings(merged) ? null : merged;
      // Default reverts to the preview URL if the sound has one; custom (or no preview)
      // clears it until an on-demand render (Render button / auto on add).
      const url = (!settings && k.previewUrl) ? k.previewUrl : null;
      return { ...k, settings, url, rendering: false };
    }));
  };

  const renderKitEntry = useCallback(async (entry) => {
    if (!entry) return;
    const s = entry.settings || {};
    setKit((prev) => prev.map((k) => (k.name === entry.name ? { ...k, rendering: true } : k)));
    try {
      const duration = s.duration ?? entry.duration ?? 2;
      const url = await renderToWavUrl(entry.soundId, entry.evoRunId, {
        duration,
        noteDelta: s.noteDelta ?? 0,
        velocity: s.velocity ?? 1,
      });
      setKit((prev) => prev.map((k) => (k.name === entry.name ? { ...k, url, rendering: false } : k)));
      replayAfterRenderRef.current = true; // re-apply to the live session if it's playing
      flash(`Rendered ${entry.name}`);
    } catch (e) {
      setKit((prev) => prev.map((k) => (k.name === entry.name ? { ...k, rendering: false } : k)));
      flash(`Render failed: ${(e.message || '').slice(0, 90)}`);
    }
  }, [flash]);

  const copyToken = async (name) => {
    const token = env.sampleToken(name);
    try { await navigator.clipboard.writeText(token); flash(`Copied ${token}`); }
    catch { flash(`Type: ${token}`); }
  };

  // --- walks: a path of sounds pinned into the kit as one block (lib/walks.js) ---
  // Kit entries that belong to a walk carry `walk: { id, step, of, mode, … }`. They
  // are ordinary kit entries to every other consumer (samples map, save, snapshots,
  // stems); only the chip row groups them.
  const walkGroups = (() => {
    const map = new Map();
    for (const k of kit) {
      if (!k.walk?.id) continue;
      if (!map.has(k.walk.id)) map.set(k.walk.id, { id: k.walk.id, ...k.walk, entries: [] });
      map.get(k.walk.id).entries.push(k);
    }
    return map;
  })();

  // A kit entry as the sound object the walk code and the audition path expect.
  // previewUrl stays the PERSISTABLE url; playUrl may be a blob from an on-demand
  // render, which must never be written back into a saved kit.
  const kitEntryAsSound = (k) => ({
    id: k.soundId, name: k.name, label: k.label || k.name,
    previewUrl: k.previewUrl ?? null, playUrl: k.url || null,
    duration: k.duration ?? null, evoRunId: k.evoRunId || null,
  });

  const openWalk = (next) => { setSettingsFor(null); setWalkPanel(next); };

  const playSequence = (key, soundsList) => {
    if (auditionId === key) { stopAudition(); setAuditionId(null); setWalkStep(null); return; }
    // Steps still waiting on a render have nothing to play; keep the indices of
    // the ones that do so the highlight follows the right thumbnail.
    const playable = soundsList
      .map((s, i) => ({ i, url: s.playUrl || s.url || s.previewUrl }))
      .filter((x) => x.url);
    if (!playable.length) { flash('Nothing to hear yet — these sounds have no preview until they are added and rendered'); return; }
    playAuditionSequence(playable.map((x) => x.url), {
      onStep: (n) => { setAuditionId(key); setWalkStep(playable[n].i); },
      onEnded: () => { setAuditionId(null); setWalkStep(null); },
    }).catch((e) => { setAuditionId(null); setWalkStep(null); flash(`Could not play: ${(e.message || '').slice(0, 120)}`); });
  };

  const isBlankBuffer = (code) => {
    const body = String(code || '').split('\n').filter((l) => l.trim() && !l.trim().startsWith('//')).join('\n').trim();
    return !body || body === 'silence';
  };

  // Write a walk's pattern into the editor: over the selection if there is one,
  // otherwise as a new last expression (which is the one that sounds).
  const insertWalkCode = (names, description, layout, { afterKit }) => {
    if (!env.walkSnippet) return false;
    const { comment, code } = env.walkSnippet({ names, description, layout });
    const pad = padRef.current;
    const sel = pad?.getSelection?.();
    if (sel) {
      setSelection(pad.replaceSelection(code) || null);
    } else {
      const cur = pad?.getCode?.() ?? '';
      const block = `${comment}\n${code}`;
      pad?.setCode(isBlankBuffer(cur) ? block : `${cur.trimEnd()}\n\n${block}`);
    }
    pendingLabelRef.current = `walk · ${description}`;
    if (afterKit) playAfterKitRef.current = true; // new names: wait for the kit to commit
    else pad?.play();
    return true;
  };

  // Pin a resolved path into the kit. With `replaceId` the walk keeps its names, so
  // code that already plays it picks up the re-rolled sounds without an edit.
  const commitWalk = ({ path, mode, targetLabel, rngSeed, layout, insert }, { seed, replaceId }) => {
    const old = replaceId ? kit.filter((k) => k.walk?.id === replaceId) : [];
    const oldNames = new Set(old.map((k) => k.name));
    const taken = new Set([
      ...kit.filter((k) => !oldNames.has(k.name)).map((k) => k.name),
      ...instruments.map((i) => i.name),
    ]);
    const names = walkNames(old[0]?.name || seed.name || api.slugifySampleName(seed.label), path.length, taken);
    const id = replaceId || `w${Date.now().toString(36)}`;
    // The name the walk started from, kept across re-rolls so the description
    // keeps saying "from kick" rather than "from kick_w1".
    const seedName = old[0]?.walk?.seedName || seed.name || seed.label;
    const description = describeWalk({ mode, seedLabel: seedName, targetLabel, count: path.length });
    const seedStep = Math.max(0, path.findIndex((s) => s.id === seed.id));
    const entries = path.map((s, i) => ({
      name: names[i],
      soundId: s.id,
      evoRunId: getEvoRunId(s),
      previewUrl: s.previewUrl || null,
      url: s.previewUrl || null,
      duration: s.duration ?? null,
      label: s.label || names[i],
      settings: null,
      rendering: false,
      walk: { id, step: i, of: path.length, mode, seedStep, seedName, targetLabel: targetLabel || null, rngSeed, description },
    }));
    setKit((prev) => {
      const at = prev.findIndex((k) => k.walk?.id === id);
      const rest = prev.filter((k) => k.walk?.id !== id);
      if (at < 0) return [...rest, ...entries];
      return [...rest.slice(0, at), ...entries, ...rest.slice(at)]; // keep the block where it was
    });
    setWalkPanel({ groupId: id });
    const inserted = insert && insertWalkCode(names, description, layout, { afterKit: true });
    flash(inserted ? `Walk pinned and inserted: ${description}` : `Walk pinned as ${names[0]} … ${names[names.length - 1]}`, 5000);
    // Sounds without a pre-rendered preview render on demand — one at a time, so a
    // 16-step walk doesn't put 16 renders on the shared render server at once.
    (async () => {
      for (const e of entries) if (!e.previewUrl) await renderKitEntry(e);
    })();
  };

  const removeWalk = (id) => {
    setKit((prev) => prev.filter((k) => k.walk?.id !== id));
    if (walkPanel?.groupId === id) setWalkPanel(null);
  };

  const copyWalk = async (group) => {
    const names = group.entries.map((k) => k.name);
    const text = env.walkSnippet ? env.walkSnippet({ names, description: group.description, layout: 'cycle' }).code : names.join(' ');
    try { await navigator.clipboard.writeText(text); flash(`Copied ${text.slice(0, 60)}${text.length > 60 ? '…' : ''}`); }
    catch { flash(`Type: ${text}`); }
  };

  // --- instruments (Faust) ---
  const addAsInstrument = async (sound) => {
    const taken = new Set([...kit.map((k) => k.name), ...instruments.map((i) => i.name)]);
    const name = api.uniqueSampleName(sound, taken);
    setAddingInstrument(sound.id);
    flash(`Compiling ${name}…`);
    try {
      const entry = await addFaustInstrumentFromSound(sound, { name });
      setInstruments((prev) => [...prev, entry]);
      // Everything worth warning about is only knowable HERE, after compiling and
      // probing — never from the sound entry. Faust prunes widgets that reach no
      // output, and level is a property of the rendered signal.
      const db = entry.level?.dbfs;
      const problems = [
        entry.voice?.gate === false ? 'drones (no gate)' : null,
        entry.voice?.freq === false ? 'ignores note() (no freq)' : null,
        Number.isFinite(db) && db < -45 ? `very quiet at ${db.toFixed(0)} dBFS` : null,
        entry.level?.peak > 1 ? 'clips — try .gain(.25)' : null,
      ].filter(Boolean);
      flash(
        problems.length
          ? `${env.sampleToken(entry.name)} added — ${problems.join(', ')}`
          : `Added as ${env.sampleToken(entry.name)}`,
        problems.length ? 9000 : 3000,
      );
    } catch (e) {
      // The common case is a CPPN+DSP sound, and faustSourceFromGenome already
      // says so in a sentence worth reading — don't clip it to nothing.
      flash(`Can't play as an instrument: ${(e.message || '').slice(0, 140)}`, 8000);
    } finally {
      setAddingInstrument(null);
    }
  };

  const removeInstrument = (name) => {
    removeFaustInstrument(name);
    setInstruments((prev) => prev.filter((i) => i.name !== name));
  };

  // --- audition (independent of Strudel; always the preview) ---
  // Played through Web Audio with short attack/release ramps rather than an <audio>
  // element, so stopping or switching sounds fades instead of cutting the waveform
  // dead mid-cycle (an audible click). See lib/audition.js.
  const audition = async (sound) => {
    if (auditionId === sound.id) { stopAudition(); setAuditionId(null); return; }

    const playUrl = async (url) => {
      // false means a later click superseded this one while it was still loading —
      // don't relabel the list, that sound isn't the one playing.
      if (await playAudition(url, { onEnded: () => setAuditionId(null) })) setAuditionId(sound.id);
    };
    const render = async () => {
      flash(`Rendering ${sound.label}…`);
      const url = await renderToWavUrl(sound.id, getEvoRunId(sound), { duration: sound.duration ?? 2, noteDelta: 0, velocity: 1 });
      return playUrl(url);
    };
    try {
      // Prefer the pre-rendered preview (instant); fall back to a render if it fails
      // or the sound has no preview.
      if (sound.previewUrl) await playUrl(sound.previewUrl).catch(() => render());
      else await render();
    } catch (e) {
      setAuditionId(null);
      // Long and slow on purpose: these messages carry the diagnosis (which key
      // was missing, which substrate) and 80 chars cut it off mid-sentence.
      flash(`Could not play: ${(e.message || '').slice(0, 300)}`, 12000);
    }
  };

  // --- trajectory ---
  const handleEval = useCallback((code) => {
    const label = pendingLabelRef.current || '';
    pendingLabelRef.current = null;
    setTrajectory((prev) => appendSnapshot(prev, makeSnapshot(code, kit, label)));
    setScrubIndex(null);
  }, [kit, setTrajectory]);

  const scrubTo = (idx) => {
    const snap = trajectory[idx];
    if (!snap) return;
    setScrubIndex(idx);
    padRef.current?.setCode(snap.code);
    // Blob URLs from a past session are gone; revert to preview (custom keys re-render on demand).
    setKit((snap.kit || []).map((k) => ({ ...k, settings: k.settings || null, url: k.previewUrl, rendering: false })));
  };

  const removeSnapshot = (idx) => {
    setTrajectory((prev) => prev.filter((_, i) => i !== idx));
    setScrubIndex((si) => {
      const newLen = trajectory.length - 1; // length before this removal
      if (newLen <= 0) return null;         // emptied → back to live
      if (si == null) return null;          // was live; new latest becomes current
      const n = idx < si ? si - 1 : si;     // shift left if a prior step was removed
      return Math.max(0, Math.min(n, newLen - 1));
    });
  };

  // --- save / open ---
  const requireAuth = () => { if (!user) { setShowLogin(true); return false; } return true; };

  // Don't persist ephemeral blob URLs or transient flags.
  const buildState = () => {
    const cleanKit = kit.map(({ url, rendering, ...rest }) => rest);
    return {
      environment: environmentId,
      code: padRef.current?.getCode() || '', // the active buffer, for older readers
      // Every environment's buffer, so working in one tab and saving doesn't
      // silently discard what's in the other.
      codes: {
        strudel: strudelPadRef.current?.getCode?.() ?? '',
        csound: csoundPadRef.current?.getCode?.() ?? pendingCodesRef.current.csound ?? '',
      },
      kit: cleanKit,
      // The emitted .dsp, not a genome reference — see lib/faustInstruments.js
      // under Persistence for why that is what makes a reopened composition
      // sound the same.
      instruments: serialiseFaustInstruments(),
      trajectories,
      trajectory, // the active environment's timeline, for older readers
    };
  };

  const handleSave = async (meta) => { // create a NEW composition (from the Save dialog)
    if (!requireAuth()) return;
    try {
      const saved = await api.createSequence({ ...meta, state: buildState() });
      setCurrentSequence({
        id: saved.id,
        title: saved.title || meta.title || 'Untitled composition',
        description: saved.description ?? meta.description ?? '',
        visibility: saved.visibility ?? meta.visibility ?? 'private',
        tags: saved.tags ?? meta.tags ?? [],
      });
      setShowSave(false);
      flash(`Saved "${saved.title || meta.title}"`);
    } catch (err) {
      flash(err.message?.slice(0, 120) || 'Save failed');
    }
  };

  // Update the current composition in place (stable id). The backend now persists
  // unit_state_json, so this is a true PATCH of metadata + content.
  const saveInPlace = async () => {
    if (!currentSequence) return;
    try {
      const updated = await api.updateSequence(currentSequence.id, {
        title: currentSequence.title,
        description: currentSequence.description || '',
        visibility: currentSequence.visibility || 'private',
        tags: currentSequence.tags || [],
        state: buildState(),
      });
      setCurrentSequence({
        id: updated.id || currentSequence.id,
        title: updated.title ?? currentSequence.title,
        description: updated.description ?? currentSequence.description ?? '',
        visibility: updated.visibility ?? currentSequence.visibility ?? 'private',
        tags: updated.tags ?? currentSequence.tags ?? [],
      });
      flash(`Saved "${updated.title || currentSequence.title}"`);
    } catch (err) {
      flash(err.message?.slice(0, 120) || 'Save failed');
    }
  };

  const onSavePrimary = () => {
    if (!requireAuth()) return;
    if (currentSequence) saveInPlace();
    else { setSaveInitialTitle(''); setShowSave(true); }
  };

  const onSaveAs = () => {
    if (!requireAuth()) return;
    setSaveInitialTitle(currentSequence ? `${currentSequence.title} copy` : '');
    setShowSave(true);
  };

  const changeVisibility = async (visibility) => {
    if (!currentSequence) return;
    try {
      const updated = await api.updateSequenceMeta(currentSequence.id, { visibility });
      setCurrentSequence((cs) => ({ ...cs, visibility: updated?.visibility ?? visibility }));
      flash(visibility === 'public'
        ? 'Now public — anyone with the link can open it'
        : 'Now private — only you can open it');
    } catch (e) {
      flash(`Couldn't change visibility: ${(e.message || '').slice(0, 90)}`);
    }
  };

  const copyShareLink = async () => {
    if (!currentSequence) return;
    const url = `${window.location.origin}/?seq=${currentSequence.id}`;
    try {
      await navigator.clipboard.writeText(url);
      flash(currentSequence.visibility === 'private'
        ? "Link copied — but it's private, so only you can open it"
        : 'Shareable link copied');
    } catch { flash('Copy failed'); }
  };

  const handleOpen = (seq) => {
    const st = seq.unitState || {};
    setKit((Array.isArray(st.kit) ? st.kit : []).map((k) => ({ ...k, url: k.previewUrl, rendering: false })));
    // Instruments are recompiled from their stored .dsp, so the composition sounds
    // the same as when it was saved. Deliberately NOT awaited: each one compiles,
    // and the buffer and kit should appear immediately. Always called, even with an
    // empty list — it clears the previous composition's instruments.
    setInstruments([]);
    restoreFaustInstruments(Array.isArray(st.instruments) ? st.instruments : [])
      .then(({ restored, failed }) => {
        setInstruments(restored);
        if (failed.length) flash(`Couldn't restore instrument${failed.length > 1 ? 's' : ''}: ${failed.join(', ')}`, 8000);
      })
      .catch((e) => flash(`Instruments failed to restore: ${(e.message || '').slice(0, 120)}`, 8000));
    const envFromState = st.environment || 'strudel';
    setEnvironmentId(envFromState);
    // Accept both shapes: the per-environment map, or a single legacy array.
    setTrajectories(
      st.trajectories && typeof st.trajectories === 'object' && !Array.isArray(st.trajectories)
        ? st.trajectories
        : { [envFromState]: Array.isArray(st.trajectory) ? st.trajectory : [] }
    );
    setScrubIndex(null);
    // Restore every environment's buffer; older saves only carry the active one.
    const codes = (st.codes && typeof st.codes === 'object') ? st.codes : { [envFromState]: st.code || '' };
    // Pull in the lazy Csound pad if this composition has anything for it.
    if (envFromState === 'csound' || codes.csound != null) setCsoundLoaded(true);
    applyCode('strudel', codes.strudel);
    applyCode('csound', codes.csound);
    // Only make it the "current" (in-place-savable) composition if the signed-in
    // user owns it; otherwise it's a starting point and Save creates their own copy.
    const owned = user && seq.userId === user.id;
    setCurrentSequence(owned ? {
      id: seq.id,
      title: seq.title || 'Untitled',
      description: seq.description || '',
      visibility: seq.visibility || 'private',
      tags: seq.tags || [],
    } : null);
    setShowOpen(false);
    flash(owned ? `Opened "${seq.title}"` : `Opened "${seq.title}" — Save will create your copy`);
  };

  // --- Ableton ---
  // Session + current composition, handed back to the extension so reopening the
  // modal doesn't force a fresh sign-in (Live's WebView data store is ephemeral).
  const abletonResume = () => ({ token: api.getToken?.() || null, seq: currentSequence?.id || null });

  /**
   * Close the modal WITHOUT importing anything, but still hand the session back.
   * Closing Live's modal window posts nothing, so a sign-in would otherwise be
   * lost on every open; this posts an empty selection carrying `resume`.
   */
  const closeToLive = () => {
    const ok = sendToLive({ version: 1, items: [] }, abletonResume());
    if (!ok) flash('Not running inside Live');
  };

  // Esc (and the modal being torn down) otherwise closes Live's dialog without the
  // page posting anything, losing the sign-in. Post the resume first so the next
  // open picks it up. Esc while one of our own dialogs is open should close THAT,
  // so only act when none is showing.
  const anyDialogOpen = showLogin || showSave || showOpen || showBounce || showConcepts;
  useEffect(() => {
    if (!ABLETON) return undefined;
    const postResume = () => {
      const r = abletonResume();
      if (r.token || r.seq) sendToLive({ version: 1, items: [] }, r);
    };
    const onKey = (e) => {
      if (e.key === 'Escape' && !anyDialogOpen) postResume();
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('pagehide', postResume);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('pagehide', postResume);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [anyDialogOpen, user, currentSequence]);

  const sendStems = () => {
    if (!kit.length) { flash('Add sounds to the kit first'); return; }
    const ok = sendToLive(buildStemsSelection(kit), abletonResume());
    if (!ok) flash('Not running inside Live — payload logged to console');
  };
  /**
   * Offline (non-realtime) bounce: render the evaluated pattern through an
   * OfflineAudioContext — faster than realtime, deterministic, cycle-accurate, and
   * it works inside Live's embedded WebView (no screen/tab capture involved).
   * target: 'download' | 'live'
   */
  const runBounce = async ({ from, to, sampleRate, target }) => {
    if (!env.renderOffline) { flash(`${env.label} can’t bounce offline yet`); return; }
    setBouncing(true);
    setBounceProgress(0);
    try {
      flash('Bouncing offline…');
      // The range means different things per environment (env.bounceUnits): cycles
      // for Strudel, seconds for Csound.
      const range = env.bounceUnits === 'seconds'
        ? { fromSeconds: from, toSeconds: to }
        : { fromCycle: from, toCycle: to };
      // Environments want different things: Strudel renders an evaluated PATTERN
      // (so it needs a Play first, and its renderOffline says so if there isn't
      // one), Csound renders the CODE. Hand over both and let each check its own
      // input — a guard here could only be wrong for one of them.
      const { wav, durationSecs, skipped, total } = await env.renderOffline({
        pattern: padRef.current?.getPattern?.() ?? null,
        cps: padRef.current?.getCps?.() ?? null,
        code: padRef.current?.getCode?.() ?? '',
        ...range,
        sampleRate,
        kitMap: getKitMap(),
        onProgress: setBounceProgress,
      });
      const secs = durationSecs.toFixed(1);
      const warn = skipped ? ` ⚠ ${skipped}/${total} events skipped — see console` : '';
      const base = (currentSequence?.title || 'composition').replace(/[^\w.-]+/g, '-').toLowerCase();
      if (target === 'live') {
        // Long bounces shouldn't ride as a base64 string in the message payload;
        // see docs/ABLETON_BRIDGE.md for the file/URL hand-off that lifts this.
        if (wav.length > 40 * 1024 * 1024) {
          flash(`Bounce is ${(wav.length / 1048576) | 0} MB — too big to send inline. Download it and drag it into Live.`);
          downloadWav(wav, `${base}-${from}-${to}.wav`);
          return;
        }
        const ok = sendToLive({
          version: 1,
          items: [{
            soundId: 'composition',
            name: currentSequence?.title || 'Composition',
            duration: durationSecs,
            wavBase64: bytesToBase64(wav),
          }],
        }, abletonResume());
        flash(ok ? `Sent ${secs}s bounce to Live${warn}` : 'Not in Live — bounce logged to console');
      } else {
        downloadWav(wav, `${base}-${from}-${to}.wav`);
        flash(`Bounced ${secs}s — downloaded${warn}`);
      }
    } catch (e) {
      // Full text to the console — the toast is clipped, and a bounce failure is
      // usually a Csound message worth reading in full.
      console.error('[bounce] failed:', e);
      flash(`Bounce failed: ${(e.message || '').slice(0, 200)}`, 12000);
    } finally {
      setBouncing(false);
      setBounceProgress(0);
    }
  };

  const renderAll = () => {
    kit.forEach((k) => { if (!k.url && !k.rendering) renderKitEntry(k); });
  };
  const insertStarter = () => {
    padRef.current?.setCode(env.makeStarter(kit));
    renderAll();
    flash('Inserted a starter pattern');
  };
  const surpriseMe = () => {
    padRef.current?.setCode(env.makeRandom(kit));
    renderAll();
    flash('Surprise!');
  };
  const copyPattern = async (text) => {
    try { await navigator.clipboard.writeText(text); flash('Copied — paste into the editor'); }
    catch { flash('Copy failed'); }
  };

  // Learning surfaces (concept palette + select-and-transform + explain), all
  // backed by lib/concepts.js.
  const applyTransform = (concept) => {
    if (!selection || !concept.apply) return;
    const next = padRef.current?.replaceSelection(concept.apply(selection.text));
    setSelection(next || null);   // keep the new range selected so transforms can chain
    setExplainItems(null);
    padRef.current?.play();        // hear the result (and snapshot the trajectory)
    flash(concept.label);
  };
  const insertConcept = (concept) => {
    const code = concept.example ? concept.example(conceptNames(kit)) : '';
    if (!code) return;
    padRef.current?.setCode(code);
    setShowConcepts(false);
    renderAll();
    padRef.current?.play();
    flash(`Inserted: ${concept.label}`);
  };
  const explainSelection = () => {
    if (selection) setExplainItems(explainConcepts(selection.text, environmentId));
  };

  // --- Ask AI (plain-English edits via the user's own endpoint) ---
  // The model's knowledge of the language comes from OUR concept library
  // (buildReference in lib/concepts.js). Without one it would fall back on whatever
  // it remembers, which for Csound means the 6.x idioms this build rejects — so the
  // bar stays off until step 6 lands CSOUND_CONCEPTS.
  const aiAvailable = hasConcepts(environmentId);
  const aiUnavailableReason = `AI edits for ${env.label} arrive with its Concepts library.`;

  const saveAiEndpoint = (cfg) => {
    llm.saveEndpoint(cfg);
    setAiEndpoint(cfg);
    setShowAiSettings(false);
    flash('AI endpoint saved');
  };
  const clearAiEndpoint = () => {
    llm.clearEndpoint();
    setAiEndpoint(null);
    setShowAiSettings(false);
    flash('AI endpoint cleared');
  };
  // Keep messages readable: clip long model/runtime errors, but never clip our own
  // connection diagnostics (mixed content / CORS), whose value is in the detail.
  const briefErr = (s) => {
    const t = (s || '').toString().replace(/\s+/g, ' ').trim();
    if (/mixed content|CORS|Couldn't reach/i.test(t)) return t;
    return t.length > 110 ? t.slice(0, 110) + '…' : t;
  };

  /**
   * Show a ticking elapsed count while the model works.
   *
   * A Csound answer is a whole commented orchestra, which on a local model can take
   * minutes. Without this the UI is indistinguishable from a hang — which is exactly
   * how it read the first time a long generation ran past the old flat timeout.
   * Returns a function that stops the ticker.
   */
  const startElapsed = (label) => {
    const t0 = Date.now();
    setAiStatus({ kind: 'info', text: label });
    const id = window.setInterval(() => {
      setAiStatus({ kind: 'info', text: `${label} (${Math.round((Date.now() - t0) / 1000)}s)` });
    }, 1000);
    return () => window.clearInterval(id);
  };

  // Ask the model, then validate the result against the active language; on
  // failure, one repair pass (re-prompt with the error). Returns runnable code, or
  // null (with aiStatus set to explain). Steps are surfaced via aiStatus so they're
  // visible.
  const generateValidated = async (instruction, code, selection) => {
    let stopTick = startElapsed('Asking the model…');
    let out;
    try {
      out = ((await llm.askEdit({ instruction, code, selection, kit, env, endpoint: aiEndpoint })).code || '').trim();
    } finally { stopTick(); }
    if (!out) { setAiStatus({ kind: 'error', text: 'The model returned no code.' }); return null; }
    setAiStatus({ kind: 'info', text: 'Checking it runs…' });
    let check = await padRef.current?.validate?.(out);

    // Some failures are mechanical, and fixing them ourselves saves a whole
    // generation — which on a local model is a minute or more, sometimes past the
    // timeout, losing the edit entirely over one stray character.
    if (check && !check.ok && padRef.current?.autoFix) {
      const patched = padRef.current.autoFix(out, check.error);
      if (patched) {
        setAiStatus({ kind: 'info', text: 'Fixing a syntax slip…' });
        const recheck = await padRef.current?.validate?.(patched);
        if (recheck?.ok) { out = patched; check = recheck; }
      }
    }

    if (check && !check.ok) {
      stopTick = startElapsed(`Didn't run (${briefErr(check.error)}) — asking for a fix…`);
      // The error already carries the offending line and, where we have it, the
      // real signature — see CsoundPad's enrichError.
      const repair = `${instruction}\n\nYour previous attempt did not run. Error:\n${check.error}`
        + `\n\nReturn corrected code that runs in this version of ${env.label}, using only functions that exist, with the right number of arguments in the right order. Output only code.`;
      let fixed = '';
      try {
        fixed = ((await llm.askEdit({ instruction: repair, code, selection, kit, env, endpoint: aiEndpoint })).code || '').trim();
      } finally { stopTick(); }
      if (fixed) {
        setAiStatus({ kind: 'info', text: 'Checking the fix…' });
        out = fixed;
        check = await padRef.current?.validate?.(out);
      }
    }
    if (check && !check.ok) {
      // Rejected code is still worth seeing: it is often nearly right, and without
      // this the only evidence of a failed attempt is one clipped error message.
      console.warn('[ai] rejected after repair:', check.error, '\n\n' + out);
      setAiStatus({ kind: 'error', text: `Still didn't run: ${briefErr(check.error)} — not applied (the attempt is in the console).` });
      return null;
    }
    return out;
  };

  const askAi = async (instruction) => {
    const text = (instruction || '').trim();
    if (!text) return;
    if (!aiAvailable) { setAiStatus({ kind: 'error', text: aiUnavailableReason }); return; }
    if (!llm.isConfigured(aiEndpoint)) { setShowAiSettings(true); return; }
    const code = padRef.current?.getCode?.() ?? '';
    const sel = padRef.current?.getSelection?.() || null;
    setAiBusy(true);
    try {
      const out = await generateValidated(text, code, sel);
      if (!out) return; // aiStatus already explains
      const label = text.length > 60 ? text.slice(0, 60) + '…' : text;
      pendingLabelRef.current = `AI · ${aiEndpoint.model || aiEndpoint.provider}: ${label}`;
      if (sel) setSelection(padRef.current?.replaceSelection(out) || null);
      else { padRef.current?.setCode(out); setSelection(null); }
      padRef.current?.play(); // hear it, and snapshot the (labelled) trajectory step
      setAiStatus({ kind: 'info', text: 'Applied ✓' });
    } catch (e) {
      pendingLabelRef.current = null;
      setAiStatus({ kind: 'error', text: `AI failed: ${briefErr(e.message)}` });
    } finally {
      setAiBusy(false);
    }
  };

  /**
   * Surprise me with a technique I haven't used.
   *
   * The palette and the Concepts library between them cover a few dozen of this
   * build's 2346 opcodes. This is the door to the rest: pick one that isn't in the
   * buffer, hand the model a one-line description of what it does, and let the
   * validate→repair loop deal with the signature. Exploration rather than
   * exploitation — the same bet the platform makes about genomes.
   */
  const surpriseWithTechnique = async () => {
    if (!env.pickSurprise) return;
    if (!aiAvailable) { setAiStatus({ kind: 'error', text: aiUnavailableReason }); return; }
    if (!llm.isConfigured(aiEndpoint)) { setShowAiSettings(true); return; }
    setAiBusy(true);
    try {
      const code = padRef.current?.getCode?.() ?? '';
      // Stop first. Looking an opcode up may still need to stand up a second Csound
      // wasm runtime (when no prebuilt index has been committed), and doing that
      // while the engine is performing has killed the tab. The surprise replaces
      // the buffer and replays at the end anyway.
      try { padRef.current?.stop?.(); } catch { /* ignore */ }
      setAiStatus({ kind: 'info', text: 'Looking for something you haven’t used…' });
      const pick = await env.pickSurprise({ code, avoid: surprisedWithRef.current });
      if (!pick) {
        setAiStatus({ kind: 'info', text: 'You’ve been offered everything in the palette this session.' });
        return;
      }
      surprisedWithRef.current = [...surprisedWithRef.current, pick.name];
      setAiStatus({ kind: 'info', text: `Weaving in ${pick.name} — ${pick.blurb}…` });
      // The signature matters as much as the description: these opcodes take eight
      // or ten arguments, and without it a small model guesses the arity.
      const sig = pick.signature
        ? `\n\nIts signature in this build is:\n${pick.signature}\n${pick.legend || ''}`
          + `\nUse it to get the call right — do NOT copy it into a comment.`
        : '';
      const instruction = `Bring the opcode ${pick.name} into this piece — it ${pick.blurb}.${sig}\n\n`
        + `Build on what is already here rather than starting over, and keep the existing material recognisable. `
        + `Comment the lines you add so I can see what ${pick.name} is doing and which numbers to change.`;
      const out = await generateValidated(instruction, code, null);
      if (!out) return; // aiStatus already explains
      pendingLabelRef.current = `AI · surprise: ${pick.name}`;
      padRef.current?.setCode(out);
      setSelection(null);
      padRef.current?.play();
      setAiStatus({ kind: 'info', text: `${pick.name} — ${pick.blurb}` });
    } catch (e) {
      pendingLabelRef.current = null;
      setAiStatus({ kind: 'error', text: `Surprise failed: ${briefErr(e.message)}` });
    } finally {
      setAiBusy(false);
    }
  };

  // --- Fit a sound in: describe the kit sound, then ask the model to arrange it ---
  const fitSoundIn = async (entry) => {
    if (!entry) return;
    if (!aiAvailable) { flash(aiUnavailableReason); return; }
    if (!llm.isConfigured(aiEndpoint)) { setShowAiSettings(true); return; }
    setAiBusy(true);
    flash(`Describing ${entry.name}…`);
    try {
      let desc = null;
      try {
        if (entry.soundId) desc = await api.describeSound(entry.soundId);
      } catch { /* description is best-effort — arrange by name alone if it fails */ }
      const tags = (desc?.tags || []).slice(0, 8);
      const labelBits = desc?.perceptual_labels ? Object.values(desc.perceptual_labels).filter(Boolean) : [];
      const sonic = [...new Set([...(desc?.sound_type ? [desc.sound_type] : []), ...labelBits, ...tags])].join(', ');
      const code = padRef.current?.getCode?.() ?? '';
      const token = env.sampleToken(entry.name);
      const instruction = sonic
        ? `Weave the existing kit sound ${token} into this pattern so it fits musically. That sound is: ${sonic}. Keep what's already there and add this sound tastefully — as rhythm, a layer, or a complementary part.`
        : `Weave the existing kit sound ${token} into this pattern so it fits musically. Keep what's already there and add it tastefully.`;
      flash(`Fitting ${entry.name} in…`);
      const { code: out } = await llm.askEdit({ instruction, code, selection: null, kit, env, endpoint: aiEndpoint });
      const clean = (out || '').trim();
      if (!clean) { flash('AI returned no code'); return; }
      pendingLabelRef.current = `AI · fit ${entry.name}`;
      padRef.current?.setCode(clean);
      setSelection(null);
      padRef.current?.play(); // hear it, and snapshot the (labelled) trajectory step
    } catch (e) {
      pendingLabelRef.current = null;
      flash(`Fit failed: ${(e.message || '').slice(0, 120)}`);
    } finally {
      setAiBusy(false);
    }
  };

  const runSearch = async () => {
    const q = query.trim();
    if (q.length < 2) { flash('Type at least 2 characters'); return; }
    setSearchDesc(q);
    setSearching(true);
    try {
      const results = await api.semanticSearch(q, { encoder, topK: 48 });
      setSearchResults(results);
      if (!results.length) flash('No matches');
    } catch (e) {
      setSearchResults([]);
      flash(`Search failed: ${(e.message || '').slice(0, 90)}`);
    } finally {
      setSearching(false);
    }
  };

  const findSimilar = async (sound) => {
    setSource('search');
    setQuery('');
    setSearchDesc(`≈ ${sound.descriptors || sound.label}`);
    setSearching(true);
    try {
      const results = await api.similarToSound(sound.id, { encoder, topK: 48 });
      setSearchResults(results);
      if (!results.length) flash('No similar sounds found');
    } catch (e) {
      setSearchResults([]);
      flash(`Search failed: ${(e.message || '').slice(0, 90)}`);
    } finally {
      setSearching(false);
    }
  };

  const filtered = query.trim()
    ? sounds.filter((s) =>
        (s.label + ' ' + s.id + ' ' + (s.soundType || '') + ' ' + (s.descriptors || '')).toLowerCase().includes(query.toLowerCase()))
    : sounds;

  const openEntry = kit.find((k) => k.name === settingsFor) || null;

  // What the walk panel is showing: a fresh walk from a kit sound, or a pinned one.
  const walkView = (() => {
    if (!walkPanel) return null;
    let seed = null;
    let group = null;
    if (walkPanel.groupId) {
      const g = walkGroups.get(walkPanel.groupId);
      if (!g) return null;
      const soundsList = g.entries.map(kitEntryAsSound);
      const at = Math.min(g.seedStep ?? 0, soundsList.length - 1);
      seed = { ...soundsList[at], name: g.seedName || soundsList[at].name };
      group = { id: g.id, mode: g.mode, targetLabel: g.targetLabel, rngSeed: g.rngSeed, sounds: soundsList };
    } else {
      const k = kit.find((e) => e.name === walkPanel.seedName);
      if (!k) return null;
      seed = kitEntryAsSound(k);
    }
    // Somewhere to walk TOWARD: the other single sounds in the kit, once each.
    const seen = new Set([seed.id]);
    const targets = kit
      .filter((k) => !k.walk?.id && !seen.has(k.soundId) && seen.add(k.soundId))
      .map(kitEntryAsSound);
    return { seed, group, targets };
  })();

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">Synth.is · <span className="brand-accent">Composing</span></div>
        {/* Inside Live the app runs in a modal WebView with no way back, so this
            link would navigate away from (and effectively close) the dialog. */}
        {!ABLETON && (
          <a className="btn ghost" href={api.SYNTHIS_APP_URL} title="Back to Synth.is">← Synth.is</a>
        )}
        {/* AGPL-3.0 §13: this app is served over a network, so the corresponding
            source must be offered to the people using it. This covers the WHOLE
            app (not just the Strudel parts), so keep it app-level and always
            visible — don't tuck it inside a per-environment tab. */}
        <a
          className="source-link"
          href="https://github.com/synth-is/kromosynth-composing"
          target="_blank"
          rel="noopener noreferrer"
          title="Source code for this app"
        >
          source
        </a>
        <div className="spacer" />
        {ABLETON && (
          <>
            <button className="btn" onClick={sendStems} title="Send kit sounds as stems, with their render settings">→ Live (stems)</button>
            <button className="btn ghost" onClick={closeToLive} title="Close and stay signed in for the next open">Close</button>
            <span style={{ width: 10 }} />
          </>
        )}
        <RenderModeControl
          mode={renderMode}
          effective={effectiveRenderMode}
          open={showRenderMode}
          onToggle={() => setShowRenderMode((v) => !v)}
          onClose={() => setShowRenderMode(false)}
          onChange={(m) => { setRenderMode(m); saveRenderMode(m); setShowRenderMode(false); }}
        />
        <button className="btn ghost" onClick={() => setShowBounce(true)} title="Render the pattern to a WAV (offline, faster than realtime)">
          {bouncing ? `Bouncing… ${Math.round(bounceProgress * 100)}%` : 'Bounce…'}
        </button>
        <button className="btn ghost" onClick={() => setShowOpen(true)} title="Open a composition — yours, or anyone's public one">Open…</button>
        {currentSequence && (
          <span className="who current-seq" title="Current composition">{currentSequence.title}</span>
        )}
        {currentSequence && (
          <button
            className="btn ghost"
            onClick={() => changeVisibility(currentSequence.visibility === 'public' ? 'private' : 'public')}
            title={currentSequence.visibility === 'public'
              ? 'Public — anyone with the link can open it. Click to make private.'
              : 'Private — only you can open it. Click to make public.'}
          >
            {currentSequence.visibility === 'public' ? '🌐 Public' : '🔒 Private'}
          </button>
        )}
        {currentSequence && (
          <button className="btn ghost" onClick={copyShareLink} title="Copy a shareable link to this composition">🔗 Link</button>
        )}
        <button className="btn" onClick={onSavePrimary} title={currentSequence ? `Save changes to “${currentSequence.title}”` : 'Save composition'}>Save</button>
        {currentSequence && (
          <button className="btn ghost" onClick={onSaveAs} title="Save as a new composition">Save As…</button>
        )}
        {user ? (
          <div className="auth">
            <span className="who">{user.displayName || user.username}</span>
            <button className="btn ghost" onClick={() => { api.logout(); setUser(null); if (source === 'garden') setSource('public'); }}>Sign out</button>
          </div>
        ) : (
          <button className="btn ghost" onClick={() => setShowLogin(true)}>Sign in</button>
        )}
      </header>

      <main className="layout">
        <aside className="sidebar">
          <div className="source-toggle">
            <button className={source === 'public' ? 'seg active' : 'seg'} onClick={() => chooseSource('public')}>Community</button>
            <button className={source === 'garden' ? 'seg active' : 'seg'} onClick={() => chooseSource('garden')}>My garden</button>
            <button className={source === 'search' ? 'seg active' : 'seg'} onClick={() => chooseSource('search')}>Search</button>
          </div>
          {source === 'search' ? (
            <>
              <input
                className="search"
                placeholder="Describe a sound… (e.g. warm pad)"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && runSearch()}
              />
              <div className="group-by">
                <span className="muted small">Model</span>
                <select value={encoder} onChange={(e) => setEncoder(e.target.value)}>
                  {api.SEARCH_ENCODERS.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
                </select>
                <span className="spacer" />
                <button className="btn tiny" onClick={runSearch} disabled={searching}>{searching ? 'Searching…' : 'Search'}</button>
              </div>
            </>
          ) : (
            <>
              <input className="search" placeholder="Filter sounds…" value={query} onChange={(e) => setQuery(e.target.value)} />
              <div className="group-by">
                <span className="muted small">Group by</span>
                <select value={groupMode} onChange={(e) => setGroupMode(e.target.value)}>
                  <option value="type">Type</option>
                  <option value="month">Month</option>
                </select>
              </div>
            </>
          )}
          <div className="sound-list">
            {source === 'search' ? (
              <>
                {searching && <div className="muted" style={{ padding: 10 }}>Searching…</div>}
                {searchResults === null && !searching && (
                  <div className="muted" style={{ padding: 10 }}>Describe a sound and press Search to find matches by meaning across the platform.</div>
                )}
                {searchResults && searchResults.length === 0 && !searching && <div className="muted" style={{ padding: 10 }}>No matches.</div>}
                {searchResults && searchResults.length > 0 && (
                  <div className="sound-group">
                    <div className="sound-group-head">Results{searchDesc ? ` · ${searchDesc}` : ''} <span className="muted">· {searchResults.length}</span></div>
                    {searchResults.map((s) => (
                      <SoundCard
                        key={s.id}
                        sound={s}
                        initialSpec={s.spec}
                        playing={auditionId === s.id}
                        onAudition={() => audition(s)}
                        onAdd={() => addToKit(s)}
                        isFaust={looksLikeFaustSound(s)}
                        addingInstrument={addingInstrument === s.id}
                        onAddInstrument={() => addAsInstrument(s)}
                        onFindSimilar={() => findSimilar(s)}
                      />
                    ))}
                  </div>
                )}
              </>
            ) : (
              <>
                {loadingSounds && <div className="muted">Loading…</div>}
                {soundsError && <div className="error">{soundsError}</div>}
                {!loadingSounds && !soundsError && filtered.length === 0 && <div className="muted">No sounds.</div>}
                {groupSounds(filtered, groupMode).map((g) => (
                  <div className="sound-group" key={g.key}>
                    <div className="sound-group-head">{g.label} <span className="muted">· {g.items.length}</span></div>
                    {g.items.map((s) => (
                      <SoundCard
                        key={s.id}
                        sound={s}
                        playing={auditionId === s.id}
                        onAudition={() => audition(s)}
                        onAdd={() => addToKit(s)}
                        isFaust={looksLikeFaustSound(s)}
                        addingInstrument={addingInstrument === s.id}
                        onAddInstrument={() => addAsInstrument(s)}
                        onFindSimilar={() => findSimilar(s)}
                      />
                    ))}
                  </div>
                ))}
              </>
            )}
          </div>
        </aside>

        <section className="workspace">
          <div className="kit">
            <div className="kit-head">
              <span>Kit ({kit.length}){instruments.length > 0 && ` · Instruments (${instruments.length})`}</span>
              <span className="muted small">click a name to copy · ⚙ for render settings · ⤳ to walk from a sound</span>
            </div>
            <div className="kit-chips">
              {kit.length === 0 && <span className="muted">Add sounds to use them in your code.</span>}
              {kit.map((k) => {
                if (k.walk?.id) {
                  // A walk shows as ONE block, at the position of its first step.
                  const g = walkGroups.get(k.walk.id);
                  if (!g || g.entries[0] !== k) return null;
                  const key = `walk:${g.id}`;
                  const waiting = g.entries.filter((e) => !e.url).length;
                  return (
                    <span className={walkPanel?.groupId === g.id ? 'chip walk-chip open' : 'chip walk-chip'} key={key}>
                      <button className="chip-x walk-chip-play" title="Hear the walk, one sound after another"
                        onClick={() => playSequence(key, g.entries)}>{auditionId === key ? '❚❚' : '▶'}</button>
                      <button className="chip-name" title={`${g.description}\n\nClick to copy its pattern`} onClick={() => copyWalk(g)}>
                        {waiting ? '⋯ ' : ''}⤳ {g.entries[0].name} … {g.entries.length}
                      </button>
                      <button className="chip-x" title="Open this walk: see it, re-roll it, insert its pattern"
                        onClick={() => openWalk(walkPanel?.groupId === g.id ? null : { groupId: g.id })}>▤</button>
                      <button className="chip-x" title="Remove the whole walk" onClick={() => removeWalk(g.id)}>×</button>
                    </span>
                  );
                }
                const custom = !isDefaultSettings(k.settings);
                const marker = k.rendering ? '⋯ ' : !k.url ? '○ ' : custom ? '● ' : '';
                return (
                  <span className="chip" key={k.name}>
                    <button className="chip-name" title={`Copy ${env.sampleToken(k.name)}`} onClick={() => copyToken(k.name)}>
                      {marker}{k.name}
                    </button>
                    <button className="chip-x" title="Fit this sound into the pattern (AI)" disabled={aiBusy} onClick={() => fitSoundIn(k)}>✦</button>
                    <button className="chip-x" title="Walk from this sound: a path of sounds through timbre space or its lineage"
                      onClick={() => openWalk(walkPanel?.seedName === k.name ? null : { seedName: k.name })}>⤳</button>
                    <button className="chip-x" title="Render settings" onClick={() => { setWalkPanel(null); setSettingsFor(settingsFor === k.name ? null : k.name); }}>⚙</button>
                    <button className="chip-x" title="Remove" onClick={() => removeFromKit(k.name)}>×</button>
                  </span>
                );
              })}
            </div>

            {instruments.length > 0 && (
              <div className="kit-chips">
                {instruments.map((i) => {
                  // Everything the corpus can hand you that the code cannot fix.
                  // Measured, not guessed: see ELITE_PLAYABILITY_2026-08-29.md.
                  const db = i.level?.dbfs;
                  const marks = [
                    i.voice?.gate === false ? '∞' : null,          // drones, ignores note length
                    i.voice?.freq === false ? '♪̸' : null,          // note() cannot reach it
                    Number.isFinite(db) && db < -45 ? 'QUIET' : null,
                    i.level?.peak > 1 ? 'CLIP' : null,
                  ].filter(Boolean);
                  const why = [
                    i.origin?.seedName ? `evolved from ${i.origin.seedName}` : 'Faust instrument',
                    Number.isFinite(db) ? `${db.toFixed(1)} dBFS` : null,
                    i.voice?.gate === false ? 'no gate survived compilation — it drones' : null,
                    i.voice?.freq === false ? 'no freq widget — note() does nothing' : null,
                    Number.isFinite(db) && db < -45 ? 'very quiet — needs a large .gain()' : null,
                    i.level?.peak > 1 ? 'over full scale — try .gain(.25)' : null,
                    i.sliders?.length ? `sliders: ${i.sliders.join(', ')}` : 'no patternable sliders — .fp() has nothing to set',
                  ].filter(Boolean).join(' · ');
                  return (
                    <span className="chip" key={i.name}>
                      {/* The title lives on the BUTTON, not the span: the button covers the
                          whole chip, and a nested title always shadows its parent's. */}
                      <button
                        className="chip-name"
                        title={`${why}\n\nClick to copy ${env.sampleToken(i.name)}`}
                        onClick={() => copyToken(i.name)}
                      >
                        ▣ {i.name}{marks.length ? ` ${marks.join(' ')}` : ''}
                      </button>
                      <button className="chip-x" title="Remove" onClick={() => removeInstrument(i.name)}>×</button>
                    </span>
                  );
                })}
              </div>
            )}

            {walkView && (
              <WalkPanel
                seed={walkView.seed}
                group={walkView.group}
                targets={walkView.targets}
                encoder={encoder}
                canInsert={!!env.walkSnippet}
                envLabel={env.label}
                auditionId={auditionId}
                playingKey={typeof auditionId === 'string' && auditionId.startsWith('walk:') ? auditionId : null}
                playingStep={walkStep}
                onAuditionSound={(s) => audition(s.playUrl ? { ...s, previewUrl: s.playUrl } : s)}
                onPlaySequence={playSequence}
                onCommit={(res) => commitWalk(res, { seed: walkView.seed, replaceId: walkView.group?.id || null })}
                onInsertExisting={(layout) => {
                  const g = walkGroups.get(walkView.group.id);
                  if (g) insertWalkCode(g.entries.map((e) => e.name), g.description, layout, { afterKit: false });
                }}
                onClose={() => setWalkPanel(null)}
              />
            )}

            {openEntry && (
              <SettingsPanel
                entry={openEntry}
                onChange={(patch) => updateKitSettings(openEntry.name, patch)}
                onReset={() => updateKitSettings(openEntry.name, DEFAULT_RENDER)}
                onRender={() => renderKitEntry(openEntry)}
                onClose={() => setSettingsFor(null)}
              />
            )}
          </div>

          {/* The sound browser and the kit are SHARED, above the tabs; everything
              below belongs to the active environment (docs/CSOUND_PLAN.md §6). The
              header's source link stays app-level and must not move in here. */}
          <div className="source-toggle" style={{ margin: '10px 0 2px' }}>
            {ENVIRONMENT_IDS.map((id) => (
              <button
                key={id}
                className={environmentId === id ? 'seg active' : 'seg'}
                onClick={() => switchEnvironment(id)}
                title={`Compose in ${getEnvironment(id).label}`}
              >
                {getEnvironment(id).label}
              </button>
            ))}
          </div>

          {trajectory.length > 0 && (
            <TrajectoryBar
              trajectory={trajectory}
              scrubIndex={scrubIndex}
              onScrub={scrubTo}
              onRemove={removeSnapshot}
              onClear={() => { setTrajectory([]); setScrubIndex(null); }}
            />
          )}

          <HintsBar
            env={env}
            kit={kit}
            onInsertStarter={insertStarter}
            onSurprise={surpriseMe}
            onCopy={copyPattern}
            onBrowseConcepts={() => setShowConcepts(true)}
          />

          {selection && (
            <SelectionBar
              selection={selection}
              transforms={conceptTransforms(environmentId, true)}
              explainItems={explainItems}
              onApply={applyTransform}
              onExplain={explainSelection}
              onClearExplain={() => setExplainItems(null)}
            />
          )}

          <AskAiBar
            configured={llm.isConfigured(aiEndpoint)}
            busy={aiBusy}
            hasSelection={!!selection}
            disabledReason={aiAvailable ? null : aiUnavailableReason}
            onAsk={askAi}
            onSurprise={env.pickSurprise ? surpriseWithTechnique : null}
            onOpenSettings={() => setShowAiSettings(true)}
          />
          {aiStatus && (
            <div className="muted small" style={{ margin: '-4px 0 2px', color: aiStatus.kind === 'error' ? '#e06c6c' : undefined }}>
              {aiStatus.text}
            </div>
          )}

          {/* Both pads stay mounted once created; the tabs only change which is
              visible. Csound mounts on first use — see the lazy import up top. */}
          <div style={{ display: environmentId === 'strudel' ? 'block' : 'none' }}>
            <StrudelPad
              ref={strudelPadRef}
              getKitMap={getKitMap}
              kit={kit}
              onAuditionName={(name) => {
                // A sound block's picture was clicked (components/BlocksView.jsx).
                const k = kit.find((e) => e.name === name);
                if (!k) return;
                const snd = kitEntryAsSound(k);
                audition(snd.playUrl ? { ...snd, previewUrl: snd.playUrl } : snd);
              }}
              {...padEvents('strudel')}
            />
            <RackVizPanel strudelRef={strudelPadRef} />
          </div>
          {csoundLoaded && (
            <div style={{ display: environmentId === 'csound' ? 'block' : 'none' }}>
              <React.Suspense fallback={<div className="pad"><div className="pad-toolbar"><span className="pad-status">loading Csound…</span></div></div>}>
                <CsoundPad
                  ref={csoundPadRef}
                  initialCode={getEnvironment('csound').makeStarter([])}
                  getKitMap={getKitMap}
                  {...padEvents('csound')}
                />
              </React.Suspense>
            </div>
          )}
        </section>
      </main>

      {status && <div className="toast">{status}</div>}

      {showLogin && <LoginDialog onClose={() => setShowLogin(false)} onLoggedIn={(u) => { setUser(u); setShowLogin(false); }} />}
      {showSave && <SaveDialog initialTitle={saveInitialTitle} onClose={() => setShowSave(false)} onSave={handleSave} />}
      {showOpen && <OpenDialog signedIn={!!user} onClose={() => setShowOpen(false)} onOpen={handleOpen} />}
      {showBounce && (
        <BounceDialog
          env={env}
          cps={padRef.current?.getCps?.()}
          ableton={ABLETON}
          onClose={() => setShowBounce(false)}
          onBounce={(opts) => { setShowBounce(false); runBounce(opts); }}
        />
      )}
      {showConcepts && (
        <ConceptsModal envId={environmentId} env={env} kit={kit} onInsert={insertConcept} onCopy={copyPattern} onClose={() => setShowConcepts(false)} />
      )}
      {showAiSettings && (
        <AiSettingsDialog
          initial={aiEndpoint}
          onClose={() => setShowAiSettings(false)}
          onSave={saveAiEndpoint}
          onClear={clearAiEndpoint}
        />
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
function SoundCard({ sound, playing, onAudition, onAdd, initialSpec, onFindSimilar, isFaust, addingInstrument, onAddInstrument }) {
  const ref = useRef(null);
  const [spec, setSpec] = useState(initialSpec ?? undefined); // undefined = not fetched, null = none, string = url

  useEffect(() => {
    if (initialSpec) return; // provided inline (e.g. search results)
    const el = ref.current;
    if (!el) return;
    let done = false;
    // Lazy-load the spectrogram only when the card nears the viewport (gentle on the API).
    const io = new IntersectionObserver((entries) => {
      if (entries[0]?.isIntersecting && !done) {
        done = true;
        io.disconnect();
        api.fetchSpectrogramUrl(sound.id).then(setSpec).catch(() => setSpec(null));
      }
    }, { rootMargin: '250px' });
    io.observe(el);
    return () => io.disconnect();
  }, [sound.id, initialSpec]);

  const dur = sound.duration ? `${Number(sound.duration).toFixed(1)}s` : null;
  // `isFaust` is a run-id heuristic, not a verified substrate — it earns a word in
  // the subtitle and an extra button, and nothing more. Pressing the button is what
  // checks, and it explains itself when the sound turns out to be CPPN+DSP.
  const sub = [isFaust ? 'faust' : null, sound.soundType || sound.class, dur].filter(Boolean).join(' · ');
  const title = sound.descriptors || sound.label;

  return (
    <div className="sound-card" ref={ref} title={sound.id}>
      <button className="spec-wrap" onClick={onAudition} title="Audition">
        {spec
          ? <img className="spec-img" src={spec} alt="" loading="lazy" />
          : <div className={`spec-ph${spec === undefined ? ' loading' : ''}`} />}
        <span className="spec-play">{playing ? '❚❚' : '▶'}</span>
      </button>
      <div className="sound-card-row">
        <div className="sound-card-meta">
          <div className="sound-label">{title}</div>
          {sub && <div className="sound-sub">{sub}</div>}
        </div>
        {onFindSimilar && <button className="btn tiny ghost" title="Find similar sounds" onClick={onFindSimilar}>≈</button>}
        <button className="btn tiny" title="Add to kit" onClick={onAdd}>+ kit</button>
        {isFaust && (
          <button
            className="btn tiny"
            title="Add as a playable Faust instrument (compiles the genome to a synth)"
            disabled={addingInstrument}
            onClick={onAddInstrument}
          >
            {addingInstrument ? '⋯' : '+ inst'}
          </button>
        )}
      </div>
    </div>
  );
}

function HintsBar({ env, kit, onInsertStarter, onSurprise, onCopy, onBrowseConcepts }) {
  const hints = env.hints(kit);
  return (
    <div className="hints">
      <div className="hints-head">
        <span className="muted small">{env.tip}</span>
        <span className="spacer" />
        <a className="hints-doc" href={env.docsUrl} target="_blank" rel="noopener noreferrer">{env.label} guide ↗</a>
      </div>
      <div className="hints-actions">
        <button className="btn tiny" onClick={onInsertStarter}>Insert starter</button>
        <button className="btn tiny ghost" onClick={onSurprise}>Surprise me</button>
        <button className="btn tiny ghost" onClick={onBrowseConcepts}>Concepts ▤</button>
        <span className="hints-sep" />
        {hints.map((h) => (
          <button key={h.label} className="hint-chip" title={`Copy: ${h.code}`} onClick={() => onCopy(h.code)}>{h.label}</button>
        ))}
      </div>
    </div>
  );
}

function SelectionBar({ selection, transforms, explainItems, onApply, onExplain, onClearExplain }) {
  const snippet = (selection.text.length > 44 ? selection.text.slice(0, 44) + '…' : selection.text).replace(/\n/g, ' ');
  const grouped = [];
  const gi = new Map();
  for (const t of transforms) {
    if (!gi.has(t.category)) { const g = { category: t.category, items: [] }; gi.set(t.category, g); grouped.push(g); }
    gi.get(t.category).items.push(t);
  }
  return (
    <div className="selbar">
      <div className="selbar-head">
        <span className="muted small">selected:</span>
        <code className="selbar-snippet" title={selection.text}>{snippet}</code>
        <span className="spacer" />
        <button className="btn tiny" onClick={onExplain}>Explain this</button>
      </div>
      <div className="selbar-actions">
        {grouped.map((g) => (
          <div key={g.category} className="selbar-group">
            <span className="selbar-cat">{g.category}</span>
            {g.items.map((t) => (
              <button key={t.id} className="hint-chip" title={t.explain} onClick={() => onApply(t)}>{t.label}</button>
            ))}
          </div>
        ))}
      </div>
      {explainItems && (
        <div className="explain">
          <div className="explain-head">
            <span className="muted small">What this does</span>
            <span className="spacer" />
            <button className="btn tiny ghost" onClick={onClearExplain}>×</button>
          </div>
          {explainItems.length === 0
            ? <div className="muted small">No recognised features in the selection — try selecting a function like <code>.fast(2)</code>, or a pattern in quotes.</div>
            : <ul className="explain-list">{explainItems.map((c) => (<li key={c.id}><strong>{c.label}</strong> — {c.explain}</li>))}</ul>}
        </div>
      )}
    </div>
  );
}

function ConceptsModal({ envId, env, kit, onInsert, onCopy, onClose }) {
  const names = conceptNames(kit);
  const groups = conceptsByCategory(envId);
  const [midi, setMidi] = useState(null); // null | 'loading' | { supported, inputs, outputs }
  const loadMidi = async () => {
    setMidi('loading');
    try {
      if (!navigator.requestMIDIAccess) { setMidi({ supported: false }); return; }
      const access = await navigator.requestMIDIAccess();
      setMidi({
        supported: true,
        inputs: [...access.inputs.values()].map((d) => d.name).filter(Boolean),
        outputs: [...access.outputs.values()].map((d) => d.name).filter(Boolean),
      });
    } catch (e) { setMidi({ supported: false, error: e.message }); }
  };
  return (
    <Modal title={`Concepts — what you can do in ${env.label}`} onClose={onClose}>
      {groups.length === 0 ? (
        <p className="muted" style={{ marginTop: 0 }}>
          The {env.label} concept library isn’t written yet. Until it is, the
          starter, Surprise me and the hints above are the way in — and the{' '}
          <a href={env.docsUrl} target="_blank" rel="noopener noreferrer">{env.label} manual ↗</a>{' '}
          covers the rest.
        </p>
      ) : (
      <>
      <p className="muted small" style={{ marginTop: 0 }}>
        Insert an example to try it with your kit, then tweak and play — or select code in the editor to transform it.
      </p>
      {envId === 'strudel' && (
      <div className="midi-devices">
        <div className="midi-devices-head">
          <span className="muted small">MIDI devices — for the Control / MIDI recipes</span>
          <span className="spacer" />
          <button className="btn tiny" onClick={loadMidi}>{midi === 'loading' ? 'Detecting…' : 'Detect'}</button>
        </div>
        {midi && midi !== 'loading' && !midi.supported && (
          <div className="muted small">Web MIDI isn’t available in this browser.</div>
        )}
        {midi && midi !== 'loading' && midi.supported && (
          (midi.inputs.length + midi.outputs.length) === 0
            ? <div className="muted small">No devices found — connect one and Detect again.</div>
            : <div className="midi-devices-list">
                {midi.inputs.map((nm) => (
                  <button key={'i' + nm} className="hint-chip" title="Copy — use in midin() / midikeys()" onClick={() => onCopy(nm)}>in · {nm}</button>
                ))}
                {midi.outputs.map((nm) => (
                  <button key={'o' + nm} className="hint-chip" title="Copy — use in .midi()" onClick={() => onCopy(nm)}>out · {nm}</button>
                ))}
              </div>
        )}
      </div>
      )}
      <div className="concepts-scroll">
        {groups.map((g) => (
          <div key={g.category} className="concept-group">
            <div className="concept-cat">{g.category}</div>
            {g.items.map((c) => {
              const ex = c.example ? c.example(names) : null;
              return (
                <div key={c.id} className="concept-card">
                  <div className="concept-card-top">
                    <span className="concept-label">{c.label}</span>
                    <span className="muted small">{c.explain}</span>
                  </div>
                  {ex ? (
                    <div className="concept-example">
                      <code className="concept-code">{ex}</code>
                      <div className="concept-btns">
                        <button className="btn tiny" onClick={() => onInsert(c)}>Insert</button>
                        <button className="btn tiny ghost" onClick={() => onCopy(ex)}>Copy</button>
                      </div>
                    </div>
                  ) : (
                    <div className="concept-example muted small">Select code in the editor, then apply this from the selection bar.</div>
                  )}
                </div>
              );
            })}
          </div>
        ))}
      </div>
      </>
      )}
      <div className="modal-actions">
        <button className="btn ghost" onClick={onClose}>Close</button>
      </div>
    </Modal>
  );
}

/**
 * Subdued cogwheel in the header for where on-demand renders run. Mirrors the
 * render-mode control in the web app's /ableton picker, down to the option labels,
 * so the two apps read the same way.
 */
function RenderModeControl({ mode, effective, open, onToggle, onClose, onChange }) {
  const ref = useRef(null);
  useEffect(() => {
    if (!open) return undefined;
    const onDocDown = (e) => { if (ref.current && !ref.current.contains(e.target)) onClose(); };
    const onKey = (e) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('mousedown', onDocDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDocDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open, onClose]);

  const activeLabel = effective === 'client' ? 'this browser' : 'the server';
  return (
    <div className="render-mode" ref={ref}>
      <button
        className="btn tiny ghost"
        onClick={onToggle}
        title={`Rendering on ${activeLabel} — click to change`}
      >
        ⚙ {effective === 'client' ? 'Browser' : 'Server'}
      </button>
      {open && (
        <div className="render-mode-menu">
          <div className="settings-title">Render sounds on</div>
          {RENDER_MODE_OPTIONS.map((o) => (
            <button
              key={o.value}
              className={mode === o.value ? 'render-mode-item active' : 'render-mode-item'}
              onClick={() => onChange(o.value)}
            >
              <span className="render-mode-label">
                {o.label}
                {o.value === 'auto' && <span className="muted small"> → {activeLabel}</span>}
              </span>
              <span className="muted small">{RENDER_MODE_HINTS[o.value]}</span>
            </button>
          ))}
          {!hasGpu() && (
            <div className="muted small render-mode-note">
              This browser has no WebGPU, so rendering here falls back to the CPU and is slow.
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function SettingsPanel({ entry, onChange, onReset, onRender, onClose }) {
  const s = entry.settings || {};
  const numOrNull = (v) => (v === '' ? null : Number(v));
  const custom = !isDefaultSettings(entry.settings);
  const rendered = custom && entry.url && entry.url !== entry.previewUrl;
  return (
    <div className="settings-panel">
      <div className="settings-title">
        Render settings — <code>{entry.name}</code>
      </div>
      <div className="muted small" style={{ marginBottom: 8 }}>
        Custom settings render the genome on demand so they’re audible in your code. Add the
        same sound again for a second key at different settings. They also flow to “→ Live (stems)”.
      </div>
      <div className="settings-grid">
        <label className="field">Duration (s)
          <input type="number" step="0.5" min="0.1" placeholder="preview"
            value={s.duration ?? entry.duration ?? ''} onChange={(e) => onChange({ duration: numOrNull(e.target.value) })} />
        </label>
        <label className="field">Pitch (semitones)
          <input type="number" step="1" value={s.noteDelta ?? 0} onChange={(e) => onChange({ noteDelta: Number(e.target.value) })} />
        </label>
        <label className="field">Velocity (0–1)
          <input type="number" step="0.1" min="0" max="1" value={s.velocity ?? 1} onChange={(e) => onChange({ velocity: Number(e.target.value) })} />
        </label>
      </div>
      <div className="settings-actions">
        <span className="muted small">
          {entry.rendering ? 'rendering…' : entry.url ? 'rendered ✓' : 'not rendered — click Render'}
        </span>
        <span className="spacer" />
        <button className="btn tiny ghost" onClick={onReset}>Reset</button>
        <button className="btn tiny" onClick={onRender} disabled={entry.rendering}>Render</button>
        <button className="btn tiny ghost" onClick={onClose}>Done</button>
      </div>
    </div>
  );
}

function TrajectoryBar({ trajectory, scrubIndex, onScrub, onRemove, onClear }) {
  const maxIdx = trajectory.length - 1;
  const value = scrubIndex ?? maxIdx;
  const snap = trajectory[value];
  const first = trajectory[0];
  return (
    <div className="trajectory">
      <div className="trajectory-head">
        <span>Trajectory ({trajectory.length})</span>
        <span className="muted small">{snap ? snapshotLabel(snap, value, first) : ''}{scrubIndex != null ? ' · replaying' : ' · live'}</span>
        <span className="spacer" />
        <button className="btn tiny ghost" onClick={onClear}>Clear</button>
      </div>
      <div className="trajectory-steps">
        {trajectory.map((s, i) => (
          <span key={`${s.t}-${i}`} className={i === value ? 'traj-step active' : 'traj-step'}>
            <button className="traj-step-jump" title={snapshotLabel(s, i, first)} onClick={() => onScrub(i)}>{i + 1}</button>
            <button className="traj-step-x" title="Remove this step" onClick={() => onRemove(i)}>×</button>
          </span>
        ))}
      </div>
    </div>
  );
}

function LoginDialog({ onClose, onLoggedIn }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const submit = async () => {
    setBusy(true); setError('');
    const r = await api.login(email.trim(), password);
    setBusy(false);
    if (r.success) onLoggedIn(r.user); else setError(r.error || 'Login failed');
  };
  return (
    <Modal title="Sign in to Synth.is" onClose={onClose}>
      <p className="muted small">Only needed for your garden and to save compositions.</p>
      <label className="field">Email
        <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoFocus />
      </label>
      <label className="field">Password
        <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && submit()} />
      </label>
      {error && <div className="error">{error}</div>}
      <div className="modal-actions">
        <button className="btn ghost" onClick={onClose}>Cancel</button>
        <button className="btn" onClick={submit} disabled={busy || !email || !password}>{busy ? 'Signing in…' : 'Sign in'}</button>
      </div>
    </Modal>
  );
}

function SaveDialog({ onClose, onSave, initialTitle = '' }) {
  const [title, setTitle] = useState(initialTitle);
  const [description, setDescription] = useState('');
  const [visibility, setVisibility] = useState('private');
  return (
    <Modal title="Save composition" onClose={onClose}>
      <label className="field">Title
        <input value={title} onChange={(e) => setTitle(e.target.value)} autoFocus placeholder="Untitled composition" />
      </label>
      <label className="field">Description
        <textarea rows={2} value={description} onChange={(e) => setDescription(e.target.value)} />
      </label>
      <label className="field">Visibility
        <select value={visibility} onChange={(e) => setVisibility(e.target.value)}>
          <option value="private">Private</option>
          <option value="public">Public</option>
        </select>
      </label>
      <div className="modal-actions">
        <button className="btn ghost" onClick={onClose}>Cancel</button>
        <button className="btn" onClick={() => onSave({ title, description, visibility, tags: [] })}>Save</button>
      </div>
    </Modal>
  );
}

function OpenDialog({ signedIn, onClose, onOpen }) {
  // Public compositions are browsable without signing in; that's the same thing
  // "Open in Composing" does from the main app's feed, just discoverable here.
  const [tab, setTab] = useState(signedIn ? 'mine' : 'public');
  const [items, setItems] = useState(null);
  const [error, setError] = useState('');

  useEffect(() => {
    let cancelled = false;
    setItems(null);
    setError('');
    const load = tab === 'mine' ? api.listMySequences() : api.listPublicSequences();
    load
      .then((list) => { if (!cancelled) setItems(list); })
      .catch((e) => { if (!cancelled) { setError(e.message || 'Failed to load'); setItems([]); } });
    return () => { cancelled = true; };
  }, [tab]);

  const when = (s) => {
    const iso = s.updatedAt || s.updated_at || s.createdAt || s.created_at;
    if (!iso) return null;
    const d = new Date(iso);
    return isNaN(d.getTime()) ? null : d.toLocaleDateString();
  };

  return (
    <Modal title="Open composition" onClose={onClose}>
      <div className="source-toggle" style={{ marginBottom: 10 }}>
        <button
          className={tab === 'mine' ? 'seg active' : 'seg'}
          onClick={() => (signedIn ? setTab('mine') : null)}
          disabled={!signedIn}
          title={signedIn ? 'Your compositions' : 'Sign in to see your own compositions'}
        >
          Mine
        </button>
        <button className={tab === 'public' ? 'seg active' : 'seg'} onClick={() => setTab('public')}>
          Public
        </button>
      </div>
      {items === null && <div className="muted">Loading…</div>}
      {error && <div className="error">{error}</div>}
      {items && items.length === 0 && !error && (
        <div className="muted">{tab === 'mine' ? 'No saved compositions yet.' : 'No public compositions yet.'}</div>
      )}
      <div className="open-list">
        {items?.map((s) => (
          <button className="open-row" key={s.id} onClick={() => onOpen(s)}>
            <span className="open-title">{s.title || 'Untitled'}</span>
            <span className="open-sub">
              {(s.soundIds?.length || 0)} sounds
              {tab === 'mine' ? ` · ${s.visibility}` : ''}
              {when(s) ? ` · ${when(s)}` : ''}
            </span>
          </button>
        ))}
      </div>
      {tab === 'public' && (
        <div className="muted small" style={{ marginTop: 8 }}>
          Opening someone else's composition is a starting point — Save creates your own copy.
        </div>
      )}
      <div className="modal-actions">
        <button className="btn ghost" onClick={onClose}>Close</button>
      </div>
    </Modal>
  );
}

function BounceDialog({ env, cps, ableton, onClose, onBounce }) {
  // The range is not universal: Strudel counts CYCLES (and needs the tempo to turn
  // them into a duration), Csound counts SECONDS. The environment says which.
  const inCycles = (env.bounceUnits || 'cycles') === 'cycles';
  const unit = inCycles ? 'cycle' : 'second';
  const hasCps = typeof cps === 'number' && cps > 0;
  const [from, setFrom] = useState(inCycles ? DEFAULT_BOUNCE.fromCycle : 0);
  const [to, setTo] = useState(inCycles ? DEFAULT_BOUNCE.toCycle : 8);
  const [sampleRate, setSampleRate] = useState(DEFAULT_BOUNCE.sampleRate);
  const span = Math.max(0, to - from);
  const secs = inCycles ? (hasCps ? span / cps : null) : span;
  const valid = span > 0 && sampleRate >= 8000;
  const opts = { from, to, sampleRate };
  return (
    <Modal title="Bounce to WAV" onClose={onClose}>
      <p className="muted small" style={{ marginTop: 0 }}>
        Renders <em>offline</em> — faster than realtime, so long pieces don’t play
        through in real time, and the result is deterministic.
      </p>
      <div className="settings-grid">
        <label className="field">Start ({unit})
          <input type="number" min="0" step={inCycles ? '1' : '0.5'} value={from}
            onChange={(e) => setFrom(Math.max(0, Number(e.target.value) || 0))} autoFocus />
        </label>
        <label className="field">End ({unit})
          <input type="number" min="0" step={inCycles ? '1' : '0.5'} value={to}
            onChange={(e) => setTo(Math.max(0, Number(e.target.value) || 0))} />
        </label>
        <label className="field">Sample rate
          <select value={sampleRate} onChange={(e) => setSampleRate(Number(e.target.value))}>
            <option value={44100}>44100</option>
            <option value={48000}>48000</option>
            <option value={96000}>96000</option>
          </select>
        </label>
      </div>
      <div className="muted small" style={{ margin: '4px 0 12px' }}>
        {span} {unit}{span === 1 ? '' : 's'}
        {inCycles
          ? (secs != null
            ? ` ≈ ${secs.toFixed(2)} s at the current tempo (cps ${cps.toFixed(3)}). A whole number of cycles loops cleanly.`
            : ' — press Play once to read the tempo.')
          : '.'}
      </div>
      <div className="modal-actions">
        <button className="btn ghost" onClick={onClose}>Cancel</button>
        <span className="spacer" />
        {ableton && (
          <button className="btn" disabled={!valid} onClick={() => onBounce({ ...opts, target: 'live' })}>→ Live</button>
        )}
        <button className={ableton ? 'btn ghost' : 'btn'} disabled={!valid} onClick={() => onBounce({ ...opts, target: 'download' })}>
          Download WAV
        </button>
      </div>
    </Modal>
  );
}

function AskAiBar({ configured, busy, hasSelection, disabledReason, onAsk, onSurprise, onOpenSettings }) {
  const [text, setText] = useState('');
  const submit = () => { const t = text.trim(); if (t) onAsk(t); };
  const off = !!disabledReason;
  return (
    <div className="askai" style={{ margin: '8px 0', opacity: off ? 0.55 : 1 }}>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
        <input
          className="search"
          style={{ flex: 1 }}
          placeholder={off
            ? disabledReason
            : configured
              ? (hasSelection ? 'Ask AI to change the selection…' : 'Ask AI to change the code…')
              : 'Ask AI to change the code…  (⚙ set up an endpoint first)'}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submit(); } }}
          disabled={busy || off}
        />
        <button className="btn tiny" onClick={submit} disabled={busy || off || !text.trim()}>{busy ? 'Asking…' : 'Ask AI'}</button>
        {onSurprise && (
          <button
            className="btn tiny ghost"
            onClick={onSurprise}
            disabled={busy || off}
            title="Bring in a technique you haven't used yet"
          >✦ Surprise</button>
        )}
        <button className="btn tiny ghost" title="AI endpoint settings" onClick={onOpenSettings} disabled={off}>⚙</button>
      </div>
      <div className="muted small" style={{ marginTop: 4 }}>
        {off
          ? 'The model is grounded in this app’s own concept library, so it stays off until that library exists rather than guessing.'
          : `${hasSelection ? 'Rewrites the selected code' : 'Rewrites the whole buffer'} · runs on your own endpoint (local or cloud) · lands as an undoable trajectory step.`}
      </div>
    </div>
  );
}

function AiSettingsDialog({ initial, onClose, onSave, onClear }) {
  const [provider, setProvider] = useState(initial?.provider || 'openai-compatible');
  const [baseUrl, setBaseUrl] = useState(initial?.baseUrl || '');
  const [model, setModel] = useState(initial?.model || '');
  const [apiKey, setApiKey] = useState(initial?.apiKey || '');
  const meta = llm.providerMeta(provider);
  const canSave = !!model.trim() && (meta.keyOptional || !!apiKey.trim());
  const changeProvider = (id) => { setProvider(id); setBaseUrl(''); };
  return (
    <Modal title="AI endpoint" onClose={onClose}>
      <p className="muted small" style={{ marginTop: 0 }}>
        Bring your own model. Everything here is stored only in this browser and sent only to the
        endpoint you set — there is no shared key.
      </p>
      <label className="field">Provider
        <select value={provider} onChange={(e) => changeProvider(e.target.value)}>
          {llm.PROVIDERS.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
        </select>
      </label>
      <label className="field">Base URL
        <input value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} placeholder={meta.defaultBaseUrl} />
      </label>
      <label className="field">Model
        <input value={model} onChange={(e) => setModel(e.target.value)} placeholder={meta.modelPlaceholder} autoFocus />
      </label>
      <label className="field">API key {meta.keyOptional && <span className="muted small">(only needed if your server requires one)</span>}
        <input type="password" value={apiKey} onChange={(e) => setApiKey(e.target.value)} placeholder={meta.keyOptional ? 'blank unless your server requires a key' : 'sk-…'} />
      </label>
      {meta.note && <div className="muted small" style={{ marginTop: 4 }}>{meta.note}</div>}
      <div className="modal-actions">
        {initial && <button className="btn ghost" onClick={onClear} title="Remove the saved endpoint">Clear</button>}
        <span className="spacer" />
        <button className="btn ghost" onClick={onClose}>Cancel</button>
        <button className="btn" disabled={!canSave} onClick={() => onSave({ provider, baseUrl: (baseUrl || meta.defaultBaseUrl).trim(), model: model.trim(), apiKey: apiKey.trim() })}>Save</button>
      </div>
    </Modal>
  );
}

function Modal({ title, children, onClose }) {
  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div className="modal" onMouseDown={(e) => e.stopPropagation()}>
        <div className="modal-head">{title}</div>
        <div className="modal-body">{children}</div>
      </div>
    </div>
  );
}
