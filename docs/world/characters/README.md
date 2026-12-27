# Character record sheets

This file is the documented exception to the world-docs rule in
[`docs/README.md`](../../README.md): it describes a generated artifact and its
generator, because the character records live under `docs/world/characters/`.

A character is one record, and the sheet is generated from it. Nothing on a
sheet is typed by hand, so a labelled number is the same number the skeleton
draws.

- `wanderer-0N.json` - six records: each form (`human`, `android`, `alien`)
  in each gender (`male`, `female`). The same base character; values from the
  server's default character (`spark`, 100 hp, 25 damage, 220 u/s).
  Proposals, not canon.
- `wanderer-0N.svg` - generated from the matching record; never hand-edited.
- Generator: `scripts/character-sheet.mjs`. Tests:
  `scripts/character-sheet.test.mjs`.

Regenerate after the record changes, and check it in CI:

```bash
npm run character-sheet          # rewrite the SVG from the record
npm run character-sheet:check    # fail if the SVG is stale
npm run test:character-sheet
```

## The record

Two declared layers. `print` is what reaches paper - durable identity and body.
`screen` is runtime state and review, kept in the same file but never drawn as
form:

```json
{
  "print": {
    "slug": "wanderer-01", "name": "Wanderer-1", "archetype": "spark",
    "body": { "form": "human", "gender": "male", "heightM": 1.8 },
    "emblem": "spark"
  },
  "screen": {
    "id": "c_1", "side": "blue", "level": 1, "xp": 0, "items": [],
    "stats": { "hp": 100, "damage": 25, "speed": 220 },
    "acceptance": { "silhouette": "pass", "camera": "pass", "lod": "n/a", "reviewer": "iap" }
  }
}
```

`form` is one of `human`, `android`, `alien` - the three peoples - and it is
SEPARATED: one record and one sheet per form, each drawn from the same
skeleton. `gender` is `male` or `female`; it is a width preset over the same
landmarks, not a second skeleton, so the vertical dimensions do not move.
`side` is NOT separated: one character is reused as blue or red. Every sheet
names both sides and draws both chips - the record's side only decides which
chip is filled - and there is never a second sheet per team.

`screen.acceptance` is required. It is the sign-off the sheet displays:
`silhouette`, `camera` and `lod` (each `pass` or `n/a`) plus `reviewer`. The
generator also derives six checks from its own output - STACK (dimension
stack), SCALE (scale labels), TYPE (minimum type size and declared type roles),
CONTRAST (text contrast), GEOM (finite geometry) and GRID (panel grid module) -
and refuses to render if one of them fails.

`print.body.heightM` is the single anchor every drawn dimension derives from,
at 300 px per meter. The hero panel fits figures up to 1.86 m; the generator
refuses rather than clipping.

The `.png` files beside the SVGs are local previews rendered for review; they
are not checked by `--check` and can be deleted.

## What the sheet is for

A reusable form reference for 3D character creation, rigging and motion - not
a gameplay sheet.

- A - hero elevation: full figure with the dimension chain and a 1 m scale bar.
- B - proportion / joint map: the skeleton with joint hubs and a head-unit
  ruler (a style preset, not a measurement).
- C - turnaround: front, side and back on one ground line, registered on
  shared landmark lines. It doubles as a modeling reference.
- D - rig spec: every joint with its X/Y in height fractions and whether it
  mirrors.
- E - record spec: segment lengths in PX and their derivation.
- F - legend: the line classes actually used.
- Title block: identity, form and gender, scale and units, acceptance.

Every view labels its own scale (1:1, 1:2); the sheet scale is stated once, in
the title block.

The figure is a schematic blockout, not concept art. Concept art stays a
separate, hand-authored artifact.

## Sheet standard

The conventions the generator enforces, so a new sheet needs no redesign:

- **Canvas:** 1600 x 1000 SVG, generated only. The record is the source;
  the SVG is never hand-edited, and `character-sheet:check` fails if it is
  stale.
- **Scale:** 300 px per metre at 100% zoom (`PX_PER_M`). Every labelled
  number derives from the record's one anchor (`heightM`); a printed page
  is not to scale, so print readers use the 1 m bar.
- **Type:** every font size is a declared `TYPE` role, never below
  `MIN_TYPE` (14 px).
- **Forms:** human, android and alien share one skeleton; `FORM_SCALE`
  narrows the non-human widths, it does not change the layout.
- **Document identity:** `DOC / REV` is `FBS-CHR-<4-digit> / <revision>`:
  `docId` in `scripts/character-sheet.mjs` takes the numeric suffix of the
  slug and pads it to four digits (slug `wanderer-01` -> `FBS-CHR-0001`). The
  revision is the first six hex of SHA-256 over the canonical JSON of the
  record's `print` layer plus the screen fields the sheet draws (`id`, `side`,
  `level`, `items`, `acceptance`) -- not `screen.stats` or `xp` -- so it
  changes exactly when what reaches paper changes.
- **Validation:** besides determinism, derivation and panel checks, a test
  parses every committed SVG and asserts each label stays inside the canvas
  and no two labels overlap (rotated dimension text measured vertically),
  using the generator's own conservative width estimate.
