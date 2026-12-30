import { artworkAdminDb, verifiedArtworkAdminDb } from '../../src/Artwork/adminDb';

const ORIGINAL = process.env.DATABASE_URL_ARTWORK_ADMIN;
afterEach(() => {
  if (ORIGINAL === undefined) delete process.env.DATABASE_URL_ARTWORK_ADMIN;
  else process.env.DATABASE_URL_ARTWORK_ADMIN = ORIGINAL;
});

test('fails closed without an explicitly dedicated artwork admin URL', async () => {
  delete process.env.DATABASE_URL_ARTWORK_ADMIN;
  expect(() => artworkAdminDb()).toThrow('Artwork administration database unavailable.');
  await expect(verifiedArtworkAdminDb()).rejects.toThrow(
    'Artwork administration database unavailable.',
  );
});

test('rejects public runtime and migration identities without exposing connection details', () => {
  for (const user of ['beerpassport_server_runtime', 'postgres']) {
    process.env.DATABASE_URL_ARTWORK_ADMIN =
      'postgresql://' + user + ':synthetic@127.0.0.1/beerpassport';
    expect(() => artworkAdminDb()).toThrow('Artwork administration database unavailable.');
  }
});
