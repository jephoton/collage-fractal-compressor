# How work is split on this project

This project is a learning exercise in GPU programming for its author as well
as a hackathon entry. Some pieces are **author-owned**: the author writes them
by hand. Learning plan: #[[file:docs/learning/track.md]]

## Author-owned (never implement these)

| File / item | What agents may do |
|---|---|
| `src/core/decoder.ts` body | Create the file once with the exported signature, a doc comment, and a body that throws `new Error("not implemented: author-owned")`. Write `decoder.test.ts` (including properties) first. |
| `src/gpu/shaders/decode.wgsl` | Create once with the bindings, entry-point signature and a comment block explaining inputs/outputs; leave the body empty. Write the host code in `src/gpu/decoder.ts` and the self-test cases. |
| Least-squares derivation | Nothing. When implementing `fit.ts`, add a property test against a brute-force minimiser so the author can check their derivation. |

A `PreToolUse` hook blocks agent writes to these files once they exist. If a
write is blocked, do not work around it (no shell writes, no renames): report
that the task is waiting for the author and move to the next task.

When running all tasks of a spec, skip author-owned tasks and list them as
"waiting for author" in the summary.

## Explain, don't just write

For anything in `src/gpu/shaders/`, comment the *why*: workgroup size, what is
in workgroup memory and its size, where barriers are needed, how the reduction
picks a winner. The author must be able to explain `search.wgsl` in the video.

## Order of work

Follow the brief's milestones. Specs, in order (seeds in
`docs/kiro/spec-seeds.md`): `core-codec` → `confidence-study` → `gpu-encoder`
→ `gpu-decoder` → `adaptive-blocks` → `effects` → `colour` → `product-ui` → `deploy`
(revised by decisions 0005 and 0007). Each spec's design should cite brief sections instead of restating them.

## Keeping docs current

After each completed spec task: update `docs/current-state.md` (status, next
step, known issues). When a spec or milestone closes, or the plan is re-cut,
update the status column of `docs/roadmap.md` (relative order only, no dates;
the submission deadline is the only fixed date). When the author reports a
learning exercise done, update its row in `docs/learning/track.md`. Record significant design changes as new files in
`docs/decisions/`. When a Kiro feature was used in a notable way (a hook caught
something, a property test found a bug, MCP enabled a check), add an entry to
`docs/kiro/usage-journal.md`.
