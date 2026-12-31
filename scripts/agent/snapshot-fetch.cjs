'use strict';
// The only network-enabled command. Configuration is an operator-owned local file.
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { Writable } = require('node:stream');
const { AgentError } = require('./artwork-explain.cjs');
const fail = code => { throw new AgentError(code); };
const positive = n => Number.isSafeInteger(n) && n > 0 && n <= 2147483647;
const sha = s => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
const exact = (o, keys) => o && typeof o === 'object' && !Array.isArray(o) &&
  Object.keys(o).every(k => keys.includes(k));

function outsideGit(file) {
  let dir = fs.realpathSync(file);
  if (!fs.statSync(dir).isDirectory()) dir = path.dirname(dir);
  for (;;) {
    if (fs.existsSync(path.join(dir, '.git'))) fail('access_denied');
    const parent = path.dirname(dir);
    if (parent === dir) return;
    dir = parent;
  }
}
function privatePath(file, directory = false) {
  try {
    const st = fs.lstatSync(file);
    if (st.isSymbolicLink() || (directory ? !st.isDirectory() : !st.isFile()) ||
        (st.mode & 0o077) !== 0 || (process.getuid && st.uid !== process.getuid())) fail('access_denied');
    outsideGit(file);
    return st;
  } catch { fail('access_denied'); }
}
function origin(raw, local) {
  try {
    const url = new URL(raw);
    const loopback = ['127.0.0.1','[::1]','localhost'].includes(url.hostname);
    if (url.username || url.password || url.search || url.hash || url.pathname !== '/' ||
        (local ? !(url.protocol === 'http:' && loopback) : url.protocol !== 'https:'))
      fail('invalid_request');
    return url.origin;
  } catch { fail('invalid_request'); }
}
function loadConfig(file) {
  const st = privatePath(file);
  if (st.size > 8192) fail('invalid_request');
  let c;
  try { c = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { fail('invalid_request'); }
  const keys = ['environment','admin_origin','auth_emulator_origin','project_id','web_api_key',
    'agent_uid','agent_email','identity_type'];
  if (!exact(c, keys) || !['local','staging','production'].includes(c.environment) ||
      c.identity_type !== 'dedicated-agent' ||
      typeof c.project_id !== 'string' || !/^[a-z0-9-]{3,64}$/.test(c.project_id) ||
      typeof c.web_api_key !== 'string' || !/^[A-Za-z0-9_-]{3,160}$/.test(c.web_api_key) ||
      typeof c.agent_uid !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(c.agent_uid) ||
      typeof c.agent_email !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(c.agent_email))
    fail('invalid_request');
  const local = c.environment === 'local';
  c.admin_origin = origin(c.admin_origin, local);
  if (local) {
    if (!c.project_id.startsWith('demo-')) fail('invalid_request');
    c.auth_emulator_origin = origin(c.auth_emulator_origin, true);
  } else if (c.auth_emulator_origin !== undefined || c.project_id.startsWith('demo-')) fail('invalid_request');
  return c;
}
function parseFetchArgs(args) {
  args = [...args];
  const opts = {};
  while (args.length) {
    const key = args.shift();
    if (!['--config','--directory','--batch-ids','--artwork','--snapshot-id','--authorize-production'].includes(key) ||
        Object.hasOwn(opts, key)) fail('invalid_request');
    if (key === '--authorize-production') opts[key] = true;
    else {
      const value = args.shift();
      if (!value || value.startsWith('--')) fail('invalid_request');
      opts[key] = value;
    }
  }
  if (!opts['--config'] || !opts['--directory'] || !['0','1'].includes(opts['--artwork']) ||
      (opts['--snapshot-id'] && !sha(opts['--snapshot-id']))) fail('invalid_request');
  const raw = opts['--batch-ids'] ?? '';
  if (raw && !/^[1-9]\d*(,[1-9]\d*)*$/.test(raw)) fail('invalid_request');
  const batches = raw ? raw.split(',').map(Number) : [];
  if (batches.length > 20 || batches.some((n,i) => !positive(n) || (i && n <= batches[i-1])))
    fail('invalid_request');
  return { config: opts['--config'], directory: opts['--directory'], batches,
    artwork: opts['--artwork'] === '1', expected: opts['--snapshot-id'],
    production: opts['--authorize-production'] === true };
}
function promptPassword() {
  if (!process.stdin.isTTY || !process.stderr.isTTY) fail('interactive_login_required');
  const sink = new Writable({ write(_chunk, _encoding, cb) { cb(); } });
  const rl = readline.createInterface({ input: process.stdin, output: sink, terminal: true });
  process.stderr.write('Dedicated agent password: ');
  return new Promise((resolve, reject) => {
    rl.once('SIGINT', () => { rl.close(); reject(new AgentError('access_denied')); });
    rl.once('close', () => reject(new AgentError('access_denied')));
    rl.question('', answer => { resolve(answer); rl.close(); process.stderr.write('\n'); });
  });
}
async function request(url, init, max = 1024 * 1024) {
  try {
    const res = await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(120000),
      cache: 'no-store' });
    if (!res.ok) { await res.body?.cancel(); return { status: res.status }; }
    const chunks = [];
    let size = 0;
    for await (const chunk of res.body) {
      size += chunk.length;
      if (size > max) { await res.body.cancel().catch(() => {}); fail('response_too_large'); }
      chunks.push(Buffer.from(chunk));
    }
    return { status: res.status, text: Buffer.concat(chunks).toString('utf8') };
  } catch (e) {
    if (e instanceof AgentError) throw e;
    fail('network_error');
  }
}
function parseResponse(text) {
  try { return JSON.parse(text); } catch { fail('invalid_response'); }
}
function checkedSession(data, config, refreshed = false) {
  const token = refreshed ? data.id_token : data.idToken;
  const refresh = refreshed ? data.refresh_token : data.refreshToken;
  const expires = Number(refreshed ? data.expires_in : data.expiresIn);
  let claims;
  try {
    if (typeof token !== 'string' || token.split('.').length !== 3) throw Error();
    claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
  } catch { fail('invalid_identity'); }
  // These unverified claims only reject mismatches. Admin verifies the token
  // cryptographically and independently enforces AGENT_READER_UIDS.
  if (claims.sub !== config.agent_uid || claims.aud !== config.project_id ||
      claims.iss !== 'https://securetoken.google.com/' + config.project_id ||
      (refreshed ? data.user_id : data.localId) !== config.agent_uid ||
      typeof refresh !== 'string' || !refresh || !Number.isFinite(expires) || expires <= 0 ||
      typeof claims.exp !== 'number') fail('invalid_identity');
  return { token, refresh, expiresAt: Math.min(Date.now() + expires * 1000, claims.exp * 1000) };
}
async function retrieve(config, options, deps = {}) {
  if (config.environment === 'production' && !options.production) fail('production_authorization_required');
  const send = deps.request || request;
  const password = await (deps.prompt || promptPassword)();
  const authBase = config.environment === 'local'
    ? config.auth_emulator_origin + '/identitytoolkit.googleapis.com' : 'https://identitytoolkit.googleapis.com';
  const secureBase = config.environment === 'local'
    ? config.auth_emulator_origin + '/securetoken.googleapis.com' : 'https://securetoken.googleapis.com';
  const key = '?key=' + encodeURIComponent(config.web_api_key);
  const login = await send(authBase + '/v1/accounts:signInWithPassword' + key, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: config.agent_email, password, returnSecureToken: true })
  });
  if (login.status !== 200) fail('login_denied');
  let session = checkedSession(parseResponse(login.text), config);
  const refresh = async () => {
    const res = await send(secureBase + '/v1/token' + key, { method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: session.refresh }).toString() });
    if (res.status !== 200) fail('login_denied');
    session = checkedSession(parseResponse(res.text), config, true);
  };
  if (session.expiresAt <= Date.now() + 60000) await refresh();
  const url = new URL('/agent-api/v1/catalog-snapshot', config.admin_origin);
  if (options.batches.length) url.searchParams.set('batches', options.batches.join(','));
  url.searchParams.set('artwork', options.artwork ? '1' : '0');
  const get = () => send(url.toString(), { method: 'GET',
    headers: { authorization: 'Bearer ' + session.token, accept: 'application/json' } }, 64 * 1024 * 1024);
  let response = await get();
  if (response.status === 401) { await refresh(); response = await get(); }
  if (response.status === 403 || response.status === 401) fail('access_denied');
  if (response.status === 400 || response.status === 404 || response.status === 422) fail('invalid_scope');
  if (response.status !== 200) fail('reader_unavailable');
  return response.text;
}
async function fetchSnapshot(args, validate, deps = {}) {
  // Debug and TLS key logging can disclose authorization material.
  if (process.env.NODE_DEBUG || process.env.NODE_DEBUG_NATIVE || process.env.SSLKEYLOGFILE ||
      /tls-keylog|trace-event/.test(process.env.NODE_OPTIONS || '')) fail('access_denied');
  const opts = parseFetchArgs(args);
  const config = loadConfig(opts.config);
  privatePath(opts.directory, true);
  const raw = await retrieve(config, opts, deps);
  const snapshot = validate(raw);
  if ((opts.expected && snapshot.sha256 !== opts.expected)) fail('snapshot_mismatch');
  if (JSON.stringify(snapshot.scope.batchIds) !== JSON.stringify(opts.batches) ||
      snapshot.scope.artwork !== opts.artwork) fail('invalid_scope');
  const filename = snapshot.sha256 + '.json';
  const target = path.join(opts.directory, filename);
  let fd;
  try {
    fd = fs.openSync(target, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL |
      fs.constants.O_NOFOLLOW, 0o600);
    fs.writeFileSync(fd, raw, 'utf8');
    fs.fsyncSync(fd);
  } catch { fail('save_failed'); }
  finally { if (fd !== undefined) fs.closeSync(fd); }
  const { digest } = require('./artwork-explain.cjs');
  const scope = { batch_ids: opts.batches, artwork: opts.artwork };
  return { tool_version: 'ag1d-1.0.0', operation: 'fetch', snapshot_digest: snapshot.sha256,
    run_id: digest({ tool_version: 'ag1d-1.0.0', operation: 'fetch', snapshot_digest: snapshot.sha256, scope }),
    counts: { beers: snapshot.beers.length, candidates: snapshot.candidates.length }, decisions: [],
    filename, scope,
    limitations: ['Integrity does not authenticate the exporter.'] };
}
module.exports = { fetchSnapshot, retrieve, parseFetchArgs, loadConfig, checkedSession, privatePath };
