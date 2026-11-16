# Walks — a path of sounds as one block

A walk turns one kit sound into a **sequence** of sounds, by following the platform's own
structure. It is the "walk block" from the blocks-for-Strudel design conversation
(November 2026), built first as a kit feature so it works in the text editor today and
can be wrapped by a block editor later.

## What it does

On any kit chip, **⤳** opens the walk panel. Pick a mode, press **Walk**, and the path
appears as a strip of spectrograms you can click to audition or hear in sequence.
**Add + insert** pins the sounds into the kit and writes the pattern.

| Mode | Path | What you hear |
| --- | --- | --- |
| Timbre drift | Repeated nearest-neighbour hops in the search encoder's embedding space, leaning away from the start | A gradual timbral shift |
| Toward a sound | From this sound to another kit sound | A morph between two of your sounds |
| Ancestors | Up the evolutionary tree, oldest first, ending on the sound | How the sound came to be, stepping stones and jumps included |
| Descendants | Down the tree, one branch | What the sound became |

In the kit a walk is **one block chip**: ▶ hears it, the name copies its pattern, ▤ reopens
the panel, × removes all of it. In the code it is ordinary Strudel:

    s("<kick_w1 kick_w2 kick_w3 kick_w4 kick_w5 kick_w6 kick_w7 kick_w8>")

## Decisions

1. **Resolved once, pinned by id.** A walk is computed when you press Walk and stored as
   kit entries (`walk: { id, step, of, mode, seedName, rngSeed, description }` on each).
   The pattern only names kit entries, so a saved composition plays the same sounds every
   time. Nothing is looked up when the pattern runs.
2. **Re-roll is explicit.** It resolves a new path with a new random seed. Replacing a
   pinned walk keeps its kit names, so code that already plays it picks up the new sounds
   without an edit.
3. **Archive neighbours only.** Every step is a sound that already exists. Generating a
   new variation (mutate and render a genome) is a separate, metered idea and not here.
4. **Long lineages are thinned.** A lineage walk climbs up to 32 generations, then keeps
   N evenly spaced points including both ends.
5. **Branching follows the random seed.** At a fork (two parents, several children) the
   seed picks one branch for the whole walk; re-roll explores another.
6. **Walk steps are ordinary kit entries** to every other consumer: the samples map,
   save and open, trajectory snapshots, Ableton stems. Only the chip row groups them.
7. **Drift leans away from the seed.** A plain random neighbour walk doubles back and
   wanders around its start. Each hop sets aside candidates that are more like the seed
   than the current sound, then picks between the two least like it.
8. **Toward grows from both ends.** The backend can only rank sounds by similarity to one
   sound, top 100. A far-away seed is not on the target's list, so there is no direction
   to follow. One frontier leaves the seed and one leaves the target, and each hop steers
   toward the other where their lists overlap, aiming at evenly spaced progress. Close
   sounds give a smooth morph. Distant ones give "leave A, arrive at B" with a jump in
   the middle.

## Where the code is

- `src/lib/walks.js` — the algorithms, naming and descriptions. Pure: data arrives
  through `fetchers`, so `npm test` runs them without a backend.
- `src/lib/api.js` — `walkFetchers()`, `fetchNeighborhood()`, `fetchSound()`.
- `src/components/WalkPanel.jsx` — the panel and the spectrogram strip.
- `src/App.jsx` — kit grouping, pinning (`commitWalk`), code insertion, sequence audition.
- `src/lib/environments.js` — `walkSnippet()` on the Strudel environment. An environment
  without it can still pin a walk; it just cannot insert a pattern for it.
- `test/walks.test.mjs` — unit tests over a synthetic line-shaped space and a small tree.

## Backend it relies on (kromosynth-recommend, all public, no new endpoints)

- `POST /api/exploration/search/embedding` with `query.kind = "sound"`: ranked neighbours.
- `GET /api/community/tree/neighborhood/:id?depth=1`: parents and children.
- `GET /api/sounds/:id`: resolves a bare tree node to a preview URL, duration and run id.

## Known limits

- A sound newer than the last embedding backfill has no vector, so drift and toward cannot
  start from it. The panel says so. Seen on real data on 2026-11-16 with that month's sounds.

- Lineage walks only see sounds that have a node in the community tree. Under lazy sound
  creation that means adopted sounds, so many lineages are short. Reading ancestors from
  the genome archive instead would need a new endpoint.
- A walk step has no per-step render settings. Steps without a pre-rendered preview are
  rendered on demand at default settings, one at a time.
- Each drift hop is one search request, so an 8-step drift is 7 requests in sequence.
  Precomputed neighbour lists per sound would make it one.
- Csound can pin a walk but has no inserted pattern yet.

## Next, if this proves useful

- The block editor itself: Blockly as a view of a whitelisted Strudel subset, with the
  text as source of truth. A walk is already the shape of a block (inputs: seed, mode,
  steps; output: a sequence).
- A sound block with a spectrogram thumbnail and hover preview. `WalkStep` is that
  thumbnail.
- On-demand variations as a metered walk mode.
