import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  makeRng, thinPath, walkDrift, walkToward, walkAncestors, walkDescendants,
  runWalk, walkNames, describeWalk, MAX_LINEAGE_HOPS,
} from '../src/lib/walks.js';

// A tiny behaviour space: sounds on a line, similarity falls off with distance.
const LINE = Array.from({ length: 40 }, (_, i) => ({ id: `s${i}`, label: `sound ${i}`, previewUrl: `u${i}`, x: i }));
const byId = Object.fromEntries(LINE.map((s) => [s.id, s]));
const lineFetchers = {
  neighbours: async (id, k = 24) => {
    const me = byId[id];
    return LINE.filter((s) => s.id !== id)
      .map((s) => ({ ...s, similarity: 1 - Math.abs(s.x - me.x) / LINE.length }))
      .sort((a, b) => b.similarity - a.similarity)
      .slice(0, Math.min(k, 24)); // a small reach, so far-apart sounds really are out of sight
  },
};

test('rng is deterministic for a seed', () => {
  const a = makeRng(42); const b = makeRng(42); const c = makeRng(43);
  const sa = [a(), a(), a()]; const sb = [b(), b(), b()];
  assert.deepEqual(sa, sb);
  assert.notDeepEqual(sa, [c(), c(), c()]);
  for (const v of sa) assert.ok(v >= 0 && v < 1);
});

test('thinPath keeps both ends and spaces evenly', () => {
  const p = Array.from({ length: 33 }, (_, i) => i);
  assert.deepEqual(thinPath(p, 5), [0, 8, 16, 24, 32]);
  assert.deepEqual(thinPath([1, 2, 3], 8), [1, 2, 3]);
  assert.deepEqual(thinPath(p, 1), [0]);
});

test('drift never revisits, starts at the seed, moves gradually', async () => {
  const seed = byId.s20;
  const path = await walkDrift({ seed, steps: 8, jump: 1, rng: makeRng(1), fetchers: lineFetchers });
  assert.equal(path.length, 8);
  assert.equal(path[0].id, 's20');
  assert.equal(new Set(path.map((s) => s.id)).size, 8);
  // jump 1 → each hop is among the 3 nearest unvisited sounds, so hops stay small
  const hops = path.slice(1).map((s, i) => Math.abs(s.x - path[i].x));
  assert.ok(Math.max(...hops) <= 3, `a hop was too far: ${path.map((s) => s.x)}`);
});

test('drift travels: it leans away from the seed instead of wandering around it', async () => {
  for (let seedN = 1; seedN <= 12; seedN++) {
    const path = await walkDrift({ seed: byId.s20, steps: 8, jump: 3, rng: makeRng(seedN), fetchers: lineFetchers });
    const reach = Math.abs(path[path.length - 1].x - 20);
    assert.ok(reach >= 8, `seed ${seedN} only got ${reach} away: ${path.map((s) => s.x)}`);
    // …and while the seed's own neighbour list can still tell (within 12 on this
    // line), no step comes back toward it.
    const dist = path.map((s) => Math.abs(s.x - 20));
    for (let i = 1; i < dist.length; i++) {
      if (dist[i - 1] <= 12) assert.ok(dist[i] >= dist[i - 1], `seed ${seedN} stepped back: ${path.map((s) => s.x)}`);
    }
  }
});

test('drift with a bigger jump takes bigger steps, and the same rng seed repeats', async () => {
  const seed = byId.s20;
  const a = await walkDrift({ seed, steps: 6, jump: 6, rng: makeRng(7), fetchers: lineFetchers });
  const b = await walkDrift({ seed, steps: 6, jump: 6, rng: makeRng(7), fetchers: lineFetchers });
  assert.deepEqual(a.map((s) => s.id), b.map((s) => s.id));
  assert.ok(Math.abs(a[1].x - a[0].x) >= 3);
});

test('drift stops early when the space runs out', async () => {
  const tiny = {
    neighbours: async () => [{ id: 'only', similarity: 0.9, previewUrl: null }],
  };
  const path = await walkDrift({ seed: { id: 'seed', previewUrl: null }, steps: 8, jump: 1, rng: makeRng(1), fetchers: tiny });
  assert.deepEqual(path.map((s) => s.id), ['seed', 'only']);
});

test('toward ends on the target and gets monotonically closer', async () => {
  const seed = byId.s5; const target = byId.s30;
  const path = await walkToward({ seed, target, steps: 8, rng: makeRng(3), fetchers: lineFetchers });
  assert.equal(path.length, 8);
  assert.equal(path[0].id, 's5');
  assert.equal(path[path.length - 1].id, 's30');
  for (let i = 1; i < path.length; i++) assert.ok(path[i].x > path[i - 1].x, `step ${i} went backwards`);
});

test('toward still arrives when the two sounds are out of each other\'s sight', async () => {
  // s2 and s38 share no neighbours within reach 24/2: the walk leaves one, arrives at the other.
  const narrow = { neighbours: async (id) => (await lineFetchers.neighbours(id)).slice(0, 6) };
  for (let seedN = 1; seedN < 6; seedN++) {
    const path = await walkToward({ seed: byId.s2, target: byId.s38, steps: 8, rng: makeRng(seedN), fetchers: narrow });
    assert.equal(path.length, 8);
    assert.equal(path[0].id, 's2');
    assert.equal(path[7].id, 's38');
    assert.equal(new Set(path.map((s) => s.id)).size, 8);
    // first half stays near the seed, second half near the target
    assert.ok(path[1].x < 20 && path[6].x > 20);
  }
});

test('toward is repeatable for a seed, across several seeds', async () => {
  for (let seedN = 1; seedN < 8; seedN++) {
    const a = await walkToward({ seed: byId.s5, target: byId.s30, steps: 9, rng: makeRng(seedN), fetchers: lineFetchers });
    const b = await walkToward({ seed: byId.s5, target: byId.s30, steps: 9, rng: makeRng(seedN), fetchers: lineFetchers });
    assert.deepEqual(a.map((s) => s.id), b.map((s) => s.id));
    for (let i = 1; i < a.length; i++) assert.ok(a[i].x > a[i - 1].x, `seed ${seedN}: step ${i} went backwards (${a.map((s) => s.x)})`);
  }
});

test('toward with the seed as target is just the seed', async () => {
  const path = await walkToward({ seed: byId.s5, target: byId.s5, steps: 8, rng: makeRng(3), fetchers: lineFetchers });
  assert.deepEqual(path.map((s) => s.id), ['s5']);
});

// A small tree: root -> a -> b -> leaf, with a side branch a -> c.
const TREE = {
  root: { parents: [], children: [{ id: 'a' }] },
  a: { parents: [{ id: 'root' }], children: [{ id: 'b' }, { id: 'c' }] },
  b: { parents: [{ id: 'a' }], children: [{ id: 'leaf' }] },
  c: { parents: [{ id: 'a' }], children: [] },
  leaf: { parents: [{ id: 'b' }], children: [] },
};
const resolved = [];
const treeFetchers = {
  neighborhood: async (id) => TREE[id] || { parents: [], children: [] },
  sound: async (id) => { resolved.push(id); return { id, label: `L-${id}`, previewUrl: `p-${id}`, duration: 1 }; },
};

test('ancestors run oldest first and end on the seed, resolving bare nodes', async () => {
  resolved.length = 0;
  const seed = { id: 'leaf', label: 'leaf', previewUrl: 'p-leaf' };
  const path = await walkAncestors({ seed, steps: 8, rng: makeRng(1), fetchers: treeFetchers });
  assert.deepEqual(path.map((s) => s.id), ['root', 'a', 'b', 'leaf']);
  assert.equal(path[0].previewUrl, 'p-root');
  assert.ok(!resolved.includes('leaf'), 'the seed already had a preview and must not be re-fetched');
});

test('ancestors are thinned to the requested number of steps', async () => {
  const seed = { id: 'leaf', label: 'leaf', previewUrl: 'p-leaf' };
  const path = await walkAncestors({ seed, steps: 2, rng: makeRng(1), fetchers: treeFetchers });
  assert.deepEqual(path.map((s) => s.id), ['root', 'leaf']);
});

test('descendants follow one branch, chosen by the rng, and re-roll can pick another', async () => {
  const seed = { id: 'a', label: 'a', previewUrl: 'p-a' };
  const seen = new Set();
  for (let s = 1; s < 20; s++) {
    const path = await walkDescendants({ seed, steps: 8, rng: makeRng(s), fetchers: treeFetchers });
    assert.equal(path[0].id, 'a');
    seen.add(path.map((x) => x.id).join('>'));
  }
  assert.ok(seen.has('a>b>leaf'));
  assert.ok(seen.has('a>c'));
});

test('a lineage walk cannot loop forever on a cyclic graph', async () => {
  const cyclic = {
    neighborhood: async (id) => ({ parents: [{ id: id === 'x' ? 'y' : 'x' }], children: [] }),
    sound: async (id) => ({ id, previewUrl: null }),
  };
  const path = await walkAncestors({ seed: { id: 'x', previewUrl: null }, steps: 16, rng: makeRng(1), fetchers: cyclic });
  assert.ok(path.length <= MAX_LINEAGE_HOPS + 1);
  assert.deepEqual(path.map((s) => s.id), ['y', 'x']);
});

test('runWalk dispatches by mode and reports the rng seed it used', async () => {
  const seed = byId.s10;
  const r1 = await runWalk({ mode: 'drift', seed, steps: 4, jump: 2, fetchers: lineFetchers });
  assert.equal(r1.path.length, 4);
  assert.equal(typeof r1.rngSeed, 'number');
  const r2 = await runWalk({ mode: 'drift', seed, steps: 4, jump: 2, rngSeed: r1.rngSeed, fetchers: lineFetchers });
  assert.deepEqual(r2.path.map((s) => s.id), r1.path.map((s) => s.id));
});

test('walkNames are unique against the kit and strip an old _wN suffix', () => {
  assert.deepEqual(walkNames('kick', 3), ['kick_w1', 'kick_w2', 'kick_w3']);
  const taken = new Set(['kick_w2']);
  assert.deepEqual(walkNames('kick', 3, taken), ['kick2_w1', 'kick2_w2', 'kick2_w3']);
  assert.deepEqual(walkNames('kick_w4', 2), ['kick_w1', 'kick_w2']);
  assert.equal(walkNames('', 1)[0], 'walk_w1');
});

test('describeWalk reads naturally per mode', () => {
  assert.equal(describeWalk({ mode: 'drift', seedLabel: 'kick', count: 8 }), '8-step timbre drift from kick');
  assert.equal(describeWalk({ mode: 'toward', seedLabel: 'kick', targetLabel: 'pad', count: 8 }), '8 steps from kick toward pad');
  assert.equal(describeWalk({ mode: 'ancestors', seedLabel: 'kick', count: 5 }), '4 ancestors leading to kick, oldest first');
  assert.equal(describeWalk({ mode: 'descendants', seedLabel: 'kick', count: 5 }), 'kick and 4 of its descendants');
});
