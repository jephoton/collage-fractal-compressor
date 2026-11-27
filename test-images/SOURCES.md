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

### Second batch (selection rule fixed before any results were seen)

The first 8 images were picked by hand for varied texture. The next 16 were
added to get a better estimate at k = 4. To avoid choosing photos that favour
either predictor, they follow a mechanical rule. Eight fixed Commons searches
were run: FSA portraits, Lewis Hine, Detroit Publishing harbours, NASA Earth
photos, NARA Documerica, Library of Congress markets, Ansel Adams (NARA) and
Library of Congress photochrom mountains. From each, the first two results were
taken that were tagged Public domain, were JPEG photographs (not maps, letters,
drawings or posters), had a short side of at least 1200 px, and were not
already in the set. The market search returned only one, so the next Ansel
Adams result filled the slot. Crops were made the same way. The source
resolution was always at least 1024 px on the short side, so no crop was
upscaled.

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
| `test-images/fsa-russell-lee.png` | [Commons](https://commons.wikimedia.org/wiki/File:Portrait_of_Russell_Lee,_FSA_(Farm_Security_Administration)_photographer.jpg) | Public domain | FSA portrait of photographer Russell Lee (photographer unknown); restoration by Adam Cuerden |
| `test-images/fsa-arthur-rothstein.png` | [Commons](https://commons.wikimedia.org/wiki/File:Farm_Security_Administration_portrait_of_Arthur_Rothstein.jpg) | Public domain | FSA portrait of photographer Arthur Rothstein; photographer unknown |
| `test-images/hine-powerhouse.png` | [Commons](https://commons.wikimedia.org/wiki/File:Lewis_Hine_Power_house_mechanic_working_on_steam_pump.jpg) | Public domain | Lewis Hine, power house mechanic, 1920 |
| `test-images/hine-scout-troop.png` | [Commons](https://commons.wikimedia.org/wiki/File:Lewis_Wickes_Hine,_The_charter_member_of_the_Red_Cross_Boy_Scout_Troop_Paris,_September_1918_-_Library_of_Congress.jpg) | Public domain | Lewis Hine, Red Cross Boy Scout troop, Paris, 1918; Library of Congress |
| `test-images/detroit-ferry.png` | [Commons](https://commons.wikimedia.org/wiki/File:Detroit_Publishing_-_Pennsylvania_Railroad_ferry_New_Brunswick.jpg) | Public domain | Detroit Publishing Co., Pennsylvania Railroad ferry |
| `test-images/san-juan-harbor.png` | [Commons](https://commons.wikimedia.org/wiki/File:San_Juan_from_the_harbor,_Puerto_Rico.jpg) | Public domain | Detroit Publishing Co., San Juan from the harbour |
| `test-images/apollo8-earthrise.png` | [Commons](https://commons.wikimedia.org/wiki/File:NASA-Apollo8-Dec24-Earthrise.jpg) | Public domain | NASA, Bill Anders, Earthrise, 1968 |
| `test-images/blue-marble-west.png` | [Commons](https://commons.wikimedia.org/wiki/File:Blue_Marble_Western_Hemisphere.jpg) | Public domain | NASA, Reto Stöckli; a composite from Terra MODIS satellite data rather than a single photograph |
| `test-images/documerica-rowan.png` | [Commons](https://commons.wikimedia.org/wiki/File:Documerica_Photograph_by_Dick_Rowan_-_NARA_-_543148.jpg) | Public domain | EPA Documerica, Dick Rowan; NARA 543148 |
| `test-images/documerica-class.png` | [Commons](https://commons.wikimedia.org/wiki/File:3rd_grade_environmental_awareness_class._Documerica_Exibition._-_NARA_-_552942.jpg) | Public domain | EPA Documerica, Bruce McAllister; NARA 552942 |
| `test-images/atlanta-1864.png` | [Commons](https://commons.wikimedia.org/wiki/File:Slave_Market-Atlanta_Georgia_1864.jpg) | Public domain | George N. Barnard, Atlanta, Georgia, 1864 |
| `test-images/adams-q01.png` | [Commons](https://commons.wikimedia.org/wiki/File:Ansel_Adams_-_National_Archives_79-AA-Q01_restored.jpg) | Public domain | Ansel Adams, NARA 79-AA-Q01 (restored) |
| `test-images/adams-aab-02.png` | [Commons](https://commons.wikimedia.org/wiki/File:Ansel_Adams_-_National_Archives_79-AAB-02.jpg) | Public domain | Ansel Adams, NARA 79-AAB-02 |
| `test-images/adams-aaa-1.png` | [Commons](https://commons.wikimedia.org/wiki/File:Ansel_Adams_-_National_Archives_79-AAA-1.jpg) | Public domain | Ansel Adams, NARA 79-AAA-1 |
| `test-images/abergavenny.png` | [Commons](https://commons.wikimedia.org/wiki/File:Abergavenny_and_Holy_Mountain,_Wales,_1890-1900.jpg) | Public domain | Photochrom, Detroit Publishing Co. / Photoglob Zürich, 1890-1900 |
| `test-images/battle-mountain.png` | [Commons](https://commons.wikimedia.org/wiki/File:Battle_Mountain_mines,_Cripple_Creek,_Colorado,_ca._1898.jpg) | Public domain | Detroit Publishing Co., Cripple Creek, Colorado, c. 1898 |

## Colour crops (colour spec, M6b)

`test-images/colour/<name>.png` is the **colour original** of the greyscale file
`test-images/<name>.png` with the same name: the same Commons page (rows above), the same crop
rule (short side resized to 1024 px with Lanczos, centre crop 512×512), saved as 8-bit RGB
instead of greyscale. They live in a subdirectory so that studies that list `test-images/*.png`
(the confidence study) keep reading only the greyscale files. Rebuild with
`python scripts/make_colour_crops.py` (needs Pillow and network access). The script reads the
licence tag from the Commons API and refuses anything that is not "Public domain", rejects
near-greyscale crops (spread of R, G, B channels at most 8) and checks the crop's luma against
the greyscale file. Licence tag seen on 2026-11-26: "Public domain" for all seven.

| Colour file | Mean luma difference to the greyscale file (grey levels) | Notes |
|---|---|---|
| `colour/dresden-zwinger.png` | 5.69 | Photochrom print, colour original |
| `colour/abergavenny.png` | 7.05 | Photochrom print |
| `colour/apollo8-earthrise.png` | 0.36 | NASA, colour |
| `colour/earth-apollo17.png` | 3.18 | NASA, mostly cloud and ocean; low chroma spread (55) |
| `colour/blue-marble-west.png` | 4.95 | NASA composite, not a single photograph |
| `colour/documerica-rowan.png` | 4.66 | EPA Documerica, colour |
| `colour/documerica-class.png` | 0.91 | EPA Documerica, colour |

The luma differences of the photochrom and composite images (4.7 to 7.1) show the Commons
version today is not identical in tone to the one used for the greyscale files; the crop
position matches (a misaligned crop would differ far more).
