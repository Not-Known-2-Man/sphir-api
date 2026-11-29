// Related cards & collections (S3, S4, S6). Needs SPHIR_TEST_DB=sphir_test*; skipped otherwise.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Client } = require('pg');

const baseTestDb = process.env.SPHIR_TEST_DB;
const testDb = baseTestDb && `${baseTestDb}_related`;
const NOT_FOUND = { error: 'Not found' };

test('related links between cards and collections', { skip: !baseTestDb && 'SPHIR_TEST_DB not set' }, async (t) => {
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

  await pool.query('DROP TABLE IF EXISTS related_links, images, business_folders, businesses, folders, users CASCADE');
  await pool.query(fs.readFileSync(path.join(__dirname, '..', 'database', 'schema.sql'), 'utf8'));
  await migrate();

  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}/api/v1`;
  t.after(async () => { server.close(); await pool.end(); });

  async function signUp(email) {
    const res = await fetch(`${base}/auth/sign_up`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password: 'Password123!', password_confirmation: 'Password123!', first_name: 'Test', last_name: 'User' }),
    });
    const data = await res.json();
    return { Authorization: `Bearer ${data.token}`, uid: data.uid, 'Content-Type': 'application/json' };
  }

  const api = async (method, url, headers, body) => {
    const res = await fetch(`${base}${url}`, { method, headers, body: body && JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };

  const getRelated = (headers, kind, id) =>
    api('GET', `/related?kind=${encodeURIComponent(kind)}&id=${encodeURIComponent(id)}`, headers);
  const addRelated = (headers, body) => api('POST', '/related', headers, body);
  const removeRelated = (headers, body) => api('DELETE', '/related', headers, body);

  const owner = await signUp('owner@example.com');
  const other = await signUp('other@example.com');
  const guestHeaders = { Authorization: 'Bearer guest_token', uid: 'guest', 'Content-Type': 'application/json' };

  let seq = 0;
  async function createFolder(name, headers = owner) {
    const res = await api('POST', '/folders', headers, { name, privacy: 'private', description: 'Collection' });
    assert.equal(res.status, 201);
    return res.body;
  }
  async function createCard(fields = {}, headers = owner) {
    seq += 1;
    const res = await api('POST', '/businesses', headers, {
      title: `Card ${seq}`,
      description: 'Notes',
      og_image: `https://example.com/img-${seq}.jpg`,
      website: `https://example.com/${seq}`,
      tags: ['_book', 'reading'],
      ...fields,
    });
    assert.equal(res.status, 201);
    return res.body;
  }

  await t.test('S3, S4: card<->card link adds and lists from both sides, idempotent duplicate including reversed pair, delete from either side', async () => {
    const a = await createCard({ title: 'Card A', og_image: 'https://example.com/a.jpg', tags: ['_article'] });
    const b = await createCard({ title: 'Card B', og_image: 'https://example.com/b.jpg', tags: ['_video'] });

    const created = await addRelated(owner, { card_id: a.id, target_kind: 'card', target_id: b.id });
    assert.equal(created.status, 201);
    assert.ok(created.body.link);
    assert.equal(created.body.link.target_kind, 'card');

    // Idempotent duplicate (same order and reversed order)
    const dupSame = await addRelated(owner, { card_id: a.id, target_kind: 'card', target_id: b.id });
    assert.equal(dupSame.status, 200);
    assert.equal(dupSame.body.link.id, created.body.link.id);

    const dupReversed = await addRelated(owner, { card_id: b.id, target_kind: 'card', target_id: a.id });
    assert.equal(dupReversed.status, 200);
    assert.equal(dupReversed.body.link.id, created.body.link.id);

    // Listed from both sides
    const fromA = await getRelated(owner, 'card', a.id);
    assert.equal(fromA.status, 200);
    assert.deepEqual(fromA.body.related, [
      { kind: 'card', id: b.id, title: 'Card B', image: 'https://example.com/b.jpg', card_type: 'video' },
    ]);

    const fromB = await getRelated(owner, 'card', b.id);
    assert.equal(fromB.status, 200);
    assert.deepEqual(fromB.body.related, [
      { kind: 'card', id: a.id, title: 'Card A', image: 'https://example.com/a.jpg', card_type: 'article' },
    ]);

    // Delete from reversed side (B -> A removes A -> B)
    const del = await removeRelated(owner, { card_id: b.id, target_kind: 'card', target_id: a.id });
    assert.equal(del.status, 204);

    assert.deepEqual((await getRelated(owner, 'card', a.id)).body.related, []);
    assert.deepEqual((await getRelated(owner, 'card', b.id)).body.related, []);
  });

  await t.test('S3, S4: card<->collection link adds, lists from both sides (image null for collection), idempotent, and deletes', async () => {
    const c = await createCard({ title: 'Card C', og_image: 'https://example.com/c.jpg', tags: ['_book'] });
    const col = await createFolder('Design Systems');

    const created = await addRelated(owner, { card_id: c.id, target_kind: 'collection', target_id: col.id });
    assert.equal(created.status, 201);
    assert.equal(created.body.link.target_kind, 'collection');

    const dup = await addRelated(owner, { card_id: c.id, target_kind: 'collection', target_id: col.id });
    assert.equal(dup.status, 200);
    assert.equal(dup.body.link.id, created.body.link.id);

    const fromCard = await getRelated(owner, 'card', c.id);
    assert.equal(fromCard.status, 200);
    assert.deepEqual(fromCard.body.related, [
      { kind: 'collection', id: col.id, title: 'Design Systems', image: null, card_type: null },
    ]);

    const fromCol = await getRelated(owner, 'collection', col.id);
    assert.equal(fromCol.status, 200);
    assert.deepEqual(fromCol.body.related, [
      { kind: 'card', id: c.id, title: 'Card C', image: 'https://example.com/c.jpg', card_type: 'book' },
    ]);

    const del = await removeRelated(owner, { card_id: c.id, target_kind: 'collection', target_id: col.id });
    assert.equal(del.status, 204);

    assert.deepEqual((await getRelated(owner, 'card', c.id)).body.related, []);
    assert.deepEqual((await getRelated(owner, 'collection', col.id)).body.related, []);
  });

  await t.test('S3: self link and bad kind/target_kind get 422; malformed or array id gets 404', async () => {
    const c = await createCard();

    const selfLink = await addRelated(owner, { card_id: c.id, target_kind: 'card', target_id: c.id });
    assert.equal(selfLink.status, 422);
    assert.ok(selfLink.body.error);

    const badTargetKind = await addRelated(owner, { card_id: c.id, target_kind: 'user', target_id: c.id });
    assert.equal(badTargetKind.status, 422);
    assert.ok(badTargetKind.body.error);

    const badGetKind = await getRelated(owner, 'user', c.id);
    assert.equal(badGetKind.status, 422);
    assert.ok(badGetKind.body.error);

    const badDelKind = await removeRelated(owner, { card_id: c.id, target_kind: 'user', target_id: c.id });
    assert.equal(badDelKind.status, 422);
    assert.ok(badDelKind.body.error);

    assert.deepEqual(await getRelated(owner, 'card', 'abc'), { status: 404, body: NOT_FOUND });
    assert.deepEqual(await api('GET', `/related?kind=card&id=${c.id}&id=${c.id}`, owner), { status: 404, body: NOT_FOUND });
    assert.deepEqual(await addRelated(owner, { card_id: [c.id], target_kind: 'card', target_id: c.id + 1 }), { status: 404, body: NOT_FOUND });
    assert.deepEqual(await addRelated(owner, { card_id: c.id, target_kind: 'card', target_id: 'bad' }), { status: 404, body: NOT_FOUND });
  });

  await t.test('S6: guest gets 403; another user card or collection gets 404 and stores nothing', async () => {
    const ownerCard = await createCard({}, owner);
    const ownerCol = await createFolder('Owner Col', owner);
    const otherCard = await createCard({}, other);
    const otherCol = await createFolder('Other Col', other);

    // Guest -> 403
    assert.equal((await getRelated(guestHeaders, 'card', ownerCard.id)).status, 403);
    assert.equal((await addRelated(guestHeaders, { card_id: ownerCard.id, target_kind: 'card', target_id: otherCard.id })).status, 403);
    assert.equal((await removeRelated(guestHeaders, { card_id: ownerCard.id, target_kind: 'card', target_id: otherCard.id })).status, 403);

    // Other user's card or collection -> 404 with identical body, nothing stored
    assert.deepEqual(await addRelated(owner, { card_id: ownerCard.id, target_kind: 'card', target_id: otherCard.id }), { status: 404, body: NOT_FOUND });
    assert.deepEqual(await addRelated(owner, { card_id: otherCard.id, target_kind: 'card', target_id: ownerCard.id }), { status: 404, body: NOT_FOUND });
    assert.deepEqual(await addRelated(owner, { card_id: ownerCard.id, target_kind: 'collection', target_id: otherCol.id }), { status: 404, body: NOT_FOUND });
    assert.deepEqual(await addRelated(owner, { card_id: ownerCard.id, target_kind: 'card', target_id: 999999 }), { status: 404, body: NOT_FOUND });

    assert.deepEqual(await getRelated(other, 'card', ownerCard.id), { status: 404, body: NOT_FOUND });
    assert.deepEqual(await getRelated(other, 'collection', ownerCol.id), { status: 404, body: NOT_FOUND });

    assert.deepEqual((await getRelated(owner, 'card', ownerCard.id)).body.related, []);
    assert.deepEqual((await getRelated(other, 'card', otherCard.id)).body.related, []);
    assert.deepEqual((await getRelated(other, 'collection', otherCol.id)).body.related, []);
  });

  await t.test('S6: deleting a card or collection removes its links on either side', async () => {
    const c1 = await createCard({ title: 'Keep 1' });
    const c2 = await createCard({ title: 'Delete Me' });
    const col = await createFolder('Temp Col');

    assert.equal((await addRelated(owner, { card_id: c1.id, target_kind: 'card', target_id: c2.id })).status, 201);
    assert.equal((await addRelated(owner, { card_id: c1.id, target_kind: 'collection', target_id: col.id })).status, 201);

    // Delete c2 (target side of c1 <-> c2)
    const delCard = await api('DELETE', `/businesses/${c2.id}`, owner);
    assert.equal(delCard.status, 200);
    assert.deepEqual((await getRelated(owner, 'card', c1.id)).body.related, [
      { kind: 'collection', id: col.id, title: 'Temp Col', image: null, card_type: null },
    ]);

    // Delete col (target side of c1 <-> col)
    const delCol = await api('DELETE', `/folders/${col.id}`, owner);
    assert.equal(delCol.status, 200);
    assert.deepEqual((await getRelated(owner, 'card', c1.id)).body.related, []);

    // Also test deleting c3 when c3 is on card_id side of c3 <-> c1
    const c3 = await createCard({ title: 'Delete Source' });
    assert.equal((await addRelated(owner, { card_id: c3.id, target_kind: 'card', target_id: c1.id })).status, 201);
    const delC3 = await api('DELETE', `/businesses/${c3.id}`, owner);
    assert.equal(delC3.status, 200);
    assert.deepEqual((await getRelated(owner, 'card', c1.id)).body.related, []);
  });

  await t.test('concurrent identical POSTs never return 500 and create a single row', async () => {
    const a = await createCard({ title: 'Concurrent A' });
    const b = await createCard({ title: 'Concurrent B' });

    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        addRelated(owner, { card_id: a.id, target_kind: 'card', target_id: b.id })
      )
    );

    const statuses = results.map((r) => r.status);
    assert.equal(statuses.filter((s) => s === 201).length, 1);
    assert.equal(statuses.filter((s) => s === 200).length, 9);

    const { rows: countRows } = await pool.query(
      "SELECT COUNT(*)::int AS count FROM related_links WHERE target_kind = 'card' AND ((card_id = $1 AND target_id = $2) OR (card_id = $2 AND target_id = $1))",
      [a.id, b.id]
    );
    assert.equal(countRows[0].count, 1);
  });

  await t.test('foreign user DELETE gets 404 and leaves link intact', async () => {
    const a = await createCard({ title: 'Mine A', og_image: 'https://example.com/mine-a.jpg', tags: ['_article'] });
    const b = await createCard({ title: 'Mine B', og_image: 'https://example.com/mine-b.jpg', tags: ['_video'] });

    const created = await addRelated(owner, { card_id: a.id, target_kind: 'card', target_id: b.id });
    assert.equal(created.status, 201);

    const foreignDel = await removeRelated(other, { card_id: a.id, target_kind: 'card', target_id: b.id });
    assert.deepEqual(foreignDel, { status: 404, body: NOT_FOUND });

    const listed = await getRelated(owner, 'card', a.id);
    assert.equal(listed.status, 200);
    assert.deepEqual(listed.body.related, [
      { kind: 'card', id: b.id, title: 'Mine B', image: 'https://example.com/mine-b.jpg', card_type: 'video' },
    ]);
  });

  await t.test('account deletion removes the user related_links', async () => {
    const tempUser = await signUp('delete-account-links@example.com');
    const c1 = await createCard({ title: 'Temp Card 1' }, tempUser);
    const c2 = await createCard({ title: 'Temp Card 2' }, tempUser);
    const col = await createFolder('Temp User Col', tempUser);

    assert.equal((await addRelated(tempUser, { card_id: c1.id, target_kind: 'card', target_id: c2.id })).status, 201);
    assert.equal((await addRelated(tempUser, { card_id: c1.id, target_kind: 'collection', target_id: col.id })).status, 201);

    const delAccount = await api('DELETE', '/auth', tempUser, { password: 'Password123!' });
    assert.equal(delAccount.status, 200);
    assert.deepEqual(delAccount.body, { success: true });

    const { rows: linkRows } = await pool.query(
      "SELECT COUNT(*)::int AS count FROM related_links WHERE card_id = ANY($1) OR (target_kind = 'card' AND target_id = ANY($1))",
      [[c1.id, c2.id]]
    );
    assert.equal(linkRows[0].count, 0);
  });

  await t.test('card delete failure path returns 404 and preserves links', async () => {
    const a = await createCard({ title: 'Protected A', og_image: 'https://example.com/prot-a.jpg', tags: ['_book'] });
    const b = await createCard({ title: 'Protected B', og_image: 'https://example.com/prot-b.jpg', tags: ['_article'] });

    assert.equal((await addRelated(owner, { card_id: a.id, target_kind: 'card', target_id: b.id })).status, 201);

    const missingDel = await api('DELETE', '/businesses/999999', owner);
    assert.deepEqual(missingDel, { status: 404, body: { error: 'Business not found' } });

    const foreignDel = await api('DELETE', `/businesses/${a.id}`, other);
    assert.deepEqual(foreignDel, { status: 404, body: { error: 'Business not found' } });

    const listed = await getRelated(owner, 'card', a.id);
    assert.equal(listed.status, 200);
    assert.deepEqual(listed.body.related, [
      { kind: 'card', id: b.id, title: 'Protected B', image: 'https://example.com/prot-b.jpg', card_type: 'article' },
    ]);
  });

  await t.test('concurrent POSTs against collection DELETE leave no orphan links', async () => {
    const cards = await Promise.all(
      Array.from({ length: 10 }, (_, idx) => createCard({ title: `Race Col Card ${idx}` }))
    );

    for (let round = 0; round < 5; round++) {
      const col = await createFolder(`Race Col ${round}`);
      const postPromises = cards.map((c) =>
        addRelated(owner, { card_id: c.id, target_kind: 'collection', target_id: col.id })
      );
      const delPromise = api('DELETE', `/folders/${col.id}`, owner);
      const results = await Promise.all([...postPromises, delPromise]);
      const postResults = results.slice(0, -1);
      const delResult = results[results.length - 1];

      assert.equal(delResult.status, 200);
      for (const res of postResults) {
        assert.notEqual(res.status, 500);
        assert.ok([200, 201, 404].includes(res.status), `unexpected POST status ${res.status}`);
      }

      const { rows } = await pool.query(
        "SELECT COUNT(*)::int AS count FROM related_links WHERE target_kind = 'collection' AND target_id = $1",
        [col.id]
      );
      assert.equal(rows[0].count, 0);
    }
  });

  await t.test('concurrent POSTs against target card DELETE leave no orphan links', async () => {
    const sources = await Promise.all(
      Array.from({ length: 10 }, (_, idx) => createCard({ title: `Race Target Source ${idx}` }))
    );

    for (let round = 0; round < 5; round++) {
      const target = await createCard({ title: `Race Target B ${round}` });
      const postPromises = sources.map((a) =>
        addRelated(owner, { card_id: a.id, target_kind: 'card', target_id: target.id })
      );
      const delPromise = api('DELETE', `/businesses/${target.id}`, owner);
      const results = await Promise.all([...postPromises, delPromise]);
      const postResults = results.slice(0, -1);
      const delResult = results[results.length - 1];

      assert.equal(delResult.status, 200);
      for (const res of postResults) {
        assert.notEqual(res.status, 500);
        assert.ok([200, 201, 404].includes(res.status), `unexpected POST status ${res.status}`);
      }

      const { rows } = await pool.query(
        "SELECT COUNT(*)::int AS count FROM related_links WHERE card_id = $1 OR (target_kind = 'card' AND target_id = $1)",
        [target.id]
      );
      assert.equal(rows[0].count, 0);
    }
  });

  await t.test('concurrent POSTs against source card DELETE never return 500', async () => {
    const targets = await Promise.all(
      Array.from({ length: 10 }, (_, idx) => createCard({ title: `Race Source Target ${idx}` }))
    );

    for (let round = 0; round < 5; round++) {
      const source = await createCard({ title: `Race Source A ${round}` });
      const postPromises = targets.map((b) =>
        addRelated(owner, { card_id: source.id, target_kind: 'card', target_id: b.id })
      );
      const delPromise = api('DELETE', `/businesses/${source.id}`, owner);
      const results = await Promise.all([...postPromises, delPromise]);
      const postResults = results.slice(0, -1);
      const delResult = results[results.length - 1];

      assert.equal(delResult.status, 200);
      for (const res of postResults) {
        assert.notEqual(res.status, 500);
        assert.ok([200, 201, 404].includes(res.status), `unexpected POST status ${res.status}`);
      }

      const { rows } = await pool.query(
        "SELECT COUNT(*)::int AS count FROM related_links WHERE card_id = $1 OR (target_kind = 'card' AND target_id = $1)",
        [source.id]
      );
      assert.equal(rows[0].count, 0);
    }
  });

  await t.test('POST racing account delete never 500s nor orphans', async () => {
    for (let round = 0; round < 5; round++) {
      const tempUser = await signUp(`race-delete-account-${round}@example.com`);
      const c1 = await createCard({ title: `Race Account Card A ${round}` }, tempUser);
      const c2 = await createCard({ title: `Race Account Card B ${round}` }, tempUser);
      const userId = c1.user_id;
      assert.ok(Number.isInteger(userId));

      const postPromises = Array.from({ length: 10 }, (_, idx) =>
        addRelated(
          tempUser,
          idx % 2 === 0
            ? { card_id: c1.id, target_kind: 'card', target_id: c2.id }
            : { card_id: c2.id, target_kind: 'card', target_id: c1.id }
        )
      );
      const delPromise = api('DELETE', '/auth', tempUser, { password: 'Password123!' });
      const results = await Promise.all([...postPromises, delPromise]);
      const postResults = results.slice(0, -1);
      const delResult = results[results.length - 1];

      assert.equal(delResult.status, 200);
      for (const res of postResults) {
        assert.notEqual(res.status, 500);
        assert.ok([200, 201, 401, 404].includes(res.status), `unexpected POST status ${res.status}`);
      }

      const { rows: cardLinkRows } = await pool.query(
        "SELECT COUNT(*)::int AS count FROM related_links WHERE card_id = ANY($1) OR (target_kind = 'card' AND target_id = ANY($1))",
        [[c1.id, c2.id]]
      );
      assert.equal(cardLinkRows[0].count, 0);

      const { rows: userLinkRows } = await pool.query(
        'SELECT COUNT(*)::int AS count FROM related_links WHERE user_id = $1',
        [userId]
      );
      assert.equal(userLinkRows[0].count, 0);
    }
  });
});
