#!/bin/sh
# ML spike: runs ext-src/ (a throwaway add-on) in headless Thunderbird with the vendored
# transformers.js / onnxruntime-web and the local models, samples the RSS of Thunderbird's
# processes every second, and summarizes RAM per driver phase ([TEST] MARK lines).
# Models, vendored libraries, reference vectors and the work directory live in $SPIKE_DATA
# (default ~/Hack-week-tests/ml-spike), outside the repo: see README.md.
# Usage: [THUNDERBIRD=...] [CONFIG=configs/spike.json] [WORK_TIMEOUT=5400] sh ml-spike/run-spike.sh > results.txt
set -eu
HERE=$(cd "$(dirname "$0")" && pwd)
THUNDERBIRD=${THUNDERBIRD:-thunderbird}
CONFIG=${CONFIG:-configs/spike.json}
DATA=${SPIKE_DATA:-$HOME/Hack-week-tests/ml-spike}
WORK_TIMEOUT=${WORK_TIMEOUT:-5400}
WORK=$DATA/work
EXT=$WORK/ext
PROFILE=$WORK/profile
LOG=$WORK/tb.log
RAM=$WORK/ram.log
ORT=$(ls -d "$DATA"/vendor-src/onnxruntime-web-*/package/dist)
TFJS=$DATA/vendor-src/huggingface-transformers-4.3.2/package/dist

rm -rf "$WORK"
mkdir -p "$EXT/vendor/ort" "$PROFILE/extensions" "$PROFILE/Mail/Local Folders"
cp "$HERE"/ext-src/* "$EXT/"
case $CONFIG in /*) ;; *) CONFIG=$HERE/$CONFIG ;; esac
cp "$CONFIG" "$EXT/spike-config.json"
cp -R "$DATA/ref" "$EXT/ref"
cp "$TFJS/transformers.js" "$EXT/vendor/transformers.js"
cp "$ORT"/ort-wasm-simd-threaded.asyncify.* "$ORT"/ort-wasm-simd-threaded.mjs "$ORT"/ort-wasm-simd-threaded.wasm \
   "$ORT"/ort-wasm-simd-threaded.jsep.* "$EXT/vendor/ort/"
cp -al "$DATA/models" "$EXT/models" # hard links: no 2 GB copy
mkdir -p "$EXT/models/local" && for d in "$DATA"/models-quant/*/; do cp -al "$d" "$EXT/models/local/"; done

cat > "$PROFILE/user.js" << 'PREFS'
user_pref("extensions.autoDisableScopes", 0);
user_pref("extensions.enabledScopes", 15);
user_pref("extensions.startupScanScopes", 15);
user_pref("xpinstall.signatures.required", false);
user_pref("browser.dom.window.dump.enabled", true);
user_pref("devtools.console.stdout.content", true);
user_pref("mail.shell.checkDefaultClient", false);
user_pref("mailnews.start_page.enabled", false);
user_pref("mail.provider.enabled", false);
user_pref("mail.spotlight.firstRunDone", true);
user_pref("mail.rights.version", 1);
user_pref("app.update.disabledForTesting", true);
user_pref("datareporting.policy.dataSubmissionEnabled", false);
user_pref("toolkit.telemetry.reportingpolicy.firstRun", false);
user_pref("extensions.ml.enabled", true);
user_pref("browser.ml.enable", true);
user_pref("mail.account.account1.server", "server1");
user_pref("mail.accountmanager.accounts", "account1");
user_pref("mail.accountmanager.localfoldersserver", "server1");
user_pref("mail.server.server1.directory-rel", "[ProfD]Mail/Local Folders");
user_pref("mail.server.server1.hostname", "Local Folders");
user_pref("mail.server.server1.name", "Local Folders");
user_pref("mail.server.server1.type", "none");
user_pref("mail.server.server1.userName", "nobody");
PREFS
echo "$EXT" > "$PROFILE/extensions/ml-spike@smart-search.test"

VERSION=$("$THUNDERBIRD" --version 2> /dev/null | tail -1 || true)
echo "run-spike: $VERSION; config $CONFIG"
MOZ_CRASHREPORTER_DISABLE=1 MOZ_DISABLE_AUTO_SAFE_MODE=1 MOZ_HEADLESS=1 \
  "$THUNDERBIRD" --headless --no-remote --profile "$PROFILE" > "$LOG" 2>&1 &
TB_PID=$!
trap 'kill $TB_PID 2>/dev/null; pkill -9 -f -- "--profile $PROFILE" 2>/dev/null || true' EXIT

# Every process whose command line names this profile or descends from Thunderbird: pid rss(kB) type.
sample() {
  now=$(date +%s%3N)
  ps -e -o pid=,ppid=,rss=,args= | python3 -c '
import sys
root, now = sys.argv[1], sys.argv[2]
procs = {}
for line in sys.stdin:
    parts = line.split(None, 3)
    if len(parts) < 4: continue
    procs[parts[0]] = (parts[1], int(parts[2]), parts[3])
def under(pid):
    seen = 0
    while pid in procs and seen < 50:
        if pid == root: return True
        pid = procs[pid][0]; seen += 1
    return False
for pid, (ppid, rss, args) in procs.items():
    if under(pid):
        kind = "main" if pid == root else (args.split()[-1] if "-contentproc" in args else "other")
        print(now, pid, rss, kind)
' "$TB_PID" "$now"
}

STARTED=$(date +%s)
OUTCOME=timeout
while :; do
  sample >> "$RAM" 2> /dev/null || true
  if grep -aq '\[TEST\] DONE' "$LOG" 2> /dev/null; then OUTCOME=done; break; fi
  kill -0 "$TB_PID" 2> /dev/null || { OUTCOME=exited; break; }
  [ $(($(date +%s) - STARTED)) -lt "$WORK_TIMEOUT" ] || break
  sleep 1
done
sleep 1
echo "run-spike: outcome $OUTCOME after $(($(date +%s) - STARTED)) s"
grep -a '\[TEST\]' "$LOG" | grep -v '\[TEST\] MARK' || true
python3 -I "$HERE/scripts/ram-summary.py" "$LOG" "$RAM" || true
if [ "$OUTCOME" != done ]; then
  echo "run-spike: last lines of $LOG"
  grep -av 'Gtk-CRITICAL\|gtk_icon_theme\|^$' "$LOG" | tail -40
fi
