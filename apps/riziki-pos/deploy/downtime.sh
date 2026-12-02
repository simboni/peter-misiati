#!/bin/sh
# When did the shop stop answering, and what stopped it?
#
#   sh deploy/downtime.sh
#
# "The shop goes down at certain times" is the hardest kind of report to act
# on, because by the time anybody looks it is up again. Nothing here changes
# anything — it reads what the server already recorded and lays it against the
# clock, so a pattern shows itself instead of being waited for.
#
# Read it in order. The first three sections find a scheduled cause; the last
# two find an unscheduled one.

set -u

COMPOSE_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$COMPOSE_DIR"

say()   { printf '%s\n' "$*"; }
head2() { printf '\n%s\n' "$*"; printf '%s\n' "------------------------------------------------------------"; }
warn()  { printf '  !! %s\n' "$*"; }
ok()    { printf '  OK %s\n' "$*"; }

say "Riziki POS — what takes the shop down, and when"
say "$(date '+%Y-%m-%d %H:%M %Z')"

head2 "1. Whose clock is cron on?"
# The single most common reason a job "runs at 3am" and the shop goes down at
# six: the server keeps UTC, the shop keeps EAT, and the two are three hours
# apart. A job written for 3am local fires at 6am local if the box is on UTC.
tz=$(timedatectl show -p Timezone --value 2>/dev/null || cat /etc/timezone 2>/dev/null || echo "unknown")
say "  server timezone : $tz"
say "  server time     : $(date '+%H:%M %Z')"
say "  shop time (EAT) : $(TZ=Africa/Nairobi date '+%H:%M %Z')"
if [ "$(date '+%H')" != "$(TZ=Africa/Nairobi date '+%H')" ]; then
  warn "the server and the shop are on different hours — every cron line below"
  warn "fires at SERVER time, so add the difference before blaming a job."
fi

head2 "2. What is actually scheduled"
if crontab -l >/dev/null 2>&1; then
  crontab -l 2>/dev/null | grep -v '^[[:space:]]*#' | grep -v '^[[:space:]]*$' | sed 's/^/  /'
  # Two heavy jobs in one minute is a race, and the runbook once advised it.
  dupes=$(crontab -l 2>/dev/null | grep -v '^[[:space:]]*#' | awk 'NF > 5 { print $1" "$2 }' \
          | sort | uniq -d)
  if [ -n "$dupes" ]; then
    say ""
    warn "more than one job starts at the same minute:"
    printf '%s\n' "$dupes" | sed 's/^/     /'
    warn "if one of them recreates the containers, the other is running during a restart."
  else
    ok "no two jobs share a start minute"
  fi
else
  say "  (no crontab for this user — check the right one with: sudo crontab -l -u root)"
fi

head2 "3. Did a self-deploy run, and did it finish?"
# auto-update.sh never rolls back on purpose, so a failed 3am deploy leaves the
# shop down until somebody opens it. That is downtime at a very specific time.
if [ -f /var/log/riziki-deploy.log ]; then
  tail -25 /var/log/riziki-deploy.log | sed 's/^/  /'
  if tail -200 /var/log/riziki-deploy.log 2>/dev/null | grep -q "DEPLOY FAILED\|did not answer"; then
    say ""
    warn "a deploy in this log did NOT finish cleanly. The shop may have been"
    warn "down from that moment until somebody restarted it. The log names the"
    warn "commit to go back to."
  fi
else
  say "  no /var/log/riziki-deploy.log — the self-deploy is either not installed"
  say "  or logging somewhere else."
fi

head2 "4. Has anything restarted, crashed, or been killed for memory?"
for c in riziki-pos-pos-1 riziki-pos-web-1; do
  if ! docker inspect "$c" >/dev/null 2>&1; then
    warn "$c does not exist"
    continue
  fi
  restarts=$(docker inspect -f '{{.RestartCount}}' "$c" 2>/dev/null)
  started=$(docker inspect -f '{{.State.StartedAt}}' "$c" 2>/dev/null)
  status=$(docker inspect -f '{{.State.Status}}' "$c" 2>/dev/null)
  oom=$(docker inspect -f '{{.State.OOMKilled}}' "$c" 2>/dev/null)
  exitc=$(docker inspect -f '{{.State.ExitCode}}' "$c" 2>/dev/null)
  say "  $c"
  say "     status $status · started $started"
  say "     restarts $restarts · last exit code $exitc · killed for memory: $oom"
  [ "$oom" = "true" ] && warn "     RAN OUT OF MEMORY. This container has no limit; the box killed it."
  if [ "${restarts:-0}" -gt 3 ] 2>/dev/null; then
    warn "     $restarts restarts is not a healthy number — see section 5."
  fi
done

head2 "5. What the app said as it went"
# Anything the container printed that reads like a failure, with its timestamp,
# so the hour can be compared against sections 2 and 3.
docker compose logs --timestamps --tail 4000 pos 2>/dev/null \
  | grep -iE "error|fatal|exception|ECONN|SQLITE|out of memory|killed|exit" \
  | tail -20 | cut -c1-160 | sed 's/^/  /' \
  || say "  (no log lines matched)"

head2 "6. When the shop was actually being used"
# The honest version of "was it down": the hours the till recorded nothing.
# A quiet hour and a dead hour look the same here, so read it against the
# sections above rather than on its own.
docker compose exec -T pos node -e '
const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync(process.env.RIZIKI_DB || "/app/data/riziki.db", { readOnly: true });
const rows = db.prepare(`
  SELECT date(at, "+3 hours") AS day,
         strftime("%H", at, "+3 hours") AS hour,
         COUNT(*) AS n
    FROM sales
   WHERE at >= datetime("now", "-14 days")
   GROUP BY day, hour
`).all();
const byHour = {};
for (const r of rows) {
  const h = Number(r.hour);
  if (h < 8 || h > 17) continue;
  byHour[h] = (byHour[h] || 0) + Number(r.n);
}
const days = new Set(rows.map((r) => r.day)).size || 1;
console.log(`  sales per hour, averaged over ${days} trading day(s), shop time:`);
for (let h = 8; h <= 17; h++) {
  const avg = (byHour[h] || 0) / days;
  const bar = "#".repeat(Math.min(40, Math.round(avg * 2)));
  console.log(`  ${String(h).padStart(2, "0")}:00  ${avg.toFixed(1).padStart(5)}  ${bar}`);
}
const dead = [];
for (let h = 8; h <= 17; h++) if (!byHour[h]) dead.push(`${h}:00`);
if (dead.length) console.log(`\n  !! no sale was EVER recorded in these hours: ${dead.join(", ")}`);
' 2>/dev/null || say "  (could not read the database — is the app running?)"

head2 "What to do with this"
say "  A time that matches a cron line in section 2  -> that job is the cause."
say "  A failed deploy in section 3                  -> the shop was down from"
say "                                                   then until it was noticed."
say "  OOMKilled or many restarts in section 4       -> give the container a"
say "                                                   memory limit and look at"
say "                                                   what else runs on the box."
say "  Nothing above, but section 6 has a dead hour  -> it is the network or the"
say "                                                   edge, not this app. Run"
say "                                                   deploy/edge-audit.sh."
