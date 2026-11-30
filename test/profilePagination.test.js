// Profile collection pagination (S9). Needs SPHIR_TEST_DB=sphir_test*; skipped otherwise.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Client } = require('pg');

const baseTestDb = process.env.SPHIR_TEST_DB;
const testDb = baseTestDb && `${baseTestDb}_profilepage`;
const PASSWORD = 'Password123!';
const LIMIT_ERROR = { error: 'limit must be an integer between 1 and 100' };
const OFFSET_ERROR = { error: 'offset must be a non-negative integer' };

test('profile pagination', { skip: !baseTestDb && 'SPHIR_TEST_DB not set' }, async (t) => {
  const admin = new Client({ connectionString: `postgres://localhost/${baseTestDb}` });
  await admin.connect();
  const { rows } = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [testDb]);
  if (rows.length === 0) await admin.query(`CREATE DATABASE ${testDb}`);
  await admin.end();

  assert.match(testDb, /^sphir_test\w*$/, 'database must be a scratch database named sphir_test*');
  process.env.DATABASE_URL = `postgres://localhost/${testDb}`;
  const { app, migrate, pool } = require('../server');
  const { rows: [{ db }] } = await pool.query('SELECT current_database() AS db');
  assert.equal(db, testDb, 'connected to the wrong database');

  await pool.query('DROP TABLE IF EXISTS follows, related_links, images, business_folders, businesses, folders, users CASCADE');
  await pool.query(fs.readFileSync(path.join(__dirname, '..', 'database', 'schema.sql'), 'utf8'));
  await migrate();

  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}/api/v1`;
  t.after(async () => { server.close(); await pool.end(); });

  const api = async (method, url, headers, body) => {
    const res = await fetch(`${base}${url}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };

  async function createUser(email, username) {
    const res = await api('POST', '/auth/sign_up', { 'Content-Type': 'application/json' },
      { email, password: PASSWORD, password_confirmation: PASSWORD, first_name: 'Test', last_name: 'User' });
    assert.equal(res.status, 201);
    const headers = { Authorization: `Bearer ${res.body.token}`, uid: res.body.uid, 'Content-Type': 'application/json' };
    assert.equal((await api('PUT', '/users/me/username', headers, { username })).status, 200);
    return headers;
  }

  const owner = await createUser('page-owner@example.test', 'pageowner');
  const viewer = await createUser('page-viewer@example.test', 'pageviewer');

  // 55 public collections plus one connections collection the stranger viewer cannot see.
  const created = [];
  for (let i = 1; i <= 55; i += 1) {
    const res = await api('POST', '/folders', owner, { name: `Col ${i}`, description: '', privacy: 'public' });
    assert.equal(res.status, 201);
    created.push(res.body.id);
  }
  assert.equal((await api('POST', '/folders', owner, { name: 'Hidden', description: '', privacy: 'connections' })).status, 201);

  const profile = (query = '') => api('GET', `/users/pageowner/profile${query}`, viewer);

  await t.test('S9: default page is 50 collections with next_offset 50, then the rest with null', async () => {
    const first = await profile();
    assert.equal(first.status, 200);
    assert.equal(first.body.username, 'pageowner');
    assert.equal(first.body.follow_status, 'none');
    assert.equal(first.body.collections.length, 50);
    assert.equal(first.body.next_offset, 50);

    const second = await profile('?offset=50');
    assert.equal(second.status, 200);
    assert.equal(second.body.next_offset, null);

    // Default profile owns a default collection too; the visible ones keep the existing order.
    const all = [...first.body.collections, ...second.body.collections].map((c) => c.id);
    assert.equal(new Set(all).size, all.length, 'no collection repeats across pages');
    for (const id of created) assert.ok(all.includes(id), `collection ${id} is on some page`);
    assert.ok(!all.some((id) => id > created[created.length - 1]), 'connections collection stays hidden');
  });

  await t.test('S9: explicit limit and offset return that slice', async () => {
    const full = await profile('?limit=100');
    assert.equal(full.status, 200);
    assert.equal(full.body.next_offset, null);
    const page = await profile('?limit=10&offset=20');
    assert.equal(page.status, 200);
    assert.deepEqual(page.body.collections, full.body.collections.slice(20, 30));
    assert.equal(page.body.next_offset, 30);
    const past = await profile(`?offset=${full.body.collections.length}`);
    assert.deepEqual(past.body.collections, []);
    assert.equal(past.body.next_offset, null);
  });

  await t.test('S9: invalid limit or offset returns 422 with the exact message', async () => {
    for (const q of ['?limit=0', '?limit=101', '?limit=abc', '?limit=1.5', '?limit=']) {
      const res = await profile(q);
      assert.equal(res.status, 422, q);
      assert.deepEqual(res.body, LIMIT_ERROR, q);
    }
    for (const q of ['?offset=-1', '?offset=abc', '?offset=2.5', '?offset=']) {
      const res = await profile(q);
      assert.equal(res.status, 422, q);
      assert.deepEqual(res.body, OFFSET_ERROR, q);
    }
  });
});
