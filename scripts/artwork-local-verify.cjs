// Live HTTP acceptance against the stack owned by artwork-local.cjs.
const assert = require('node:assert/strict');
const { createHash, randomBytes } = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { PrismaClient } = require('@prisma/client');
const { PrismaPg } = require('@prisma/adapter-pg');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
// Do not reuse connections across the owned storage restart.
const storageFetch = (url, options = {}) =>
  fetch(url, { ...options, headers: { ...options.headers, Connection: 'close' } });

async function browserProbe(origin, api, token, derivativeId, dir) {
  const probePath = '/' + randomBytes(24).toString('hex');
  const html = `<!doctype html><title>Artwork browser probe</title><body>pending<script>
    (async () => {
      try {
        const p = await fetch(${JSON.stringify(
          api + '/admin/artwork/derivatives/' + derivativeId + '/preview',
        )},
          {method:'POST', headers:{Authorization:${JSON.stringify(
            'Bearer ' + token,
          )}, 'Content-Type':'application/json'}, body:'{}'});
        if (!p.ok) throw Error('preview');
        const {url} = await p.json();
        const image = await fetch(url);
        if (!image.ok || (await image.arrayBuffer()).byteLength < 1) throw Error('image');
        document.body.textContent = 'ARTWORK_BROWSER_PASS';
      } catch { document.body.textContent = 'ARTWORK_BROWSER_FAIL'; }
    })();
  </script>`;
  const server = http.createServer((req, res) => {
    if (req.url !== probePath) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' }).end(html);
  });
  await new Promise((resolve, reject) =>
    server.once('error', reject).listen(Number(new URL(origin).port), '127.0.0.1', resolve),
  );
  const profile = fs.mkdtempSync('/private/tmp/bp-chrome-');
  let chromeProcess, socket;
  try {
    const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
    if (!fs.existsSync(chrome))
      throw new Error('Chrome is required for the browser acceptance probe');
    chromeProcess = spawn(
      chrome,
      [
        '--headless',
        '--disable-gpu',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-background-networking',
        '--disable-default-apps',
        '--disable-extensions',
        '--use-mock-keychain',
        '--password-store=basic',
        '--user-data-dir=' + profile,
        '--remote-debugging-port=0',
        'about:blank',
      ],
      { stdio: 'ignore', env: { PATH: process.env.PATH, HOME: dir, TMPDIR: os.tmpdir() } },
    );
    const portFile = path.join(profile, 'DevToolsActivePort');
    for (let i = 0; i < 100 && !fs.existsSync(portFile); i++) await delay(200);
    if (!fs.existsSync(portFile)) throw new Error('Chrome debugging endpoint unavailable');
    const port = fs.readFileSync(portFile, 'utf8').split('\n')[0];
    const pages = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json();
    socket = new WebSocket(pages.find(page => page.type === 'page').webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      socket.onopen = resolve;
      socket.onerror = reject;
    });
    let seq = 0;
    const pending = new Map();
    socket.onmessage = event => {
      const msg = JSON.parse(event.data);
      if (pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
      }
    };
    const cdp = (method, params = {}) =>
      new Promise((resolve, reject) => {
        const id = ++seq;
        pending.set(id, { resolve, reject });
        socket.send(JSON.stringify({ id, method, params }));
      });
    await cdp('Page.navigate', { url: origin + probePath });
    let result;
    for (let i = 0; i < 150; i++) {
      const response = await cdp('Runtime.evaluate', {
        expression: 'document.body?.textContent',
        returnByValue: true,
      });
      result = response.result.value;
      if (result === 'ARTWORK_BROWSER_PASS' || result === 'ARTWORK_BROWSER_FAIL') break;
      await delay(200);
    }
    assert.equal(result, 'ARTWORK_BROWSER_PASS', 'Browser CORS and preview fetch');
  } finally {
    if (socket) socket.close();
    if (
      chromeProcess &&
      chromeProcess.exitCode === null &&
      !chromeProcess.signalCode &&
      chromeProcess.pid
    )
      await new Promise(resolve => {
        chromeProcess.once('exit', resolve);
        chromeProcess.kill('SIGTERM');
      });
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

module.exports = async function verify({ state, dir, env, compose, tokens }) {
  const api = 'http://127.0.0.1:' + state.ports.api;
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: env.DATABASE_URL }) });
  const { ArtworkStorage, artworkStorageConfig } = require('../dist/src/Artwork/storage.js');
  const store = new ArtworkStorage(artworkStorageConfig(env));
  const submissions = JSON.parse(fs.readFileSync(path.join(dir, 'submissions.json')));
  async function request(route, who, body, status = 200) {
    const r = await fetch(api + route, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        ...(who ? { Authorization: 'Bearer ' + tokens[who] } : {}),
        'Content-Type': 'application/json',
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    assert.equal(r.status, status, route + ' status');
    return r.json();
  }
  const admin = (route, who, body, status) => request('/admin/artwork' + route, who, body, status);
  const resolve = theme =>
    request('/api/v1/artwork/beer/' + state.beer + '?theme=' + theme, 'user');
  const progress = () => db.user_badges.findMany({ orderBy: { id: 'asc' } });
  try {
    const before = await progress();
    await admin('/assets', null, undefined, 401);
    await admin('/assets', 'user', undefined, 403);
    await admin('/assets', 'admin');
    await admin('/policies', 'admin', { sha256: state.policy }, 403);
    const policy = await admin('/policies', 'owner', { sha256: state.policy }, 201);
    const heroPolicy = await admin('/policies', 'owner', { sha256: state.heroPolicy }, 201);
    const heroSubmissions = JSON.parse(fs.readFileSync(path.join(dir, 'hero-submissions.json')));
    const hero = await admin(
      '/ingest',
      'owner',
      { policyId: heroPolicy.id, submissions: heroSubmissions },
      201,
    );
    state.heroVersionId = hero.versionId;
    const broken = structuredClone(submissions);
    broken.day.entry.sha256 = '0'.repeat(64);
    await admin('/ingest', 'owner', { policyId: policy.id, submissions: broken }, 422);
    await admin('/ingest', 'admin', { policyId: policy.id, submissions }, 403);
    const upload = () => admin('/ingest', 'owner', { policyId: policy.id, submissions }, 201);
    const ingested = await upload();
    state.sceneVersionId = ingested.versionId;
    const duplicate = await upload();
    assert.equal(duplicate.versionId, ingested.versionId);
    assert.equal(duplicate.reused, true);
    const version = await admin('/versions/' + ingested.versionId, 'admin');
    assert.equal(version.status, 'draft');
    assert.equal(version.variants.length, 2);
    assert.equal((await resolve('day')).artwork.scene.source, 'bundled_fallback');
    const raw = await db.artwork_versions.findUniqueOrThrow({
      where: { id: ingested.versionId },
      include: { variants: { include: { derivatives: true } } },
    });
    for (const variant of raw.variants) {
      assert.equal(
        hash(await store.get(variant.master_storage_ref)),
        submissions[variant.variant].entry.sha256,
      );
      const anonymous = new URL(
        env.ARTWORK_STORAGE_ENDPOINT +
          '/' +
          env.ARTWORK_STORAGE_BUCKET +
          '/' +
          variant.master_storage_ref,
      );
      assert.equal((await storageFetch(anonymous)).status, 403, 'Private master');
      await assert.rejects(store.signDerivative(variant.master_storage_ref, 60));
      await assert.rejects(store.signDerivativeHead(variant.master_storage_ref, 60));
      assert.equal(variant.derivatives.length, 3);
      for (const derivative of variant.derivatives) {
        const head = await store.head(derivative.storage_ref);
        assert.equal(head.size, derivative.byte_size);
        assert.equal(head.sha256, derivative.sha256);
        assert.equal(hash(await store.get(derivative.storage_ref)), derivative.sha256);
        const signedHead = await storageFetch(
          await store.signDerivativeHead(derivative.storage_ref, 60),
          {
            method: 'HEAD',
          },
        );
        assert.equal(signedHead.status, 200);
        assert.equal(Number(signedHead.headers.get('content-length')), derivative.byte_size);
      }
    }
    const derivativeId = version.variants[0].derivatives[0].id;
    const preview = await admin('/derivatives/' + derivativeId + '/preview', 'admin', {});
    assert.equal((await storageFetch(preview.url)).status, 200);
    const cors = await storageFetch(preview.url, {
      headers: { Origin: env.ARTWORK_STORAGE_CORS_ORIGIN },
    });
    assert.equal(cors.headers.get('access-control-allow-origin'), env.ARTWORK_STORAGE_CORS_ORIGIN);
    await browserProbe(
      env.ARTWORK_STORAGE_CORS_ADDITIONAL_ORIGINS,
      api,
      tokens.admin,
      derivativeId,
      dir,
    );
    const create = () =>
      admin(
        '/assignments',
        'owner',
        {
          assetId: ingested.assetId,
          versionId: ingested.versionId,
          target: { type: 'global', id: 'global.scene.default' },
        },
        201,
      );
    const assignment = await create();
    await admin(
      '/assignments/' + assignment.id + '/publish',
      'owner',
      { expectedCurrentId: null },
      422,
    );
    await admin('/versions/' + ingested.versionId + '/approve', 'admin', {}, 403);
    const approved = await admin('/versions/' + ingested.versionId + '/approve', 'owner', {});
    const published = await admin('/assignments/' + assignment.id + '/publish', 'owner', {
      expectedCurrentId: null,
    });
    assert.ok(BigInt(published.revision) > BigInt(approved.revision));
    for (const theme of ['day', 'night']) {
      const art = (await resolve(theme)).artwork;
      assert.equal(art.scene.source, 'global_default');
      assert.equal(art.scene.variant, theme);
      assert.equal(art.scene.derivatives.length, 3);
      for (const d of art.scene.derivatives) {
        const response = await storageFetch(d.url);
        assert.equal(response.status, 200);
        assert.equal(hash(Buffer.from(await response.arrayBuffer())), d.sha256);
      }
      assert.equal(JSON.stringify(art).includes('/masters/'), false);
    }
    // Optional read-only network proof on a simulator explicitly owned by the caller.
    const udid = process.env.BP_ARTWORK_IOS_UDID;
    if (udid) {
      assert.match(udid, /^[A-F0-9]{8}(?:-[A-F0-9]{4}){3}-[A-F0-9]{12}$/i);
      for (const theme of ['day', 'night']) {
        const derivative = (await resolve(theme)).artwork.scene.derivatives[0];
        const url = new URL(derivative.url);
        assert.equal(url.origin, env.ARTWORK_STORAGE_SIGNING_ENDPOINT);
        const result = spawnSync(
          'xcrun',
          [
            'simctl',
            'spawn',
            udid,
            '/usr/bin/curl',
            '--fail',
            '--silent',
            '--show-error',
            '--max-time',
            '10',
            derivative.url,
          ],
          { maxBuffer: 16 * 1024 * 1024, timeout: 15000 },
        );
        assert.equal(result.status, 0, 'Simulator signed download');
        assert.equal(hash(result.stdout), derivative.sha256, 'Simulator derivative hash');
        console.log('PASS: owned simulator ' + theme + ' signed URL and SHA-256.');
      }
    }
    const derivative = raw.variants[0].derivatives[0];
    const expired = await store.signDerivative(derivative.storage_ref, 1);
    await delay(2500);
    assert.equal((await storageFetch(expired)).status, 403);
    const fresh = (await resolve(raw.variants[0].variant)).artwork.scene.derivatives[0].url;
    assert.equal((await storageFetch(fresh)).status, 200);
    await admin('/assignments/' + assignment.id + '/withdraw', 'owner', {});
    assert.equal((await resolve('day')).artwork.scene.source, 'bundled_fallback');
    await admin('/assignments/' + assignment.id + '/rollback', 'owner', {
      expectedCurrentId: null,
    });
    await admin(
      '/assignments/' + assignment.id + '/publish',
      'admin',
      { expectedCurrentId: null },
      403,
    );
    await admin('/assignments/' + assignment.id, 'admin');
    const history = await admin('/assignments/' + assignment.id, 'owner');
    assert.ok(history.events.length >= 3);
    // Competing publications must honor the expected-current guard.
    const a = await create(),
      b = await create();
    const race = await Promise.all(
      [a, b].map(async x => {
        const r = await fetch(api + '/admin/artwork/assignments/' + x.id + '/publish', {
          method: 'POST',
          headers: {
            'Authorization': 'Bearer ' + tokens.owner,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ expectedCurrentId: assignment.id }),
        });
        return r.status;
      }),
    );
    assert.deepEqual(race.sort(), [200, 409]);
    const retired = await admin('/versions/' + ingested.versionId + '/retire', 'owner', {});
    assert.ok(BigInt(retired.revision) > BigInt(published.revision));
    // Existing published pins remain readable while a version is retired.
    assert.equal((await resolve('day')).artwork.scene.source, 'global_default');
    const restored = await admin('/versions/' + ingested.versionId + '/restore', 'owner', {});
    assert.ok(BigInt(restored.revision) > BigInt(retired.revision));
    const versionCount = await db.artwork_versions.count();
    const derivativeCount = await db.artwork_derivatives.count();
    // Restart only the owned store, then simulate an outage and recovery.
    compose('restart', 'artwork-storage');
    compose('up', '-d', '--no-recreate', '--wait', '--wait-timeout', '120', 'artwork-storage');
    assert.equal(
      (await storageFetch((await resolve('night')).artwork.scene.derivatives[0].url)).status,
      200,
    );
    compose('stop', 'artwork-storage');
    try {
      await admin('/derivatives/' + derivativeId + '/preview', 'admin', {}, 503);
      await admin('/ingest', 'owner', { policyId: policy.id, submissions }, 503);
      assert.equal(await db.artwork_versions.count(), versionCount);
      assert.equal(await db.artwork_derivatives.count(), derivativeCount);
      assert.deepEqual(await progress(), before);
    } finally {
      compose('up', '-d', '--no-recreate', '--wait', '--wait-timeout', '120', 'artwork-storage');
    }
    assert.equal(
      (await storageFetch((await resolve('day')).artwork.scene.derivatives[0].url)).status,
      200,
    );
    assert.deepEqual(await progress(), before);
    console.log(
      'PASS: emulator identities, role permissions, policy, ingest/hash/metadata, browser CORS preview,',
    );
    console.log(
      '      draft isolation, Day/Night delivery, expiry/refresh, lifecycle, publication race,',
    );
    console.log('      owned storage restart/outage recovery and unchanged earned progress.');
  } finally {
    await db.$disconnect();
  }
};
