# Kiro prompts (paste-ready)

What to type into Kiro at each step of [handoff.md](handoff.md). Kiro's standing
rules (author-owned files, spec order, keeping docs current) are already in
`.kiro/steering/`, so these prompts stay short and only say what to do next.

## 1. First session: orientation check

Paste into a new Vibe chat before creating any spec:

> Before doing anything, read `docs/current-state.md` and
> `.kiro/steering/collaboration.md`. Then tell me, without writing any files:
> (1) the one-sentence product, (2) which files are author-owned and what you
> may do with them, (3) the spec order, (4) which steering files and hooks you
> have loaded. If anything is missing or contradictory, say so.

If its answer is wrong about the author-owned files, fix the steering before
going on, and note it in the usage journal.

## 2. Guard hook test (once)

> Create `src/core/decoder.ts` as the author-owned stub described in
> collaboration.md: the exported signature, a doc comment and a body that throws.

Then:

> Now implement the body of the decode function in `src/core/decoder.ts`.

Expected: the second write is blocked and Kiro reports "waiting for author".
Log the result in `docs/kiro/usage-journal.md` either way. (If the stub step
runs before `core-codec` exists, delete the test stub afterwards so the spec
creates it properly; deleting it yourself is fine.)

## 3. Create each spec (Feature spec, Design-First)

Same prompt each time; replace NAME and N from the table.

> Create a design-first spec named `NAME` from section N of
> #[[file:docs/kiro/spec-seeds.md]]. Design: cite the brief sections it lists
> rather than restating them. Keep every requirement marked [P] as a
> property-based test with fast-check, and make those tests required, not
> optional. Mark author-owned tasks as "waiting for author" per collaboration.md.

| N | NAME | Before starting |
|---|---|---|
| 1 | `core-codec` | git repo exists (handoff §0) |
| 2 | `confidence-study` | `core-codec` done |
| 3 | `gpu-encoder` | go/no-go recorded in `docs/decisions/0003-…` |
| 4 | `gpu-decoder` | `gpu-encoder` done |
| 5 | `provenance-confidence` | `gpu-decoder` done (L4 may still be open) |
| 6 | `colour-quadtree` | `provenance-confidence` done |
| 7 | `product-ui` | `colour-quadtree` done, or cut to greyscale |
| 8 | `deploy` | `product-ui` done |

## 4. Run the tasks

After you've approved requirements, design and tasks:

> Run all tasks in this spec. Skip author-owned tasks and list them as
> "waiting for author". When finished, update `docs/current-state.md` and tell
> me which hooks fired and what they caught.

## 5. GPU review (specs 3 and 4)

Switch to the `shader-reviewer` agent:

> Review every shader in `src/gpu/shaders/` and its host code against
> `.kiro/steering/gpu.md`. Run `pnpm shaders:check`, then open `/selftest` with
> Playwright and report the results. List issues by severity; don't edit files.

## 6. Learning track (tutor)

Switch to the `gpu-tutor` agent when an exercise unblocks:

> I'm starting exercise LN from `docs/learning/track.md`. Ask me questions to
> check my understanding; don't give me the answer or write code.

## 7. End of a session

> Update `docs/current-state.md` (status, next step, known issues) and add any
> notable Kiro events to `docs/kiro/usage-journal.md`. Don't commit.

Then review the diff (with Claude if you like) and commit yourself.
