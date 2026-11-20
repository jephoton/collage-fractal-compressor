# Test image sources and licences

This directory holds the licence-checked images the project depends on:

- **Study images** for the confidence study (milestone M2): high-resolution,
  licence-clean photos that get shrunk, encoded, zoomed back, and compared
  against the true original. See the confidence-study spec and brief §5.5.
- **Hero photos** shown in the product UI (brief §8): public-domain historical
  photographs used to demonstrate provenance and the confidence heat-map.

Every image placed here **must** have a recorded source, licence, and any
required attribution before it is used or committed. Fill in one row per image
in the table below.

## Acceptable sources (brief §8)

- **Public-domain photographs** — e.g. the
  [Library of Congress](https://www.loc.gov/) or
  [Wikimedia Commons](https://commons.wikimedia.org/) public-domain
  collections. Confirm the item is genuinely public domain (not merely
  free-to-view) before use.
- **Confidence-study dataset** — e.g.
  [DIV2K](https://data.vision.ee.ethz.ch/cvl/DIV2K/), a standard
  super-resolution benchmark. **Check its licence terms before use** and record
  them below; DIV2K is for research/benchmark use and has its own conditions.

When in doubt about a licence, do not add the image.

## Images

| Image | Source | Licence | Attribution / notes |
|---|---|---|---|
| _&lt;filename&gt;_ | _&lt;source URL or collection&gt;_ | _&lt;licence, e.g. Public Domain / CC0 / DIV2K terms&gt;_ | _&lt;required attribution text, or "none"; any notes&gt;_ |

> The row above is a **template placeholder** — replace it with one real row
> per image you add. Paths in this file are repository-relative (e.g.
> `test-images/hero-01.png`).

## Status

No images supplied yet. The author must add the image files to this directory
and fill in the table before `pnpm study` can run on real data.
