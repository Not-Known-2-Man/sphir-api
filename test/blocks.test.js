// S2: Block a user. Needs SPHIR_TEST_DB=sphir_test*; skipped otherwise.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Client } = require('pg');

const baseTestDb = process.env.SPHIR_TEST_DB;
const testDb = baseTestDb && `${baseTestDb}_blocks`;
const PASSWORD = 'Password123!';

test('blocks (S2)', { skip: !baseTestDb && 'SPHIR_TEST_DB not set' }, async (t) => {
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

  await pool.query('DROP TABLE IF EXISTS reports, blocks, follows, related_links, images, business_folders, businesses, folders, users CASCADE');
  await pool.query(fs.readFileSync(path.join(__dirname, '..', 'database', 'schema.sql'), 'utf8'));
  await migrate();
  await migrate(); // idempotent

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

  async function createUser(email, username, first = 'Test', last = 'User') {
    const res = await api('POST', '/auth/sign_up', { 'Content-Type': 'application/json' }, {
      email, password: PASSWORD, password_confirmation: PASSWORD, first_name: first, last_name: last,
    });
    assert.equal(res.status, 201);
    const headers = {
      Authorization: `Bearer ${res.body.token}`,
      uid: res.body.uid,
      'Content-Type': 'application/json',
    };
    if (username) {
      const uRes = await api('PUT', '/users/me/username', headers, { username });
      assert.equal(uRes.status, 200);
    }
    return headers;
  }

  async function guestHeaders() {
    const res = await api('GET', '/auth/guest');
    assert.equal(res.status, 200);
    return { Authorization: `Bearer ${res.body.token}`, uid: res.body.uid, 'Content-Type': 'application/json' };
  }

  await t.test('POST/GET/DELETE /blocks validation, idempotency, guests, and ordering', async () => {
    const alice = await createUser('alice_b1@example.com', 'alice_b1', 'Alice', 'One');
    const bob = await createUser('bob_b1@example.com', 'bob_b1', 'Bob', 'One');
    const carol = await createUser('carol_b1@example.com', 'carol_b1', 'Carol', 'One');
    const guest = await guestHeaders();

    // Guests: 403 on writes, [] on list
    assert.equal((await api('POST', '/blocks', guest, { username: 'alice_b1' })).status, 403);
    assert.equal((await api('DELETE', '/blocks/alice_b1', guest)).status, 403);
    const guestList = await api('GET', '/blocks', guest);
    assert.equal(guestList.status, 200);
    assert.deepEqual(guestList.body, []);

    // 422 without username or for oneself
    assert.equal((await api('POST', '/blocks', alice, {})).status, 422);
    assert.equal((await api('POST', '/blocks', alice, { username: '   ' })).status, 422);
    assert.equal((await api('POST', '/blocks', alice, { username: 'alice_b1' })).status, 422);

    // 404 for unknown user
    assert.equal((await api('POST', '/blocks', alice, { username: 'nobody_here' })).status, 404);

    // 201 on first block, 200 when already blocked
    const r1 = await api('POST', '/blocks', alice, { username: '@Bob_B1' });
    assert.equal(r1.status, 201);
    assert.deepEqual(r1.body, { username: 'bob_b1', display_name: 'Bob One' });

    const r1Dup = await api('POST', '/blocks', alice, { username: 'bob_b1' });
    assert.equal(r1Dup.status, 200);
    assert.deepEqual(r1Dup.body, { username: 'bob_b1', display_name: 'Bob One' });

    const r2 = await api('POST', '/blocks', alice, { username: 'carol_b1' });
    assert.equal(r2.status, 201);

    // GET /blocks returns newest first
    const list = await api('GET', '/blocks', alice);
    assert.equal(list.status, 200);
    assert.deepEqual(list.body.map(u => u.username), ['carol_b1', 'bob_b1']);

    // DELETE /blocks/:username -> 204, also when no block exists
    assert.equal((await api('DELETE', '/blocks/bob_b1', alice)).status, 204);
    assert.equal((await api('DELETE', '/blocks/bob_b1', alice)).status, 204);
    assert.equal((await api('DELETE', '/blocks/unknown_user', alice)).status, 204);

    const afterDelete = await api('GET', '/blocks', alice);
    assert.deepEqual(afterDelete.body.map(u => u.username), ['carol_b1']);
  });

  await t.test('blocking removes follows in both directions and hides users in both directions', async () => {
    const a = await createUser('a_b2@example.com', 'a_b2', 'User', 'A');
    const b = await createUser('b_b2@example.com', 'b_b2', 'User', 'B');

    // Create a public collection for B so we can test profile & collection visibility
    const colRes = await api('POST', '/folders', b, { name: 'B Public', description: '', privacy: 'public' });
    assert.equal(colRes.status, 201);

    // A follows B (approved), B sends follow request to A (pending)
    assert.equal((await api('POST', '/follows', a, { username: 'b_b2' })).status, 201);
    assert.equal((await api('POST', '/follows/requests/a_b2/approve', b)).status, 200);
    assert.equal((await api('POST', '/follows', b, { username: 'a_b2' })).status, 201);

    // A blocks B
    assert.equal((await api('POST', '/blocks', a, { username: 'b_b2' })).status, 201);

    // Follow rows deleted in both directions in DB
    const { rows: followRows } = await pool.query(
      `SELECT 1 FROM follows f
       JOIN users u1 ON u1.id = f.follower_id
       JOIN users u2 ON u2.id = f.followed_id
       WHERE (u1.username = 'a_b2' AND u2.username = 'b_b2')
          OR (u1.username = 'b_b2' AND u2.username = 'a_b2')`
    );
    assert.equal(followRows.length, 0);

    // Neither finds the other in search, follow requests, followers, following
    assert.deepEqual((await api('GET', '/users/search?q=b_b2', a)).body, []);
    assert.deepEqual((await api('GET', '/users/search?q=a_b2', b)).body, []);
    assert.deepEqual((await api('GET', '/follows/requests', a)).body, []);
    assert.deepEqual((await api('GET', '/followers', b)).body, []);
    assert.deepEqual((await api('GET', '/following', a)).body, []);
    assert.deepEqual((await api('GET', '/following', b)).body, []);

    // Profile and collection answer 404 in both directions
    assert.equal((await api('GET', '/users/b_b2/profile', a)).status, 404);
    assert.equal((await api('GET', '/users/a_b2/profile', b)).status, 404);
    assert.equal((await api('GET', `/users/b_b2/collections/${colRes.body.id}`, a)).status, 404);

    // Following answers 404 in both directions
    assert.equal((await api('POST', '/follows', a, { username: 'b_b2' })).status, 404);
    assert.equal((await api('POST', '/follows', b, { username: 'a_b2' })).status, 404);

    // Unblocking restores nothing
    assert.equal((await api('DELETE', '/blocks/b_b2', a)).status, 204);
    assert.deepEqual((await api('GET', '/following', a)).body, []);
    assert.deepEqual((await api('GET', '/followers', b)).body, []);
    assert.equal((await api('GET', '/users/b_b2/profile', a)).body.follow_status, 'none');
  });

  await t.test('a follow in progress does not survive a block', async () => {
    const a = await createUser('race_a@example.com', 'race_a');
    await createUser('race_b@example.com', 'race_b');
    const { rows: [{ id: aId }] } = await pool.query("SELECT id FROM users WHERE username = 'race_a'");
    const { rows: [{ id: bId }] } = await pool.query("SELECT id FROM users WHERE username = 'race_b'");

    // The same statements as POST /follows, stopped before its COMMIT.
    const follow = await pool.connect();
    try {
      await follow.query('BEGIN');
      await follow.query('SELECT id FROM users WHERE id = ANY($1::int[]) ORDER BY id FOR KEY SHARE', [[aId, bId]]);
      await follow.query("INSERT INTO follows (follower_id, followed_id, status) VALUES ($1, $2, 'pending')", [bId, aId]);
      const block = api('POST', '/blocks', a, { username: 'race_b' });
      await new Promise(resolve => setTimeout(resolve, 200));
      await follow.query('COMMIT');
      assert.equal((await block).status, 201);
    } finally {
      follow.release();
    }
    const { rows } = await pool.query('SELECT 1 FROM follows WHERE follower_id = $1 AND followed_id = $2', [bId, aId]);
    assert.equal(rows.length, 0);
  });

  await t.test('a block hides the other user from "Already on Sphir" in both directions', async () => {
    const a = await createUser('saved_a@example.com', 'saved_a');
    const b = await createUser('saved_b@example.com', 'saved_b');
    const c = await createUser('saved_c@example.com', 'saved_c');
    const website = 'https://example.com/saved-by-a';
    const col = (await api('POST', '/folders', a, { name: 'Open', description: '', privacy: 'public' })).body;
    assert.equal((await api('POST', '/businesses', a, {
      title: 'Title by A', description: 'Text by A', website, folder_id: col.id, is_private: false,
    })).status, 201);
    const seenBy = async (headers) => {
      const res = await api('POST', '/preview', headers, { url: website, html: '<title>Page</title>', ai: false });
      assert.equal(res.status, 200);
      return res.body.already_on_sphir;
    };

    assert.equal((await seenBy(b)).title, 'Title by A');
    assert.equal((await api('POST', '/blocks', a, { username: 'saved_b' })).status, 201);
    assert.equal(await seenBy(b), null, 'the blocked user');
    assert.equal((await seenBy(c)).count, 1, 'anyone else');
    assert.equal((await api('DELETE', '/blocks/saved_b', a)).status, 204);
    assert.equal((await api('POST', '/blocks', b, { username: 'saved_a' })).status, 201);
    assert.equal(await seenBy(b), null, 'the blocker');
    assert.equal((await seenBy(a)).title, 'Title by A', 'their own card');
  });

  await t.test('someone who blocked the caller answers like an unknown user', async () => {
    const a = await createUser('hides_a@example.com', 'hides_a');
    const b = await createUser('hides_b@example.com', 'hides_b');
    assert.equal((await api('POST', '/blocks', a, { username: 'hides_b' })).status, 201);

    const unknown = await api('POST', '/blocks', b, { username: 'nobody_here' });
    assert.deepEqual(await api('POST', '/blocks', b, { username: 'hides_a' }), unknown);
    assert.deepEqual((await api('GET', '/blocks', b)).body, []);
    assert.equal((await api('POST', '/blocks', a, { username: 'hides_b' })).status, 200, 'blocking again');
  });

  await t.test('deleting an account removes its blocks', async () => {
    const u1 = await createUser('del1@example.com', 'del_u1');
    const u2 = await createUser('del2@example.com', 'del_u2');
    await createUser('del3@example.com', 'del_u3');
    const remaining = async () => (await pool.query(
      `SELECT count(*)::int AS n FROM blocks b
       JOIN users u ON u.id IN (b.blocker_id, b.blocked_id) WHERE u.username IN ('del_u2', 'del_u3')`
    )).rows[0].n;
    // u1 is on both sides: blocked by u2, and blocking u3.
    assert.equal((await api('POST', '/blocks', u2, { username: 'del_u1' })).status, 201);
    assert.equal((await api('POST', '/blocks', u1, { username: 'del_u3' })).status, 201);
    assert.equal(await remaining(), 2);

    assert.equal((await api('DELETE', '/auth', u1, { password: PASSWORD })).status, 200);
    assert.deepEqual((await api('GET', '/blocks', u2)).body, []);
    assert.equal(await remaining(), 0);
  });
});
