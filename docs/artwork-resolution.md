# Canonical artwork resolution

D6A resolves published assignment pins through `src/Artwork/resolver.ts`.
Beer scene and foreground resolve independently in beer, style, category,
global, bundled order. Brewery scenes use the brewery and global slots.
Collections use their own scene or the global scene and their designated
stamp or the generic stamp. They never inherit from member beers.

An assignment pins an immutable version. Retiring an asset or version
prevents new publication and leaves existing published pins intact.
Withdrawing the assignment removes it from resolution. A withdrawn avatar
selection stays in `users.avatar_id` and resolves to bundled default art.
Artwork reads never modify badge earned state or progress.

## Read contract

The authenticated API provides `GET /api/v1/artwork/:type/:id?theme=night`
for beer, style, category, brewery, collection, avatar and global catalog
targets. Global IDs are named slots such as `home.hero` and
`global.stamp.generic`. The default theme is Day.
`GET /api/v1/artwork/users/:id/avatar` resolves a saved selection for the
owner, a public account, or an approved friend of a private account.
Pending follows do not grant access.

Discovery and beer detail responses include additive `artwork` data.
Collection and badge collection responses include scene and stamp data,
and brewery detail and the owner's profile include their respective art.
Legacy image fields keep their existing meaning. If resolution is
unavailable, these existing responses retain their legacy fields.

Each result carries a contract version, theme and decimal-string artwork
revision. Role results identify the asset, pinned version number, selected
variant, fallback, source, explanation, placement overrides and signed
derivative URLs. A missing theme uses the same identity's compatible
sibling. Transparent glassware works in either theme. A generic stamp has
`stamp_source: generic_fallback` and `is_designated: false`. Bundled
fallbacks have no URLs. Signed URLs expire after 300 seconds and should be
refreshed when expired. Master references are never returned.

Authorized administrators can use
`GET /admin/artwork/resolution?targetType=beer&targetId=1&role=scene&theme=night`
for the same published resolution and explanations. The additive
[composition contract](artwork-composition.md) provides shared surface
specifications and effective placement. Draft preview and publication remain
separate workflows.

The runtime provisioning SQL grants read-only access to resolution metadata.
Apply and verify it through the existing approved deployment process after
migrations. This change does not apply grants to any running environment.
