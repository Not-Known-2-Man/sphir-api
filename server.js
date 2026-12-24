/**
 * Sphir Local API — Node.js + Express + PostgreSQL
 * Port: 3000
 *
 * Start:  npm start
 * Seed:   npm run seed
 */

require('dotenv').config();

const express = require('express');
const cors    = require('cors');
const { Pool } = require('pg');
const bcrypt  = require('bcryptjs');
const { v4: uuidv4 } = require('uuid');
const crypto  = require('crypto');
const dns     = require('dns');
const http    = require('http');
const https   = require('https');
const net     = require('net');
const { extractMetadata, shorten } = require('./lib/extractMetadata');
const MAX_TITLE = 255; // businesses.title is VARCHAR(255)
const { mapOembed, mapTweetOembed } = require('./lib/oembed');
const { linkKey } = require('./lib/linkKey');
const aiCard = require('./lib/aiCard');

const app  = express();
const PORT = process.env.PORT || 3000;

// ── Middleware ────────────────────────────────────────────────────────────────

app.use(cors());
// POST /api/v1/preview carries a page's HTML, so it gets its own larger body limit.
const jsonBody = express.json();
const previewBody = express.json({ limit: '2mb' });
// These routes carry a 2 MB image as base64 (~2.8 MB). Only they get the larger limit;
// a body over it is a validation error (422), like an image over 2 MB that fits.
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const MAX_IMAGES_PER_USER = 100;
const IMAGE_BODY_PATHS = new Set(['/api/v1/images', '/api/v1/ai/card-from-image']);
const imageBody = express.json({ limit: '3mb' });
const imageBodyOr422 = (req, res, next) => imageBody(req, res, (err) => {
  if (err && err.type === 'entity.too.large') return res.status(422).json({ error: 'Image too large (max 2 MB)' });
  next(err);
});
app.use((req, res, next) => {
  if (req.path === '/api/v1/preview') return previewBody(req, res, next);
  if (IMAGE_BODY_PATHS.has(req.path) && req.method === 'POST') return imageBodyOr422(req, res, next);
  return jsonBody(req, res, next);
});

app.use((req, res, next) => {
  // Public share tokens are the only key to a shared page, so they stay out of the logs.
  console.log(`[REQ] ${req.method} ${req.url.replace(/(\/public\/+)[^/?]*/i, '$1:token')}`);
  next();
});

// ── Database pool ─────────────────────────────────────────────────────────────

// DATABASE_URL wins (Render); otherwise the discrete DB_* variables are used.
const pool = new Pool(process.env.DATABASE_URL
  ? { connectionString: process.env.DATABASE_URL, max: 10 }
  : {
      host:     process.env.DB_HOST     || 'localhost',
      user:     process.env.DB_USER     || process.env.USER,
      password: process.env.DB_PASSWORD || '',
      database: process.env.DB_NAME     || 'sphir_dev',
      max:      10,
    });

// Lets queries keep MySQL-style `?` placeholders; they become $1, $2, ...
function query(sql, params = []) {
  let i = 0;
  return pool.query(sql.replace(/\?/g, () => `$${++i}`), params);
}

// ── Auth middleware ───────────────────────────────────────────────────────────

async function authenticate(req, res, next) {
  try {
    const authHeader = req.headers['authorization'];
    if (!authHeader?.startsWith('Bearer ')) {
      return res.status(401).json({ error: 'Missing Authorization header' });
    }

    const token  = authHeader.slice(7).trim();
    const uid    = req.headers['uid']    || '';

    // Guest bypass — uid field is optional for guests
    if (token === 'guest_token') {
      req.user = { id: null, uid: 'guest', first_name: 'Guest', last_name: '', is_guest: true };
      return next();
    }

    const { rows: [user] } = await query(
      'SELECT * FROM users WHERE token = ? AND uid = ?',
      [token, uid]
    );
    if (!user) return res.status(401).json({ error: 'Invalid or expired token' });

    req.user = user;
    next();
  } catch (err) {
    next(err);
  }
}

// Guests share one public token, so they may read (empty lists) but never write.
function requireUser(req, res, next) {
  if (req.user.is_guest) {
    return res.status(403).json({ error: 'Sign up to save Sphirs and cards' });
  }
  next();
}

// ── Helpers ───────────────────────────────────────────────────────────────────

const MAX_INT4 = 2147483647;

function isValidId(value) {
  const s = String(value);
  return /^[1-9]\d*$/.test(s) && Number(s) <= MAX_INT4;
}

const DEFAULT_FOLDER_NAME = 'Unfiled Cards';
const DEFAULT_FOLDER_ERROR = "Unfiled Cards can't be deleted or renamed";

// Absent or empty folder_id means "no folder"; anything else must be a folder the user owns.
async function folderAllowed(folderId, userId) {
  if (folderId === undefined || folderId === null || folderId === '') return true;
  if (!isValidId(folderId)) return false;
  const { rows } = await query(
    'SELECT 1 FROM folders WHERE id = ? AND user_id = ?', [folderId, userId]
  );
  return rows.length > 0;
}

// Only http(s) image URLs are stored; anything else becomes '' (no image).
function sanitizeImageUrl(raw) {
  if (typeof raw !== 'string' || raw.length > 2000) return '';
  try {
    const { protocol } = new URL(raw);
    return protocol === 'http:' || protocol === 'https:' ? raw : '';
  } catch {
    return '';
  }
}

function parseTags(raw) {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch { /* fall through */ }
    return raw.split(',').map(t => t.trim()).filter(Boolean);
  }
  return [];
}

// Display price such as "$29.99"; anything that is not a string is dropped.
function sanitizePrice(raw) {
  return typeof raw === 'string' ? raw.trim().slice(0, 50) : '';
}

// Site name such as "The Verge"; anything that is not a string is dropped.
function sanitizeSite(raw) {
  return typeof raw === 'string' ? raw.trim().slice(0, 100) : '';
}

// Publication date, kept only as a real YYYY-MM-DD calendar date (the format /preview returns).
function sanitizePublished(raw) {
  if (typeof raw !== 'string') return '';
  const value = raw.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return '';
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value ? value : '';
}

// folder_ids lists every collection of the card: the primary folder_id first, then the extras.
function formatBusiness(row) {
  const { extra_folder_ids, ...rest } = row;
  const extras = (extra_folder_ids || []).filter(id => id !== row.folder_id);
  return {
    ...rest,
    tags: parseTags(row.tags),
    folder_ids: row.folder_id ? [row.folder_id, ...extras] : extras,
  };
}

const BUSINESS_SELECT = `SELECT b.*, COALESCE(
    (SELECT array_agg(bf.folder_id ORDER BY bf.position) FROM business_folders bf WHERE bf.business_id = b.id),
    '{}') AS extra_folder_ids
  FROM businesses b`;

async function loadBusiness(id, userId) {
  const { rows: [row] } = await query(`${BUSINESS_SELECT} WHERE b.id = ? AND b.user_id = ?`, [id, userId]);
  return row && formatBusiness(row);
}

// Non-numeric or out-of-range ids can never match a row; answer 404 instead of a pg error.
app.param('id', (req, res, next, id) => {
  if (!isValidId(id)) return res.status(404).json({ error: 'Not found' });
  next();
});

// ═════════════════════════════════════════════════════════════════════════════
//  AUTH ENDPOINTS
// ═════════════════════════════════════════════════════════════════════════════

// POST /api/v1/auth/sign_in
app.post('/api/v1/auth/sign_in', async (req, res, next) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) {
      return res.status(422).json({ error: 'email and password are required' });
    }

    const { rows: [user] } = await query(
      'SELECT * FROM users WHERE email = ? AND is_guest = false', [email]
    );
    if (!user) return res.status(401).json({ error: 'Invalid credentials' });

    const valid = await bcrypt.compare(password, user.password_hash);
    if (!valid) return res.status(401).json({ error: 'Invalid credentials' });

    const tokenToUse  = user.token  || uuidv4();
    const clientToUse = user.client || uuidv4();
    const uidToUse    = user.email;

    if (!user.token) {
      await query(
        'UPDATE users SET token = ?, uid = ?, client = ? WHERE id = ?',
        [tokenToUse, uidToUse, clientToUse, user.id]
      );
    }

    res.json({
      token:      tokenToUse,
      uid:        uidToUse,
      client:     clientToUse,
      first_name: user.first_name,
      last_name:  user.last_name,
      username:   user.username || null,
    });
  } catch (err) { next(err); }
});

// POST /api/v1/auth  AND  /api/v1/auth/sign_up  (sign-up)
async function handleSignUp(req, res, next) {
  try {
    const { email, password, password_confirmation,
            first_name, last_name, account_type, domain } = req.body;

    if (!email || !password) {
      return res.status(422).json({ error: 'email and password are required' });
    }
    if (password_confirmation && password !== password_confirmation) {
      return res.status(422).json({ error: 'Passwords do not match' });
    }

    const { rows: [existing] } = await query(
      'SELECT id FROM users WHERE email = ?', [email]
    );
    if (existing) return res.status(422).json({ error: 'Email already registered' });

    const hash   = await bcrypt.hash(password, 10);
    const token  = uuidv4();
    const client = uuidv4();
    const uid    = email;

    // One statement, so a user never exists without the default collection.
    await query(
      `WITH u AS (
         INSERT INTO users (email, password_hash, first_name, last_name, token, uid, client, is_guest)
         VALUES (?,?,?,?,?,?,?,false) RETURNING id)
       INSERT INTO folders (user_id, name, description, privacy, is_default)
       SELECT id, ?, '', 'private', true FROM u`,
      [email, hash, first_name || '', last_name || '', token, uid, client, DEFAULT_FOLDER_NAME]
    );

    res.status(201).json({
      token,
      uid,
      client,
      first_name: first_name || '',
      last_name:  last_name  || '',
      username:   null,
    });
  } catch (err) { next(err); }
}

app.post('/api/v1/auth',         handleSignUp);
app.post('/api/v1/auth/sign_up', handleSignUp);

// GET /api/v1/auth/guest  — returns a static guest token; no account needed
app.get('/api/v1/auth/guest', (_req, res) => {
  res.json({ token: 'guest_token', uid: 'guest', client: 'guest' });
});

// DELETE /api/v1/auth/sign_out
app.delete('/api/v1/auth/sign_out', authenticate, async (req, res, next) => {
  try {
    if (!req.user.is_guest) {
      await query(
        'UPDATE users SET token = NULL, uid = NULL, client = NULL WHERE id = ?',
        [req.user.id]
      );
    }
    res.json({ success: true });
  } catch (err) { next(err); }
});

// DELETE /api/v1/auth
app.delete('/api/v1/auth', authenticate, requireUser, async (req, res, next) => {
  try {
    const { password } = req.body || {};
    if (typeof password !== 'string' || !password) {
      return res.status(422).json({ error: 'Incorrect password' });
    }

    const valid = req.user.password_hash && await bcrypt.compare(password, req.user.password_hash);
    if (!valid) {
      return res.status(422).json({ error: 'Incorrect password' });
    }

    await query('DELETE FROM users WHERE id = ?', [req.user.id]);
    res.json({ success: true });
  } catch (err) { next(err); }
});

// ═════════════════════════════════════════════════════════════════════════════
//  FOLDERS (Collections)
// ═════════════════════════════════════════════════════════════════════════════

// GET /api/v1/folders
app.get('/api/v1/folders', authenticate, async (req, res, next) => {
  try {
    if (req.user.is_guest) return res.json([]);
    const { rows } = await query(
      'SELECT * FROM folders WHERE user_id = ? ORDER BY created_at ASC, id ASC',
      [req.user.id]
    );
    res.json(rows);
  } catch (err) { next(err); }
});

// POST /api/v1/folders
app.post('/api/v1/folders', authenticate, requireUser, async (req, res, next) => {
  try {
    const { name, description = '', privacy = 'private' } = req.body;
    if (!name) return res.status(422).json({ error: 'name is required' });

    const { rows: [row] } = await query(
      'INSERT INTO folders (user_id, name, description, privacy) VALUES (?,?,?,?) RETURNING *',
      [req.user.id, name, description, privacy]
    );
    res.status(201).json(row);
  } catch (err) { next(err); }
});

// PUT /api/v1/folders/:id
app.put('/api/v1/folders/:id', authenticate, requireUser, async (req, res, next) => {
  try {
    const { id } = req.params;
    const { name, description, privacy } = req.body;
    const { rows: [current] } = await query(
      'SELECT * FROM folders WHERE id = ? AND user_id = ?',
      [id, req.user.id]
    );
    if (!current) return res.status(404).json({ error: 'Folder not found' });
    if (current.is_default && name !== undefined && name !== null && name !== current.name) {
      return res.status(409).json({ error: DEFAULT_FOLDER_ERROR });
    }
    const { rows: [row] } = await query(
      `UPDATE folders SET
         name        = COALESCE(?, name),
         description = COALESCE(?, description),
         privacy     = COALESCE(?, privacy)
       WHERE id = ? AND user_id = ? RETURNING *`,
      [name, description, privacy, id, req.user.id]
    );
    if (!row) return res.status(404).json({ error: 'Folder not found' });
    res.json(row);
  } catch (err) { next(err); }
});

// DELETE /api/v1/folders/:id
// Cards whose primary collection this was are never orphaned: a card with another collection
// gets the first one as primary, any other card moves to the user's default collection.
app.delete('/api/v1/folders/:id', authenticate, requireUser, async (req, res, next) => {
  const { id } = req.params;
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    const { rows: [folder] } = await client.query(
      'SELECT id, is_default FROM folders WHERE id = $1 AND user_id = $2 FOR UPDATE', [id, req.user.id]
    );
    if (!folder) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Folder not found' });
    }
    if (folder.is_default) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: DEFAULT_FOLDER_ERROR });
    }
    // A promoted extra is the primary now, so it also leaves the extras table.
    await client.query(
      `WITH promoted AS (
         UPDATE businesses b SET folder_id = x.fid
         FROM (SELECT b2.id AS bid,
                      (SELECT bf.folder_id FROM business_folders bf
                        WHERE bf.business_id = b2.id AND bf.folder_id <> $1
                        ORDER BY bf.position, bf.folder_id LIMIT 1) AS fid
               FROM businesses b2 WHERE b2.folder_id = $1 AND b2.user_id = $2) x
         WHERE b.id = x.bid AND x.fid IS NOT NULL
         RETURNING b.id, b.folder_id)
       DELETE FROM business_folders bf USING promoted p
       WHERE bf.business_id = p.id AND bf.folder_id = p.folder_id`,
      [id, req.user.id]
    );
    await client.query(
      `UPDATE businesses SET folder_id = (SELECT id FROM folders WHERE user_id = $2 AND is_default)
       WHERE folder_id = $1 AND user_id = $2`,
      [id, req.user.id]
    );
    await client.query("DELETE FROM related_links WHERE target_kind = 'collection' AND target_id = $1 AND user_id = $2", [id, req.user.id]);
    await client.query('DELETE FROM folders WHERE id = $1 AND user_id = $2', [id, req.user.id]);
    await client.query('COMMIT');
    res.json({ success: true });
  } catch (err) {
    await client?.query('ROLLBACK').catch(() => {});
    next(err);
  } finally {
    client?.release();
  }
});

// ═════════════════════════════════════════════════════════════════════════════
//  BUSINESSES (Cards)
// ═════════════════════════════════════════════════════════════════════════════

// GET /api/v1/users/get_businesses
app.get('/api/v1/users/get_businesses', authenticate, async (req, res, next) => {
  try {
    if (req.user.is_guest) return res.json([]);

    const page    = Math.max(1, parseInt(req.query.page    || '1',  10));
    const perPage = Math.min(100, parseInt(req.query.per_page || '50', 10));
    const offset  = (page - 1) * perPage;

    const { rows } = await query(
      `${BUSINESS_SELECT} WHERE b.user_id = ? AND b.clip_expires_at IS NULL ORDER BY b.created_at DESC, b.id DESC LIMIT ? OFFSET ?`,
      [req.user.id, perPage, offset]
    );
    res.json(rows.map(formatBusiness));
  } catch (err) { next(err); }
});

const CLIP_LIFETIME = '30 days';

// Deletes expired clips with the same cleanup as DELETE /businesses/:id; userId limits it to one user.
async function sweepExpiredClips(userId = null) {
  let client;
  let removed = [];
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    const { rows: expired } = await client.query(
      `SELECT id FROM businesses
       WHERE clip_expires_at <= now() AND ($1::int IS NULL OR user_id = $1)
       FOR UPDATE SKIP LOCKED`, [userId]);
    const ids = expired.map(r => r.id);
    if (ids.length) {
      await client.query(
        "DELETE FROM related_links WHERE card_id = ANY($1::int[]) OR (target_kind = 'card' AND target_id = ANY($1::int[]))", [ids]);
      ({ rows: removed } = await client.query(
        'DELETE FROM businesses WHERE id = ANY($1::int[]) RETURNING og_image, user_id', [ids]));
    }
    await client.query('COMMIT');
  } catch (err) {
    await client?.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client?.release();
  }
  for (const row of removed) {
    try {
      await deleteImageIfOrphan(row.og_image, row.user_id);
    } catch (cleanupErr) {
      console.warn(`[images] orphan cleanup failed: ${cleanupErr?.message || cleanupErr}`);
    }
  }
  return removed.length;
}

// GET /api/v1/clips — the user's live clips, newest first. Expired ones are deleted first.
app.get('/api/v1/clips', authenticate, async (req, res, next) => {
  try {
    if (req.user.is_guest) return res.json([]);
    await sweepExpiredClips(req.user.id);
    const { rows } = await query(
      `${BUSINESS_SELECT} WHERE b.user_id = ? AND b.clip_expires_at IS NOT NULL ORDER BY b.created_at DESC, b.id DESC`,
      [req.user.id]
    );
    res.json(rows.map(formatBusiness));
  } catch (err) { next(err); }
});

// Content kind S3: a key from the S2 list, null to clear, or omitted.
function contentKindAllowed(kind) {
  return kind === undefined || kind === null || aiCard.CONTENT_KINDS.includes(kind);
}

// POST /api/v1/businesses
app.post('/api/v1/businesses', authenticate, requireUser, async (req, res, next) => {
  try {
    const { title, description = '', website = '', email = '',
            tags = [], folder_id = null, og_image, price, site, published, is_private, content_kind, clip } = req.body;
    if (!title) return res.status(422).json({ error: 'title is required' });
    const isClip = clip === true;
    if (isClip && folder_id) return res.status(422).json({ error: 'A clip cannot be in a collection' });
    if (!contentKindAllowed(content_kind)) return res.status(400).json({ error: 'Invalid content_kind' });
    if (!(await folderAllowed(folder_id, req.user.id))) {
      return res.status(422).json({ error: 'Folder not found' });
    }

    const tagsJson = JSON.stringify(parseTags(tags));

    let ogImageUrl = sanitizeImageUrl(og_image);
    if (isInstagramCdnUrl(ogImageUrl)) {
      ogImageUrl = (await copyInstagramCover(ogImageUrl, req.user.id, req)) || ogImageUrl;
    }

    const { rows: [row] } = await query(
      `INSERT INTO businesses (user_id, folder_id, title, description, website, email, tags, og_image, price, link_key, site, published, is_private, content_kind, clip_expires_at)
       VALUES (?, CASE WHEN ?::boolean THEN NULL ELSE COALESCE(?::int, (SELECT id FROM folders WHERE user_id = ? AND is_default)) END,
               ?,?,?,?,?,?,?,?,?,?,?,?,
               CASE WHEN ?::boolean THEN now() + ?::interval END) RETURNING *`,
      // A new card is private unless the client explicitly sends false (card privacy S1).
      // A clip goes in no collection and expires after CLIP_LIFETIME.
      [req.user.id, isClip, folder_id || null, req.user.id, shorten(title, MAX_TITLE), description, website, email, tagsJson, ogImageUrl, sanitizePrice(price), linkKey(website), sanitizeSite(site), sanitizePublished(published), is_private !== false, content_kind ?? null, isClip, CLIP_LIFETIME]
    );
    res.status(201).json(formatBusiness(row));
  } catch (err) { next(err); }
});

// PUT /api/v1/businesses/:id
app.put('/api/v1/businesses/:id', authenticate, requireUser, async (req, res, next) => {
  try {
    const { id } = req.params;
    const { title, description, website, email, tags, folder_id, og_image, price, site, published, is_private, content_kind } = req.body;
    if (!contentKindAllowed(content_kind)) return res.status(400).json({ error: 'Invalid content_kind' });
    if (!(await folderAllowed(folder_id, req.user.id))) {
      return res.status(422).json({ error: 'Folder not found' });
    }
    const tagsJson = tags !== undefined ? JSON.stringify(parseTags(tags)) : undefined;
    // undefined keeps the stored image; '' (or an invalid URL) removes it.
    let ogImage  = og_image !== undefined ? sanitizeImageUrl(og_image) : undefined;
    const priceVal = price !== undefined ? sanitizePrice(price) : undefined;
    const siteVal = site !== undefined ? sanitizeSite(site) : undefined;
    const publishedVal = published !== undefined ? sanitizePublished(published) : undefined;
    // Only a website string changes the key; null keeps the stored website, so it keeps the key.
    const linkKeyVal = typeof website === 'string' ? linkKey(website) : undefined;

    const { rows: [cur] } = await query(
      'SELECT og_image FROM businesses WHERE id = ? AND user_id = ?',
      [id, req.user.id]
    );
    // Copy only for an existing card of this user, so a 404 never leaves a stored image behind.
    if (cur && og_image !== undefined && isInstagramCdnUrl(ogImage)) {
      ogImage = (await copyInstagramCover(ogImage, req.user.id, req)) || ogImage;
    }

    await query(
      `UPDATE businesses SET
         title       = COALESCE(?, title),
         description = COALESCE(?, description),
         website     = COALESCE(?, website),
         email       = COALESCE(?, email),
         tags        = COALESCE(?, tags),
         folder_id   = COALESCE(?, folder_id),
         -- A collection turns a clip into a True Card.
         clip_expires_at = CASE WHEN ?::int IS NULL THEN clip_expires_at END,
         og_image    = COALESCE(?, og_image),
         price       = COALESCE(?, price),
         link_key    = COALESCE(?, link_key),
         site        = COALESCE(?, site),
         published   = COALESCE(?, published),
         is_private  = COALESCE(?, is_private),
         -- Omitted keeps the kind; null clears it.
         content_kind = CASE WHEN ?::boolean THEN ?::text ELSE content_kind END
       WHERE id = ? AND user_id = ?`,
      // Only a boolean changes the lock; anything else keeps it.
      [typeof title === 'string' ? shorten(title, MAX_TITLE) : title, description, website, email, tagsJson, folder_id || null, folder_id || null, ogImage, priceVal, linkKeyVal, siteVal, publishedVal, typeof is_private === 'boolean' ? is_private : null, content_kind !== undefined, content_kind ?? null, id, req.user.id]
    );
    const card = await loadBusiness(id, req.user.id);
    if (!card) return res.status(404).json({ error: 'Business not found' });

    if (og_image !== undefined && cur && cur.og_image !== card.og_image) {
      try {
        await deleteImageIfOrphan(cur.og_image, req.user.id);
      } catch (cleanupErr) {
        console.warn(`[images] orphan cleanup failed: ${cleanupErr?.message || cleanupErr}`);
      }
    }

    res.json(card);
  } catch (err) { next(err); }
});

// PUT /api/v1/businesses/:id/folders  { folder_ids: [primary, ...extras] }
// Replaces every collection of the card in one transaction; [] moves it to the user's Unfiled Cards (S4).
app.put('/api/v1/businesses/:id/folders', authenticate, requireUser, async (req, res, next) => {
  const { id } = req.params;
  const raw = req.body?.folder_ids;
  if (!Array.isArray(raw) || raw.length > 50 || !raw.every(isValidId)) {
    return res.status(422).json({ error: 'folder_ids must be a list of folder ids' });
  }
  const folderIds = [...new Set(raw.map(Number))];
  let client;
  try {
    client = await pool.connect();
    if (!folderIds.length) {
      const { rows: [unfiled] } = await client.query(
        'SELECT id FROM folders WHERE user_id = $1 AND is_default', [req.user.id]
      );
      if (unfiled) folderIds.push(unfiled.id);
    }
    const { rows: owned } = await client.query(
      'SELECT id FROM folders WHERE user_id = $1 AND id = ANY($2::int[])', [req.user.id, folderIds]
    );
    if (owned.length !== folderIds.length) return res.status(422).json({ error: 'Folder not found' });

    await client.query('BEGIN');
    const updated = await client.query(
      // Saving to collections turns a clip into a True Card.
      'UPDATE businesses SET folder_id = $1, clip_expires_at = NULL WHERE id = $2 AND user_id = $3', [folderIds[0] ?? null, id, req.user.id]
    );
    if (!updated.rowCount) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Business not found' });
    }
    await client.query('DELETE FROM business_folders WHERE business_id = $1', [id]);
    for (const [position, folderId] of folderIds.slice(1).entries()) {
      await client.query(
        'INSERT INTO business_folders (business_id, folder_id, position) VALUES ($1, $2, $3)', [id, folderId, position]
      );
    }
    await client.query('COMMIT');
    res.json(await loadBusiness(id, req.user.id));
  } catch (err) {
    await client?.query('ROLLBACK').catch(() => {});
    next(err);
  } finally {
    client?.release();
  }
});

// DELETE /api/v1/businesses/:id
app.delete('/api/v1/businesses/:id', authenticate, requireUser, async (req, res, next) => {
  let client;
  try {
    const { id } = req.params;
    client = await pool.connect();
    await client.query('BEGIN');
    const { rows: [business] } = await client.query(
      'SELECT id FROM businesses WHERE id = $1 AND user_id = $2 FOR UPDATE',
      [id, req.user.id]
    );
    if (!business) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Business not found' });
    }
    await client.query(
      "DELETE FROM related_links WHERE user_id = $1 AND (card_id = $2 OR (target_kind = 'card' AND target_id = $2))",
      [req.user.id, id]
    );
    const result = await client.query(
      'DELETE FROM businesses WHERE id = $1 AND user_id = $2 RETURNING og_image',
      [id, req.user.id]
    );
    if (!result.rowCount) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Business not found' });
    }
    await client.query('COMMIT');
    try {
      await deleteImageIfOrphan(result.rows[0].og_image, req.user.id);
    } catch (cleanupErr) {
      console.warn(`[images] orphan cleanup failed: ${cleanupErr?.message || cleanupErr}`);
    }
    res.json({ success: true });
  } catch (err) {
    await client?.query('ROLLBACK').catch(() => {});
    next(err);
  } finally {
    client?.release();
  }
});

// ── URL Preview ───────────────────────────────────────────────────────────────

// The server must never fetch its own network: loopback, private, link-local
// (cloud metadata), CGNAT, multicast and reserved ranges are refused.
const blockedAddresses = new net.BlockList();
for (const [addr, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) blockedAddresses.addSubnet(addr, prefix, 'ipv4');
for (const [addr, prefix] of [
  ['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8], ['64:ff9b::', 96],
]) blockedAddresses.addSubnet(addr, prefix, 'ipv6');

function isBlockedAddress(address) {
  const ip = address.replace(/^\[|\]$/g, '');
  const mapped = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  if (mapped) return blockedAddresses.check(mapped[1], 'ipv4');
  if (net.isIPv4(ip)) return blockedAddresses.check(ip, 'ipv4');
  if (net.isIPv6(ip)) return blockedAddresses.check(ip, 'ipv6');
  return false;
}

// Checks the resolved address at connect time, so DNS rebinding cannot slip past.
function safeLookup(hostname, options, callback) {
  dns.lookup(hostname, options, (err, address, family) => {
    if (err) return callback(err);
    const list = Array.isArray(address) ? address : [{ address }];
    if (list.some(a => isBlockedAddress(a.address))) {
      return callback(Object.assign(new Error('Blocked address'), { code: 'EBLOCKED' }));
    }
    callback(null, address, family);
  });
}

// IP-literal hosts skip DNS lookup, so they are checked directly (also on each redirect).
function assertPublicUrl(rawUrl) {
  const parsed = new URL(rawUrl);
  if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('Unsupported protocol');
  if (isBlockedAddress(parsed.hostname)) throw new Error('Blocked address');
  return parsed;
}

const previewAgents = {
  httpAgent:  new http.Agent({ lookup: safeLookup }),
  httpsAgent: new https.Agent({ lookup: safeLookup }),
};

// Card privacy S3: who besides the owner may see card `b`. The card must be unlocked and sit in
// one of the owner's public collections (primary or extra). 'connections' needs followers (P6),
// which do not exist yet, so it never grants access.
const VISIBLE_TO_OTHERS = `(b.hidden_at IS NULL AND NOT b.is_private AND EXISTS (
  SELECT 1 FROM folders f
  WHERE f.user_id = b.user_id AND f.privacy = 'public' AND f.hidden_at IS NULL
    AND (f.id = b.folder_id
         OR f.id IN (SELECT bf.folder_id FROM business_folders bf WHERE bf.business_id = b.id))))`;

// The count covers every non-hidden user's cards (plus the viewer's own); the details come only from the
// viewer's own card or a card visible to others. Without one the result is { count } alone.
// Cards of someone in a block with the viewer, in either direction, count for nothing (S2).
async function lookupSavedLink(url, viewerId) {
  try {
    const key = linkKey(url);
    if (!key) return null;
    const { rows } = await query(
      `SELECT count(DISTINCT b.user_id)::int AS count
       FROM businesses b
       WHERE b.link_key = ?
         AND (b.user_id = ?
              OR (b.hidden_at IS NULL
                  AND (b.folder_id IS NULL OR EXISTS (SELECT 1 FROM folders f WHERE f.id = b.folder_id AND f.hidden_at IS NULL))))
         AND ${notBlockedSql('?', 'b.user_id')}`,
      [key, viewerId, viewerId, viewerId]
    );
    const count = rows[0]?.count || 0;
    if (count > 0) {
      const { rows: [recent] } = await query(
        `SELECT b.title, b.description, b.tags, b.og_image, b.price, b.content_kind
         FROM businesses b
         WHERE b.link_key = ? AND (b.user_id = ? OR ${VISIBLE_TO_OTHERS})
           AND ${notBlockedSql('?', 'b.user_id')}
         ORDER BY (b.user_id = ?) DESC, b.created_at DESC, b.id DESC
         LIMIT 1`,
        [key, viewerId, viewerId, viewerId, viewerId]
      );
      if (!recent) return { count };
      // The card type lives in a "_<type>" tag.
      const typeTag = parseTags(recent.tags).find(t => typeof t === 'string' && t.length > 1 && t.startsWith('_'));
      return {
        count,
        title: recent.title,
        description: recent.description,
        type: typeTag ? typeTag.slice(1) : '',
        image: recent.og_image && recent.og_image.includes('/api/v1/images/') ? '' : recent.og_image,
        price: recent.price,
        content_kind: recent.content_kind,
      };
    }
    return null;
  } catch (err) {
    console.warn(`[preview] saved-link lookup failed: ${err?.message || err}`);
    return null;
  }
}

// ── Public share link (odd/tasks/public-share-link.md) ────────────────────────

const SHARE_TOKEN = /^[A-Za-z0-9_-]{22}$/;
const newShareToken = () => crypto.randomBytes(16).toString('base64url');

// S4: "Saul D." from the owner's names; never any other account data.
function sharedBy(first, last) {
  const name = (first || '').trim();
  if (!name) return null;
  const [initial = ''] = [...(last || '').trim().toUpperCase()];
  return initial ? `${name} ${initial}.` : name;
}

// S5: the only card fields a public page receives.
function publicCard(row) {
  const tags = parseTags(row.tags).filter(t => typeof t === 'string');
  const typeTag = tags.find(t => t.length > 1 && t.startsWith('_'));
  return {
    title: row.title,
    description: row.description,
    type: typeTag ? typeTag.slice(1) : '',
    content_kind: row.content_kind,
    url: row.website,
    image: row.og_image,
    price: row.price,
    site: row.site,
    published: row.published,
    tags: tags.filter(t => !t.startsWith('_')),
  };
}

const PUBLIC_CARD_COLUMNS = 'b.title, b.description, b.tags, b.content_kind, b.website, b.og_image, b.price, b.site, b.published';

// What the owner's share dialog needs: is the item visible to others now, and for a card that
// no public collection holds, the primary collection that make_public would open (S3).
async function shareState(db, kind, id, userId) {
  if (kind === 'collection') {
    const { rows: [f] } = await db.query(
      'SELECT share_token, privacy, hidden_at FROM folders WHERE id = $1 AND user_id = $2', [id, userId]);
    return f && { token: f.share_token, visible: f.privacy === 'public' && f.hidden_at === null, collection: null };
  }
  const { rows: [b] } = await db.query(
    `SELECT b.share_token, ${VISIBLE_TO_OTHERS} AS visible,
            EXISTS (SELECT 1 FROM folders f WHERE f.user_id = b.user_id AND f.privacy = 'public'
                    AND (f.id = b.folder_id OR f.id IN (SELECT bf.folder_id FROM business_folders bf WHERE bf.business_id = b.id))) AS in_public,
            p.id AS primary_id, p.name AS primary_name
     FROM businesses b LEFT JOIN folders p ON p.id = b.folder_id AND p.user_id = b.user_id
     WHERE b.id = $1 AND b.user_id = $2`, [id, userId]);
  if (!b) return null;
  const collection = !b.in_public && b.primary_id ? { id: b.primary_id, name: b.primary_name } : null;
  return { token: b.share_token, visible: b.visible, collection };
}

// POST /api/v1/share { kind: 'card'|'collection', id, make_public? }
// Owner only. Returns the item's stable token (created on first share) and whether it is visible.
// make_public: true opens a collection, or unlocks a card and opens its primary collection when
// none of its collections is public (S3).
app.post('/api/v1/share', authenticate, requireUser, async (req, res, next) => {
  const { kind, id, make_public } = req.body || {};
  if (kind !== 'card' && kind !== 'collection') {
    return res.status(422).json({ error: 'kind must be card or collection' });
  }
  if (make_public !== undefined && make_public !== true) {
    return res.status(422).json({ error: 'make_public must be true' });
  }
  if (!['number', 'string'].includes(typeof id) || !isValidId(id)) return res.status(404).json({ error: 'Not found' });
  const table = kind === 'card' ? 'businesses' : 'folders';
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    const { rows: [owned] } = await client.query(
      `SELECT ${kind === 'card' ? 'clip_expires_at' : 'NULL'} AS clip_expires_at FROM ${table} WHERE id = $1 AND user_id = $2 FOR UPDATE`,
      [id, req.user.id]);
    if (!owned) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Not found' });
    }
    if (owned.clip_expires_at) {
      await client.query('ROLLBACK');
      return res.status(422).json({ error: 'Save the clip to a collection before sharing it' });
    }
    if (make_public === true) {
      if (kind === 'collection') {
        await client.query("UPDATE folders SET privacy = 'public' WHERE id = $1 AND user_id = $2", [id, req.user.id]);
      } else {
        const before = await shareState(client, kind, id, req.user.id);
        await client.query('UPDATE businesses SET is_private = false WHERE id = $1 AND user_id = $2', [id, req.user.id]);
        if (before.collection) {
          await client.query("UPDATE folders SET privacy = 'public' WHERE id = $1 AND user_id = $2",
            [before.collection.id, req.user.id]);
        }
      }
    }
    await client.query(
      `UPDATE ${table} SET share_token = COALESCE(share_token, $1) WHERE id = $2 AND user_id = $3`,
      [newShareToken(), id, req.user.id]);
    const state = await shareState(client, kind, id, req.user.id);
    await client.query('COMMIT');
    res.json(state);
  } catch (err) {
    await client?.query('ROLLBACK').catch(() => {});
    next(err);
  } finally {
    client?.release();
  }
});

// GET /api/v1/public/:token — no login. A visible card or a public collection with its unlocked
// cards, whitelisted (S5). Unknown, malformed and private tokens get the same 404 (S2).
app.get('/api/v1/public/:token', async (req, res, next) => {
  const notFound = () => res.status(404).json({ error: 'Not found' });
  const { token } = req.params;
  if (!SHARE_TOKEN.test(token)) return notFound();
  try {
    const { rows: [card] } = await query(
      `SELECT ${PUBLIC_CARD_COLUMNS}, u.first_name, u.last_name
       FROM businesses b JOIN users u ON u.id = b.user_id
       WHERE b.share_token = ? AND ${VISIBLE_TO_OTHERS}`, [token]);
    if (card) {
      return res.json({ kind: 'card', card: publicCard(card), shared_by: sharedBy(card.first_name, card.last_name) });
    }
    const { rows: [folder] } = await query(
      `SELECT f.id, f.name, f.description, u.first_name, u.last_name
       FROM folders f JOIN users u ON u.id = f.user_id
       WHERE f.share_token = ? AND f.privacy = 'public' AND f.hidden_at IS NULL`, [token]);
    if (!folder) return notFound();
    const { rows: cards } = await query(
      `SELECT ${PUBLIC_CARD_COLUMNS}
       FROM businesses b
       WHERE b.hidden_at IS NULL AND NOT b.is_private AND b.user_id = (SELECT user_id FROM folders WHERE id = ?)
         AND (b.folder_id = ? OR b.id IN (SELECT bf.business_id FROM business_folders bf WHERE bf.folder_id = ?))
       ORDER BY b.created_at DESC, b.id DESC`, [folder.id, folder.id, folder.id]);
    res.json({
      kind: 'collection',
      collection: {
        name: folder.name,
        description: folder.description,
        card_count: cards.length,
        cards: cards.map(publicCard),
      },
      shared_by: sharedBy(folder.first_name, folder.last_name),
    });
  } catch (err) { next(err); }
});

// ── Related cards & collections (S3, S4, S6) ──────────────────────────────────

function cardTypeFromTags(tags) {
  const typeTag = parseTags(tags).find(t => typeof t === 'string' && t.length > 1 && t.startsWith('_'));
  return typeTag ? typeTag.slice(1) : null;
}

function isScalarValidId(value) {
  return ['number', 'string'].includes(typeof value) && isValidId(value);
}

async function ownsItem(db, kind, id, userId, lock = false) {
  const table = kind === 'card' ? 'businesses' : 'folders';
  const suffix = lock ? ' FOR SHARE' : '';
  const { rows } = await db.query(`SELECT id FROM ${table} WHERE id = $1 AND user_id = $2${suffix}`, [id, userId]);
  return rows.length > 0;
}

// Card<->card links are bidirectional and stored once with the smaller id first.
function canonicalRelatedPair(cardId, targetKind, targetId) {
  if (targetKind === 'card' && cardId > targetId) return [targetId, cardId];
  return [cardId, targetId];
}

async function validateRelatedMutation(db, body, userId, { lock = false } = {}) {
  const { card_id, target_kind, target_id } = body || {};
  if (target_kind !== 'card' && target_kind !== 'collection') {
    return { status: 422, body: { error: 'target_kind must be card or collection' } };
  }
  if (!isScalarValidId(card_id) || !isScalarValidId(target_id)) {
    return { status: 404, body: { error: 'Not found' } };
  }
  const cardId = Number(card_id);
  const targetId = Number(target_id);
  if (target_kind === 'card' && cardId === targetId) {
    return { status: 422, body: { error: 'A card cannot be linked to itself' } };
  }
  const [storedCardId, storedTargetId] = canonicalRelatedPair(cardId, target_kind, targetId);
  if (!(await ownsItem(db, 'card', storedCardId, userId, lock)) || !(await ownsItem(db, target_kind, storedTargetId, userId, lock))) {
    return { status: 404, body: { error: 'Not found' } };
  }
  const cardIds = target_kind === 'card' ? [cardId, targetId] : [cardId];
  const { rows: clips } = await db.query(
    'SELECT 1 FROM businesses WHERE id = ANY($1::int[]) AND clip_expires_at IS NOT NULL', [cardIds]);
  if (clips.length) return { status: 422, body: { error: 'Save the clip to a collection before relating it' } };
  return { cardId, targetKind: target_kind, targetId, storedCardId, storedTargetId };
}

// GET /api/v1/related?kind=card|collection&id=<id>
app.get('/api/v1/related', authenticate, requireUser, async (req, res, next) => {
  const { kind, id } = req.query;
  if (kind !== 'card' && kind !== 'collection') {
    return res.status(422).json({ error: 'kind must be card or collection' });
  }
  if (!isScalarValidId(id)) {
    return res.status(404).json({ error: 'Not found' });
  }
  const itemId = Number(id);
  try {
    if (!(await ownsItem(pool, kind, itemId, req.user.id))) {
      return res.status(404).json({ error: 'Not found' });
    }
    const { rows } = kind === 'card'
      ? await pool.query(
          `SELECT 'card' AS kind, b.id, b.title, b.og_image, b.tags, rl.created_at
             FROM related_links rl
             JOIN businesses b ON b.id = CASE WHEN rl.card_id = $1 THEN rl.target_id ELSE rl.card_id END
            WHERE rl.user_id = $2 AND rl.target_kind = 'card'
              AND (rl.card_id = $1 OR rl.target_id = $1) AND b.user_id = $2
           UNION ALL
           SELECT 'collection' AS kind, f.id, f.name AS title, NULL AS og_image, '[]'::jsonb AS tags, rl.created_at
             FROM related_links rl
             JOIN folders f ON f.id = rl.target_id
            WHERE rl.user_id = $2 AND rl.card_id = $1 AND rl.target_kind = 'collection' AND f.user_id = $2
           ORDER BY created_at DESC, kind, id`,
          [itemId, req.user.id]
        )
      : await pool.query(
          `SELECT 'card' AS kind, b.id, b.title, b.og_image, b.tags, rl.created_at
             FROM related_links rl
             JOIN businesses b ON b.id = rl.card_id
            WHERE rl.user_id = $2 AND rl.target_kind = 'collection' AND rl.target_id = $1 AND b.user_id = $2
            ORDER BY rl.created_at DESC, b.id`,
          [itemId, req.user.id]
        );

    res.json({
      related: rows.map(row => ({
        kind: row.kind,
        id: row.id,
        title: row.title,
        image: row.kind === 'collection' ? null : (row.og_image || null),
        card_type: row.kind === 'collection' ? null : cardTypeFromTags(row.tags),
      })),
    });
  } catch (err) { next(err); }
});

// POST /api/v1/related { card_id, target_kind, target_id }
app.post('/api/v1/related', authenticate, requireUser, async (req, res, next) => {
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    const { rows: userRows } = await client.query(
      'SELECT id FROM users WHERE id = $1 FOR KEY SHARE',
      [req.user.id]
    );
    if (userRows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Not found' });
    }
    const check = await validateRelatedMutation(client, req.body, req.user.id, { lock: true });
    if (check.status) {
      await client.query('ROLLBACK');
      return res.status(check.status).json(check.body);
    }

    const { rows: [created] } = await client.query(
      `INSERT INTO related_links (user_id, card_id, target_kind, target_id)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (card_id, target_kind, target_id) DO NOTHING
       RETURNING *`,
      [req.user.id, check.storedCardId, check.targetKind, check.storedTargetId]
    );
    if (created) {
      await client.query('COMMIT');
      return res.status(201).json({ link: created });
    }

    const { rows: [existing] } = await client.query(
      `SELECT * FROM related_links
        WHERE user_id = $1 AND card_id = $2 AND target_kind = $3 AND target_id = $4`,
      [req.user.id, check.storedCardId, check.targetKind, check.storedTargetId]
    );
    await client.query('COMMIT');
    res.status(200).json({ link: existing });
  } catch (err) {
    await client?.query('ROLLBACK').catch(() => {});
    next(err);
  } finally {
    client?.release();
  }
});

// DELETE /api/v1/related { card_id, target_kind, target_id }
app.delete('/api/v1/related', authenticate, requireUser, async (req, res, next) => {
  try {
    const check = await validateRelatedMutation(pool, req.body, req.user.id);
    if (check.status) return res.status(check.status).json(check.body);

    await pool.query(
      `DELETE FROM related_links
        WHERE user_id = $1 AND card_id = $2 AND target_kind = $3 AND target_id = $4`,
      [req.user.id, check.storedCardId, check.targetKind, check.storedTargetId]
    );
    res.status(204).end();
  } catch (err) { next(err); }
});

// ── Users & Follows (Followers P6a T1) ────────────────────────────────────────

const USERNAME_RE = /^[a-z0-9_.]{3,30}$/;

function normalizeUsername(raw) {
  if (typeof raw !== 'string') return null;
  const cleaned = (raw.startsWith('@') ? raw.slice(1) : raw).toLowerCase();
  return USERNAME_RE.test(cleaned) ? cleaned : null;
}

function displayName(first, last) {
  return [first, last].map(s => (s || '').trim()).filter(Boolean).join(' ');
}

async function findUserByUsername(db, rawUsername) {
  const username = normalizeUsername(rawUsername);
  if (!username) return null;
  const { rows: [user] } = await db.query(
    'SELECT id, username, first_name, last_name FROM users WHERE lower(username) = $1 AND is_guest = false',
    [username]
  );
  return user || null;
}

// PUT /api/v1/users/me/username { username }
app.put('/api/v1/users/me/username', authenticate, requireUser, async (req, res, next) => {
  const username = normalizeUsername(req.body?.username);
  if (!username) {
    return res.status(422).json({ error: 'Username must be 3-30 characters using a-z, 0-9, _ or .' });
  }
  try {
    const { rows: [updated] } = await query(
      'UPDATE users SET username = ? WHERE id = ? RETURNING username',
      [username, req.user.id]
    );
    if (!updated) return res.status(401).json({ error: 'Invalid or expired token' });
    res.json({ username: updated.username });
  } catch (err) {
    if (err?.code === '23505') {
      return res.status(409).json({ error: 'Username is already taken' });
    }
    next(err);
  }
});

// GET /api/v1/users/me — the caller's own username and display name
app.get('/api/v1/users/me', authenticate, requireUser, (req, res) => {
  res.json({
    username: req.user.username || null,
    display_name: displayName(req.user.first_name, req.user.last_name),
  });
});

// Shared block check for routes taking another user's username, and shared SQL condition for lists.
async function isBlockedBetween(db, userA, userB) {
  if (!userA || !userB || userA === userB) return false;
  const { rows } = await db.query(
    'SELECT 1 FROM blocks WHERE (blocker_id = $1 AND blocked_id = $2) OR (blocker_id = $2 AND blocked_id = $1) LIMIT 1',
    [userA, userB]
  );
  return rows.length > 0;
}

function notBlockedSql(viewerParam, targetCol = 'u.id') {
  return `NOT EXISTS (SELECT 1 FROM blocks blk WHERE (blk.blocker_id = ${viewerParam} AND blk.blocked_id = ${targetCol}) OR (blk.blocker_id = ${targetCol} AND blk.blocked_id = ${viewerParam}))`;
}

// GET /api/v1/users/search?q=
app.get('/api/v1/users/search', authenticate, async (req, res, next) => {
  try {
    if (req.user.is_guest) return res.json([]);
    const raw = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    const prefix = (raw.startsWith('@') ? raw.slice(1) : raw).toLowerCase();
    if (!prefix || !/^[a-z0-9_.]+$/.test(prefix)) return res.json([]);

    const escaped = prefix.replace(/[\\%_]/g, '\\$&');
    const { rows } = await query(
      `SELECT u.username, u.first_name, u.last_name
       FROM users u
       WHERE u.username IS NOT NULL
         AND u.is_guest = false
         AND u.id <> ?
         AND ${notBlockedSql('?', 'u.id')}
         AND lower(u.username) LIKE ? ESCAPE '\\'
       ORDER BY u.username ASC
       LIMIT 20`,
      [req.user.id, req.user.id, req.user.id, `${escaped}%`]
    );
    res.json(rows.map(u => ({
      username: u.username,
      display_name: displayName(u.first_name, u.last_name),
    })));
  } catch (err) { next(err); }
});

// POST /api/v1/follows { username }
app.post('/api/v1/follows', authenticate, requireUser, async (req, res, next) => {
  const rawUsername = req.body?.username;
  if (typeof rawUsername !== 'string' || !rawUsername.trim()) {
    return res.status(422).json({ error: 'username is required' });
  }
  let client;
  try {
    const target = await findUserByUsername(pool, rawUsername);
    if (!target) return res.status(404).json({ error: 'User not found' });
    if (target.id === req.user.id) {
      return res.status(422).json({ error: 'You cannot follow yourself' });
    }

    client = await pool.connect();
    await client.query('BEGIN');
    const pairIds = [req.user.id, target.id].sort((a, b) => a - b);
    const { rows: lockedUsers } = await client.query(
      'SELECT id FROM users WHERE id = ANY($1::int[]) ORDER BY id FOR KEY SHARE',
      [pairIds]
    );
    if (lockedUsers.length < 2 || await isBlockedBetween(client, req.user.id, target.id)) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'User not found' });
    }

    const { rows: [created] } = await client.query(
      `INSERT INTO follows (follower_id, followed_id, status)
       VALUES ($1, $2, 'pending')
       ON CONFLICT (follower_id, followed_id) DO NOTHING
       RETURNING status, created_at`,
      [req.user.id, target.id]
    );
    let row = created;
    const statusCode = created ? 201 : 200;
    if (!row) {
      ({ rows: [row] } = await client.query(
        'SELECT status, created_at FROM follows WHERE follower_id = $1 AND followed_id = $2',
        [req.user.id, target.id]
      ));
    }
    if (!row) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'User not found' });
    }
    await client.query('COMMIT');
    res.status(statusCode).json({
      username: target.username,
      display_name: displayName(target.first_name, target.last_name),
      status: row.status,
      created_at: row.created_at,
    });
  } catch (err) {
    await client?.query('ROLLBACK').catch(() => {});
    next(err);
  } finally {
    client?.release();
  }
});

// DELETE /api/v1/follows/:username — cancel pending request or unfollow
app.delete('/api/v1/follows/:username', authenticate, requireUser, async (req, res, next) => {
  try {
    const target = await findUserByUsername(pool, req.params.username);
    if (!target || await isBlockedBetween(pool, req.user.id, target.id)) {
      return res.status(404).json({ error: 'Follow not found' });
    }
    const { rowCount } = await query(
      'DELETE FROM follows WHERE follower_id = ? AND followed_id = ?',
      [req.user.id, target.id]
    );
    if (rowCount === 0) return res.status(404).json({ error: 'Follow not found' });
    res.status(204).end();
  } catch (err) { next(err); }
});

// GET /api/v1/follows/requests — incoming pending follow requests
app.get('/api/v1/follows/requests', authenticate, async (req, res, next) => {
  try {
    if (req.user.is_guest) return res.json([]);
    const { rows } = await query(
      `SELECT u.username, u.first_name, u.last_name, f.created_at
       FROM follows f
       JOIN users u ON u.id = f.follower_id
       WHERE f.followed_id = ?
         AND f.status = 'pending'
         AND u.username IS NOT NULL
         AND u.is_guest = false
         AND ${notBlockedSql('?', 'u.id')}
       ORDER BY f.created_at DESC, u.username ASC`,
      [req.user.id, req.user.id, req.user.id]
    );
    res.json(rows.map(r => ({
      username: r.username,
      display_name: displayName(r.first_name, r.last_name),
      created_at: r.created_at,
    })));
  } catch (err) { next(err); }
});

// POST /api/v1/follows/requests/:username/approve
app.post('/api/v1/follows/requests/:username/approve', authenticate, requireUser, async (req, res, next) => {
  try {
    const requester = await findUserByUsername(pool, req.params.username);
    if (!requester || await isBlockedBetween(pool, req.user.id, requester.id)) {
      return res.status(404).json({ error: 'Follow request not found' });
    }
    const { rows: [updated] } = await query(
      `UPDATE follows
       SET status = 'approved'
       WHERE follower_id = ? AND followed_id = ? AND status = 'pending'
       RETURNING status, created_at`,
      [requester.id, req.user.id]
    );
    if (!updated) return res.status(404).json({ error: 'Follow request not found' });
    res.json({
      username: requester.username,
      display_name: displayName(requester.first_name, requester.last_name),
      status: updated.status,
      created_at: updated.created_at,
    });
  } catch (err) { next(err); }
});

// POST /api/v1/follows/requests/:username/reject
app.post('/api/v1/follows/requests/:username/reject', authenticate, requireUser, async (req, res, next) => {
  try {
    const requester = await findUserByUsername(pool, req.params.username);
    if (!requester || await isBlockedBetween(pool, req.user.id, requester.id)) {
      return res.status(404).json({ error: 'Follow request not found' });
    }
    const { rowCount } = await query(
      `DELETE FROM follows
       WHERE follower_id = ? AND followed_id = ? AND status = 'pending'`,
      [requester.id, req.user.id]
    );
    if (rowCount === 0) return res.status(404).json({ error: 'Follow request not found' });
    res.status(204).end();
  } catch (err) { next(err); }
});

// GET /api/v1/followers — approved followers of current user
app.get('/api/v1/followers', authenticate, async (req, res, next) => {
  try {
    if (req.user.is_guest) return res.json([]);
    const { rows } = await query(
      `SELECT u.username, u.first_name, u.last_name
       FROM follows f
       JOIN users u ON u.id = f.follower_id
       WHERE f.followed_id = ?
         AND f.status = 'approved'
         AND u.username IS NOT NULL
         AND u.is_guest = false
         AND ${notBlockedSql('?', 'u.id')}
       ORDER BY f.created_at DESC, u.username ASC`,
      [req.user.id, req.user.id, req.user.id]
    );
    res.json(rows.map(r => ({
      username: r.username,
      display_name: displayName(r.first_name, r.last_name),
    })));
  } catch (err) { next(err); }
});

// GET /api/v1/following — users current user follows (approved and pending)
app.get('/api/v1/following', authenticate, async (req, res, next) => {
  try {
    if (req.user.is_guest) return res.json([]);
    const { rows } = await query(
      `SELECT u.username, u.first_name, u.last_name, f.status
       FROM follows f
       JOIN users u ON u.id = f.followed_id
       WHERE f.follower_id = ?
         AND u.username IS NOT NULL
         AND u.is_guest = false
         AND ${notBlockedSql('?', 'u.id')}
       ORDER BY f.created_at DESC, u.username ASC`,
      [req.user.id, req.user.id, req.user.id]
    );
    res.json(rows.map(r => ({
      username: r.username,
      display_name: displayName(r.first_name, r.last_name),
      status: r.status,
    })));
  } catch (err) { next(err); }
});

// DELETE /api/v1/followers/:username — remove an approved follower
app.delete('/api/v1/followers/:username', authenticate, requireUser, async (req, res, next) => {
  try {
    const follower = await findUserByUsername(pool, req.params.username);
    if (!follower || await isBlockedBetween(pool, req.user.id, follower.id)) {
      return res.status(404).json({ error: 'Follower not found' });
    }
    const { rowCount } = await query(
      `DELETE FROM follows
       WHERE follower_id = ? AND followed_id = ? AND status = 'approved'`,
      [follower.id, req.user.id]
    );
    if (rowCount === 0) return res.status(404).json({ error: 'Follower not found' });
    res.status(204).end();
  } catch (err) { next(err); }
});

// ── Blocks (S2) ───────────────────────────────────────────────────────────────

// POST /api/v1/blocks { username }
app.post('/api/v1/blocks', authenticate, requireUser, async (req, res, next) => {
  const rawUsername = req.body?.username;
  if (typeof rawUsername !== 'string' || !rawUsername.trim()) {
    return res.status(422).json({ error: 'username is required' });
  }
  let client;
  try {
    const target = await findUserByUsername(pool, rawUsername);
    if (!target) return res.status(404).json({ error: 'User not found' });
    if (target.id === req.user.id) {
      return res.status(422).json({ error: 'You cannot block yourself' });
    }

    client = await pool.connect();
    await client.query('BEGIN');
    // POST /follows locks the same rows FOR KEY SHARE, which only FOR UPDATE conflicts with: this waits
    // for a follow in progress and removes it, and a later follow waits here and then sees the block.
    const pairIds = [req.user.id, target.id].sort((a, b) => a - b);
    const { rows: lockedUsers } = await client.query(
      'SELECT id FROM users WHERE id = ANY($1::int[]) ORDER BY id FOR UPDATE',
      [pairIds]
    );
    // Someone who blocked the caller looks like an unknown user here too, unless already on the caller's list.
    const { rows: [hiddenFromCaller] } = await client.query(
      `SELECT 1 FROM blocks
       WHERE blocker_id = $2 AND blocked_id = $1
         AND NOT EXISTS (SELECT 1 FROM blocks WHERE blocker_id = $1 AND blocked_id = $2)`,
      [req.user.id, target.id]
    );
    if (lockedUsers.length < 2 || hiddenFromCaller) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'User not found' });
    }

    const { rows: [created] } = await client.query(
      `INSERT INTO blocks (blocker_id, blocked_id)
       VALUES ($1, $2)
       ON CONFLICT (blocker_id, blocked_id) DO NOTHING
       RETURNING blocker_id`,
      [req.user.id, target.id]
    );
    await client.query(
      `DELETE FROM follows
       WHERE (follower_id = $1 AND followed_id = $2)
          OR (follower_id = $2 AND followed_id = $1)`,
      [req.user.id, target.id]
    );
    await client.query('COMMIT');
    res.status(created ? 201 : 200).json({
      username: target.username,
      display_name: displayName(target.first_name, target.last_name),
    });
  } catch (err) {
    await client?.query('ROLLBACK').catch(() => {});
    next(err);
  } finally {
    client?.release();
  }
});

// DELETE /api/v1/blocks/:username
app.delete('/api/v1/blocks/:username', authenticate, requireUser, async (req, res, next) => {
  try {
    const target = await findUserByUsername(pool, req.params.username);
    if (target) {
      await query('DELETE FROM blocks WHERE blocker_id = ? AND blocked_id = ?', [req.user.id, target.id]);
    }
    res.status(204).end();
  } catch (err) { next(err); }
});

// GET /api/v1/blocks
app.get('/api/v1/blocks', authenticate, async (req, res, next) => {
  try {
    if (req.user.is_guest) return res.json([]);
    const { rows } = await query(
      `SELECT u.username, u.first_name, u.last_name
       FROM blocks b
       JOIN users u ON u.id = b.blocked_id
       WHERE b.blocker_id = ?
         AND u.username IS NOT NULL
         AND u.is_guest = false
       ORDER BY b.created_at DESC, u.username ASC`,
      [req.user.id]
    );
    res.json(rows.map(r => ({
      username: r.username,
      display_name: displayName(r.first_name, r.last_name),
    })));
  } catch (err) { next(err); }
});

// ── Reports (S3) ──────────────────────────────────────────────────────────────

const REPORT_REASONS = new Set(['spam', 'harassment', 'sexual', 'violence', 'illegal', 'other']);

// POST /api/v1/reports { username, collection_id?, card_id?, reason, details? }
app.post('/api/v1/reports', authenticate, requireUser, async (req, res, next) => {
  const { username, collection_id, card_id, reason, details } = req.body || {};
  if (typeof username !== 'string' || !username.trim()) {
    return res.status(422).json({ error: 'username is required' });
  }
  if (typeof reason !== 'string' || !REPORT_REASONS.has(reason)) {
    return res.status(422).json({ error: 'Invalid reason' });
  }
  // PostgreSQL text cannot hold a NUL character.
  if (details !== undefined && details !== null
      && (typeof details !== 'string' || details.length > 1000 || details.includes('\0'))) {
    return res.status(422).json({ error: 'details must be a string of at most 1000 characters' });
  }
  const hasCollection = collection_id !== undefined && collection_id !== null;
  const hasCard = card_id !== undefined && card_id !== null;
  if (hasCollection && !isScalarValidId(collection_id)) {
    return res.status(422).json({ error: 'Invalid collection_id' });
  }
  if (hasCard && (!hasCollection || !isScalarValidId(card_id))) {
    return res.status(422).json({ error: 'card_id requires a valid collection_id' });
  }

  try {
    const target = await findUserByUsername(pool, username);
    // A block hides content, but it must not stop a report: the person can still be reported, whoever blocked first.
    if (!target || (hasCollection && await isBlockedBetween(pool, req.user.id, target.id))) {
      return res.status(404).json({ error: 'Not found' });
    }

    const { allowedPrivacies } = await resolveViewerAccess(pool, req.user.id, target.id);
    let targetType = 'profile';
    let collectionId = null;
    let cardId = null;
    let reportedTitle = displayName(target.first_name, target.last_name) || target.username;

    if (hasCollection) {
      collectionId = Number(collection_id);
      const { rows: [folder] } = await pool.query(
        `SELECT id, name
         FROM folders
         WHERE id = $1 AND user_id = $2 AND privacy = ANY($3::text[])
           AND (hidden_at IS NULL OR user_id = $4)`,
        [collectionId, target.id, allowedPrivacies, req.user.id]
      );
      if (!folder) return res.status(404).json({ error: 'Not found' });
      targetType = 'collection';
      reportedTitle = folder.name;

      if (hasCard) {
        cardId = Number(card_id);
        const { rows: [card] } = await pool.query(
          `SELECT b.id, b.title
           FROM businesses b
           WHERE b.id = $1
             AND b.user_id = $2
             AND (b.hidden_at IS NULL OR b.user_id = $4)
             AND NOT b.is_private
             AND (b.folder_id = $3
                  OR b.id IN (SELECT bf.business_id FROM business_folders bf WHERE bf.folder_id = $3))`,
          [cardId, target.id, folder.id, req.user.id]
        );
        if (!card) return res.status(404).json({ error: 'Not found' });
        targetType = 'card';
        reportedTitle = card.title;
      }
    }

    const findOpenReport = async () => {
      if (targetType === 'profile') {
        const { rows: [row] } = await pool.query(
          `SELECT id FROM reports
           WHERE reporter_id = $1 AND reported_user_id = $2 AND target_type = 'profile' AND status = 'open'`,
          [req.user.id, target.id]
        );
        return row;
      }
      if (targetType === 'collection') {
        const { rows: [row] } = await pool.query(
          `SELECT id FROM reports
           WHERE reporter_id = $1 AND collection_id = $2 AND target_type = 'collection' AND status = 'open'`,
          [req.user.id, collectionId]
        );
        return row;
      }
      const { rows: [row] } = await pool.query(
        `SELECT id FROM reports
         WHERE reporter_id = $1 AND card_id = $2 AND target_type = 'card' AND status = 'open'`,
        [req.user.id, cardId]
      );
      return row;
    };

    const existing = await findOpenReport();
    if (existing) return res.status(200).json({ id: existing.id });

    try {
      const { rows: [created] } = await pool.query(
        `INSERT INTO reports (reporter_id, reported_user_id, target_type, collection_id, card_id, reported_title, reason, details)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING id`,
        [req.user.id, target.id, targetType, collectionId, cardId, reportedTitle, reason, details || '']
      );
      return res.status(201).json({ id: created.id });
    } catch (err) {
      if (err?.code === '23505') {
        const dup = await findOpenReport();
        if (dup) return res.status(200).json({ id: dup.id });
      }
      throw err;
    }
  } catch (err) { next(err); }
});

// ── Follower visibility (Followers P6a T2, S5) ────────────────────────────────

async function resolveViewerAccess(db, viewerId, targetUserId) {
  if (viewerId === targetUserId) {
    return { followStatus: 'self', allowedPrivacies: ['public', 'connections'] };
  }
  const { rows: [follow] } = await db.query(
    'SELECT status FROM follows WHERE follower_id = $1 AND followed_id = $2',
    [viewerId, targetUserId]
  );
  const followStatus = follow?.status || 'none';
  const allowedPrivacies = followStatus === 'approved' ? ['public', 'connections'] : ['public'];
  return { followStatus, allowedPrivacies };
}

// Non-negative integer query param; `fallback` when absent, null when invalid.
function parsePageParam(value, fallback) {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || !/^\d{1,9}$/.test(value)) return null;
  return Number(value);
}

// GET /api/v1/users/:username/profile
app.get('/api/v1/users/:username/profile', authenticate, requireUser, async (req, res, next) => {
  try {
    const limit = parsePageParam(req.query.limit, 50);
    if (limit === null || limit < 1 || limit > 100) {
      return res.status(422).json({ error: 'limit must be an integer between 1 and 100' });
    }
    const offset = parsePageParam(req.query.offset, 0);
    if (offset === null) return res.status(422).json({ error: 'offset must be a non-negative integer' });

    const target = await findUserByUsername(pool, req.params.username);
    if (!target || await isBlockedBetween(pool, req.user.id, target.id)) {
      return res.status(404).json({ error: 'Not found' });
    }

    const { followStatus, allowedPrivacies } = await resolveViewerAccess(pool, req.user.id, target.id);

    const { rows: [counts] } = await pool.query(
      `SELECT
         (SELECT COUNT(*)::int FROM follows f JOIN users u ON u.id = f.follower_id
          WHERE f.followed_id = $1 AND f.status = 'approved' AND u.is_guest = false) AS followers_count,
         (SELECT COUNT(*)::int FROM follows f JOIN users u ON u.id = f.followed_id
          WHERE f.follower_id = $1 AND f.status = 'approved' AND u.is_guest = false) AS following_count`,
      [target.id]
    );

    const { rows: collections } = await pool.query(
      `SELECT f.id, f.name, f.privacy,
              (SELECT COUNT(*)::int
               FROM businesses b
               WHERE NOT b.is_private
                 AND (b.hidden_at IS NULL OR b.user_id = $5)
                 AND b.user_id = f.user_id
                 AND (b.folder_id = f.id
                      OR b.id IN (SELECT bf.business_id FROM business_folders bf WHERE bf.folder_id = f.id))
              ) AS card_count
       FROM folders f
       WHERE f.user_id = $1
         AND f.privacy = ANY($2::text[])
         AND (f.hidden_at IS NULL OR f.user_id = $5)
       ORDER BY f.created_at ASC, f.id ASC
       LIMIT $3 OFFSET $4`,
      [target.id, allowedPrivacies, limit + 1, offset, req.user.id]
    );
    const hasMore = collections.length > limit;
    if (hasMore) collections.pop();

    res.json({
      username: target.username,
      display_name: displayName(target.first_name, target.last_name),
      follow_status: followStatus,
      followers_count: counts.followers_count,
      following_count: counts.following_count,
      collections,
      next_offset: hasMore ? offset + limit : null,
    });
  } catch (err) { next(err); }
});

// GET /api/v1/users/:username/collections/:id
app.get('/api/v1/users/:username/collections/:id', authenticate, requireUser, async (req, res, next) => {
  try {
    const target = await findUserByUsername(pool, req.params.username);
    if (!target || await isBlockedBetween(pool, req.user.id, target.id)) {
      return res.status(404).json({ error: 'Not found' });
    }

    const { allowedPrivacies } = await resolveViewerAccess(pool, req.user.id, target.id);

    const { rows: [folder] } = await pool.query(
      `SELECT id, name, privacy
       FROM folders
       WHERE id = $1 AND user_id = $2 AND privacy = ANY($3::text[])
         AND (hidden_at IS NULL OR user_id = $4)`,
      [req.params.id, target.id, allowedPrivacies, req.user.id]
    );
    if (!folder) return res.status(404).json({ error: 'Not found' });

    const { rows: cards } = await pool.query(
      `SELECT b.id, ${PUBLIC_CARD_COLUMNS}
       FROM businesses b
       WHERE NOT b.is_private
         AND (b.hidden_at IS NULL OR b.user_id = $3)
         AND b.user_id = $1
         AND (b.folder_id = $2
              OR b.id IN (SELECT bf.business_id FROM business_folders bf WHERE bf.folder_id = $2))
       ORDER BY b.created_at DESC, b.id DESC`,
      [target.id, folder.id, req.user.id]
    );

    res.json({
      collection: {
        id: folder.id,
        name: folder.name,
        privacy: folder.privacy,
      },
      // The id is what POST /reports needs; public share pages do not send it.
      cards: cards.map(row => ({ id: row.id, ...publicCard(row) })),
    });
  } catch (err) { next(err); }
});

// AI calls per user per UTC day (S11). In memory: Render runs one instance, and a restart
// only resets the count, so it caps cost without a table.
const DEFAULT_AI_DAILY_LIMIT = 50;
const aiUsage = { day: '', counts: new Map() };

function takeAiCall(userId) {
  const day = new Date().toISOString().slice(0, 10);
  if (aiUsage.day !== day) {
    aiUsage.day = day;
    aiUsage.counts.clear();
  }
  const parsed = Number.parseInt(process.env.AI_DAILY_LIMIT, 10);
  const limit = Number.isInteger(parsed) && parsed >= 0 ? parsed : DEFAULT_AI_DAILY_LIMIT;
  const used = aiUsage.counts.get(userId) || 0;
  if (used >= limit) {
    if (used === limit) console.warn(`[ai] user ${userId} reached the daily AI limit (${limit})`);
    aiUsage.counts.set(userId, limit + 1);
    return false;
  }
  aiUsage.counts.set(userId, used + 1);
  return true;
}

async function finishPreview(req, url, meta, html = '', precomputedAlreadyOnSphir) {
  let alreadyOnSphir = precomputedAlreadyOnSphir;
  if (alreadyOnSphir === undefined) {
    alreadyOnSphir = await lookupSavedLink(url, req.user.id);
  }

  if (hasStoredCard(alreadyOnSphir)) {
    // The stored card is used as is (no AI); an uploaded photo is private, so the page image stays.
    return {
      ...meta,
      title: alreadyOnSphir.title,
      description: alreadyOnSphir.description,
      price: alreadyOnSphir.price,
      type: alreadyOnSphir.type || meta.type,
      image: alreadyOnSphir.image || meta.image,
      content_kind: alreadyOnSphir.content_kind ?? null,
      already_on_sphir: alreadyOnSphir,
      ai: false,
      suggested_collection_id: null,
    };
  }

  const skipAi = req.method === 'GET' ? req.query?.ai === 'false' : req.body?.ai === false;
  if (!skipAi && process.env.ANTHROPIC_API_KEY && takeAiCall(req.user.id)) {
    try {
      const { rows: collections } = await query(
        'SELECT id, name FROM folders WHERE user_id = ?',
        [req.user.id]
      );
      const text = aiCard.pageText(html);
      const aiResult = await aiCard.enrichCard(
        {
          url,
          meta,
          text,
          collections,
          language: aiCard.languageFromAcceptLanguage(req.get('Accept-Language')),
        },
        { apiKey: process.env.ANTHROPIC_API_KEY }
      );
      if (aiResult) {
        const updatedMeta = { ...meta };
        // An empty AI value never blanks what the page already gave.
        if (aiResult.title?.trim()) updatedMeta.title = aiResult.title.trim();
        if (aiResult.description?.trim()) updatedMeta.description = aiResult.description.trim();
        if (aiResult.type !== undefined) updatedMeta.type = aiResult.type;
        if (aiResult.price) updatedMeta.price = aiResult.price;
        return {
          ...updatedMeta,
          content_kind: aiResult.content_kind ?? null,
          already_on_sphir: alreadyOnSphir || null,
          ai: true,
          suggested_collection_id: aiResult.collection_id ?? null,
        };
      }
    } catch (aiErr) {
      console.warn(`[ai] enrichCard failed: ${aiErr?.message || aiErr}`);
    }
  }

  return {
    ...meta,
    content_kind: null,
    already_on_sphir: alreadyOnSphir || null,
    ai: false,
    suggested_collection_id: null,
  };
}

// A lookup result with card details, not just the { count } of cards hidden from this viewer.
function hasStoredCard(saved) {
  return Boolean(saved && saved.title !== undefined);
}

app.get('/api/v1/preview', authenticate, requireUser, async (req, res) => {
  let alreadyOnSphir = null;
  try {
    const axios   = require('axios');
    const { url } = req.query;
    if (!url || typeof url !== 'string') return res.status(400).json({ error: 'URL required' });
    assertPublicUrl(url);

    alreadyOnSphir = await lookupSavedLink(url, req.user.id);

    const limits = {
      ...previewAgents,
      timeout: 5000,
      maxRedirects: 3,
      maxContentLength: 2 * 1024 * 1024,
      beforeRedirect: (options) => {
        assertPublicUrl(`${options.protocol}//${options.hostname}`);
      },
    };
    const host = new URL(url).hostname.toLowerCase();
    const isYouTube = ['youtube.com', 'youtu.be'].some(d => host === d || host.endsWith(`.${d}`));
    const isInstagram = host === 'instagram.com' || host.endsWith('.instagram.com');
    const isTwitterHost = /^(?:(?:www|mobile)\.)?(?:x|twitter)\.com$/i.test(host);
    const isTwitterPost = isTwitterHost && /^\/[^/]+\/status\/\d+\/?$/i.test(new URL(url).pathname);
    let meta = null;
    let rawHtml = '';
    if (isTwitterPost) {
      try {
        const oembed = await axios.get('https://publish.twitter.com/oembed', {
          ...limits,
          params: { url, omit_script: 1 },
          headers: { 'User-Agent': 'Mozilla/5.0' },
        });
        meta = mapTweetOembed(oembed.data, url);
      } catch (err) {
        console.warn(`[preview] twitter oembed failed: ${err.response?.status || err.code || err.message}`);
        meta = null;
      }
    }
    if (!meta || !meta.title) {
      try {
        const response = await axios.get(url, {
          ...limits,
          headers: { 'User-Agent': isInstagram ? 'facebookexternalhit/1.1' : 'Mozilla/5.0' },
        });
        rawHtml = typeof response.data === 'string' ? response.data : '';
        const finalUrl = response.request?.res?.responseUrl || url;
        meta = extractMetadata(rawHtml, finalUrl);
      } catch (e) {
        if (!isYouTube) throw e;
        console.warn(`[preview] page fetch failed: ${e.response?.status || e.code || e.message}`);
      }
    }
    // YouTube blocks every youtube.com request from Render (page and oEmbed), so the public
    // noembed.com proxy of the same oEmbed data is the last resort.
    if (isYouTube && (!meta || !meta.title)) {
      for (const endpoint of ['https://www.youtube.com/oembed', 'https://noembed.com/embed']) {
        try {
          const oembed = await axios.get(endpoint, {
            ...limits,
            params: { url, format: 'json' },
            headers: { 'User-Agent': 'Mozilla/5.0' },
          });
          meta = mapOembed(oembed.data, url);
        } catch (err) {
          console.warn(`[preview] ${endpoint} failed: ${err.response?.status || err.code || err.message}`);
          meta = null;
        }
        if (meta?.title) break;
      }
      if (!meta?.title) throw new Error('Empty oEmbed');
    }
    const result = await finishPreview(req, url, meta, rawHtml, alreadyOnSphir);
    res.json(result);
  } catch (e) {
    if (hasStoredCard(alreadyOnSphir)) {
      return res.json({
        url: req.query.url,
        title: alreadyOnSphir.title,
        description: alreadyOnSphir.description,
        image: alreadyOnSphir.image,
        type: alreadyOnSphir.type || 'link',
        tags: [],
        price: alreadyOnSphir.price,
        site: '',
        published: '',
        content_kind: alreadyOnSphir.content_kind ?? null,
        already_on_sphir: alreadyOnSphir,
        ai: false,
        suggested_collection_id: null,
      });
    }
    // Only hidden cards share this link (S4): keep the count so the client still says
    // "Already on Sphir", with no details to fill from.
    if (alreadyOnSphir?.count > 0) {
      return res.json({
        url: req.query.url, title: '', description: '', image: '', type: 'link', tags: [],
        price: '', site: '', published: '', content_kind: null,
        already_on_sphir: { count: alreadyOnSphir.count },
        ai: false,
        suggested_collection_id: null,
      });
    }
    console.warn(`[preview] GET ${req.query.url} failed: ${e.response?.status || e.code || e.message}`);
    res.status(422).json({ error: 'Could not fetch metadata' });
  }
});

// The iOS share extension already has the page the user is looking at (including sites that
// block server fetches), so it sends the HTML and the server only extracts; nothing is fetched.
app.post('/api/v1/preview', authenticate, requireUser, async (req, res) => {
  const { url, html } = req.body || {};
  if (!url || typeof url !== 'string' || typeof html !== 'string') {
    return res.status(400).json({ error: 'URL and HTML required' });
  }
  try {
    assertPublicUrl(url);
    const meta = extractMetadata(html, url);
    const result = await finishPreview(req, url, meta, html);
    res.json(result);
  } catch (e) {
    res.status(422).json({ error: 'Could not fetch metadata' });
  }
});

const AI_FALLBACK_CARD = {
  ai: false,
  title: '',
  description: '',
  price: '',
  type: null,
  content_kind: null,
  suggested_collection_id: null,
};

// Shared by the AI card routes: daily limit, the user's collections, and an ai:false answer on any AI failure.
async function answerWithAiCard(req, res, makeCard) {
  if (!process.env.ANTHROPIC_API_KEY || !takeAiCall(req.user.id)) {
    return res.json(AI_FALLBACK_CARD);
  }

  try {
    const { rows: collections } = await query(
      'SELECT id, name FROM folders WHERE user_id = ?',
      [req.user.id]
    );
    const aiResult = await makeCard(
      { collections, language: aiCard.languageFromAcceptLanguage(req.get('Accept-Language')) },
      { apiKey: process.env.ANTHROPIC_API_KEY }
    );
    if (aiResult) {
      return res.json({
        ai: true,
        title: aiResult.title ?? '',
        description: aiResult.description ?? '',
        price: aiResult.price ?? '',
        type: aiResult.type ?? null,
        content_kind: aiResult.content_kind ?? null,
        suggested_collection_id: aiResult.collection_id ?? null,
      });
    }
  } catch (aiErr) {
    console.warn(`[ai] ${req.path} failed: ${aiErr?.message || aiErr}`);
  }

  return res.json(AI_FALLBACK_CARD);
}

app.post('/api/v1/ai/card-from-text', authenticate, requireUser, async (req, res) => {
  const { text } = req.body || {};
  if (typeof text !== 'string' || !text.trim()) {
    return res.status(422).json({ error: 'text is required' });
  }
  return answerWithAiCard(req, res, (input, opts) =>
    aiCard.cardFromText({ ...input, text: text.trim().slice(0, 6000) }, opts));
});

// POST /api/v1/ai/card-from-image  { data: "data:image/jpeg;base64,..." } -> same answer as card-from-text.
// The image goes to Claude and is neither stored nor logged.
app.post('/api/v1/ai/card-from-image', authenticate, requireUser, async (req, res) => {
  const image = decodeImage(req.body && req.body.data);
  if (image.error) return res.status(422).json({ error: image.error });
  return answerWithAiCard(req, res, (input, opts) => aiCard.cardFromImage({ ...input, image }, opts));
});

// ── Images ────────────────────────────────────────────────────────────────────

const IMAGE_MAGIC = {
  'image/jpeg': (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  'image/png':  (b) => b.length > 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  'image/webp': (b) => b.length > 12 && b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP',
};
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Public base URL of this API: PUBLIC_API_URL if set, else derived from the proxy headers.
// Always https on Render (RENDER is set there), whatever the proxy forwarded.
function publicApiBase(req) {
  if (process.env.PUBLIC_API_URL) return process.env.PUBLIC_API_URL.replace(/\/+$/, '');
  const first = (v) => String(v || '').split(',')[0].trim();
  const proto = process.env.RENDER ? 'https' : (first(req.headers['x-forwarded-proto']) === 'https' ? 'https' : req.protocol);
  const host = first(req.headers['x-forwarded-host']) || req.get('host');
  return `${proto}://${host}`;
}

const IMAGE_URL_RE = /\/api\/v1\/images\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:[?#].*)?$/i;

async function deleteImageIfOrphan(ogImage, userId) {
  if (typeof ogImage !== 'string' || !ogImage) return;
  const m = IMAGE_URL_RE.exec(ogImage);
  if (!m) return;
  const id = m[1].toLowerCase();
  await query(
    'DELETE FROM images WHERE id = ?::uuid AND user_id = ? AND NOT EXISTS (SELECT 1 FROM businesses WHERE og_image ILIKE \'%/api/v1/images/\' || ?::text || \'%\')',
    [id, userId, id]
  );
}

function isInstagramCdnUrl(url) {
  if (typeof url !== 'string' || !url) return false;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:') return false;
    const h = parsed.hostname.toLowerCase();
    return h === 'cdninstagram.com' || h.endsWith('.cdninstagram.com') || h === 'fbcdn.net' || h.endsWith('.fbcdn.net');
  } catch {
    return false;
  }
}

async function copyInstagramCover(url, userId, req) {
  try {
    if (!isInstagramCdnUrl(url)) return null;
    assertPublicUrl(url);
    const axios = require('axios');
    const response = await axios.get(url, {
      ...previewAgents,
      responseType: 'arraybuffer',
      timeout: 5000,
      maxRedirects: 3,
      maxContentLength: MAX_IMAGE_BYTES,
      beforeRedirect: (options) => {
        assertPublicUrl(`${options.protocol}//${options.hostname}`);
      },
      headers: { 'User-Agent': 'facebookexternalhit/1.1' },
    });
    const bytes = Buffer.from(response.data);
    if (bytes.length > MAX_IMAGE_BYTES) return null;
    let mime = null;
    for (const [type, check] of Object.entries(IMAGE_MAGIC)) {
      if (check(bytes)) {
        mime = type;
        break;
      }
    }
    if (!mime) return null;
    const { rows: [{ n }] } = await query('SELECT count(*)::int AS n FROM images WHERE user_id = ?', [userId]);
    if (n >= MAX_IMAGES_PER_USER) return null;
    const id = uuidv4();
    await query('INSERT INTO images (id, user_id, mime, data) VALUES (?, ?, ?, ?)', [id, userId, mime, bytes]);
    return `${publicApiBase(req)}/api/v1/images/${id}`;
  } catch (err) {
    const reason = err?.message || err;
    console.warn('[images] instagram cover copy failed: ' + reason);
    return null;
  }
}

// A "data:<mime>;base64,..." image -> { mime, bytes }, or { error } when it is not acceptable.
function decodeImage(raw) {
  if (typeof raw !== 'string') return { error: 'Image data required' };
  const m = /^data:([a-zA-Z0-9.+\/-]+);base64,([A-Za-z0-9+\/]*={0,2})$/.exec(raw);
  if (!m) return { error: 'Invalid image data' };
  const mime = m[1].toLowerCase();
  if (!IMAGE_MAGIC[mime]) return { error: 'Unsupported image type (use JPEG, PNG or WebP)' };
  if (m[2].length % 4 !== 0) return { error: 'Invalid image data' };
  const bytes = Buffer.from(m[2], 'base64');
  if (bytes.length > MAX_IMAGE_BYTES) return { error: 'Image too large (max 2 MB)' };
  if (!IMAGE_MAGIC[mime](bytes)) return { error: 'Image content does not match its type' };
  return { mime, bytes };
}

// POST /api/v1/images  { data: "data:image/jpeg;base64,..." } -> 201 { id, url }
app.post('/api/v1/images', authenticate, requireUser, async (req, res, next) => {
  const reject = (error) => res.status(422).json({ error });
  try {
    const { mime, bytes, error } = decodeImage(req.body && req.body.data);
    if (error) return reject(error);
    const { rows: [{ n }] } = await query('SELECT count(*)::int AS n FROM images WHERE user_id = ?', [req.user.id]);
    if (n >= MAX_IMAGES_PER_USER) return reject('Image limit reached (100 per account)');
    const id = uuidv4();
    await query('INSERT INTO images (id, user_id, mime, data) VALUES (?, ?, ?, ?)', [id, req.user.id, mime, bytes]);
    res.status(201).json({ id, url: `${publicApiBase(req)}/api/v1/images/${id}` });
  } catch (err) { next(err); }
});

// GET /api/v1/images/:id — public: <img> tags cannot send auth headers; the id is an unguessable UUID.
app.get('/api/v1/images/:imageId', async (req, res, next) => {
  try {
    res.set('X-Content-Type-Options', 'nosniff');
    if (!UUID_RE.test(req.params.imageId)) return res.status(404).json({ error: 'Not found' });
    const { rows } = await query('SELECT mime, data FROM images WHERE id = ?', [req.params.imageId.toLowerCase()]);
    if (!rows.length) return res.status(404).json({ error: 'Not found' });
    res.set({ 'Content-Type': rows[0].mime, 'Cache-Control': 'public, max-age=31536000, immutable' });
    res.send(rows[0].data);
  } catch (err) { next(err); }
});

// ── Error handler ─────────────────────────────────────────────────────────────

// Registered after every route so next(err) reaches it; details stay in the logs.
app.use((err, req, res, _next) => {
  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'Invalid JSON body' });
  }
  console.error(err);
  res.status(500).json({ error: 'Internal server error' });
});

// ── Start ──────────────────────────────────────────────────────────────────────

// Additive, idempotent migrations run before accepting traffic. If they fail the
// process exits, so Render keeps the previous deploy live.
// An advisory lock serializes instances that start at the same time during a deploy.
const MIGRATION_LOCK = 734011;

async function migrate() {
  const client = await pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK]);
    await client.query("ALTER TABLE businesses ADD COLUMN IF NOT EXISTS og_image TEXT NOT NULL DEFAULT ''");
    await client.query("ALTER TABLE businesses ADD COLUMN IF NOT EXISTS price TEXT NOT NULL DEFAULT ''");
    await client.query("ALTER TABLE businesses ADD COLUMN IF NOT EXISTS link_key TEXT NOT NULL DEFAULT ''");
    await client.query("ALTER TABLE businesses ADD COLUMN IF NOT EXISTS site TEXT NOT NULL DEFAULT ''");
    await client.query("ALTER TABLE businesses ADD COLUMN IF NOT EXISTS published TEXT NOT NULL DEFAULT ''");
    // `website` also carries a card's text (iOS), which can be longer than the old VARCHAR(500).
    // Checked first so later starts do not lock the table for nothing.
    const { rows: [websiteColumn] } = await client.query(
      "SELECT data_type FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'businesses' AND column_name = 'website'"
    );
    if (websiteColumn?.data_type !== 'text') {
      await client.query('ALTER TABLE businesses ALTER COLUMN website TYPE TEXT');
    }
    // Card privacy: every card, existing ones included, starts locked.
    await client.query('ALTER TABLE businesses ADD COLUMN IF NOT EXISTS is_private BOOLEAN NOT NULL DEFAULT true');
    // Content kind: optional second label; existing cards have none.
    await client.query('ALTER TABLE businesses ADD COLUMN IF NOT EXISTS content_kind TEXT');
    // Temporary clips: a card in no collection that expires unless saved to a collection.
    await client.query('ALTER TABLE businesses ADD COLUMN IF NOT EXISTS clip_expires_at TIMESTAMPTZ');
    await client.query('CREATE INDEX IF NOT EXISTS businesses_clip_expires_idx ON businesses (clip_expires_at) WHERE clip_expires_at IS NOT NULL');
    // Public share link: random token per shared card or collection, created on first share.
    await client.query('ALTER TABLE businesses ADD COLUMN IF NOT EXISTS share_token TEXT UNIQUE');
    await client.query('ALTER TABLE folders ADD COLUMN IF NOT EXISTS share_token TEXT UNIQUE');
    await client.query("CREATE INDEX IF NOT EXISTS businesses_link_key_idx ON businesses (link_key)");
    // Extra collections of a card; the primary one stays in businesses.folder_id.
    await client.query(`CREATE TABLE IF NOT EXISTS business_folders (
      business_id INT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      folder_id   INT NOT NULL REFERENCES folders(id)    ON DELETE CASCADE,
      position    INT NOT NULL DEFAULT 0,
      PRIMARY KEY (business_id, folder_id)
    )`);
    // Images uploaded from the web (POST /api/v1/images); served publicly by random UUID.
    await client.query(`CREATE TABLE IF NOT EXISTS images (
      id         UUID PRIMARY KEY,
      user_id    INT  NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      mime       TEXT NOT NULL,
      data       BYTEA NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`);
    // Related links between cards and collections (S3, S4, S6).
    await client.query(`CREATE TABLE IF NOT EXISTS related_links (
      id          SERIAL      PRIMARY KEY,
      user_id     INT         NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      card_id     INT         NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      target_kind TEXT        NOT NULL CHECK (target_kind IN ('card', 'collection')),
      target_id   INT         NOT NULL,
      created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (card_id, target_kind, target_id)
    )`);
    await client.query('CREATE INDEX IF NOT EXISTS related_links_target_idx ON related_links (target_kind, target_id)');
    await client.query('CREATE INDEX IF NOT EXISTS related_links_user_idx ON related_links (user_id)');
    // Usernames and follows (Followers P6a T1).
    await client.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS username VARCHAR(30)');
    await client.query('CREATE UNIQUE INDEX IF NOT EXISTS users_username_lower_idx ON users (lower(username)) WHERE username IS NOT NULL');
    await client.query('CREATE INDEX IF NOT EXISTS users_username_pattern_idx ON users (lower(username) text_pattern_ops)');
    await client.query(`CREATE TABLE IF NOT EXISTS follows (
      follower_id INT         NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      followed_id INT         NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      status      VARCHAR(20) NOT NULL CHECK (status IN ('pending', 'approved')),
      created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (follower_id, followed_id),
      CHECK (follower_id <> followed_id)
    )`);
    await client.query('CREATE INDEX IF NOT EXISTS follows_followed_status_idx ON follows (followed_id, status)');
    // Hidden content (S3), user blocks (S2), and content reports (S3).
    await client.query('ALTER TABLE businesses ADD COLUMN IF NOT EXISTS hidden_at TIMESTAMPTZ');
    await client.query('ALTER TABLE folders ADD COLUMN IF NOT EXISTS hidden_at TIMESTAMPTZ');
    await client.query(`CREATE TABLE IF NOT EXISTS blocks (
      blocker_id INT         NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      blocked_id INT         NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (blocker_id, blocked_id),
      CHECK (blocker_id <> blocked_id)
    )`);
    await client.query('CREATE INDEX IF NOT EXISTS blocks_blocked_idx ON blocks (blocked_id)');
    await client.query(`CREATE TABLE IF NOT EXISTS reports (
      id               SERIAL      PRIMARY KEY,
      reporter_id      INT         NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      reported_user_id INT         NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      target_type      VARCHAR(20) NOT NULL CHECK (target_type IN ('profile', 'collection', 'card')),
      collection_id    INT                  REFERENCES folders(id)    ON DELETE SET NULL,
      card_id          INT                  REFERENCES businesses(id) ON DELETE SET NULL,
      reported_title   TEXT        NOT NULL DEFAULT '',
      reason           VARCHAR(30) NOT NULL CHECK (reason IN ('spam', 'harassment', 'sexual', 'violence', 'illegal', 'other')),
      details          TEXT        NOT NULL DEFAULT '',
      status           VARCHAR(20) NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'hidden', 'dismissed')),
      created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
      closed_at        TIMESTAMPTZ
    )`);
    await client.query("CREATE UNIQUE INDEX IF NOT EXISTS reports_open_profile_uniq ON reports (reporter_id, reported_user_id) WHERE status = 'open' AND target_type = 'profile'");
    await client.query("CREATE UNIQUE INDEX IF NOT EXISTS reports_open_collection_uniq ON reports (reporter_id, collection_id) WHERE status = 'open' AND target_type = 'collection' AND collection_id IS NOT NULL");
    await client.query("CREATE UNIQUE INDEX IF NOT EXISTS reports_open_card_uniq ON reports (reporter_id, card_id) WHERE status = 'open' AND target_type = 'card' AND card_id IS NOT NULL");
    // Default "Unfiled Cards" collection (demo-feedback-1125 S3, S4). Nothing is deleted: it only
    // flags or creates one folder per user and re-points cards that have no primary collection.
    await client.query("ALTER TABLE folders ADD COLUMN IF NOT EXISTS is_default BOOLEAN NOT NULL DEFAULT false");
    await client.query("CREATE UNIQUE INDEX IF NOT EXISTS folders_one_default_per_user ON folders (user_id) WHERE is_default");
    await client.query('BEGIN');
    try {
      // A user's existing folder named exactly "Unfiled Cards" (oldest first) becomes the default.
      await client.query(
        `UPDATE folders SET is_default = true WHERE id IN (
           SELECT DISTINCT ON (f.user_id) f.id FROM folders f
           WHERE f.name = $1 AND NOT EXISTS (SELECT 1 FROM folders d WHERE d.user_id = f.user_id AND d.is_default)
           ORDER BY f.user_id, f.id)`,
        [DEFAULT_FOLDER_NAME]
      );
      await client.query(
        `INSERT INTO folders (user_id, name, description, privacy, is_default)
         SELECT u.id, $1, '', 'private', true FROM users u
         WHERE u.is_guest = false AND NOT EXISTS (SELECT 1 FROM folders d WHERE d.user_id = u.id AND d.is_default)`,
        [DEFAULT_FOLDER_NAME]
      );
      // A card only in business_folders extras: the first extra becomes its primary collection
      // (and leaves the extras table, like a primary set through PUT /businesses/:id/folders).
      await client.query(
        `WITH promoted AS (
           UPDATE businesses b SET folder_id = x.fid
           FROM (SELECT b2.id AS bid,
                        (SELECT bf.folder_id FROM business_folders bf WHERE bf.business_id = b2.id
                          ORDER BY bf.position, bf.folder_id LIMIT 1) AS fid
                 FROM businesses b2 WHERE b2.folder_id IS NULL) x
           WHERE b.id = x.bid AND x.fid IS NOT NULL
           RETURNING b.id, b.folder_id)
         DELETE FROM business_folders bf USING promoted p
         WHERE bf.business_id = p.id AND bf.folder_id = p.folder_id`
      );
      await client.query(
        `UPDATE businesses b SET folder_id = d.id
         FROM folders d WHERE b.folder_id IS NULL AND b.clip_expires_at IS NULL AND d.user_id = b.user_id AND d.is_default`
      );
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    }
    try {
      const { rows: backfillRows } = await client.query("SELECT id, website FROM businesses WHERE link_key = '' AND website ~* '^https?://'");
      for (const row of backfillRows) {
        const key = linkKey(row.website);
        if (!key) continue;
        await client.query("UPDATE businesses SET link_key = $1 WHERE id = $2", [key, row.id]);
      }
    } catch (backfillErr) {
      console.warn(`[startup] link_key backfill warning: ${backfillErr?.message || backfillErr}`);
    }
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK]).catch(() => {});
    client.release();
  }
}

module.exports = { app, migrate, pool };

if (require.main === module) migrate().then(() => app.listen(PORT, () => {
  console.log(`✓ Sphir API running on http://localhost:${PORT}`);
  // Expired clips are also swept when their owner lists them; this catches users who never come back.
  const sweep = () => sweepExpiredClips().catch(err => console.warn(`[clips] sweep failed: ${err?.message || err}`));
  sweep();
  setInterval(sweep, 60 * 60 * 1000).unref();
  console.log('  Endpoints:');
  console.log('    POST   /api/v1/auth/sign_in');
  console.log('    POST   /api/v1/auth  (sign_up)');
  console.log('    GET    /api/v1/auth/guest');
  console.log('    DELETE /api/v1/auth/sign_out');
  console.log('    GET    /api/v1/folders');
  console.log('    POST   /api/v1/folders');
  console.log('    PUT    /api/v1/folders/:id');
  console.log('    DELETE /api/v1/folders/:id');
  console.log('    GET    /api/v1/users/get_businesses');
  console.log('    GET    /api/v1/clips');
  console.log('    POST   /api/v1/businesses');
  console.log('    PUT    /api/v1/businesses/:id');
  console.log('    DELETE /api/v1/businesses/:id');
  console.log('    PUT    /api/v1/businesses/:id/folders');
  console.log('    GET    /api/v1/preview');
  console.log('    POST   /api/v1/preview');
  console.log('    POST   /api/v1/ai/card-from-image');
  console.log('    POST   /api/v1/images');
  console.log('    GET    /api/v1/images/:id  (public)');
})).catch((err) => {
  console.error('Startup migration failed:', err);
  process.exit(1);
});
