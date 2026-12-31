# Artwork composition v1

The server owns the specification in `src/Artwork/composition.ts`. The
existing D6A response retains `contract_version: 1`, role results, provenance,
placement and revision. Its additive `composition` object contains
`version: 1` and `surfaces` for the target. Each surface has a stable `id`,
geometry and ordered layers. Admin's published resolution endpoint and catalog
responses use the same resolver. A preview of an unpublished draft must use the
same specification and explicitly identified draft data when that workflow is
implemented. No draft is published by this contract.

## Surfaces and geometry

The source is the Heritage plan, DEC-009, and sections 1.5 and 3 of the
Digital Artwork Mapping Contract. The mapping's numeric layout values are
provisional. The `calibration` field distinguishes provisional layout from
approved geometry. It does not certify a screenshot or a finished asset.

| Surface | Interpretation |
| --- | --- |
| `beer_card` | Content width, provisional 96 pt height, 56 × 72 pt foreground. Scene covers, glass contains at bottom left. Keep text in the left 60% clear of busy art. At narrow widths use background-only scene treatment. |
| `beer_detail` | 390:300 hero aspect, foreground height 55% of hero, bottom left with 24 pt inset. Reduce glass size before tightening the scene crop on narrow screens. Header actions and text stay outside the hero. |
| `collection_card` | 358:140 aspect, 64 pt square stamp at right, text and real personal progress at left. Catalog cards do not show personal progress. |
| `collection_detail` | 390:220 scene, 96 pt square stamp at right. No text over the scene. |
| `passport_grid`, `passport_detail` | 72 and 120 pt square slots respectively. Contain the complete perforated stamp. |
| `curated_avatar` | Square circular clip. Ingestion already fits visible pixels within the approved 80% diameter circle. Do not apply a second 80% scale. |
| `home_hero` | 390:260 provisional banner, scene cover with quiet left text area and subject at right. |
| `passport_cover` | Intrinsic aspect, contain, decorative only. |
| `app_icon`, `app_splash` | Intrinsic aspect and contain. Preserve platform-specific identity sizing. |
| `screen_empty`, `screen_recovery` | Centered contain, provisional maximum width 240 pt, text and action below on canvas. |
| `scene_default`, `glassware_default`, `stamp_default` | Role defaults for global assignments and brewery scene. The destination surface supplies its own bounds. |

All pt values are logical units. `aspect` is a ratio, and null means the
surface or intrinsic image supplies the bounds. Layers are ordered back to
front. Role names reference the sibling response fields, including
`foreground` and `stamp`. Reserve the surface bounds before loading images.
For cover, use a source-pixel crop centered on the normalized focal point,
clamped to the source edges. `coverCrop` provides reference math. For contain,
use the smaller width/height scale and align inside the box, as in
`containRect`. Never stretch or crop stamps and avatars. A derivative may
already be cropped to its slot. Apply the focal crop only to any remaining
aspect difference.

Box dimensions are maximum bounds. Height fractions refer to the surface
height. Insets are measured from the named edges. Apply foreground scale to
the box, constrain it to available surface bounds, then contain the image.
The reference `foregroundRect` bounds the scaled box by the surface minus
twice the inset in each axis. It returns the image rectangle in surface units.
At or below the provisional `narrow_max_width_pt` of 320, the beer card uses
background-only scene treatment and keeps its foreground and text clear.
The effective `foreground_anchor` overrides the box's default position for
foreground. A right stamp box aligns to the right edge. Exact stamp insets,
narrow breakpoints, text clearances and size reduction curves still need
visual calibration. Keep text and controls accessible at increased text sizes.

## Theme, transparency and failure

Request `day` or `night` explicitly. Use the corresponding semantic theme
tokens for canvas, surface, gold and navy. Never recolor the artwork or add
a cream disc behind Night icons or avatars. Transparent glassware satisfies
either theme without a variant warning. `alpha_channel` reports the source
channel, not proof of transparent pixels. An opaque foreground needs a
matte card matching the source variant. Do not add a matte to a transparent
cutout merely because it has an alpha channel.

A missing theme keeps the winning identity and version. The sibling variant
and `variant_fallback` identify the substitution. `fallback_matte` proposes
a source-theme card for this case, pending Frank's visual approval. It takes
precedence over the normal matte. Otherwise apply an explicit placement matte
when provided, or the opaque-foreground matte when needed. A surface scrim
uses the current surface token over the text area. Its 0.85 opacity is a
provisional reference value. Show variant coverage warnings in admin.

On absent or failed derivatives, use the layer's logical `bundled_key`.
Keys are bindings for the consumer's local bundle, not URLs or a promise that
a particular file exists. Preserve the slot and use the existing safe empty
state if a binding is unavailable. Refresh expired signed URLs through the
existing resolver. Do not select a different assignment solely for a missing
theme or failed download.

For stamps, `generic_neutral` remains neutral even when the user has earned
the collection. Only a designated stamp with server-confirmed earned state
may use earned treatment. Show a text label for earned or locked state and
an earned date when available. Artwork never grants a badge. Withdrawn
avatars resolve to `default_avatar` while the saved selection remains intact.

## Placement and compatibility

New assignment overrides are validated by role. Scene accepts
`focal_point` with finite x/y in [0, 1], `scrim` of `none` or `surface`,
and an optional `foreground_preference`. Glassware accepts
`foreground_anchor` of `bottom_left`, `bottom_center`, `bottom_right` or
`center`, and `foreground_scale` in [0.7, 1.3]. All roles accept `matte` of
`none`, `day_card` or `night_card`. Unknown or inapplicable fields are
rejected for new assignments. Existing pins are unchanged. Composition
applies valid historical fields individually and ignores invalid fields.
Scene and foreground continue to resolve independently.

### Scene foreground preference (A2)

Create a new scene assignment through the existing authorized draft and
publish lifecycle. Placement is stored on the assignment and publication
records the existing audit event and revision. No existing assignments are
rewritten. Example synthetic assignment request

```json
{
  "assetId": 10,
  "versionId": 20,
  "target": { "type": "category", "id": 30 },
  "placement": {
    "focal_point": { "x": 0.78, "y": 0.5 },
    "foreground_preference": {
      "anchor": "bottom_left",
      "height_fraction": 0.6,
      "inset_x_fraction": 0.08,
      "inset_y_fraction": 0.06
    }
  }
}
```

All four preference fields are required. Anchors are `bottom_left`,
`bottom_center` and `bottom_right`. Height is in [0.3, 0.8] and each inset
is in [0, 0.2]. Values must be finite numbers and height plus bottom inset
must not exceed 1. Unknown fields are rejected. The horizontal inset is
multiplied by the logical surface width and the vertical inset by its logical
height. For a 390 × 300 pt hero the example requests a 180 pt tall vessel,
31.2 pt from the left and 18 pt from the bottom. At 320 pt wide with the
same aspect ratio these are approximately 147.69, 25.6 and 14.77 pt.
Center anchors center horizontally within the surface. The reference
`foregroundRect` preserves aspect and shrinks the requested size to fit
within both horizontal and vertical insets before placement. Coordinates
start at the surface's top-left. Device pixel density does not affect them.

Only `beer_detail` uses this preference. Cards retain their existing
text-safe bounds and narrow-screen policy. Explicit glassware anchor and
scale override the respective scene fields independently. A glassware scale
uses the original surface height fraction (0.55 for detail) as its base.
Scene insets remain in effect. Without a valid scene preference the existing
surface defaults and glassware overrides remain unchanged. Scene crop
continues to use its own focal point.

A synthetic excerpt of the canonical detail foreground layer for the
example, with no glassware overrides, is

```json
{
  "role": "foreground",
  "fit": "contain",
  "crop": "none",
  "shape": "rectangle",
  "box": {
    "height_fraction": 0.6,
    "position": "bottom_left",
    "inset_x_fraction": 0.08,
    "inset_y_fraction": 0.06
  },
  "placement": {
    "focal_point": { "x": 0.5, "y": 0.5 },
    "foreground_anchor": "bottom_left",
    "foreground_scale": 1,
    "scrim": "none",
    "matte": "none"
  },
  "placement_source": { "anchor": "scene", "height": "scene", "insets": "scene" }
}
```

The excerpt omits presentation metadata. Use `placement.foreground_anchor`
for the effective anchor. The optional
`placement_source` identifies scene or glassware contributions when a
scene preference is active. The scene and foreground role identities and
sources remain independent in the response.

### Admin and Mobile integration

Admin should extend scene assignment validation and its editor with the
four required preference fields and the bounds above, and allow
`bottom_right` for glassware. Preserve these fields on edit and preview.
Update the shared preview geometry for right alignment and fractional
insets, using the effective box and anchor returned by the server. Do not
send scene preferences on glassware assignments. Use the existing draft,
publish and conflict handling paths.

Mobile should decode the optional box inset fractions and right anchor,
apply the same aspect-preserving geometry, and retain existing behavior for
responses without them. Use effective placement for detail and keep card
and narrow-screen behavior intact. Compare Admin and native previews at
320 and 390 logical points in Day and Night with synthetic tall and wide
vessels before wider publication. Older clients can continue using the
original role fields and bundled fallback. Clients that only understand the
original composition geometry may show the legacy approximation for a new
scene preference until updated.

Consumers should use the returned effective layer placement. Older clients
can ignore `composition` and `alpha_channel` and continue using the original
role fields. Admin previews should show the same bounds at 320 and 390 pt,
Day and Night, including missing variants, long names and generic stamps.
Mobile should use the same layer ordering and geometry, with native image
and accessibility behavior. Browser previews remain approximations until
native visual comparison.

## Deterministic fixtures

`fixtures/artwork/composition-v1.json` contains synthetic resolver responses
and reference geometry, with no real user data or live URLs. Examples cover
direct, style/category/global inherited and bundled art, transparent and
sibling variants, designated/generic stamps, withdrawn avatars and global
slots. `fixture://` URLs are placeholders for synthetic inputs. Admin and
mobile can consume the JSON without access to storage.

Regenerate with `npm run build` followed by
`node scripts/generate-artwork-composition-fixtures.cjs` using the pinned
runtime. The focused test compares the complete fixture against the resolver.
Review changes to the fixture alongside specification changes.

## Visual decisions for Frank

The exact normalized focal points, crop limits, responsive breakpoints,
stamp insets, text-safe regions and scrim opacity need calibration against
approved references. The sibling matte presentation and opaque glassware
treatment remain proposals. Logical bundled keys need binding to the
consumer's approved local assets. No visual acceptance, new artwork approval
or publication is implied by these fixtures.
