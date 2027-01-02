const assert = require('node:assert/strict');

async function main() {
  const [server, admin, serverVersion, adminVersion, imageId] = process.argv.slice(2);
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
  const friend = 'rehearsal-friend';
  assert.deepEqual(await get(server, '/health'), { ok: true, db: 'ok' });
  await get(server, '/api/userbadges/9101', stranger, 403);
  const followed = await get(server, '/api/userbadges/9101', friend);
  assert.equal(followed[0].earned, true);
  const badges = await get(server, '/api/userbadges/9101', owner);
  assert.equal(badges[0].earned, true);
  assert.equal(badges[0].collection.id, 9101);
  if (serverVersion === 'current') assert.equal(badges[0].collection.artwork.stamp.source, 'bundled_fallback');
  const notifications = await get(server, '/api/notifications', owner);
  assert.equal(notifications[0].type, 'FOLLOW_REQUEST');
  await get(server, '/api/userbadges/9101', undefined, 401);
  await get(admin, '/admin-api/v1/health');
  const basic = await get(admin, '/admin-api/v1/users/9101', granted);
  if (adminVersion === 'current') {
    assert.equal(basic.sensitive_access, false);
    for (const key of ['uid', 'email', 'age', 'counts', 'notification_token']) {
      assert.equal(key in basic, false, `Unexpected ${key} in admin projection`);
    }
  } else {
    // Historical Admin exposes these fields to granted admins. Record the
    // limitation so this image cannot be treated as safe for that role.
    assert.equal(basic.email, 'owner@example.invalid');
    console.log('Prior Admin exposes sensitive fields to granted admins');
  }
  const detail = await get(admin, '/admin-api/v1/users/9101', owner);
  if (adminVersion === 'current') assert.equal(detail.sensitive_access, true);
  assert.equal(detail.uid, owner);
  const history = await get(admin, '/admin-api/v1/users/9101/badges', owner);
  assert.equal(history.results[0].earned, true);
  if (adminVersion === 'current') {
    const events = await get(admin, '/admin-api/v1/users/9101/notifications', owner);
    assert.equal(events.results[0].type, 'FOLLOW_REQUEST');
    await get(admin, '/admin-api/v1/users/9101/badges', granted, 403);
  } else {
    const response = await fetch(`${admin}/admin-api/v1/users/9101/notifications`, {
      headers: { authorization: `Bearer ${owner}` }, signal: AbortSignal.timeout(10000),
    });
    if (response.status === 200) {
      assert.equal((await response.json()).results[0].type, 'FOLLOW_REQUEST');
      console.log('Prior Admin decoded FOLLOW_REQUEST notifications');
    } else {
      assert.equal(response.status, 500);
      console.log('Prior Admin cannot decode FOLLOW_REQUEST notifications');
    }
  }
  await get(admin, '/admin-api/v1/users/9101', stranger, 403);
  await get(admin, '/admin-api/v1/users/9101', undefined, 401);
  const decision = await fetch(`${admin}/admin-api/v1/images/${imageId}/reject`, {
    method: 'POST', headers: { authorization: `Bearer ${owner}`, 'content-type': 'application/json' },
    body: '{}', signal: AbortSignal.timeout(10000),
  });
  assert.equal(decision.status, 200, 'Scoped image decision failed');
  assert.equal((await decision.json()).status, 'rejected');
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
