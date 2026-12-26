# Restore the production database

Render can rebuild `sphir-db` as it was at any moment of the last days. It always creates a **new** database; the original is not changed.

Rehearsed on December 26, 2026: 2 min 35 s from the request to "available" (11 MB of data). Allow more time as the data grows.

## Limits

- Recovery window: about 7 days on the current workspace plan. Older data cannot be recovered this way.
- The newest point is 10 minutes ago.
- Everything saved after the chosen moment is missing from the copy.
- The copy is a second database on the same plan. Delete it when it is no longer needed.

## 1. Create the copy

1. Note when the problem started. Choose a moment just before it.
2. Render Dashboard > `sphir-db` > **Recovery** > **Restore database**.
3. Name it `sphir-db-restore-<date>`, choose the moment, and confirm.
4. Wait for the status **Available**.

The same request through the Render API (the CLI has no command for it):

```
GET  /v1/postgres/{id}/recovery     # recoveryStatus must be AVAILABLE
POST /v1/postgres/{id}/recovery     # {"restoreName": "...", "restoreTime": "2026-12-26T21:07:34Z"}
```

## 2. Check the copy

Allow only your own address, and only on the copy:

```
render pg update <copy-id> --ip-allow-list "cidr=<your-ip>/32,description=restore-check"
render psql <copy-id> -c "SELECT count(*) FROM users" -o text
```

Check at least:

- Counts of `users`, `folders`, `businesses`, `images` and `reports` are plausible.
- The newest `businesses.created_at` is before the chosen moment and close to what you expect.
- No card or collection without its user.
- The API works against the copy. Load `server.js` as a module (`require('./server.js').app.listen(3055)`) with `DATABASE_URL` set to the copy: this starts no migration and no clip clean-up. Listing clips deletes the expired ones, so do the counts first.

## 3. Use the copy in production

**Not rehearsed.** It changes production, so decide it with the owner.

1. Stop new writes: suspend the `sphir-api` service.
2. Set `DATABASE_URL` in `sphir-api` to the **internal** URL of the copy.
3. Resume and deploy `sphir-api`. Check sign-in, collections and images.
4. Remove your address from the copy's allow list.
5. Keep the old `sphir-db` until everything is confirmed. Changes made after the chosen moment exist only there.

If only a few rows were lost, copy those rows from the copy to `sphir-db` instead of switching.

## 4. Clean up

After a rehearsal, or once the old database is not needed, delete the unused one. Read the name and id before confirming: deletion cannot be undone.

## Rehearsal of December 26, 2026

| Check | Result |
|---|---|
| Request to available | 155 s |
| Users, collections, cards, images | 52, 178, 222, 15 |
| Reports | 2, as expected |
| Rows newer than the chosen moment | 0 |
| Cards or collections without a user, invalid indexes | 0 |
| API against the copy: profile, collections, cards, clips, blocks, follow requests, one image | 200 |
| Copy deleted, `sphir-db` available | yes |

Not compared row by row with the original, and not switched in production.
