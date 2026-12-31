import { createHash } from 'node:crypto';
import { Prisma, PrismaClient } from '@prisma/client';
import sharp from 'sharp';
import { ArtworkStorage, artworkDerivativeKey, artworkMasterKey } from './storage';

// Inventory v1 is a proposal. Only a separately reviewed, server-owned mapping
// authorizes an identity, its complete variant set and its slot specifications.
export type ArtworkRole =
  | 'scene'
  | 'glassware'
  | 'collection_stamp'
  | 'passport'
  | 'icon'
  | 'screen_art'
  | 'avatar';
export type ArtworkVariant = 'day' | 'night' | 'transparent' | 'other';
export interface InventoryArtwork {
  asset_id: string;
  relative_path: string;
  file_name: string;
  byte_size: number;
  format: string;
  width: number;
  height: number;
  alpha_channel: boolean;
  transparent_pixels: boolean | null;
  sha256: string;
  candidate_role: string | null;
  variant_theme: string | null;
  kind: string;
  proposed_slot: string | null;
  group_id: string | null;
  provenance: { source_id: string | null; source_url: string | null };
  rights_status: string;
  status: string;
  notes: string | null;
}
export interface ApprovedArtwork {
  identity: string;
  title: string;
  role: ArtworkRole;
  // Trusted review record, never constructed from an unreviewed inventory.
  provenance: { kind: 'owner_confirmed' | 'licensed'; sourceId: string; sourceUrl: string | null };
  variants: Partial<Record<ArtworkVariant, { sha256: string; sourceId: string; slot: string }>>;
}
export interface ArtworkSlot {
  role: ArtworkRole;
  // Approved point dimensions. The contract specifies 1x, 2x and 3x.
  width: number;
  height: number;
  fit: 'contain' | 'cover';
  // Required for cover; normalized coordinates from the reviewed slot contract.
  focal?: { x: number; y: number };
}
export interface ArtworkIngestionPolicy {
  approved: ReadonlyMap<string, ApprovedArtwork>;
  slots: ReadonlyMap<string, ArtworkSlot>;
}
export interface ArtworkSubmission {
  entry: InventoryArtwork;
  bytes: Buffer;
}
export interface ArtworkObjectStore {
  put: ArtworkStorage['put'];
  head: ArtworkStorage['head'];
  get: ArtworkStorage['get'];
}
const limits = {
  bytes: 16 * 1024 * 1024,
  pixels: 16_777_216,
  dimension: 8192,
  variants: 4,
  slots: 8,
};
const roles = new Set([
  'scene',
  'glassware',
  'collection_stamp',
  'passport',
  'icon',
  'screen_art',
  'avatar',
]);
const variants = new Set(['day', 'night', 'transparent', 'other']);
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const hashPattern = /^[a-f0-9]{64}$/;
function fail(message: string): never {
  throw new Error(`Artwork ingestion: ${message}`);
}
const hasControl = (s: string) =>
  Array.from(s).some(c => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127);
const safePath = (path: string) =>
  typeof path === 'string' &&
  path.length <= 1024 &&
  !/[\\:]/.test(path) &&
  !hasControl(path) &&
  path.split('/').every(part => part !== '' && part !== '.' && part !== '..');
const validText = (s: unknown, max: number): s is string =>
  typeof s === 'string' && s.length > 0 && s.length <= max && s.trim() === s && !hasControl(s);

// Bound concurrent native decodes in this process. Sharp also limits input pixels
// and each pipeline has a native timeout. Callers may retry a busy rejection.
let processing = 0;
async function processImage<T>(work: () => Promise<T>): Promise<T> {
  if (processing >= 2) fail('processor busy');
  processing++;
  try {
    return await work();
  } finally {
    processing--;
  }
}
const image = (bytes: Buffer) =>
  sharp(bytes, {
    limitInputPixels: limits.pixels,
    failOn: 'warning',
    sequentialRead: true,
  }).timeout({ seconds: 10 });
const mime = { png: 'image/png', jpeg: 'image/jpeg', webp: 'image/webp' } as const;
type ImageFormat = keyof typeof mime;

// Scale the 1024px master around its center, allowing for resampling edges.
export function avatarFitSize(width: number, masterRadius: number): number {
  return Math.max(
    1,
    Math.min(width, Math.floor((1024 * Math.max(0, width * 0.4 - 5)) / masterRadius)),
  );
}

// Measure the outer corners of every nontransparent pixel, in source pixels.
function radius(data: Buffer, width: number, height: number): number {
  let r2 = 0;
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      if (!data[(y * width + x) * 4 + 3]) continue;
      const dx = Math.abs(x + 0.5 - width / 2) + 0.5;
      const dy = Math.abs(y + 0.5 - height / 2) + 0.5;
      r2 = Math.max(r2, dx * dx + dy * dy);
    }
  return Math.sqrt(r2);
}
async function prepare(
  entry: InventoryArtwork,
  input: Buffer,
  role: ArtworkRole,
  slots: [string, ArtworkSlot][],
) {
  if (!Buffer.isBuffer(input) || input.length < 1 || input.length > limits.bytes)
    fail('invalid byte size');
  // Own the bytes before any asynchronous work or storage calls.
  const bytes = Buffer.from(input);
  if (!safePath(entry.relative_path) || entry.file_name !== entry.relative_path.split('/').pop())
    fail('unsafe path');
  if (
    !hashPattern.test(entry.sha256) ||
    entry.asset_id !== `sha256:${entry.sha256}` ||
    sha(bytes) !== entry.sha256 ||
    entry.byte_size !== bytes.length
  )
    fail('manifest hash or size mismatch');
  const meta = await image(bytes).metadata();
  if (!meta.format || !(meta.format in mime) || meta.format !== entry.format)
    fail('unsupported or mismatched format');
  const format = meta.format as ImageFormat;
  const extensions: Record<ImageFormat, RegExp> = {
    png: /\.png$/i,
    jpeg: /\.jpe?g$/i,
    webp: /\.webp$/i,
  };
  if (!extensions[format].test(entry.file_name))
    fail('file extension does not match decoded format');
  if (
    !meta.width ||
    !meta.height ||
    meta.width !== entry.width ||
    meta.height !== entry.height ||
    meta.width > limits.dimension ||
    meta.height > limits.dimension ||
    meta.width * meta.height > limits.pixels ||
    Boolean(meta.hasAlpha) !== entry.alpha_channel ||
    (meta.pages ?? 1) !== 1 ||
    (meta.orientation ?? 1) !== 1
  )
    fail('invalid image dimensions, alpha or orientation');
  if (role === 'avatar' && (meta.width !== 1024 || meta.height !== 1024 || !meta.hasAlpha))
    fail('avatar requires a transparent 1024 square master');
  // Decode every pixel, including for non-avatar images, to reject corrupt data.
  const raw = await image(bytes).toColourspace('srgb').ensureAlpha().raw().toBuffer();
  let transparent = false;
  for (let i = 3; i < raw.length; i += 4)
    if (raw[i] < 255) {
      transparent = true;
      break;
    }
  if (entry.transparent_pixels !== null && entry.transparent_pixels !== transparent)
    fail('transparent pixel mismatch');
  const r = role === 'avatar' ? radius(raw, meta.width, meta.height) : 0;
  if (role === 'avatar' && (!transparent || !r))
    fail('avatar requires visible artwork and transparency');
  const derivatives: {
    slot: string;
    width: number;
    height: number;
    format: 'png';
    bytes: Buffer;
    sha256: string;
  }[] = [];
  for (const [slot, spec] of slots) {
    for (const scale of [1, 2, 3]) {
      const width = spec.width * scale,
        height = spec.height * scale;
      if (width > limits.dimension || height > limits.dimension || width * height > limits.pixels)
        fail('slot exceeds processing limits');
      let pipeline: ReturnType<typeof sharp>;
      if (role === 'avatar') {
        if (width !== height) fail('avatar slot must be square');
        // Fit around the canvas center, with room for the resampling filter.
        const size = avatarFitSize(width, r);
        const fitted = await image(bytes).resize(size, size, { fit: 'fill' }).png().toBuffer();
        const offset = Math.floor((width - size) / 2);
        pipeline = sharp({
          create: { width, height, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
        })
          .composite([{ input: fitted, left: offset, top: offset }])
          .timeout({ seconds: 10 });
      } else {
        if (spec.fit === 'contain') {
          if (Math.min(width / meta.width, height / meta.height) > 1)
            fail('master is smaller than approved slot');
          pipeline = image(bytes).resize(width, height, {
            fit: 'inside',
            withoutEnlargement: true,
          });
        } else {
          const focal = spec.focal;
          if (
            !focal ||
            !Number.isFinite(focal.x) ||
            !Number.isFinite(focal.y) ||
            focal.x < 0 ||
            focal.x > 1 ||
            focal.y < 0 ||
            focal.y > 1
          )
            fail('cover requires approved focal point');
          const cropWidth = Math.min(meta.width, Math.floor((meta.height * width) / height));
          const cropHeight = Math.min(meta.height, Math.floor((meta.width * height) / width));
          if (cropWidth < width || cropHeight < height)
            fail('master is smaller than approved slot');
          const left = Math.max(
            0,
            Math.min(meta.width - cropWidth, Math.round(focal.x * meta.width - cropWidth / 2)),
          );
          const top = Math.max(
            0,
            Math.min(meta.height - cropHeight, Math.round(focal.y * meta.height - cropHeight / 2)),
          );
          pipeline = image(bytes)
            .extract({ left, top, width: cropWidth, height: cropHeight })
            .resize(width, height, { fit: 'cover' });
        }
      }
      const result = await pipeline.png().toBuffer({ resolveWithObject: true });
      if (spec.fit === 'cover' && (result.info.width !== width || result.info.height !== height))
        fail('invalid cover dimensions');
      if (role === 'avatar') {
        const pixels = await image(result.data)
          .toColourspace('srgb')
          .ensureAlpha()
          .raw()
          .toBuffer();
        if (radius(pixels, width, height) > width * 0.4) fail('avatar exceeds safe circle');
      }
      derivatives.push({
        slot,
        width: result.info.width,
        height: result.info.height,
        format: 'png',
        bytes: result.data,
        sha256: sha(result.data),
      });
    }
  }
  return {
    bytes,
    format,
    width: meta.width,
    height: meta.height,
    alpha: Boolean(meta.hasAlpha),
    derivatives,
  };
}

const ORDER: ArtworkVariant[] = ['day', 'night', 'transparent', 'other'];
type Prepared = Awaited<ReturnType<typeof prepare>>;
type PreparedVariant = { name: ArtworkVariant; slot: string; sha256: string; data: Prepared };
let activeIngestions = 0;
const missing = (e: unknown) =>
  (e as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode;

export class ArtworkIngestion {
  private readonly _policy: ArtworkIngestionPolicy;
  constructor(
    private readonly _db: PrismaClient,
    private readonly _store: ArtworkObjectStore,
    policy: ArtworkIngestionPolicy,
    private readonly _requestTimeoutMs = 8000,
  ) {
    if (!Number.isInteger(_requestTimeoutMs) || _requestTimeoutMs < 1 || _requestTimeoutMs > 8000)
      fail('invalid storage deadline');
    // Isolate the reviewed policy from later caller mutation.
    this._policy = structuredClone(policy);
  }

  private async _request<T>(
    signal: AbortSignal,
    operation: (requestSignal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    for (let attempt = 0; attempt < 2; attempt++) {
      signal.throwIfAborted();
      const request = AbortSignal.any([signal, AbortSignal.timeout(this._requestTimeoutMs)]);
      let onAbort!: () => void;
      const aborted = new Promise<never>((_, reject) => {
        onAbort = () => reject(request.reason);
        request.addEventListener('abort', onAbort, { once: true });
      });
      try {
        return await Promise.race([operation(request), aborted]);
      } catch (error) {
        const status = missing(error);
        if (
          signal.aborted ||
          attempt === 1 ||
          (!request.aborted && status !== 429 && !(status && status >= 500))
        )
          throw error;
      } finally {
        request.removeEventListener('abort', onAbort);
      }
    }
    return fail('storage retry exhausted');
  }

  private async _objects(
    assetId: number,
    versionId: number,
    prepared: PreparedVariant[],
    signal: AbortSignal,
    write: boolean,
  ) {
    const verify = async (key: string, bytes: Buffer, contentType: string) => {
      if (write) {
        try {
          await this._request(signal, s => this._store.put(key, bytes, contentType, s));
        } catch (error) {
          if (missing(error) !== 412) throw error;
        }
      }
      const head = await this._request(signal, s => this._store.head(key, s));
      if (
        head.size !== bytes.length ||
        head.contentType !== contentType ||
        head.sha256 !== sha(bytes)
      )
        fail('stored metadata mismatch');
      if (!(await this._request(signal, s => this._store.get(key, s))).equals(bytes))
        fail('stored bytes mismatch');
    };
    for (const p of prepared) {
      await verify(
        artworkMasterKey(assetId, versionId, p.name, p.sha256),
        p.data.bytes,
        mime[p.data.format],
      );
      for (const d of p.data.derivatives) {
        await verify(
          artworkDerivativeKey(
            assetId,
            versionId,
            p.name,
            p.slot.split('.').join('_'),
            d.width,
            d.sha256,
          ),
          d.bytes,
          mime.png,
        );
      }
    }
  }

  async ingest(
    identity: string,
    submissions: Partial<Record<ArtworkVariant, ArtworkSubmission>>,
    actorUid: string,
    policyId?: number,
  ) {
    if (activeIngestions >= 2) fail('ingestion busy');
    activeIngestions++;
    try {
      return await this._ingest(
        identity,
        submissions,
        actorUid,
        AbortSignal.timeout(120000),
        policyId,
      );
    } finally {
      activeIngestions--;
    }
  }

  private async _ingest(
    identity: string,
    submissions: Partial<Record<ArtworkVariant, ArtworkSubmission>>,
    actorUid: string,
    signal: AbortSignal,
    policyId?: number,
  ) {
    if (
      !validText(identity, 100) ||
      !/^[A-Za-z0-9][A-Za-z0-9_.:-]*$/.test(identity) ||
      !validText(actorUid, 128)
    )
      fail('invalid identity or actor');
    const approved = this._policy.approved.get(identity);
    if (
      !approved ||
      approved.identity !== identity ||
      !roles.has(approved.role) ||
      !validText(approved.title, 255) ||
      !['owner_confirmed', 'licensed'].includes(approved.provenance.kind) ||
      !validText(approved.provenance.sourceId, 256)
    )
      fail('identity lacks approved provenance');
    const sourceUrl = approved.provenance.sourceUrl;
    if (sourceUrl !== null) {
      let url: URL;
      try {
        url = new URL(sourceUrl);
      } catch {
        return fail('invalid provenance URL');
      }
      if (url.protocol !== 'https:' || url.username || url.password || !validText(sourceUrl, 512))
        fail('invalid provenance URL');
    }
    if (approved.role === 'avatar' && !/^AV-(0[1-9]|1[0-3])$/.test(identity))
      fail('invalid curated avatar identity');
    const names = ORDER.filter(v => approved.variants[v]);
    if (
      approved.role === 'avatar' &&
      (names.length !== 2 || !names.includes('day') || !names.includes('night'))
    )
      fail('curated avatars require Day and Night');
    if (
      !names.length ||
      names.length > limits.variants ||
      Object.keys(approved.variants).length !== names.length ||
      Object.keys(submissions).length !== names.length ||
      Object.keys(submissions).some(v => !variants.has(v))
    )
      fail('incomplete variant set');
    const ref = `${identity}|${JSON.stringify(approved.provenance)}`;
    if (ref.length > 1024) fail('provenance reference too long');
    // Snapshot the entire submission before yielding to native processing.
    const inputs = names.map(name => {
      const item = submissions[name];
      const rule = approved.variants[name];
      if (!rule) return fail('incomplete variant set');
      if (!item || !Buffer.isBuffer(item.bytes) || item.bytes.length > limits.bytes)
        return fail('invalid submission');
      const entry = structuredClone(item.entry);
      const rights = approved.provenance.kind === 'owner_confirmed' ? 'owned' : 'licensed';
      if (
        entry.status !== 'approved' ||
        entry.kind !== 'individual' ||
        entry.candidate_role !== approved.role ||
        entry.variant_theme !== name ||
        entry.sha256 !== rule.sha256 ||
        !hashPattern.test(rule.sha256) ||
        !validText(rule.sourceId, 256) ||
        entry.provenance?.source_id !== rule.sourceId ||
        entry.provenance?.source_url !== sourceUrl ||
        entry.rights_status !== rights ||
        entry.proposed_slot !== rule.slot
      )
        fail('manifest does not match approved mapping');
      const slot = this._policy.slots.get(rule.slot);
      if (
        !slot ||
        slot.role !== approved.role ||
        !/^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*){0,2}$/.test(rule.slot) ||
        rule.slot.length > 64 ||
        !Number.isSafeInteger(slot.width) ||
        !Number.isSafeInteger(slot.height) ||
        slot.width < 1 ||
        slot.height < 1 ||
        !['contain', 'cover'].includes(slot.fit) ||
        (approved.role === 'avatar' && slot.fit !== 'contain')
      )
        fail('invalid approved slot');
      return { name, entry, bytes: Buffer.from(item.bytes), slot: rule.slot, spec: slot };
    });
    // At most 8 slot definitions and 16 MP of output per submission.
    const slotNames = new Set(inputs.map(i => i.slot));
    const pixels = inputs.reduce((n, i) => n + i.spec.width * i.spec.height * 14, 0);
    if (slotNames.size > limits.slots || pixels > limits.pixels) fail('output budget exceeded');
    const prepared = await processImage(async () => {
      const out: PreparedVariant[] = [];
      for (const i of inputs)
        out.push({
          name: i.name,
          slot: i.slot,
          sha256: i.entry.sha256,
          data: await prepare(i.entry, i.bytes, approved.role, [[i.slot, i.spec]]),
        });
      return out;
    });
    // Local preview only, generated from the fitted derivative. Never uploaded.
    const previews: Partial<Record<ArtworkVariant, Buffer>> = {};
    if (approved.role === 'avatar') {
      await processImage(async () => {
        for (const p of prepared) {
          const largest = p.data.derivatives[2];
          previews[p.name] = await image(largest.bytes).resize(256, 256).png().toBuffer();
        }
      });
    }
    // Allocate an ID without creating a visible version. PostgreSQL sequences do
    // not reuse rolled-back values. Only the final transaction inserts a draft.
    let candidate: { assetId: number; versionId: number } | undefined;
    let verifiedId: number | undefined;
    for (let round = 0; round < 6; round++) {
      signal.throwIfAborted();
      const step = await this._db.$transaction(
        async tx => {
          await tx.$executeRaw`SET LOCAL lock_timeout = '2s'`;
          await tx.$executeRaw`SET LOCAL statement_timeout = '4s'`;
          await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`artwork-ingest:${identity}`}, 0))::text`;
          const ids = await tx.$queryRaw<
            { id: number }[]
          >`SELECT id FROM artwork_assets WHERE split_part(provenance_source_ref, '|', 1) = ${identity}`;
          const matches = await tx.artwork_assets.findMany({
            where: { id: { in: ids.map(row => row.id) } },
          });
          if (matches.length > 1) fail('ambiguous existing identity');
          let asset = matches[0];
          if (asset) {
            await tx.$queryRaw`SELECT id FROM artwork_assets WHERE id = ${asset.id} FOR UPDATE`;
            asset = await tx.artwork_assets.findUniqueOrThrow({ where: { id: asset.id } });
            if (
              asset.role !== approved.role ||
              asset.provenance_source_ref !== ref ||
              asset.provenance_source_kind !== approved.provenance.kind ||
              asset.rights_status !==
                (approved.provenance.kind === 'owner_confirmed' ? 'owned' : 'licensed') ||
              asset.status === 'retired'
            )
              fail('existing identity conflicts with approval');
          } else {
            if (candidate) fail('asset disappeared during ingestion');
            asset = await tx.artwork_assets.create({
              data: {
                role: approved.role,
                title: approved.title,
                status: 'draft',
                provenance_source_kind: approved.provenance.kind,
                provenance_source_ref: ref,
                rights_status:
                  approved.provenance.kind === 'owner_confirmed' ? 'owned' : 'licensed',
                created_by_uid: actorUid,
              },
            });
          }
          if (candidate && candidate.assetId !== asset.id) fail('asset changed during ingestion');
          const versions = await tx.artwork_versions.findMany({
            where: {
              asset_id: asset.id,
              ...(policyId === undefined ? {} : { policy_id: policyId }),
              master_sha256: prepared[0].sha256,
              status: { in: ['draft', 'approved'] },
            },
            orderBy: { version_number: 'desc' },
            include: { variants: { include: { derivatives: true } } },
          });
          const matching = versions.find(v => {
            const primary = prepared[0];
            return (
              (policyId === undefined || v.policy_id === policyId) &&
              v.master_sha256 === primary.sha256 &&
              v.width === primary.data.width &&
              v.height === primary.data.height &&
              v.alpha_channel === primary.data.alpha &&
              v.master_storage_ref ===
                artworkMasterKey(asset.id, v.id, primary.name, primary.sha256) &&
              v.variants.length === prepared.length &&
              prepared.every(p => {
                const old = v.variants.find(x => x.variant === p.name);
                return (
                  old &&
                  old.master_sha256 === p.sha256 &&
                  old.master_storage_ref === artworkMasterKey(asset.id, v.id, p.name, p.sha256) &&
                  old.width === p.data.width &&
                  old.height === p.data.height &&
                  old.alpha_channel === p.data.alpha &&
                  old.derivatives.length === p.data.derivatives.length &&
                  p.data.derivatives.every(d =>
                    old.derivatives.some(
                      o =>
                        o.slot_class === p.slot &&
                        o.width === d.width &&
                        o.height === d.height &&
                        o.format === d.format &&
                        o.byte_size === d.bytes.length &&
                        o.sha256 === d.sha256 &&
                        o.storage_ref ===
                          artworkDerivativeKey(
                            asset.id,
                            v.id,
                            p.name,
                            p.slot.split('.').join('_'),
                            d.width,
                            d.sha256,
                          ),
                    ),
                  )
                );
              })
            );
          });
          // Recheck eligibility and all references under the same asset lock used
          // by retirement. A prior verification alone never authorizes reuse.
          if (matching) {
            if (matching.id === verifiedId)
              return {
                kind: 'done' as const,
                assetId: asset.id,
                versionId: matching.id,
                reused: true,
              };
            return { kind: 'verify' as const, assetId: asset.id, versionId: matching.id };
          }
          if (!candidate) {
            const [allocated] = await tx.$queryRaw<
              { id: number }[]
            >`SELECT nextval(pg_get_serial_sequence('artwork_versions', 'id'))::int AS id`;
            return { kind: 'upload' as const, assetId: asset.id, versionId: allocated.id };
          }
          // The candidate objects have already been verified outside this transaction.
          const latest = await tx.artwork_versions.findFirst({
            where: { asset_id: asset.id },
            orderBy: { version_number: 'desc' },
            select: { version_number: true },
          });
          const first = prepared[0];
          const version = await tx.artwork_versions.create({
            data: {
              id: candidate.versionId,
              asset_id: asset.id,
              ...(policyId === undefined ? {} : { policy_id: policyId }),
              version_number: (latest?.version_number ?? 0) + 1,
              status: 'draft',
              master_sha256: first.sha256,
              width: first.data.width,
              height: first.data.height,
              alpha_channel: first.data.alpha,
              created_by_uid: actorUid,
              master_storage_ref: artworkMasterKey(
                asset.id,
                candidate.versionId,
                first.name,
                first.sha256,
              ),
            },
          });
          for (const p of prepared) {
            const variant = await tx.artwork_variants.create({
              data: {
                version_id: version.id,
                variant: p.name,
                master_storage_ref: artworkMasterKey(asset.id, version.id, p.name, p.sha256),
                master_sha256: p.sha256,
                width: p.data.width,
                height: p.data.height,
                alpha_channel: p.data.alpha,
              },
            });
            for (const d of p.data.derivatives) {
              await tx.artwork_derivatives.create({
                data: {
                  variant_id: variant.id,
                  slot_class: p.slot,
                  width: d.width,
                  height: d.height,
                  format: d.format,
                  byte_size: d.bytes.length,
                  sha256: d.sha256,
                  storage_ref: artworkDerivativeKey(
                    asset.id,
                    version.id,
                    p.name,
                    p.slot.split('.').join('_'),
                    d.width,
                    d.sha256,
                  ),
                },
              });
            }
          }
          return { kind: 'done' as const, assetId: asset.id, versionId: version.id, reused: false };
        },
        {
          isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
          maxWait: 3000,
          timeout: 5000,
        },
      );
      if (step.kind === 'done')
        return { assetId: step.assetId, versionId: step.versionId, reused: step.reused, previews };
      if (step.kind === 'upload') {
        candidate = { assetId: step.assetId, versionId: step.versionId };
        await this._objects(candidate.assetId, candidate.versionId, prepared, signal, true);
      } else {
        await this._objects(step.assetId, step.versionId, prepared, signal, false);
        verifiedId = step.versionId;
      }
    }
    return fail('concurrent lifecycle changes, retry ingestion');
  }
}
