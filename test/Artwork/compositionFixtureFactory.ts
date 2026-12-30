import { PrismaClient } from '@prisma/client';
import { resolveArtworkBatch, ArtworkTarget, ArtworkTheme } from '../../src/Artwork/resolver';
import { artworkDerivativeKey } from '../../src/Artwork/storage';
import { coverCrop, containRect, foregroundRect } from '../../src/Artwork/composition';

// Entirely synthetic. No storage, database, network or real user data.
const FIXTURE_HASH = 'a'.repeat(64);
function pin(
  role: string,
  target: Record<string, string | number>,
  id: number,
  variants = ['day', 'night'],
) {
  return {
    role,
    ...target,
    asset_id: id,
    version_id: id + 100,
    status: 'published',
    placement: {},
    version: {
      version_number: 1,
      variants: variants.map(variant => ({
        variant,
        alpha_channel: variant === 'transparent' || role === 'avatar',
        derivatives: [
          {
            slot_class: 'fixture',
            width: 100,
            height: 100,
            format: 'png',
            sha256: FIXTURE_HASH,
            storage_ref: artworkDerivativeKey(id, id + 100, variant, 'fixture', 100, FIXTURE_HASH),
          },
        ],
      })),
    },
  };
}
type Pin = ReturnType<typeof pin>;
const beer: ArtworkTarget = { type: 'beer', id: 1, styleId: 2, categoryId: 3 };
const CASES: { name: string; target: ArtworkTarget; theme: ArtworkTheme; pins: Pin[] }[] = [
  {
    name: 'beer_direct_night_transparent',
    target: beer,
    theme: 'night',
    pins: [
      {
        ...pin('scene', { beer_id: 1 }, 10, ['day']),
        placement: { focal_point: { x: 0.8, y: 0.4 } },
      },
      pin('scene', { style_id: 2 }, 11, ['night']),
      pin('glassware', { beer_id: 1 }, 12, ['transparent']),
    ],
  },
  {
    name: 'beer_style_inherited',
    target: beer,
    theme: 'day',
    pins: [pin('scene', { style_id: 2 }, 20), pin('glassware', { category_id: 3 }, 21)],
  },
  {
    name: 'beer_category_global',
    target: beer,
    theme: 'night',
    pins: [
      pin('scene', { category_id: 3 }, 30),
      pin('glassware', { global_slot: 'global.glassware.default' }, 31, ['day']),
    ],
  },
  { name: 'beer_bundled', target: beer, theme: 'day', pins: [] },
  {
    name: 'collection_designated',
    target: { type: 'collection', id: 7 },
    theme: 'night',
    pins: [
      pin('scene', { global_slot: 'global.scene.default' }, 40),
      pin('collection_stamp', { collection_id: 7 }, 41),
    ],
  },
  {
    name: 'collection_generic',
    target: { type: 'collection', id: 8 },
    theme: 'day',
    pins: [pin('collection_stamp', { global_slot: 'global.stamp.generic' }, 42)],
  },
  {
    name: 'avatar_curated',
    target: { type: 'avatar', id: 'AV-01' },
    theme: 'night',
    pins: [pin('avatar', { avatar_id: 'AV-01' }, 50)],
  },
  {
    name: 'avatar_withdrawn',
    target: { type: 'avatar', id: 'AV-01' },
    theme: 'day',
    pins: [{ ...pin('avatar', { avatar_id: 'AV-01' }, 50), status: 'retired' }],
  },
  ...(
    [
      ['global.scene.default', 'scene'],
      ['global.glassware.default', 'glassware'],
      ['global.stamp.generic', 'collection_stamp'],
      ['home.hero', 'scene'],
      ['passport.cover', 'passport'],
      ['app.icon', 'icon'],
      ['app.splash', 'screen_art'],
      ['screen.empty_state', 'screen_art'],
      ['screen.recovery', 'screen_art'],
    ] as const
  ).map(([slot, role]) => ({
    name: 'global_' + slot,
    target: { type: 'global' as const, id: slot, role },
    theme: 'day' as const,
    pins: [pin(role, { global_slot: slot }, 60)],
  })),
];

export async function compositionFixtures() {
  const examples = [];
  for (const item of CASES) {
    const tx = {
      artwork_assignments: {
        findMany: async () => item.pins.filter(p => p.status === 'published'),
      },
      artwork_revision: { findUnique: async () => ({ revision: BigInt(42) }) },
    };
    // Only one target is resolved per case. The stub returns all published
    // candidates and the resolver still selects by role and target key.
    const db = { $transaction: async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx) };
    const [artwork] = await resolveArtworkBatch(
      db as unknown as PrismaClient,
      [item.target],
      item.theme,
      async key => 'fixture://' + key,
    );
    examples.push({ name: item.name, target: item.target, artwork });
  }
  return {
    fixture_version: 1,
    examples,
    geometry: {
      cover_right: coverCrop(
        { width: 1000, height: 500 },
        { width: 390, height: 300 },
        { x: 0.78, y: 0.5 },
      ),
      contain_bottom_left: containRect(
        { width: 100, height: 200 },
        { width: 56, height: 72 },
        'bottom_left',
      ),
      detail_foreground_narrow: foregroundRect(
        { width: 200, height: 100 },
        { width: 320, height: 246.15384615384616 },
        { height_fraction: 0.55, inset_pt: 24 },
        { foreground_anchor: 'bottom_left', foreground_scale: 1 },
      ),
    },
  };
}
