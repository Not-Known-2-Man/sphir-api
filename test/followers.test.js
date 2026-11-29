// Usernames & followers (S1-S4, S6, S8). Needs SPHIR_TEST_DB=sphir_test*; skipped otherwise.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Client } = require('pg');

const baseTestDb = process.env.SPHIR_TEST_DB;
const testDb = baseTestDb && `${baseTestDb}_followers`;
const PASSWORD = 'Password123!';
const PRIVATE_KEYS = ['email', 'password_hash', 'token', 'uid'];

test('followers', { skip: !baseTestDb && 'SPHIR_TEST_DB not set' }, async (t) => {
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
      body: res.body,
      headers: {
        Authorization: `Bearer ${res.body.token}`,
        uid: res.body.uid,
        'Content-Type': 'application/json',
      },
    };
  }

  async function signUp(email, first_name = 'Test', last_name = 'User') {
    return (await signUpSession(email, first_name, last_name)).headers;
  }

  async function signIn(email) {
    return api(
      'POST',
      '/auth/sign_in',
      { 'Content-Type': 'application/json' },
      { email, password: PASSWORD }
    );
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

  async function createUserWithUsername(email, username, first_name = 'Test', last_name = 'User') {
    const headers = await signUp(email, first_name, last_name);
    const res = await api('PUT', '/users/me/username', headers, { username });
    assert.equal(res.status, 200);
    return headers;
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

  await t.test('401: endpoints reject missing or invalid auth', async () => {
    const unauth = { 'Content-Type': 'application/json' };
    const invalid = { Authorization: 'Bearer nope', uid: 'nope@example.test', 'Content-Type': 'application/json' };
    const checks = [
      ['PUT', '/users/me/username', { username: 'unauth_user' }],
      ['GET', '/users/search?q=a', undefined],
      ['POST', '/follows', { username: 'alice' }],
      ['DELETE', '/follows/alice', undefined],
      ['GET', '/follows/requests', undefined],
      ['POST', '/follows/requests/alice/approve', undefined],
      ['POST', '/follows/requests/alice/reject', undefined],
      ['GET', '/followers', undefined],
      ['GET', '/following', undefined],
      ['DELETE', '/followers/alice', undefined],
    ];

    for (const [method, endpoint, body] of checks) {
      const missingRes = await api(method, endpoint, unauth, body);
      assert.equal(missingRes.status, 401, `${method} ${endpoint} should return 401 without auth`);
      assert.equal(typeof missingRes.body?.error, 'string');

      const invalidRes = await api(method, endpoint, invalid, body);
      assert.equal(invalidRes.status, 401, `${method} ${endpoint} should return 401 with bad token`);
      assert.equal(typeof invalidRes.body?.error, 'string');
    }
  });

  await t.test('S1: current-user response includes username (null until set) and valid set strips @ and lowercases', async () => {
    const email = 's1_alice@example.test';
    const session = await signUpSession(email, 'Alice', 'Smith');
    assert.equal(session.body.username, null);

    const beforeSignIn = await signIn(email);
    assert.equal(beforeSignIn.status, 200);
    assert.equal(beforeSignIn.body.username, null);

    const setRes = await api('PUT', '/users/me/username', session.headers, { username: '@Alice_1' });
    assert.equal(setRes.status, 200);
    assert.deepEqual(setRes.body, { username: 'alice_1' });

    const afterSignIn = await signIn(email);
    assert.equal(afterSignIn.status, 200);
    assert.equal(afterSignIn.body.username, 'alice_1');

    // Setting own current username again succeeds with 200
    const sameRes = await api('PUT', '/users/me/username', session.headers, { username: 'alice_1' });
    assert.equal(sameRes.status, 200);
    assert.deepEqual(sameRes.body, { username: 'alice_1' });

    const sameUpperRes = await api('PUT', '/users/me/username', session.headers, { username: '@ALICE_1' });
    assert.equal(sameUpperRes.status, 200);
    assert.deepEqual(sameUpperRes.body, { username: 'alice_1' });

    // Valid edge lengths & allowed punctuation (3 chars, 30 chars, dot + underscore)
    const threeChars = await api('PUT', '/users/me/username', session.headers, { username: 'a_1' });
    assert.equal(threeChars.status, 200);
    assert.deepEqual(threeChars.body, { username: 'a_1' });

    const thirty = 'a'.repeat(30);
    const thirtyRes = await api('PUT', '/users/me/username', session.headers, { username: thirty });
    assert.equal(thirtyRes.status, 200);
    assert.deepEqual(thirtyRes.body, { username: thirty });

    const dotted = await api('PUT', '/users/me/username', session.headers, { username: 'alice.1_test' });
    assert.equal(dotted.status, 200);
    assert.deepEqual(dotted.body, { username: 'alice.1_test' });
  });

  await t.test('S1: invalid username formats return 422 and leave previous username unchanged', async () => {
    const email = 's1_invalid@example.test';
    const headers = await createUserWithUsername(email, 's1_valid_user', 'Valid', 'User');

    const invalidBodies = [
      { username: 'ab' },
      { username: '@ab' },
      { username: 'a'.repeat(31) },
      { username: 'has space' },
      { username: 'has-dash' },
      { username: 'emoji😀' },
      { username: '@@double' },
      { username: '' },
      { username: null },
      {},
    ];

    for (const payload of invalidBodies) {
      const res = await api('PUT', '/users/me/username', headers, payload);
      assert.equal(res.status, 422, `expected 422 for ${JSON.stringify(payload)}`);
      assert.equal(typeof res.body?.error, 'string');
    }

    const after = await signIn(email);
    assert.equal(after.status, 200);
    assert.equal(after.body.username, 's1_valid_user');

    // Also when username was unset (null), invalid format keeps it null
    const unsetEmail = 's1_invalid_unset@example.test';
    const unsetHeaders = await signUp(unsetEmail, 'Unset', 'User');
    const badUnset = await api('PUT', '/users/me/username', unsetHeaders, { username: 'ab' });
    assert.equal(badUnset.status, 422);
    assert.equal(typeof badUnset.body?.error, 'string');
    const unsetAfter = await signIn(unsetEmail);
    assert.equal(unsetAfter.status, 200);
    assert.equal(unsetAfter.body.username, null);
  });

  await t.test('S1: taken username returns 409 case-insensitively and leaves both usernames unchanged', async () => {
    const aliceEmail = 's1_taken_a@example.test';
    const bobEmail = 's1_taken_b@example.test';
    await createUserWithUsername(aliceEmail, 's1_taken_alice', 'Alice', 'One');
    const bobHeaders = await createUserWithUsername(bobEmail, 's1_taken_bob', 'Bob', 'Two');

    const conflict1 = await api('PUT', '/users/me/username', bobHeaders, { username: 'S1_Taken_Alice' });
    assert.equal(conflict1.status, 409);
    assert.equal(typeof conflict1.body?.error, 'string');

    const conflict2 = await api('PUT', '/users/me/username', bobHeaders, { username: '@S1_TAKEN_ALICE' });
    assert.equal(conflict2.status, 409);
    assert.equal(typeof conflict2.body?.error, 'string');

    const aliceCheck = await signIn(aliceEmail);
    const bobCheck = await signIn(bobEmail);
    assert.equal(aliceCheck.status, 200);
    assert.equal(bobCheck.status, 200);
    assert.equal(aliceCheck.body.username, 's1_taken_alice');
    assert.equal(bobCheck.body.username, 's1_taken_bob');
  });

  await t.test('S1: guests cannot set a username (403)', async () => {
    const guest = await guestSignIn();
    const res = await api('PUT', '/users/me/username', guest, { username: 'guest_attempt' });
    assert.equal(res.status, 403);
    assert.equal(typeof res.body?.error, 'string');
  });

  await t.test('S2: search matches prefix case-insensitively, strips @, excludes self and unset usernames, and returns only username and display_name', async () => {
    const selfHeaders = await createUserWithUsername('s2_self@example.test', 's2_alpha', 'Self', 'User');
    await createUserWithUsername('s2_alice@example.test', 's2_alice', 'Alice', 'Smith');
    await createUserWithUsername('s2_albert@example.test', 's2_albert', 'Albert', '');
    await createUserWithUsername('s2_middle@example.test', 'x_s2_al', 'Middle', 'Match');
    await createUserWithUsername('s2_under_a@example.test', 's2_under_a', 'Under', 'A');
    await createUserWithUsername('s2_under_x@example.test', 's2_underxa', 'Under', 'X');
    // User without a username must never appear in search
    await signUp('s2_al_noname@example.test', 's2_al', 'Noname');

    const missingQ = await api('GET', '/users/search', selfHeaders);
    assert.equal(missingQ.status, 200);
    assert.deepEqual(missingQ.body, []);

    const emptyQ = await api('GET', '/users/search?q=', selfHeaders);
    assert.equal(emptyQ.status, 200);
    assert.deepEqual(emptyQ.body, []);

    const prefixRes = await api('GET', '/users/search?q=s2_al', selfHeaders);
    assert.equal(prefixRes.status, 200);
    assert.equal(prefixRes.body.length, 2);

    const sortedPrefix = [...prefixRes.body].sort((a, b) => a.username.localeCompare(b.username));
    assert.deepEqual(sortedPrefix, [
      { username: 's2_albert', display_name: 'Albert' },
      { username: 's2_alice', display_name: 'Alice Smith' },
    ]);

    for (const item of prefixRes.body) {
      assert.deepEqual(Object.keys(item).sort(), ['display_name', 'username']);
      assertNoPrivateFields(item, ['s2_alice@example.test', 's2_albert@example.test']);
    }

    // Leading @ ignored and case-insensitive
    const atUpperRes = await api('GET', '/users/search?q=@S2_AL', selfHeaders);
    assert.equal(atUpperRes.status, 200);
    const sortedAtUpper = [...atUpperRes.body].sort((a, b) => a.username.localeCompare(b.username));
    assert.deepEqual(sortedAtUpper, sortedPrefix);

    // Underscore in prefix is literal, not a SQL LIKE wildcard
    const underRes = await api('GET', '/users/search?q=s2_under_', selfHeaders);
    assert.equal(underRes.status, 200);
    assert.deepEqual(underRes.body, [
      { username: 's2_under_a', display_name: 'Under A' },
    ]);
  });

  await t.test('S2: search caps results at 20', async () => {
    const searcher = await createUserWithUsername('s2_cap_searcher@example.test', 'cap20_searcher', 'Searcher', 'One');
    for (let i = 1; i <= 22; i += 1) {
      const suffix = String(i).padStart(2, '0');
      await createUserWithUsername(`s2_cap_${suffix}@example.test`, `cap20_user_${suffix}`, 'Cap', suffix);
    }

    const res = await api('GET', '/users/search?q=cap20_user_', searcher);
    assert.equal(res.status, 200);
    assert.equal(Array.isArray(res.body), true);
    assert.equal(res.body.length, 20);
    for (const item of res.body) {
      assert.deepEqual(Object.keys(item).sort(), ['display_name', 'username']);
      assert.match(item.username, /^cap20_user_\d{2}$/);
    }
  });

  await t.test('S3: follow request creates pending, duplicates are idempotent, one-way, rejects self/unknown/unset/guest, and cancel removes pending', async () => {
    const alice = await createUserWithUsername('s3_alice@example.test', 's3_alice', 'Alice', 'One');
    const bob = await createUserWithUsername('s3_bob@example.test', 's3_bob', 'Bob', 'Two');
    await signUp('s3_noname@example.test', 's3_noname', 'NoUsername');
    const guest = await guestSignIn();

    // Unknown username -> 404
    const unknown = await api('POST', '/follows', alice, { username: 's3_unknown_user' });
    assert.equal(unknown.status, 404);
    assert.equal(typeof unknown.body?.error, 'string');

    // User without username cannot be followed -> 404
    const noUsername = await api('POST', '/follows', alice, { username: 's3_noname' });
    assert.equal(noUsername.status, 404);
    const noUsernameEmail = await api('POST', '/follows', alice, { username: 's3_noname@example.test' });
    assert.equal(noUsernameEmail.status, 404);

    // Self-follow -> 422
    const selfFollow = await api('POST', '/follows', alice, { username: 's3_alice' });
    assert.equal(selfFollow.status, 422);
    assert.equal(typeof selfFollow.body?.error, 'string');

    // Guest -> 403
    const guestFollow = await api('POST', '/follows', guest, { username: 's3_bob' });
    assert.equal(guestFollow.status, 403);
    assert.equal(typeof guestFollow.body?.error, 'string');

    // New request -> 201 pending
    const created = await api('POST', '/follows', alice, { username: 's3_bob' });
    assert.equal(created.status, 201);
    assert.equal(created.body.username, 's3_bob');
    assert.equal(created.body.status, 'pending');

    // Duplicate while pending -> 200 pending, only one row
    const dup = await api('POST', '/follows', alice, { username: '@S3_Bob' });
    assert.equal(dup.status, 200);
    assert.equal(dup.body.username, 's3_bob');
    assert.equal(dup.body.status, 'pending');

    const bobRequests = await api('GET', '/follows/requests', bob);
    assert.equal(bobRequests.status, 200);
    assert.equal(bobRequests.body.length, 1);
    assert.equal(bobRequests.body[0].username, 's3_alice');

    const aliceFollowing = await api('GET', '/following', alice);
    assert.equal(aliceFollowing.status, 200);
    assert.deepEqual(aliceFollowing.body, [
      { username: 's3_bob', display_name: 'Bob Two', status: 'pending' },
    ]);

    // One-way: B's following and A's followers/requests remain empty
    assert.deepEqual((await api('GET', '/following', bob)).body, []);
    assert.deepEqual((await api('GET', '/followers', alice)).body, []);
    assert.deepEqual((await api('GET', '/follows/requests', alice)).body, []);

    // Cancel pending request -> 204
    const cancel = await api('DELETE', '/follows/s3_bob', alice);
    assert.equal(cancel.status, 204);
    assert.equal(cancel.body, null);

    assert.deepEqual((await api('GET', '/follows/requests', bob)).body, []);
    assert.deepEqual((await api('GET', '/following', alice)).body, []);

    // Canceling again -> 404
    const cancelAgain = await api('DELETE', '/follows/s3_bob', alice);
    assert.equal(cancelAgain.status, 404);
  });

  await t.test('S6, S3: inbox lists requests, approve grants one-way follow and duplicate stays approved, reject deletes and allows re-request', async () => {
    const alice = await createUserWithUsername('s6_alice@example.test', 's6_alice', 'Alice', 'One');
    const bob = await createUserWithUsername('s6_bob@example.test', 's6_bob', 'Bob', 'Two');
    const carol = await createUserWithUsername('s6_carol@example.test', 's6_carol', 'Carol', 'Three');

    assert.equal((await api('POST', '/follows', alice, { username: 's6_bob' })).status, 201);
    assert.equal((await api('POST', '/follows', carol, { username: 's6_bob' })).status, 201);

    // B sees A and C in incoming pending requests
    const inbox = await api('GET', '/follows/requests', bob);
    assert.equal(inbox.status, 200);
    assert.equal(inbox.body.length, 2);
    const byUser = Object.fromEntries(inbox.body.map((r) => [r.username, r]));
    assert.equal(byUser.s6_alice.display_name, 'Alice One');
    assert.equal(byUser.s6_carol.display_name, 'Carol Three');
    assert.ok(byUser.s6_alice.created_at && !Number.isNaN(Date.parse(byUser.s6_alice.created_at)));
    assert.ok(byUser.s6_carol.created_at && !Number.isNaN(Date.parse(byUser.s6_carol.created_at)));

    // Approve Alice -> 200 approved
    const approved = await api('POST', '/follows/requests/s6_alice/approve', bob);
    assert.equal(approved.status, 200);
    assert.equal(approved.body.username, 's6_alice');
    assert.equal(approved.body.status, 'approved');

    // Alice gone from requests, present in B's followers, B approved in Alice's following
    const inboxAfterApprove = await api('GET', '/follows/requests', bob);
    assert.equal(inboxAfterApprove.status, 200);
    assert.deepEqual(inboxAfterApprove.body.map((r) => r.username), ['s6_carol']);

    const bobFollowers = await api('GET', '/followers', bob);
    assert.equal(bobFollowers.status, 200);
    assert.deepEqual(bobFollowers.body, [{ username: 's6_alice', display_name: 'Alice One' }]);

    const aliceFollowing = await api('GET', '/following', alice);
    assert.equal(aliceFollowing.status, 200);
    assert.deepEqual(aliceFollowing.body, [
      { username: 's6_bob', display_name: 'Bob Two', status: 'approved' },
    ]);

    // One-way after approval
    assert.deepEqual((await api('GET', '/following', bob)).body, []);
    assert.deepEqual((await api('GET', '/followers', alice)).body, []);

    // Second request while already approved -> 200 approved, no second row
    const dupApproved = await api('POST', '/follows', alice, { username: 's6_bob' });
    assert.equal(dupApproved.status, 200);
    assert.equal(dupApproved.body.username, 's6_bob');
    assert.equal(dupApproved.body.status, 'approved');
    assert.equal((await api('GET', '/followers', bob)).body.length, 1);
    assert.equal((await api('GET', '/following', alice)).body.length, 1);
    assert.deepEqual((await api('GET', '/follows/requests', bob)).body.map((r) => r.username), ['s6_carol']);

    // Approving again or unknown -> 404
    assert.equal((await api('POST', '/follows/requests/s6_alice/approve', bob)).status, 404);
    assert.equal((await api('POST', '/follows/requests/s6_nobody/approve', bob)).status, 404);

    // Reject Carol -> 204
    const rejected = await api('POST', '/follows/requests/s6_carol/reject', bob);
    assert.equal(rejected.status, 204);
    assert.equal(rejected.body, null);

    assert.deepEqual((await api('GET', '/follows/requests', bob)).body, []);
    assert.deepEqual((await api('GET', '/following', carol)).body, []);
    assert.deepEqual((await api('GET', '/followers', bob)).body, [
      { username: 's6_alice', display_name: 'Alice One' },
    ]);

    // Rejecting again or unknown -> 404
    assert.equal((await api('POST', '/follows/requests/s6_carol/reject', bob)).status, 404);
    assert.equal((await api('POST', '/follows/requests/s6_nobody/reject', bob)).status, 404);

    // Carol may request Bob again after rejection -> 201 pending
    const reRequested = await api('POST', '/follows', carol, { username: 's6_bob' });
    assert.equal(reRequested.status, 201);
    assert.equal(reRequested.body.username, 's6_bob');
    assert.equal(reRequested.body.status, 'pending');
    assert.deepEqual((await api('GET', '/follows/requests', bob)).body.map((r) => r.username), ['s6_carol']);
  });

  await t.test('S4: unfollow and remove follower end access on both sides and return 404 when absent', async () => {
    const alice = await createUserWithUsername('s4_alice@example.test', 's4_alice', 'Alice', 'Four');
    const bob = await createUserWithUsername('s4_bob@example.test', 's4_bob', 'Bob', 'Four');
    const carol = await createUserWithUsername('s4_carol@example.test', 's4_carol', 'Carol', 'Four');
    const dave = await createUserWithUsername('s4_dave@example.test', 's4_dave', 'Dave', 'Four');

    assert.equal((await api('POST', '/follows', alice, { username: 's4_bob' })).status, 201);
    assert.equal((await api('POST', '/follows/requests/s4_alice/approve', bob)).status, 200);

    // Follower unfollows -> 204, gone from both sides
    const unfollow = await api('DELETE', '/follows/s4_bob', alice);
    assert.equal(unfollow.status, 204);
    assert.equal(unfollow.body, null);
    assert.deepEqual((await api('GET', '/following', alice)).body, []);
    assert.deepEqual((await api('GET', '/followers', bob)).body, []);

    // Unfollow when not following or unknown -> 404
    assert.equal((await api('DELETE', '/follows/s4_bob', alice)).status, 404);
    assert.equal((await api('DELETE', '/follows/s4_unknown', alice)).status, 404);

    // Carol follows Bob (approved), Dave only has pending request
    assert.equal((await api('POST', '/follows', carol, { username: 's4_bob' })).status, 201);
    assert.equal((await api('POST', '/follows/requests/s4_carol/approve', bob)).status, 200);
    assert.equal((await api('POST', '/follows', dave, { username: 's4_bob' })).status, 201);

    // Pending requester is not an approved follower -> DELETE /followers/:username returns 404
    const removePending = await api('DELETE', '/followers/s4_dave', bob);
    assert.equal(removePending.status, 404);
    assert.deepEqual((await api('GET', '/follows/requests', bob)).body.map((r) => r.username), ['s4_dave']);

    // Followed user removes approved follower -> 204, gone from both sides
    const removeFollower = await api('DELETE', '/followers/s4_carol', bob);
    assert.equal(removeFollower.status, 204);
    assert.equal(removeFollower.body, null);
    assert.deepEqual((await api('GET', '/followers', bob)).body, []);
    assert.deepEqual((await api('GET', '/following', carol)).body, []);

    // Remove follower when not a follower or unknown -> 404
    assert.equal((await api('DELETE', '/followers/s4_carol', bob)).status, 404);
    assert.equal((await api('DELETE', '/followers/s4_unknown', bob)).status, 404);
  });

  await t.test('S8: no endpoint returns email, password_hash, token, or uid of users', async () => {
    const aSess = await signUpSession('s8_priv_a@example.test', 'Priv', 'Alpha');
    const bSess = await signUpSession('s8_priv_b@example.test', 'Priv', 'Beta');
    const cSess = await signUpSession('s8_priv_c@example.test', 'Priv', 'Gamma');

    const secrets = [
      's8_priv_a@example.test', aSess.body.token, aSess.body.uid,
      's8_priv_b@example.test', bSess.body.token, bSess.body.uid,
      's8_priv_c@example.test', cSess.body.token, cSess.body.uid,
    ];

    const responses = [
      await api('PUT', '/users/me/username', aSess.headers, { username: 's8_priv_a' }),
      await api('PUT', '/users/me/username', bSess.headers, { username: 's8_priv_b' }),
      await api('PUT', '/users/me/username', cSess.headers, { username: 's8_priv_c' }),
      await api('GET', '/users/search?q=s8_priv_', aSess.headers),
      await api('POST', '/follows', aSess.headers, { username: 's8_priv_b' }),
      await api('POST', '/follows', cSess.headers, { username: 's8_priv_b' }),
      await api('GET', '/follows/requests', bSess.headers),
      await api('GET', '/following', aSess.headers),
      await api('POST', '/follows/requests/s8_priv_a/approve', bSess.headers),
      await api('GET', '/followers', bSess.headers),
      await api('GET', '/following', aSess.headers),
    ];

    for (const res of responses) {
      assert.ok(res.status >= 200 && res.status < 300);
      assertNoPrivateFields(res.body, secrets);
    }
  });

  await t.test('S8: deleting an account removes its follows and requests in both directions', async () => {
    const alice = await createUserWithUsername('s8_del_alice@example.test', 's8_del_alice', 'Del', 'Alice');
    const bob = await createUserWithUsername('s8_del_bob@example.test', 's8_del_bob', 'Del', 'Bob');
    const carol = await createUserWithUsername('s8_del_carol@example.test', 's8_del_carol', 'Del', 'Carol');
    const dave = await createUserWithUsername('s8_del_dave@example.test', 's8_del_dave', 'Del', 'Dave');
    const eve = await createUserWithUsername('s8_del_eve@example.test', 's8_del_eve', 'Del', 'Eve');

    const { rows: [aliceRow] } = await pool.query(
      'SELECT id FROM users WHERE lower(username) = $1',
      ['s8_del_alice']
    );
    assert.ok(Number.isInteger(aliceRow?.id));

    // Outgoing approved (A -> B) and outgoing pending (A -> C)
    assert.equal((await api('POST', '/follows', alice, { username: 's8_del_bob' })).status, 201);
    assert.equal((await api('POST', '/follows/requests/s8_del_alice/approve', bob)).status, 200);
    assert.equal((await api('POST', '/follows', alice, { username: 's8_del_carol' })).status, 201);

    // Incoming approved (D -> A) and incoming pending (E -> A)
    assert.equal((await api('POST', '/follows', dave, { username: 's8_del_alice' })).status, 201);
    assert.equal((await api('POST', '/follows/requests/s8_del_dave/approve', alice)).status, 200);
    assert.equal((await api('POST', '/follows', eve, { username: 's8_del_alice' })).status, 201);

    const delRes = await api('DELETE', '/auth', alice, { password: PASSWORD });
    assert.equal(delRes.status, 200);
    assert.deepEqual(delRes.body, { success: true });

    assert.deepEqual((await api('GET', '/followers', bob)).body, []);
    assert.deepEqual((await api('GET', '/follows/requests', carol)).body, []);
    assert.deepEqual((await api('GET', '/following', dave)).body, []);
    assert.deepEqual((await api('GET', '/following', eve)).body, []);
    assert.deepEqual((await api('GET', '/users/search?q=s8_del_alice', bob)).body, []);

    const { rows: [{ count }] } = await pool.query(
      'SELECT COUNT(*)::int AS count FROM follows WHERE follower_id = $1 OR followed_id = $1',
      [aliceRow.id]
    );
    assert.equal(count, 0);
  });

  await t.test('S1: GET /users/me returns only the caller username and display name', async () => {
    const headers = await signUp('me_alice@example.test', 'Me', 'Alice');
    assert.deepEqual(await api('GET', '/users/me', headers), {
      status: 200, body: { username: null, display_name: 'Me Alice' },
    });
    assert.equal((await api('PUT', '/users/me/username', headers, { username: '@Me_Alice' })).status, 200);
    assert.deepEqual(await api('GET', '/users/me', headers), {
      status: 200, body: { username: 'me_alice', display_name: 'Me Alice' },
    });
    assert.equal((await api('GET', '/users/me', await guestSignIn())).status, 403);
    assert.equal((await api('GET', '/users/me', {})).status, 401);
  });

  await t.test('S1: concurrent claims of the same username give one 200 and the rest 409', async () => {
    const users = await Promise.all(
      Array.from({ length: 10 }, (_, i) => signUp(`race_name_${i}@example.test`))
    );
    const names = ['Race_Claim', 'race_claim', '@RACE_CLAIM'];
    const results = await Promise.all(
      users.map((h, i) => api('PUT', '/users/me/username', h, { username: names[i % names.length] }))
    );
    const statuses = results.map(r => r.status).sort();
    assert.deepEqual(statuses, [200, ...Array(9).fill(409)]);
    const { rows: [{ count }] } = await pool.query(
      "SELECT COUNT(*)::int AS count FROM users WHERE lower(username) = 'race_claim'"
    );
    assert.equal(count, 1);
  });

  await t.test('S3: concurrent duplicate follow requests create one row and no error', async () => {
    const alice = await createUserWithUsername('race_f_alice@example.test', 'race_f_alice');
    await createUserWithUsername('race_f_bob@example.test', 'race_f_bob');
    const results = await Promise.all(
      Array.from({ length: 20 }, () => api('POST', '/follows', alice, { username: 'race_f_bob' }))
    );
    const statuses = results.map(r => r.status).sort();
    assert.deepEqual(statuses, [...Array(19).fill(200), 201]);
    for (const r of results) assert.equal(r.body.status, 'pending');
    const following = (await api('GET', '/following', alice)).body;
    assert.equal(following.length, 1);
  });

  await t.test('S2: search treats LIKE wildcards literally and ignores array queries', async () => {
    const searcher = await createUserWithUsername('wild_searcher@example.test', 'wild_searcher');
    await createUserWithUsername('wild_target@example.test', 'wild_target');
    assert.deepEqual((await api('GET', '/users/search?q=wild%25', searcher)).body, []);
    assert.deepEqual((await api('GET', '/users/search?q=w&q=x', searcher)).body, []);
    assert.deepEqual(
      (await api('GET', '/users/search?q=wild_t', searcher)).body,
      [{ username: 'wild_target', display_name: 'Test User' }]
    );
  });

  await t.test('S2, S3, S4, S6: guests get 200 [] on read endpoints and 403 on write endpoints', async () => {
    const guest = await guestSignIn();

    for (const endpoint of ['/users/search?q=a', '/follows/requests', '/followers', '/following']) {
      const res = await api('GET', endpoint, guest);
      assert.equal(res.status, 200, `GET ${endpoint} should return 200 for guest`);
      assert.deepEqual(res.body, []);
    }

    const writeChecks = [
      ['DELETE', '/follows/wild_target'],
      ['POST', '/follows/requests/wild_target/approve'],
      ['POST', '/follows/requests/wild_target/reject'],
      ['DELETE', '/followers/wild_target'],
    ];
    for (const [method, endpoint] of writeChecks) {
      const res = await api(method, endpoint, guest);
      assert.equal(res.status, 403, `${method} ${endpoint} should return 403 for guest`);
      assert.equal(typeof res.body?.error, 'string');
    }
  });

  await t.test('S3: POST /follows rejects missing, empty, and non-string usernames with 422 and creates no row', async () => {
    const requester = await createUserWithUsername('r3_req@example.test', 'r3_requester', 'Req', 'User');
    const target = await createUserWithUsername('r3_target@example.test', 'r3_target', 'Target', 'User');

    const invalidPayloads = [
      undefined,
      {},
      { username: '' },
      { username: '   ' },
      { username: null },
      { username: 123 },
      { username: ['r3_target'] },
      { username: { name: 'r3_target' } },
    ];

    for (const payload of invalidPayloads) {
      const res = await api('POST', '/follows', requester, payload);
      assert.equal(res.status, 422, `expected 422 for ${JSON.stringify(payload)}`);
      assert.equal(typeof res.body?.error, 'string');
    }

    assert.deepEqual((await api('GET', '/following', requester)).body, []);
    assert.deepEqual((await api('GET', '/follows/requests', target)).body, []);
  });
});
