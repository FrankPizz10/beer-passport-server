import { createHash } from 'node:crypto';
import {
  ArtworkStorage,
  artworkDerivativeKey,
  artworkMasterKey,
  artworkStorageConfig,
} from '../../src/Artwork/storage';

const env = {
  ARTWORK_STORAGE_MODE: 'local',
  ARTWORK_STORAGE_BUCKET: 'beerpassport-artwork-local',
  ARTWORK_STORAGE_REGION: 'us-east-1',
  ARTWORK_STORAGE_ENDPOINT: 'http://artwork-storage:9000',
  ARTWORK_STORAGE_SIGNING_ENDPOINT: 'http://127.0.0.1:19000',
  ARTWORK_STORAGE_ACCESS_KEY: 'local-test-access',
  ARTWORK_STORAGE_SECRET_KEY: 'local-test-secret-only',
};
const SHA = createHash('sha256').update('synthetic').digest('hex');

test('local configuration requires every field and rejects external endpoints', () => {
  for (const name of Object.keys(env)) {
    expect(() => artworkStorageConfig({ ...env, [name]: undefined })).toThrow();
  }
  for (const endpoint of [
    'https://s3.amazonaws.com',
    'http://example.com:9000',
    'http://artwork-storage:9000',
    'http://127.0.0.1:19000/path',
  ]) {
    expect(() =>
      artworkStorageConfig({ ...env, ARTWORK_STORAGE_SIGNING_ENDPOINT: endpoint }),
    ).toThrow();
  }
  expect(() =>
    artworkStorageConfig({ ...env, ARTWORK_STORAGE_ENDPOINT: 'https://s3.amazonaws.com' }),
  ).toThrow();
  expect(() =>
    artworkStorageConfig({ ...env, ARTWORK_STORAGE_BUCKET: 'production-bucket' }),
  ).toThrow();
  expect(() => artworkStorageConfig({ ...env, ARTWORK_STORAGE_MODE: 'aws' })).toThrow();
  expect(
    artworkStorageConfig({
      ARTWORK_STORAGE_MODE: 'aws',
      ARTWORK_STORAGE_BUCKET: 'example-bucket',
      ARTWORK_STORAGE_REGION: 'us-east-1',
    }).mode,
  ).toBe('aws');
});

test('keys reject traversal, invalid hashes and master signing', async () => {
  const storage = new ArtworkStorage(artworkStorageConfig(env));
  expect(() => artworkMasterKey(1, 2, '../day', SHA)).toThrow();
  expect(() => artworkDerivativeKey(0, 2, 'day', 'card', 256, SHA)).toThrow();
  expect(() => artworkMasterKey(1, 2, 'day', 'bad')).toThrow();
  const master = artworkMasterKey(1, 2, 'day', SHA);
  await expect(storage.signDerivative(master, 30)).rejects.toThrow('Master');
  await expect(storage.signDerivativeHead(master, 30)).rejects.toThrow('Master');
  await expect(storage.put(master, Buffer.from('wrong'), 'image/png')).rejects.toThrow('hash');
  await expect(
    storage.signDerivative(artworkDerivativeKey(1, 2, 'day', 'card', 256, SHA), 3601),
  ).rejects.toThrow();
  await expect(storage.head('../other')).rejects.toThrow('key');
});

test('local CORS accepts only a bounded set of explicit loopback origins', async () => {
  const storage = new ArtworkStorage(artworkStorageConfig(env));
  for (const origins of [
    [],
    ['http://127.0.0.1:3001', 'http://127.0.0.1:3001'],
    ['http://127.0.0.1:3001', 'https://example.invalid'],
    ['http://localhost:3001/path'],
    ['http://user@localhost:3001'],
    ['*'],
  ]) {
    await expect(storage.initializeLocalBucket(origins)).rejects.toThrow();
  }
});
