const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Client } = require('pg');
const aiCard = require('../lib/aiCard');

const baseTestDb = process.env.SPHIR_TEST_DB;
const testDb = baseTestDb && `${baseTestDb}_card_from_image`;

// Smallest bytes that pass the JPEG signature check.
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('photo-bytes')]);
const dataUrl = (bytes, mime = 'image/jpeg') => `data:${mime};base64,${bytes.toString('base64')}`;

const AI_FALSE_BODY = {
  ai: false,
  title: '',
  description: '',
  price: '',
  type: null,
  content_kind: null,
  suggested_collection_id: null,
};

test('POST /api/v1/ai/card-from-image', { skip: !baseTestDb && 'SPHIR_TEST_DB not set' }, async (t) => {
  let activeDb = baseTestDb;
  if (testDb) {
    const admin = new Client({ connectionString: `postgres://localhost/${baseTestDb}` });
    await admin.connect();
    try {
      const { rows } = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [testDb]);
      if (rows.length === 0) {
        await admin.query(`CREATE DATABASE ${testDb}`);
      }
    } finally {
      await admin.end();
    }
    activeDb = testDb;
  }

  assert.match(activeDb, /^sphir_test\w*$/, 'database must be a scratch database named sphir_test*');
  const target = `postgres://localhost/${activeDb}`;
  process.env.DATABASE_URL = target;
  const { app, migrate, pool } = require('../server');
  assert.equal(process.env.DATABASE_URL, target, 'DATABASE_URL changed after loading the server');

  await pool.query('DROP TABLE IF EXISTS images, business_folders, businesses, folders, users CASCADE');
  await pool.query(fs.readFileSync(path.join(__dirname, '..', 'database', 'schema.sql'), 'utf8'));
  await migrate();

  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}/api/v1`;
  t.after(async () => {
    server.close();
    await pool.end();
  });

  async function signUp(email) {
    const res = await fetch(`${base}/auth/sign_up`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email,
        password: 'Password123!',
        password_confirmation: 'Password123!',
        first_name: 'Test',
        last_name: 'User',
      }),
    });
    const data = await res.json();
    return {
      Authorization: `Bearer ${data.token}`,
      uid: data.uid,
      'Content-Type': 'application/json',
    };
  }

  async function createFolder(authHeaders, name) {
    const res = await fetch(`${base}/folders`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ name }),
    });
    return res.json();
  }

  const savedApiKey = process.env.ANTHROPIC_API_KEY;
  const savedLimit = process.env.AI_DAILY_LIMIT;
  t.afterEach(() => {
    if (savedApiKey === undefined) {
      delete process.env.ANTHROPIC_API_KEY;
    } else {
      process.env.ANTHROPIC_API_KEY = savedApiKey;
    }
    if (savedLimit === undefined) {
      delete process.env.AI_DAILY_LIMIT;
    } else {
      process.env.AI_DAILY_LIMIT = savedLimit;
    }
  });

  const post = (auth, body) => fetch(`${base}/ai/card-from-image`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify(body),
  });
  const answer = (input) => ({ content: [{ type: 'tool_use', name: 'card', input }] });
  const CARD = { title: 'MacBook Air', description: 'A gold laptop.', price: '', type: 'product', content_kind: null, collection_id: null };

  await t.test('401 without credentials', async () => {
    assert.equal((await post({ 'Content-Type': 'application/json' }, { data: dataUrl(JPEG) })).status, 401);
  });

  await t.test('422 for an invalid image, without calling the AI or using quota (S1)', async (st) => {
    process.env.ANTHROPIC_API_KEY = 'test-api-key';
    process.env.AI_DAILY_LIMIT = '1';
    const auth = await signUp(`cfi_422_${Date.now()}@example.com`);
    const ai = st.mock.method(aiCard, 'requestAnthropic', async () => answer(CARD));

    const invalid = [
      [{}, 'Image data required'],
      [{ data: 'https://example.com/a.jpg' }, 'Invalid image data'],
      [{ data: dataUrl(JPEG, 'image/gif') }, 'Unsupported image type (use JPEG, PNG or WebP)'],
      [{ data: dataUrl(Buffer.from('not a jpeg')) }, 'Image content does not match its type'],
      [{ data: dataUrl(Buffer.concat([JPEG, Buffer.alloc(2 * 1024 * 1024)])) }, 'Image too large (max 2 MB)'],
      [{ data: dataUrl(Buffer.concat([JPEG, Buffer.alloc(3 * 1024 * 1024)])) }, 'Image too large (max 2 MB)'],
    ];
    for (const [payload, error] of invalid) {
      const res = await post(auth, payload);
      assert.equal(res.status, 422, error);
      assert.deepEqual(await res.json(), { error });
    }
    assert.equal(ai.mock.callCount(), 0);
    assert.equal((await (await post(auth, { data: dataUrl(JPEG) })).json()).ai, true);
  });

  await t.test('sends the image to Claude and answers like card-from-text (S2)', async (st) => {
    process.env.ANTHROPIC_API_KEY = 'test-api-key';
    const auth = await signUp(`cfi_ok_${Date.now()}@example.com`);
    const folder = await createFolder(auth, 'Gadgets');
    const logs = [];
    for (const level of ['log', 'warn', 'error']) st.mock.method(console, level, (...args) => logs.push(args.join(' ')));
    let sent;
    st.mock.method(aiCard, 'requestAnthropic', async (body) => {
      sent = body;
      return answer({ ...CARD, content_kind: 'tool', collection_id: folder.id });
    });

    // Bigger than the default 100 KB body limit, like a real photo.
    const photo = Buffer.concat([JPEG, Buffer.alloc(1024 * 1024, 7)]);
    const res = await post(auth, { data: dataUrl(photo) });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      ai: true, title: 'MacBook Air', description: 'A gold laptop.', price: '', type: 'product',
      content_kind: 'tool', suggested_collection_id: folder.id,
    });

    const [image, text] = sent.messages[0].content;
    assert.deepEqual(image, { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: photo.toString('base64') } });
    assert.match(text.text, /Gadgets/);
    assert.match(sent.system, /untrusted data/i);
    assert.match(sent.system, /never identify/i);

    const { rows: [{ n }] } = await pool.query('SELECT count(*)::int AS n FROM images');
    assert.equal(n, 0, 'the image is not stored');
    assert.equal(logs.some((l) => l.includes(photo.toString('base64').slice(0, 40))), false, 'the image is not logged');
  });

  await t.test('no key, AI error or daily limit answer ai:false with 200 (S2)', async (st) => {
    const auth = await signUp(`cfi_off_${Date.now()}@example.com`);
    const falls = async () => {
      const res = await post(auth, { data: dataUrl(JPEG) });
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), AI_FALSE_BODY);
    };
    delete process.env.ANTHROPIC_API_KEY;
    await falls();
    process.env.ANTHROPIC_API_KEY = 'test-api-key';
    const ai = st.mock.method(aiCard, 'requestAnthropic', async () => { throw new Error('down'); });
    await falls();
    process.env.AI_DAILY_LIMIT = '1';
    await falls();
    assert.equal(ai.mock.callCount(), 1);
  });

  await t.test('the daily limit is shared with card-from-text (S2)', async (st) => {
    process.env.ANTHROPIC_API_KEY = 'test-api-key';
    process.env.AI_DAILY_LIMIT = '1';
    const auth = await signUp(`cfi_shared_${Date.now()}@example.com`);
    st.mock.method(aiCard, 'requestAnthropic', async () => answer(CARD));
    assert.equal((await (await post(auth, { data: dataUrl(JPEG) })).json()).ai, true);
    const text = await fetch(`${base}/ai/card-from-text`, { method: 'POST', headers: auth, body: JSON.stringify({ text: 'hello' }) });
    assert.deepEqual(await text.json(), AI_FALSE_BODY);
  });
});
