// Operator CLI for moderating user reports (S3).
// Usage:
//   node scripts/reports.js list
//   node scripts/reports.js hide <reportId>
//   node scripts/reports.js dismiss <reportId>

const { pool } = require('../server');

function parseReportId(raw) {
  const s = String(raw ?? '');
  if (!/^[1-9]\d*$/.test(s) || Number(s) > 2147483647) {
    throw new Error(`Invalid report id: ${raw}`);
  }
  return Number(s);
}

async function listReports(db = pool) {
  const { rows } = await db.query(
    `SELECT r.id, r.target_type, r.collection_id, r.card_id, r.reported_title,
            r.reason, r.details, r.status, r.created_at,
            rep.username AS reporter_username,
            tgt.username AS reported_username
     FROM reports r
     JOIN users rep ON rep.id = r.reporter_id
     JOIN users tgt ON tgt.id = r.reported_user_id
     WHERE r.status = 'open'
     ORDER BY r.created_at ASC, r.id ASC`
  );
  return rows;
}

async function hideReport(reportId, db = pool) {
  const id = parseReportId(reportId);
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const { rows: [report] } = await client.query(
      'SELECT * FROM reports WHERE id = $1 FOR UPDATE',
      [id]
    );
    if (!report) {
      await client.query('ROLLBACK');
      throw new Error(`Report ${id} not found`);
    }
    if (report.status !== 'open') throw new Error(`Report ${id} is not open (${report.status})`);

    // The cards are hidden with their collection: otherwise the owner shows them again by moving them.
    if (report.target_type === 'card' && report.card_id) {
      await client.query('UPDATE businesses SET hidden_at = COALESCE(hidden_at, now()) WHERE id = $1', [report.card_id]);
    } else if (report.target_type === 'collection' && report.collection_id) {
      await client.query('UPDATE folders SET hidden_at = COALESCE(hidden_at, now()) WHERE id = $1', [report.collection_id]);
      await client.query(
        `UPDATE businesses SET hidden_at = COALESCE(hidden_at, now())
         WHERE folder_id = $1 OR id IN (SELECT business_id FROM business_folders WHERE folder_id = $1)`,
        [report.collection_id]
      );
    } else if (report.target_type === 'profile') {
      await client.query('UPDATE folders SET hidden_at = COALESCE(hidden_at, now()) WHERE user_id = $1', [report.reported_user_id]);
      await client.query('UPDATE businesses SET hidden_at = COALESCE(hidden_at, now()) WHERE user_id = $1', [report.reported_user_id]);
    } else {
      throw new Error(`Nothing to hide: the ${report.target_type} of report ${id} was deleted. Dismiss the report instead.`);
    }

    const { rows: [updated] } = await client.query(
      `UPDATE reports
       SET status = 'hidden', closed_at = COALESCE(closed_at, now())
       WHERE id = $1
       RETURNING *`,
      [id]
    );
    await client.query('COMMIT');
    return updated;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function dismissReport(reportId, db = pool) {
  const id = parseReportId(reportId);
  const { rows: [updated] } = await db.query(
    `UPDATE reports
     SET status = 'dismissed', closed_at = COALESCE(closed_at, now())
     WHERE id = $1 AND status = 'open'
     RETURNING *`,
    [id]
  );
  if (!updated) throw new Error(`Report ${id} is not open`);
  return updated;
}

// Titles and details are written by users: no control or invisible formatting characters may reach the operator's terminal.
const printable = (text) => String(text ?? '').replace(/[\p{Cc}\p{Cf}]+/gu, ' ');

async function main() {
  const [cmd, arg] = process.argv.slice(2);
  if (cmd === 'list') {
    const rows = await listReports(pool);
    if (rows.length === 0) {
      console.log('No open reports.');
    } else {
      for (const r of rows) {
        console.log(`#${r.id} [${r.reason}] ${r.target_type} "${printable(r.reported_title)}" (@${r.reported_username}) reported by @${r.reporter_username}${r.details ? ` — ${printable(r.details)}` : ''}`);
      }
    }
  } else if (cmd === 'hide' && arg) {
    const updated = await hideReport(arg, pool);
    console.log(`Report #${updated.id} hidden.`);
  } else if (cmd === 'dismiss' && arg) {
    const updated = await dismissReport(arg, pool);
    console.log(`Report #${updated.id} dismissed.`);
  } else {
    console.error('Usage: node scripts/reports.js <list | hide <reportId> | dismiss <reportId>>');
    process.exitCode = 1;
  }
}

if (require.main === module) {
  main()
    .catch((err) => {
      console.error(err.message || err);
      process.exitCode = 1;
    })
    .finally(() => pool.end());
}

module.exports = { listReports, hideReport, dismissReport };
