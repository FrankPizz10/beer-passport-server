'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { retrieve, fetchSnapshot, parseFetchArgs, loadConfig } = require('../../scripts/agent/snapshot-fetch.cjs');
const { validateRaw } = require('../../scripts/agent/bp-agent.cjs');
const { syntheticExport } = require('./synthetic-export.cjs');
const config = { environment:'local', identity_type:'dedicated-agent', project_id:'demo-bp-agent',
  web_api_key:'fake-key', agent_uid:'agent-uid', agent_email:'agent@example.invalid',
  admin_origin:'http://127.0.0.1:12345', auth_emulator_origin:'http://127.0.0.1:9099' };
const opts = { batches:[1], artwork:true, production:false };
function session(uid = config.agent_uid, expired = false, refreshed = false) {
  const claims = { sub:uid, aud:config.project_id, iss:'https://securetoken.google.com/' + config.project_id,
    exp:Math.floor(Date.now()/1000) + (expired ? -1 : 3600) };
  const token = 'header.' + Buffer.from(JSON.stringify(claims)).toString('base64url') + '.signature';
  return refreshed ? { id_token:token, refresh_token:'refresh-private', user_id:uid, expires_in:'3600' }
    : { idToken:token, refreshToken:'refresh-private', localId:uid, expiresIn:expired ? '1' : '3600' };
}
const response = (status, body) => ({ status, text:JSON.stringify(body) });
test('same-identity refresh on expiry and one 401 retry, with bounded GET scope', async () => {
  const calls = [];
  let gets = 0;
  const raw = await retrieve(config, opts, { prompt:async () => 'password-private',
    request:async (url, init) => {
      calls.push({ url, init });
      if (url.includes('signInWithPassword')) return response(200,session(config.agent_uid,true));
      if (url.includes('/v1/token')) return response(200,session(config.agent_uid,false,true));
      return ++gets === 1 ? response(401,{}) : response(200,syntheticExport());
    } });
  assert.equal(JSON.parse(raw).version,'agent-catalog-snapshot/1');
  assert.equal(calls.length,5);
  assert.equal(calls[2].init.method,'GET');
  assert.equal(new URL(calls[2].url).searchParams.get('batches'),'1');
  assert.equal(new URL(calls[2].url).searchParams.get('artwork'),'1');
  assert.equal(calls[2].init.headers.authorization,calls[4].init.headers.authorization);
});
test('denied identity, forbidden UID, bad scope, network failure and production gate fail closed', async () => {
  let count = 0;
  await assert.rejects(retrieve(config,opts,{prompt:async () => 'private',request:async () => {
    count++; return response(200,session('owner-uid'));
  }}), /invalid_identity/);
  assert.equal(count,1);
  for (const [status,code] of [[403,'access_denied'],[400,'invalid_scope'],[503,'reader_unavailable']]) {
    await assert.rejects(retrieve(config,opts,{prompt:async () => 'private',request:async url =>
      url.includes('signInWithPassword') ? response(200,session()) : response(status,{})}), new RegExp(code));
  }
  await assert.rejects(retrieve(config,opts,{prompt:async () => 'private',
    request:async () => { throw Error('network_error'); }}), /network_error/);
  await assert.rejects(retrieve({...config,environment:'production'},opts,{
    prompt:async () => { throw Error('must not prompt'); }}), /production_authorization_required/);
  assert.throws(() => parseFetchArgs(['--config','x','--directory','y','--artwork','1','--batch-ids','2,1']), /invalid_request/);
});
test('validate before saving, private paths and no overwrite', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'bp-fetch-test-'));
  try {
    const file = path.join(dir,'config.json');
    fs.writeFileSync(file,JSON.stringify(config),{mode:0o600});
    const dest = path.join(dir,'snapshots'); fs.mkdirSync(dest,{mode:0o700});
    const args = ['--config',file,'--directory',dest,'--batch-ids','1','--artwork','1'];
    const s = syntheticExport();
    const deps = { prompt:async () => 'password-private', request:async url =>
      url.includes('signInWithPassword') ? response(200,session()) : response(200,s) };
    const bad = structuredClone(s); bad.beers[0].name = 'tampered';
    await assert.rejects(fetchSnapshot(args,validateRaw,{...deps,request:async url =>
      url.includes('signInWithPassword') ? response(200,session()) : response(200,bad)}), /snapshot_mismatch/);
    assert.deepEqual(fs.readdirSync(dest),[]);
    const report = await fetchSnapshot(args,validateRaw,deps);
    assert.equal(fs.statSync(path.join(dest,report.filename)).mode & 0o777,0o600);
    assert.doesNotMatch(JSON.stringify(report),/password-private|refresh-private|Bearer/);
    await assert.rejects(fetchSnapshot(args,validateRaw,deps), /save_failed/);
    fs.chmodSync(file,0o644);
    assert.throws(() => loadConfig(file), /access_denied/);
    fs.chmodSync(file,0o600);
    fs.writeFileSync(file,JSON.stringify({...config,admin_origin:'http://example.com'}));
    assert.throws(() => loadConfig(file), /invalid_request/);
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});
