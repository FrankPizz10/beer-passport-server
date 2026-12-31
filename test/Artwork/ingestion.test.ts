import sharp from 'sharp';
import { PrismaClient } from '@prisma/client';
import { ArtworkIngestion, ArtworkObjectStore, avatarFitSize } from '../../src/Artwork/ingestion';
import { digest, fixture } from './ingestionFixtures';

const neverStore: ArtworkObjectStore = {
  put: async () => {
    throw new Error('unexpected storage');
  },
  head: async () => {
    throw new Error('unexpected storage');
  },
  get: async () => {
    throw new Error('unexpected storage');
  },
};
const service = (policy: Awaited<ReturnType<typeof fixture>>['policy']) =>
  new ArtworkIngestion({} as PrismaClient, neverStore, policy);

test('avatar fitting scales the master radius to the safe circle at each output size', () => {
  expect(avatarFitSize(96, 472.155)).toBe(72);
  expect(avatarFitSize(192, 472.155)).toBe(155);
  expect(avatarFitSize(288, 472.155)).toBe(238);
  expect(avatarFitSize(96, 300)).toBe(96);
});

test('rejects unapproved identities, unsafe paths, provenance and manifest mismatches before storage', async () => {
  const f = await fixture();
  const ingest = service(f.policy);
  await expect(ingest.ingest('unknown', f.submissions, 'tester')).rejects.toThrow(
    'approved provenance',
  );
  for (const patch of [
    { relative_path: '../synthetic.png' },
    { relative_path: '/synthetic.png' },
    { relative_path: 'scenes\\synthetic.png' },
    { sha256: '0'.repeat(64) },
    { byte_size: 1 },
    { width: 63 },
    { format: 'jpeg' },
    { alpha_channel: false },
    { status: 'candidate' },
    { kind: 'sheet' },
    { candidate_role: 'icon' },
    { variant_theme: 'night' },
    { proposed_slot: 'other' },
    { rights_status: 'unknown' },
    { provenance: { source_id: 'untrusted', source_url: null } },
  ]) {
    await expect(
      ingest.ingest(
        f.identity,
        { day: { bytes: f.bytes, entry: { ...f.entry, ...patch } } },
        'tester',
      ),
    ).rejects.toThrow();
  }
});

test('rejects corrupt decoded pixels, oversized bytes and wrong approved slot aspect', async () => {
  const f = await fixture();
  for (const bytes of [
    Buffer.from('not an image'),
    f.bytes.subarray(0, 40),
    Buffer.alloc(16 * 1024 * 1024 + 1),
  ]) {
    const sha256 = digest(bytes);
    f.approved.variants.day.sha256 = sha256;
    const entry = { ...f.entry, sha256, asset_id: `sha256:${sha256}`, byte_size: bytes.length };
    await expect(
      service(f.policy).ingest(f.identity, { day: { entry, bytes } }, 'tester'),
    ).rejects.toThrow();
  }
  const g = await fixture();
  const jpeg = await sharp(g.bytes).jpeg().toBuffer();
  const hash = digest(jpeg);
  g.approved.variants.day.sha256 = hash;
  const entry = {
    ...g.entry,
    sha256: hash,
    asset_id: `sha256:${hash}`,
    byte_size: jpeg.length,
    format: 'jpeg',
    file_name: 'synthetic.jpg',
    relative_path: 'scenes/synthetic.jpg',
    alpha_channel: false,
    transparent_pixels: false,
  };
  const slots = new Map([
    ['home.hero', { role: 'scene' as const, width: 16, height: 12, fit: 'cover' as const }],
  ]);
  await expect(
    service({ ...g.policy, slots }).ingest(g.identity, { day: { bytes: jpeg, entry } }, 'tester'),
  ).rejects.toThrow('focal point');
});

test('rejects excessive dimensions even when the encoded file is small', async () => {
  const f = await fixture();
  const bytes = await sharp({
    create: { width: 8193, height: 1, channels: 3, background: '#123456' },
  })
    .png()
    .toBuffer();
  const sha256 = digest(bytes);
  f.approved.variants.day.sha256 = sha256;
  const entry = {
    ...f.entry,
    sha256,
    asset_id: `sha256:${sha256}`,
    byte_size: bytes.length,
    width: 8193,
    height: 1,
    alpha_channel: false,
    transparent_pixels: false,
  };
  await expect(
    service(f.policy).ingest(f.identity, { day: { entry, bytes } }, 'tester'),
  ).rejects.toThrow('dimensions');
});
