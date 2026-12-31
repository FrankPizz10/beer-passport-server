import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { Prisma, PrismaClient } from '@prisma/client';
import sharp from 'sharp';
import {
  ApprovedArtwork,
  ArtworkIngestion,
  ArtworkIngestionPolicy,
  ArtworkSlot,
  ArtworkVariant,
} from './ingestion';
import { ArtworkStorage, artworkDerivativeKey, artworkMasterKey } from './storage';
import {
  ArtworkConflictError,
  ArtworkStateError,
  bumpRevision,
  lockRows,
  runTransaction,
  publishAssignment,
  rollbackToAssignment,
  restoredVersionStatus,
} from './assignments';

type Tx = Prisma.TransactionClient;
type Document = { artwork: ApprovedArtwork; slots: Record<string, ArtworkSlot> };
const hash = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');
const invalid = (message: string): never => {
  throw new ArtworkStateError(message);
};
const conflict = (): never => {
  throw new ArtworkConflictError('Artwork changed; reload and review again.');
};
const ROLES = [
  'scene',
  'glassware',
  'collection_stamp',
  'passport',
  'icon',
  'screen_art',
  'avatar',
];
const NAMES: ArtworkVariant[] = ['day', 'night', 'transparent', 'other'];
const text = (s: unknown, max: number): s is string =>
  typeof s === 'string' &&
  s.length > 0 &&
  s.length <= max &&
  s.trim() === s &&
  !Array.from(s).some(c => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127);

function parseDocument(document: string): Document {
  let d: Document;
  try {
    d = JSON.parse(document) as Document;
  } catch {
    return invalid('Invalid policy document.');
  }
  const a = d?.artwork;
  if (
    !a ||
    !text(a.identity, 100) ||
    !/^[A-Za-z0-9][A-Za-z0-9_.:-]*$/.test(a.identity) ||
    !text(a.title, 255) ||
    !ROLES.includes(a.role) ||
    !a.provenance ||
    !['owner_confirmed', 'licensed'].includes(a.provenance.kind) ||
    !text(a.provenance.sourceId, 256) ||
    !d.slots ||
    !a.variants ||
    (a.role === 'avatar' && !/^AV-(0[1-9]|1[0-3])$/.test(a.identity))
  )
    return invalid('Invalid reviewed policy.');
  if (a.provenance.sourceUrl !== null) {
    let u: URL;
    try {
      u = new URL(a.provenance.sourceUrl);
    } catch {
      return invalid('Invalid provenance URL.');
    }
    if (u.protocol !== 'https:' || u.username || u.password || !text(a.provenance.sourceUrl, 512))
      return invalid('Invalid provenance URL.');
  }
  const variants = Object.entries(a.variants) as [
    ArtworkVariant,
    NonNullable<ApprovedArtwork['variants'][ArtworkVariant]>,
  ][];
  if (
    !variants.length ||
    variants.length > 4 ||
    (a.role === 'avatar' && (variants.length !== 2 || !a.variants.day || !a.variants.night))
  )
    return invalid('Invalid policy variants.');
  let pixels = 0;
  for (const [name, rule] of variants) {
    const slot = rule && d.slots[rule.slot];
    if (
      !NAMES.includes(name) ||
      !rule ||
      !/^[a-f0-9]{64}$/.test(rule.sha256) ||
      !text(rule.sourceId, 256) ||
      !text(rule.slot, 64) ||
      !/^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*){0,2}$/.test(rule.slot) ||
      !slot ||
      slot.role !== a.role ||
      !Number.isSafeInteger(slot.width) ||
      !Number.isSafeInteger(slot.height) ||
      slot.width < 1 ||
      slot.height < 1 ||
      slot.width * 3 > 8192 ||
      slot.height * 3 > 8192 ||
      !['contain', 'cover'].includes(slot.fit) ||
      (a.role === 'avatar' && (slot.fit !== 'contain' || slot.width !== slot.height)) ||
      (slot.fit === 'cover' &&
        (!slot.focal ||
          !Number.isFinite(slot.focal.x) ||
          !Number.isFinite(slot.focal.y) ||
          slot.focal.x < 0 ||
          slot.focal.x > 1 ||
          slot.focal.y < 0 ||
          slot.focal.y > 1))
    )
      return invalid('Invalid policy slot.');
    pixels += slot.width * slot.height * 14;
  }
  if (pixels > 16777216 || Object.keys(d.slots).length > 8)
    return invalid('Policy exceeds limits.');
  return d;
}

const policyMaps = (d: Document): ArtworkIngestionPolicy => ({
  approved: new Map([[d.artwork.identity, d.artwork]]),
  slots: new Map(Object.entries(d.slots)),
});

// Only deployment pinned, server owned documents can be registered. Admin input
// selects a digest; it cannot supply a policy or claim that review occurred.
export async function registerPolicy(db: PrismaClient, digest: string, actor: string) {
  const file = process.env.ARTWORK_REVIEWED_POLICIES_FILE;
  const pinned = process.env.ARTWORK_REVIEWED_POLICIES_SHA256;
  if (!file || !pinned || !/^[a-f0-9]{64}$/.test(pinned))
    return invalid('Reviewed policy registry is not configured.');
  const info = await stat(file);
  if (info.size > 1024 * 1024) return invalid('Policy registry exceeds limit.');
  const bytes = await readFile(file);
  if (bytes.length > 1024 * 1024 || hash(bytes) !== pinned)
    return invalid('Policy registry pin mismatch.');
  let docs: unknown;
  try {
    docs = JSON.parse(bytes.toString('utf8'));
  } catch {
    return invalid('Invalid policy registry.');
  }
  if (!Array.isArray(docs) || docs.length > 1024) return invalid('Invalid policy registry.');
  const document = docs.map(d => JSON.stringify(d)).find(d => hash(d) === digest);
  if (!document) return invalid('Policy is not in the reviewed registry.');
  parseDocument(document);
  return runTransaction(db, async tx => {
    const old = await tx.artwork_reviewed_policies.findUnique({ where: { sha256: digest } });
    if (old) return old;
    const policy = await tx.artwork_reviewed_policies.create({
      data: { sha256: digest, document, registered_by: actor },
    });
    await tx.artwork_lifecycle_events.create({
      data: {
        policy_id: policy.id,
        action: 'policy_registered',
        actor_uid: actor,
      },
    });
    return policy;
  });
}

async function loadPolicy(db: PrismaClient | Tx, id: number) {
  const p = await db.artwork_reviewed_policies.findUnique({ where: { id } });
  if (!p || hash(p.document) !== p.sha256) return invalid('Reviewed policy unavailable.');
  return { ...p, parsed: parseDocument(p.document) };
}

export async function ingestReviewed(
  db: PrismaClient,
  store: ArtworkStorage,
  policyId: number,
  submissions: Parameters<ArtworkIngestion['ingest']>[1],
  actor: string,
) {
  const p = await loadPolicy(db, policyId);
  const result = await new ArtworkIngestion(db, store, policyMaps(p.parsed)).ingest(
    p.parsed.artwork.identity,
    submissions,
    actor,
    p.id,
  );
  // Local avatar buffers are deliberately not returned by the HTTP API.
  return { assetId: result.assetId, versionId: result.versionId, reused: result.reused };
}

const include = {
  asset: true,
  policy: true,
  variants: {
    include: { derivatives: { orderBy: { id: 'asc' as const } } },
    orderBy: { id: 'asc' as const },
  },
} satisfies Prisma.artwork_versionsInclude;

async function snapshot(db: PrismaClient | Tx, id: number) {
  const v = await db.artwork_versions.findUnique({ where: { id }, include });
  if (!v) return invalid('Version not found.');
  return v;
}
type Snapshot = Awaited<ReturnType<typeof snapshot>>;
// Include every relevant immutable reference and eligibility field; timestamps
// are deliberately excluded so unrelated writes do not authorize stale data.
const fingerprint = (v: Snapshot) =>
  hash(
    JSON.stringify({
      id: v.id,
      asset_id: v.asset_id,
      status: v.status,
      policy_id: v.policy_id,
      master: v.master_storage_ref,
      sha: v.master_sha256,
      width: v.width,
      height: v.height,
      alpha: v.alpha_channel,
      number: v.version_number,
      asset: [
        v.asset.id,
        v.asset.role,
        v.asset.title,
        v.asset.status,
        v.asset.provenance_source_kind,
        v.asset.provenance_source_ref,
        v.asset.rights_status,
      ],
      policy: v.policy && [v.policy.id, v.policy.sha256, v.policy.document],
      variants: v.variants.map(x => [
        x.id,
        x.variant,
        x.master_storage_ref,
        x.master_sha256,
        x.width,
        x.height,
        x.alpha_channel,
        x.derivatives.map(d => [
          d.id,
          d.slot_class,
          d.width,
          d.height,
          d.format,
          d.byte_size,
          d.sha256,
          d.storage_ref,
        ]),
      ]),
    }),
  );

async function verify(v: Snapshot, store: ArtworkStorage) {
  if (!v.policy || !v.policy_id || hash(v.policy.document) !== v.policy.sha256)
    return invalid('Version has no reviewed policy.');
  const d = parseDocument(v.policy.document);
  const a = d.artwork;
  const rights = a.provenance.kind === 'owner_confirmed' ? 'owned' : 'licensed';
  if (
    v.asset.role !== a.role ||
    v.asset.title !== a.title ||
    v.asset.provenance_source_kind !== a.provenance.kind ||
    v.asset.rights_status !== rights ||
    v.asset.provenance_source_ref !== `${a.identity}|${JSON.stringify(a.provenance)}`
  )
    return invalid('Provenance or rights mismatch.');
  const required = NAMES.filter(n => a.variants[n]);
  if (v.variants.length !== required.length) return invalid('Incomplete variant coverage.');
  const signal = AbortSignal.timeout(120000);
  const inspect = async (
    key: string,
    sha: string,
    width: number,
    height: number,
    alpha: boolean | null,
    size: number | null,
    format: string | null,
  ) => {
    const head = await store.head(key, AbortSignal.any([signal, AbortSignal.timeout(8000)]));
    const limit = format ? 80 * 1024 * 1024 : 16 * 1024 * 1024;
    if (
      !head.size ||
      head.size > limit ||
      (size !== null && head.size !== size) ||
      head.sha256 !== sha
    )
      return invalid('Stored object metadata mismatch.');
    const bytes = await store.get(key, AbortSignal.any([signal, AbortSignal.timeout(8000)]));
    if (bytes.length !== head.size || hash(bytes) !== sha)
      return invalid('Stored content mismatch.');
    const m = await sharp(bytes, { limitInputPixels: 16777216, failOn: 'warning' })
      .timeout({ seconds: 10 })
      .metadata();
    const mime: Record<string, string> = {
      png: 'image/png',
      jpeg: 'image/jpeg',
      webp: 'image/webp',
    };
    if (
      !m.format ||
      !mime[m.format] ||
      head.contentType !== mime[m.format] ||
      (format && m.format !== format) ||
      m.width !== width ||
      m.height !== height ||
      (alpha !== null && Boolean(m.hasAlpha) !== alpha) ||
      (m.pages ?? 1) !== 1 ||
      (m.orientation ?? 1) !== 1
    )
      return invalid('Stored image metadata mismatch.');
    // Decode pixels as well as headers to reject truncated image data.
    await sharp(bytes, { limitInputPixels: 16777216, failOn: 'warning' })
      .timeout({ seconds: 10 })
      .raw()
      .toBuffer();
  };
  for (const name of required) {
    const x = v.variants.find(z => z.variant === name);
    const rule = a.variants[name];
    if (!rule) return invalid('Incomplete variant coverage.');
    if (
      !x ||
      x.master_sha256 !== rule.sha256 ||
      x.master_storage_ref !== artworkMasterKey(v.asset_id, v.id, name, rule.sha256)
    )
      return invalid('Master reference mismatch.');
    if (
      name === required[0] &&
      (v.master_sha256 !== x.master_sha256 ||
        v.master_storage_ref !== x.master_storage_ref ||
        v.width !== x.width ||
        v.height !== x.height ||
        v.alpha_channel !== x.alpha_channel)
    )
      return invalid('Primary master mismatch.');
    if (a.role === 'avatar' && (x.width !== 1024 || x.height !== 1024 || !x.alpha_channel))
      return invalid('Invalid avatar master.');
    await inspect(
      x.master_storage_ref,
      x.master_sha256,
      x.width,
      x.height,
      x.alpha_channel,
      null,
      null,
    );
    const slot = d.slots[rule.slot];
    if (x.derivatives.length !== 3) return invalid('Incomplete derivative coverage.');
    for (const scale of [1, 2, 3]) {
      const maxW = slot.width * scale,
        maxH = slot.height * scale;
      const ratio = Math.min(maxW / x.width, maxH / x.height);
      const w = slot.fit === 'cover' ? maxW : Math.max(1, Math.round(x.width * ratio));
      const h = slot.fit === 'cover' ? maxH : Math.max(1, Math.round(x.height * ratio));
      const der = x.derivatives.find(
        y => y.slot_class === rule.slot && y.width === w && y.height === h,
      );
      if (
        !der ||
        der.format !== 'png' ||
        der.byte_size < 1 ||
        !/^[a-f0-9]{64}$/.test(der.sha256) ||
        der.storage_ref !==
          artworkDerivativeKey(
            v.asset_id,
            v.id,
            name,
            rule.slot.split('.').join('_'),
            w,
            der.sha256,
          )
      )
        return invalid('Derivative reference mismatch.');
      await inspect(der.storage_ref, der.sha256, w, h, null, der.byte_size, 'png');
    }
  }
}

let verifying = 0;
async function checked(db: PrismaClient, store: ArtworkStorage, id: number) {
  if (verifying >= 2) throw new ArtworkConflictError('Artwork verification busy; retry later.');
  verifying++;
  try {
    const v = await snapshot(db, id);
    await verify(v, store);
    return v;
  } finally {
    verifying--;
  }
}
async function unchanged(tx: Tx, v: Snapshot) {
  if (fingerprint(await snapshot(tx, v.id)) !== fingerprint(v)) conflict();
}
async function event(
  tx: Tx,
  actor: string,
  action: string,
  assetId: number,
  versionId: number | null,
  from: string,
  to: string,
) {
  await tx.artwork_lifecycle_events.create({
    data: {
      actor_uid: actor,
      action,
      asset_id: assetId,
      version_id: versionId,
      from_status: from,
      to_status: to,
    },
  });
}

export async function approveVersion(
  db: PrismaClient,
  store: ArtworkStorage,
  id: number,
  actor: string,
) {
  const v = await checked(db, store, id);
  if (v.status !== 'draft' || !['draft', 'approved'].includes(v.asset.status))
    return invalid('Not an approvable draft.');
  return runTransaction(db, async tx => {
    await lockRows(tx, [v.asset_id], [], []);
    const all = await tx.artwork_versions.findMany({
      where: { asset_id: v.asset_id },
      select: { id: true },
    });
    await lockRows(
      tx,
      [],
      all.map(x => x.id),
      [],
    );
    await unchanged(tx, v);
    const newer = await tx.artwork_versions.findFirst({
      where: {
        asset_id: v.asset_id,
        status: { in: ['approved', 'superseded'] },
        version_number: { gt: v.version_number },
      },
    });
    if (newer) return conflict();
    const older = await tx.artwork_versions.findMany({
      where: { asset_id: v.asset_id, status: 'approved', id: { not: v.id } },
      orderBy: { id: 'asc' },
    });
    for (const old of older) {
      await tx.artwork_versions.update({ where: { id: old.id }, data: { status: 'superseded' } });
      await event(tx, actor, 'version_superseded', v.asset_id, old.id, 'approved', 'superseded');
    }
    if (v.asset.status === 'draft') {
      await tx.artwork_assets.update({
        where: { id: v.asset_id },
        data: { status: 'approved', reviewed_by_uid: actor },
      });
      await event(tx, actor, 'asset_approved', v.asset_id, null, 'draft', 'approved');
    }
    await tx.artwork_versions.update({
      where: { id },
      data: { status: 'approved', reviewed_by_uid: actor },
    });
    await event(tx, actor, 'version_approved', v.asset_id, id, 'draft', 'approved');
    return { revision: await bumpRevision(tx) };
  });
}

export async function changeRetirement(
  db: PrismaClient,
  store: ArtworkStorage | undefined,
  kind: 'asset' | 'version',
  id: number,
  restore: boolean,
  actor: string,
) {
  if (kind === 'asset') {
    return runTransaction(db, async tx => {
      await lockRows(tx, [id], [], []);
      const a = await tx.artwork_assets.findUnique({ where: { id } });
      if (!a) return invalid('Asset not found.');
      if (restore || a.status !== 'approved') return invalid('Asset cannot be retired here.');
      await tx.artwork_assets.update({ where: { id }, data: { status: 'retired' } });
      await event(tx, actor, 'asset_retired', id, null, 'approved', 'retired');
      return { revision: await bumpRevision(tx) };
    });
  }
  const before = await snapshot(db, id);
  if (restore && !store) return invalid('Storage required for restoration.');
  const v = restore && store ? await checked(db, store, id) : before;
  return runTransaction(db, async tx => {
    await lockRows(tx, [v.asset_id], [id], []);
    await unchanged(tx, v);
    if (
      v.asset.status !== 'approved' ||
      (restore ? v.status !== 'retired' : !['approved', 'superseded'].includes(v.status))
    )
      return invalid('Version transition is not permitted.');
    const status = restore ? await restoredVersionStatus(tx, v) : 'retired';
    await tx.artwork_versions.update({ where: { id }, data: { status } });
    await event(
      tx,
      actor,
      restore ? 'version_restored' : 'version_retired',
      v.asset_id,
      id,
      v.status,
      status,
    );
    return { revision: await bumpRevision(tx) };
  });
}

export async function publishReviewed(
  db: PrismaClient,
  store: ArtworkStorage,
  id: number,
  rollback: boolean,
  expected: number | null,
  actor: string,
) {
  const a = await db.artwork_assignments.findUnique({ where: { id } });
  if (!a) return invalid('Assignment not found.');
  const v = await checked(db, store, a.version_id);
  const guard = (tx: Tx) => unchanged(tx, v);
  return rollback
    ? rollbackToAssignment(db, id, actor, guard, expected)
    : publishAssignment(db, id, actor, guard, expected);
}

// Restoration requires a verified approved historical version. The asset and
// version are rechecked under the same locks used by publication.
export async function restoreAsset(
  db: PrismaClient,
  store: ArtworkStorage,
  assetId: number,
  versionId: number,
  actor: string,
) {
  const v = await checked(db, store, versionId);
  if (
    v.asset_id !== assetId ||
    v.asset.status !== 'retired' ||
    !['approved', 'superseded'].includes(v.status)
  )
    return invalid('Invalid restoration version.');
  return runTransaction(db, async tx => {
    await lockRows(tx, [assetId], [versionId], []);
    await unchanged(tx, v);
    await tx.artwork_assets.update({
      where: { id: assetId },
      data: { status: 'approved', reviewed_by_uid: actor },
    });
    await event(tx, actor, 'asset_restored', assetId, null, 'retired', 'approved');
    return { revision: await bumpRevision(tx) };
  });
}

// Assignment previews require a currently published pin. Signing occurs outside
// the transaction; the final locked check is the authorization point.
export async function assignmentPreview(
  db: PrismaClient,
  store: ArtworkStorage,
  assignmentId: number,
  derivativeId: number,
) {
  const a = await db.artwork_assignments.findUnique({ where: { id: assignmentId } });
  const d = await db.artwork_derivatives.findUnique({
    where: { id: derivativeId },
    include: { variant: true },
  });
  if (
    !a ||
    a.status !== 'published' ||
    !d ||
    d.variant.version_id !== a.version_id ||
    d.storage_ref !==
      artworkDerivativeKey(
        a.asset_id,
        a.version_id,
        d.variant.variant,
        d.slot_class.split('.').join('_'),
        d.width,
        d.sha256,
      )
  )
    return invalid('Published derivative unavailable.');
  const head = await store.head(d.storage_ref, AbortSignal.timeout(8000));
  if (head.sha256 !== d.sha256 || head.size !== d.byte_size || head.contentType !== 'image/png')
    return invalid('Derivative metadata mismatch.');
  const url = await store.signDerivative(d.storage_ref, 120);
  await runTransaction(db, async tx => {
    await lockRows(tx, [a.asset_id], [a.version_id], [a.id]);
    const fresh = await tx.artwork_assignments.findUnique({ where: { id: a.id } });
    if (!fresh || fresh.status !== 'published' || fresh.version_id !== a.version_id)
      return conflict();
  });
  return { url, expiresIn: 120 };
}
