import { Prisma, PrismaClient } from '@prisma/client';
import { ArtworkStorage, artworkStorageConfig } from './storage';
import {
  ArtworkTarget,
  ArtworkTheme,
  DerivativeSigner,
  globalArtworkRole,
  resolveArtworkBatch,
} from './resolver';

export const artworkTheme = (value: unknown): ArtworkTheme => (value === 'night' ? 'night' : 'day');

// Storage configuration is optional for catalog reads. Construct it only when a
// published derivative needs signing. No master reference leaves the resolver.
export const artworkSigner = (): DerivativeSigner => {
  let store: ArtworkStorage | undefined;
  return key => {
    store ??= new ArtworkStorage(artworkStorageConfig(process.env));
    return store.signDerivative(key, 300);
  };
};

export class ArtworkTargetError extends Error {}

// Resolve stable IDs against the catalog rather than accepting client-supplied
// style/category relationships. This lookup never reads user records.
export async function artworkTarget(
  db: PrismaClient,
  type: string,
  value: string,
): Promise<ArtworkTarget | null> {
  if (type === 'global') {
    const role = globalArtworkRole(value);
    if (!role) throw new ArtworkTargetError('Invalid artwork target.');
    return { type, id: value, role };
  }
  if (type === 'avatar') {
    if (!/^AV-(0[1-9]|1[0-3])$/.test(value))
      throw new ArtworkTargetError('Invalid artwork target.');
    return (await db.avatar_catalog.findUnique({ where: { id: value }, select: { id: true } }))
      ? { type, id: value }
      : null;
  }
  if (!/^[1-9]\d*$/.test(value) || Number(value) > 2147483647)
    throw new ArtworkTargetError('Invalid artwork target.');
  const id = Number(value);
  switch (type) {
    case 'beer': {
      const beer = await db.beers.findFirst({
        where: { id, archived_at: null },
        select: { id: true, style_id: true, cat_id: true },
      });
      return beer ? { type, id, styleId: beer.style_id, categoryId: beer.cat_id } : null;
    }
    case 'brewery':
      return (await db.breweries.findFirst({
        where: { id, archived_at: null },
        select: { id: true },
      }))
        ? { type, id }
        : null;
    case 'collection':
      return (await db.collections.findFirst({
        where: { id, retired_at: null },
        select: { id: true },
      }))
        ? { type, id }
        : null;
    case 'style':
      return (await db.styles.findFirst({ where: { id, archived_at: null }, select: { id: true } }))
        ? { type, id }
        : null;
    case 'category':
      return (await db.categories.findFirst({
        where: { id, archived_at: null },
        select: { id: true },
      }))
        ? { type, id }
        : null;
    default:
      throw new ArtworkTargetError('Invalid artwork target.');
  }
}

// Public catalog responses are additive. An unavailable artwork service must
// not break installed clients or change the legacy image and progress fields.
export async function catalogArtwork(
  db: PrismaClient,
  targets: ArtworkTarget[],
  theme: ArtworkTheme,
) {
  try {
    return await resolveArtworkBatch(db, targets, theme, artworkSigner());
  } catch {
    return undefined;
  }
}

export async function collectionArtwork<T extends { id: number }>(
  db: PrismaClient,
  rows: T[],
  theme: ArtworkTheme,
) {
  const art = await catalogArtwork(
    db,
    rows.map(r => ({ type: 'collection', id: r.id })),
    theme,
  );
  return art ? rows.map((row, index) => ({ ...row, artwork: art[index] })) : rows;
}

// A withdrawn selection is retained in users.avatar_id. The absence of a
// published pin resolves to bundled default artwork without any user writes.
export async function selectedAvatar(
  db: PrismaClient,
  avatarId: string | null,
  theme: ArtworkTheme,
) {
  return (await catalogArtwork(db, [{ type: 'avatar', id: avatarId ?? '' }], theme))?.[0];
}

export const targetFromWhere = (where: Prisma.artwork_assignmentsWhereInput): [string, string] => {
  for (const type of ['beer', 'style', 'category', 'brewery', 'collection', 'avatar'] as const) {
    const value = where[(type + '_id') as keyof typeof where];
    if (typeof value === 'string' || typeof value === 'number') return [type, String(value)];
  }
  if (typeof where.global_slot === 'string') return ['global', where.global_slot];
  throw new ArtworkTargetError('Invalid artwork target.');
};
