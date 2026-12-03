// Temporary clips (odd/tasks/clips.md S1, S2, S6).
// Run: SPHIR_TEST_DB=sphir_test npm test   (skipped when SPHIR_TEST_DB is unset)
// Uses its own database "<SPHIR_TEST_DB>_clips" (created on demand, name must start with "sphir_test").
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Client } = require('pg');

const baseTestDb = process.env.SPHIR_TEST_DB;
const testDb = baseTestDb && `${baseTestDb}_clips`;
const DAY_MS = 24 * 60 * 60 * 1000;

test('temporary clips', { skip: !baseTestDb && 'SPHIR_TEST_DB not set' }, async (t) => {
  assert.match(testDb, /^sphir_test\w*$/, 'database must be a scratch database named sphir_test*');
  const admin = new Client({ connectionString: `postgres://localhost/${baseTestDb}` });
  await admin.connect();
  try {
    const { rows } = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [testDb]);
    if (rows.length === 0) await admin.query(`CREATE DATABASE ${testDb}`);
  } finally {
    await admin.end();
  }

  const target = `postgres://localhost/${testDb}`;
  process.env.DATABASE_URL = target;
  const { app, migrate, pool } = require('../server');
  assert.equal(process.env.DATABASE_URL, target, 'DATABASE_URL changed after loading the server');

  await pool.query('DROP TABLE IF EXISTS related_links, follows, images, business_folders, businesses, folders, users CASCADE');
  await pool.query(fs.readFileSync(path.join(__dirname, '..', 'database', 'schema.sql'), 'utf8'));
  await migrate();

  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}/api/v1`;
  t.after(async () => { server.close(); await pool.end(); });

  const call = async (headers, method, url, body) => {
    const res = await fetch(`${base}${url}`, { method, headers, body: body && JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  async function signUp(email) {
    const res = await fetch(`${base}/auth/sign_up`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password: 'Passw0rd!x', password_confirmation: 'Passw0rd!x', first_name: 'QA', last_name: 'T' }),
    });
    const body = await res.json();
    return { Authorization: `Bearer ${body.token}`, uid: body.uid, 'Content-Type': 'application/json' };
  }
  const ids = (list) => list.map(c => c.id);
  const clips = async (h) => (await call(h, 'GET', '/clips')).body;
  const cards = async (h) => (await call(h, 'GET', '/users/get_businesses')).body;
  const unfiledOf = async (h) => (await call(h, 'GET', '/folders')).body.find(f => f.is_default);
  const newClip = async (h, title = 'A clip') => (await call(h, 'POST', '/businesses', { title, clip: true })).body;

  const owner = await signUp('clips-owner@example.test');
  const other = await signUp('clips-other@example.test');

  await t.test('S2 clip: true creates a clip in no collection that expires in 30 days', async () => {
    const before = Date.now();
    const res = await call(owner, 'POST', '/businesses', { title: 'Shared page', website: 'https://example.com/a', clip: true });
    assert.equal(res.status, 201);
    assert.equal(res.body.folder_id, null);
    assert.deepEqual(res.body.folder_ids, []);
    const expires = new Date(res.body.clip_expires_at).getTime();
    assert.ok(expires >= before + 30 * DAY_MS - 60_000 && expires <= Date.now() + 30 * DAY_MS + 60_000,
      `clip_expires_at ${res.body.clip_expires_at} is not 30 days out`);
  });

  await t.test('a clip with a collection is rejected and nothing is created', async () => {
    const unfiled = await unfiledOf(owner);
    const before = (await clips(owner)).length + (await cards(owner)).length;
    const res = await call(owner, 'POST', '/businesses', { title: 'Bad', clip: true, folder_id: unfiled.id });
    assert.equal(res.status, 422);
    assert.deepEqual(res.body, { error: 'A clip cannot be in a collection' });
    assert.equal((await clips(owner)).length + (await cards(owner)).length, before);
  });

  await t.test('S1 clips are listed only in GET /clips, never with True Cards', async () => {
    const clip = await newClip(owner, 'Only a clip');
    const card = (await call(owner, 'POST', '/businesses', { title: 'True card' })).body;
    assert.ok(card.folder_id, 'a normal card still lands in Unfiled Cards');
    assert.equal(card.clip_expires_at, null);
    assert.ok(ids(await clips(owner)).includes(clip.id));
    assert.ok(!ids(await clips(owner)).includes(card.id));
    assert.ok(!ids(await cards(owner)).includes(clip.id));
    assert.ok(ids(await cards(owner)).includes(card.id));
    assert.ok(!ids(await clips(other)).includes(clip.id), 'another user never sees my clips');
  });

  await t.test('S1 migrate() never moves a clip into Unfiled Cards', async () => {
    const clip = await newClip(owner, 'Survives migrate');
    await migrate();
    const { rows: [row] } = await pool.query('SELECT folder_id, clip_expires_at FROM businesses WHERE id = $1', [clip.id]);
    assert.equal(row.folder_id, null);
    assert.ok(row.clip_expires_at);
  });

  await t.test('S1 a clip cannot be shared publicly', async () => {
    const clip = await newClip(owner, 'Not shareable');
    const res = await call(owner, 'POST', '/share', { kind: 'card', id: clip.id, make_public: true });
    assert.equal(res.status, 422);
    assert.deepEqual(res.body, { error: 'Save the clip to a collection before sharing it' });
    const { rows: [row] } = await pool.query('SELECT share_token, is_private FROM businesses WHERE id = $1', [clip.id]);
    assert.equal(row.share_token, null);
    assert.equal(row.is_private, true);
  });

  await t.test('S1 a clip cannot be a related card on either side', async () => {
    const clip = await newClip(owner, 'Not related');
    const card = (await call(owner, 'POST', '/businesses', { title: 'Related target' })).body;
    for (const body of [
      { card_id: clip.id, target_kind: 'card', target_id: card.id },
      { card_id: card.id, target_kind: 'card', target_id: clip.id },
    ]) {
      const res = await call(owner, 'POST', '/related', body);
      assert.equal(res.status, 422);
      assert.deepEqual(res.body, { error: 'Save the clip to a collection before relating it' });
    }
    const { rows } = await pool.query('SELECT 1 FROM related_links WHERE card_id = $1 OR target_id = $1', [clip.id]);
    assert.equal(rows.length, 0);
  });

  await t.test('S6 saving a clip to collections makes it a True Card', async () => {
    const clip = await newClip(owner, 'Promote via folders');
    const unfiled = await unfiledOf(owner);
    const res = await call(owner, 'PUT', `/businesses/${clip.id}/folders`, { folder_ids: [unfiled.id] });
    assert.equal(res.status, 200);
    assert.equal(res.body.id, clip.id);
    assert.equal(res.body.clip_expires_at, null);
    assert.deepEqual(res.body.folder_ids, [unfiled.id]);
    assert.ok(!ids(await clips(owner)).includes(clip.id));
    assert.ok(ids(await cards(owner)).includes(clip.id));
  });

  await t.test('S6 setting folder_id on a clip makes it a True Card', async () => {
    const clip = await newClip(owner, 'Promote via update');
    const folder = (await call(owner, 'POST', '/folders', { name: 'Reading' })).body;
    const res = await call(owner, 'PUT', `/businesses/${clip.id}`, { folder_id: folder.id });
    assert.equal(res.status, 200);
    assert.equal(res.body.clip_expires_at, null);
    assert.equal(res.body.folder_id, folder.id);
    assert.ok(!ids(await clips(owner)).includes(clip.id));
  });

  await t.test('editing a clip without a collection keeps it a clip', async () => {
    const clip = await newClip(owner, 'Edit me');
    const res = await call(owner, 'PUT', `/businesses/${clip.id}`, { title: 'Edited clip' });
    assert.equal(res.status, 200);
    assert.equal(res.body.clip_expires_at, clip.clip_expires_at);
    assert.ok(ids(await clips(owner)).includes(clip.id));
  });

  await t.test('S2 expired clips are deleted; live clips and True Cards stay', async () => {
    const expired = await newClip(owner, 'Expired');
    const live = await newClip(owner, 'Live');
    const card = (await call(owner, 'POST', '/businesses', { title: 'Old true card' })).body;
    await pool.query("UPDATE businesses SET clip_expires_at = now() - interval '1 second' WHERE id = $1", [expired.id]);
    await pool.query("UPDATE businesses SET created_at = now() - interval '90 days' WHERE id = $1", [card.id]);
    const list = ids(await clips(owner));
    assert.ok(!list.includes(expired.id));
    assert.ok(list.includes(live.id));
    const { rows } = await pool.query('SELECT id FROM businesses WHERE id = ANY($1::int[])', [[expired.id, live.id, card.id]]);
    assert.deepEqual(rows.map(r => r.id).sort((a, b) => a - b), [live.id, card.id].sort((a, b) => a - b));
  });

  await t.test('deleting a clip works like deleting a card', async () => {
    const clip = await newClip(owner, 'Delete now');
    const res = await call(owner, 'DELETE', `/businesses/${clip.id}`);
    assert.equal(res.status, 200);
    assert.ok(!ids(await clips(owner)).includes(clip.id));
  });

  await t.test('GET /clips needs a signed-in user', async () => {
    const res = await fetch(`${base}/clips`);
    assert.equal(res.status, 401);
  });
});
