// S8 (API): Preview AI opt-out (ai=false on GET, ai:false on POST). Needs SPHIR_TEST_DB=sphir_test*; skipped otherwise.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Client } = require('pg');
const axios = require('axios');
const aiCard = require('../lib/aiCard');

const baseTestDb = process.env.SPHIR_TEST_DB;
const testDb = baseTestDb && `${baseTestDb}_preview_ai_opt_out`;

test('preview AI opt-out (S8)', { skip: !baseTestDb && 'SPHIR_TEST_DB not set' }, async (t) => {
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

  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}/api/v1`;
  t.after(async () => { server.close(); await pool.end(); });

  const savedApiKey = process.env.ANTHROPIC_API_KEY;
  const savedLimit = process.env.AI_DAILY_LIMIT;
  t.afterEach(() => {
    if (savedApiKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = savedApiKey;
    if (savedLimit === undefined) delete process.env.AI_DAILY_LIMIT;
    else process.env.AI_DAILY_LIMIT = savedLimit;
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

  await t.test('GET ?ai=false and POST ai:false skip AI, use no quota, and return page data with ai:false', async (st) => {
    process.env.ANTHROPIC_API_KEY = 'test-api-key';
    process.env.AI_DAILY_LIMIT = '1';
    const auth = await signUp(`s8_${Date.now()}@example.com`);

    let aiCalls = 0;
    st.mock.method(aiCard, 'requestAnthropic', async () => {
      aiCalls += 1;
      return {
        content: [{ type: 'tool_use', name: 'card', input: { title: 'AI Title', description: 'AI Desc', type: 'article' } }],
      };
    });
    st.mock.method(axios, 'get', async (url) => ({
      data: '<html><head><title>Page Title</title><meta name="description" content="Page Desc"></head><body></body></html>',
      request: { res: { responseUrl: url } },
    }));

    const getOptOut = await fetch(`${base}/preview?url=${encodeURIComponent('https://example.com/p1')}&ai=false`, { headers: auth });
    assert.equal(getOptOut.status, 200);
    const getBody = await getOptOut.json();
    assert.equal(getBody.ai, false);
    assert.equal(getBody.title, 'Page Title');
    assert.equal(aiCalls, 0);

    const postOptOut = await fetch(`${base}/preview`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ url: 'https://example.com/p2', html: '<html><head><title>Post Page</title></head></html>', ai: false }),
    });
    assert.equal(postOptOut.status, 200);
    const postBody = await postOptOut.json();
    assert.equal(postBody.ai, false);
    assert.equal(postBody.title, 'Post Page');
    assert.equal(aiCalls, 0);

    // Quota (1) was NOT consumed by the opt-out calls, so a normal call still uses AI
    const normalCall = await fetch(`${base}/preview?url=${encodeURIComponent('https://example.com/p3')}`, { headers: auth });
    assert.equal(normalCall.status, 200);
    const normalBody = await normalCall.json();
    assert.equal(normalBody.ai, true);
    assert.equal(normalBody.title, 'AI Title');
    assert.equal(aiCalls, 1);
  });
});
