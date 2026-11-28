// Content kind (odd/tasks/content-kind.md S2-S4): a second label beside the card type, stored in
// businesses.content_kind and returned by the AI. The DB part needs SPHIR_TEST_DB=sphir_test*.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Client } = require('pg');
const aiCard = require('../lib/aiCard');

const KINDS = ['book', 'podcast', 'academic_paper', 'article', 'video', 'course', 'tool', 'news', 'recipe', 'event', 'place', 'other'];

function mockAnthropic(st, input) {
  st.mock.method(aiCard, 'requestAnthropic', async () => ({
    content: [{ type: 'tool_use', name: 'card', input: { title: 'T', description: 'D', price: '', type: 'article', collection_id: null, ...input } }],
  }));
}

test('S4: the AI prompt returns a content kind from the S2 list', async (t) => {
  await t.test('the card tool asks for content_kind with the 12 keys', async (st) => {
    let body;
    st.mock.method(aiCard, 'requestAnthropic', async (b) => { body = b; return { content: [] }; });
    await aiCard.cardFromText({ text: 'x', collections: [] }, { apiKey: 'sk-test' });
    const prop = body.tools[0].input_schema.properties.content_kind;
    assert.deepEqual(prop.enum, [...KINDS, null]);
    assert.ok(body.tools[0].input_schema.required.includes('content_kind'));
  });

  await t.test('a valid key passes through (cardFromText and enrichCard)', async (st) => {
    mockAnthropic(st, { content_kind: 'podcast' });
    assert.equal((await aiCard.cardFromText({ text: 'x' }, { apiKey: 'sk-test' })).content_kind, 'podcast');
    assert.equal((await aiCard.enrichCard({ url: 'https://e.com' }, { apiKey: 'sk-test' })).content_kind, 'podcast');
  });

  await t.test('a value outside S2 or a missing one becomes null', async (st) => {
    for (const bad of ['Podcast', 'movie', '', 3, null, undefined]) {
      st.mock.restoreAll();
      mockAnthropic(st, { content_kind: bad });
      const res = await aiCard.cardFromText({ text: 'x' }, { apiKey: 'sk-test' });
      assert.equal(res.content_kind, null, `value ${String(bad)}`);
    }
  });
});

const baseTestDb = process.env.SPHIR_TEST_DB;
const testDb = baseTestDb && `${baseTestDb}_content_kind`;

test('content kind API', { skip: !baseTestDb && 'SPHIR_TEST_DB not set' }, async (t) => {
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
  const savedKey = process.env.ANTHROPIC_API_KEY;
  t.after(async () => {
    server.close();
    await pool.end();
    if (savedKey === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = savedKey;
  });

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
    return { status: res.status, body: await res.json() };
  };
  const owner = await signUp('kind-owner@example.com');
  const viewer = await signUp('kind-viewer@example.com');
  const publicFolder = (await api('POST', '/folders', owner, { name: 'Public kinds', privacy: 'public' })).body.id;
  const countCards = async () => (await pool.query('SELECT count(*)::int AS n FROM businesses')).rows[0].n;
  const stored = async (id) => (await pool.query('SELECT content_kind FROM businesses WHERE id = $1', [id])).rows[0].content_kind;
  let n = 0;
  async function card(fields) {
    n += 1;
    const website = `https://kind.example.com/item/${n}`;
    const res = await api('POST', '/businesses', owner, { title: `Kind ${n}`, website, ...fields });
    assert.equal(res.status, 201);
    return { ...res.body, website };
  }
  function mockPage(st) {
    const axios = require('axios');
    st.mock.method(axios, 'get', async (url) => ({
      data: '<html><head><meta property="og:title" content="Live Page"></head></html>',
      request: { res: { responseUrl: url } },
    }));
  }

  await t.test('S3: the migration adds a nullable content_kind; existing cards stay null', async () => {
    await pool.query('ALTER TABLE businesses DROP COLUMN content_kind');
    const { rows: [old] } = await pool.query(
      `INSERT INTO businesses (user_id, title, description, tags) VALUES (1, 'Old', '', '[]'::jsonb) RETURNING id`
    );
    await migrate();
    await migrate();
    assert.equal(await stored(old.id), null);
  });

  await t.test('S3: create stores each S2 key and returns it; omitted is null', async () => {
    for (const kind of KINDS) {
      const c = await card({ content_kind: kind });
      assert.equal(c.content_kind, kind);
      assert.equal(await stored(c.id), kind);
    }
    const none = await card({});
    assert.equal(none.content_kind, null);
    const list = await api('GET', '/users/get_businesses', owner);
    const listed = (list.body.businesses || list.body).find(b => b.id === none.id);
    assert.equal(listed.content_kind, null);
  });

  await t.test('S3: create with an invalid kind is 400 and stores nothing', async () => {
    for (const bad of ['Book', 'movie', '', 5, true, ['book']]) {
      const before = await countCards();
      const res = await api('POST', '/businesses', owner, { title: 'Bad', content_kind: bad });
      assert.equal(res.status, 400, `value ${JSON.stringify(bad)}`);
      assert.deepEqual(res.body, { error: 'Invalid content_kind' });
      assert.equal(await countCards(), before);
    }
  });

  await t.test('S3: update sets, keeps when omitted, clears with null, rejects invalid', async () => {
    const c = await card({ content_kind: 'book' });
    const put = (body, who = owner) => api('PUT', `/businesses/${c.id}`, who, body);
    assert.equal((await put({ title: 'Renamed' })).body.content_kind, 'book');
    assert.equal((await put({ content_kind: 'news' })).body.content_kind, 'news');
    const bad = await put({ content_kind: 'movie', title: 'Should not apply' });
    assert.equal(bad.status, 400);
    assert.deepEqual(bad.body, { error: 'Invalid content_kind' });
    const { rows: [row] } = await pool.query('SELECT title, content_kind FROM businesses WHERE id = $1', [c.id]);
    assert.deepEqual(row, { title: 'Renamed', content_kind: 'news' });
    assert.equal((await put({ content_kind: null })).body.content_kind, null);
    assert.equal(await stored(c.id), null);
    assert.equal((await put({ content_kind: 'event' }, viewer)).status, 404);
    assert.equal(await stored(c.id), null);
  });

  await t.test('S3: already_on_sphir gives content_kind only from a visible card', async (st) => {
    mockPage(st);
    delete process.env.ANTHROPIC_API_KEY;
    const hidden = await card({ content_kind: 'course' });
    const hiddenRes = await api('GET', `/preview?url=${encodeURIComponent(hidden.website)}`, viewer);
    assert.deepEqual(hiddenRes.body.already_on_sphir, { count: 1 });
    assert.equal(hiddenRes.body.content_kind, null);

    const shown = await card({ content_kind: 'course', is_private: false, folder_id: publicFolder });
    const shownRes = await api('GET', `/preview?url=${encodeURIComponent(shown.website)}`, viewer);
    assert.equal(shownRes.body.already_on_sphir.content_kind, 'course');
    assert.equal(shownRes.body.content_kind, 'course');

    const own = await api('GET', `/preview?url=${encodeURIComponent(hidden.website)}`, owner);
    assert.equal(own.body.already_on_sphir.content_kind, 'course');
  });

  await t.test('S4: preview with AI returns the AI content_kind', async (st) => {
    mockPage(st);
    process.env.ANTHROPIC_API_KEY = 'sk-test';
    mockAnthropic(st, { content_kind: 'recipe' });
    const res = await api('GET', `/preview?url=${encodeURIComponent('https://kind.example.com/new-ai')}`, owner);
    assert.equal(res.status, 200);
    assert.equal(res.body.ai, true);
    assert.equal(res.body.content_kind, 'recipe');
  });

  await t.test('S4: card-from-text returns content_kind (AI value, or null without AI)', async (st) => {
    process.env.ANTHROPIC_API_KEY = 'sk-test';
    mockAnthropic(st, { content_kind: 'academic_paper' });
    const ai = await api('POST', '/ai/card-from-text', owner, { text: 'Abstract. We study...' });
    assert.equal(ai.body.content_kind, 'academic_paper');
    assert.equal(ai.body.type, 'article');

    delete process.env.ANTHROPIC_API_KEY;
    const fallback = await api('POST', '/ai/card-from-text', owner, { text: 'hello' });
    assert.equal(fallback.body.ai, false);
    assert.equal(fallback.body.content_kind, null);
  });
});
