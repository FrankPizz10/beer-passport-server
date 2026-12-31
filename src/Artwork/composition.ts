import type { ArtworkRole, ArtworkTarget, ArtworkTheme, ResolvedArtwork } from './resolver';

// Version independently of the D6A resolution envelope. Numeric layout values
// from the mapping contract remain provisional until Frank calibrates them.
export const COMPOSITION_VERSION = 1 as const;
export type Anchor = 'bottom_left' | 'bottom_center' | 'bottom_right' | 'center';
export type SceneForegroundPreference = {
  anchor: 'bottom_left' | 'bottom_center' | 'bottom_right';
  height_fraction: number;
  inset_x_fraction: number;
  inset_y_fraction: number;
};
export type Matte = 'none' | 'day_card' | 'night_card';
export type Placement = {
  focal_point?: { x: number; y: number };
  foreground_preference?: SceneForegroundPreference;
  foreground_anchor?: Anchor;
  foreground_scale?: number;
  scrim?: 'none' | 'surface';
  matte?: Matte;
};
type LayerPlacement = Required<Omit<Placement, 'foreground_preference'>>;
type Size = { width: number; height: number };
// Reference math for consumers. Coordinates are in source pixels for cover
// and destination units for contain. No image is stretched.
export function coverCrop(source: Size, destination: Size, focal: { x: number; y: number }) {
  const ratio = destination.width / destination.height;
  const width = Math.min(source.width, source.height * ratio);
  const height = Math.min(source.height, source.width / ratio);
  return {
    x: Math.max(0, Math.min(source.width - width, focal.x * source.width - width / 2)),
    y: Math.max(0, Math.min(source.height - height, focal.y * source.height - height / 2)),
    width,
    height,
  };
}
export function containRect(source: Size, box: Size, anchor: Anchor = 'center') {
  const scale = Math.min(box.width / source.width, box.height / source.height);
  const width = source.width * scale;
  const height = source.height * scale;
  return {
    x:
      anchor === 'bottom_left'
        ? 0
        : anchor === 'bottom_right'
        ? box.width - width
        : (box.width - width) / 2,
    y: anchor === 'center' ? (box.height - height) / 2 : box.height - height,
    width,
    height,
  };
}
type LayerRole = 'scene' | 'foreground' | 'stamp' | 'avatar' | 'passport' | 'icon' | 'screen_art';
type Box = {
  width_pt?: number;
  height_pt?: number;
  height_fraction?: number;
  inset_pt?: number;
  inset_x_fraction?: number;
  inset_y_fraction?: number;
  position?: 'right' | Anchor;
};
// Reference layout for foreground layers. Width and height are bounded before
// placement so a narrow surface reduces the glass without changing scene crop.
export function foregroundRect(
  source: Size,
  surface: Size,
  box: Box,
  placement: Pick<Required<Placement>, 'foreground_anchor' | 'foreground_scale'>,
) {
  const insetX =
    box.inset_x_fraction !== undefined ? box.inset_x_fraction * surface.width : box.inset_pt ?? 0;
  const insetY =
    box.inset_y_fraction !== undefined ? box.inset_y_fraction * surface.height : box.inset_pt ?? 0;
  const height = box.height_pt ?? (box.height_fraction ?? 1) * surface.height;
  const width = box.width_pt ?? (height * source.width) / source.height;
  const scale = Math.max(
    0,
    Math.min(
      placement.foreground_scale,
      (surface.width - 2 * insetX) / width,
      (surface.height - 2 * insetY) / height,
    ),
  );
  const anchor = placement.foreground_anchor;
  const fitted = containRect(source, { width: width * scale, height: height * scale }, anchor);
  return {
    x:
      (anchor === 'bottom_left'
        ? insetX
        : anchor === 'bottom_right'
        ? surface.width - insetX - width * scale
        : (surface.width - width * scale) / 2) + fitted.x,
    y:
      (anchor === 'center'
        ? (surface.height - height * scale) / 2
        : surface.height - insetY - height * scale) + fitted.y,
    width: fitted.width,
    height: fitted.height,
  };
}
type Layer = {
  role: LayerRole;
  fit: 'cover' | 'contain';
  crop: 'focal' | 'none';
  shape: 'rectangle' | 'circle';
  box?: Box;
  placement: LayerPlacement;
};
export type CompositionSpec = {
  aspect: { width: number; height: number } | null;
  height_pt?: number;
  narrow_max_width_pt?: number;
  max_width_pt?: number;
  safe_circle_diameter_fraction?: number;
  calibration: 'provisional' | 'approved_geometry';
  layers: Layer[];
  text_safe?: { side: 'left'; fraction?: number };
  responsive: 'content_width' | 'preserve_aspect' | 'intrinsic';
  narrow?: 'background_only_scene' | 'reduce_foreground_before_crop';
};
const defaults = (): LayerPlacement => ({
  focal_point: { x: 0.5, y: 0.5 },
  foreground_anchor: 'center',
  foreground_scale: 1,
  scrim: 'none',
  matte: 'none',
});
const layer = (
  role: LayerRole,
  fit: Layer['fit'],
  placement: Partial<Placement> = {},
  box?: Box,
  shape: Layer['shape'] = 'rectangle',
): Layer => ({
  role,
  fit,
  crop: fit === 'cover' ? 'focal' : 'none',
  shape,
  ...(box ? { box } : {}),
  placement: { ...defaults(), ...placement },
});
const scene = (scrim: 'none' | 'surface' = 'none') =>
  layer('scene', 'cover', { focal_point: { x: 0.78, y: 0.5 }, scrim });
const stamp = (size: number) =>
  layer('stamp', 'contain', {}, { width_pt: size, height_pt: size, position: 'right' });
const square = (role: LayerRole, size?: number, circle = false) =>
  layer(
    role,
    'contain',
    {},
    {
      ...(size ? { width_pt: size, height_pt: size } : {}),
      position: 'center',
    },
    circle ? 'circle' : 'rectangle',
  );

export const compositionSpecs = {
  beer_card: {
    aspect: null,
    height_pt: 96,
    narrow_max_width_pt: 320,
    calibration: 'provisional',
    responsive: 'content_width',
    narrow: 'background_only_scene',
    text_safe: { side: 'left', fraction: 0.6 },
    layers: [
      scene('surface'),
      layer(
        'foreground',
        'contain',
        { foreground_anchor: 'bottom_left' },
        { width_pt: 56, height_pt: 72, position: 'bottom_left' },
      ),
    ],
  },
  beer_detail: {
    aspect: { width: 390, height: 300 },
    calibration: 'provisional',
    responsive: 'preserve_aspect',
    narrow: 'reduce_foreground_before_crop',
    layers: [
      scene(),
      layer(
        'foreground',
        'contain',
        { foreground_anchor: 'bottom_left' },
        { height_fraction: 0.55, inset_pt: 24, position: 'bottom_left' },
      ),
    ],
  },
  collection_card: {
    aspect: { width: 358, height: 140 },
    calibration: 'provisional',
    responsive: 'preserve_aspect',
    text_safe: { side: 'left' },
    layers: [scene('surface'), stamp(64)],
  },
  collection_detail: {
    aspect: { width: 390, height: 220 },
    calibration: 'provisional',
    responsive: 'preserve_aspect',
    layers: [scene(), stamp(96)],
  },
  passport_grid: {
    aspect: { width: 1, height: 1 },
    calibration: 'provisional',
    responsive: 'preserve_aspect',
    layers: [square('stamp', 72)],
  },
  passport_detail: {
    aspect: { width: 1, height: 1 },
    calibration: 'provisional',
    responsive: 'preserve_aspect',
    layers: [square('stamp', 120)],
  },
  curated_avatar: {
    aspect: { width: 1, height: 1 },
    calibration: 'approved_geometry',
    safe_circle_diameter_fraction: 0.8,
    responsive: 'preserve_aspect',
    layers: [square('avatar', undefined, true)],
  },
  home_hero: {
    aspect: { width: 390, height: 260 },
    calibration: 'provisional',
    responsive: 'preserve_aspect',
    text_safe: { side: 'left' },
    layers: [scene()],
  },
  passport_cover: {
    aspect: null,
    calibration: 'approved_geometry',
    responsive: 'intrinsic',
    layers: [square('passport')],
  },
  app_icon: {
    aspect: null,
    calibration: 'approved_geometry',
    responsive: 'intrinsic',
    layers: [square('icon')],
  },
  app_splash: {
    aspect: null,
    calibration: 'approved_geometry',
    responsive: 'intrinsic',
    layers: [square('screen_art')],
  },
  screen_empty: {
    aspect: null,
    max_width_pt: 240,
    calibration: 'provisional',
    responsive: 'intrinsic',
    layers: [square('screen_art')],
  },
  screen_recovery: {
    aspect: null,
    max_width_pt: 240,
    calibration: 'provisional',
    responsive: 'intrinsic',
    layers: [square('screen_art')],
  },
  scene_default: {
    aspect: null,
    calibration: 'approved_geometry',
    responsive: 'intrinsic',
    layers: [layer('scene', 'cover')],
  },
  glassware_default: {
    aspect: null,
    calibration: 'approved_geometry',
    responsive: 'intrinsic',
    layers: [layer('foreground', 'contain')],
  },
  stamp_default: {
    aspect: { width: 1, height: 1 },
    calibration: 'approved_geometry',
    responsive: 'preserve_aspect',
    layers: [square('stamp')],
  },
} satisfies Record<string, CompositionSpec>;
export type CompositionId = keyof typeof compositionSpecs;

const globalComposition: Record<string, CompositionId> = {
  'global.scene.default': 'scene_default',
  'global.glassware.default': 'glassware_default',
  'global.stamp.generic': 'stamp_default',
  'home.hero': 'home_hero',
  'passport.cover': 'passport_cover',
  'app.icon': 'app_icon',
  'app.splash': 'app_splash',
  'screen.empty_state': 'screen_empty',
  'screen.recovery': 'screen_recovery',
};
function surfaces(target: ArtworkTarget): CompositionId[] {
  switch (target.type) {
    case 'beer':
    case 'style':
    case 'category':
      return ['beer_card', 'beer_detail'];
    case 'brewery':
      return ['scene_default'];
    case 'collection':
      return ['collection_card', 'collection_detail', 'passport_grid', 'passport_detail'];
    case 'avatar':
      return ['curated_avatar'];
    case 'global':
      return Object.prototype.hasOwnProperty.call(globalComposition, target.id)
        ? [globalComposition[target.id]]
        : [];
  }
}

// Validate new overrides against the documented role-specific vocabulary.
// Historical data is read defensively and never rewritten.
export function validPlacement(value: unknown, role: ArtworkRole): value is Placement {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const p = value as Record<string, unknown>;
  const allowed = new Set(['matte']);
  if (role === 'scene') {
    allowed.add('focal_point');
    allowed.add('scrim');
    allowed.add('foreground_preference');
  }
  if (role === 'glassware') {
    allowed.add('foreground_anchor');
    allowed.add('foreground_scale');
  }
  if (Object.keys(p).some(k => !allowed.has(k))) return false;
  if ('focal_point' in p) {
    const f = p.focal_point as Record<string, unknown> | null;
    if (
      !f ||
      typeof f !== 'object' ||
      Array.isArray(f) ||
      Object.keys(f).some(k => k !== 'x' && k !== 'y') ||
      typeof f.x !== 'number' ||
      !Number.isFinite(f.x) ||
      f.x < 0 ||
      f.x > 1 ||
      typeof f.y !== 'number' ||
      !Number.isFinite(f.y) ||
      f.y < 0 ||
      f.y > 1
    )
      return false;
  }
  if (
    'foreground_anchor' in p &&
    (typeof p.foreground_anchor !== 'string' ||
      !['bottom_left', 'bottom_center', 'bottom_right', 'center'].includes(p.foreground_anchor))
  )
    return false;
  if (
    'foreground_scale' in p &&
    (typeof p.foreground_scale !== 'number' ||
      !Number.isFinite(p.foreground_scale) ||
      p.foreground_scale < 0.7 ||
      p.foreground_scale > 1.3)
  )
    return false;
  if ('foreground_preference' in p) {
    const f = p.foreground_preference as Record<string, unknown> | null;
    const bounded = (n: unknown, min: number, max: number) =>
      typeof n === 'number' && Number.isFinite(n) && n >= min && n <= max;
    if (
      !f ||
      typeof f !== 'object' ||
      Array.isArray(f) ||
      Object.keys(f).some(
        k => !['anchor', 'height_fraction', 'inset_x_fraction', 'inset_y_fraction'].includes(k),
      ) ||
      typeof f.anchor !== 'string' ||
      !['bottom_left', 'bottom_center', 'bottom_right'].includes(f.anchor) ||
      !bounded(f.height_fraction, 0.3, 0.8) ||
      !bounded(f.inset_x_fraction, 0, 0.2) ||
      !bounded(f.inset_y_fraction, 0, 0.2) ||
      (f.height_fraction as number) + (f.inset_y_fraction as number) > 1
    )
      return false;
  }
  if ('scrim' in p && (typeof p.scrim !== 'string' || !['none', 'surface'].includes(p.scrim)))
    return false;
  if (
    'matte' in p &&
    (typeof p.matte !== 'string' || !['none', 'day_card', 'night_card'].includes(p.matte))
  )
    return false;
  return true;
}
type RoleMap = Partial<Record<LayerRole, ResolvedArtwork>>;
function readPlacement(value: unknown, role: ArtworkRole): Placement {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const result: Placement = {};
  for (const [key, entry] of Object.entries(value)) {
    if (validPlacement({ [key]: entry }, role)) Object.assign(result, { [key]: entry });
  }
  return result;
}
// Logical bundle keys, not URLs. Consumers bind these to their shipped assets.
const bundledKeys: Record<LayerRole, string> = {
  scene: 'lighthouse_scene',
  foreground: 'standard_pint',
  stamp: 'generic_hop_stamp',
  avatar: 'default_avatar',
  passport: 'passport_cover',
  icon: 'app_icon',
  screen_art: 'screen_art',
};
const surfaceBundleKeys: Partial<Record<CompositionId, string>> = {
  home_hero: 'home_hero',
  passport_cover: 'passport_cover',
  app_icon: 'app_icon',
  app_splash: 'app_splash',
  screen_empty: 'screen_empty',
  screen_recovery: 'screen_recovery',
};
export function composeArtwork(target: ArtworkTarget, theme: ArtworkTheme, roles: RoleMap) {
  return {
    version: COMPOSITION_VERSION,
    surfaces: surfaces(target).map(id => {
      const spec: CompositionSpec = compositionSpecs[id];
      return {
        id,
        ...spec,
        layers: spec.layers.map(l => {
          const art = roles[l.role];
          const role: ArtworkRole =
            l.role === 'foreground'
              ? 'glassware'
              : l.role === 'stamp'
              ? 'collection_stamp'
              : l.role;
          const override = readPlacement(art?.placement, role);
          // Theme siblings retain identity. Matte treatment is a provisional
          // presentation proposal pending visual approval.
          const fallbackMatte: Matte =
            art?.variant_fallback === 'day_for_night'
              ? 'day_card'
              : art?.variant_fallback === 'night_for_day'
              ? 'night_card'
              : 'none';
          // Only the detail hero accepts scene-owned foreground layout. Cards
          // retain their text-safe bounds and narrow-screen policy.
          const preference =
            id === 'beer_detail' && l.role === 'foreground'
              ? readPlacement(roles.scene?.placement, 'scene').foreground_preference
              : undefined;
          const layerOverride = { ...override };
          delete layerOverride.foreground_preference;
          const placement = { ...l.placement, ...layerOverride };
          let box = l.box;
          if (preference) {
            placement.foreground_anchor = override.foreground_anchor ?? preference.anchor;
            // A legacy scale is relative to the original surface height.
            const baseBox = { ...l.box };
            delete baseBox.inset_pt;
            box = {
              ...baseBox,
              position: placement.foreground_anchor,
              height_fraction:
                override.foreground_scale === undefined
                  ? preference.height_fraction
                  : l.box?.height_fraction,
              inset_x_fraction: preference.inset_x_fraction,
              inset_y_fraction: preference.inset_y_fraction,
            };
          }
          return {
            ...l,
            ...(box ? { box } : {}),
            ...(preference
              ? {
                  placement_source: {
                    anchor: override.foreground_anchor === undefined ? 'scene' : 'glassware',
                    height: override.foreground_scale === undefined ? 'scene' : 'glassware',
                    insets: 'scene',
                  },
                }
              : {}),
            placement,
            presentation: {
              theme,
              variant: art?.variant ?? null,
              alpha_channel: art?.alpha_channel ?? null,
              variant_fallback: art?.variant_fallback ?? null,
              fallback_matte: fallbackMatte,
              opaque_foreground_matte:
                l.role === 'foreground'
                  ? art?.variant === 'night'
                    ? 'night_card'
                    : 'day_card'
                  : 'none',
              surface_scrim_opacity: placement.scrim === 'surface' ? 0.85 : null,
              bundled_key: surfaceBundleKeys[id] ?? bundledKeys[l.role],
              stamp_treatment:
                l.role === 'stamp'
                  ? art && 'is_designated' in art && art.is_designated === true
                    ? 'designated'
                    : 'generic_neutral'
                  : null,
              earned_treatment: l.role === 'stamp' ? 'server_confirmed_designated_only' : null,
            },
          };
        }),
      };
    }),
  };
}
