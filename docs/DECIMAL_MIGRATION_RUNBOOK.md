# Runbook: Float -> DECIMAL money migration

**Migration** `packages/database/prisma/migrations/20261205130000_money_to_decimal`
**Scope** 107 columns across 22 tables. Amounts -> `numeric(18,2)`, rates -> `numeric(9,4)`, quantities -> `numeric(18,4)`.
**Why** `docs/ACCOUNTING_ROADMAP.md` §3 F1. Double-entry needs exact sums; IEEE-754 cannot give them.
**Audience** one engineer, alone, possibly at night, possibly after something has already gone wrong.
**Blast radius** the live Neon database and both deployed apps. ~17 tenants, ~139 invoices, ~110 purchase invoices. Small enough that every tenant can be eyeballed, which is the whole mitigation for R3.

Read this top to bottom once before starting. Do not start at step 4.

---

## 0. Placeholders used below

Everything in `<ANGLE BRACKETS>` is a value this runbook does not know. Fill them in from the real source named, never from memory, and never paste a Neon password into a terminal that logs.

| Placeholder | What it is | Where to get it |
|---|---|---|
| `<DIRECT_URL>` | Neon **direct** (non-pooled) Postgres URL. Migrations must use this, not the pooler. | `DIRECT_URL` in the live API `.env`: `~/domains/api.billcrafts.com/hbuilds/current/nodejs/.env` |
| `<DATABASE_URL>` | Pooled URL the app runs on. | `DATABASE_URL` in the same `.env` |
| `<API_CURRENT>` | Live API version dir | `readlink ~/domains/api.billcrafts.com/hbuilds/current` |
| `<WEB_CURRENT>` | Live web version dir | `readlink ~/domains/billcrafts.com/hbuilds/current` |
| `<NEW_VERSION>` | New version folder name, convention `manual-YYYYMMDDHHMM` | you choose it |
| `<SERVER_NODE>` | Server node binary | `/opt/alt/alt-nodejs22/root/usr/bin/node` as of the last deploy — confirm with `ls /opt/alt/` |
| `<BACKUP_DIR>` | Local backup folder | `~/Desktop/billcraft-db-backups` is the folder past backups went to |

SSH host alias is `touristleader`. The deploy mechanics (versioned folders, what to upload, how to switch the symlink) are **not** restated here — they live in the project memory note `billcrafts-ssh-deploy`, and the live-only web edits in `deploy/web-new` are the reason you must use it rather than `scripts/package-hostinger.sh`. See §7 R7.

**Masking rule:** Neon passwords look like `npg_...`. Pipe anything that might echo a URL through `sed -E 's/npg_[A-Za-z0-9]+/npg_***/g'` before pasting it anywhere, including into a chat with an assistant.

---

## 1. Pre-flight gates

Do not open the window until all five are true.

1. **The roundOff backfill has already been applied in production.**
   ```bash
   node scripts/backfill-round-off.cjs        # dry run; must report 0 rows needing roundOff
   ```
   If it reports rows, run it with `--apply` first and let it finish its own verification pass. Migrating a database whose totals already do not reconcile destroys your ability to attribute any later breakage to the migration.

2. **Git matches what is live.** `git status` clean, and the commit you are deploying is an ancestor of what you will build. The last known-good pattern is a PR merge into `main` (see the memory note's Vercel signing rule).

3. **`deploy/web-new` is reconciled against git** (R7, below). This is a gate, not a nicety.

4. **Both apps typecheck and the money-path tests pass locally.**
   ```bash
   pnpm -r typecheck
   pnpm --filter api test -- document-number.util.spec
   ```
   Expect the 3 known pre-existing DI failures in `auth.controller`, `auth.service`, `health.controller`. Any *new* failure stops the release.

5. **You have a quiet window.** The migration itself is seconds at this data volume, but the API and web must be swapped in the same window (§6), and the API will serve 500s for the gap between the ALTER and the new API build going live if you do them in the wrong order.

---

## 2. Take a fresh backup, and verify it restores

**The in-repo `billnova_backup.dump` is NOT a backup.** It is 34 KB, dated August, and predates several migrations. Do not reach for it under pressure. Delete the thought.

Local `pg_dump` 16 refuses Neon's PG18 server on a version check, so dump through Docker with a matching major:

```bash
mkdir -p <BACKUP_DIR>
STAMP=$(date +%Y%m%d%H%M)
docker run --rm -e PGSSLMODE=require postgres:18 \
  pg_dump --format=custom --no-owner --no-acl "<DIRECT_URL>" \
  > <BACKUP_DIR>/neon-before-decimal-$STAMP.dump
```

**Verify it. A 0-byte dump from an SSL drop has happened on this project before and looked like success.**

```bash
ls -lh <BACKUP_DIR>/neon-before-decimal-$STAMP.dump      # must be comfortably > 0; expect low MB
docker run --rm -v <BACKUP_DIR>:/b postgres:18 \
  pg_restore --list /b/neon-before-decimal-$STAMP.dump | head -40
```

`pg_restore --list` reading a sane table-of-contents is the minimum. Do a real restore, which is the only thing that actually proves the file:

```bash
docker run -d --name pgverify -e POSTGRES_PASSWORD=verify -p 55432:5432 postgres:18
sleep 10
docker exec pgverify psql -U postgres -c 'CREATE DATABASE verify;'
docker run --rm --network host -v <BACKUP_DIR>:/b postgres:18 \
  pg_restore --no-owner --no-acl -d 'postgresql://postgres:verify@localhost:55432/verify' \
  /b/neon-before-decimal-$STAMP.dump
docker exec pgverify psql -U postgres -d verify -c \
  'SELECT (SELECT count(*) FROM tenants) AS tenants, (SELECT count(*) FROM invoices) AS invoices;'
```

**Success looks like:** tenant and invoice counts matching production (~17 and ~139). If they do not match, you do not have a backup, and you stop here.

Keep `pgverify` running — §5 uses it as the rehearsal target. Note its connection string as `<VERIFY_URL>` = `postgresql://postgres:verify@localhost:55432/verify`.

---

## 3. Pre-migration verification snapshot

This is the evidence. Without it the post-migration run proves nothing.

```bash
export DATABASE_URL='<DIRECT_URL>'
node scripts/verify-decimal-migration.cjs | tee <BACKUP_DIR>/verify-PRE-$STAMP.txt
node scripts/verify-decimal-migration.cjs --json > <BACKUP_DIR>/verify-PRE-$STAMP.json
```

The script only reads — it has no write path at all — so this is safe to run against production as often as you like.

**Success looks like:**
- `state: PRE` (all 107 columns still Float/Int)
- `check 3` reports `OK, all live rows reconcile` for both `invoices` and `purchase_invoices`
- `check 4` reports `OK, every stored value fits its declared precision and scale exactly`
- `RESULT: PASS (PRE)`

**If check 4 reports rows over scale, STOP.** Those are values with more decimal places than the target column can hold; the `ALTER` would round them silently and no later run could tell you it happened. Decide explicitly, in writing, what each one becomes — then write a small backfill in the style of `scripts/backfill-round-off.cjs` to set it, re-run this snapshot, and only then continue. Do not "just let Postgres round it".

**If check 4 reports rows over precision,** the `ALTER` will error out loudly mid-migration. Same answer: fix the data first.

Store both files outside the repo. They are the only record of what the numbers were.

---

## 4. Rehearse on the restored copy

You already have a full production copy in `pgverify` from §2. Use it. This is a free dry run of the exact thing you are about to do to the live database.

```bash
export DATABASE_URL='<VERIFY_URL>'
node scripts/verify-decimal-migration.cjs --json > /tmp/rehearse-pre.json
pnpm --filter database exec prisma migrate deploy
node scripts/verify-decimal-migration.cjs --json > /tmp/rehearse-post.json
node -e '
const a=require("/tmp/rehearse-pre.json"), b=require("/tmp/rehearse-post.json");
let bad=0;
for (const t of Object.keys(a.tables)) {
  if (a.tables[t].rowCount !== b.tables[t].rowCount) { console.log("ROWCOUNT", t); bad++; }
  for (const c of Object.keys(a.tables[t].columns)) {
    const x=a.tables[t].columns[c], y=b.tables[t].columns[c];
    if (Number(x.sumScaled||0) !== Number(y.sumScaled||0)) { console.log("SUM", t+"."+c, x.sumScaled, "->", y.sumScaled); bad++; }
  }
}
console.log(bad ? "REHEARSAL FAILED: "+bad+" difference(s)" : "REHEARSAL OK: every row count and sum identical");
process.exit(bad?1:0);'
```

**Success looks like:** `REHEARSAL OK`, and the post run printing `state: POST`, `RESULT: PASS (POST)`.

If the rehearsal shows a moved sum, the live run would move the same sum. Do not proceed; fix the data (§3) and rehearse again from a fresh restore.

Tear down when done: `docker rm -f pgverify`.

---

## 5. Apply the migration to production

Prisma migrations on this stack are run **on the server**, inside the new API version folder, because that is where `@prisma/client` and the `.env` resolve. The sequence, from the memory note's step 8:

1. Build the API locally: `cd apps/api && pnpm exec nest build`
2. Create the new version folder on the server by copying the current one, and replace only `nodejs/dist`.
3. Upload `packages/database/prisma/{schema.prisma,migrations}` into that new version.
4. Then, **in a single SSH command** so the migration and the symlink switch cannot be separated by a dropped connection:

```bash
ssh touristleader 'set -e
  export PATH=/opt/alt/alt-nodejs22/root/usr/bin:$PATH
  cd ~/domains/api.billcrafts.com/hbuilds/versions/<NEW_VERSION>/nodejs
  <SERVER_NODE> node_modules/prisma/build/index.js migrate status
  <SERVER_NODE> node_modules/prisma/build/index.js migrate deploy
  cd ~/domains/api.billcrafts.com/hbuilds
  ln -sfn versions/<NEW_VERSION> current
  touch current/nodejs/tmp/restart.txt
' 2>&1 | sed -E 's/npg_[A-Za-z0-9]+/npg_***/g'
```

`migrate status` first, deliberately: it tells you whether `20261205120000_add_round_off_to_invoices` is recorded as applied and `20261205130000_money_to_decimal` is pending. If status shows anything else pending that you did not expect, abort before `deploy`.

**Success looks like:** `migrate deploy` reporting the one migration applied, then `https://api.billcrafts.com/api/v1/health` returning 200.

```bash
curl -s -o /dev/null -w '%{http_code}\n' https://api.billcrafts.com/api/v1/health
```

---

## 6. Deploy web, in the same window

**The API and web must go out together with this migration.** Nothing in the public JSON contract changes name, but Prisma now returns `Decimal` objects instead of numbers, so the API's internal shapes change and serialised money may arrive as a string rather than a number. A web build compiled against the old assumption will do `Number(undefined)` arithmetic or `toFixed` on a string and render `NaN` on a bill — the silent-misstatement failure mode, not a crash. This is R3 in its most visible form.

Order matters: API first (above), web immediately after. A short period of new-API-with-old-web is tolerable; old-API-with-new-web is not.

Follow the memory note `billcrafts-ssh-deploy` for the web upload and remember its two hard-won rules:

- **The web upload is THREE things, always:** `.next/standalone/deploy/web-new/.next`, `.next/static`, and `public`. Forgetting `static` broke the live site once; HTML renders, every chunk 404s, every page still returns 200.
- **`curl -w %{http_code}` on pages is not verification.** Fetch a page, pull out `grep -o '/_next/static/[^"\\]*'`, curl each asset, and confirm `.next/BUILD_ID` equals the hashed directory name under `.next/static/`.

Roll `public/sw.js` `VERSION` for this deploy. Stale cached JS doing arithmetic on money is exactly the case where an old asset misleads.

---

## 7. Post-migration verification

```bash
export DATABASE_URL='<DIRECT_URL>'
node scripts/verify-decimal-migration.cjs | tee <BACKUP_DIR>/verify-POST-$STAMP.txt
node scripts/verify-decimal-migration.cjs --json > <BACKUP_DIR>/verify-POST-$STAMP.json
```

Diff against the baseline. Use the same comparator as the rehearsal (§4) with the real files, or eyeball:

```bash
diff <(jq -S '.tables' <BACKUP_DIR>/verify-PRE-$STAMP.json) \
     <(jq -S '.tables' <BACKUP_DIR>/verify-POST-$STAMP.json)
```

### What success looks like, concretely

All of these, no exceptions:

1. `state: POST` — all 107 columns `numeric` at the intended precision and scale.
2. `RESULT: PASS (POST)`, exit code 0 (`echo $?`).
3. Every `rowCount` identical between PRE and POST.
4. Every `sumScaled` identical between PRE and POST. **This is the real test.** `sumRaw` may differ in its last digits pre vs post — before the migration it is a float sum whose low bits depend on row order — and that difference alone is not a failure. A changed `sumScaled` is.
5. `check 3` still `OK, all live rows reconcile` for both tables.
6. API health 200; one real bill opened in the live UI shows the same total it showed before.
7. Per-tenant eyeball (R3): 17 tenants is few enough to look at every one. Open each tenant's invoice list and confirm no total renders as `NaN`, blank, or a value with three decimal places.

If 1–5 pass but 6 or 7 fail, the database is fine and the problem is in the app layer — fix forward with a web/API redeploy, do **not** roll the database back.

---

## 8. Rollback

Two independent rollbacks. Know which one you need before you touch anything.

### 8a. App-only rollback (the common case)

The migration is additive in the sense that it widens types; the *old* API code reads `numeric` columns through Prisma as `Decimal` and will misbehave, so an app-only rollback is only correct if you reverted the Prisma schema too. In practice: if the apps are broken but the data verified clean, **fix forward**. Only if you must buy time:

```bash
ssh touristleader '
  cd ~/domains/billcrafts.com/hbuilds && ln -sfn versions/<WEB_CURRENT> current && touch current/nodejs/tmp/restart.txt
  cd ~/domains/api.billcrafts.com/hbuilds && ln -sfn versions/<API_CURRENT> current && touch current/nodejs/tmp/restart.txt
'
curl -s -o /dev/null -w '%{http_code}\n' https://api.billcrafts.com/api/v1/health
```

This takes seconds and is the thing you reach for first. Note that the old API against `numeric` columns is itself a degraded state — use it to stop the bleeding, not as a resting place.

### 8b. Database rollback

Preferred: reverse the types, rather than restore. It is in-place, fast, and loses no rows written since the migration. Generate the inverse from the migration file itself so nothing is missed by hand:

```bash
node -e '
const fs=require("fs");
const sql=fs.readFileSync("packages/database/prisma/migrations/20261205130000_money_to_decimal/migration.sql","utf8");
for (const line of sql.split("\n")) {
  const m=/^ALTER TABLE "(\w+)" ALTER COLUMN "(\w+)" TYPE DECIMAL\((\d+), (\d+)\);/.exec(line);
  if (!m) continue;
  // scale 4 on a qty column was Int before; everything else was double precision.
  const wasInt=["qty","stock","deliveredQty","receivedQty"].includes(m[2]);
  console.log(`ALTER TABLE "${m[1]}" ALTER COLUMN "${m[2]}" TYPE ${wasInt?"INTEGER USING ROUND(\"" + m[2] + "\")::integer":"DOUBLE PRECISION"};`);
}' > /tmp/rollback-decimal.sql
wc -l /tmp/rollback-decimal.sql   # expect 107
```

**Read `/tmp/rollback-decimal.sql` before running it, and understand the one lossy line class:** quantity columns were `Int` before the migration. Going back to `Int` rounds any fractional quantity written *after* the migration. If any fractional qty exists by then, that data is lost by the rollback — check first:

```sql
SELECT 'invoice_items' t, count(*) FROM invoice_items WHERE qty <> round(qty)
UNION ALL SELECT 'purchase_invoice_items', count(*) FROM purchase_invoice_items WHERE qty <> round(qty);
```

Apply, wrapped in a transaction so a mid-way failure leaves nothing half-done, and record the migration as rolled back so Prisma does not see drift:

```bash
docker run --rm -i -v /tmp:/t postgres:18 \
  psql "<DIRECT_URL>" -v ON_ERROR_STOP=1 -1 -f /t/rollback-decimal.sql

docker run --rm postgres:18 psql "<DIRECT_URL>" -c \
  "DELETE FROM \"_prisma_migrations\" WHERE migration_name = '20261205130000_money_to_decimal';"
```

Then re-run the verifier — it should report `state: PRE` and `RESULT: PASS (PRE)` with sums matching `verify-PRE-$STAMP.json` exactly. **That round trip is what makes this a tested rollback rather than a hoped-for one, and §4's rehearsal on `pgverify` is where you test it — run 8b against the restored copy before you ever need it for real.**

Last resort: full restore from §2's dump. This loses every write since the dump was taken, so it is correct only for corruption, not for a bad deploy:

```bash
docker run --rm -v <BACKUP_DIR>:/b postgres:18 \
  pg_restore --clean --if-exists --no-owner --no-acl -d "<DIRECT_URL>" \
  /b/neon-before-decimal-$STAMP.dump
```

Neon also keeps point-in-time history on its own; check the console's restore/branch feature before using `--clean` against the live database, because a Neon branch gives you the old state *without* destroying the current one.

---

## 9. Risks carried from the roadmap's register

### R3 — the Decimal sweep misses a site; silent misstatement rather than a crash (Medium)

This is the defining risk of this release. A missed `toFixed` or a bare `+` over a Prisma `Decimal` does not throw; it concatenates, or yields `NaN`, or drops paise. Nothing alerts. A customer notices, weeks later, on a bill you cannot reconstruct.

Mitigations, in the order they catch things:
- `scripts/verify-decimal-migration.cjs` check 2 proves the **stored** numbers did not move. It says nothing about the app layer — do not mistake a PASS for a working product.
- The 15 money-path tests in `document-number.util.spec.ts` assert `totalAmount === subTotal + taxAmount + roundOff`. Run them.
- Grep for the sites the roadmap counted (~30 `toFixed`, 17 API files, 18 web files) and confirm each was converted:
  ```bash
  grep -rn "toFixed" apps/api/src apps/web/app | wc -l
  grep -rnE "Number\((subTotal|taxAmount|totalAmount|amountPaid|amountDue|price|qty)" apps/api/src apps/web/app
  ```
- The ESLint rule banning raw arithmetic on amount-typed values (roadmap F1) is the durable fix. Until it exists, this grep is the fix.
- **Eyeball all 17 tenants post-deploy** (§7 step 7). The tenant count is the mitigation; use it while it is still small.

### R7 — `deploy/web-new` diverging from git corrupts the release (Medium)

The live web build contains edits that exist **only** in the local, gitignored `deploy/web-new`: the BillCraft logo on the landing/login/sidebar/contact pages, the "ERP Platform by The Digital Dyno" and "Powered by The Digital Dyno" credits, `output: "standalone"` in `next.config`, and the favicons. None of it is in `apps/web` in git.

So a release that rebuilds the web from `apps/web` alone **silently deletes live branding**. `scripts/package-hostinger.sh` does exactly that; so do the server's `hbuilds/last-source*` folders, which are stale. Neither is to be used.

Before this deploy, resolve the divergence — reconcile the live-only edits into git (roadmap §8 step 4), or, if you are not doing that today, follow the memory note's patch flow: apply only the `apps/web` diff since the last deployed commit onto `deploy/web-new` and build there.

```bash
git diff <LAST_DEPLOYED_COMMIT> -- apps/web ':!*.ico' \
  | sed 's/BillNova/BillCraft/g; s/BILLNOVA/BILLCRAFT/g' \
  | patch -p3 -d deploy/web-new
cd deploy/web-new && npx next build
```

After building, confirm the branding survived before uploading:

```bash
grep -r "The Digital Dyno" deploy/web-new/.next/server | head -3   # must hit
ls deploy/web-new/public/billcraft-logo.jpeg deploy/web-new/public/icon.png
```

An empty result here means you are about to deploy a build that strips live branding. Stop.

---

## 10. Record it

Append to the project memory note `billcrafts-ssh-deploy`, in its existing style: new web and API version folders, the commit, the migration name, the backup path, the rollback targets, and the PRE/POST verification file paths. The next person doing this is you, with less context.
