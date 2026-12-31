'use strict';
// Invoked only by firebase-postgres.sh with a disposable demo project and DB.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { fetchSnapshot, retrieve } = require('../../scripts/agent/snapshot-fetch.cjs');
const { validateRaw } = require('../../scripts/agent/bp-agent.cjs');
let stage = 'initialization';
async function main() {
  const root = process.env.BP_ADMIN_ROOT;
  const project = 'demo-bp-agent';
  const emulator = process.env.FIREBASE_AUTH_EMULATOR_HOST;
  assert.match(emulator || '', /^127\.0\.0\.1:[0-9]+$/);
  assert.match(process.env.DATABASE_URL_AGENT_READ || '', /^postgresql:\/\/beerpassport_agent_reader:.*@127\.0\.0\.1:[0-9]+\/postgres$/);
  const adminRequire = createRequire(path.join(root,'server/package.json'));
  adminRequire('ts-node/register/transpile-only');
  const express = adminRequire('express');
  const { initializeApp, deleteApp } = adminRequire('firebase-admin/app');
  const { getAuth } = adminRequire('firebase-admin/auth');
  const { PrismaClient } = adminRequire('@prisma/client');
  const { createAgentSnapshotRouter } = require(path.join(root,'server/src/routes/agentSnapshot.ts'));
  const app = initializeApp({ projectId:project });
  const auth = getAuth(app);
  const db = new PrismaClient({ datasources:{ db:{ url:process.env.DATABASE_URL_AGENT_READ } } });
  let server;
  const password = 'fixture-only-password-123';
  async function signup(email) {
    const res = await fetch('http://' + emulator + '/identitytoolkit.googleapis.com/v1/accounts:signUp?key=fake-key', {
      method:'POST', headers:{'content-type':'application/json'},
      body:JSON.stringify({email,password,returnSecureToken:true}) });
    assert.equal(res.status,200);
    return (await res.json()).localId;
  }
  try {
    stage = 'emulator identities';
    const uid = await signup('agent@example.invalid');
    const denied = await signup('denied@example.invalid');
    const api = express();
    api.use('/agent-api/v1',createAgentSnapshotRouter(db,{ uids:[uid], verify:token => auth.verifyIdToken(token) }));
    server = await new Promise(resolve => { const s = api.listen(0,'127.0.0.1',() => resolve(s)); });
    const origin = 'http://127.0.0.1:' + server.address().port;
    const config = { environment:'local', identity_type:'dedicated-agent', project_id:project,
      web_api_key:'fake-key', agent_uid:uid, agent_email:'agent@example.invalid',
      admin_origin:origin, auth_emulator_origin:'http://' + emulator };
    const options = { batches:[1], artwork:true, production:false };
    const deps = { prompt:async () => password };
    stage = 'authenticated snapshot';
    const raw = await retrieve(config,options,deps);
    const snapshot = validateRaw(raw);
    assert.deepEqual(snapshot.scope,{batchIds:[1],artwork:true});
    assert.equal(snapshot.beers.length,2);
    stage = 'denied uid';
    await assert.rejects(retrieve({...config,agent_uid:denied,agent_email:'denied@example.invalid'},options,deps),/access_denied/);
    stage = 'invalid scope';
    await assert.rejects(retrieve(config,{...options,batches:[2147483647]},deps),/invalid_scope/);
    stage = 'expired token refresh';
    let refreshed = false, first = true;
    await retrieve(config,options,{...deps,request:async (url,init,max) => {
      if (url.includes('/v1/token')) refreshed = true;
      if (init.method === 'GET' && first) {
        first = false;
        const token = init.headers.authorization.slice(7);
        const parts = token.split('.');
        const claims = JSON.parse(Buffer.from(parts[1],'base64url').toString());
        claims.exp = 1;
        parts[1] = Buffer.from(JSON.stringify(claims)).toString('base64url');
        init = {...init,headers:{...init.headers,authorization:'Bearer ' + parts.join('.')}};
      }
      const res = await fetch(url,{...init,redirect:'error'});
      return {status:res.status,text:res.ok ? await res.text() : undefined};
    }});
    assert.equal(refreshed,true);
    stage = 'tampered digest and private save';
    const dir = process.env.BP_TEST_PRIVATE_DIR;
    const configFile = path.join(dir,'config.json');
    const dest = path.join(dir,'snapshots');
    fs.writeFileSync(configFile,JSON.stringify(config),{mode:0o600});
    fs.mkdirSync(dest,{mode:0o700});
    const args = ['--config',configFile,'--directory',dest,'--batch-ids','1','--artwork','1'];
    await assert.rejects(fetchSnapshot(args,validateRaw,{...deps,request:async (url,init) => {
      const res = await fetch(url,{...init,redirect:'error'});
      if (!res.ok) return {status:res.status};
      const data = await res.json();
      if (init.method === 'GET') data.beers[0].name = 'Tampered';
      return {status:res.status,text:JSON.stringify(data)};
    }}), /snapshot_mismatch/);
    assert.deepEqual(fs.readdirSync(dest),[]);
    const saved = await fetchSnapshot(args,validateRaw,deps);
    assert.equal(fs.statSync(path.join(dest,saved.filename)).mode & 0o777,0o600);
    stage = 'interactive login';
    const ttyDest = path.join(dir,'tty-snapshots');
    fs.mkdirSync(ttyDest,{mode:0o700});
    await promisify(execFile)('python3',['-I','-B',path.join(__dirname,'interactive.py'),
      process.execPath,path.resolve(__dirname,'../../scripts/agent/bp-agent.cjs'),'snapshot','fetch',
      '--config',configFile,'--directory',ttyDest,'--batch-ids','1','--artwork','1'], {
      env:{PATH:process.env.PATH,BP_TEST_PASSWORD:password}, timeout:50000
    }).catch(error => {
      // The helper emits only booleans and an exit code.
      if (/^TTY check failed: [a-zA-Z0-9%= -]+$/.test((error.stderr || '').trim())) console.error(error.stderr.trim());
      throw Error('interactive login failed');
    });
    assert.equal(fs.readdirSync(ttyDest).length,1);
    stage = 'offline consumption';
    const { main:cli } = require('../../scripts/agent/bp-agent.cjs');
    const file = path.join(dest,saved.filename);
    const page = cli(['catalog','page','--snapshot',file,'--kind','beer']);
    const selector = snapshot.candidates[0];
    const candidate = path.join(dir,'candidate.json');
    fs.writeFileSync(candidate,JSON.stringify({batch_id:1,candidate_key:selector.candidate_key,
      source:selector.source,source_record_id:selector.source_record_id,payload_sha256:selector.payload_sha256}),{mode:0o600});
    const match = cli(['catalog','match','--snapshot',file,'--candidate',candidate,'--batch-ids','1']);
    const explain = cli(['artwork','explain','--snapshot',file,'--type','beer','--id','1','--theme','day']);
    assert.equal(page.result.total,2);
    assert.equal(match.result.candidate_id,selector.id);
    assert.equal(explain.result.roles.scene.source,'global_default');
    for (const out of [saved,page,match,explain])
      assert.doesNotMatch(JSON.stringify(out),/secret-fixture|private-fixture-uid|Bearer |refresh_token|storage_ref/);
    stage = 'network failure';
    const closed = await new Promise(resolve => { const s = api.listen(0,'127.0.0.1',() => {
      const port = s.address().port; s.close(() => resolve(port)); }); });
    await assert.rejects(retrieve({...config,admin_origin:'http://127.0.0.1:' + closed},options,deps),/network_error/);
  } finally {
    if (server) await new Promise(resolve => server.close(resolve));
    await db.$disconnect();
    await deleteApp(app);
  }
}
main().then(() => console.log('Firebase emulator and PostgreSQL read-only integration passed')).catch(() => {
  console.error('Firebase/PostgreSQL integration failed at ' + stage); process.exitCode = 1;
});
