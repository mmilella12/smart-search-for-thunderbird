#!/bin/sh
# Runs Smart Search in real headless Thunderbird, with a throwaway profile and a fake mail corpus.
#
# 1. Copies the extension (the CONTENTS of scripts/build.py, i.e. what goes in the .xpi) into the
#    work directory and patches the COPY for the tests: more permissions, the test driver in the
#    background page, page-test.js in the search page, options-test.js in the options page, the
#    background page's instances exposed, no 30 s wait before the text pass. Each patch fails loudly if the source it expects changed.
# 2. Generates S/MIME and OpenPGP keys and encrypted messages for the profile (nothing private is
#    committed): make_smime() and make_openpgp() below. Missing tools only skip that part.
# 3. Starts Thunderbird headless (twice with OpenPGP keys: see below), waits for the driver's
#    "[TEST] DONE" line, prints the [TEST] lines.
#
# Usage: sh jtest/thunderbird/run.sh
# Environment:
#   THUNDERBIRD   Thunderbird binary (default: thunderbird)
#   WORKDIR       work directory, deleted and recreated (default: jtest/thunderbird/work;
#                 a relative path is relative to the current directory)
#   WORK_TIMEOUT  seconds to wait for "[TEST] DONE" (default: 900)
#   DRIVER        driver file, in this directory (default: driver.js)
#   PHASES        driver phases, comma-separated: generated, corpus, crypto, raw, options
#                 (default: all; options deletes the index, so it goes last)
# Exit status: 0 if the log has "[TEST] DONE all passed" and no FAIL line; 1 if checks failed;
# 2 if Thunderbird crashed or exited early, timed out, or printed no result.
set -eu

HERE=$(cd "$(dirname "$0")" && pwd)
REPO=$(cd "$HERE/../.." && pwd)
THUNDERBIRD=${THUNDERBIRD:-thunderbird}
WORK=${WORKDIR:-$HERE/work}
WORK_TIMEOUT=${WORK_TIMEOUT:-900}
DRIVER=${DRIVER:-driver.js}
PHASES=${PHASES:-all}
case $WORK in /*) ;; *) WORK=$(pwd)/$WORK ;; esac

die() {
  echo "run.sh: $*" >&2
  exit 2
}
command -v "$THUNDERBIRD" > /dev/null 2>&1 || die "Thunderbird not found: $THUNDERBIRD (set THUNDERBIRD)"
command -v python3 > /dev/null 2>&1 || die "python3 not found"
[ -f "$HERE/$DRIVER" ] || die "no driver $HERE/$DRIVER"

# Never delete a directory this script did not create.
MARKER=.smart-search-test-work
if [ -e "$WORK" ]; then
  if [ ! -e "$WORK/$MARKER" ] && [ -n "$(ls -A "$WORK" 2> /dev/null)" ]; then
    die "$WORK exists and was not made by this script: not deleting it"
  fi
  rm -rf "$WORK"
fi
EXT=$WORK/ext
PROFILE=$WORK/profile
KEYS=$WORK/keys
LOG=$WORK/tb.log
mkdir -p "$EXT" "$PROFILE/extensions" "$PROFILE/Mail/Local Folders" "$KEYS"
touch "$WORK/$MARKER"
chmod 700 "$KEYS"

TB_PID=
GNUPGHOME_TMP=
start_thunderbird() { # LOGFILE
  MOZ_CRASHREPORTER_DISABLE=1 MOZ_DISABLE_AUTO_SAFE_MODE=1 MOZ_HEADLESS=1 \
    "$THUNDERBIRD" --headless --no-remote --profile "$PROFILE" > "$1" 2>&1 &
  TB_PID=$!
}
stop_thunderbird() {
  [ -n "$TB_PID" ] || return 0
  kill "$TB_PID" 2> /dev/null || true
  i=0
  while kill -0 "$TB_PID" 2> /dev/null && [ $i -lt 10 ]; do
    sleep 1
    i=$((i + 1))
  done
  kill -9 "$TB_PID" 2> /dev/null || true
  wait "$TB_PID" 2> /dev/null || true
  TB_PID=
}

cleanup() {
  if [ -n "$TB_PID" ]; then
    stop_thunderbird
    # Anything a wrapper script started.
    if command -v pkill > /dev/null 2>&1; then pkill -9 -f -- "--profile $PROFILE" 2> /dev/null || true; fi
  fi
  if [ -n "$GNUPGHOME_TMP" ]; then
    GNUPGHOME=$GNUPGHOME_TMP gpgconf --kill gpg-agent > /dev/null 2>&1 || true
    rm -rf "$GNUPGHOME_TMP"
  fi
}
trap cleanup EXIT
trap 'exit 130' INT TERM HUP

# --- 1. The extension copy, patched for the tests ------------------------------------------------
cp "$HERE/$DRIVER" "$EXT/test-driver.js"
cp "$HERE/page-test.js" "$EXT/page-test.js"
cp "$HERE/options-test.js" "$EXT/options-test.js"
cp -R "$HERE/corpus" "$EXT/corpus"
mkdir -p "$EXT/crypto"
printf '{"phases": "%s"}\n' "$PHASES" > "$EXT/test-config.json"
python3 - "$REPO" "$EXT" << 'PY' || die "could not make the test copy of the extension"
import ast, json, pathlib, shutil, sys

repo, ext = pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2])

def fail(message):
    sys.exit(f"run.sh: {message} (did the extension change? update run.sh)")

# The files that go in the .xpi, from scripts/build.py.
build = ast.parse((repo / "scripts" / "build.py").read_text())
contents = [ast.literal_eval(node.value) for node in build.body if isinstance(node, ast.Assign)
            and any(getattr(target, "id", None) == "CONTENTS" for target in node.targets)]
if len(contents) != 1:
    fail("CONTENTS not found in scripts/build.py")
for entry in contents[0]:
    source = repo / entry
    if source.is_dir():
        shutil.copytree(source, ext / entry)
    elif source.is_file():
        shutil.copy2(source, ext / entry)
    else:
        fail(f"{entry} (CONTENTS of scripts/build.py) does not exist")

def patch(name, old, new):
    path = ext / name
    text = path.read_text()
    if text.count(old) != 1:
        fail(f"cannot patch {name}: {old!r} is not there exactly once")
    path.write_text(text.replace(old, new))

manifest = json.loads((ext / "manifest.json").read_text())
if not isinstance(manifest.get("permissions"), list):
    fail("manifest.json has no permissions list")
manifest["permissions"] += ["messagesImport", "messagesDelete", "messagesMove", "accountsFolders"]
(ext / "manifest.json").write_text(json.dumps(manifest, indent=2))

script = '<script type="module" src="search.js"></script>'
patch("search/search.html", script, script + '\n  <script type="module" src="../page-test.js"></script>')
script = '<script type="module" src="options.js"></script>'
patch("options/options.html", script, script + '\n  <script type="module" src="../options-test.js"></script>')
script = '<script type="module" src="background.js"></script>'
patch("background.html", script, script + '\n  <script type="module" src="test-driver.js"></script>')
background = (ext / "background.js").read_text()
for declaration in ("const indexer = createIndexer(", "const texts = createTextIndexer("):
    if declaration not in background:
        fail(f"background.js: {declaration!r} not found")
(ext / "background.js").write_text(background + "\nglobalThis.__smartSearch = { indexer, texts };\n")
patch("lib/text-indexer.js", "const START_DELAY_MS = 30 * 1000;", "const START_DELAY_MS = 600 * 1000;")
PY

# --- 2. Keys and encrypted messages -------------------------------------------------------------
# For each of S/MIME and OpenPGP: one message with the real subject only in the protected headers
# (outer Subject "..."), one with a normal subject; and an inline PGP message with plain text around
# the armored block. Their expectations go to crypto/status.json, read by the driver.
CRYPTO=$EXT/crypto
CRYPTO_LOG=$KEYS/crypto.log
: > "$CRYPTO_LOG"
json_string() { # a JSON string of $1 (backslashes, quotes and newlines escaped)
  printf '"%s"' "$(printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' | awk 'NR > 1 { printf "\\n" } { printf "%s", $0 }')"
}
crlf() { awk '{ sub(/\r$/, ""); printf "%s\r\n", $0 }'; }

# inner_entity ID SUBJECT BODYWORD KIND: the MIME entity that gets encrypted. KIND: plain (a text part),
# protected (protected headers) or key (protected, with the public key $KEYS/pubkey.asc attached as
# Thunderbird's "Attach My Public Key" does: not an attachment for the search).
inner_entity() {
  if [ "$4" = protected ] || [ "$4" = key ]; then
    printf '%s\n' "Content-Type: multipart/mixed; boundary=\"inner-$1\"; protected-headers=\"v1\"" \
      "Subject: $2" "From: Me <me@example.com>" "To: Me <me@example.com>" "Message-ID: <$1@crypto.smartsearch.test>" "" \
      "--inner-$1" "Content-Type: text/plain; charset=UTF-8" "Content-Transfer-Encoding: 7bit" "" \
      "This text is only inside the encrypted part: $3." ""
    if [ "$4" = key ]; then
      printf '%s\n' "--inner-$1" "Content-Type: application/pgp-keys; name=\"$PUBKEY_NAME\"" \
        "Content-Description: OpenPGP public key" "Content-Disposition: attachment; filename=\"$PUBKEY_NAME\"" \
        "Content-Transfer-Encoding: 7bit" ""
      cat "$KEYS/pubkey.asc"
      printf '\n'
    fi
    printf '%s\n' "--inner-$1--"
  else
    printf '%s\n' "Content-Type: text/plain; charset=UTF-8" "Content-Transfer-Encoding: 7bit" "" \
      "This text is only inside the encrypted part: $3."
  fi | crlf
}
outer_headers() { # ID OUTER_SUBJECT DATE
  printf '%s\n' "Message-ID: <$1@crypto.smartsearch.test>" "Date: $3" "From: Me <me@example.com>" \
    "To: Me <me@example.com>" "Subject: $2" "MIME-Version: 1.0"
}
MESSAGES=
# KIND FILE ID OUTER_SUBJECT SUBJECT SUBJECTWORD BODYWORD [WORDS_OUTSIDE_THE_ENCRYPTED_PART] [TYPES_INSIDE]
# TYPES_INSIDE: content types the decrypted tree must have (parts that are not attachments).
add_message() {
  MESSAGES="$MESSAGES${MESSAGES:+,}{\"kind\": \"$1\", \"file\": \"$2\", \"messageId\": \"$3@crypto.smartsearch.test\","
  MESSAGES="$MESSAGES \"outerSubject\": $(json_string "$4"), \"subject\": $(json_string "$5"),"
  MESSAGES="$MESSAGES \"subjectWord\": \"$6\", \"bodyWord\": \"$7\", \"alsoFind\": ["
  MESSAGES="$MESSAGES$(for word in ${8:-}; do printf '"%s",' "$word"; done | sed 's/,$//')], \"typesInside\": ["
  MESSAGES="$MESSAGES$(for type in ${9:-}; do printf '"%s",' "$type"; done | sed 's/,$//')]}"
}

SMIME_READY=false
SMIME_REASON=
make_smime() {
  for tool in openssl certutil pk12util; do
    command -v $tool > /dev/null 2>&1 || {
      SMIME_REASON="$tool not found (S/MIME needs openssl, certutil and pk12util: apt install openssl libnss3-tools)"
      return 1
    }
  done
  echo "== S/MIME: self-signed certificate, imported into the profile's NSS database" >> "$CRYPTO_LOG"
  openssl req -x509 -newkey rsa:2048 -nodes -sha256 -days 3650 -keyout "$KEYS/smime.key" -out "$KEYS/smime.crt" \
    -subj "/CN=Smart Search Test/emailAddress=me@example.com" -addext "subjectAltName=email:me@example.com" \
    -addext "keyUsage=critical,digitalSignature,keyEncipherment" -addext "extendedKeyUsage=emailProtection" \
    -addext "basicConstraints=critical,CA:FALSE" >> "$CRYPTO_LOG" 2>&1 || { SMIME_REASON="openssl req failed"; return 1; }
  openssl pkcs12 -export -inkey "$KEYS/smime.key" -in "$KEYS/smime.crt" -name "Smart Search Test" \
    -passout pass:test -out "$KEYS/smime.p12" >> "$CRYPTO_LOG" 2>&1 || { SMIME_REASON="openssl pkcs12 failed"; return 1; }
  certutil -N --empty-password -d "sql:$PROFILE" >> "$CRYPTO_LOG" 2>&1 || { SMIME_REASON="certutil -N failed"; return 1; }
  pk12util -i "$KEYS/smime.p12" -d "sql:$PROFILE" -W test < /dev/null >> "$CRYPTO_LOG" 2>&1 \
    || { SMIME_REASON="pk12util -i failed (see $CRYPTO_LOG)"; return 1; }
  { certutil -L -d "sql:$PROFILE"; certutil -K -d "sql:$PROFILE" < /dev/null; } >> "$CRYPTO_LOG" 2>&1 || true
  for spec in "smime-protected|...|S/MIME protected smimeprotsubj|smimeprotsubj|smimebodysecret|protected" \
    "smime-plain|S/MIME plain smimeplainsubj|S/MIME plain smimeplainsubj|smimeplainsubj|smimeplainsecret|plain"; do
    IFS='|' read -r id outer subject word body kind << EOF
$spec
EOF
    inner_entity "$id" "$subject" "$body" "$kind" > "$KEYS/$id.inner"
    openssl cms -encrypt -binary -aes-256-cbc -in "$KEYS/$id.inner" -outform DER -out "$KEYS/$id.p7m" "$KEYS/smime.crt" \
      >> "$CRYPTO_LOG" 2>&1 || { SMIME_REASON="openssl cms -encrypt failed"; return 1; }
    {
      outer_headers "$id" "$outer" "Mon, 01 Jul 2024 10:00:00 +0200"
      printf '%s\n' 'Content-Type: application/pkcs7-mime; name="smime.p7m"; smime-type=enveloped-data' \
        "Content-Transfer-Encoding: base64" 'Content-Disposition: attachment; filename="smime.p7m"' \
        "Content-Description: S/MIME Encrypted Message" ""
      openssl base64 -e -in "$KEYS/$id.p7m"
    } > "$CRYPTO/$id.eml"
    add_message smime "$id.eml" "$id" "$outer" "$subject" "$word" "$body"
  done
  SMIME_READY=true
}

OPENPGP_READY=false
OPENPGP_REASON=
make_openpgp() {
  for tool in gpg gpgconf; do
    command -v $tool > /dev/null 2>&1 || {
      OPENPGP_REASON="$tool not found (OpenPGP needs GnuPG: apt install gnupg)"
      return 1
    }
  done
  echo "== OpenPGP: key without passphrase, for the profile's pubring.gpg / secring.gpg (RNP)" >> "$CRYPTO_LOG"
  # A short path: gpg-agent's socket may live in GNUPGHOME, and socket paths are limited to ~100 bytes.
  GNUPGHOME_TMP=$(mktemp -d "${TMPDIR:-/tmp}/ss-gnupg.XXXXXX")
  export GNUPGHOME="$GNUPGHOME_TMP"
  gpg_() { gpg --batch --no-tty --pinentry-mode loopback --passphrase '' "$@"; }
  gpg_ --quick-gen-key "Smart Search Test <me@example.com>" rsa2048 sign,cert never >> "$CRYPTO_LOG" 2>&1 \
    || { OPENPGP_REASON="gpg --quick-gen-key failed (see $CRYPTO_LOG)"; return 1; }
  fpr=$(gpg --batch --with-colons --list-keys me@example.com 2>> "$CRYPTO_LOG" | awk -F: '/^fpr:/ { print $10; exit }')
  gpg_ --quick-add-key "$fpr" rsa2048 encr never >> "$CRYPTO_LOG" 2>&1 || { OPENPGP_REASON="gpg --quick-add-key failed"; return 1; }
  # Copied into the profile after Thunderbird's first start (see "first start" below).
  gpg --batch --export "$fpr" > "$KEYS/pubring.gpg"
  gpg_ --export-secret-keys "$fpr" > "$KEYS/secring.gpg"
  [ -s "$KEYS/secring.gpg" ] || { OPENPGP_REASON="gpg --export-secret-keys wrote nothing"; return 1; }
  gpg --batch --with-subkey-fingerprints --list-secret-keys >> "$CRYPTO_LOG" 2>&1 || true
  gpg --batch --armor --export "$fpr" > "$KEYS/pubkey.asc"
  [ -s "$KEYS/pubkey.asc" ] || { OPENPGP_REASON="gpg --armor --export wrote nothing"; return 1; }
  PUBKEY_NAME="OpenPGP_0x$(printf '%s' "$fpr" | tail -c 16).asc" # Thunderbird's name for the attached key
  for spec in "pgp-protected|...|OpenPGP protected pgpprotsubj|pgpprotsubj|pgpbodysecret|protected" \
    "pgp-plain|OpenPGP plain pgpplainsubj|OpenPGP plain pgpplainsubj|pgpplainsubj|pgpplainsecret|plain" \
    "pgp-key|...|OpenPGP with key pgpkeysubj|pgpkeysubj|pgpkeysecret|key"; do
    IFS='|' read -r id outer subject word body kind << EOF
$spec
EOF
    inner_entity "$id" "$subject" "$body" "$kind" > "$KEYS/$id.inner"
    # --openpgp: RFC 4880 packets (no LibrePGP AEAD), as most OpenPGP mail.
    gpg --batch --no-tty --openpgp --trust-model always --armor --encrypt -r "$fpr" -o "$KEYS/$id.asc" "$KEYS/$id.inner" \
      >> "$CRYPTO_LOG" 2>&1 || { OPENPGP_REASON="gpg --encrypt failed"; return 1; }
    {
      outer_headers "$id" "$outer" "Mon, 01 Jul 2024 11:00:00 +0200"
      printf '%s\n' "Content-Type: multipart/encrypted; protocol=\"application/pgp-encrypted\"; boundary=\"enc-$id\"" "" \
        "This is an OpenPGP/MIME encrypted message (RFC 4880 and 3156)" "--enc-$id" \
        "Content-Type: application/pgp-encrypted" "Content-Description: PGP/MIME version identification" "" "Version: 1" "" \
        "--enc-$id" 'Content-Type: application/octet-stream; name="encrypted.asc"' \
        "Content-Description: OpenPGP encrypted message" 'Content-Disposition: inline; filename="encrypted.asc"' ""
      cat "$KEYS/$id.asc"
      printf '%s\n' "" "--enc-$id--"
    } > "$CRYPTO/$id.eml"
    add_message openpgp "$id.eml" "$id" "$outer" "$subject" "$word" "$body" "" "$([ "$kind" = key ] && echo application/pgp-keys)"
  done
  # Inline PGP: an armored block inside a text/plain body, with plain text around it.
  printf '%s\n' "This text is only inside the encrypted part: pgpinlinesecret." | crlf > "$KEYS/pgp-inline.inner"
  gpg --batch --no-tty --openpgp --trust-model always --armor --encrypt -r "$fpr" -o "$KEYS/pgp-inline.asc" "$KEYS/pgp-inline.inner" \
    >> "$CRYPTO_LOG" 2>&1 || { OPENPGP_REASON="gpg --encrypt failed"; return 1; }
  {
    outer_headers pgp-inline "OpenPGP inline pgpinlinesubj" "Mon, 01 Jul 2024 12:00:00 +0200"
    printf '%s\n' "Content-Type: text/plain; charset=UTF-8" "Content-Transfer-Encoding: 7bit" "" "Text before the block: pgpinlinebefore." ""
    cat "$KEYS/pgp-inline.asc"
    printf '%s\n' "" "Text after the block: pgpinlineafter."
  } > "$CRYPTO/pgp-inline.eml"
  add_message openpgp pgp-inline.eml pgp-inline "OpenPGP inline pgpinlinesubj" "OpenPGP inline pgpinlinesubj" pgpinlinesubj pgpinlinesecret \
    "pgpinlinebefore pgpinlineafter"
  OPENPGP_READY=true
}

make_smime || true
make_openpgp || true
write_status() {
  cat > "$CRYPTO/status.json" << EOF
{
  "smime": {"ready": $SMIME_READY, "reason": $(json_string "$SMIME_REASON")},
  "openpgp": {"ready": $OPENPGP_READY, "reason": $(json_string "$OPENPGP_REASON")},
  "messages": [$MESSAGES]
}
EOF
}
write_status
echo "run.sh: S/MIME keys and messages: ${SMIME_READY}${SMIME_REASON:+ ($SMIME_REASON)}; OpenPGP: ${OPENPGP_READY}${OPENPGP_REASON:+ ($OPENPGP_REASON)}"

# --- 3. The profile and the run ---------------------------------------------------------------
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
user_pref("app.update.auto", false);
user_pref("datareporting.policy.dataSubmissionEnabled", false);
user_pref("toolkit.telemetry.reportingpolicy.firstRun", false);
user_pref("mail.account.account1.server", "server1");
user_pref("mail.accountmanager.accounts", "account1");
user_pref("mail.accountmanager.localfoldersserver", "server1");
user_pref("mail.server.server1.directory-rel", "[ProfD]Mail/Local Folders");
user_pref("mail.server.server1.hostname", "Local Folders");
user_pref("mail.server.server1.name", "Local Folders");
user_pref("mail.server.server1.type", "none");
user_pref("mail.server.server1.userName", "nobody");
PREFS

VERSION=$("$THUNDERBIRD" --version 2> /dev/null | tail -1 || true)
echo "run.sh: $VERSION (${THUNDERBIRD}), work directory $WORK"
# OpenPGP secret keys go in only after a first start without them. Thunderbird protects secret keys
# with an automatic passphrase kept in encrypted-openpgp-passphrase.txt, which it creates at startup
# when the profile has no secret key. With a secret key but no such file, it asks in a modal dialog
# whether to "repair" the profile (masterpass.sys.mjs, _repairOrWarn(), 30 s after startup), and
# with that dialog open tabs.create() never answers. So: a first start without the keys, which
# makes the file, then stop and add the keys; Thunderbird protects them silently 30 s into the run.
if [ "$OPENPGP_READY" = true ]; then
  start_thunderbird "$WORK/first-start.log"
  i=0
  while [ ! -s "$PROFILE/encrypted-openpgp-passphrase.txt" ] && [ $i -lt 60 ] && kill -0 "$TB_PID" 2> /dev/null; do
    sleep 1
    i=$((i + 1))
  done
  sleep 1
  stop_thunderbird
  if [ -s "$PROFILE/encrypted-openpgp-passphrase.txt" ]; then
    cp "$KEYS/pubring.gpg" "$KEYS/secring.gpg" "$PROFILE/"
    echo "run.sh: OpenPGP: first start made encrypted-openpgp-passphrase.txt in $i s; key installed"
  else
    OPENPGP_READY=false
    OPENPGP_REASON="Thunderbird's first start did not create encrypted-openpgp-passphrase.txt (see $WORK/first-start.log)"
    echo "run.sh: OpenPGP: $OPENPGP_REASON"
    write_status
  fi
fi
# The extension goes in last (it would start the driver in the first start): the add-on database the
# first start wrote is removed, so that this start scans the profile's extensions directory.
rm -f "$PROFILE/extensions.json" "$PROFILE/addonStartup.json.lz4"
# A proxy file named after the add-on ID (from manifest.json), with the path of the copy.
ADDON_ID=$(python3 -I -c 'import json, sys; print(json.load(open(sys.argv[1]))["browser_specific_settings"]["gecko"]["id"])' "$EXT/manifest.json") \
  || die "no add-on ID in manifest.json"
echo "$EXT" > "$PROFILE/extensions/$ADDON_ID"
STARTED=$(date +%s)
start_thunderbird "$LOG"
OUTCOME=timeout
while :; do
  if grep -aq '\[TEST\] DONE' "$LOG" 2> /dev/null; then
    OUTCOME=done
    break
  fi
  if ! kill -0 "$TB_PID" 2> /dev/null; then
    OUTCOME=exited
    break
  fi
  [ $(($(date +%s) - STARTED)) -lt "$WORK_TIMEOUT" ] || break
  sleep 1
done
SECONDS_TAKEN=$(($(date +%s) - STARTED))
sleep 1 # the last lines
cleanup
TB_PID=
GNUPGHOME_TMP=

grep -a '\[TEST\]' "$LOG" || true
OK=$(grep -ac '\[TEST\] ok ' "$LOG" || true)
FAILED=$(grep -ac '\[TEST\] FAIL' "$LOG" || true)
SKIPPED=$(grep -ac '\[TEST\] skip' "$LOG" || true)
echo "run.sh: $VERSION: $((OK + FAILED + SKIPPED)) checks, $OK passed, $FAILED failed, $SKIPPED skipped, in ${SECONDS_TAKEN} s"
if [ "${GITHUB_ACTIONS:-}" = true ]; then
  grep -a '\[TEST\] FAIL' "$LOG" | sed 's/^/::error::/' || true
fi

STATUS=0
if [ "$OUTCOME" != done ]; then
  case $OUTCOME in
    timeout) echo "run.sh: no [TEST] DONE line after $WORK_TIMEOUT s" ;;
    exited) echo "run.sh: Thunderbird exited before the driver finished" ;;
  esac
  STATUS=2
elif grep -aq '\[TEST\] DONE crashed' "$LOG"; then
  STATUS=2
elif [ "$FAILED" -gt 0 ] || ! grep -aq '\[TEST\] DONE all passed' "$LOG"; then
  STATUS=1
fi
if [ $STATUS -ne 0 ]; then
  echo "run.sh: FAILED. Last lines of the Thunderbird log ($LOG):"
  grep -av '\[TEST\]\|Gtk-CRITICAL\|gtk_icon_theme\|^$\|console.log: "\[Smart Search\]' "$LOG" | tail -60
  echo "run.sh: key generation log: $CRYPTO_LOG"
fi
exit $STATUS
