// S3: Report content & CLI hide/dismiss. Needs SPHIR_TEST_DB=sphir_test*; skipped otherwise.
const test = require('node:test');
const { execFileSync } = require('node:child_process');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Client } = require('pg');

const baseTestDb = process.env.SPHIR_TEST_DB;
const testDb = baseTestDb && `${baseTestDb}_reports`;
const PASSWORD = 'Password123!';

test('reports (S3)', { skip: !baseTestDb && 'SPHIR_TEST_DB not set' }, async (t) => {
  const admin = new Client({ connectionString: `postgres://localhost/${baseTestDb}` });
  await admin.connect();
  const { rows } = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [testDb]);
  if (rows.length === 0) await admin.query(`CREATE DATABASE ${testDb}`);
  await admin.end();

  assert.match(testDb, /^sphir_test\w*$/, 'database must be a scratch database named sphir_test*');
  process.env.DATABASE_URL = `postgres://localhost/${testDb}`;
  const { app, migrate, pool } = require('../server');
  const { listReports, hideReport, dismissReport } = require('../scripts/reports');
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
    const uRes = await api('PUT', '/users/me/username', headers, { username });
    assert.equal(uRes.status, 200);
    return headers;
  }

  async function guestHeaders() {
    const res = await api('GET', '/auth/guest');
    assert.equal(res.status, 200);
    return { Authorization: `Bearer ${res.body.token}`, uid: res.body.uid, 'Content-Type': 'application/json' };
  }

  await t.test('POST /reports validation, visibility, deduplication, and snapshots', async () => {
    const reporter = await createUser('rep1@example.com', 'rep_u1', 'Rep', 'One');
    const owner = await createUser('own1@example.com', 'own_u1', 'Owner', 'One');
    const guest = await guestHeaders();

    const pubCol = (await api('POST', '/folders', owner, { name: 'Public Col', description: '', privacy: 'public' })).body;
    const privCol = (await api('POST', '/folders', owner, { name: 'Private Col', description: '', privacy: 'private' })).body;
    const pubCard = (await api('POST', '/businesses', owner, {
      title: 'Original Card Title', description: 'desc', website: 'https://example.com/rep-card',
      tags: ['_link'], folder_id: pubCol.id, is_private: false,
    })).body;
    const privCard = (await api('POST', '/businesses', owner, {
      title: 'Locked Card', description: '', website: '', tags: [], folder_id: pubCol.id, is_private: true,
    })).body;

    // Guest -> 403
    assert.equal((await api('POST', '/reports', guest, { username: 'own_u1', reason: 'spam' })).status, 403);

    // 422 invalid bodies
    assert.equal((await api('POST', '/reports', reporter, { reason: 'spam' })).status, 422);
    assert.equal((await api('POST', '/reports', reporter, { username: 'own_u1', reason: 'invalid_reason' })).status, 422);
    assert.equal((await api('POST', '/reports', reporter, { username: 'own_u1', reason: 'spam', details: 'a'.repeat(1001) })).status, 422);
    assert.equal((await api('POST', '/reports', reporter, { username: 'own_u1', card_id: pubCard.id, reason: 'spam' })).status, 422);

    // 404 for things caller cannot see
    assert.equal((await api('POST', '/reports', reporter, { username: 'unknown_user', reason: 'spam' })).status, 404);
    assert.equal((await api('POST', '/reports', reporter, { username: 'own_u1', collection_id: privCol.id, reason: 'spam' })).status, 404);
    assert.equal((await api('POST', '/reports', reporter, { username: 'own_u1', collection_id: pubCol.id, card_id: privCard.id, reason: 'spam' })).status, 404);

    // Report profile -> 201 { id }; duplicate while open -> 200 { id }
    const repProf = await api('POST', '/reports', reporter, { username: 'own_u1', reason: 'harassment', details: 'abusive bio' });
    assert.equal(repProf.status, 201);
    assert.equal(typeof repProf.body.id, 'number');

    const repProfDup = await api('POST', '/reports', reporter, { username: 'own_u1', reason: 'spam' });
    assert.equal(repProfDup.status, 200);
    assert.equal(repProfDup.body.id, repProf.body.id);

    // Another user's collection gives the card id a report needs
    const seen = (await api('GET', `/users/own_u1/collections/${pubCol.id}`, reporter)).body.cards;
    assert.deepEqual(seen.map(c => c.id), [pubCard.id]);

    // Report card -> 201 { id }, title copied even after edit and deletion
    const repCard = await api('POST', '/reports', reporter, {
      username: 'own_u1', collection_id: pubCol.id, card_id: pubCard.id, reason: 'illegal',
    });
    assert.equal(repCard.status, 201);
    await api('PUT', `/businesses/${pubCard.id}`, owner, { title: 'Edited Innocent Title' });

    const { rows: [storedCardRep] } = await pool.query('SELECT reported_title, target_type FROM reports WHERE id = $1', [repCard.body.id]);
    assert.equal(storedCardRep.target_type, 'card');
    assert.equal(storedCardRep.reported_title, 'Original Card Title');

    // Report survives card deletion
    assert.equal((await api('DELETE', `/businesses/${pubCard.id}`, owner)).status, 200);
    const { rows: [afterDel] } = await pool.query('SELECT id, reported_title, card_id FROM reports WHERE id = $1', [repCard.body.id]);
    assert.equal(afterDel.reported_title, 'Original Card Title');
    assert.equal(afterDel.card_id, null);
  });

  await t.test('scripts/reports.js list, hide (card, collection, profile), dismiss, and visibility', async () => {
    const reporter = await createUser('rep2@example.com', 'rep_u2');
    const owner = await createUser('own2@example.com', 'own_u2');
    const viewer = await createUser('view2@example.com', 'view_u2');

    const col1 = (await api('POST', '/folders', owner, { name: 'Col One', description: '', privacy: 'public' })).body;
    const col2 = (await api('POST', '/folders', owner, { name: 'Col Two', description: '', privacy: 'public' })).body;
    const card1 = (await api('POST', '/businesses', owner, {
      title: 'Bad Card', description: 'bad', website: 'https://example.com/bad-card',
      tags: ['_link'], folder_id: col1.id, is_private: false,
    })).body;
    const card2 = (await api('POST', '/businesses', owner, {
      title: 'Good Card', description: 'good', website: 'https://example.com/good-card',
      tags: ['_link'], folder_id: col1.id, is_private: false,
    })).body;

    // Share tokens for public share tests
    const card1Share = (await api('POST', '/share', owner, { kind: 'card', id: card1.id })).body.token;
    const col2Share = (await api('POST', '/share', owner, { kind: 'collection', id: col2.id })).body.token;

    // Report card1, col2, and profile (for dismiss)
    const rCard = (await api('POST', '/reports', reporter, {
      username: 'own_u2', collection_id: col1.id, card_id: card1.id, reason: 'sexual',
    })).body.id;
    const rCol = (await api('POST', '/reports', reporter, {
      username: 'own_u2', collection_id: col2.id, reason: 'violence',
    })).body.id;
    const rProf = (await api('POST', '/reports', reporter, {
      username: 'own_u2', reason: 'other',
    })).body.id;

    const openList = await listReports(pool);
    assert.equal(openList.some(r => r.id === rCard), true);
    assert.equal(openList.some(r => r.id === rCol), true);
    assert.equal(openList.some(r => r.id === rProf), true);

    // The command line prints user text without its control characters
    await pool.query('UPDATE reports SET details = $1 WHERE id = $2', ['\u001b[2Jcleared', rCard]);
    const cli = (...args) => execFileSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'reports.js'), ...args], { encoding: 'utf8' });
    const printed = cli('list');
    assert.match(printed, new RegExp(`#${rCard} \\[sexual\\] card "Bad Card" \\(@own_u2\\) reported by @rep_u2`));
    assert.equal(printed.includes('\u001b'), false);

    // Hide card1
    assert.match(cli('hide', String(rCard)), new RegExp(`Report #${rCard} hidden`));
    // Card1 is hidden from viewer's collection view, profile card_count, public share, and Already on Sphir
    const colView = (await api('GET', `/users/own_u2/collections/${col1.id}`, viewer)).body;
    assert.deepEqual(colView.cards.map(c => c.title), ['Good Card']);
    const profView = (await api('GET', '/users/own_u2/profile', viewer)).body;
    assert.equal(profView.collections.find(c => c.id === col1.id).card_count, 1);
    assert.equal((await api('GET', `/public/${card1Share}`)).status, 404);
    const previewHidden = await api('POST', '/preview', viewer, {
      url: 'https://example.com/bad-card',
      html: '<html><head><title>Web Page</title></head></html>',
      ai: false,
    });
    assert.equal(previewHidden.status, 200);
    assert.equal(previewHidden.body.already_on_sphir, null);

    // Owner still sees card1, and owner edit does not unhide it
    assert.equal((await api('PUT', `/businesses/${card1.id}`, owner, { title: 'Bad Card Edited' })).status, 200);
    assert.equal((await api('GET', `/public/${card1Share}`)).status, 404);
    const ownerCards = (await api('GET', '/users/get_businesses', owner)).body;
    assert.equal(ownerCards.some(c => c.id === card1.id), true);

    // Hide col2
    await hideReport(rCol, pool);
    assert.equal((await api('GET', `/users/own_u2/collections/${col2.id}`, viewer)).status, 404);
    assert.equal((await api('GET', `/public/${col2Share}`)).status, 404);
    assert.equal((await api('GET', '/users/own_u2/profile', viewer)).body.collections.some(c => c.id === col2.id), false);

    // Dismiss rProf -> closes report without hiding col1
    await dismissReport(rProf, pool);
    assert.equal((await api('GET', `/users/own_u2/collections/${col1.id}`, viewer)).status, 200);
    const { rows: [closedProf] } = await pool.query('SELECT status, closed_at FROM reports WHERE id = $1', [rProf]);
    assert.equal(closedProf.status, 'dismissed');
    assert.ok(closedProf.closed_at);

    // Hide profile report -> hides all collections of that user
    const rProf2 = (await api('POST', '/reports', reporter, { username: 'own_u2', reason: 'spam' })).body.id;
    await hideReport(rProf2, pool);
    assert.deepEqual((await api('GET', '/users/own_u2/profile', viewer)).body.collections, []);
  });

  await t.test('moving hidden content to a new collection does not show it again', async () => {
    const reporter = await createUser('move_r@example.com', 'move_r');
    const owner = await createUser('move_o@example.com', 'move_o');
    const newCollection = async (name) =>
      (await api('POST', '/folders', owner, { name, description: '', privacy: 'public' })).body.id;
    const newCard = async (title, folder_id) =>
      (await api('POST', '/businesses', owner, { title, description: '', website: '', folder_id, is_private: false })).body.id;
    const titlesIn = async (id) =>
      (await api('GET', `/users/move_o/collections/${id}`, reporter)).body.cards.map(c => c.title);

    const reported = await newCollection('Reported');
    const other = await newCollection('Other');
    const inside = await newCard('Inside', reported);
    const alsoInside = await newCard('Also inside', other);
    assert.equal((await api('PUT', `/businesses/${alsoInside}/folders`, owner, { folder_ids: [other, reported] })).status, 200);
    await newCard('Elsewhere', other);

    const report = (await api('POST', '/reports', reporter, {
      username: 'move_o', collection_id: reported, reason: 'spam',
    })).body.id;
    await hideReport(report, pool);
    const fresh = await newCollection('Fresh');
    assert.equal((await api('PUT', `/businesses/${inside}/folders`, owner, { folder_ids: [fresh] })).status, 200);
    assert.deepEqual(await titlesIn(fresh), []);
    assert.deepEqual(await titlesIn(other), ['Elsewhere']);

    const profile = (await api('POST', '/reports', reporter, { username: 'move_o', reason: 'spam' })).body.id;
    const elsewhere = (await pool.query("SELECT id FROM businesses WHERE title = 'Elsewhere'")).rows[0].id;
    await hideReport(profile, pool);
    const afterProfile = await newCollection('After the profile');
    assert.equal((await api('PUT', `/businesses/${elsewhere}/folders`, owner, { folder_ids: [afterProfile] })).status, 200);
    assert.deepEqual(await titlesIn(afterProfile), []);
  });

  await t.test('a report whose content is gone, or that is closed, says so', async () => {
    const reporter = await createUser('gone_r@example.com', 'gone_r');
    const owner = await createUser('gone_o@example.com', 'gone_o');
    const col = (await api('POST', '/folders', owner, { name: 'Gone', description: '', privacy: 'public' })).body.id;
    const card = (await api('POST', '/businesses', owner, {
      title: 'Gone', description: '', website: '', folder_id: col, is_private: false,
    })).body.id;
    const body = { username: 'gone_o', collection_id: col, reason: 'spam' };
    const onCard = (await api('POST', '/reports', reporter, { ...body, card_id: card })).body.id;
    const onCollection = (await api('POST', '/reports', reporter, body)).body.id;
    await api('DELETE', `/businesses/${card}`, owner);
    await api('DELETE', `/folders/${col}`, owner);

    for (const id of [onCard, onCollection]) {
      await assert.rejects(hideReport(id, pool), /was deleted/);
      assert.equal((await pool.query('SELECT status FROM reports WHERE id = $1', [id])).rows[0].status, 'open');
      assert.equal((await dismissReport(id, pool)).status, 'dismissed');
      await assert.rejects(dismissReport(id, pool), /not open/);
    }
  });

  await t.test('hide refuses a closed report and leaves the content visible', async () => {
    const reporter = await createUser('closed_r@example.com', 'closed_r');
    const owner = await createUser('closed_o@example.com', 'closed_o');
    const col = (await api('POST', '/folders', owner, { name: 'Closed', description: '', privacy: 'public' })).body.id;
    const id = (await api('POST', '/reports', reporter, { username: 'closed_o', collection_id: col, reason: 'spam' })).body.id;
    await dismissReport(id, pool);

    await assert.rejects(hideReport(id, pool), /not open/);
    assert.equal((await api('GET', `/users/closed_o/collections/${col}`, reporter)).status, 200);
    assert.equal((await pool.query('SELECT status FROM reports WHERE id = $1', [id])).rows[0].status, 'dismissed');
  });

  await t.test('a block in either direction still allows reporting the person, never their content', async () => {
    const victim = await createUser('blk_v@example.com', 'blk_v');
    const abuser = await createUser('blk_a@example.com', 'blk_a', 'Secret', 'Name');
    const col = (await api('POST', '/folders', abuser, { name: 'Visible', description: '', privacy: 'public' })).body.id;
    const profile = { username: 'blk_a', reason: 'harassment' };

    for (const [blocker, blocked] of [[abuser, 'blk_v'], [victim, 'blk_a']]) {
      assert.equal((await api('POST', '/blocks', blocker, { username: blocked })).status, 201);
      const created = await api('POST', '/reports', victim, profile);
      assert.equal(created.status, 201);
      assert.deepEqual(Object.keys(created.body), ['id'], 'the answer says nothing about the person');
      assert.deepEqual(await api('POST', '/reports', victim, profile), { status: 200, body: created.body });
      assert.equal((await api('POST', '/reports', victim, { ...profile, collection_id: col })).status, 404);
      const { rows: [stored] } = await pool.query('SELECT target_type, reported_title FROM reports WHERE id = $1', [created.body.id]);
      assert.deepEqual(stored, { target_type: 'profile', reported_title: 'Secret Name' });
      await dismissReport(created.body.id, pool);
      assert.equal((await api('DELETE', `/blocks/${blocked}`, blocker)).status, 204);
    }
  });

  await t.test('the list shows no control or invisible formatting characters', async () => {
    const reporter = await createUser('fmt_r@example.com', 'fmt_r');
    await createUser('fmt_o@example.com', 'fmt_o');
    await api('POST', '/reports', reporter, { username: 'fmt_o', reason: 'spam', details: 'abc\u202Edef\u200Bghi\u001B[2Jend' });
    const out = execFileSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'reports.js'), 'list'], { encoding: 'utf8' });
    assert.match(out, /abc def ghi \[2Jend/);
    assert.doesNotMatch(out, /[\p{Cf}\u001B]/u);
  });

  await t.test('text the database cannot store is a 422', async () => {
    const reporter = await createUser('nul_r@example.com', 'nul_r');
    await createUser('nul_o@example.com', 'nul_o');
    const res = await api('POST', '/reports', reporter, { username: 'nul_o', reason: 'spam', details: 'a\u0000b' });
    assert.equal(res.status, 422);
  });

  await t.test('deleting an account removes reports it made and reports about it', async () => {
    const u1 = await createUser('delrep1@example.com', 'delrep_u1');
    const u2 = await createUser('delrep2@example.com', 'delrep_u2');
    const u3 = await createUser('delrep3@example.com', 'delrep_u3');

    const rMade = (await api('POST', '/reports', u1, { username: 'delrep_u2', reason: 'spam' })).body.id;
    const rAbout = (await api('POST', '/reports', u3, { username: 'delrep_u1', reason: 'spam' })).body.id;

    assert.equal((await api('DELETE', '/auth', u1, { password: PASSWORD })).status, 200);
    const { rows } = await pool.query('SELECT id FROM reports WHERE id = ANY($1::int[])', [[rMade, rAbout]]);
    assert.equal(rows.length, 0);
  });
});
