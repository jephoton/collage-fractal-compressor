# Design brief: Setun × BitNet (a ternary computer that runs a ternary neural net)

> Kiroween 2026, **Resurrection** category. Working title: **Setun-K**.
> Status: candidate, not yet chosen. Companion brief: [fractal-webgpu.md](fractal-webgpu.md).

## 1. One-paragraph pitch

In 1958 a small team at Moscow State University led by Nikolay Brusentsov built
**Setun**, a computer that counted in **balanced ternary** (digits −1, 0, +1)
instead of binary. About 50 were made before production stopped in the 1960s,
and ternary computing died. In 2024, Microsoft researchers showed that large
language models can be trained with every weight restricted to **−1, 0 or +1**
(BitNet b1.58), so the core operation needs no multiplication: each input is
added, subtracted or skipped. That is what a ternary machine does natively.
**Setun-K** is a Setun-inspired ternary computer, emulated in Rust and running
in your browser via WebAssembly, executing a hand-written ternary program that
recognises digits you draw, using a network trained BitNet-style. The frontier
of efficient AI turns out to be a 1958 idea.

## 2. What you will learn (the reason to pick this one)

| Area | What you'll actually understand afterwards | Where it shows up |
|---|---|---|
| Number systems | Balanced ternary arithmetic, carries, why negation is free and truncation rounds | §5.1 |
| Computer architecture | Designing an instruction set and its encoding, registers, addressing, branches | §6.3 |
| Emulators | Fetch–decode–execute, traps, cycle accounting, determinism | §6.4 |
| Assemblers | Two-pass assembly, symbol tables, error reporting | §6.5 |
| Bit tricks | Storing trits as two bit-planes; bit-parallel ternary logic; popcount | §5.2 |
| Low-bit ML (live research area) | Quantisation-aware training, the straight-through estimator, absmean ternarisation, integer-only inference | §7 |
| Rust → WASM | wasm-bindgen, passing memory between Rust and JS | §6.6 |

This is the more "current" of the two briefs: the history leads straight into
how cheap AI models are being built now. The trade-off is more moving parts
(VM, assembler, training, UI) and a tighter fit for the deadline.

## 3. Scope and honesty rules

**In (MVP):** ternary core library, Setun-K VM, assembler, training pipeline
with an integer reference model, a hand-written inference program, WASM build,
web UI (draw a digit, run the machine, inspect it).

**Out:** a real LLM, hardware, cycle-accurate emulation of the 1958 Setun.

**Say plainly in the README and video:**
- Setun-K is **Setun-inspired**, not a faithful Setun emulator. The original
  had 81 words of fast memory (18 trits each) plus 1,944 words on a magnetic
  drum, far too little for a neural net. Secondary sources disagree on its exact
  instruction encoding, so we don't claim fidelity. Setun-K is "what if Setun
  had kept evolving", with a bigger memory and one vector instruction.
- Real BitNet runs on binary GPUs/CPUs. We show the *natural fit*, not a speed-up.

## 4. Background in five minutes

- **Balanced ternary:** each digit (trit) is −1, 0 or +1 (written `-`, `0`, `+`).
  `+0-` = 9 − 1 = 8. There's no sign bit: a number is negative if its leading
  non-zero trit is `-`.
- **BitNet b1.58** (Ma et al., 2024, "The Era of 1-bit LLMs"): weights are
  quantised by dividing by their mean absolute value and rounding to the nearest
  of {−1, 0, +1} ("absmean"); activations are 8-bit integers. During training,
  full-precision "shadow" weights are kept, and the rounding step is treated as
  the identity when computing gradients (the **straight-through estimator**).
- **So:** a neuron's sum Σ wᵢ·xᵢ with wᵢ ∈ {−1, 0, +1} is just "add the xᵢ where
  w is +, subtract where w is −, skip where w is 0".

## 5. The maths you need (and should do by hand)

### 5.1 Balanced ternary arithmetic

- An n-trit word holds integers in ±(3ⁿ − 1)/2. **18 trits: ±193,710,244.**
  **9 trits: ±9,841** (3⁹ = 19,683 values).
- **Negation:** flip every trit. No two's complement, no special cases.
- **Addition, trit by trit with carry c ∈ {−1, 0, +1}:** t = a + b + c ∈ [−3, 3].
  If t > 1: digit t − 3, carry +1. If t < −1: digit t + 3, carry −1. Else digit
  t, carry 0.
- **Shifting:** left by k = ×3ᵏ. Right by k (dropping the k lowest trits) =
  **round to nearest** of x / 3ᵏ, with no ties possible because 3ᵏ is odd. This
  gives us a free, exact requantiser (§7.3).
- **Comparison:** sign of a − b = leading non-zero trit.

### 5.2 Two bit-planes per word

Store a word as two masks `p` (trits that are +1) and `n` (trits that are −1),
with `p & n == 0`. Value of trit i = pᵢ − nᵢ. Then, bit-parallel across all 18 trits:

```
negate(a)        = (a.n, a.p)                                   // swap planes
min(a, b)        = (a.p & b.p,  a.n | b.n)                      // ternary AND (Kleene)
max(a, b)        = (a.p | b.p,  a.n & b.n)                      // ternary OR
tmul(a, b)       = ((a.p&b.p)|(a.n&b.n),  (a.p&b.n)|(a.n&b.p))  // trit-wise product
dot(a, b) (both ternary) = popcount(tmul.p) − popcount(tmul.n)
```

The last line is how a fully ternary network (stretch goal) computes a dot
product of 18 weight–activation pairs in a handful of bit operations.

### 5.3 Self-check questions

1. Why does dropping the low trit round to nearest, while dropping the low bit
   of a binary number floors?
2. Why can the network's per-layer scale factors be ignored at the final layer?
   (Hint: argmax.)
3. Why do you need the straight-through estimator at all?
4. Why does `tmul` need four ANDs and two ORs, while `min`/`max` need only one
   operation per plane?

## 6. Architecture

### 6.1 Components

```
crates/
  trit/         Trit, Word18 (two u32 planes), Word9; parse/format "+0-"; arithmetic; logic
  setun-vm/     registers, memory, decode, execute, traps, cycle and op counters
  setun-asm/    two-pass assembler: library + CLI (asm file -> memory image)
  setun-wasm/   wasm-bindgen API: load image, step, run(n), read registers/memory/trace
programs/       *.sasm: unit-test programs, mnist_scalar.sasm, mnist_tdot.sasm
train/          uv project (PyTorch): train.py, quant.py (integer reference), export.py
golden/         test images + expected logits from the integer reference
web/            Vite + TypeScript UI
```

### 6.2 Machine overview

- **Word:** 18 trits. **Address:** 9 trits, **balanced**: memory cells are
  numbered −9,841 … +9,841 (19,683 words). Program loads at address 0.
- **Registers:**
  - `A` accumulator (18 trits)
  - `F` index register (9 trits)
  - `G` vector pointer (9 trits, used by TDOT)
  - `C` program counter (9 trits)
  - `ω` (omega), one trit: the sign of the last ALU result
  (The original Setun also had an accumulator, an index register and a sign
  trit; names here are ours.)
- **Overflow:** any result outside ±193,710,244 traps and halts with a message.

### 6.3 Instruction format and set

One instruction per word:

```
trits 17..14  opcode   (4 trits: 81 possible)
trit  13      index    (-: ea = addr − F,  0: ea = addr,  +: ea = addr + F)
trits 12..9   reserved (must be 0)
trits  8..0   addr     (9-trit balanced)
```

| Mnemonic | Effect | Notes |
|---|---|---|
| `LDA m` / `STA m` | A ← M[ea] / M[ea] ← A | |
| `ADD m` / `SUB m` | A ← A ± M[ea] | sets ω |
| `NEG` | A ← −A | free in ternary |
| `MUL m` | A ← A × M[ea] | baseline only, to show the net never needs it |
| `SHT m` | shift A by ea trits; ea > 0 left, ea < 0 right (rounds) | the requantiser |
| `TMIN m` / `TMAX m` / `TMUL m` | trit-wise logic with M[ea] | §5.2 |
| `LTR` | ω ← lowest trit of A; A ← A with that trit dropped | scalar weight decoding |
| `LDF m` / `STF m` / `INF k` | F ← M[ea] / M[ea] ← F / F ← F + k | k is the immediate addr field |
| `LDG m` / `ING k` | G ← M[ea] / G ← G + k | |
| `JMP m` | C ← ea | |
| `BR3 m` | C ← ea + ω | **three-way branch**: lands on one of 3 consecutive words |
| `TST m` | ω ← sign(M[ea]) without changing A | |
| `TDOT m` | A ← A + Σᵢ₌₀..₁₇ trit_i(M[ea]) · M[G + i]; then G ← G + 18 | vector extension |
| `OUT` | append A to the output tape | logits go here |
| `HLT` / `NOP` | | |

Opcode numbers are assigned in the `isa-spec` (a table in the spec, generated
into both the VM and the assembler from one source to avoid drift).

### 6.4 VM behaviour

- Deterministic: same image + same input → identical trace and counters.
- Counters: instructions executed, additions/subtractions performed (TDOT counts
  each non-zero trit as one), multiplications (should be 0 for the net).
- `step()` returns a structured event (pc, instruction, registers before/after)
  for the UI trace.
- Traps: overflow, invalid opcode, reserved trits non-zero, address out of range,
  step limit exceeded.

### 6.5 Assembler syntax

```
; comments start with ';'
        ORG  0
start:  LDF  zero          ; F <- 0
loop:   LDA  w1+F          ; index modifier written as +F or -F
        ...
        BR3  case          ; jumps to case-1, case, or case+1 depending on ω
        JMP  neg_case      ; case-1   (ω = -)
case:   JMP  zero_case     ; case     (ω = 0)
        JMP  pos_case      ; case+1   (ω = +)
zero:   DW   0
k:      DW   t"+0-"        ; trit-string literal
SIZE    EQU  784
```

Two passes: collect labels, then encode. Errors carry line and column.
Output: a memory image (§6.7) plus a symbol map for the UI.

### 6.6 WASM API (sketch)

`load(image)`, `set_input(addr, words)`, `step()`, `run(max_steps)`,
`registers()`, `memory(range)`, `output()`, `counters()`, `reset()`.
Memory is exposed as two typed arrays (p-plane, n-plane) so the UI can render a
trit heat-map without per-cell calls.

### 6.7 Memory image format `.tmem` (JSON, v1)

```json
{ "version": 1,
  "segments": [ { "addr": 0, "words": ["000+0-...", "..."] } ],
  "symbols": { "start": 0, "w1": 1200 },
  "entry": 0 }
```

Words are 18-character trit strings, most significant trit first. Human-readable
on purpose: you can read the weights.

## 7. The network and its integer pipeline

### 7.1 Model

MLP for MNIST: **784 → 256 → 10**, ternary weights, integer activations, ReLU.

Memory budget (18 weights packed per word, rows padded to multiples of 18):
- Layer 1: 256 rows × 44 words (784 padded to 792) = 11,264 words
- Layer 2: 10 rows × 15 words (256 padded to 270) = 150 words
- Activations: 792 + 270 + 10 words; program and constants: a few hundred
- **Total ≈ 12,600 words, inside the 19,683-word address space.** (Fallback if
  tight: 784 → 128 → 10.)

### 7.2 The integer pipeline (this is the specification)

`train/quant.py` implements this exactly with Python integers; the VM must
reproduce its logits **bit for bit**.

1. Input: pixel p ∈ [0, 255] → x₀ = p >> 1 ∈ [0, 127]. (Pixels must be
   preprocessed like MNIST: digit centred by centre of mass in a 20×20 box
   inside 28×28. The UI must do the same or accuracy collapses.)
2. h = W̃₁ · x₀ (integers; |h| ≤ 784 × 127, far inside an 18-trit word).
3. h⁺ = max(h, 0); h_q = clip(round(h⁺ / 3^k₁), 0, 127). **Division by 3^k₁ is a
   right shift by k₁ trits** (round to nearest, §5.1).
4. logits = W̃₂ · h_q. Prediction = argmax(logits).

No floats anywhere at inference. The absmean scale γ of each layer is absorbed:
at layer 1 into the choice of k₁, at layer 2 it doesn't matter (argmax).

### 7.3 Training (quantisation-aware)

- Keep float shadow weights W. Forward pass uses W̃ = RoundClip(W / (mean|W| + ε), −1, 1)
  (absmean, as in BitNet b1.58), with the straight-through estimator for the gradient.
- Simulate step 3 exactly in the forward pass (shift-by-k₁ rounding and the clip),
  also with STE, so training sees the same arithmetic as the VM.
- k₁ is a hyperparameter: pick it by calibrating on the training set so h_q rarely clips.
- CPU training in PyTorch takes minutes for this size. Target ≥ 95% test accuracy
  for the **integer** model; report the real number, whatever it is.

### 7.4 Two inference programs (both written in Setun-K assembly)

- `mnist_scalar.sasm`: for each weight word, repeatedly `LTR` to peel off a
  trit, `BR3` to add / skip / subtract the activation. Shows a whole neural
  net running on add, subtract and branch.
- `mnist_tdot.sasm`: the same with `TDOT`, 18 weights per instruction.
- The UI shows the cycle counts side by side, and "multiplications: 0" for both.

## 8. Testing strategy

- **trit (proptest):** int → Word18 → int round-trip over the full range;
  add/sub/neg/shift match i64 arithmetic (with rounding for right shifts);
  min/max/tmul truth tables; formatting/parsing round-trip.
- **VM:** one test per instruction (including every trap); tiny programs
  (sum 1..n, factorial with MUL, a three-way branch table).
- **Assembler:** golden source → golden image; error messages for undefined
  labels, bad operands, out-of-range addresses.
- **End to end (the big one):** for 100 golden images, VM logits == Python
  integer reference logits, exactly. A Rust CLI runs the full 10,000-image test
  set; its accuracy must equal the Python integer model's accuracy exactly.

## 9. Milestones (relative order only)

| | Milestone | Done when |
|---|---|---|
| M0 | Repo scaffold, `trit` crate | Property tests pass |
| M1 | ISA spec table, VM core, assembler | Unit programs run; trap tests pass |
| M2 | Training, integer reference, export, golden vectors | Integer model accuracy recorded; `.tmem` weights load in the VM |
| M3 | `mnist_scalar.sasm` | End-to-end golden test passes |
| M4 | `TDOT` + `mnist_tdot.sasm` | Same logits as M3; cycle comparison recorded |
| M5 | WASM + web UI | Draw a digit → correct prediction; registers, trace, memory heat-map |
| M6 | Polish, video | Demo script §10 runs end to end |

**Cut line:** M0–M3 plus a UI that picks a test image (no drawing) is a valid
submission. Stretch after M6: fully ternary activations with a popcount `TTDOT`
(§5.2); a tiny character-level ternary model that generates text; Setun-70-style
stack instructions.

## 10. Demo script (video)

1. 15 s of history: Setun, 1958, ternary.
2. The trit-heat-map of memory: "these 200,000 trits are a neural network".
3. Draw a 7 → the machine runs → "7". Show the trace scrolling, `BR3` branches lighting up.
4. Counters: scalar vs TDOT cycles; multiplications: 0.
5. One slide: BitNet b1.58 and why this is where efficient AI is heading.

## 11. What to do yourself vs hand to agents

**Do yourself (this is the learning):**
- Work through §5.1 addition on paper, then write the `trit` adder yourself.
- Write `mnist_scalar.sasm` yourself, after the VM exists. It's roughly 100
  lines and it's where you'll really understand both the machine and the network.
- Write the quantised forward function in `quant.py` (§7.2) yourself; it is the
  spec everything else is tested against.
- Answer the §5.3 questions without notes before recording the video.

**Hand to agents:** assembler plumbing, VM instruction boilerplate, wasm-bindgen
glue, the UI, the training loop scaffolding, golden-vector export, test harnesses.

## 12. Kiro handoff plan

Steering (`.kiro/steering/`; check the current Kiro docs for exact names):
- `product.md`: pitch, honesty rules (§3), demo script (§10).
- `tech.md`: Rust stable (workspace), wasm-bindgen + wasm-pack, Python 3.11 via
  uv with PyTorch, Vite + TypeScript; the integer reference in `quant.py` is the
  source of truth.
- `structure.md`: the §6.1 tree; ISA table generated from one source.

Specs (one per feature, in milestone order):
`trit-core` → `isa-and-vm` → `assembler` → `training-and-reference` →
`inference-programs` → `tdot-extension` → `wasm-and-ui`.

Example acceptance criteria in Kiro's EARS style, for `isa-and-vm`:
- WHEN an ALU result exceeds ±193,710,244 THE SYSTEM SHALL halt with an overflow
  trap naming the instruction address.
- WHEN `BR3 m` executes THE SYSTEM SHALL set the program counter to m + ω.
- WHEN the same image and input are run twice THE SYSTEM SHALL produce identical
  traces and counters.

Hooks worth adding: on change to `crates/**`, run `cargo test`; on change to
`programs/*.sasm`, re-assemble and run the golden end-to-end test.

Claude ↔ Kiro split: Kiro generates and executes the specs from this brief;
Claude reviews diffs against §5–§8, checks the arithmetic and the
golden-vector tests. Disclose this in the submission write-up, and confirm the
rules allow other AI tools.

## 13. Risks

| Risk | Likelihood | Mitigation |
|---|---|---|
| Four components don't all finish by 4 Dec 2026, 2 PM PT | **High** | Hold the M3 cut line; UI can be minimal |
| Drawn digits misclassified (preprocessing mismatch) | High | Implement MNIST centring in the UI; test with real drawings early |
| Integer model accuracy disappointing | Medium | Tune k₁; widen hidden layer; it's fine to report ~95% honestly |
| Off-by-one bugs from balanced addressing | Medium | Property tests on address arithmetic; golden tests catch the rest |
| Historical claims wrong | Medium | Check §1 and §3 against primary sources before the video |

## 14. Reading list (verify citations before quoting them)

- S. Ma et al., "The Era of 1-bit LLMs: All Large Language Models are in 1.58
  Bits", arXiv:2402.17764, 2024.
- Hugging Face blog, "Fine-tuning LLMs to 1.58bit: extreme quantization made
  easy". Readable walkthrough of absmean, absmax and STE.
- D. Knuth, *The Art of Computer Programming*, Vol. 2, §4.1: positional number
  systems, including balanced ternary.
- Wikipedia articles "Setun" and "Setun-70" as a starting point, then the
  Russian Virtual Computer Museum for primary detail.
- Y. Bengio et al., 2013, "Estimating or Propagating Gradients Through
  Stochastic Neurons…", the usual citation for the straight-through estimator.
