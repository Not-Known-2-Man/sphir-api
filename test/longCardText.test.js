// A card's text (iOS sends it in `website`) can be longer than a link: the old VARCHAR(500)
// column made POST and PUT fail with 500, so the card never left the phone.
// Run: SPHIR_TEST_DB=sphir_test npm test   (skipped when SPHIR_TEST_DB is unset)
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Client } = require('pg');

const baseTestDb = process.env.SPHIR_TEST_DB;
const testDb = baseTestDb && `${baseTestDb}_longtext`;

test('cards keep text longer than 500 characters', { skip: !baseTestDb && 'SPHIR_TEST_DB not set' }, async (t) => {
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
  const { rows: [{ db }] } = await pool.query('SELECT current_database() AS db');
  assert.equal(db, testDb, 'connected to the wrong database');

  await pool.query('DROP TABLE IF EXISTS related_links, follows, images, business_folders, businesses, folders, users CASCADE');
  await pool.query(fs.readFileSync(path.join(__dirname, '..', 'database', 'schema.sql'), 'utf8'));
  // A database created before this change, with a card already in it.
  await pool.query('ALTER TABLE businesses ALTER COLUMN website TYPE VARCHAR(500)');
  const { rows: [user] } = await pool.query(
    "INSERT INTO users (email, password_hash, first_name, last_name, is_guest) VALUES ('old@example.com', 'x', 'Old', 'User', false) RETURNING id");
  await pool.query(
    "INSERT INTO businesses (user_id, title, description, website, tags) VALUES ($1, 'old card', '', 'https://a.example/post', '[]')", [user.id]);
  await migrate();
  await migrate(); // every start runs it again

  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}/api/v1`;
  t.after(async () => { server.close(); await pool.end(); });

  const signUp = await fetch(`${base}/auth/sign_up`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'long@example.com', password: 'Passw0rd!x', first_name: 'QA', last_name: 'T' }),
  });
  const { token, uid } = await signUp.json();
  const headers = { Authorization: `Bearer ${token}`, uid, 'Content-Type': 'application/json' };
  const call = async (method, url, body) => {
    const res = await fetch(`${base}${url}`, { method, headers, body: body && JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  const stored = async (id) => (await call('GET', '/users/get_businesses')).body.find((c) => c.id === id);
  const longText = 'Meta Quest 3S 128 GB, texto de la página. '.repeat(100);

  await t.test('an existing card is untouched by the migration', async () => {
    const { rows } = await pool.query("SELECT website, link_key FROM businesses WHERE title = 'old card'");
    assert.deepEqual(rows, [{ website: 'https://a.example/post', link_key: 'a.example/post' }]);
  });

  await t.test('POST stores the whole text', async () => {
    const res = await call('POST', '/businesses', { title: 'Prueba', website: longText });
    assert.equal(res.status, 201);
    assert.equal((await stored(res.body.id)).website, longText);
  });

  await t.test('PUT stores the whole text', async () => {
    const { body: card } = await call('POST', '/businesses', { title: 'Short', website: 'short' });
    const res = await call('PUT', `/businesses/${card.id}`, { title: 'Short', website: longText });
    assert.equal(res.status, 200);
    assert.equal((await stored(card.id)).website, longText);
  });

  await t.test('a very long link is stored too', async () => {
    let query = ''; // not repetitive, so Postgres cannot compress it under the index limit
    for (let i = 0; query.length < 9000; i++) query += require('node:crypto').createHash('sha256').update(`${i}`).digest('hex');
    const link = `https://a.example/post?q=${query}`;
    const res = await call('POST', '/businesses', { title: 'Long link', website: link });
    assert.equal(res.status, 201);
    assert.equal((await stored(res.body.id)).website, link);
  });
});
