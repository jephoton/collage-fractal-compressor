# 0002: Single focus, "zoom that shows its work"

**Status:** Accepted

## Context

The first brief framed Collage as a revived codec with a rate–distortion
comparison against JPEG. That is a learning project but a weak entry: the codec
loses on quality per byte and solves no current problem. Add-ons considered
(clone detection, AI-image detection) would have split the project into
several ideas; both are also covered by existing tools or rest on an untested
hypothesis.

## Decision

The product is one idea: **zoom into any photo and see where every new pixel
came from.** Fractal coding's zoom invents detail, but each detail traces to a
specific source region (provenance), and the encoder's collage error estimates
how trustworthy each region is (confidence). The AI-upscaler comparison exists
only to make that contrast.

## Consequences

- Cut: JPEG/WebP comparison, clone detection, AI-image detection. The `.frk`
  file format moves to stretch.
- Added: provenance and confidence features, a confidence study (M2) that
  tests the riskiest assumption early against a local-variance baseline.
- If the study fails, the confidence heat-map is dropped or relabelled;
  provenance remains, so the product does not pivot.
- The learning goal (GPU programming, shaders) is unchanged.
