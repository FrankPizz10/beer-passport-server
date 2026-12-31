'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');

const canonical = value => {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.keys(value).sort()
    .map(k => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}';
  return JSON.stringify(value);
};
const digest = value => crypto.createHash('sha256').update(canonical(value)).digest('hex');
class AgentError extends Error {
  constructor(code) { super(code); this.code = code; }
}
const fail = code => { throw new AgentError(code); };
const id = n => Number.isSafeInteger(n) && n > 0 && n <= 2147483647;
const tables = { beer: 'beers', brewery: 'breweries', style: 'styles', category: 'categories' };

function verifySnapshot(snapshot, expectedHash) {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) fail('incomplete_snapshot');
  const { sha256, ...data } = snapshot;
  if (typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256) ||
      digest(data) !== sha256 || (expectedHash && expectedHash !== sha256)) fail('snapshot_mismatch');
  if (data.version !== 'agent-catalog-snapshot/1' ||
      data.artwork_policy_version !== 'catalog-artwork-resolution/2' ||
      data.scope?.artwork !== true || !Array.isArray(data.artwork)) fail('incomplete_snapshot');
  for (const table of Object.values(tables)) {
    if (!Array.isArray(data[table]) || data[table].some(r => !r || !id(r.id)) ||
        new Set(data[table].map(r => r.id)).size !== data[table].length) fail('incomplete_snapshot');
  }
  const keys = new Set(), ids = new Set();
  for (const p of data.artwork) {
    if (!p || !id(p.id) || !id(p.asset_id) || !id(p.version_id) ||
        !id(p.version?.number) || !Array.isArray(p.version.variants) ||
        !['scene','glassware'].includes(p.role) ||
        !['published','withdrawn','retired','draft'].includes(p.status)) fail('incomplete_snapshot');
    if (!p.placement || typeof p.placement !== 'object' || Array.isArray(p.placement))
      fail('incomplete_snapshot');
    const cols = ['beer_id','brewery_id','style_id','category_id','global_slot']
      .filter(k => p[k] != null);
    if (cols.length !== 1 || (cols[0] === 'global_slot'
      ? p.global_slot !== 'global.' + p.role + '.default'
      : !id(p[cols[0]])) || (cols[0] === 'brewery_id' && p.role !== 'scene')) fail('incomplete_snapshot');
    const key = JSON.stringify([p.role, cols[0], p[cols[0]]]);
    if (ids.has(p.id) || (p.status === 'published' && keys.has(key))) fail('incomplete_snapshot');
    ids.add(p.id);
    if (p.status === 'published') keys.add(key);
    const variants = new Set();
    for (const v of p.version.variants) {
      if (!v || !id(v.id) || typeof v.variant !== 'string' ||
          typeof v.alpha_channel !== 'boolean' || typeof v.has_usable_derivative !== 'boolean' ||
          variants.has(v.variant)) fail('incomplete_snapshot');
      variants.add(v.variant);
    }
  }
  return snapshot;
}

const bounded = (n, min, max) => typeof n === 'number' && Number.isFinite(n) && n >= min && n <= max;
function readPlacement(value, role) {
  const p = value || {}, out = {};
  if (role === 'scene') {
    const f = p.foreground_preference;
    if (f && typeof f === 'object' && !Array.isArray(f) &&
        Object.keys(f).every(k => ['anchor','height_fraction','inset_x_fraction','inset_y_fraction'].includes(k)) &&
        ['bottom_left','bottom_center','bottom_right'].includes(f.anchor) &&
        bounded(f.height_fraction, 0.3, 0.8) && bounded(f.inset_x_fraction, 0, 0.2) &&
        bounded(f.inset_y_fraction, 0, 0.2) && f.height_fraction + f.inset_y_fraction <= 1)
      out.foreground_preference = { anchor: f.anchor, height_fraction: f.height_fraction,
        inset_x_fraction: f.inset_x_fraction, inset_y_fraction: f.inset_y_fraction };
  } else if (role === 'glassware') {
    if (['bottom_left','bottom_center','bottom_right','center'].includes(p.foreground_anchor))
      out.foreground_anchor = p.foreground_anchor;
    if (bounded(p.foreground_scale, 0.7, 1.3)) out.foreground_scale = p.foreground_scale;
  }
  return out;
}

// A2 foreground geometry only. Scene preferences apply to detail, never cards.
function composeForeground(placements) {
  const scene = readPlacement(placements.scene, 'scene');
  const glass = readPlacement(placements.glassware, 'glassware');
  const pref = scene.foreground_preference;
  const defaults = { focal_point: { x: 0.5, y: 0.5 }, foreground_anchor: 'bottom_left',
    foreground_scale: 1, scrim: 'none', matte: 'none' };
  const card = { id: 'beer_card', aspect: null, height_pt: 96, responsive: 'content_width', narrow: 'background_only_scene', narrow_max_width_pt: 320,
    foreground: { placement: { ...defaults, ...glass },
      box: { width_pt: 56, height_pt: 72, position: 'bottom_left' } } };
  const detail = { id: 'beer_detail', aspect: { width: 390, height: 300 }, responsive: 'preserve_aspect', narrow: 'reduce_foreground_before_crop',
    foreground: { placement: { ...defaults, ...glass },
      box: { height_fraction: 0.55, inset_pt: 24, position: 'bottom_left' } } };
  if (pref) {
    const layer = detail.foreground;
    layer.placement.foreground_anchor = glass.foreground_anchor ?? pref.anchor;
    layer.box = { position: layer.placement.foreground_anchor,
      height_fraction: glass.foreground_scale === undefined ? pref.height_fraction : 0.55,
      inset_x_fraction: pref.inset_x_fraction, inset_y_fraction: pref.inset_y_fraction };
    layer.placement_source = { anchor: glass.foreground_anchor === undefined ? 'scene' : 'glassware',
      height: glass.foreground_scale === undefined ? 'scene' : 'glassware', insets: 'scene' };
  }
  return { version: 1, surfaces: [card, detail] };
}

// Matches the Server's contain-and-bound geometry in logical surface units.
function foregroundRect(source, surface, box, placement) {
  const ix = box.inset_x_fraction !== undefined ? box.inset_x_fraction * surface.width : box.inset_pt ?? 0;
  const iy = box.inset_y_fraction !== undefined ? box.inset_y_fraction * surface.height : box.inset_pt ?? 0;
  const height = box.height_pt ?? (box.height_fraction ?? 1) * surface.height;
  const width = box.width_pt ?? height * source.width / source.height;
  const scale = Math.max(0, Math.min(placement.foreground_scale,
    (surface.width - 2 * ix) / width, (surface.height - 2 * iy) / height));
  const anchor = placement.foreground_anchor;
  const fit = Math.min(width * scale / source.width, height * scale / source.height);
  const w = source.width * fit, h = source.height * fit;
  const x = anchor === 'bottom_left' ? ix : anchor === 'bottom_right'
    ? surface.width - ix - width * scale : (surface.width - width * scale) / 2;
  const fittedX = anchor === 'bottom_left' ? 0 : anchor === 'bottom_right'
    ? width * scale - w : (width * scale - w) / 2;
  const fittedY = anchor === 'center' ? (height * scale - h) / 2 : height * scale - h;
  return { x: x + fittedX, y: (anchor === 'center' ? (surface.height - height * scale) / 2
    : surface.height - iy - height * scale) + fittedY, width: w, height: h };
}

function explain(snapshot, request) {
  if (!request || Object.keys(request).some(k => !['type','id','theme','snapshot_id'].includes(k)) ||
      !Object.hasOwn(tables, request.type) || !id(request.id) ||
      !['day','night'].includes(request.theme) || typeof request.snapshot_id !== 'string' ||
      !/^[a-f0-9]{64}$/.test(request.snapshot_id)) fail('invalid_request');
  verifySnapshot(snapshot, request.snapshot_id);
  const target = snapshot[tables[request.type]].find(r => r.id === request.id);
  if (!target) fail('not_found');
  const levels = [];
  const add = (source, column, value) => {
    if (value != null) {
      if (!id(value)) fail('incomplete_snapshot');
      levels.push({ source, column, value });
    }
  };
  if (request.type === 'beer') {
    if (!Object.hasOwn(target, 'style_id') || !Object.hasOwn(target, 'cat_id')) fail('incomplete_snapshot');
    if ((target.style_id != null && !snapshot.styles.some(r => r.id === target.style_id)) ||
        (target.cat_id != null && !snapshot.categories.some(r => r.id === target.cat_id)))
      fail('incomplete_snapshot');
    add('beer_override', 'beer_id', target.id);
    add('style_default', 'style_id', target.style_id);
    add('category_default', 'category_id', target.cat_id);
  } else if (request.type === 'brewery') add('brewery_designated', 'brewery_id', target.id);
  else add(request.type + '_default', request.type + '_id', target.id);
  const roles = {};
  const placements = {};
  for (const role of request.type === 'brewery' ? ['scene'] : ['scene','glassware']) {
    const plan = [...levels, { source: 'global_default', column: 'global_slot', value: 'global.' + role + '.default' }];
    const path = [], skipped = [];
    let result = null;
    for (const level of plan) {
      path.push(level.source);
      const matches = snapshot.artwork.filter(p => p.role === role && p[level.column] === level.value);
      const pin = matches.find(p => p.status === 'published');
      if (!pin) {
        skipped.push({ source: level.source, reason: matches.length ? 'unpublished_assignment' : 'no_assignment' });
        continue;
      }
      const order = [request.theme, ...(role === 'glassware' ? ['transparent'] : []),
        request.theme === 'day' ? 'night' : 'day'];
      const variant = order.map(name => pin.version.variants.find(v =>
        v.variant === name && v.has_usable_derivative)).find(Boolean);
      if (!variant) {
        skipped.push({ source: level.source, reason: 'no_usable_variant' });
        continue;
      }
      placements[role] = readPlacement(pin.placement, role);
      result = { source: level.source, assignment_id: pin.id, asset_id: pin.asset_id,
        version: pin.version.number, version_id: pin.version_id, variant: variant.variant,
        variant_fallback: variant.variant === request.theme || variant.variant === 'transparent'
          ? null : request.theme === 'night' ? 'day_for_night' : 'night_for_day' };
      break;
    }
    if (!result) {
      path.push('bundled_fallback');
      result = { source: 'bundled_fallback', assignment_id: null, asset_id: null,
        version: null, version_id: null, variant: null, variant_fallback: null };
    }
    roles[role] = { ...result, placement: placements[role] || {}, degraded: result.variant_fallback !== null, path, skipped };
  }
  return { contract_version: 1, snapshot_id: snapshot.sha256,
    target: { type: request.type, id: request.id }, theme: request.theme, roles,
    ...(request.type === 'brewery' ? {} : { composition: composeForeground(placements) }) };
}

if (require.main === module) {
  try {
    const args = process.argv.slice(2);
    const operation = args.shift();
    if (operation !== 'artwork.explain' &&
        !(operation === 'artwork' && args.shift() === 'explain')) fail('invalid_request');
    const opts = {};
    while (args.length) {
      const key = args.shift(), value = args.shift();
      if (!['--snapshot','--snapshot-id','--type','--id','--theme'].includes(key) ||
          !value || Object.hasOwn(opts, key)) fail('invalid_request');
      opts[key] = value;
    }
    if (!opts['--snapshot'] || !/^[1-9][0-9]*$/.test(opts['--id'] || '')) fail('invalid_request');
    const snapshot = JSON.parse(fs.readFileSync(opts['--snapshot'], 'utf8'));
    process.stdout.write(JSON.stringify(explain(snapshot, { snapshot_id: opts['--snapshot-id'] || snapshot.sha256,
      type: opts['--type'], id: Number(opts['--id']), theme: opts['--theme'] })) + '\n');
  } catch (e) {
    const code = e instanceof AgentError ? e.code : 'incomplete_snapshot';
    process.stdout.write(JSON.stringify({ error: { code, message: code === 'snapshot_mismatch'
      ? 'Restart with a new snapshot.' : code } }) + '\n');
    process.exitCode = 1;
  }
}
module.exports = { canonical, digest, verifySnapshot, explain, readPlacement, composeForeground, foregroundRect, AgentError };
