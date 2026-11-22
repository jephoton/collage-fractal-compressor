# Test image sources and licences

This directory holds the licence-checked images the project depends on:

- **Study images** for the confidence study (milestone M2): high-resolution,
  licence-clean photos that get shrunk, encoded, zoomed back, and compared
  against the true original. See the confidence-study spec and brief §5.5.
- **Hero photos** shown in the product UI (brief §8): public-domain historical
  photographs used to demonstrate provenance and the confidence heat-map.

Every image placed here **must** have a recorded source, licence, and any
required attribution before it is used or committed.

## Acceptable sources (brief §8)

- **Public-domain photographs**, e.g. the
  [Library of Congress](https://www.loc.gov/) or
  [Wikimedia Commons](https://commons.wikimedia.org/) public-domain
  collections. Confirm the item is genuinely public domain (not merely
  free-to-view) before use.
- **Confidence-study dataset**, e.g.
  [DIV2K](https://data.vision.ee.ethz.ch/cvl/DIV2K/). Check its licence terms
  before use and record them below.

When in doubt about a licence, do not add the image.

## How the study images were made

Each file was fetched from its Wikimedia Commons page (licence tag checked via
the Commons API: `LicenseShortName = Public domain`), converted to greyscale,
resized with Lanczos so the short side is 1024 px, and centre-cropped to
512×512. Saved as 8-bit greyscale PNG. 512 is a multiple of 32, so the crops
tile cleanly at k = 2 and k = 4 with 8×8 range blocks. The set was chosen for
varied texture: street detail, a face, foliage, trees, rock, architecture and
cloud.

## Images

| Image | Source | Licence | Attribution / notes |
|---|---|---|---|
| `test-images/mulberry-street.png` | [Commons](https://commons.wikimedia.org/wiki/File:Mulberry_Street_NYC_c1900_LOC_3g04637u_edit.jpg); Library of Congress, digital ID det.4a31829 | Public domain | Detroit Publishing Co., Mulberry Street, New York, c. 1900. Street, crowd, signage |
| `test-images/migrant-mother.png` | [Commons](https://commons.wikimedia.org/wiki/File:Lange-MigrantMother02.jpg); Library of Congress, digital ID fsa.8b29516 | Public domain (US government work, FSA) | Dorothea Lange, Migrant Mother, 1936. Face, fabric |
| `test-images/earth-apollo17.png` | [Commons](https://commons.wikimedia.org/wiki/File:The_Earth_seen_from_Apollo_17.jpg); NASA GPN-2000-001138 | Public domain (NASA) | Apollo 17 crew, 1972. Crop is mostly cloud over the Indian Ocean |
| `test-images/half-dome-orchard.png` | [Commons](https://commons.wikimedia.org/wiki/File:Ansel_Adams-Half_Dome,_Apple_Orchard,_Yosemite.jpg); US National Archives | Public domain (US government work) | Ansel Adams, Half Dome, Apple Orchard, Yosemite, 1933. Branches, snow |
| `test-images/tetons-snake-river.png` | [Commons](https://commons.wikimedia.org/wiki/File:Adams_The_Tetons_and_the_Snake_River.jpg); US National Archives | Public domain (US government work) | Ansel Adams, The Tetons and the Snake River, 1942. Sky, mountains, river |
| `test-images/glacier-leaves.png` | [Commons](https://commons.wikimedia.org/wiki/File:Close-up_of_leaves,_from_directly_above,_%22In_Glacier_National_Park,%22_Montana.,_1933_-_1942_-_NARA_-_519877.jpg); NARA 519877 | Public domain (US government work) | Ansel Adams, leaves, Glacier National Park, 1933–1942. Fine foliage texture |
| `test-images/dresden-zwinger.png` | [Commons](https://commons.wikimedia.org/wiki/File:Dresden._Zwinger_%26_Sophienkirche._-_Detroit_Publishing_Co.jpg); Library of Congress, digital ID ppmsca.00942 | Public domain | Photochrom print, Detroit Publishing Co., c. 1890–1900; digital restoration by Adam Cuerden. Architecture, gardens |
| `test-images/cathedral-rock.png` | [Commons](https://commons.wikimedia.org/wiki/File:Cathedral_Rock,_Yosemite_by_Carleton_Watkins,_edit.jpg) | Public domain (published 1860s) | Carleton Watkins, Cathedral Rock, Yosemite. Rock face, trees |
