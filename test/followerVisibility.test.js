// Follower profile & collection visibility (S5, S8). Needs SPHIR_TEST_DB=sphir_test*; skipped otherwise.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Client } = require('pg');

const baseTestDb = process.env.SPHIR_TEST_DB;
const testDb = baseTestDb && `${baseTestDb}_followvis`;
const PASSWORD = 'Password123!';
const PRIVATE_KEYS = ['email', 'password_hash', 'token', 'uid'];
// `id` is for POST /reports; public share pages do not have it (publicShare.test.js).
const PUBLIC_CARD_KEYS = ['content_kind', 'description', 'id', 'image', 'price', 'published', 'site', 'tags', 'title', 'type', 'url'];
const NOT_FOUND = { error: 'Not found' };

test('follower visibility', { skip: !baseTestDb && 'SPHIR_TEST_DB not set' }, async (t) => {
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

  async function signUpSession(email, first_name = 'Test', last_name = 'User') {
    const res = await api(
      'POST',
      '/auth/sign_up',
      { 'Content-Type': 'application/json' },
      { email, password: PASSWORD, password_confirmation: PASSWORD, first_name, last_name }
    );
    assert.equal(res.status, 201);
    return {
      email,
      body: res.body,
      headers: {
        Authorization: `Bearer ${res.body.token}`,
        uid: res.body.uid,
        'Content-Type': 'application/json',
      },
    };
  }

  async function guestSignIn() {
    const res = await api('GET', '/auth/guest');
    assert.equal(res.status, 200);
    return {
      Authorization: `Bearer ${res.body.token}`,
      uid: res.body.uid,
      'Content-Type': 'application/json',
    };
  }

  async function createUserSession(email, username, first_name = 'Test', last_name = 'User') {
    const session = await signUpSession(email, first_name, last_name);
    const res = await api('PUT', '/users/me/username', session.headers, { username });
    assert.equal(res.status, 200);
    return { ...session, username: res.body.username };
  }

  function assertNoPrivateFields(value, forbiddenValues = []) {
    if (Array.isArray(value)) {
      for (const item of value) assertNoPrivateFields(item, forbiddenValues);
      return;
    }
    if (value && typeof value === 'object') {
      for (const key of PRIVATE_KEYS) {
        assert.equal(Object.hasOwn(value, key), false, `unexpected private key ${key}`);
      }
      for (const child of Object.values(value)) {
        assertNoPrivateFields(child, forbiddenValues);
      }
      return;
    }
    if (typeof value === 'string') {
      for (const secret of forbiddenValues) {
        if (secret) assert.notEqual(value, secret, 'response leaked a private user value');
      }
    }
  }

  let seq = 0;
  async function createFolder(headers, name, privacy) {
    const res = await api('POST', '/folders', headers, {
      name,
      description: `${name} description`,
      privacy,
    });
    assert.equal(res.status, 201);
    return res.body;
  }

  async function createCard(headers, fields = {}) {
    seq += 1;
    const res = await api('POST', '/businesses', headers, {
      title: `Card ${seq}`,
      description: `Notes ${seq}`,
      price: `$${seq}`,
      og_image: `https://vis.example.test/img-${seq}.jpg`,
      website: `https://vis.example.test/item-${seq}`,
      email: `card-secret-${seq}@example.test`,
      site: 'Example Site',
      published: '2026-04-01',
      tags: ['_book', 'reading'],
      content_kind: 'book',
      ...fields,
    });
    assert.equal(res.status, 201);
    return res.body;
  }

  function expectedPublicCard(card) {
    const tags = (card.tags || []).filter((t) => typeof t === 'string');
    const typeTag = tags.find((t) => t.length > 1 && t.startsWith('_'));
    return {
      id: card.id,
      title: card.title,
      description: card.description,
      type: typeTag ? typeTag.slice(1) : '',
      content_kind: card.content_kind ?? null,
      url: card.website,
      image: card.og_image,
      price: card.price,
      site: card.site,
      published: card.published,
      tags: tags.filter((t) => !t.startsWith('_')),
    };
  }

  await t.test('S5, S8: profile and collection visibility across all viewer states and secondary business_folders', async () => {
    const olivia = await createUserSession('olivia@example.test', 'olivia', 'Olivia', 'Park');
    const approved = await createUserSession('vis_approved@example.test', 'vis_approved', 'App', 'One');
    const approvedTwo = await createUserSession('vis_approved2@example.test', 'vis_approved2', 'App', 'Two');
    const pending = await createUserSession('vis_pending@example.test', 'vis_pending', 'Pen', 'Ding');
    const rejected = await createUserSession('vis_rejected@example.test', 'vis_rejected', 'Rej', 'Ected');
    const unfollowed = await createUserSession('vis_unfollowed@example.test', 'vis_unfollowed', 'Un', 'Followed');
    const removed = await createUserSession('vis_removed@example.test', 'vis_removed', 'Re', 'Moved');
    const stranger = await createUserSession('vis_stranger@example.test', 'vis_stranger', 'Stran', 'Ger');
    const guest = await guestSignIn();

    // Collections: public P, connections C, private X
    const P = await createFolder(olivia.headers, 'Public Picks', 'public');
    const C = await createFolder(olivia.headers, 'Connections Only', 'connections');
    const X = await createFolder(olivia.headers, 'Private Notes', 'private');

    // Each collection has one unlocked card and one locked card
    const pOpen = await createCard(olivia.headers, {
      title: 'P Open',
      folder_id: P.id,
      is_private: false,
      tags: ['_article', 'design'],
      content_kind: 'article',
    });
    const pLocked = await createCard(olivia.headers, {
      title: 'P Locked',
      folder_id: P.id,
      is_private: true,
    });

    const cOpen = await createCard(olivia.headers, {
      title: 'C Open',
      folder_id: C.id,
      is_private: false,
      tags: ['_video', 'talks'],
      content_kind: 'video',
    });
    const cLocked = await createCard(olivia.headers, {
      title: 'C Locked',
      folder_id: C.id,
      is_private: true,
    });

    const xOpen = await createCard(olivia.headers, {
      title: 'X Open',
      folder_id: X.id,
      is_private: false,
    });
    const xLocked = await createCard(olivia.headers, {
      title: 'X Locked',
      folder_id: X.id,
      is_private: true,
    });

    // Unlocked card in P also attached to C via business_folders
    const sharedOpen = await createCard(olivia.headers, {
      title: 'Shared P and C Open',
      folder_id: P.id,
      is_private: false,
      tags: ['_tool', 'workflow'],
      content_kind: 'tool',
    });
    const attachRes = await api('PUT', `/businesses/${sharedOpen.id}/folders`, olivia.headers, {
      folder_ids: [P.id, C.id],
    });
    assert.equal(attachRes.status, 200);
    assert.deepEqual(attachRes.body.folder_ids, [P.id, C.id]);

    // Follow relationships targeting olivia
    for (const follower of [approved, approvedTwo, unfollowed, removed]) {
      assert.equal((await api('POST', '/follows', follower.headers, { username: 'olivia' })).status, 201);
      assert.equal((await api('POST', `/follows/requests/${follower.username}/approve`, olivia.headers)).status, 200);
    }
    assert.equal((await api('DELETE', '/follows/olivia', unfollowed.headers)).status, 204);
    assert.equal((await api('DELETE', `/followers/${removed.username}`, olivia.headers)).status, 204);

    assert.equal((await api('POST', '/follows', pending.headers, { username: 'olivia' })).status, 201);
    assert.equal((await api('POST', '/follows', rejected.headers, { username: 'olivia' })).status, 201);
    assert.equal((await api('POST', `/follows/requests/${rejected.username}/reject`, olivia.headers)).status, 204);

    // Outgoing follows from olivia: 1 approved, 1 pending -> following_count must be 1
    assert.equal((await api('POST', '/follows', olivia.headers, { username: approved.username })).status, 201);
    assert.equal((await api('POST', '/follows/requests/olivia/approve', approved.headers)).status, 200);
    assert.equal((await api('POST', '/follows', olivia.headers, { username: stranger.username })).status, 201);

    const allSessions = [olivia, approved, approvedTwo, pending, rejected, unfollowed, removed, stranger];
    const secrets = [
      ...allSessions.flatMap((s) => [s.email, s.body.token, s.body.uid]),
      pOpen.email, pLocked.email, cOpen.email, cLocked.email, xOpen.email, xLocked.email, sharedOpen.email,
    ];
    const lockedTitles = [pLocked.title, cLocked.title, xOpen.title, xLocked.title];

    // No auth and invalid auth -> 401
    const unauthHeaders = { 'Content-Type': 'application/json' };
    const invalidHeaders = { Authorization: 'Bearer bad_token', uid: 'nope@example.test', 'Content-Type': 'application/json' };
    for (const headers of [unauthHeaders, invalidHeaders]) {
      for (const endpoint of [
        '/users/olivia/profile',
        `/users/olivia/collections/${P.id}`,
        `/users/olivia/collections/${C.id}`,
        `/users/olivia/collections/${X.id}`,
      ]) {
        const res = await api('GET', endpoint, headers);
        assert.equal(res.status, 401, `expected 401 for ${endpoint}`);
        assert.equal(typeof res.body?.error, 'string');
      }
    }

    // Guest -> 403 on profile and collection endpoints
    for (const endpoint of [
      '/users/olivia/profile',
      `/users/olivia/collections/${P.id}`,
      `/users/olivia/collections/${C.id}`,
      `/users/olivia/collections/${X.id}`,
    ]) {
      const res = await api('GET', endpoint, guest);
      assert.equal(res.status, 403, `expected 403 for guest on ${endpoint}`);
      assert.equal(typeof res.body?.error, 'string');
      assertNoPrivateFields(res.body, secrets);
    }

    const expectedP = [expectedPublicCard(pOpen), expectedPublicCard(sharedOpen)]
      .sort((a, b) => a.title.localeCompare(b.title));
    const expectedC = [expectedPublicCard(cOpen), expectedPublicCard(sharedOpen)]
      .sort((a, b) => a.title.localeCompare(b.title));

    async function assertViewerSees(label, headers, expectedFollowStatus, canSeeConnections) {
      const profile = await api('GET', '/users/olivia/profile', headers);
      assert.equal(profile.status, 200, `${label}: profile status`);
      assert.deepEqual(
        Object.keys(profile.body).sort(),
        ['collections', 'display_name', 'follow_status', 'followers_count', 'following_count', 'next_offset', 'username'],
        `${label}: profile keys`
      );
      assert.equal(profile.body.username, 'olivia');
      assert.equal(profile.body.display_name, 'Olivia Park');
      assert.equal(profile.body.follow_status, expectedFollowStatus);
      assert.equal(profile.body.followers_count, 2);
      assert.equal(profile.body.following_count, 1);

      const expectedCollections = [
        { id: P.id, name: P.name, privacy: 'public', card_count: 2 },
        ...(canSeeConnections ? [{ id: C.id, name: C.name, privacy: 'connections', card_count: 2 }] : []),
      ].sort((a, b) => a.id - b.id);
      const actualCollections = [...profile.body.collections].sort((a, b) => a.id - b.id);
      assert.deepEqual(actualCollections, expectedCollections, `${label}: profile collections`);
      assertNoPrivateFields(profile.body, secrets);

      // Public collection P -> 200 with unlocked cards (pOpen + sharedOpen)
      const colP = await api('GET', `/users/olivia/collections/${P.id}`, headers);
      assert.equal(colP.status, 200, `${label}: collection P status`);
      assert.deepEqual(Object.keys(colP.body).sort(), ['cards', 'collection']);
      assert.deepEqual(colP.body.collection, { id: P.id, name: P.name, privacy: 'public' });
      const actualPCards = [...colP.body.cards].sort((a, b) => a.title.localeCompare(b.title));
      for (const card of actualPCards) assert.deepEqual(Object.keys(card).sort(), PUBLIC_CARD_KEYS);
      assert.deepEqual(actualPCards, expectedP, `${label}: collection P cards`);
      assertNoPrivateFields(colP.body, secrets);
      const rawP = JSON.stringify(colP.body);
      for (const hidden of lockedTitles) assert.equal(rawP.includes(hidden), false);

      // Connections collection C -> 200 for self/approved, 404 otherwise
      const colC = await api('GET', `/users/olivia/collections/${C.id}`, headers);
      if (canSeeConnections) {
        assert.equal(colC.status, 200, `${label}: collection C status`);
        assert.deepEqual(Object.keys(colC.body).sort(), ['cards', 'collection']);
        assert.deepEqual(colC.body.collection, { id: C.id, name: C.name, privacy: 'connections' });
        const actualCCards = [...colC.body.cards].sort((a, b) => a.title.localeCompare(b.title));
        for (const card of actualCCards) assert.deepEqual(Object.keys(card).sort(), PUBLIC_CARD_KEYS);
        assert.deepEqual(actualCCards, expectedC, `${label}: collection C cards`);
        assertNoPrivateFields(colC.body, secrets);
        const rawC = JSON.stringify(colC.body);
        for (const hidden of lockedTitles) assert.equal(rawC.includes(hidden), false);
      } else {
        assert.deepEqual(colC, { status: 404, body: NOT_FOUND }, `${label}: collection C should be 404`);
      }

      // Private collection X -> always 404 (including self)
      const colX = await api('GET', `/users/olivia/collections/${X.id}`, headers);
      assert.deepEqual(colX, { status: 404, body: NOT_FOUND }, `${label}: collection X should be 404`);
    }

    await assertViewerSees('self', olivia.headers, 'self', true);
    await assertViewerSees('approved', approved.headers, 'approved', true);
    await assertViewerSees('pending', pending.headers, 'pending', false);
    await assertViewerSees('rejected', rejected.headers, 'none', false);
    await assertViewerSees('unfollowed', unfollowed.headers, 'none', false);
    await assertViewerSees('removed', removed.headers, 'none', false);
    await assertViewerSees('stranger', stranger.headers, 'none', false);

    // Leading @ and case are ignored for :username on both endpoints
    const atProfile = await api('GET', '/users/@OLIVIA/profile', approved.headers);
    assert.equal(atProfile.status, 200);
    assert.equal(atProfile.body.username, 'olivia');
    assert.equal(atProfile.body.follow_status, 'approved');

    const atCollection = await api('GET', `/users/@Olivia/collections/${C.id}`, approved.headers);
    assert.equal(atCollection.status, 200);
    assert.deepEqual(atCollection.body.collection, { id: C.id, name: C.name, privacy: 'connections' });
  });

  await t.test('S5: profile and collection lookups return 404 for unknown user, unset username, guest user, foreign collection, and non-numeric id', async () => {
    const alice = await createUserSession('vis404_alice@example.test', 'vis404_alice', 'Alice', 'One');
    const bob = await createUserSession('vis404_bob@example.test', 'vis404_bob', 'Bob', 'Two');
    await signUpSession('vis404_noname@example.test', 'No', 'Name');
    await pool.query(
      "INSERT INTO users (email, is_guest, username) VALUES ('vis404_guest_row@example.test', true, 'vis404_guest_row')"
    );

    const alicePub = await createFolder(alice.headers, 'Alice Pub', 'public');
    const bobPub = await createFolder(bob.headers, 'Bob Pub', 'public');

    // Unknown username
    assert.deepEqual(await api('GET', '/users/vis404_unknown/profile', bob.headers), { status: 404, body: NOT_FOUND });
    assert.deepEqual(await api('GET', `/users/vis404_unknown/collections/${alicePub.id}`, bob.headers), { status: 404, body: NOT_FOUND });

    // User without username (email / unset handle)
    assert.deepEqual(await api('GET', '/users/vis404_noname@example.test/profile', bob.headers), { status: 404, body: NOT_FOUND });
    assert.deepEqual(await api('GET', '/users/vis404_noname/profile', bob.headers), { status: 404, body: NOT_FOUND });

    // Guest account
    assert.deepEqual(await api('GET', '/users/guest/profile', bob.headers), { status: 404, body: NOT_FOUND });
    assert.deepEqual(await api('GET', '/users/vis404_guest_row/profile', bob.headers), { status: 404, body: NOT_FOUND });
    assert.deepEqual(await api('GET', `/users/vis404_guest_row/collections/${alicePub.id}`, bob.headers), { status: 404, body: NOT_FOUND });

    // Different user's collection id under alice's username -> 404
    assert.deepEqual(
      await api('GET', `/users/vis404_alice/collections/${bobPub.id}`, bob.headers),
      { status: 404, body: NOT_FOUND }
    );
    assert.deepEqual(
      await api('GET', `/users/vis404_alice/collections/${bobPub.id}`, alice.headers),
      { status: 404, body: NOT_FOUND }
    );

    // Non-numeric / invalid / missing collection ids -> 404
    for (const badId of ['abc', '0', '-1', '999999999999', '999999']) {
      assert.deepEqual(
        await api('GET', `/users/vis404_alice/collections/${badId}`, bob.headers),
        { status: 404, body: NOT_FOUND },
        `expected 404 for id=${badId}`
      );
    }
  });

  await t.test('S5: changing a collection from connections to private revokes approved follower access', async () => {
    const owner = await createUserSession('vis_demote_owner@example.test', 'vis_demote_owner', 'Demote', 'Owner');
    const follower = await createUserSession('vis_demote_fol@example.test', 'vis_demote_fol', 'Demote', 'Follower');

    const connCol = await createFolder(owner.headers, 'Conn Col', 'connections');
    await createCard(owner.headers, { title: 'Conn Card', folder_id: connCol.id, is_private: false });

    assert.equal((await api('POST', '/follows', follower.headers, { username: owner.username })).status, 201);
    assert.equal((await api('POST', `/follows/requests/${follower.username}/approve`, owner.headers)).status, 200);

    const beforeProfile = await api('GET', `/users/${owner.username}/profile`, follower.headers);
    assert.equal(beforeProfile.status, 200);
    assert.equal(beforeProfile.body.collections.length, 1);
    assert.equal((await api('GET', `/users/${owner.username}/collections/${connCol.id}`, follower.headers)).status, 200);

    const updateRes = await api('PUT', `/folders/${connCol.id}`, owner.headers, { privacy: 'private' });
    assert.equal(updateRes.status, 200);
    assert.equal(updateRes.body.privacy, 'private');

    const afterProfile = await api('GET', `/users/${owner.username}/profile`, follower.headers);
    assert.equal(afterProfile.status, 200);
    assert.deepEqual(afterProfile.body.collections, []);
    assert.deepEqual(
      await api('GET', `/users/${owner.username}/collections/${connCol.id}`, follower.headers),
      { status: 404, body: NOT_FOUND }
    );
  });

  await t.test('S8, S5: deleting a follower or followed account updates followers_count and following_count', async () => {
    const olivia = await createUserSession('vis_del_olivia@example.test', 'vis_del_olivia', 'Olivia', 'Del');
    const followerA = await createUserSession('vis_del_fa@example.test', 'vis_del_fa', 'Follower', 'A');
    const followerB = await createUserSession('vis_del_fb@example.test', 'vis_del_fb', 'Follower', 'B');
    const target = await createUserSession('vis_del_target@example.test', 'vis_del_target', 'Target', 'User');

    for (const f of [followerA, followerB]) {
      assert.equal((await api('POST', '/follows', f.headers, { username: olivia.username })).status, 201);
      assert.equal((await api('POST', `/follows/requests/${f.username}/approve`, olivia.headers)).status, 200);
    }
    assert.equal((await api('POST', '/follows', olivia.headers, { username: target.username })).status, 201);
    assert.equal((await api('POST', `/follows/requests/${olivia.username}/approve`, target.headers)).status, 200);

    const before = await api('GET', `/users/${olivia.username}/profile`, followerB.headers);
    assert.equal(before.status, 200);
    assert.equal(before.body.followers_count, 2);
    assert.equal(before.body.following_count, 1);

    const delFollowerA = await api('DELETE', '/auth', followerA.headers, { password: PASSWORD });
    assert.equal(delFollowerA.status, 200);
    assert.deepEqual(delFollowerA.body, { success: true });

    const afterFollowerDelete = await api('GET', `/users/${olivia.username}/profile`, followerB.headers);
    assert.equal(afterFollowerDelete.status, 200);
    assert.equal(afterFollowerDelete.body.followers_count, 1);
    assert.equal(afterFollowerDelete.body.following_count, 1);

    const delTarget = await api('DELETE', '/auth', target.headers, { password: PASSWORD });
    assert.equal(delTarget.status, 200);
    assert.deepEqual(delTarget.body, { success: true });

    const afterTargetDelete = await api('GET', `/users/${olivia.username}/profile`, olivia.headers);
    assert.equal(afterTargetDelete.status, 200);
    assert.equal(afterTargetDelete.body.followers_count, 1);
    assert.equal(afterTargetDelete.body.following_count, 0);

    assert.deepEqual(
      await api('GET', `/users/${target.username}/profile`, followerB.headers),
      { status: 404, body: NOT_FOUND }
    );
  });

  await t.test('S5: regression — share, GET /public/:token, and preview already_on_sphir for connections collections remain unchanged', async () => {
    const owner = await createUserSession('vis_reg_owner@example.test', 'vis_reg_owner', 'Reg', 'Owner');
    const follower = await createUserSession('vis_reg_fol@example.test', 'vis_reg_fol', 'Reg', 'Follower');

    const connCol = await createFolder(owner.headers, 'Reg Connections', 'connections');
    const connCard = await createCard(owner.headers, {
      title: 'Reg Connections Card',
      folder_id: connCol.id,
      is_private: false,
      website: 'https://vis-reg.example.test/item-1',
    });

    assert.equal((await api('POST', '/follows', follower.headers, { username: owner.username })).status, 201);
    assert.equal((await api('POST', `/follows/requests/${follower.username}/approve`, owner.headers)).status, 200);

    // Approved follower sees the connections collection via the new endpoint
    const folView = await api('GET', `/users/${owner.username}/collections/${connCol.id}`, follower.headers);
    assert.equal(folView.status, 200);
    assert.equal(folView.body.cards.length, 1);

    // Public share behavior for the connections collection is unchanged (visible: false, /public/:token -> 404)
    const colShare = await api('POST', '/share', owner.headers, { kind: 'collection', id: connCol.id });
    assert.equal(colShare.status, 200);
    assert.match(colShare.body.token, /^[A-Za-z0-9_-]{22}$/);
    assert.equal(colShare.body.visible, false);
    assert.equal(colShare.body.collection, null);
    assert.deepEqual(await api('GET', `/public/${colShare.body.token}`, {}), { status: 404, body: NOT_FOUND });
    assert.deepEqual(await api('GET', `/public/${colShare.body.token}`, follower.headers), { status: 404, body: NOT_FOUND });

    // Public share behavior for an unlocked card in a connections-only collection is unchanged
    const cardShare = await api('POST', '/share', owner.headers, { kind: 'card', id: connCard.id });
    assert.equal(cardShare.status, 200);
    assert.match(cardShare.body.token, /^[A-Za-z0-9_-]{22}$/);
    assert.equal(cardShare.body.visible, false);
    assert.deepEqual(cardShare.body.collection, { id: connCol.id, name: connCol.name });
    assert.deepEqual(await api('GET', `/public/${cardShare.body.token}`, {}), { status: 404, body: NOT_FOUND });
    assert.deepEqual(await api('GET', `/public/${cardShare.body.token}`, follower.headers), { status: 404, body: NOT_FOUND });

    // Preview / "Already on Sphir" still uses VISIBLE_TO_OTHERS (public collections only), even for approved followers
    const previewRes = await api('POST', '/preview', follower.headers, {
      url: connCard.website,
      html: '<html><head><meta property="og:title" content="Live Page Title"></head></html>',
    });
    assert.equal(previewRes.status, 200);
    assert.deepEqual(previewRes.body.already_on_sphir, { count: 1 });
    assert.equal(previewRes.body.title, 'Live Page Title');
  });
});
