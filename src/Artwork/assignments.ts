// Artwork assignment lifecycle transactions (Batch 3 data foundation).
//
// Implements the transaction rules of the hub mapping contract
// (product/redesign/Digital_Artwork_Mapping_Contract.md sections 2.3,
// 2.5, 2.6, 5.3):
//
// - Fixed lock order in every transaction: asset rows, version rows,
//   assignment rows (ascending primary key within each class), then the
//   artwork revision counter.
// - Publication re-checks assignability under lock: asset approved,
//   version approved or superseded. Retired art is never newly
//   published, including by rollback.
// - State change, audit events, and the revision increment commit or
//   abort together. Unique-index arbitration (simultaneous first
//   publications, stamp races) and database-detected deadlocks abort
//   the whole transaction and surface as ArtworkConflictError; nothing
//   is retried automatically.
// - Artwork operations never touch user_badges, collections membership,
//   or beverage_images history.
//
// This module is not wired to any route or resolver in Batch 3. The
// current image resolver and API fields are unchanged.
import { Prisma, PrismaClient } from '@prisma/client';

export class ArtworkConflictError extends Error {
  readonly code = 'artwork_conflict';
  constructor(message: string) {
    super(message);
    this.name = 'ArtworkConflictError';
  }
}

export class ArtworkStateError extends Error {
  readonly code = 'artwork_state';
  constructor(message: string) {
    super(message);
    this.name = 'ArtworkStateError';
  }
}

type Tx = Prisma.TransactionClient;

const isConflict = (error: unknown): boolean => {
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    // Unique arbitration or a transaction write conflict/deadlock.
    if (error.code === 'P2002' || error.code === 'P2034') return true;
  }
  const message = error instanceof Error ? error.message : String(error);
  // 23505 unique_violation, 40P01 deadlock_detected (raw SQL paths).
  return (
    message.includes('23505') ||
    message.includes('40P01') ||
    message.includes('deadlock detected') ||
    message.includes('duplicate key value violates unique constraint')
  );
};

export const runTransaction = async <T>(
  prisma: PrismaClient,
  work: (tx: Tx) => Promise<T>,
): Promise<T> => {
  try {
    return await prisma.$transaction(work, {
      isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
      maxWait: 10000,
      timeout: 30000,
    });
  } catch (error) {
    if (error instanceof ArtworkConflictError || error instanceof ArtworkStateError) {
      throw error;
    }
    if (isConflict(error)) {
      throw new ArtworkConflictError(
        'A concurrent artwork change won this race. Re-check the ' +
          'current published state and re-confirm; nothing was changed.',
      );
    }
    throw error;
  }
};

// Lock rows in the contract order. Callers pass every asset, version,
// and assignment id the transaction will touch; ids are de-duplicated
// and sorted ascending within each class.
export const lockRows = async (
  tx: Tx,
  assetIds: number[],
  versionIds: number[],
  assignmentIds: number[],
): Promise<void> => {
  const sorted = (ids: number[]) => [...new Set(ids)].sort((a, b) => a - b);
  for (const id of sorted(assetIds)) {
    await tx.$queryRaw`SELECT id FROM artwork_assets WHERE id = ${id} FOR UPDATE`;
  }
  for (const id of sorted(versionIds)) {
    await tx.$queryRaw`SELECT id FROM artwork_versions WHERE id = ${id} FOR UPDATE`;
  }
  for (const id of sorted(assignmentIds)) {
    await tx.$queryRaw`SELECT id FROM artwork_assignments WHERE id = ${id} FOR UPDATE`;
  }
};

export const bumpRevision = async (tx: Tx): Promise<bigint> => {
  const rows = await tx.$queryRaw<{ revision: bigint }[]>`
    UPDATE artwork_revision
    SET revision = revision + 1, updated_at = CURRENT_TIMESTAMP
    WHERE id = 1
    RETURNING revision`;
  return rows[0].revision;
};

const writeEvent = async (
  tx: Tx,
  assignmentId: number,
  event: string,
  actorUid: string | null,
  previousVersionId: number | null,
  newVersionId: number | null,
  note: string | null,
): Promise<void> => {
  await tx.artwork_assignment_events.create({
    data: {
      assignment_id: assignmentId,
      event,
      actor_uid: actorUid,
      previous_version_id: previousVersionId,
      new_version_id: newVersionId,
      note,
    },
  });
};

const assertAssignable = async (tx: Tx, assetId: number, versionId: number): Promise<void> => {
  const asset = await tx.artwork_assets.findUnique({ where: { id: assetId } });
  const version = await tx.artwork_versions.findUnique({
    where: { id: versionId },
  });
  if (!asset || !version) {
    throw new ArtworkStateError('Artwork asset or version no longer exists.');
  }
  if (asset.status !== 'approved') {
    throw new ArtworkStateError(
      `Artwork asset ${assetId} is ${asset.status}; only approved assets ` + 'can be published.',
    );
  }
  if (version.status !== 'approved' && version.status !== 'superseded') {
    throw new ArtworkStateError(
      `Artwork version ${versionId} is ${version.status}; only approved ` +
        'versions can be published. Un-retire it explicitly or publish ' +
        'a replacement.',
    );
  }
};

export type PublishResult = { assignmentId: number; revision: bigint };

// Publish a draft assignment, retiring the currently published
// assignment for the same (target, role) in the same transaction.
export const publishAssignment = async (
  prisma: PrismaClient,
  assignmentId: number,
  actorUid: string | null,
  guard?: (tx: Tx) => Promise<void>,
  expectedCurrent?: number | null,
): Promise<PublishResult> =>
  runTransaction(prisma, async tx => {
    const draft = await tx.artwork_assignments.findUnique({
      where: { id: assignmentId },
    });
    if (!draft) {
      throw new ArtworkStateError(`Assignment ${assignmentId} does not exist.`);
    }
    if (draft.status !== 'draft') {
      throw new ArtworkConflictError(`Assignment ${assignmentId} is ${draft.status}, not draft.`);
    }
    const current = await tx.artwork_assignments.findFirst({
      where: {
        role: draft.role,
        status: 'published',
        beer_id: draft.beer_id,
        style_id: draft.style_id,
        category_id: draft.category_id,
        brewery_id: draft.brewery_id,
        collection_id: draft.collection_id,
        avatar_id: draft.avatar_id,
        global_slot: draft.global_slot,
      },
    });
    await lockRows(
      tx,
      [draft.asset_id, ...(current ? [current.asset_id] : [])],
      [draft.version_id, ...(current ? [current.version_id] : [])],
      [draft.id, ...(current ? [current.id] : [])],
    );
    const fresh = await tx.artwork_assignments.findUnique({ where: { id: draft.id } });
    if (
      !fresh ||
      fresh.status !== 'draft' ||
      fresh.asset_id !== draft.asset_id ||
      fresh.version_id !== draft.version_id ||
      (expectedCurrent !== undefined && (current?.id ?? null) !== expectedCurrent)
    ) {
      throw new ArtworkConflictError('The assignment or expected publication changed.');
    }
    if (guard) await guard(tx);
    await assertAssignable(tx, draft.asset_id, draft.version_id);

    if (current) {
      const retired = await tx.artwork_assignments.updateMany({
        where: { id: current.id, status: 'published' },
        data: { status: 'retired' },
      });
      if (retired.count !== 1) {
        throw new ArtworkConflictError('The currently published assignment changed concurrently.');
      }
      await writeEvent(
        tx,
        current.id,
        'retired',
        actorUid,
        current.version_id,
        null,
        'Replaced by a new publication.',
      );
    }
    const published = await tx.artwork_assignments.updateMany({
      where: { id: draft.id, status: 'draft' },
      data: { status: 'published', published_by_uid: actorUid },
    });
    if (published.count !== 1) {
      throw new ArtworkConflictError('The draft assignment changed concurrently.');
    }
    await writeEvent(
      tx,
      draft.id,
      'published',
      actorUid,
      current ? current.version_id : null,
      draft.version_id,
      null,
    );
    const revision = await bumpRevision(tx);
    return { assignmentId: draft.id, revision };
  });

// Retire a published assignment; resolution falls through immediately.
export const retireAssignment = async (
  prisma: PrismaClient,
  assignmentId: number,
  actorUid: string | null,
): Promise<PublishResult> =>
  runTransaction(prisma, async tx => {
    const assignment = await tx.artwork_assignments.findUnique({
      where: { id: assignmentId },
    });
    if (!assignment) {
      throw new ArtworkStateError(`Assignment ${assignmentId} does not exist.`);
    }
    await lockRows(tx, [assignment.asset_id], [assignment.version_id], [assignment.id]);
    const retired = await tx.artwork_assignments.updateMany({
      where: { id: assignment.id, status: 'published' },
      data: { status: 'retired' },
    });
    if (retired.count !== 1) {
      throw new ArtworkConflictError(`Assignment ${assignmentId} is not published.`);
    }
    await writeEvent(tx, assignment.id, 'retired', actorUid, assignment.version_id, null, null);
    const revision = await bumpRevision(tx);
    return { assignmentId: assignment.id, revision };
  });

// Roll back by republishing a retired assignment. Rollback is a
// publication: retired asset/version art is refused, never silently
// restored. Un-retire explicitly first, or publish a replacement.
export const rollbackToAssignment = async (
  prisma: PrismaClient,
  assignmentId: number,
  actorUid: string | null,
  guard?: (tx: Tx) => Promise<void>,
  expectedCurrent?: number | null,
): Promise<PublishResult> =>
  runTransaction(prisma, async tx => {
    const target = await tx.artwork_assignments.findUnique({
      where: { id: assignmentId },
    });
    if (!target) {
      throw new ArtworkStateError(`Assignment ${assignmentId} does not exist.`);
    }
    if (target.status !== 'retired') {
      throw new ArtworkConflictError(
        `Assignment ${assignmentId} is ${target.status}; only a retired ` +
          'assignment can be rolled back to.',
      );
    }
    const current = await tx.artwork_assignments.findFirst({
      where: {
        role: target.role,
        status: 'published',
        beer_id: target.beer_id,
        style_id: target.style_id,
        category_id: target.category_id,
        brewery_id: target.brewery_id,
        collection_id: target.collection_id,
        avatar_id: target.avatar_id,
        global_slot: target.global_slot,
      },
    });
    await lockRows(
      tx,
      [target.asset_id, ...(current ? [current.asset_id] : [])],
      [target.version_id, ...(current ? [current.version_id] : [])],
      [target.id, ...(current ? [current.id] : [])],
    );
    if (expectedCurrent !== undefined && (current?.id ?? null) !== expectedCurrent)
      throw new ArtworkConflictError('The expected publication changed.');
    if (guard) await guard(tx);
    await assertAssignable(tx, target.asset_id, target.version_id);

    if (current) {
      const retired = await tx.artwork_assignments.updateMany({
        where: { id: current.id, status: 'published' },
        data: { status: 'retired' },
      });
      if (retired.count !== 1) {
        throw new ArtworkConflictError('The currently published assignment changed concurrently.');
      }
      await writeEvent(
        tx,
        current.id,
        'retired',
        actorUid,
        current.version_id,
        null,
        'Replaced by rollback.',
      );
    }
    const restored = await tx.artwork_assignments.updateMany({
      where: { id: target.id, status: 'retired' },
      data: { status: 'published', published_by_uid: actorUid },
    });
    if (restored.count !== 1) {
      throw new ArtworkConflictError('The rollback target changed concurrently.');
    }
    await writeEvent(
      tx,
      target.id,
      'rolled_back',
      actorUid,
      current ? current.version_id : null,
      target.version_id,
      null,
    );
    const revision = await bumpRevision(tx);
    return { assignmentId: target.id, revision };
  });

// Retire an asset or version. Existing published pins keep resolving;
// new assignments and publications referencing them are refused by
// assertAssignable. Lock order matches publication, so a race resolves
// to exactly one of the contract's two outcomes.
export const retireVersion = async (prisma: PrismaClient, versionId: number): Promise<void> =>
  runTransaction(prisma, async tx => {
    const version = await tx.artwork_versions.findUnique({
      where: { id: versionId },
    });
    if (!version) {
      throw new ArtworkStateError(`Version ${versionId} does not exist.`);
    }
    await lockRows(tx, [version.asset_id], [version.id], []);
    const updated = await tx.artwork_versions.updateMany({
      where: { id: version.id, status: { in: ['approved', 'superseded'] } },
      data: { status: 'retired' },
    });
    if (updated.count !== 1) {
      throw new ArtworkConflictError(
        `Version ${versionId} is ${version.status} and cannot be retired.`,
      );
    }
  });

// Call while holding the asset lock. Restoration never displaces a current
// approved version. A newer reviewed version also keeps this version historical
// when that newer version has itself been retired.
export const restoredVersionStatus = async (
  tx: Tx,
  version: { id: number; asset_id: number; version_number: number },
): Promise<'approved' | 'superseded'> => {
  const newerOrCurrent = await tx.artwork_versions.findFirst({
    where: {
      asset_id: version.asset_id,
      id: { not: version.id },
      OR: [
        { status: 'approved' },
        {
          version_number: { gt: version.version_number },
          OR: [{ status: 'superseded' }, { status: 'retired', reviewed_by_uid: { not: null } }],
        },
      ],
    },
    select: { id: true },
  });
  return newerOrCurrent ? 'superseded' : 'approved';
};

// Explicit un-retirement is refused while the asset is retired.
export const unretireVersion = async (prisma: PrismaClient, versionId: number): Promise<void> =>
  runTransaction(prisma, async tx => {
    const version = await tx.artwork_versions.findUnique({
      where: { id: versionId },
    });
    if (!version) {
      throw new ArtworkStateError(`Version ${versionId} does not exist.`);
    }
    await lockRows(tx, [version.asset_id], [version.id], []);
    const asset = await tx.artwork_assets.findUnique({
      where: { id: version.asset_id },
    });
    if (!asset || asset.status === 'retired') {
      throw new ArtworkStateError('Cannot un-retire a version whose asset is retired.');
    }
    const status = await restoredVersionStatus(tx, version);
    const updated = await tx.artwork_versions.updateMany({
      where: { id: version.id, status: 'retired' },
      data: { status },
    });
    if (updated.count !== 1) {
      throw new ArtworkConflictError(`Version ${versionId} is ${version.status}, not retired.`);
    }
  });
