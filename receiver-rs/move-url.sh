#!/bin/bash
# Point the receiver of this Mac at the new server address. Written 2026-12-22 for the move to
# https://yuirelay.pages.dev (the old addresses serve the same data). Works with the bash 3.2 of macOS.
#
#   bash move-url.sh                 receiver only
#   bash move-url.sh --with-claude   also the "xandurbolte" connection address of Claude Code (~/.claude.json)
#   bash move-url.sh --dry-run       checks and waits, changes nothing
#
# The machine key stays the same; only "url" in config.json changes. The receiver reads config.json only when it
# starts, so the launchd job is stopped and started again. Stopping it also ends the requests it runs, so this waits
# until desktop-runs.json is empty. On failure the old config.json is put back. Nothing is deleted.
set -u
NEW='https://yuirelay.pages.dev'
OLD_RX='https://xandurbolte(-app)?\.pages\.dev'
LABEL='com.xandurbolte.receiver'
DIR="$HOME/Library/Application Support/xandurbolte-receiver"
CONFIG="$DIR/config.json"
RUNS="$DIR/desktop-runs.json"
LOG="$DIR/receiver.log"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
SERVICE="gui/$(id -u)/$LABEL"
STAMP=$(date +%Y%m%d-%H%M%S)
MAX_MINUTES=240
WITH_CLAUDE=0
DRY_RUN=0
STEP=${MOVE_URL_STEP:-5}
for a in "$@"; do
  case "$a" in
    --with-claude) WITH_CLAUDE=1 ;;
    --dry-run) DRY_RUN=1 ;;
    *) echo "unknown option: $a"; exit 1 ;;
  esac
done

say() { echo "$(date +%Y-%m-%dT%H:%M:%S) $*" | tee -a "$DIR/move-url.log"; }
polls() { tail -n +"$(($1 + 1))" "$LOG" | grep -c -E ' (No request|Request started)\.$'; }
failures() { tail -n +"$(($1 + 1))" "$LOG" | grep -c -E ' (Cycle failed\.|Claim rejected\.|Receiver stopped)'; }
lines() { wc -l < "$LOG" | tr -d ' '; }
running() { [ -s "$RUNS" ] && [ "$(tr -d ' \r\n\t' < "$RUNS")" != '[]' ]; }
loaded() { launchctl print "$SERVICE" > /dev/null 2>&1; }
stop_job() {
  launchctl bootout "$SERVICE" > /dev/null 2>&1
  local i
  for i in 1 2 3 4 5 6 7 8 9 10 11 12; do loaded || return 0; sleep "$STEP"; done
  return 1
}
start_job() {
  local i
  for i in 1 2 3 4 5 6; do launchctl bootstrap "gui/$(id -u)" "$PLIST" > /dev/null 2>&1 && return 0; sleep "$STEP"; done
  loaded
}
# $1 = line count of receiver.log before the start. OK when two polls came and nothing failed.
wait_polls() {
  local i
  for i in $(seq 1 48); do
    sleep "$STEP"
    [ "$(failures "$1")" -gt 0 ] && return 1
    [ "$(polls "$1")" -ge 2 ] && return 0
  done
  return 1
}

if [ ! -f "$CONFIG" ] || [ ! -f "$PLIST" ]; then echo 'ABORT: no receiver on this Mac; nothing changed'; exit 1; fi
say "started new=$NEW dryrun=$DRY_RUN"
code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 20 "$NEW/api/auth/me")
if [ "$code" != 401 ]; then say "ABORT: the new server did not answer as expected ($code); nothing changed"; exit 1; fi

if [ "$WITH_CLAUDE" = 1 ]; then
  C="$HOME/.claude.json"
  if [ -f "$C" ] && grep -q -E "\"url\"[[:space:]]*:[[:space:]]*\"$OLD_RX/mcp\"" "$C"; then
    if [ "$DRY_RUN" = 1 ]; then say 'claude: DRYRUN would change the connection address'
    else
      sed -i.moveurl-tmp -E "s#(\"url\"[[:space:]]*:[[:space:]]*\")$OLD_RX/mcp\"#\\1$NEW/mcp\"#g" "$C" && rm -f "$C.moveurl-tmp" \
        && say 'claude: OK connection address changed (open a new conversation to use it)'
    fi
  else say 'claude: no old address in the settings'; fi
fi

if grep -q -F "\"$NEW\"" "$CONFIG"; then say 'RESULT=OK already on the new address'; exit 0; fi
if ! grep -q -E "\"url\"[[:space:]]*:[[:space:]]*\"$OLD_RX/?\"" "$CONFIG"; then
  say 'ABORT: config.json has neither the old nor the new address; nothing changed'; exit 1
fi

waited=0; note=''
while running; do
  [ "$note" = '' ] && note=1 && say 'waiting: a request is running'
  sleep "$STEP"; waited=$((waited + STEP))
  if [ "$waited" -ge $((MAX_MINUTES * 60)) ]; then say "ABORT: requests still running after $MAX_MINUTES min; nothing changed"; exit 1; fi
done
if [ "$DRY_RUN" = 1 ]; then say 'DRYRUN ready; nothing changed'; exit 0; fi

BACKUP="$CONFIG.before-moveurl-$STAMP"
cp -p "$CONFIG" "$BACKUP" || { say 'ABORT: could not back up config.json; nothing changed'; exit 1; }
put_back() { cp -p "$BACKUP" "$CONFIG"; local n; n=$(lines); start_job; if wait_polls "$n"; then say 'ROLLBACK OK'; else say 'ROLLBACK the receiver is not polling; see receiver.log'; fi; }
if ! stop_job; then say 'ABORT: the receiver did not stop; nothing changed'; start_job; exit 1; fi
sed -E "s#(\"url\"[[:space:]]*:[[:space:]]*\")$OLD_RX/?\"#\\1$NEW\"#" "$BACKUP" > "$CONFIG"
if ! grep -q -F "\"$NEW\"" "$CONFIG"; then say 'RESULT=NG could not write the new address; putting the old one back'; put_back; exit 1; fi
before=$(lines)
start_job
say "address changed (old settings kept as $(basename "$BACKUP")); job started"
if wait_polls "$before"; then say 'RESULT=OK the receiver is polling the new address'; exit 0; fi
say 'RESULT=NG no poll reached the new address; putting the old one back'
stop_job
put_back
exit 1
