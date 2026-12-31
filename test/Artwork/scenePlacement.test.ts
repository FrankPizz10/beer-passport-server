import { PrismaClient } from '@prisma/client';
import {
  composeArtwork,
  containRect,
  foregroundRect,
  validPlacement,
} from '../../src/Artwork/composition';
import { ResolvedArtwork, resolveArtworkBatch } from '../../src/Artwork/resolver';
import { fixtureDb, fixturePin } from './resolverFixtures';

const preference = {
  anchor: 'bottom_left' as const,
  height_fraction: 0.6,
  inset_x_fraction: 0.08,
  inset_y_fraction: 0.06,
};

test('validates scene preferences and preserves the role boundary', () => {
  expect(validPlacement({ foreground_preference: preference }, 'scene')).toBe(true);
  expect(validPlacement({ foreground_preference: preference }, 'glassware')).toBe(false);
  for (const changes of [
    { anchor: 'center' },
    { height_fraction: 0.29 },
    { height_fraction: 0.81 },
    { height_fraction: NaN },
    { inset_x_fraction: -0.01 },
    { inset_x_fraction: 0.21 },
    { inset_y_fraction: Infinity },
    { inset_y_fraction: '0.06' },
    { extra: true },
  ])
    expect(validPlacement({ foreground_preference: { ...preference, ...changes } }, 'scene')).toBe(
      false,
    );
  for (const value of [null, [], {}, { anchor: 'bottom_left' }])
    expect(validPlacement({ foreground_preference: value }, 'scene')).toBe(false);
  expect(validPlacement({ foreground_anchor: 'bottom_right' }, 'glassware')).toBe(true);
  expect(validPlacement({ foreground_anchor: 'bottom_right' }, 'scene')).toBe(false);
});

test('independent scenes and vessels resolve through the canonical response with theme parity', async () => {
  const scene = fixturePin('scene', { category_id: 3 }, 10);
  Object.assign(scene.placement, { foreground_preference: preference, secret: 'hidden' });
  const other = fixturePin('scene', { category_id: 4 }, 11);
  Object.assign(other.placement, {
    foreground_preference: { ...preference, anchor: 'bottom_right', height_fraction: 0.5 },
  });
  const pins = [
    scene,
    other,
    fixturePin('glassware', { style_id: 2 }, 20, ['transparent']),
    fixturePin('glassware', { style_id: 5 }, 21, ['transparent']),
  ];
  const targets = [
    { type: 'beer' as const, id: 1, categoryId: 3, styleId: 2 },
    { type: 'beer' as const, id: 2, categoryId: 3, styleId: 5 },
    { type: 'beer' as const, id: 3, categoryId: 4, styleId: 2 },
  ];
  const db = fixtureDb(pins).db as unknown as PrismaClient;
  const resolve = (theme: 'day' | 'night') =>
    resolveArtworkBatch(db, targets, theme, async () => 'fixture://art');
  const day = await resolve('day');
  const night = await resolve('night');
  expect(
    day.map(x => [
      (x.scene as ResolvedArtwork).asset_id,
      (x.foreground as ResolvedArtwork).asset_id,
    ]),
  ).toEqual([
    [10, 20],
    [10, 21],
    [11, 20],
  ]);
  for (let i = 0; i < day.length; i++) {
    const detail = (x: (typeof day)[number]) => {
      const surface = x.composition.surfaces.find(s => s.id === 'beer_detail');
      if (!surface) throw new Error('Missing detail surface');
      return surface;
    };
    expect(detail(day[i]).layers[1]).toMatchObject({
      placement: { foreground_anchor: i === 2 ? 'bottom_right' : 'bottom_left' },
      box: { height_fraction: i === 2 ? 0.5 : 0.6, inset_x_fraction: 0.08, inset_y_fraction: 0.06 },
      placement_source: { anchor: 'scene', height: 'scene', insets: 'scene' },
    });
    expect(detail(day[i]).layers.map(l => [l.box, l.placement])).toEqual(
      detail(night[i]).layers.map(l => [l.box, l.placement]),
    );
    expect(day[i].composition.surfaces[0].layers[1]).toMatchObject({
      box: { width_pt: 56, height_pt: 72 },
      placement: { foreground_anchor: 'bottom_left' },
    });
  }
  expect(JSON.stringify(day)).not.toContain('hidden');
});

test('legacy overrides win per field and missing preferences retain the old layout', async () => {
  const scene = fixturePin('scene', { beer_id: 1 }, 10);
  Object.assign(scene.placement, { foreground_preference: preference });
  const glass = fixturePin('glassware', { beer_id: 1 }, 20);
  Object.assign(glass.placement, { foreground_anchor: 'center', foreground_scale: 1.2 });
  const resolve = async () =>
    (
      await resolveArtworkBatch(
        fixtureDb([scene, glass]).db as unknown as PrismaClient,
        [{ type: 'beer', id: 1 }],
        'day',
        async () => 'fixture://art',
      )
    )[0].composition.surfaces[1].layers[1];
  expect(await resolve()).toMatchObject({
    placement: { foreground_anchor: 'center', foreground_scale: 1.2 },
    box: { height_fraction: 0.55, inset_x_fraction: 0.08 },
    placement_source: { anchor: 'glassware', height: 'glassware', insets: 'scene' },
  });
  delete (scene.placement as Record<string, unknown>).foreground_preference;
  expect(await resolve()).toMatchObject({
    box: { height_fraction: 0.55, inset_pt: 24 },
    placement: { foreground_anchor: 'center', foreground_scale: 1.2 },
  });
  const fallback = composeArtwork({ type: 'beer', id: 1 }, 'day', {});
  expect(fallback.surfaces[1].layers[1]).toMatchObject({
    box: { height_fraction: 0.55, inset_pt: 24 },
  });
});

test.each([320, 390])('bounds and aligns detail at %i logical points', width => {
  const surface = { width, height: (width * 300) / 390 };
  const source = { width: 100, height: 200 };
  const box = { height_fraction: 0.6, inset_x_fraction: 0.08, inset_y_fraction: 0.06 };
  for (const anchor of ['bottom_left', 'bottom_center', 'bottom_right'] as const) {
    const rect = foregroundRect(source, surface, box, {
      foreground_anchor: anchor,
      foreground_scale: 1,
    });
    expect(rect.height).toBeCloseTo(surface.height * 0.6);
    expect(rect.y + rect.height).toBeCloseTo(surface.height * 0.94);
    expect(rect.x).toBeCloseTo(
      anchor === 'bottom_left'
        ? width * 0.08
        : anchor === 'bottom_right'
        ? width * 0.92 - rect.width
        : (width - rect.width) / 2,
    );
  }
  const wide = foregroundRect({ width: 1000, height: 100 }, surface, box, {
    foreground_anchor: 'bottom_right',
    foreground_scale: 1.3,
  });
  expect(wide.x).toBeCloseTo(width * 0.08);
  expect(wide.x + wide.width).toBeCloseTo(width * 0.92);
  expect(wide.y).toBeGreaterThanOrEqual(0);
  expect(containRect(source, { width: 56, height: 72 }, 'bottom_right').x).toBe(20);
});
