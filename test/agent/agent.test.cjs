'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { syntheticExport, seal } = require('./synthetic-export.cjs');
const cli = path.resolve(__dirname, '../../scripts/agent/bp-agent.cjs');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-agent-test-'));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
const save = (name, value) => {
  const file = path.join(dir, name);
  fs.writeFileSync(file, JSON.stringify(value));
  return file;
};
const snapshot = syntheticExport();
const file = save('snapshot.json', snapshot);
const select = row => ({ batch_id: row.batch_id, candidate_key: row.candidate_key, source: row.source,
  source_record_id: row.source_record_id, payload_sha256: row.payload_sha256 });
const candidate = save('candidate.json', select(snapshot.candidates[0]));
function run(args, expected = 0) {
  const result = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', timeout: 30000 });
  assert.equal(result.status, expected, result.stderr || result.stdout);
  assert.equal(result.stderr, '');
  return JSON.parse(result.stdout);
}
const verify = f => ['snapshot','verify','--snapshot',f];
const page = (f, ...args) => ['catalog','page','--snapshot',f,'--kind','beer', ...args];
const match = (f, c, ...args) => ['catalog','match','--snapshot',f,'--candidate',c,'--batch-ids','1', ...args];
const explain = (f, theme) => ['artwork','explain','--snapshot',f,'--type','beer','--id','1','--theme',theme];

test('synthetic export → verify → page → match → explain is deterministic', () => {
  for (const args of [verify(file), page(file, '--limit','1'), match(file,candidate),
    explain(file,'day'), explain(file,'night')]) {
    const first = run(args);
    assert.deepEqual(first, run(args));
    assert.equal(first.snapshot_digest, snapshot.sha256);
    assert.match(first.run_id, /^[a-f0-9]{64}$/);
    assert.equal(first.tool_version, 'ag1d-1.0.0');
  }
  const matched = run(match(file,candidate)).result;
  assert.equal(matched.action, 'hold'); // uncorroborated producer and missing identity evidence
  assert.ok(matched.possible_beer_ids.includes(1));
  assert.equal(matched.exhaustive, false);
  assert.deepEqual(matched.scope.batch_ids, [1]);
});

test('keyset pages include archived records and reject altered, cross-kind and cross-snapshot cursors', () => {
  const first = run(page(file, '--limit','1')).result;
  assert.equal(first.results[0].gtin, '0012345678905');
  const second = run(page(file, '--limit','1','--cursor',first.next_cursor)).result;
  assert.equal(second.results[0].id, 2);
  assert.equal(second.results[0].archived, true);
  assert.equal(second.next_cursor, null);
  assert.equal(run(page(file,'--cursor',first.next_cursor + 'x'),1).error.code,'invalid_request');
  assert.equal(run(['catalog','page','--snapshot',file,'--kind','style','--cursor',first.next_cursor],1).error.code,'invalid_request');
  const changed = structuredClone(snapshot); changed.beers[0].name = 'Changed';
  const other = save('other.json', seal(changed));
  assert.equal(run(page(other,'--cursor',first.next_cursor),1).error.code,'invalid_request');
  for (const limit of ['0','101','-1','1.5']) run(page(file,'--limit',limit),1);
});

test('tampering, unsupported versions, missing sections and incomplete relationships fail closed', () => {
  const bad = structuredClone(snapshot); bad.beers[0].name = 'Altered';
  assert.equal(run(verify(save('tampered.json',bad)),1).error.code,'snapshot_mismatch');
  for (const mutate of [
    s => { s.version = 'agent-catalog-snapshot/2'; },
    s => { delete s.styles; },
    s => { delete s.beers[0].cat_id; },
    s => { s.beers[0].style_id = 999; },
    s => { s.artwork[0].placement.foreground_preference.height_fraction = 2; },
    s => { s.beers[0].private_user_id = 33; },
    s => { s.artwork[0].version.variants[0].storage_ref = 'private'; }
  ]) {
    const altered = structuredClone(snapshot); mutate(altered);
    run(verify(save('invalid.json',seal(altered))),1);
  }
  assert.equal(run([...verify(file),'--snapshot-id','a'.repeat(64)],1).error.code,'snapshot_mismatch');
  const noArt = structuredClone(snapshot);
  noArt.scope.artwork = false; noArt.artwork = null; noArt.artwork_policy_version = null;
  const noArtFile = save('catalog-only.json',seal(noArt));
  run(verify(noArtFile));
  assert.equal(run(explain(noArtFile,'day'),1).error.code,'incomplete_snapshot');
});

test('A2 uses stored category, scene preferences and independent glassware overrides', () => {
  for (const theme of ['day','night']) {
    const result = run(explain(file,theme)).result;
    assert.equal(result.roles.scene.source,'category_default'); // stored category 2, style parent 1
    assert.equal(result.roles.glassware.source,'style_default');
    assert.equal(result.roles.glassware.variant,'transparent');
    const detail = result.composition.surfaces.find(s => s.id === 'beer_detail').foreground;
    assert.equal(detail.placement.foreground_anchor,'bottom_left');
    assert.equal(detail.placement.foreground_scale,1.2);
    assert.equal(detail.box.inset_x_fraction,0.08);
    assert.equal(detail.box.height_fraction,0.55);
    assert.deepEqual(detail.placement_source,{ anchor:'glassware', height:'glassware', insets:'scene' });
    assert.equal(result.roles.scene.degraded, theme === 'night');
  }
  const changed = structuredClone(snapshot);
  changed.artwork[1].placement = { foreground_scale: 1.1 };
  const result = run(explain(save('partial.json',seal(changed)),'day')).result;
  const detail = result.composition.surfaces[1].foreground;
  assert.equal(detail.placement.foreground_anchor,'bottom_right');
  assert.deepEqual(detail.placement_source,{ anchor:'scene', height:'glassware', insets:'scene' });
});

test('archived rivals, alias conflicts and incomplete selected scopes remain held', () => {
  const archived = run(match(file,save('archived.json',select(snapshot.candidates[1])))).result;
  assert.ok(archived.possible_beer_ids.includes(2));
  assert.ok(archived.reasons.includes('archived_match'));
  const changed = structuredClone(snapshot);
  changed.breweries.push({ id:2,name:'Other Brewing',city:'Other',state:'',country:'US',archived_at:null });
  changed.identity_evidence = { producer_evidence:[], source_mappings:[],
    reviewed_aliases: [1,2].map(producer_id => ({ name:'Fixture Brewing', producer_id,
      source:'fixture', evidence_ref:'fixture-ref', reviewed:true })),
    coverage: { reviewed_aliases:{status:'complete',scope:'reviewed_registry'},
      source_mappings:{status:'complete',scope:'imported_history_only'} } };
  changed.batches[0].record_count = 3;
  const changedFile = save('conflict.json',seal(changed));
  const result = run(match(changedFile,candidate)).result;
  assert.equal(result.action,'hold');
  assert.ok(result.reasons.includes('producer_homonym'));
  assert.ok(result.reasons.includes('incomplete_staged_scope'));
  assert.equal(result.exhaustive,false);
  assert.equal(run(['catalog','match','--snapshot',file,'--candidate',candidate,'--batch-ids','2'],1).error.code,'invalid_request');
});

test('denied writes, unknown fields, unsafe files and sensitive values never appear in reports', () => {
  assert.equal(run(['artwork','publish','--snapshot',file],1).error.code,'access_denied');
  run([...verify(file),'--out','/tmp/never-written'],1);
  run(verify('https://example.invalid/snapshot'),1);
  const bad = save('bad-selector.json',{ ...select(snapshot.candidates[0]), token:'secret-value' });
  const rejected = run(match(file,bad),1);
  assert.ok(!JSON.stringify(rejected).includes('secret-value'));
  const changed = structuredClone(snapshot);
  changed.beers[0].name = 'https://example.invalid/image?X-Amz-Signature=private';
  changed.candidates[0].description = 'private-user@example.invalid';
  const privateFile = save('private.json',seal(changed));
  const output = [run(page(privateFile)),run(match(privateFile,candidate)),run(explain(privateFile,'day'))];
  assert.equal(output[0].result.results[0].name,null);
  assert.doesNotMatch(JSON.stringify(output), /https?:|X-Amz|private-user|Signature|storage_ref/);
  const link = path.join(dir,'link.json'); fs.symlinkSync(file,link);
  run(verify(link),1);
  const duplicate = path.join(dir,'duplicate.json');
  fs.writeFileSync(duplicate,'{"version":"bad","version":"agent-catalog-snapshot/1"}');
  run(verify(duplicate),1);
});

test('consumer works with network calls disabled', () => {
  const guard = path.join(dir,'no-network.cjs');
  fs.writeFileSync(guard, "for (const m of ['node:net','node:http','node:https','node:dns','node:tls']) { const x=require(m); for (const k of ['connect','request','get','lookup','createConnection']) if (typeof x[k]==='function') x[k]=()=>{throw Error('network denied')}; }");
  for (const args of [verify(file),page(file),match(file,candidate),explain(file,'day')]) {
    const r = spawnSync(process.execPath,['--require',guard,cli,...args],{encoding:'utf8',timeout:30000});
    assert.equal(r.status,0,r.stderr || r.stdout);
  }
});

test('complete selected-batch evidence permits advisory new and link without claiming global coverage', () => {
  const s = structuredClone(snapshot);
  s.candidates[1].name = 'Mountain Porter';
  s.candidates[0].name = 'Zebra Stout';
  s.candidates[0].origin_bucket = 'us_produced';
  const row = s.candidates[0];
  s.identity_evidence = {
    producer_evidence: [{ candidate_id: row.id, source: row.source, source_record_id: row.source_record_id,
      payload_sha256: row.payload_sha256, verified: true,
      claims: [{ field:'producer_city', value:'Test City', provenance:'candidate_payload' },
        { field:'producer_country', value:'US', provenance:'candidate_payload' }],
      origin_evidence: [{ signal:'manufacturing', value:'US' }] }],
    reviewed_aliases: [], source_mappings: [],
    coverage: { source_mappings:{status:'complete',scope:'imported_history_only'},
      reviewed_aliases:{status:'unavailable',scope:'reviewed_registry'} }
  };
  const fresh = save('fresh.json',seal(s));
  const result = run(match(fresh,candidate)).result;
  assert.equal(result.action,'new');
  assert.equal(result.exhaustive,true);
  assert.equal(result.coverage.global_staging_complete,false);
  s.candidates[0].name = 'Harbor Pale';
  s.beers = s.beers.slice(0,1);
  s.styles[0].cat_id = 2;
  s.identity_evidence.source_mappings.push({ source:row.source, source_record_id:row.source_record_id,
    payload_sha256:row.payload_sha256, candidate_id:row.id, beer_id:1, provenance:'manifest_assignment' });
  const linked = run(match(save('linked.json',seal(s)),candidate)).result;
  assert.equal(linked.action,'link', JSON.stringify(linked));
  assert.deepEqual(linked.possible_beer_ids,[1]);
});
