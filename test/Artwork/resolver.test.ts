import { PrismaClient } from '@prisma/client';
import { resolveArtworkBatch, ArtworkTarget } from '../../src/Artwork/resolver';
import { selectedAvatar } from '../../src/Artwork/catalog';
import { fixtureDb, fixturePin } from './resolverFixtures';

const beer: ArtworkTarget = { type: 'beer', id: 1, styleId: 2, categoryId: 3 };
const sign = jest.fn(
  async (key: string) => 'https://example.invalid/signed-derivative?key=' + encodeURIComponent(key),
);
const run = async (
  pins: ReturnType<typeof fixturePin>[],
  targets: ArtworkTarget[] = [beer],
  theme: 'day' | 'night' = 'day',
) => {
  const fixture = fixtureDb(pins);
  const results = await resolveArtworkBatch(
    fixture.db as unknown as PrismaClient,
    targets,
    theme,
    sign,
  );
  return { results, ...fixture };
};
beforeEach(() => sign.mockClear());

test.each([
  [0, 'beer_override', 10],
  [1, 'style_default', 11],
  [2, 'category_default', 12],
  [3, 'global_default', 13],
  [4, 'bundled_fallback', null],
])('resolves precedence level %i', async (offset, source, assetId) => {
  const pins = [
    fixturePin('scene', { beer_id: 1 }, 10),
    fixturePin('scene', { style_id: 2 }, 11),
    fixturePin('scene', { category_id: 3 }, 12),
    fixturePin('scene', { global_slot: 'global.scene.default' }, 13),
  ].slice(Number(offset));
  const { results } = await run(pins);
  expect(results[0]).toMatchObject({
    contract_version: 1,
    artwork_revision: '42',
    scene: { source, asset_id: assetId, explanation: expect.stringContaining(String(source)) },
  });
});

test('resolves scene and glassware independently in one batch', async () => {
  const { results, findMany, transaction } = await run(
    [
      fixturePin('scene', { category_id: 3 }, 20),
      fixturePin('glassware', { style_id: 2 }, 21),
      fixturePin('scene', { brewery_id: 9 }, 22),
    ],
    [beer, { type: 'beer', id: 4, styleId: 2, categoryId: 3 }],
  );
  expect(results[0]).toMatchObject({
    scene: { source: 'category_default', asset_id: 20 },
    foreground: { source: 'style_default', asset_id: 21 },
  });
  expect(results[1]).toEqual(results[0]);
  expect(findMany).toHaveBeenCalledTimes(1);
  expect(transaction).toHaveBeenCalledTimes(1);
  expect(sign).toHaveBeenCalledTimes(4);
});

test('keeps identity for a missing theme and accepts neutral glassware', async () => {
  const { results } = await run(
    [
      fixturePin('scene', { beer_id: 1 }, 30, ['day']),
      fixturePin('scene', { style_id: 2 }, 31, ['night']),
      fixturePin('glassware', { beer_id: 1 }, 32, ['transparent']),
    ],
    [beer],
    'night',
  );
  expect(results[0]).toMatchObject({
    scene: {
      asset_id: 30,
      variant: 'day',
      variant_fallback: 'day_for_night',
      source: 'beer_override',
    },
    foreground: { asset_id: 32, variant: 'transparent', variant_fallback: null },
  });
  const reverse = await run([fixturePin('scene', { beer_id: 1 }, 33, ['night'])]);
  expect(reverse.results[0]).toMatchObject({ scene: { variant_fallback: 'night_for_day' } });
});

test('ignores draft and withdrawn assignments and rejects master or mismatched keys', async () => {
  const invalid = fixturePin('scene', { beer_id: 1 }, 40, ['day']);
  invalid.version.variants[0].derivatives[0].storage_ref =
    'artwork/assets/40/versions/140/masters/day/' + 'a'.repeat(64);
  invalid.version.variants[0].derivatives[1].storage_ref = 'https://evil.invalid';
  const draft = fixturePin('glassware', { beer_id: 1 }, 41);
  draft.status = 'retired';
  const { results } = await run([invalid, draft, fixturePin('scene', { style_id: 2 }, 42)]);
  expect(results[0]).toMatchObject({
    scene: {
      source: 'style_default',
      asset_id: 42,
      explanation: expect.stringContaining('no compatible variant'),
    },
    foreground: { source: 'bundled_fallback', derivatives: [] },
  });
  expect(sign.mock.calls.flat().every(key => !key.includes('/masters/'))).toBe(true);
});

test('retired asset/version pins continue to resolve without exposing internal fields', async () => {
  const pin = fixturePin('scene', { beer_id: 1 }, 50);
  const { results } = await run([pin]);
  expect(results[0]).toMatchObject({
    scene: { asset_id: 50, version: 2, source: 'beer_override' },
  });
  expect(JSON.stringify(results)).not.toContain('storage_ref');
  expect(JSON.stringify(results)).not.toContain('master');
});

test('returns only documented placement fields', async () => {
  const pin = fixturePin('scene', { beer_id: 1 }, 55);
  Object.assign(pin.placement, { secret: 'private', scrim: 'surface', foreground_scale: 9 });
  const { results } = await run([pin]);
  expect(results[0]).toMatchObject({
    scene: {
      placement: {
        focal_point: { x: 0.25, y: 0.5 },
        scrim: 'surface',
      },
    },
  });
  expect(JSON.stringify(results)).not.toContain('private');
  expect(results[0].scene).not.toHaveProperty('placement.foreground_scale');
});

test('collection stamps remain designated or explicitly generic, independently of earned state', async () => {
  const badge = { earned: true, progress: 0.75, earned_at: '2026-01-01' };
  const original = structuredClone(badge);
  const { results } = await run(
    [
      fixturePin('scene', { global_slot: 'global.scene.default' }, 60),
      fixturePin('collection_stamp', { collection_id: 7 }, 61),
      fixturePin('collection_stamp', { global_slot: 'global.stamp.generic' }, 62),
      fixturePin('scene', { beer_id: 1 }, 63),
    ],
    [
      { type: 'collection', id: 7 },
      { type: 'collection', id: 8 },
    ],
  );
  expect(results[0]).toMatchObject({
    scene: { asset_id: 60 },
    stamp: {
      asset_id: 61,
      stamp_source: 'designated',
      is_designated: true,
    },
  });
  expect(results[1]).toMatchObject({
    stamp: {
      asset_id: 62,
      source: 'global_default',
      stamp_source: 'generic_fallback',
      is_designated: false,
    },
  });
  expect(badge).toEqual(original);
  const empty = await run([], [{ type: 'collection', id: 8 }]);
  expect(empty.results[0]).toMatchObject({
    stamp: { source: 'bundled_fallback', stamp_source: 'generic_fallback', is_designated: false },
  });
});

test('brewery, global and withdrawn avatar use only their permitted assignments', async () => {
  const pins = [
    fixturePin('scene', { brewery_id: 9 }, 70),
    fixturePin('scene', { global_slot: 'global.scene.default' }, 71),
    fixturePin('avatar', { avatar_id: 'AV-01' }, 72),
    fixturePin('icon', { global_slot: 'app.icon' }, 73),
  ];
  const { results } = await run(pins, [
    { type: 'brewery', id: 9 },
    { type: 'brewery', id: 10 },
    { type: 'avatar', id: 'AV-01' },
    { type: 'global', id: 'app.icon', role: 'icon' },
  ]);
  expect(results[0]).toMatchObject({ scene: { source: 'brewery_designated' } });
  expect(results[1]).toMatchObject({ scene: { source: 'global_default' } });
  expect(results[2]).toMatchObject({ avatar: { asset_id: 72 } });
  expect(results[3]).toMatchObject({ icon: { source: 'global_slot' } });
  const selected = 'AV-01';
  pins[2].status = 'retired';
  const { db } = fixtureDb(pins);
  const withdrawn = await selectedAvatar(db as unknown as PrismaClient, selected, 'night');
  expect(withdrawn).toMatchObject({ avatar: { source: 'bundled_fallback', asset_id: null } });
  expect(selected).toBe('AV-01');
});
