// Public share link (odd/tasks/public-share-link.md S1, S2, S4, S5): owner token endpoint and the
// unauthenticated public read. Needs SPHIR_TEST_DB=sphir_test*; skipped otherwise.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Client } = require('pg');

const baseTestDb = process.env.SPHIR_TEST_DB;
const testDb = baseTestDb && `${baseTestDb}_share`;

const CARD_KEYS = ['content_kind', 'description', 'image', 'price', 'published', 'site', 'tags', 'title', 'type', 'url'];
const NOT_FOUND = { error: 'Not found' };

test('public share link', { skip: !baseTestDb && 'SPHIR_TEST_DB not set' }, async (t) => {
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

  await pool.query('DROP TABLE IF EXISTS images, business_folders, businesses, folders, users CASCADE');
  await pool.query(fs.readFileSync(path.join(__dirname, '..', 'database', 'schema.sql'), 'utf8'));
  await migrate();

  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}/api/v1`;
  t.after(async () => { server.close(); await pool.end(); });

  async function signUp(email, first_name = 'Saul', last_name = 'Diaz') {
    const res = await fetch(`${base}/auth/sign_up`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password: 'Password123!', password_confirmation: 'Password123!', first_name, last_name }),
    });
    const data = await res.json();
    return { Authorization: `Bearer ${data.token}`, uid: data.uid, 'Content-Type': 'application/json' };
  }
  const api = async (method, url, headers, body) => {
    const res = await fetch(`${base}${url}`, { method, headers, body: body && JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  const publicGet = (token) => api('GET', `/public/${encodeURIComponent(token)}`, {});
  const share = (headers, body) => api('POST', '/share', headers, body);

  const owner = await signUp('owner@example.com');
  const viewer = await signUp('viewer@example.com');
  const folder = async (privacy, headers = owner) =>
    (await api('POST', '/folders', headers, { name: `F ${privacy} ${Math.random()}`, privacy, description: 'About it' })).body;
  let n = 0;
  async function card(fields, headers = owner) {
    n += 1;
    const res = await api('POST', '/businesses', headers, {
      title: `Card ${n}`, description: 'Notes', price: '$5', og_image: 'https://example.com/i.jpg',
      website: `https://share.example.com/${n}`, email: 'leak@example.com', site: 'Example',
      published: '2026-01-02', tags: ['_book', 'reading'], content_kind: 'book', ...fields,
    });
    assert.equal(res.status, 201);
    return res.body;
  }
  const folderRow = async (id) => (await pool.query('SELECT privacy, share_token FROM folders WHERE id = $1', [id])).rows[0];
  const cardRow = async (id) => (await pool.query('SELECT is_private, share_token FROM businesses WHERE id = $1', [id])).rows[0];

  await t.test('S1: the owner gets one stable random token per card', async () => {
    const c = await card({ folder_id: (await folder('private')).id });
    const first = await share(owner, { kind: 'card', id: c.id });
    assert.equal(first.status, 200);
    assert.match(first.body.token, /^[A-Za-z0-9_-]{22}$/);
    assert.equal(first.body.visible, false);
    const again = await share(owner, { kind: 'card', id: c.id });
    assert.equal(again.body.token, first.body.token);
    assert.equal((await cardRow(c.id)).share_token, first.body.token);
    const other = await card({ folder_id: (await folder('private')).id });
    assert.notEqual((await share(owner, { kind: 'card', id: other.id })).body.token, first.body.token);
  });

  await t.test('S1: someone else, a guest, or a bad request gets no token and changes nothing', async () => {
    const f = await folder('private');
    const c = await card({ folder_id: f.id });
    assert.deepEqual(await share(viewer, { kind: 'card', id: c.id }), { status: 404, body: NOT_FOUND });
    assert.deepEqual(await share(viewer, { kind: 'card', id: c.id, make_public: true }), { status: 404, body: NOT_FOUND });
    assert.deepEqual(await share(viewer, { kind: 'collection', id: f.id, make_public: true }), { status: 404, body: NOT_FOUND });
    const guest = await share({ Authorization: 'Bearer guest_token', uid: 'guest', 'Content-Type': 'application/json' }, { kind: 'card', id: c.id });
    assert.equal(guest.status, 403);
    assert.equal((await share({ 'Content-Type': 'application/json' }, { kind: 'card', id: c.id })).status, 401);
    assert.deepEqual(await share(owner, { kind: 'user', id: c.id }), { status: 422, body: { error: 'kind must be card or collection' } });
    assert.deepEqual(await share(owner, { kind: 'card', id: 'abc' }), { status: 404, body: NOT_FOUND });
    assert.deepEqual(await share(owner, { kind: 'card', id: 999999 }), { status: 404, body: NOT_FOUND });
    assert.deepEqual(await cardRow(c.id), { is_private: true, share_token: null });
    assert.deepEqual(await folderRow(f.id), { privacy: 'private', share_token: null });
  });

  await t.test('S2: unknown, malformed and private tokens get the same 404', async () => {
    const c = await card({ folder_id: (await folder('private')).id });
    const { body: { token } } = await share(owner, { kind: 'card', id: c.id });
    assert.deepEqual(await publicGet(token), { status: 404, body: NOT_FOUND });
    assert.deepEqual(await publicGet('A'.repeat(22)), { status: 404, body: NOT_FOUND });
    assert.deepEqual(await publicGet('short'), { status: 404, body: NOT_FOUND });
    assert.deepEqual(await publicGet("' OR 1=1 --xxxxxxxxxxx"), { status: 404, body: NOT_FOUND });
  });

  await t.test('S2: an unlocked card in a private collection stays hidden; in a public one it shows', async () => {
    const priv = await folder('private');
    const c = await card({ folder_id: priv.id, is_private: false });
    const { body } = await share(owner, { kind: 'card', id: c.id });
    assert.equal(body.visible, false);
    assert.equal((await publicGet(body.token)).status, 404);
    const pub = await folder('public');
    await api('PUT', `/businesses/${c.id}/folders`, owner, { folder_ids: [priv.id, pub.id] });
    assert.equal((await share(owner, { kind: 'card', id: c.id })).body.visible, true);
    assert.equal((await publicGet(body.token)).status, 200);
    const locked = await card({ folder_id: pub.id });
    const lockedShare = await share(owner, { kind: 'card', id: locked.id });
    assert.equal(lockedShare.body.visible, false);
    assert.equal((await publicGet(lockedShare.body.token)).status, 404);
  });

  await t.test('S5, S4: a visible card answers only the whitelist and "First L."', async () => {
    const pub = await folder('public');
    const c = await card({ folder_id: pub.id, is_private: false });
    const { body: { token } } = await share(owner, { kind: 'card', id: c.id });
    const res = await publicGet(token);
    assert.equal(res.status, 200);
    assert.deepEqual(Object.keys(res.body).sort(), ['card', 'kind', 'shared_by']);
    assert.equal(res.body.kind, 'card');
    assert.equal(res.body.shared_by, 'Saul D.');
    assert.deepEqual(res.body.card, {
      title: c.title, description: 'Notes', type: 'book', content_kind: 'book', url: c.website,
      image: 'https://example.com/i.jpg', price: '$5', site: 'Example', published: '2026-01-02', tags: ['reading'],
    });
    const raw = JSON.stringify(res.body);
    for (const leak of ['leak@example.com', 'owner@example.com', 'user_id', 'is_private', 'folder', 'link_key', 'token']) {
      assert.ok(!raw.includes(leak), `public card leaks ${leak}`);
    }
  });

  await t.test('S4: shared_by is the first name alone without a last name, null without a first name', async () => {
    const ana = await signUp('ana@example.com', 'Ana', '');
    const nobody = await signUp('nobody@example.com', '', 'Ghost');
    for (const [headers, expected] of [[ana, 'Ana'], [nobody, null]]) {
      const c = await card({ folder_id: (await folder('public', headers)).id, is_private: false }, headers);
      const { body: { token } } = await share(headers, { kind: 'card', id: c.id });
      assert.equal((await publicGet(token)).body.shared_by, expected);
    }
  });

  await t.test('S3 (API): make_public unlocks a card and opens its primary collection when none is public', async () => {
    const priv = await folder('private');
    const c = await card({ folder_id: priv.id });
    const before = await share(owner, { kind: 'card', id: c.id });
    assert.deepEqual(before.body.collection, { id: priv.id, name: priv.name });
    const after = await share(owner, { kind: 'card', id: c.id, make_public: true });
    assert.equal(after.status, 200);
    assert.equal(after.body.visible, true);
    assert.equal(after.body.token, before.body.token);
    assert.equal(after.body.collection, null);
    assert.equal((await cardRow(c.id)).is_private, false);
    assert.equal((await folderRow(priv.id)).privacy, 'public');
    assert.equal((await publicGet(after.body.token)).status, 200);
  });

  await t.test('S3 (API): make_public leaves the primary collection alone when an extra one is public', async () => {
    const priv = await folder('private');
    const pub = await folder('public');
    const c = await card({ folder_id: priv.id });
    await api('PUT', `/businesses/${c.id}/folders`, owner, { folder_ids: [priv.id, pub.id] });
    const before = await share(owner, { kind: 'card', id: c.id });
    assert.equal(before.body.collection, null);
    const after = await share(owner, { kind: 'card', id: c.id, make_public: true });
    assert.equal(after.body.visible, true);
    assert.equal((await folderRow(priv.id)).privacy, 'private');
  });

  await t.test('S2, S5: a public collection lists only its unlocked cards; make_public opens it', async () => {
    const f = await folder('private');
    const open = await card({ folder_id: f.id, is_private: false });
    await card({ folder_id: f.id });
    const extraHome = await folder('private');
    const extra = await card({ folder_id: extraHome.id, is_private: false });
    await api('PUT', `/businesses/${extra.id}/folders`, owner, { folder_ids: [extraHome.id, f.id] });

    const first = await share(owner, { kind: 'collection', id: f.id });
    assert.equal(first.status, 200);
    assert.match(first.body.token, /^[A-Za-z0-9_-]{22}$/);
    assert.equal(first.body.visible, false);
    assert.equal(first.body.collection, null);
    assert.deepEqual(await publicGet(first.body.token), { status: 404, body: NOT_FOUND });

    const made = await share(owner, { kind: 'collection', id: f.id, make_public: true });
    assert.equal(made.body.visible, true);
    assert.equal(made.body.token, first.body.token);
    assert.equal((await folderRow(f.id)).privacy, 'public');

    const res = await publicGet(first.body.token);
    assert.equal(res.status, 200);
    assert.deepEqual(Object.keys(res.body).sort(), ['collection', 'kind', 'shared_by']);
    assert.equal(res.body.kind, 'collection');
    assert.equal(res.body.shared_by, 'Saul D.');
    const { collection } = res.body;
    assert.deepEqual(Object.keys(collection).sort(), ['card_count', 'cards', 'description', 'name']);
    assert.equal(collection.name, f.name);
    assert.equal(collection.description, 'About it');
    assert.equal(collection.card_count, 2);
    assert.deepEqual(collection.cards.map(c => c.title).sort(), [extra.title, open.title].sort());
    for (const c of collection.cards) assert.deepEqual(Object.keys(c).sort(), CARD_KEYS);
    assert.ok(!JSON.stringify(res.body).includes('leak@example.com'));
  });

  await t.test('S2, S7: making the item private again breaks the link', async () => {
    const f = await folder('public');
    const c = await card({ folder_id: f.id, is_private: false });
    const cardToken = (await share(owner, { kind: 'card', id: c.id })).body.token;
    const folderToken = (await share(owner, { kind: 'collection', id: f.id })).body.token;
    assert.equal((await publicGet(cardToken)).status, 200);
    await api('PUT', `/businesses/${c.id}`, owner, { is_private: true });
    assert.deepEqual(await publicGet(cardToken), { status: 404, body: NOT_FOUND });
    assert.equal((await publicGet(folderToken)).body.collection.card_count, 0);
    await api('PUT', `/folders/${f.id}`, owner, { privacy: 'private' });
    assert.deepEqual(await publicGet(folderToken), { status: 404, body: NOT_FOUND });
  });

  await t.test('S2, S5: cross-user business_folders rows never expose a card', async () => {
    const aPriv = await folder('private');
    const bPub = await folder('public', viewer);
    const c = await card({ folder_id: aPriv.id, is_private: false });
    await pool.query('INSERT INTO business_folders (business_id, folder_id, position) VALUES ($1,$2,0)', [c.id, bPub.id]);
    const tok = (await share(owner, { kind: 'card', id: c.id })).body;
    assert.equal(tok.visible, false);
    assert.deepEqual(await publicGet(tok.token), { status: 404, body: NOT_FOUND });
    const bt = (await share(viewer, { kind: 'collection', id: bPub.id })).body.token;
    assert.equal((await publicGet(bt)).body.collection.card_count, 0);
    const aPub = await folder('public');
    const bc = await card({ is_private: false }, viewer);
    await pool.query('INSERT INTO business_folders (business_id, folder_id, position) VALUES ($1,$2,0)', [bc.id, aPub.id]);
    const at = (await share(owner, { kind: 'collection', id: aPub.id })).body.token;
    assert.equal((await publicGet(at)).body.collection.card_count, 0);
  });

  await t.test('S1: concurrent first shares converge on one token', async () => {
    const c = await card({ folder_id: (await folder('private')).id });
    const rs = await Promise.all(Array.from({ length: 10 }, () => share(owner, { kind: 'card', id: c.id })));
    assert.equal(new Set(rs.map(r => r.body.token)).size, 1);
  });

  await t.test('S1, S3: make_public that is not boolean true is 422 and changes nothing; an array id is 404', async () => {
    const f = await folder('private');
    const c = await card({ folder_id: f.id });
    for (const bad of ['true', false, 1, null]) {
      const r = await share(owner, { kind: 'card', id: c.id, make_public: bad });
      assert.deepEqual(r, { status: 422, body: { error: 'make_public must be true' } });
      assert.deepEqual(await cardRow(c.id), { is_private: true, share_token: null });
      assert.deepEqual(await folderRow(f.id), { privacy: 'private', share_token: null });
    }
    assert.deepEqual(await share(owner, { kind: 'card', id: [c.id], make_public: true }), { status: 404, body: NOT_FOUND });
    assert.equal((await cardRow(c.id)).is_private, true);
    const ok = await share(owner, { kind: 'card', id: c.id });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.visible, false);
    assert.match(ok.body.token, /^[A-Za-z0-9_-]{22}$/);
  });

  await t.test('S4: the last initial of a name starting with an emoji stays whole', async () => {
    const eve = await signUp('eve@example.com', 'Eve', '\u{1F600}Smith');
    const c = await card({ folder_id: (await folder('public', eve)).id, is_private: false }, eve);
    const { body: { token } } = await share(eve, { kind: 'card', id: c.id });
    assert.equal((await publicGet(token)).body.shared_by, 'Eve \u{1F600}.');
  });

  await t.test('S1: share tokens never reach the request log, whatever the path case', async (st) => {
    const lines = [];
    st.mock.method(console, 'log', (...args) => { lines.push(args.join(' ')); });
    const secret = 'Zz9_secretTokenValue-1';
    await fetch(`${base.replace('/api/v1', '')}/API/V1/PUBLIC/${secret}`);
    await publicGet(secret);
    await fetch(`${base}/public/${secret}?a=1`);
    st.mock.restoreAll();
    assert.ok(lines.some(l => l.includes('/public/:token') || l.includes('/PUBLIC/:token')));
    assert.ok(!lines.some(l => l.includes(secret)), lines.join('\n'));
  });

  await t.test('S1: the migration adds empty share_token columns to existing rows', async () => {
    await pool.query('ALTER TABLE businesses DROP COLUMN share_token');
    await pool.query('ALTER TABLE folders DROP COLUMN share_token');
    await migrate();
    const { rows: [{ cards, folders }] } = await pool.query(
      `SELECT (SELECT count(*) FROM businesses WHERE share_token IS NOT NULL)::int AS cards,
              (SELECT count(*) FROM folders WHERE share_token IS NOT NULL)::int AS folders`
    );
    assert.deepEqual({ cards, folders }, { cards: 0, folders: 0 });
    const c = await card({ folder_id: (await folder('private')).id });
    assert.match((await share(owner, { kind: 'card', id: c.id })).body.token, /^[A-Za-z0-9_-]{22}$/);
  });
});
