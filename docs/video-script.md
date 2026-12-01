# Video script (draft)

Target: about 2:30, hard cap 3:00 (see "Length" below). Every number below comes from this
repository; check each against `docs/current-state.md` before recording, and re-measure on the
machine you record on. Spoken text is in quotes; **[screen]** is what is shown.

## Length

The submission video limit is **3 minutes or less** according to `docs/kiro/handoff.md` and
other Kiroween 2026 project pages. I could not open the official rules page (`kiroween.devpost.com/rules`
returned 403 to my fetch), so confirm the limit there before you record. Aim for 2:30 so a
slightly slow take still fits.

## The claim (one sentence)

Fractal image coding died in the 1990s because encoding was too slow. WebGPU makes it take
seconds, so a photo can become a small set of rules that you edit live, with no AI model.

Not claimed: that it solves a user problem, that the zoom is accurate (it invents detail and is
less accurate than bicubic), or that it beats AI upscalers.

## Script

**0:00 to 0:15. The hook**
[screen] The live viewer on the Dresden photo; drag Dream from 0 to 1.
"This photo is not being filtered. It is being rebuilt, live, from a short list of rules. No AI
model, no download, no server."

**0:15 to 0:40. What it is, and why it died**
[screen] The homepage "Notes on the method", then plate I with a block chosen.
"In 1992 Arnaud Jacquin showed a photo can be written as rules: this block is a shrunk, turned,
contrast-adjusted copy of that bigger region. Decoding those rules from any starting picture
converges to the photo. It never took off, because finding the rules meant comparing every block
with every larger region, and on 1990s computers that took minutes to hours."

**0:40 to 1:05. The resurrection**
[screen] Drop in a photo; the encode timer runs; the line "Encoded in X s on your GPU (amd / rdna-2)".
"A GPU runs those comparisons side by side. This 512 by 512 photo is encoded in [read the number
on screen] seconds, in the browser. In my measurements it was 2.8 to 7.7 seconds on an AMD RDNA 2
laptop GPU in Chrome, depending on the photo."
[on-screen text] "512×512, AMD RDNA 2, Chrome, Windows 11. Flat or repeating images are slower."

**1:05 to 1:40. Bending the rules**
[screen] Dream, Detail negative, Kaleidoscope, then Shimmer with Animate on; show the "now" marker
moving on one slider.
"Once the photo is rules, every effect edits the rules, not the pixels. Dream pushes each block's
contrast toward the limit. Detail negative turns it inside out. Kaleidoscope changes how each
block is turned. Shimmer gives each block its own contrast and lets it swell and fade. The picture
re-decodes in real time, and it is the same on every device."

**1:40 to 2:00. Zoom, honestly**
[screen] Magnification slider to about 8×, then 32×.
"The same rules keep applying at finer scales, so you can zoom. I want to be clear about what that
is: the detail is invented. It is a collage of copies of the photo itself, and it is less accurate
than plain bicubic enlargement. No method recovers detail the camera never captured."

**2:00 to 2:15. How it works**
[screen] "How it works" section: plate III, scrub Rounds from 0 to 12 from the pumpkin.
"Start from a pumpkin, apply the rules again and again, and it settles on the photo. That works
because every contrast factor is below one, so each round pulls it closer."

**2:15 to 2:35. Built with Kiro**
[screen] The `.kiro` folder: specs, the hook, the journal.
"I wrote the least-squares derivation, the CPU decoder, and the decode shader by hand. Kiro built
everything around them from specs. A hook stopped the agent from editing my files. Property tests
caught real bugs, for example photo sizes that lost a 32-pixel step, and a Playwright check
found the page mishandling a GPU that was lost mid-encode."

**2:35 to 2:45. Close**
[screen] The public URL, and the title card.
"Collage. A 1990s idea, rebuilt for the GPU. Try it at collage-fractal-compressor.vercel.app."

## Facts to check before recording

| Claim | Source in the repo |
|---|---|
| Encode 2.8 to 7.7 s for a 512×512 photo, AMD RDNA 2, Chrome | `docs/current-state.md` (product page measurements); re-run on the recording machine |
| Frame times about 10 to 17 ms median while a dream value animates | same table; do not say "60 fps" unless you measure it |
| No AI model, no download | true by construction: all code is the codec in `src/core` and `src/gpu` |
| Zoom invents detail and is less accurate than bicubic | `.kiro/steering/product.md` honesty rules; decision 0009 |
| Property test found a sizing bug | `docs/kiro/usage-journal.md`, 2026-11-26 entry (561 px gave 480 instead of 512) |
| Guard hook blocks agent edits to author-owned files | `docs/kiro/usage-journal.md`, 2026-11-19 entry |
| GPU lost mid-encode was mishandled and then fixed | `docs/kiro/usage-journal.md`, 2026-11-27 entry |
| "Minutes to hours" in the 1990s | historical, from the design brief's sources (Jacquin 1992; Fisher 1995); cite them if you say a number |

## Before you record

1. Run `pnpm test:gpu` once more after the shimmer and Step-button changes (the Playwright suite
   has not been rerun since).
2. Do L5 (`docs/learning/track.md`): explain the codec without notes. The "How it works" and
   Kiro sections are where a judge may ask you to go deeper.
3. Record at the public URL, not the dev server, so the video shows what judges will open.
4. Keep the recording to one browser, one GPU, and say which.
