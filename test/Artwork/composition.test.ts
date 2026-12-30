import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  compositionSpecs,
  composeArtwork,
  containRect,
  coverCrop,
  foregroundRect,
  validPlacement,
} from '../../src/Artwork/composition';
import { ResolvedArtwork } from '../../src/Artwork/resolver';
import { compositionFixtures } from './compositionFixtureFactory';

const art = (changes: Partial<ResolvedArtwork> = {}): ResolvedArtwork => ({
  asset_id: 1,
  version: 1,
  variant: 'day',
  alpha_channel: false,
  variant_fallback: null,
  source: 'beer_override',
  derivatives: [],
  placement: {},
  explanation: 'synthetic',
  ...changes,
});

test('shared fixture is deterministic and matches the canonical resolver', async () => {
  const expected = JSON.parse(
    readFileSync(path.join(__dirname, '../../fixtures/artwork/composition-v1.json'), 'utf8'),
  );
  expect(JSON.parse(JSON.stringify(await compositionFixtures()))).toEqual(expected);
  expect(await compositionFixtures()).toEqual(await compositionFixtures());
  type Example = {
    name: string;
    artwork: {
      scene: { source: string };
      foreground: { source: string };
      stamp: { is_designated: boolean };
      avatar: { source: string };
      composition: { surfaces: { layers: unknown[] }[] };
    };
  };
  const byName = Object.fromEntries((expected.examples as Example[]).map(e => [e.name, e.artwork]));
  expect(byName.beer_direct_night_transparent).toMatchObject({
    contract_version: 1,
    theme: 'night',
    scene: { asset_id: 10, variant_fallback: 'day_for_night' },
    foreground: { asset_id: 12, variant: 'transparent', variant_fallback: null },
    composition: { version: 1 },
  });
  expect(byName.beer_style_inherited.scene.source).toBe('style_default');
  expect(byName.beer_category_global.foreground.source).toBe('global_default');
  expect(byName.beer_bundled.scene.source).toBe('bundled_fallback');
  expect(byName.collection_designated.stamp.is_designated).toBe(true);
  expect(byName.collection_generic.stamp.is_designated).toBe(false);
  expect(byName.avatar_withdrawn.avatar.source).toBe('bundled_fallback');
  expect(byName.avatar_withdrawn.composition.surfaces[0].layers[0]).toMatchObject({
    shape: 'circle',
    fit: 'contain',
    presentation: { bundled_key: 'default_avatar' },
  });
});

test('placement vocabulary rejects invalid and inapplicable overrides', () => {
  expect(validPlacement({ focal_point: { x: 0, y: 1 }, scrim: 'surface' }, 'scene')).toBe(true);
  expect(
    validPlacement({ foreground_anchor: 'bottom_center', foreground_scale: 1.3 }, 'glassware'),
  ).toBe(true);
  for (const value of [
    null,
    [],
    { focal_point: { x: -0.1, y: 0.5 } },
    { focal_point: { x: NaN, y: 0 } },
    { focal_point: { x: 0.5, y: 0.5, extra: 1 } },
    { scrim: ['surface'] },
    { matte: 'white' },
    { foreground_scale: 1 },
    { unknown: true },
  ])
    expect(validPlacement(value, 'scene')).toBe(false);
  for (const scale of [0.69, 1.31, Infinity, '1'])
    expect(validPlacement({ foreground_scale: scale }, 'glassware')).toBe(false);
  expect(validPlacement({ foreground_anchor: ['center'] }, 'glassware')).toBe(false);
});

test('effective placement applies valid legacy fields independently and preserves defaults', () => {
  const result = composeArtwork({ type: 'beer', id: 1 }, 'night', {
    scene: art({
      variant_fallback: 'day_for_night',
      placement: { focal_point: { x: 0.9, y: 0.2 }, scrim: 'surface', unknown: true },
    }),
    foreground: art({
      variant: 'transparent',
      alpha_channel: true,
      placement: { foreground_anchor: 'bottom_center', foreground_scale: 1.2 },
    }),
  });
  expect(result.surfaces[0]).toMatchObject({
    id: 'beer_card',
    layers: [
      {
        fit: 'cover',
        crop: 'focal',
        placement: { focal_point: { x: 0.9, y: 0.2 } },
        presentation: { fallback_matte: 'day_card', surface_scrim_opacity: 0.85 },
      },
      {
        fit: 'contain',
        crop: 'none',
        placement: { foreground_anchor: 'bottom_center', foreground_scale: 1.2 },
        presentation: { variant: 'transparent', alpha_channel: true, fallback_matte: 'none' },
      },
    ],
  });
  expect(result.surfaces[1].layers[0].placement.focal_point).toEqual({ x: 0.9, y: 0.2 });
});

test('generic stamps never imply earned art and designated stamps still require server state', () => {
  const generic = composeArtwork({ type: 'collection', id: 1 }, 'day', {
    stamp: art({ source: 'global_default' }),
  });
  expect(
    generic.surfaces.find(s => s.id === 'passport_grid')?.layers[0].presentation,
  ).toMatchObject({
    stamp_treatment: 'generic_neutral',
    earned_treatment: 'server_confirmed_designated_only',
  });
  const designated = { ...art({ source: 'collection_designated' }), is_designated: true };
  expect(
    composeArtwork({ type: 'collection', id: 1 }, 'night', { stamp: designated }).surfaces.find(
      s => s.id === 'passport_detail',
    )?.layers[0].presentation,
  ).toMatchObject({ stamp_treatment: 'designated' });
});

test('reference geometry preserves aspect and clamps focal crops', () => {
  expect(
    coverCrop({ width: 1000, height: 500 }, { width: 390, height: 300 }, { x: 1, y: 0 }),
  ).toEqual({ x: 350, y: 0, width: 650, height: 500 });
  expect(
    containRect({ width: 100, height: 200 }, { width: 56, height: 72 }, 'bottom_left'),
  ).toEqual({ x: 0, y: 0, width: 36, height: 72 });
  expect(compositionSpecs.curated_avatar.safe_circle_diameter_fraction).toBe(0.8);
  const foreground = foregroundRect(
    { width: 200, height: 100 },
    { width: 320, height: 246 },
    { height_fraction: 0.55, inset_pt: 24 },
    { foreground_anchor: 'bottom_left', foreground_scale: 1.3 },
  );
  expect(foreground.x).toBe(24);
  expect(foreground.width).toBeCloseTo(272);
  expect(foreground.width / foreground.height).toBe(2);
  expect(foreground.y + foreground.height).toBeCloseTo(222);
});
