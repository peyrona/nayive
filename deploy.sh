#!/usr/bin/env bash
# ==============================================================================
# deploy — Nayive (personal cloud apps), GO server
# ==============================================================================
# Quick usage (./deploy.sh --help prints the same):
#   ./deploy.sh              pre-build + build + copy to the VPS. Skips the slow
#                            data-safety suite (tools/data-safety-test/run.mjs).
#   ./deploy.sh --all-tests  the same, plus the data-safety suite.
#   ./deploy.sh -n           dry run: only list what would change on the VPS.
#   ./deploy.sh -h | -? | --help   this list.
# ==============================================================================
# Pushes three things to the VPS:
#
#   1. the server         server/go/  -> built here into ONE static Linux binary
#                         -> ${REMOTE_BASE}/server/go/nayive
#      (no Python, no apt packages: `go build` needs no network, the only
#       dependency is vendored - see server/README.md)
#   2. the apps           client/apps/  -> ${REMOTE_BASE}/client/apps/
#      (every app, the index.html launcher, login.html, admin.html and the
#       shared/ code every app loads)
#   3. the Android app    android/publish.sh -> android/build/site/
#                         -> ~/web_sites/app/  (https://<origin>/app/)
#      (nayive.apk + version.json, which installed phones check once a day:
#       publish.sh raises the version in android/app/build.gradle by itself
#       whenever android/ changed, so they always see the new APK)
#
# The VPS tree mirrors the repo (since 2026-09-15): ~/nayive/store/ is the
# run-root (config/, homes/), ~/nayive/client/apps/ the apps, ~/nayive/server/go/nayive
# the binary (where a local `go build` puts it) and ~/nayive/server/backup/
# the backup script.
#
# The Python server was removed from this repo and from the VPS on 2026-09-11;
# there is no Python rollback any more.
#
# store/ is NEVER touched — it holds the live server settings and the per-user
# data written by the running server.
#
# THE SERVICE MUST ALREADY RUN THE BINARY. /etc/systemd/system/nayive.service
# (the same unit install.sh writes) has, in [Service]:
#
#   WorkingDirectory=/home/<user>/nayive/store
#   ExecStart=/home/<user>/nayive/server/go/nayive -config /home/<user>/nayive/store/config/server.json
#   AmbientCapabilities=CAP_NET_BIND_SERVICE
#
# Changing the unit needs sudo, so it is never done here.
#
# ffmpeg MUST BE INSTALLED ON THE VPS for Drive's "convert uploaded videos to
# MP4" (server/go/convert.go). Also a one-time, by-hand step (sudo):
#
#   sudo apt install ffmpeg
#
# Without it the server still runs; the startup log says "video conversion OFF"
# and Drive never offers the conversion. See server/go/convert.go.
#
# LibreOffice is the same kind of by-hand step, for Drive's .odt/.ods ->
# .docx/.xlsx conversion (server/go/office.go):
#
#   sudo apt install --no-install-recommends libreoffice-writer-nogui libreoffice-calc-nogui
#
# Without it the log says "LibreOffice conversion OFF" and Drive uploads those
# files as they are. Installed on the VPS 2026-09-11.
#
# poppler-utils (pdftotext) is one more by-hand step, for the Assistant to read
# PDFs (server/go/assistant_more.go):
#
#   sudo apt install poppler-utils
#
# Without it the Assistant answers that PDFs cannot be read. No restart needed.
#
# If the service does not run the binary, this script copies it but does NOT
# restart anything, and prints what to change instead.
#
# If the binary actually changed, the deploy restarts the service:
#   ssh ... sudo systemctl restart nayive.service
# (needs passwordless sudo for that unit, or an interactive password prompt).
# The build is reproducible (-trimpath), so an unchanged server/go/ gives the
# same bytes and no restart. Pushing only apps/ changes needs no restart either
# — the server serves them as static files.
#
# Before anything is copied, the Go code must pass gofmt, go vet and its whole
# test suite; any failure aborts the deploy. The data-safety suite
# (tools/data-safety-test/run.mjs, ~50 browser tests) is slow, so it runs only
# with --all-tests; run it by hand after changing a sealed file (CLAUDE.md). A few generated app files
# (apps/sw.js's precache list, the .gz sidecars) are refreshed too. All of it is
# in tools/prebuild.sh, which pack.sh runs too — add any new must-run step
# there; only the Android app's step is deploy's own (PRE-BUILD below).
#
# Usage (options can be combined, e.g. ./deploy.sh -n --all-tests):
#   ./deploy.sh              Pre-build + build + rsync. No questions. No
#                            data-safety suite.
#   ./deploy.sh --all-tests  The same, plus the data-safety suite.
#   ./deploy.sh -y           The same as no option (kept for an old habit).
#   ./deploy.sh -n           Dry run: pre-build + build here, then only LIST what
#                            rsync would send/delete on the VPS. Nothing is copied,
#                            nothing restarted. (Pre-build still refreshes sw.js,
#                            the .gz files and the APK locally.)
#   ./deploy.sh -h|-?|--help Print the options.
#
# Needs Go 1.27.1 or newer: ~/sdk/go1.27.1 is used when present, else `go` on the
# PATH (Ubuntu's apt golang is 1.18 — too old, never use it).
#
# REMOTE_USER, REMOTE_HOST and REMOTE_PORT are private, so they live in
# deploy.local.sh, which git ignores. Copy deploy.local.sh.example to make it.
#
# Needs working SSH auth for ${REMOTE_USER}@${REMOTE_HOST} on port ${REMOTE_PORT};
# if the key is not installed yet, run once:
#   ssh-copy-id -p ${REMOTE_PORT} ${REMOTE_USER}@${REMOTE_HOST}
#
# Hidden/editor files (.*, *~, *.swp) are excluded from apps/. User data never
# lives there (it is in store/homes/ since 2026-09-15).
# Files removed locally ARE deleted from the server's apps/ (--delete), except
# those excluded ones: rsync never deletes what it excludes.
#
# It ships the WORKING TREE, untracked files included: it warns first when
# server/go/ or client/apps/ holds changes git does not have.
# ==============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# REMOTE_USER, REMOTE_HOST, REMOTE_PORT - private, never in the repo.
LOCAL_CFG="$SCRIPT_DIR/deploy.local.sh"
[ -f "$LOCAL_CFG" ] || { echo "ERROR: $LOCAL_CFG not found - copy deploy.local.sh.example and fill it in." >&2; exit 1; }
# shellcheck source=/dev/null
. "$LOCAL_CFG"
: "${REMOTE_USER:?set it in deploy.local.sh}" "${REMOTE_HOST:?set it in deploy.local.sh}" "${REMOTE_PORT:?set it in deploy.local.sh}"
REMOTE_BASE="/home/${REMOTE_USER}/nayive" # mirrors the repo: client/ + store/ + server/
REMOTE_RUNROOT="$REMOTE_BASE/store"       # the server run-root on the VPS
REMOTE_APPS_DIR="$REMOTE_BASE/client/apps"
REMOTE_BIN="$REMOTE_BASE/server/go/nayive" # the Go binary on the VPS
REMOTE_APK_DIR="/home/${REMOTE_USER}/web_sites/app" # the APK download site (sites_dir/app)
SERVICE="nayive.service"

APPSSRC="$SCRIPT_DIR/client/apps"         # what the browser loads (the run-root is store/)
GOSRC="$SCRIPT_DIR/server/go"               # the Go server's source
APKSITE="$SCRIPT_DIR/android/build/site"    # what android/publish.sh lays out

SSH_OPTS=(-p "$REMOTE_PORT" -o StrictHostKeyChecking=accept-new)
RSYNC_RSH="ssh -p $REMOTE_PORT -o StrictHostKeyChecking=accept-new"

# No confirmation prompt: running this script IS the confirmation. `-y` / `--yes`
# are still accepted so an old habit or an alias does not fail, but they change
# nothing.
usage() {
    cat <<'USAGE'
Usage: ./deploy.sh [options]

Builds Nayive here and copies it to the VPS (server binary, apps, Android app).

Options (can be combined):
  (none)          Pre-build checks + build + copy. Skips the data-safety suite.
  --all-tests     Also run the data-safety suite (slow: ~50 browser tests).
  -n, --dry-run   Only list what would change on the VPS; copy nothing.
  -y, --yes       Same as no option (kept for an old habit).
  -h, -?, --help  Show this list.
USAGE
}

DRY_RUN=0
ALL_TESTS=0
for arg in "$@"; do
    case "$arg" in
        -y|--yes)      ;;
        -n|--dry-run)  DRY_RUN=1 ;;
        --all-tests)   ALL_TESTS=1 ;;
        -h|-\?|--help) usage; exit 0 ;;
        *)             echo "Unknown option: $arg" >&2; usage >&2; exit 2 ;;
    esac
done

# In a dry run every rsync gets -n: it lists the changes and writes nothing.
DRY=()
[ "$DRY_RUN" = 1 ] && DRY=(-n)

command -v rsync >/dev/null 2>&1 || { echo "ERROR: 'rsync' not found (needed to deploy)." >&2; exit 1; }

# The Go toolchain: the official tarball in ~/sdk first, then whatever is on PATH.
if [ -x "$HOME/sdk/go1.27.1/bin/go" ]; then
    export PATH="$HOME/sdk/go1.27.1/bin:$PATH"
fi
command -v go >/dev/null 2>&1 || { echo "ERROR: 'go' not found (install Go 1.27.1+ in ~/sdk, not from apt)." >&2; exit 1; }

[ -d "$APPSSRC" ]        || { echo "ERROR: local apps source not found: $APPSSRC" >&2; exit 1; }
[ -f "$GOSRC/go.mod" ]   || { echo "ERROR: Go server source not found: $GOSRC" >&2; exit 1; }

echo "==> Deploying  server/go/ + $APPSSRC/  ->  $REMOTE_USER@$REMOTE_HOST:$REMOTE_BASE/"
echo "==> Using $(go version)"
[ "$DRY_RUN" = 1 ] && echo "==> DRY RUN: nothing will be copied to the VPS or restarted"

# What ships is the working tree: say so when it differs from git, or the VPS
# can end up running code no commit can rebuild. A warning, not a stop.
# (Checked before the pre-build, which rewrites sw.js on purpose.)
if command -v git >/dev/null 2>&1 &&
   DIRTY="$(git -C "$SCRIPT_DIR" status --porcelain -- server/go client/apps 2>/dev/null)" && [ -n "$DIRTY" ]; then
    echo "==> WARNING: server/go/ or client/apps/ has changes git does not have (not committed):" >&2
    DIRTY_N="$(printf '%s\n' "$DIRTY" | wc -l)"
    printf '%s\n' "$DIRTY" | sed -n '1,20s/^/      /p' >&2
    if [ "$DIRTY_N" -gt 20 ]; then echo "      ... ($DIRTY_N in all)" >&2; fi
fi

# ------------------------------------------------------------------------------
# PRE-BUILD — everything that MUST pass or run on every deploy (the
# data-safety suite only with --all-tests).
# Each entry is run from $SCRIPT_DIR; a non-zero exit aborts the deploy.
# The shared steps (gofmt, vet, tests, checks, sw.js, .gz) are in
# tools/prebuild.sh, which pack.sh runs too; add a further step there.
# ------------------------------------------------------------------------------
# shellcheck source=tools/prebuild.sh
. "$SCRIPT_DIR/tools/prebuild.sh"
PREBUILD_STEPS+=(
    "android/publish.sh"                        # the release APK + version.json, into android/build/site/ (skipped if android/ is unchanged)
)

STEPS_OK=0
APK_NOTE=""
DATA_SAFETY="SKIPPED (./deploy.sh --all-tests runs it)"
for step in "${PREBUILD_STEPS[@]}"; do
    if [ "$ALL_TESTS" = 0 ] && [[ "$step" == *data-safety-test/run.mjs* ]]; then
        echo "==> pre-build: SKIPPED $step (use --all-tests)"
        continue
    fi
    # A dry run changes nothing here either: publish.sh would raise the APK's
    # version in build.gradle for a build that never reaches the VPS.
    if [ "$DRY_RUN" = 1 ] && [ "$step" = "android/publish.sh" ]; then
        echo "==> pre-build: SKIPPED $step (dry run: the APK is not rebuilt)"
        APK_NOTE=" - last local build (dry run: not rebuilt)"
        continue
    fi
    echo "==> pre-build: $step"
    ( cd "$SCRIPT_DIR" && eval "$step" ) || { echo "ERROR: pre-build step failed: $step" >&2; exit 1; }
    STEPS_OK=$((STEPS_OK + 1))
    [[ "$step" == *data-safety-test/run.mjs* ]] && DATA_SAFETY="ALL GREEN"
done

# ------------------------------------------------------------------------------
# BUILD — one static Linux binary, into a temp folder (never into the repo).
# CGO_ENABLED=0: no libc, so it runs on the VPS whatever its glibc. -trimpath:
# no local paths inside, which also makes the build reproducible. GOPROXY=off:
# proves the vendored dependency is enough - no network, ever.
# The VPS is x86_64 (check: ssh ... uname -m).
# ------------------------------------------------------------------------------
BUILD_DIR="$(mktemp -d)"
trap 'rm -rf "$BUILD_DIR"' EXIT
echo "==> Building the Go server (linux/amd64)"
( cd "$GOSRC" && CGO_ENABLED=0 GOOS=linux GOARCH=amd64 GOPROXY=off \
    go build -trimpath -ldflags='-s -w' -o "$BUILD_DIR/nayive" . ) \
    || { echo "ERROR: go build failed." >&2; exit 1; }
echo "==> Built $(du -h "$BUILD_DIR/nayive" | cut -f1) binary"

# ------------------------------------------------------------------------------
# SUMMARY — printed last (also after a dry run or a failed restart): what was
# done and which version of each part is now on the VPS. Nayive's version is
# git's (the last tag + commits since, "-dirty" = uncommitted changes); the
# server has none of its own, so it shows its Go and its checksum.
# ------------------------------------------------------------------------------
RESTART="not needed (binary unchanged)"
summary() {
    local verb="Copied" apk_name apk_code sent gone
    [ "$DRY_RUN" = 1 ] && verb="Would copy"
    apk_name=$(sed -n 's/.*"name": *"\([^"]*\)".*/\1/p' "$APKSITE/version.json" 2>/dev/null)
    apk_code=$(sed -n 's/.*"code": *\([0-9]*\).*/\1/p' "$APKSITE/version.json" 2>/dev/null)
    sent=$(grep -c '^<f' "$BUILD_DIR/apps.log" 2>/dev/null || true)
    gone=$(grep -c '^\*deleting' "$BUILD_DIR/apps.log" 2>/dev/null || true)
    echo
    echo "================================ SUMMARY ================================"
    [ "$DRY_RUN" = 1 ] && echo "  DRY RUN - nothing was changed on the VPS."
    echo "  Nayive      $(git -C "$SCRIPT_DIR" describe --tags --always --dirty 2>/dev/null || echo '?')"
    echo "  Go server   $(go env GOVERSION), sha256 $(sha256sum "$BUILD_DIR/nayive" | cut -c1-12), $(du -h "$BUILD_DIR/nayive" | cut -f1)"
    if [ -z "$BIN_CHANGES" ] || [[ "$BIN_CHANGES" == "the running "* ]]
    then echo "              already on the VPS; restart: $RESTART"
    else echo "              $verb to the VPS; restart: $RESTART"; fi
    echo "  Apps        cache $(sed -n 's/^var CACHE_VERSION = "\(.*\)";/\1/p' "$APPSSRC/sw.js")"
    echo "              $verb: ${sent:-0} file(s) sent, ${gone:-0} deleted"
    echo "  Android     APK ${apk_name:-?} (code ${apk_code:-?})$APK_NOTE"
    if grep -q 'nayive.apk' "$BUILD_DIR/apk.log" 2>/dev/null; then echo "              $verb to the VPS - phones see it at their next daily check"
    else                                                            echo "              already on the VPS"; fi
    echo "  Checks      $STEPS_OK pre-build step(s) passed; data-safety: $DATA_SAFETY"
    if [ -n "${DIRTY_N:-}" ]; then
        if [ "$DRY_RUN" = 1 ]; then echo "  WARNING     $DIRTY_N uncommitted change(s) in server/go/ or client/apps/ would be shipped"
        else                        echo "  WARNING     $DIRTY_N uncommitted change(s) in server/go/ or client/apps/ were shipped"; fi
    fi
    echo "  Took        $((SECONDS / 60)) min $((SECONDS % 60)) s"
    echo "========================================================================="
}

# Fail fast with a helpful hint if SSH auth / the remote dirs aren't ready.
ssh "${SSH_OPTS[@]}" "$REMOTE_USER@$REMOTE_HOST" "test -d '$REMOTE_APPS_DIR' && test -d '$(dirname "$REMOTE_BIN")'" \
    || { echo "ERROR: $REMOTE_APPS_DIR or $(dirname "$REMOTE_BIN") not found, or SSH auth failed" >&2
         echo "       Install nayive there first (unzip nayive.zip -d nayive && cd nayive && ./install.sh)," >&2
         echo "       and if the key isn't installed yet: ssh-copy-id -p $REMOTE_PORT $REMOTE_USER@$REMOTE_HOST" >&2
         exit 1; }

# ------------------------------------------------------------------------------
# 1. Server — the binary -> $REMOTE_BIN
# -c: compare by CHECKSUM, so an identical build is not re-sent and triggers no
# restart. No -t on purpose: every build has a fresh mtime, and with -t rsync
# would "update" that time on an identical binary, report it as a change and
# restart for nothing. rsync writes to a temp name and renames it into place, so the
# running server keeps its own (old) copy until the restart below - replacing
# a running binary this way is safe on Linux.
# --chmod=F755: executable, whatever the local umask made of it.
# ------------------------------------------------------------------------------
echo "==> Deploying the server binary  ->  $REMOTE_USER@$REMOTE_HOST:$REMOTE_BIN"
if ! BIN_CHANGES="$(rsync "${DRY[@]}" -zc --chmod=F755 --itemize-changes \
        -e "$RSYNC_RSH" \
        "$BUILD_DIR/nayive" "$REMOTE_USER@$REMOTE_HOST:$REMOTE_BIN")"; then
    echo "ERROR: binary rsync to $REMOTE_USER@$REMOTE_HOST:$REMOTE_BIN failed." >&2
    exit 1
fi
[ -n "$BIN_CHANGES" ] && printf '%s\n' "$BIN_CHANGES"

# ------------------------------------------------------------------------------
# 2. Apps — client/apps/ -> $REMOTE_APPS_DIR/  (recursive, a mirror)
# -rltz: recurse, keep symlinks + mtimes, compress; no owner/group/perms.
# --delete-delay: a file gone from client/apps/ (an old engine, a renamed page)
# is deleted there too, after the transfer, so an open page never meets a gap.
# The --exclude'd names are never deleted (rsync protects what it excludes).
# --delay-updates: the changed files are renamed into place together, at the end.
#
# sw.js (and its .gz) goes ALONE, AFTER everything else: a browser that checks
# for an update mid-copy would install the new service worker and precache a
# mix of old and new files - and a cached page is kept until the next deploy.
# ------------------------------------------------------------------------------
echo "==> Deploying apps  $APPSSRC/  ->  $REMOTE_USER@$REMOTE_HOST:$REMOTE_APPS_DIR/"
SW_FILES=("$APPSSRC/sw.js")
[ -f "$APPSSRC/sw.js.gz" ] && SW_FILES+=("$APPSSRC/sw.js.gz")
# (Both listings also go to apps.log, for the summary.)
if ! rsync "${DRY[@]}" -rltz --itemize-changes --delete-delay --delay-updates \
      --exclude='.*' --exclude='*~' --exclude='*.swp' \
      --exclude='/sw.js' --exclude='/sw.js.gz' \
      --exclude-from="$SCRIPT_DIR/tools/ayni-extras.txt" \
      -e "$RSYNC_RSH" \
      "$APPSSRC/" "$REMOTE_USER@$REMOTE_HOST:$REMOTE_APPS_DIR/" | tee "$BUILD_DIR/apps.log" ||
   ! rsync "${DRY[@]}" -ltz --itemize-changes --delay-updates \
      -e "$RSYNC_RSH" \
      "${SW_FILES[@]}" "$REMOTE_USER@$REMOTE_HOST:$REMOTE_APPS_DIR/" | tee -a "$BUILD_DIR/apps.log"; then
    echo "ERROR: apps rsync to $REMOTE_USER@$REMOTE_HOST:$REMOTE_APPS_DIR/ failed." >&2
    exit 1
fi

# ------------------------------------------------------------------------------
# 3. Android app — android/build/site/ -> $REMOTE_APK_DIR/
# -c: by checksum. version.json goes LAST, so a phone that sees the new version
# number always finds the new APK already there.
# ------------------------------------------------------------------------------
echo "==> Deploying the Android app  $APKSITE/  ->  $REMOTE_USER@$REMOTE_HOST:$REMOTE_APK_DIR/"
if { [ "$DRY_RUN" = 0 ] && ! ssh "${SSH_OPTS[@]}" "$REMOTE_USER@$REMOTE_HOST" "mkdir -p '$REMOTE_APK_DIR'"; } ||
   ! rsync "${DRY[@]}" -rlzc --itemize-changes --exclude='version.json' \
      -e "$RSYNC_RSH" "$APKSITE/" "$REMOTE_USER@$REMOTE_HOST:$REMOTE_APK_DIR/" | tee "$BUILD_DIR/apk.log" ||
   ! rsync "${DRY[@]}" -zc --itemize-changes \
      -e "$RSYNC_RSH" "$APKSITE/version.json" "$REMOTE_USER@$REMOTE_HOST:$REMOTE_APK_DIR/version.json"; then
    echo "ERROR: Android app rsync to $REMOTE_USER@$REMOTE_HOST:$REMOTE_APK_DIR/ failed." >&2
    exit 1
fi

# ------------------------------------------------------------------------------
# Restart the service only if the binary actually changed (apps/ alone is
# static and needs no restart) - and only if the service really runs it.
# An unchanged binary still needs one when the running process is an OLDER
# copy: a restart that failed last time (no sudo) leaves the new file in place
# and the old process running, its exe shown as "(deleted)".
# ------------------------------------------------------------------------------
if [ -z "$BIN_CHANGES" ] && ssh "${SSH_OPTS[@]}" "$REMOTE_USER@$REMOTE_HOST" \
        "pid=\$(systemctl show -p MainPID --value '$SERVICE'); [ \"\${pid:-0}\" != 0 ] && readlink /proc/\$pid/exe | grep -q ' (deleted)\$'"; then
    BIN_CHANGES="the running $SERVICE is an older binary than $REMOTE_BIN"
    echo "==> $BIN_CHANGES"
fi

if [ "$DRY_RUN" = 1 ]; then
    if [ -z "$BIN_CHANGES" ]; then
        echo "==> DRY RUN: server binary unchanged — no restart needed."
    else
        echo "==> DRY RUN: a real deploy would restart $SERVICE ($BIN_CHANGES)"
    fi
    echo "==> Dry run complete — nothing was changed on the VPS."
    RESTART="${BIN_CHANGES:+would restart}"; RESTART="${RESTART:-not needed}"
    summary
    exit 0
elif [ -z "$BIN_CHANGES" ]; then
    echo "==> Server binary unchanged — service not restarted."
elif ! ssh "${SSH_OPTS[@]}" "$REMOTE_USER@$REMOTE_HOST" \
        "systemctl show -p ExecStart '$SERVICE' | grep -qF '$REMOTE_BIN '"; then
    echo "==> NOT restarted: $SERVICE does not run $REMOTE_BIN."                  >&2
    echo "    The binary is in place. On the VPS, set in /etc/systemd/system/$SERVICE:" >&2
    echo "      WorkingDirectory=$REMOTE_RUNROOT"                                   >&2
    echo "      ExecStart=$REMOTE_BIN -config $REMOTE_RUNROOT/config/server.json"   >&2
    echo "      AmbientCapabilities=CAP_NET_BIND_SERVICE"                           >&2
    echo "    then: sudo systemctl daemon-reload && sudo systemctl restart $SERVICE" >&2
    RESTART="NOT DONE - $SERVICE does not run $REMOTE_BIN (see above)"
else
    echo "==> Restarting $SERVICE ($BIN_CHANGES)"
    # -t: allocate a remote TTY so 'sudo' can prompt for a password if this user
    # doesn't have passwordless sudo for the unit. To skip the prompt entirely,
    # on the VPS: echo "$REMOTE_USER ALL=(root) NOPASSWD: /usr/bin/systemctl restart $SERVICE, /usr/bin/systemctl status $SERVICE" | sudo tee /etc/sudoers.d/nayive
    ssh -t "${SSH_OPTS[@]}" "$REMOTE_USER@$REMOTE_HOST" \
        "sudo systemctl restart '$SERVICE' && systemctl --no-pager --lines=0 status '$SERVICE'" \
        || { echo "ERROR: could not restart $SERVICE — restart it by hand:" >&2
             echo "       ssh -t -p $REMOTE_PORT $REMOTE_USER@$REMOTE_HOST sudo systemctl restart $SERVICE" >&2
             RESTART="FAILED - restart it by hand (see above)"
             summary
             exit 1; }
    RESTART="done"
fi

echo "==> Deploy complete."
summary
