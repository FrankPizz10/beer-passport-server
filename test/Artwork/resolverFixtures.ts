import { artworkDerivativeKey } from '../../src/Artwork/storage';

export const FIXTURE_HASH = 'a'.repeat(64);
export function fixturePin(
  role: string,
  target: Record<string, number | string>,
  assetId: number,
  variants = ['day', 'night'],
) {
  return {
    id: assetId,
    asset_id: assetId,
    version_id: assetId + 100,
    role,
    status: 'published',
    ...target,
    placement: { focal_point: { x: 0.25, y: 0.5 } },
    version: {
      version_number: 2,
      // Retired asset/version statuses do not invalidate a published pin.
      status: 'retired',
      variants: variants.map(variant => ({
        variant,
        derivatives: [100, 200].map(width => ({
          slot_class: 'beer_row',
          width,
          height: width,
          format: 'png',
          sha256: FIXTURE_HASH,
          storage_ref: artworkDerivativeKey(
            assetId,
            assetId + 100,
            variant,
            'beer_row',
            width,
            FIXTURE_HASH,
          ),
        })),
      })),
    },
  };
}

export function fixtureDb(pins: ReturnType<typeof fixturePin>[]) {
  const findMany = jest.fn(async ({ where }: { where: { OR: Record<string, unknown>[] } }) =>
    pins.filter(
      pin =>
        pin.status === 'published' &&
        where.OR.some(clause =>
          Object.entries(clause).every(
            ([key, value]) => (pin as Record<string, unknown>)[key] === value,
          ),
        ),
    ),
  );
  const tx = {
    artwork_assignments: { findMany },
    artwork_revision: { findUnique: jest.fn(async () => ({ revision: BigInt(42) })) },
  };
  const transaction = jest.fn(async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx));
  return { db: { $transaction: transaction }, findMany, transaction };
}
