/**
 * Walks — a path of sounds, pinned to concrete sound ids.
 *
 * The idea (from the "blocks for Strudel" design conversation): a block that walks a
 * path through the platform's own structure and hands back a SEQUENCE of sounds,
 * instead of one sound. Two kinds of structure give two kinds of walk:
 *
 *   - behaviour space: neighbours are similar by definition, so a walk through it
 *     is a gradual timbral shift ("drift"), or a morph between two kit sounds
 *     ("toward");
 *   - lineage: the evolutionary tree. Ancestors are stepping stones — often quite
 *     different from their descendants — so a walk up the tree is a way to HEAR how
 *     a sound came to be, jumps included; a walk down it is what the sound became.
 *
 * REPRODUCIBILITY is the rule that shapes everything here. A walk is resolved ONCE,
 * to a list of sound ids, and that list is what goes into the kit and gets saved
 * with the composition. The pattern code only ever names kit entries, so a saved
 * piece plays the same sounds every time; "re-roll" is an explicit action that
 * resolves a new list (a different random seed → different tie-breaks / branches).
 *
 * The algorithms take their data through `fetchers`, so they are pure and testable
 * without a backend:
 *   neighbours(id, k)   -> up to k sounds ranked by similarity to `id` (nearest first)
 *   neighborhood(id)    -> { parents: [...], children: [...] } one step in the tree
 *   sound(id)           -> a normalised sound (previewUrl, duration, label, …)
 * See `walkFetchers()` in api.js for the real ones.
 */

export const WALK_MODES = [
  {
    id: 'drift',
    label: 'Timbre drift',
    explain: 'Each step moves to a sound close to the one before it, so the timbre shifts gradually.',
  },
  {
    id: 'toward',
    label: 'Toward a sound',
    explain: 'Steps from this sound to another kit sound, picking neighbours that get closer to it.',
  },
  {
    id: 'ancestors',
    label: 'Ancestors',
    explain: 'How this sound came to be: its ancestors in the evolutionary tree, oldest first.',
  },
  {
    id: 'descendants',
    label: 'Descendants',
    explain: 'What this sound became: a chain of its children, one branch at a time.',
  },
];

export const WALK_DEFAULTS = { mode: 'drift', steps: 8, jump: 2 };
export const WALK_LIMITS = { steps: [2, 16], jump: [1, 10] };

// How far up or down the tree a lineage walk climbs before thinning. Lineages can
// be very long; past this the path is thinned to `steps` evenly spaced points.
export const MAX_LINEAGE_HOPS = 32;

// Neighbours asked for per sound. A toward-walk needs the widest lists the backend
// gives (100), since it only makes progress where two lists overlap.
export const DRIFT_TOP_K = 24;
export const TOWARD_TOP_K = 100;

/** Small deterministic PRNG (mulberry32), so a walk can be re-rolled on purpose. */
export function makeRng(seed) {
  let a = (seed >>> 0) || 1;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function randomSeed() {
  return (Math.random() * 0xFFFFFFFF) >>> 0;
}

function clampInt(v, [lo, hi], dflt) {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) return dflt;
  return Math.max(lo, Math.min(hi, n));
}

/**
 * Thin a path to at most `n` points, keeping both ends. The chat's rule for long
 * lineages: "N evenly spaced points" rather than the first N.
 */
export function thinPath(path, n) {
  if (!Array.isArray(path) || path.length <= n) return path;
  if (n <= 1) return [path[0]];
  const out = [];
  for (let i = 0; i < n; i++) {
    out.push(path[Math.round((i * (path.length - 1)) / (n - 1))]);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Behaviour-space walks
// ---------------------------------------------------------------------------

/**
 * Drift: repeated nearest-neighbour hops, never revisiting a sound.
 *
 * `jump` is how far each step moves: 1 picks among the three nearest unvisited
 * neighbours, 5 picks among the 5th–7th nearest, and so on.
 *
 * Within that window the pick LEANS AWAY FROM THE SEED. A plain random pick is a
 * random walk, and a random walk doubles back: the path wanders around its
 * starting point instead of going anywhere, which is not what "the timbre shifts
 * gradually" promises. So the three candidates are ordered by how unlike the seed
 * they are (sounds off the seed's own neighbour list count as furthest), anything
 * more like the seed than the current sound is set aside, and the rng — the part
 * re-roll changes — chooses between the two most unlike it that remain.
 */
export async function walkDrift({ seed, steps, jump, rng, fetchers, onProgress }) {
  const n = clampInt(steps, WALK_LIMITS.steps, WALK_DEFAULTS.steps);
  const j = clampInt(jump, WALK_LIMITS.jump, WALK_DEFAULTS.jump);
  const path = [seed];
  const visited = new Set([seed.id]);
  let current = seed;
  let toSeed = null; // id -> similarity to the seed, from the first fetch
  for (let i = 1; i < n; i++) {
    onProgress?.(`step ${i} of ${n - 1}…`);
    const all = (await fetchers.neighbours(current.id, DRIFT_TOP_K)).filter((s) => s?.id);
    if (!toSeed) toSeed = new Map(all.map((s) => [s.id, s.similarity ?? 0]));
    const ranked = all.filter((s) => !visited.has(s.id));
    if (!ranked.length) break;
    const start = Math.min(j - 1, ranked.length - 1);
    const away = (s) => (toSeed.has(s.id) ? toSeed.get(s.id) : -1);
    const window = ranked.slice(start, start + 3).sort((a, b) => away(a) - away(b));
    // Never a candidate MORE like the seed than where we already are, when there
    // is any other: that is exactly the step back this ordering exists to avoid.
    const here = current === seed ? 1 : away(current);
    const onward = window.filter((s) => away(s) <= here);
    const pool = onward.length ? onward : window;
    const next = pool[Math.min(pool.length - 1, rng() < 0.7 ? 0 : 1)];
    path.push(next);
    visited.add(next.id);
    current = next;
  }
  return path;
}

/**
 * Toward: from `seed` to `target`, ending ON the target.
 *
 * The backend can only answer "rank sounds by similarity to this one" (top 100),
 * so there is no global direction to follow: a seed far from the target does not
 * appear in the target's neighbour list at all. The walk is therefore grown from
 * BOTH ends — one frontier leaves the seed, the other leaves the target — and each
 * hop steers toward the opposite frontier whenever the two neighbour lists
 * overlap. Close sounds give a smooth morph; distant ones give "leave A … arrive
 * at B" with the jump in the middle, which is the honest shape of that path.
 *
 * Where the lists do overlap, a hop aims at EVENLY SPACED progress rather than
 * "as close as possible": closest-first reaches the other side in a hop or two
 * and then dithers around it, which is not a morph.
 */
export async function walkToward({ seed, target, steps, rng, fetchers, onProgress }) {
  const n = clampInt(steps, WALK_LIMITS.steps, WALK_DEFAULTS.steps);
  if (!target || target.id === seed.id) return [seed];

  // Neighbour lists, fetched once per sound: the ranked list and an id → similarity map.
  const lists = new Map();
  const listOf = async (id) => {
    if (!lists.has(id)) {
      const ranked = (await fetchers.neighbours(id, TOWARD_TOP_K)).filter((s) => s?.id);
      lists.set(id, { ranked, sim: new Map(ranked.map((s) => [s.id, s.similarity ?? 0])) });
    }
    return lists.get(id);
  };

  const front = [seed];   // grows away from the seed
  const back = [target];  // grows away from the target (reversed at the end)
  const visited = new Set([seed.id, target.id]);
  const total = n - 2;    // sounds to place between the two ends
  for (let placed = 0; placed < total; placed++) {
    onProgress?.(`step ${placed + 1} of ${total}…`);
    const side = front.length <= back.length ? front : back;
    const cur = side[side.length - 1];
    const other = (side === front ? back : front).slice(-1)[0];
    const [mine, theirs] = [await listOf(cur.id), await listOf(other.id)];
    const ranked = mine.ranked.filter((s) => !visited.has(s.id));
    if (!ranked.length) break;

    const known = ranked.filter((s) => theirs.sim.has(s.id));
    let next;
    if (known.length) {
      // Where `cur` stands relative to the other frontier; off its list = its edge.
      const edge = theirs.ranked.length ? theirs.ranked[theirs.ranked.length - 1].similarity ?? 0 : 0;
      const level = theirs.sim.has(cur.id) ? theirs.sim.get(cur.id) : edge;
      const remaining = total - placed; // hops left, this one included
      // A little rng in the stride is what re-roll changes.
      const want = level + ((1 - level) / (remaining + 1)) * (0.8 + 0.4 * rng());
      const ahead = known.filter((s) => theirs.sim.get(s.id) >= level);
      const pool = ahead.length ? ahead : known;
      // Closest to the wanted progress; between equals, the one nearer to `cur`,
      // so the hop doesn't leap past the other frontier.
      const cost = (s) => Math.abs(theirs.sim.get(s.id) - want) + 0.001 * (1 - (s.similarity ?? 0));
      next = pool.reduce((a, b) => (cost(b) < cost(a) ? b : a));
    } else {
      // The two neighbourhoods don't touch yet: a modest blind hop outward.
      next = ranked[Math.min(ranked.length - 1, 2 + Math.floor(rng() * 3))];
    }
    side.push(next);
    visited.add(next.id);
  }
  return [...front, ...back.reverse()];
}

// ---------------------------------------------------------------------------
// Lineage walks
// ---------------------------------------------------------------------------

async function climb({ seed, rng, fetchers, onProgress, pickFrom, label }) {
  const chain = [];
  const visited = new Set([seed.id]);
  let current = seed;
  for (let hop = 0; hop < MAX_LINEAGE_HOPS; hop++) {
    onProgress?.(`${label} ${hop + 1}…`);
    const nb = await fetchers.neighborhood(current.id);
    const options = (pickFrom(nb) || []).filter((s) => s?.id && !visited.has(s.id));
    if (!options.length) break;
    // Branching rule: a random option, fixed by the rng — so one walk follows one
    // branch consistently and re-roll explores another.
    const next = options[Math.floor(rng() * options.length)];
    chain.push(next);
    visited.add(next.id);
    current = next;
  }
  return chain;
}

/** Ancestors, oldest first, ending on the seed: "hear how this sound came to be". */
export async function walkAncestors({ seed, steps, rng, fetchers, onProgress }) {
  const n = clampInt(steps, WALK_LIMITS.steps, WALK_DEFAULTS.steps);
  const up = await climb({ seed, rng, fetchers, onProgress, pickFrom: (nb) => nb.parents, label: 'generation' });
  const path = [...up.reverse(), seed];
  return resolveAll(thinPath(path, n), fetchers, onProgress);
}

/** The seed first, then a chain of its children: "what this sound became". */
export async function walkDescendants({ seed, steps, rng, fetchers, onProgress }) {
  const n = clampInt(steps, WALK_LIMITS.steps, WALK_DEFAULTS.steps);
  const down = await climb({ seed, rng, fetchers, onProgress, pickFrom: (nb) => nb.children, label: 'generation' });
  const path = [seed, ...down];
  return resolveAll(thinPath(path, n), fetchers, onProgress);
}

// Tree nodes come back as bare {id, name, class…}; the kit needs preview URLs,
// durations and run ids, so each one is resolved to a full sound. Entries that
// already carry a previewUrl (the seed, search results) are left alone.
async function resolveAll(path, fetchers, onProgress) {
  onProgress?.('loading the sounds…');
  return Promise.all(path.map(async (s) => {
    if (s.previewUrl !== undefined || !fetchers.sound) return s;
    try {
      const full = await fetchers.sound(s.id);
      return full ? { ...s, ...full } : s;
    } catch {
      return s;
    }
  }));
}

// ---------------------------------------------------------------------------
// Entry point + naming + code
// ---------------------------------------------------------------------------

/**
 * Run a walk. Returns { path, seed: rngSeed } where `path` is a list of sounds
 * (the seed sound first for drift/toward/descendants, last for ancestors).
 */
export async function runWalk({ mode, seed, target, steps, jump, rngSeed, fetchers, onProgress }) {
  const rs = rngSeed ?? randomSeed();
  const rng = makeRng(rs);
  const args = { seed, target, steps, jump, rng, fetchers, onProgress };
  let path;
  switch (mode) {
    case 'toward': path = await walkToward(args); break;
    case 'ancestors': path = await walkAncestors(args); break;
    case 'descendants': path = await walkDescendants(args); break;
    case 'drift':
    default: path = await walkDrift(args); break;
  }
  return { path, rngSeed: rs };
}

/**
 * Kit names for a walk: `<base>_w1 … _wN`, with a base that collides with nothing
 * in `taken`. Strudel-safe by construction when `baseName` is (it comes from a kit
 * entry, which already went through slugifySampleName).
 */
export function walkNames(baseName, count, taken = new Set()) {
  const stem = String(baseName || 'walk').replace(/_w\d+$/, '').slice(0, 18) || 'walk';
  const names = (b) => Array.from({ length: count }, (_, i) => `${b}_w${i + 1}`);
  let base = stem;
  let k = 2;
  while (names(base).some((nm) => taken.has(nm))) base = `${stem}${k++}`;
  return names(base);
}

/** One-line description of a walk, for chips, comments and snapshots. */
export function describeWalk({ mode, seedLabel, targetLabel, count }) {
  const m = WALK_MODES.find((x) => x.id === mode) || WALK_MODES[0];
  switch (m.id) {
    case 'toward': return `${count} steps from ${seedLabel} toward ${targetLabel || 'a sound'}`;
    case 'ancestors': return `${count - 1} ancestors leading to ${seedLabel}, oldest first`;
    case 'descendants': return `${seedLabel} and ${count - 1} of its descendants`;
    default: return `${count}-step timbre drift from ${seedLabel}`;
  }
}
