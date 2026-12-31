import { Router, Request, Response, NextFunction, json } from 'express';
import { Prisma, PrismaClient } from '@prisma/client';
import { artworkAuthorization, artworkOwner } from '../Artwork/authorization';
import { ArtworkStorage, artworkStorageConfig, artworkDerivativeKey } from '../Artwork/storage';
import {
  ArtworkConflictError,
  ArtworkStateError,
  lockRows,
  runTransaction,
  retireAssignment,
} from '../Artwork/assignments';
import {
  approveVersion,
  changeRetirement,
  ingestReviewed,
  publishReviewed,
  registerPolicy,
  restoreAsset,
  assignmentPreview,
} from '../Artwork/review';
import { ArtworkSubmission, ArtworkVariant } from '../Artwork/ingestion';
import { artworkTarget, artworkTheme, artworkSigner, targetFromWhere } from '../Artwork/catalog';
import { resolveArtworkBatch } from '../Artwork/resolver';
import type { ArtworkRole } from '../Artwork/resolver';
import { validPlacement } from '../Artwork/composition';

class InputError extends Error {}
const bad = (): never => {
  throw new InputError('Invalid request.');
};
const id = (n: unknown): number => {
  if (typeof n === 'string' && /^[1-9]\d*$/.test(n)) n = Number(n);
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 1 || n > 2147483647) return bad();
  return n;
};
const fields = (value: unknown, allowed: string[]): Record<string, unknown> => {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).some(k => !allowed.includes(k))
  )
    return bad();
  return value as Record<string, unknown>;
};
// Keep these combinations aligned with the database target-role constraint.
const targetRoles: Record<string, readonly string[]> = {
  beer: ['scene', 'glassware'],
  style: ['scene', 'glassware'],
  category: ['scene', 'glassware'],
  brewery: ['scene'],
  collection: ['scene', 'collection_stamp'],
  avatar: ['avatar'],
};
const globalRoles: Record<string, string> = {
  'global.stamp.generic': 'collection_stamp',
  'global.scene.default': 'scene',
  'global.glassware.default': 'glassware',
  'home.hero': 'scene',
  'passport.cover': 'passport',
  'app.icon': 'icon',
  'app.splash': 'screen_art',
  'screen.empty_state': 'screen_art',
  'screen.recovery': 'screen_art',
};

const currentAssignmentWhere = (query: Request['query']): Prisma.artwork_assignmentsWhereInput => {
  if (Object.keys(query).some(key => !['targetType', 'targetId', 'role'].includes(key)))
    return bad();
  const { targetType, targetId, role } = query;
  if (typeof targetType !== 'string' || typeof targetId !== 'string' || typeof role !== 'string')
    return bad();
  if (targetType === 'global') {
    if (
      !Object.prototype.hasOwnProperty.call(globalRoles, targetId) ||
      globalRoles[targetId] !== role
    )
      return bad();
    return { global_slot: targetId, role, status: 'published' };
  }
  if (
    !Object.prototype.hasOwnProperty.call(targetRoles, targetType) ||
    !targetRoles[targetType].includes(role)
  )
    return bad();
  const where: Prisma.artwork_assignmentsWhereInput = { role, status: 'published' };
  if (targetType === 'avatar') {
    if (!/^AV-(0[1-9]|1[0-3])$/.test(targetId)) return bad();
    where.avatar_id = targetId;
  } else {
    const value = id(targetId);
    switch (targetType) {
      case 'beer':
        where.beer_id = value;
        break;
      case 'style':
        where.style_id = value;
        break;
      case 'category':
        where.category_id = value;
        break;
      case 'brewery':
        where.brewery_id = value;
        break;
      case 'collection':
        where.collection_id = value;
        break;
      default:
        return bad();
    }
  }
  return where;
};

const actor = (res: Response): string => {
  const uid = res.locals.firebaseUid;
  if (!res.locals.user || typeof uid !== 'string' || !uid.length || uid.length > 128)
    throw new ArtworkStateError('Verified administrator identity required.');
  return uid;
};
const respond = (res: Response, error: unknown) => {
  if (error instanceof InputError)
    return res.status(400).json({ error: { code: 'invalid_request', message: error.message } });
  if (error instanceof ArtworkConflictError)
    return res.status(409).json({ error: { code: error.code, message: error.message } });
  if (error instanceof ArtworkStateError)
    return res.status(422).json({ error: { code: error.code, message: error.message } });
  const message = error instanceof Error ? error.message : '';
  if (message.startsWith('Artwork ingestion:')) {
    const busy = message.includes('busy');
    return res
      .status(busy ? 429 : 422)
      .json({ error: { code: busy ? 'artwork_busy' : 'invalid_ingestion', message } });
  }
  if ((error as { type?: string })?.type === 'entity.too.large')
    return res
      .status(413)
      .json({ error: { code: 'request_too_large', message: 'Request exceeds limit.' } });
  if (error instanceof SyntaxError)
    return res.status(400).json({ error: { code: 'invalid_request', message: 'Invalid JSON.' } });
  return res.status(503).json({
    error: {
      code: 'artwork_unavailable',
      message: 'Artwork service unavailable; retry after checking current state.',
    },
  });
};
const endpoint =
  (fn: (req: Request, res: Response) => Promise<unknown>) => (req: Request, res: Response) => {
    void (async () => {
      try {
        actor(res);
        await fn(req, res);
      } catch (e) {
        respond(res, e);
      }
    })();
  };
const parse = (limit: string) => {
  // Run after authentication. Return parser errors in the same contract.
  const parser = json({ limit, strict: true });
  return (req: Request, res: Response, next: NextFunction) =>
    parser(req, res, (err?: unknown) => (err ? respond(res, err) : next()));
};

let uploads = 0;
const uploadGate = (_req: Request, res: Response, next: NextFunction) => {
  if (uploads >= 2)
    return res.status(429).json({ error: { code: 'artwork_busy', message: 'Ingestion busy.' } });
  uploads++;
  let released = false;
  const release = () => {
    if (!released) {
      released = true;
      uploads--;
    }
  };
  res.once('finish', release);
  res.once('close', release);
  next();
};
const publicVersion = <T extends { master_storage_ref: string }>(v: T) => {
  const rest = { ...v } as Partial<T>;
  delete rest.master_storage_ref;
  return rest;
};
export function artworkRouter(
  getDb: () => PrismaClient,
  getStore = () => new ArtworkStorage(artworkStorageConfig(process.env)),
  authorize = artworkAuthorization(getDb),
) {
  const r = Router();
  r.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  r.use(authorize);
  r.use((_req, res, next) => {
    try {
      actor(res);
      next();
    } catch (e) {
      respond(res, e);
    }
  });
  r.post(
    '/ingest',
    artworkOwner,
    uploadGate,
    parse('90mb'),
    endpoint(async (req, res) => {
      const b = fields(req.body, ['policyId', 'submissions']);
      const raw = fields(b.submissions, ['day', 'night', 'transparent', 'other']);
      const submissions: Partial<Record<ArtworkVariant, ArtworkSubmission>> = {};
      let total = 0;
      for (const [name, item] of Object.entries(raw)) {
        const x = fields(item, ['entry', 'base64']);
        if (
          typeof x.base64 !== 'string' ||
          x.base64.length > 22369624 ||
          x.base64.length % 4 !== 0 ||
          !/^[A-Za-z0-9+/]*={0,2}$/.test(x.base64)
        )
          return bad();
        const bytes = Buffer.from(x.base64, 'base64');
        if (bytes.toString('base64') !== x.base64) return bad();
        total += bytes.length;
        if (
          !bytes.length ||
          bytes.length > 16 * 1024 * 1024 ||
          total > 64 * 1024 * 1024 ||
          !x.entry ||
          typeof x.entry !== 'object'
        )
          return bad();
        submissions[name as ArtworkVariant] = {
          bytes,
          entry: x.entry as ArtworkSubmission['entry'],
        };
      }
      res
        .status(201)
        .json(await ingestReviewed(getDb(), getStore(), id(b.policyId), submissions, actor(res)));
    }),
  );
  r.use(parse('32kb'));
  r.get(
    '/assets',
    endpoint(async (req, res) => {
      const after = req.query.after === undefined ? 0 : id(req.query.after);
      const limit = req.query.limit === undefined ? 50 : id(req.query.limit);
      if (limit > 100) return bad();
      const rows = await getDb().artwork_assets.findMany({
        where: { id: { gt: after } },
        orderBy: { id: 'asc' },
        take: limit + 1,
      });
      res.json({
        results: rows.slice(0, limit),
        next: rows.length > limit ? rows[limit - 1].id : null,
      });
    }),
  );
  r.get(
    '/assets/:id',
    endpoint(async (req, res) => {
      const a = await getDb().artwork_assets.findUnique({
        where: { id: id(req.params.id) },
        include: {
          versions: {
            select: { id: true, version_number: true, status: true, policy_id: true },
            orderBy: { version_number: 'desc' },
          },
          assignments: true,
        },
      });
      if (!a)
        return res.status(404).json({ error: { code: 'not_found', message: 'Asset not found.' } });
      const events = await getDb().artwork_lifecycle_events.findMany({
        where: { asset_id: a.id },
        orderBy: { id: 'desc' },
        take: 100,
      });
      res.json({ ...a, lifecycleEvents: events });
    }),
  );
  r.get(
    '/versions/:id',
    endpoint(async (req, res) => {
      const v = await getDb().artwork_versions.findUnique({
        where: { id: id(req.params.id) },
        include: {
          asset: true,
          policy: true,
          variants: { include: { derivatives: true } },
          assignments: true,
        },
      });
      if (!v)
        return res
          .status(404)
          .json({ error: { code: 'not_found', message: 'Version not found.' } });
      const events = await getDb().artwork_lifecycle_events.findMany({
        where: { version_id: v.id },
        orderBy: { id: 'desc' },
        take: 100,
      });
      res.json({
        ...publicVersion(v),
        lifecycleEvents: events,
        policy: v.policy && { id: v.policy.id, sha256: v.policy.sha256 },
        variants: v.variants.map(x => ({
          ...publicVersion(x),
          derivatives: x.derivatives.map(d => {
            return { ...d, storage_ref: undefined };
          }),
        })),
      });
    }),
  );
  r.get(
    '/policies/:id',
    endpoint(async (req, res) => {
      const p = await getDb().artwork_reviewed_policies.findUnique({
        where: { id: id(req.params.id) },
      });
      if (!p)
        return res.status(404).json({ error: { code: 'not_found', message: 'Policy not found.' } });
      res.json({ ...p, document: JSON.parse(p.document) });
    }),
  );
  r.post(
    '/policies',
    artworkOwner,
    endpoint(async (req, res) => {
      const b = fields(req.body, ['sha256']);
      if (typeof b.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(b.sha256)) return bad();
      const p = await registerPolicy(getDb(), b.sha256, actor(res));
      res.status(201).json({ id: p.id, sha256: p.sha256 });
    }),
  );
  r.post(
    '/derivatives/:id/preview',
    endpoint(async (req, res) => {
      fields(req.body ?? {}, []);
      const d = await getDb().artwork_derivatives.findUnique({
        where: { id: id(req.params.id) },
        include: { variant: { include: { version: true } } },
      });
      if (!d)
        return res
          .status(404)
          .json({ error: { code: 'not_found', message: 'Derivative not found.' } });
      const v = d.variant.version;
      if (
        d.storage_ref !==
        artworkDerivativeKey(
          v.asset_id,
          v.id,
          d.variant.variant,
          d.slot_class.split('.').join('_'),
          d.width,
          d.sha256,
        )
      )
        throw new ArtworkStateError('Invalid derivative reference.');
      const expiresIn = 120;
      const store = getStore();
      const head = await store.head(d.storage_ref, AbortSignal.timeout(8000));
      if (head.sha256 !== d.sha256 || head.size !== d.byte_size || head.contentType !== 'image/png')
        throw new ArtworkStateError('Derivative metadata mismatch.');
      const url = await store.signDerivative(d.storage_ref, expiresIn);
      res.json({ url, expiresIn });
    }),
  );
  r.post(
    '/versions/:id/approve',
    artworkOwner,
    endpoint(async (req, res) => {
      fields(req.body ?? {}, []);
      const out = await approveVersion(getDb(), getStore(), id(req.params.id), actor(res));
      res.json({ revision: String(out.revision) });
    }),
  );
  for (const kind of ['asset', 'version'] as const)
    for (const restore of [false, true]) {
      r.post(
        '/' + kind + 's/:id/' + (restore ? 'restore' : 'retire'),
        artworkOwner,
        endpoint(async (req, res) => {
          const b = fields(req.body ?? {}, kind === 'asset' && restore ? ['versionId'] : []);
          const out =
            kind === 'asset' && restore
              ? await restoreAsset(
                  getDb(),
                  getStore(),
                  id(req.params.id),
                  id(b.versionId),
                  actor(res),
                )
              : await changeRetirement(
                  getDb(),
                  restore ? getStore() : undefined,
                  kind,
                  id(req.params.id),
                  restore,
                  actor(res),
                );
          res.json({ revision: String(out.revision) });
        }),
      );
    }
  r.post(
    '/assignments',
    artworkOwner,
    endpoint(async (req, res) => {
      const b = fields(req.body, [
        'assetId',
        'versionId',
        'target',
        'placement',
        'exceptionReason',
      ]);
      const assetId = id(b.assetId),
        versionId = id(b.versionId);
      const target = fields(b.target, ['type', 'id']);
      const types = ['beer', 'style', 'category', 'brewery', 'collection', 'avatar', 'global'];
      if (typeof target.type !== 'string' || !types.includes(target.type)) return bad();
      const key = target.type === 'global' ? 'global_slot' : target.type + '_id';
      const value =
        target.type === 'avatar' || target.type === 'global'
          ? typeof target.id === 'string' && target.id.length <= 64
            ? target.id
            : bad()
          : id(target.id);
      const placement = b.placement === undefined ? {} : b.placement;
      if (
        !placement ||
        typeof placement !== 'object' ||
        Array.isArray(placement) ||
        JSON.stringify(placement).length > 8192 ||
        (b.exceptionReason !== undefined &&
          (typeof b.exceptionReason !== 'string' || b.exceptionReason.length > 1024))
      )
        return bad();
      const result = await runTransaction(getDb(), async tx => {
        await lockRows(tx, [assetId], [versionId], []);
        const a = await tx.artwork_assets.findUnique({ where: { id: assetId } });
        const v = await tx.artwork_versions.findUnique({ where: { id: versionId } });
        if (!a || !v || v.asset_id !== assetId || a.status === 'retired' || v.status === 'retired')
          throw new ArtworkStateError('Asset or version is not assignable.');
        if (!validPlacement(placement, a.role as ArtworkRole)) return bad();
        const data = {
          role: a.role,
          asset_id: assetId,
          version_id: versionId,
          [key]: value,
          placement: placement as Prisma.InputJsonObject,
          exception_reason: b.exceptionReason as string | undefined,
          created_by_uid: actor(res),
        } as Prisma.artwork_assignmentsUncheckedCreateInput;
        try {
          const row = await tx.artwork_assignments.create({ data });
          await tx.artwork_assignment_events.create({
            data: {
              assignment_id: row.id,
              event: 'created',
              actor_uid: actor(res),
              new_version_id: versionId,
            },
          });
          return row;
        } catch (e) {
          if (
            (e as { code?: string }).code === 'P2003' ||
            (e instanceof Error && e.message.includes('23514'))
          )
            throw new InputError('Invalid target for artwork role.');
          throw e;
        }
      });
      res.status(201).json(result);
    }),
  );
  r.post(
    '/assignments/:id/preview',
    endpoint(async (req, res) => {
      const b = fields(req.body, ['derivativeId']);
      res.json(await assignmentPreview(getDb(), getStore(), id(req.params.id), id(b.derivativeId)));
    }),
  );
  // Preview published inheritance using the same resolver as catalog clients.
  // Draft preview and composition rendering are separate workflows.
  r.get(
    '/resolution',
    endpoint(async (req, res) => {
      const { theme = 'day', ...targetQuery } = req.query;
      if (theme !== 'day' && theme !== 'night') return bad();
      const where = currentAssignmentWhere(targetQuery);
      const [type, value] = targetFromWhere(where);
      const db = getDb();
      const target = await artworkTarget(db, type, value);
      if (!target) return res.status(404).json({ error: { code: 'artwork_target_not_found' } });
      const [artwork] = await resolveArtworkBatch(
        db,
        [target],
        artworkTheme(theme),
        artworkSigner(),
      );
      return res.json({ artwork });
    }),
  );
  r.get(
    '/assignments/current',
    endpoint(async (req, res) => {
      const where = currentAssignmentWhere(req.query);
      const current = await getDb().artwork_assignments.findFirst({
        where,
        select: {
          id: true,
          asset_id: true,
          version_id: true,
          role: true,
          placement: true,
          asset: { select: { title: true } },
          version: { select: { version_number: true } },
        },
      });
      res.json({
        current: current && {
          id: current.id,
          assetId: current.asset_id,
          versionId: current.version_id,
          versionNumber: current.version.version_number,
          role: current.role,
          placement: current.placement,
          assetTitle: current.asset.title,
        },
      });
    }),
  );
  r.get(
    '/assignments/:id',
    endpoint(async (req, res) => {
      const a = await getDb().artwork_assignments.findUnique({
        where: { id: id(req.params.id) },
        include: { events: { orderBy: { id: 'asc' } } },
      });
      if (!a)
        return res
          .status(404)
          .json({ error: { code: 'not_found', message: 'Assignment not found.' } });
      res.json(a);
    }),
  );
  for (const action of ['publish', 'rollback', 'withdraw'] as const) {
    r.post(
      '/assignments/:id/' + action,
      artworkOwner,
      endpoint(async (req, res) => {
        const b = fields(req.body ?? {}, action === 'withdraw' ? [] : ['expectedCurrentId']);
        const assignmentId = id(req.params.id);
        const out =
          action === 'withdraw'
            ? await retireAssignment(getDb(), assignmentId, actor(res))
            : await publishReviewed(
                getDb(),
                getStore(),
                assignmentId,
                action === 'rollback',
                b.expectedCurrentId === null ? null : id(b.expectedCurrentId),
                actor(res),
              );
        res.json({ assignmentId: out.assignmentId, revision: String(out.revision) });
      }),
    );
  }
  return r;
}
