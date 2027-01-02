const assert = require('node:assert/strict');

async function main() {
  const [server, admin] = process.argv.slice(2);
  async function get(base, path, token, status = 200) {
    const response = await fetch(base + path, {
      headers: token ? { authorization: `Bearer ${token}` } : {},
      signal: AbortSignal.timeout(10000),
    });
    assert.equal(response.status, status, `${path}: unexpected status`);
    return response.json();
  }
  const owner = 'rehearsal-owner';
  const granted = 'rehearsal-admin';
  const stranger = 'rehearsal-stranger';
  assert.deepEqual(await get(server, '/health'), { ok: true, db: 'ok' });
  await get(server, '/api/userbadges/9101', stranger, 403);
  const badges = await get(server, '/api/userbadges/9101', owner);
  assert.equal(badges[0].earned, true);
  assert.equal(badges[0].collection.id, 9101);
  const notifications = await get(server, '/api/notifications', owner);
  assert.equal(notifications[0].type, 'FOLLOW_REQUEST');
  await get(server, '/api/userbadges/9101', undefined, 401);
  await get(admin, '/admin-api/v1/health');
  const basic = await get(admin, '/admin-api/v1/users/9101', granted);
  assert.equal(basic.sensitive_access, false);
  for (const key of ['uid', 'email', 'age', 'counts', 'notification_token']) {
    assert.equal(key in basic, false, `Unexpected ${key} in admin projection`);
  }
  const detail = await get(admin, '/admin-api/v1/users/9101', owner);
  assert.equal(detail.sensitive_access, true);
  assert.equal(detail.uid, owner);
  const history = await get(admin, '/admin-api/v1/users/9101/badges', owner);
  assert.equal(history.results[0].earned, true);
  const events = await get(admin, '/admin-api/v1/users/9101/notifications', owner);
  assert.equal(events.results[0].type, 'FOLLOW_REQUEST');
  await get(admin, '/admin-api/v1/users/9101/badges', granted, 403);
  await get(admin, '/admin-api/v1/users/9101', stranger, 403);
  await get(admin, '/admin-api/v1/users/9101', undefined, 401);
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
