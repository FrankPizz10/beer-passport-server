import { createHash } from 'node:crypto';
import { setDefaultResultOrder } from 'node:dns';
import {
  ArtworkStorage,
  artworkDerivativeKey,
  artworkMasterKey,
  artworkStorageConfig,
} from '../../src/Artwork/storage';

// Run only through scripts/test-artwork-storage.cjs against its owned instance.
const live = process.env.ARTWORK_STORAGE_LIVE === '1' ? describe : describe.skip;
live('isolated RustFS storage', () => {
  setDefaultResultOrder('ipv4first');
  const bytes = Buffer.from('synthetic artwork bytes; no approved assets');
  const sha = createHash('sha256').update(bytes).digest('hex');
  const master = artworkMasterKey(1, 2, 'day', sha);
  const derivative = artworkDerivativeKey(1, 2, 'day', 'card', 256, sha);
  const origin = 'http://localhost:3001';
  let config: ReturnType<typeof artworkStorageConfig>;
  let storage: ArtworkStorage;
  beforeAll(() => {
    config = artworkStorageConfig(process.env);
    if (
      config.mode !== 'local' ||
      !process.env.ARTWORK_STORAGE_ENDPOINT?.startsWith('http://localhost:') ||
      !process.env.ARTWORK_STORAGE_SIGNING_ENDPOINT?.startsWith('http://127.0.0.1:')
    ) {
      throw new Error('Live tests require the isolated local harness');
    }
    storage = new ArtworkStorage(config);
  });

  test('initializes, enforces private immutable writes and signs the client endpoint', async () => {
    expect(config.mode).toBe('local');
    await storage.initializeLocalBucket(origin);
    await storage.initializeLocalBucket(origin);
    await storage.put(master, bytes, 'image/png');
    await storage.put(derivative, bytes, 'image/png');
    await expect(storage.put(derivative, bytes, 'image/png')).rejects.toMatchObject({
      $metadata: { httpStatusCode: 412 },
    });
    expect(await storage.get(master)).toEqual(bytes);
    expect(await storage.head(derivative)).toMatchObject({
      sha256: sha,
      kind: 'derivative',
      size: bytes.length,
      contentType: 'image/png',
    });
    await expect(storage.signDerivative(master, 60)).rejects.toThrow('Master');
    const unsigned = new URL(await storage.signDerivative(derivative, 60));
    expect(unsigned.origin).toBe(process.env.ARTWORK_STORAGE_SIGNING_ENDPOINT);
    const anonymous = new URL(unsigned);
    anonymous.search = '';
    expect((await fetch(anonymous)).status).toBe(403);
    anonymous.pathname = `/${process.env.ARTWORK_STORAGE_BUCKET}/${master}`;
    expect((await fetch(anonymous)).status).toBe(403);
    const signed = await fetch(unsigned, { headers: { Origin: origin } });
    expect(signed.status).toBe(200);
    expect(Buffer.from(await signed.arrayBuffer())).toEqual(bytes);
    expect(signed.headers.get('access-control-allow-origin')).toBe(origin);
    const preflight = await fetch(unsigned, {
      method: 'OPTIONS',
      headers: {
        'Origin': origin,
        'Access-Control-Request-Method': 'GET',
      },
    });
    expect(preflight.status).toBe(200);
    expect(preflight.headers.get('access-control-allow-origin')).toBe(origin);
    const denied = await fetch(unsigned, {
      method: 'OPTIONS',
      headers: {
        'Origin': 'http://untrusted.invalid',
        'Access-Control-Request-Method': 'GET',
      },
    });
    expect(denied.headers.get('access-control-allow-origin')).not.toBe('http://untrusted.invalid');
    const expired = await storage.signDerivative(derivative, 1);
    await new Promise(resolve => setTimeout(resolve, 2500));
    expect((await fetch(expired)).status).toBe(403);
    if (config.mode !== 'local') throw new Error('Local configuration required');
    const bad = new ArtworkStorage({ ...config, secretKey: 'incorrect-local-secret' });
    await expect(bad.head(master)).rejects.toMatchObject({ $metadata: { httpStatusCode: 403 } });
  }, 30000);

  test('retains objects across restart and deletes only unreferenced objects', async () => {
    expect(process.env.ARTWORK_STORAGE_PHASE).toBe('restarted');
    expect(await storage.get(master)).toEqual(bytes);
    expect(await storage.get(derivative)).toEqual(bytes);
    await expect(storage.deleteUnreferenced(derivative, async () => true)).rejects.toThrow(
      'referenced',
    );
    expect(await storage.get(derivative)).toEqual(bytes);
    await storage.deleteUnreferenced(derivative, async () => false);
    await expect(storage.head(derivative)).rejects.toMatchObject({
      $metadata: { httpStatusCode: 404 },
    });
    await storage.deleteUnreferenced(master, async () => false);
  });
});
