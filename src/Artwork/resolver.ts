import { Prisma, PrismaClient } from '@prisma/client';
import { artworkDerivativeKey } from './storage';
import { composeArtwork, validPlacement } from './composition';

export type ArtworkTheme = 'day' | 'night';
export type ArtworkRole =
  | 'scene'
  | 'glassware'
  | 'collection_stamp'
  | 'passport'
  | 'icon'
  | 'screen_art'
  | 'avatar';
export type ArtworkSource =
  | 'beer_override'
  | 'style_default'
  | 'category_default'
  | 'global_default'
  | 'brewery_designated'
  | 'collection_designated'
  | 'avatar_designated'
  | 'global_slot'
  | 'bundled_fallback';

export type ArtworkTarget =
  | { type: 'beer'; id: number; styleId?: number | null; categoryId?: number | null }
  | { type: 'brewery' | 'collection' | 'style' | 'category'; id: number }
  | { type: 'avatar'; id: string }
  | { type: 'global'; id: string; role: ArtworkRole };

// Select only metadata needed for resolution. Master references never enter
// the resolver's result or the signing path.
const pinSelect = {
  id: true,
  role: true,
  status: true,
  asset_id: true,
  version_id: true,
  beer_id: true,
  style_id: true,
  category_id: true,
  brewery_id: true,
  collection_id: true,
  avatar_id: true,
  global_slot: true,
  placement: true,
  version: {
    select: {
      version_number: true,
      variants: {
        select: {
          variant: true,
          alpha_channel: true,
          derivatives: {
            select: {
              slot_class: true,
              width: true,
              height: true,
              format: true,
              sha256: true,
              storage_ref: true,
            },
          },
        },
      },
    },
  },
} as const satisfies Prisma.artwork_assignmentsSelect;
type Pin = Prisma.artwork_assignmentsGetPayload<{ select: typeof pinSelect }>;
type Candidate = { where: Prisma.artwork_assignmentsWhereInput; source: ArtworkSource };
export type ResolvedArtwork = {
  asset_id: number | null;
  version: number | null;
  variant: string | null;
  alpha_channel?: boolean;
  variant_fallback: 'day_for_night' | 'night_for_day' | null;
  source: ArtworkSource;
  derivatives: {
    slot_class: string;
    width: number;
    height: number;
    format: string;
    sha256: string;
    url: string;
  }[];
  placement: Prisma.JsonValue;
  explanation: string;
};
export type ResolvedSet = {
  contract_version: 1;
  theme: ArtworkTheme;
  artwork_revision: string;
  composition: ReturnType<typeof composeArtwork>;
  [role: string]: unknown;
};
export type DerivativeSigner = (key: string) => Promise<string>;

const globalSlots: Partial<Record<ArtworkRole, string>> = {
  scene: 'global.scene.default',
  glassware: 'global.glassware.default',
  collection_stamp: 'global.stamp.generic',
};
const slotRoles: Record<string, ArtworkRole> = {
  'global.scene.default': 'scene',
  'global.glassware.default': 'glassware',
  'global.stamp.generic': 'collection_stamp',
  'home.hero': 'scene',
  'passport.cover': 'passport',
  'app.icon': 'icon',
  'app.splash': 'screen_art',
  'screen.empty_state': 'screen_art',
  'screen.recovery': 'screen_art',
};
export const globalArtworkRole = (slot: string): ArtworkRole | undefined =>
  Object.prototype.hasOwnProperty.call(slotRoles, slot) ? slotRoles[slot] : undefined;

const globalCandidate = (role: ArtworkRole): Candidate[] => {
  const slot = globalSlots[role];
  return slot ? [{ where: { global_slot: slot, role }, source: 'global_default' }] : [];
};

function candidates(target: ArtworkTarget, role: ArtworkRole): Candidate[] {
  switch (target.type) {
    case 'beer':
      if (role !== 'scene' && role !== 'glassware') return [];
      return [
        { where: { beer_id: target.id, role }, source: 'beer_override' },
        ...(target.styleId == null
          ? []
          : [{ where: { style_id: target.styleId, role }, source: 'style_default' as const }]),
        ...(target.categoryId == null
          ? []
          : [
              {
                where: { category_id: target.categoryId, role },
                source: 'category_default' as const,
              },
            ]),
        ...globalCandidate(role),
      ];
    case 'style':
    case 'category':
      if (role !== 'scene' && role !== 'glassware') return [];
      return [
        target.type === 'style'
          ? { where: { style_id: target.id, role }, source: 'style_default' }
          : { where: { category_id: target.id, role }, source: 'category_default' },
        ...globalCandidate(role),
      ];
    case 'brewery':
      return role === 'scene'
        ? [
            { where: { brewery_id: target.id, role }, source: 'brewery_designated' },
            ...globalCandidate(role),
          ]
        : [];
    case 'collection':
      return role === 'scene' || role === 'collection_stamp'
        ? [
            { where: { collection_id: target.id, role }, source: 'collection_designated' },
            ...globalCandidate(role),
          ]
        : [];
    case 'avatar':
      return role === 'avatar'
        ? [{ where: { avatar_id: target.id, role }, source: 'avatar_designated' }]
        : [];
    case 'global':
      return role === target.role && globalArtworkRole(target.id) === role
        ? [{ where: { global_slot: target.id, role }, source: 'global_slot' }]
        : [];
  }
}

const TARGET_COLUMNS = [
  'beer_id',
  'style_id',
  'category_id',
  'brewery_id',
  'collection_id',
  'avatar_id',
  'global_slot',
] as const;

function pinKey(role: string, target: Partial<Record<(typeof TARGET_COLUMNS)[number], unknown>>) {
  const column = TARGET_COLUMNS.find(key => target[key] !== undefined && target[key] !== null);
  return column ? JSON.stringify([role, column, target[column]]) : '';
}

// Placement is reviewer-supplied JSON. Return only documented values so an
// arbitrary metadata field can never leak into public catalog responses.
function publicPlacement(value: Prisma.JsonValue, role: string): Prisma.JsonObject {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const out: Prisma.JsonObject = {};
  if (
    role === 'scene' &&
    validPlacement({ foreground_preference: value.foreground_preference }, 'scene')
  )
    out.foreground_preference = value.foreground_preference;
  const focal = value.focal_point;
  if (
    focal &&
    typeof focal === 'object' &&
    !Array.isArray(focal) &&
    typeof focal.x === 'number' &&
    focal.x >= 0 &&
    focal.x <= 1 &&
    typeof focal.y === 'number' &&
    focal.y >= 0 &&
    focal.y <= 1
  )
    out.focal_point = { x: focal.x, y: focal.y };
  if (
    typeof value.foreground_anchor === 'string' &&
    ['bottom_left', 'bottom_center', 'bottom_right', 'center'].includes(value.foreground_anchor)
  )
    out.foreground_anchor = value.foreground_anchor;
  if (
    typeof value.foreground_scale === 'number' &&
    value.foreground_scale >= 0.7 &&
    value.foreground_scale <= 1.3
  )
    out.foreground_scale = value.foreground_scale;
  if (typeof value.scrim === 'string' && ['none', 'surface'].includes(value.scrim))
    out.scrim = value.scrim;
  if (typeof value.matte === 'string' && ['none', 'day_card', 'night_card'].includes(value.matte))
    out.matte = value.matte;
  return out;
}

const fallback = (reason: string): ResolvedArtwork => ({
  asset_id: null,
  version: null,
  variant: null,
  variant_fallback: null,
  source: 'bundled_fallback',
  derivatives: [],
  placement: {},
  explanation: reason + ' No usable published assignment; bundled_fallback is selected.',
});

// Published assignment status is the eligibility boundary. Asset/version retirement
// prevents new publication and leaves existing pins intact.
async function resolveRole(
  options: Candidate[],
  pins: ReadonlyMap<string, Pin>,
  theme: ArtworkTheme,
  sign: DerivativeSigner,
): Promise<ResolvedArtwork> {
  const skipped: string[] = [];
  for (const candidate of options) {
    const pin = pins.get(pinKey(String(candidate.where.role), candidate.where));
    if (!pin) {
      skipped.push(candidate.source + ' has no published assignment.');
      continue;
    }
    const order = [
      theme,
      ...(pin.role === 'glassware' ? ['transparent'] : []),
      theme === 'day' ? 'night' : 'day',
    ];
    const usable = (v: Pin['version']['variants'][number]) =>
      v.derivatives.filter(d => {
        try {
          return (
            d.format === 'png' &&
            d.width > 0 &&
            d.height > 0 &&
            d.storage_ref ===
              artworkDerivativeKey(
                pin.asset_id,
                pin.version_id,
                v.variant,
                d.slot_class.split('.').join('_'),
                d.width,
                d.sha256,
              )
          );
        } catch {
          return false;
        }
      });
    const variant = order
      .map(name => pin.version.variants.find(v => v.variant === name))
      .find(v => v && usable(v).length > 0);
    if (!variant) {
      skipped.push(candidate.source + ' has no compatible variant with usable derivatives.');
      continue;
    }
    const valid = usable(variant);
    const derivatives = await Promise.all(
      valid
        .sort((a, b) => a.slot_class.localeCompare(b.slot_class) || a.width - b.width)
        .map(async d => ({
          slot_class: d.slot_class,
          width: d.width,
          height: d.height,
          format: d.format,
          sha256: d.sha256,
          url: await sign(d.storage_ref),
        })),
    );
    const variantFallback =
      variant.variant === theme || variant.variant === 'transparent'
        ? null
        : theme === 'night'
        ? 'day_for_night'
        : 'night_for_day';
    return {
      asset_id: pin.asset_id,
      version: pin.version.version_number,
      variant: variant.variant,
      alpha_channel: variant.alpha_channel,
      variant_fallback: variantFallback,
      source: candidate.source,
      derivatives,
      placement: publicPlacement(pin.placement, pin.role),
      explanation: [
        ...skipped,
        candidate.source + ' is the winning published assignment.',
        ...(variantFallback
          ? ['Requested theme is missing; using the same artwork’s sibling variant.']
          : []),
      ].join(' '),
    };
  }
  return fallback(skipped.join(' '));
}

function rolesFor(target: ArtworkTarget): ArtworkRole[] {
  switch (target.type) {
    case 'beer':
    case 'style':
    case 'category':
      return ['scene', 'glassware'];
    case 'brewery':
      return ['scene'];
    case 'collection':
      return ['scene', 'collection_stamp'];
    case 'avatar':
      return ['avatar'];
    case 'global':
      return [target.role];
  }
}

// One snapshot and one assignment query for the entire page. Signing is kept
// outside the transaction. No master fields are serialized.
export async function resolveArtworkBatch(
  db: PrismaClient,
  targets: ArtworkTarget[],
  theme: ArtworkTheme,
  sign: DerivativeSigner,
): Promise<ResolvedSet[]> {
  if (!targets.length) return [];
  const plans = targets.map(target =>
    rolesFor(target).map(role => ({ role, options: candidates(target, role) })),
  );
  const unique = new Map(
    plans.flatMap(plan =>
      plan.flatMap(p =>
        p.options.map(c => [pinKey(String(c.where.role), c.where), c.where] as const),
      ),
    ),
  );
  const clauses = [...unique.values()];
  const [pins, revision] = await db.$transaction(
    async tx => {
      const rows = await tx.artwork_assignments.findMany({
        where: { status: 'published', OR: clauses },
        select: pinSelect,
      });
      const rev = await tx.artwork_revision.findUnique({
        where: { id: 1 },
        select: { revision: true },
      });
      if (!rev) throw new Error('Artwork revision unavailable');
      return [rows, rev.revision.toString()] as const;
    },
    { isolationLevel: 'RepeatableRead' },
  );
  const byTarget = new Map(
    pins
      .filter(pin => pin.status === 'published')
      .map(pin => [pinKey(pin.role, pin), pin] as const),
  );
  // Reuse signed URLs for shared pins within the response.
  const signed = new Map<string, Promise<string>>();
  const cachedSign: DerivativeSigner = key => {
    let result = signed.get(key);
    if (!result) {
      result = sign(key);
      signed.set(key, result);
    }
    return result;
  };
  return Promise.all(
    plans.map(async (plan, index) => {
      const result: {
        contract_version: 1;
        theme: ArtworkTheme;
        artwork_revision: string;
        [role: string]: unknown;
      } = { contract_version: 1, theme, artwork_revision: revision };
      const compositionRoles: Partial<
        Record<
          'scene' | 'foreground' | 'stamp' | 'avatar' | 'passport' | 'icon' | 'screen_art',
          ResolvedArtwork
        >
      > = {};
      for (const { role, options } of plan) {
        const resolved = await resolveRole(options, byTarget, theme, cachedSign);
        if (role === 'collection_stamp') {
          const designated = resolved.source === 'collection_designated';
          const stamp = {
            ...resolved,
            stamp_source: designated ? 'designated' : 'generic_fallback',
            is_designated: designated,
          };
          result.stamp = stamp;
          compositionRoles.stamp = stamp;
        } else {
          const key = role === 'glassware' ? 'foreground' : role;
          result[key] = resolved;
          compositionRoles[key] = resolved;
        }
      }
      return { ...result, composition: composeArtwork(targets[index], theme, compositionRoles) };
    }),
  );
}
