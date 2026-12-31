import { createHash } from 'node:crypto';
import sharp from 'sharp';
import {
  ApprovedArtwork,
  ArtworkIngestionPolicy,
  ArtworkSubmission,
  ArtworkVariant,
} from '../../src/Artwork/ingestion';

export const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
export async function fixture(identity = 'synthetic-scene', color = '#224466') {
  const bytes = await sharp({
    create: { width: 64, height: 64, channels: 4, background: { r: 20, g: 40, b: 60, alpha: 0.5 } },
  })
    .tint(color)
    .png()
    .toBuffer();
  const sha256 = digest(bytes);
  const entry = {
    asset_id: `sha256:${sha256}`,
    relative_path: 'scenes/synthetic.png',
    file_name: 'synthetic.png',
    byte_size: bytes.length,
    format: 'png',
    width: 64,
    height: 64,
    alpha_channel: true,
    transparent_pixels: true,
    sha256,
    candidate_role: 'scene',
    variant_theme: 'day',
    kind: 'individual',
    proposed_slot: 'home.hero',
    group_id: null,
    provenance: { source_id: 'synthetic-source', source_url: null },
    rights_status: 'owned',
    status: 'approved',
    notes: null,
  };
  const approved = {
    identity,
    title: 'Synthetic scene',
    role: 'scene',
    provenance: { kind: 'owner_confirmed', sourceId: 'synthetic-package', sourceUrl: null },
    variants: { day: { sha256, sourceId: 'synthetic-source', slot: 'home.hero' } },
  } satisfies ApprovedArtwork;
  const policy: ArtworkIngestionPolicy = {
    approved: new Map([[identity, approved]]),
    slots: new Map([
      ['home.hero', { role: 'scene', width: 16, height: 16, fit: 'contain' as const }],
    ]),
  };
  const submissions: Partial<Record<ArtworkVariant, ArtworkSubmission>> = { day: { entry, bytes } };
  return { identity, bytes, entry, approved, policy, submissions };
}
