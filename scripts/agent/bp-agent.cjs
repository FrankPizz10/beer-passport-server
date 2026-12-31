#!/usr/bin/env node
'use strict';
// Local file-only entry point. No service clients or write operations.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { canonical, digest, verifySnapshot, explain, AgentError } = require('./artwork-explain.cjs');
const VERSION = 'ag1d-1.0.0';
const kinds = { beer: 'beers', brewery: 'breweries', style: 'styles', category: 'categories' };
const fail = code => { throw new AgentError(code); };
const hash = x => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x);
const positive = x => Number.isSafeInteger(x) && x > 0 && x <= 2147483647;

function readLocal(file) {
  if (!file || /^(?:[a-z][a-z0-9+.-]*:\/\/|\/\/)/i.test(file)) fail('invalid_request');
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > 64 * 1024 * 1024) fail('invalid_request');
    return fs.readFileSync(fd, 'utf8');
  } catch { fail('invalid_request'); }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}
function bridge(snapshotText, operation, opts) {
  const child = spawnSync('python3', ['-I', '-B', path.join(__dirname, 'catalog/bridge.py')], {
    input: JSON.stringify({ snapshot_text: snapshotText, operation,
      ...(operation === 'match' ? { candidate_text: readLocal(opts.candidate), batch_ids: opts.batchIds } : {}) }),
    encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, timeout: 120000,
    env: { PATH: process.env.PATH || '/usr/bin:/bin', PYTHONDONTWRITEBYTECODE: '1' }
  });
  if (child.error || child.status !== 0) fail('incomplete_snapshot');
  let value;
  try { value = JSON.parse(child.stdout); } catch { fail('incomplete_snapshot'); }
  if (value.error) fail(value.error);
  return value;
}
function parseArgs(args) {
  const group = args.shift(), verb = args.shift();
  const op = ({ 'catalog.page': 'page', 'catalog.match': 'match', 'artwork.explain': 'explain',
    'snapshot.verify': 'verify' })[group + '.' + verb];
  if (!op) fail('access_denied');
  const allowed = { verify: [], page: ['kind','limit','cursor'], match: ['candidate','batch-ids'],
    explain: ['type','id','theme'] }[op];
  const opts = {};
  while (args.length) {
    const key = args.shift(), value = args.shift();
    if (!key?.startsWith('--') || !value || value.startsWith('--')) fail('invalid_request');
    const name = key.slice(2);
    if (!['snapshot','snapshot-id', ...allowed].includes(name) || Object.hasOwn(opts, name))
      fail('invalid_request');
    opts[name] = value;
  }
  if (!opts.snapshot || (opts['snapshot-id'] && !hash(opts['snapshot-id']))) fail('invalid_request');
  if (op === 'match') {
    if (!opts.candidate || !/^[1-9][0-9]*(,[1-9][0-9]*)*$/.test(opts['batch-ids'] || '')) fail('invalid_request');
    opts.batchIds = opts['batch-ids'].split(',').map(Number);
    if (opts.batchIds.length > 20 || opts.batchIds.some((x, i, a) => !positive(x) || (i && x <= a[i-1])))
      fail('invalid_request');
  }
  if (op === 'page') {
    if (!Object.hasOwn(kinds, opts.kind)) fail('invalid_request');
    if (opts.limit !== undefined && !/^[1-9][0-9]*$/.test(opts.limit)) fail('invalid_request');
    opts.limit = opts.limit === undefined ? 50 : Number(opts.limit);
    if (!Number.isInteger(opts.limit) || opts.limit < 1 || opts.limit > 100) fail('invalid_request');
  }
  if (op === 'explain' && (!Object.hasOwn(kinds, opts.type) ||
      !/^[1-9][0-9]*$/.test(opts.id || '') || !positive(Number(opts.id)) ||
      !['day','night'].includes(opts.theme))) fail('invalid_request');
  return { op, opts };
}
function cursorFor(snapshot, kind, last) {
  const data = { v: 1, snapshot, kind, last };
  return Buffer.from(canonical({ ...data, checksum: digest(data) })).toString('base64url');
}
function cursorLast(cursor, snapshot, kind) {
  try {
    if (cursor.length > 512 || !/^[A-Za-z0-9_-]+$/.test(cursor)) fail('invalid_request');
    const data = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (!positive(data.last) || cursorFor(snapshot, kind, data.last) !== cursor) fail('invalid_request');
    return data.last;
  } catch { fail('invalid_request'); }
}
function safeName(s) {
  return typeof s === 'string' && s.length <= 160 && /^[\p{L}\p{N} .,'’()&+\-]+$/u.test(s)
    && !/(?:https?|bearer|token|secret|password|apikey|x-amz)/i.test(s) ? s : null;
}
function page(snapshot, opts, gtins) {
  const rows = [...snapshot[kinds[opts.kind]]].sort((a,b) => a.id - b.id);
  const last = opts.cursor ? cursorLast(opts.cursor, snapshot.sha256, opts.kind) : 0;
  if (last && !rows.some(r => r.id === last)) fail('invalid_request');
  const remaining = rows.filter(r => r.id > last), selected = remaining.slice(0, opts.limit);
  const results = selected.map(r => {
    const out = { id: r.id, name: safeName(r.name ?? r.style_name ?? r.cat_name),
      archived: r.archived_at != null };
    for (const key of ['brewery_id','style_id','cat_id'])
      if (Object.hasOwn(r, key)) out[key] = r[key] == null ? null : positive(r[key]) ? r[key] : fail('incomplete_snapshot');
    for (const key of ['abv','ibu','srm'])
      if (Object.hasOwn(r, key)) out[key] = typeof r[key] === 'number' && Number.isFinite(r[key]) ? r[key] : null;
    if (Object.hasOwn(r, 'upc')) out.gtin = gtins[r.id] ?? null;
    if (Object.hasOwn(r, 'discontinued')) out.discontinued = r.discontinued === true;
    return out;
  });
  return { contract_version: 1, snapshot_id: snapshot.sha256, kind: opts.kind, results,
    total: rows.length, next_cursor: remaining.length > selected.length
      ? cursorFor(snapshot.sha256, opts.kind, selected.at(-1).id) : null };
}
function main(args) {
  const { op, opts } = parseArgs(args);
  const raw = readLocal(opts.snapshot);
  const checked = bridge(raw, op, opts);
  let snapshot;
  try { snapshot = JSON.parse(raw); } catch { fail('incomplete_snapshot'); }
  if (opts['snapshot-id'] && opts['snapshot-id'] !== snapshot.sha256) fail('snapshot_mismatch');
  if (snapshot.scope.artwork) verifySnapshot(snapshot);
  let result;
  if (op === 'page') result = page(snapshot, opts, checked.gtins);
  else if (op === 'match') result = { contract_version: 1, snapshot_id: snapshot.sha256, ...checked.result };
  else if (op === 'explain') result = explain(snapshot, { snapshot_id: snapshot.sha256,
    type: opts.type, id: Number(opts.id), theme: opts.theme });
  else result = { contract_version: 1, snapshot_id: snapshot.sha256,
    scope: { batch_ids: snapshot.scope.batchIds, artwork: snapshot.scope.artwork },
    sections: Object.fromEntries(['beers','breweries','styles','categories','candidates','artwork']
      .map(k => [k, Array.isArray(snapshot[k]) ? snapshot[k].length : null])) };
  const counts = op === 'page' ? { returned: result.results.length, total: result.total } :
    op === 'match' ? { candidates: 1, possible_beers: result.possible_beer_ids.length,
      rivals: result.rival_candidate_ids.length } : op === 'explain' ? { roles: Object.keys(result.roles).length } : result.sections;
  const decisions = op === 'match' ? [result.action] : [];
  const runId = digest({ tool_version: VERSION, operation: op, snapshot_id: snapshot.sha256, result });
  return { tool_version: VERSION, run_id: runId, snapshot_digest: snapshot.sha256,
    operation: op, counts, decisions, limitations: [
      'Integrity does not authenticate the exporter.',
      'Local advisory output only. No approval or publication.',
      'Matching completeness is limited to the declared selected batches and available identity evidence.',
      'Artwork geometry is metadata only; visual acceptance requires separate review.'
    ], result };
}
function validateRaw(raw) {
  bridge(raw, 'verify', {});
  let snapshot;
  try { snapshot = JSON.parse(raw); } catch { fail('incomplete_snapshot'); }
  if (snapshot.scope.artwork) verifySnapshot(snapshot);
  return snapshot;
}
if (require.main === module) {
  const args = process.argv.slice(2);
  const execute = args[0] === 'snapshot' && args[1] === 'fetch'
    ? () => require('./snapshot-fetch.cjs').fetchSnapshot(args.slice(2), validateRaw)
    : () => main(args);
  Promise.resolve().then(execute).then(result => {
    process.stdout.write(JSON.stringify(result) + '\n');
  }).catch(e => {
    const code = e instanceof AgentError ? e.code : 'incomplete_snapshot';
    process.stdout.write(JSON.stringify({ error: { code, message: code === 'snapshot_mismatch'
      ? 'Restart with a new snapshot.' : code } }) + '\n');
    process.exitCode = 1;
  });
}
module.exports = { main, validateRaw, VERSION };
