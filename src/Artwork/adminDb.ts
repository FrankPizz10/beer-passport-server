import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';

const ROLE = 'beerpassport_artwork_admin';
let client: PrismaClient | undefined;
let verified: Promise<PrismaClient> | undefined;

// No fallback to the public runtime, migration owner or another credential.
// The URL is never included in errors or logs.
export function artworkAdminDb(): PrismaClient {
  if (client) return client;
  let url: URL;
  try {
    url = new URL(process.env.DATABASE_URL_ARTWORK_ADMIN || '');
  } catch {
    throw new Error('Artwork administration database unavailable.');
  }
  if (
    !['postgres:', 'postgresql:'].includes(url.protocol) ||
    decodeURIComponent(url.username) !== ROLE ||
    !url.hostname ||
    !url.pathname.slice(1)
  )
    throw new Error('Artwork administration database unavailable.');
  client = new PrismaClient({ adapter: new PrismaPg({ connectionString: url.toString() }) });
  return client;
}

// Check the actual session identity before admitting any admin request.
// Retry after a failed connection so a transient outage can recover.
export function verifiedArtworkAdminDb(): Promise<PrismaClient> {
  if (!verified) {
    verified = (async () => {
      const db = artworkAdminDb();
      const rows = await db.$queryRaw<{ current_user: string; session_user: string }[]>`
        SELECT current_user::text, session_user::text
      `;
      if (rows.length !== 1 || rows[0].current_user !== ROLE || rows[0].session_user !== ROLE)
        throw new Error('Artwork administration database unavailable.');
      return db;
    })().catch(() => {
      verified = undefined;
      throw new Error('Artwork administration database unavailable.');
    });
  }
  return verified;
}
