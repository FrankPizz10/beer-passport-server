'use strict';
// Test-only synthetic export in the Admin wire format. No database or services.
const { digest } = require('../../scripts/agent/artwork-explain.cjs');
function seal(data) {
  const { sha256, ...body } = data;
  return { ...body, sha256: digest(body) };
}
function syntheticExport() {
  const variant = (id, name, usable = true) => ({
    id, variant: name, alpha_channel: name === 'transparent', has_usable_derivative: usable
  });
  const pin = (id, role, target, placement, variants) => ({
    id, role, beer_id: null, brewery_id: null, style_id: null, category_id: null, global_slot: null,
    ...target, asset_id: id, version_id: id, status: 'published', placement,
    version: { number: 1, status: 'published', asset_status: 'draft', variants }
  });
  const candidate = (id, key, name) => ({
    id, batch_id: 1, candidate_key: key, name, brewery_name: 'Fixture Brewing', style: null,
    abv: null, ibu: null, barcode: null, description: null, source: 'fixture',
    source_record_id: key, origin_bucket: null, review_status: 'pending', hold_reason: null,
    dedupe_outcome: 'not_checked', matched_beer_id: null, duplicate_of_candidate_id: null,
    payload_sha256: digest({ key, name })
  });
  return seal({
    version: 'agent-catalog-snapshot/1', scope: { batchIds: [1], artwork: true },
    artwork_policy_version: 'catalog-artwork-resolution/2',
    beers: [
      { id: 1, name: 'Harbor Pale', brewery_id: 1, style_id: 1, cat_id: 2, abv: 5.2,
        ibu: null, srm: null, upc: '0012345678905', discontinued: false, archived_at: null },
      { id: 2, name: 'Harbor Pale 2020', brewery_id: 1, style_id: 1, cat_id: 1, abv: null,
        ibu: null, srm: null, upc: null, discontinued: true, archived_at: '2025-01-01T00:00:00Z' }
    ],
    breweries: [{ id: 1, name: 'Fixture Brewing', city: 'Test City', state: '', country: 'US', archived_at: null }],
    styles: [{ id: 1, style_name: 'Pale', cat_id: 1, archived_at: null }],
    categories: [{ id: 1, cat_name: 'Ale', archived_at: null }, { id: 2, cat_name: 'Special', archived_at: null }],
    batches: [{ id: 1, slug: 'fixture', source: 'fixture', bundle_sha256: 'fixture',
      candidates_sha256: 'fixture', record_count: 2, status: 'staged' }],
    candidates: [candidate(1, 'one', 'Harbor Pale'), candidate(2, 'two', 'Harbor Pale 2020')],
    imported_candidates: [], decisions: [], intents: [], pairs: [], manifests: [], mappings: [],
    artwork: [
      pin(1, 'scene', { category_id: 2 }, { foreground_preference: { anchor: 'bottom_right',
        height_fraction: 0.6, inset_x_fraction: 0.08, inset_y_fraction: 0.06 } }, [variant(1, 'day')]),
      pin(2, 'glassware', { style_id: 1 }, { foreground_anchor: 'bottom_left', foreground_scale: 1.2 },
        [variant(2, 'transparent')]),
      pin(3, 'scene', { category_id: 1 }, {}, [variant(3, 'night')])
    ]
  });
}
if (require.main === module) process.stdout.write(JSON.stringify(syntheticExport()) + '\n');
module.exports = { syntheticExport, seal };
