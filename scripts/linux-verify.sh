#!/usr/bin/env bash
# INFRA-WSL-01: local Linux verification helper (WSL Ubuntu, non-root user
# `goalverify`, Owner 2026-12-11).
#
# Windows (E:\PRJ\goal-starter) stays the primary development source. This
# script copies a CONTROLLED set of files into the isolated Linux workspace
# /home/goalverify/goal-verify and runs the Linux verification set there as
# the unprivileged `goalverify` user (uid 1000). No sudo is needed for the
# verification legs when the script itself is invoked as goalverify:
#
#   wsl.exe -d Ubuntu -u goalverify -- bash /mnt/e/PRJ/goal-starter/scripts/linux-verify.sh [flags]
#
# Invoking it as root is also supported: the sync then chowns the transferred
# files to goalverify and every verification leg is dropped to goalverify via
# `runuser`. The default Ubuntu user, the global WSL settings, other projects
# and `wsl --shutdown` are never touched.
#
# Sync model (controlled set, never arbitrary untracked files):
#   - the manifest is built from the SOURCE repository's git state: every
#     tracked file (git ls-files, which includes uncommitted modifications)
#     plus the explicitly allowed new files listed in ALLOWED_NEW;
#   - rsync transfers exactly the manifest (--files-from);
#   - after the transfer, every file in the destination that is NOT in the
#     manifest is removed (node_modules/ and the workspace marker are kept),
#     then empty directories are pruned — the destination is an exact mirror
#     of the manifest;
#   - --delete-style removal only ever runs after the destination guard: the
#     absolute destination path must be exactly $WSL_DEST and it must contain
#     the marker file .goal-verify-workspace; otherwise the script refuses.
#
# Flags: --sync-only (sync, no legs), --no-sync (legs only, no sync),
#        --suites "a.cjs b.cjs" (run a subset of the browser suites).
# Exit code: the number of failed legs (0 = all legs passed).
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_SRC="$(cd "$SCRIPT_DIR/.." && pwd)"
# Normalize a possible /mnt/... source to the Windows-drive mount form.
case "$REPO_SRC" in
  /mnt/[a-zA-Z]/PRJ/goal-starter) : ;;
  *) REPO_SRC="/mnt/e/PRJ/goal-starter" ;;
esac

GO_VERSION="$(tr -d '\r\n' < "$REPO_SRC/.go-version" 2>/dev/null || echo unknown)"
GV_HOME="/home/goalverify"
WSL_DEST="$GV_HOME/goal-verify"
MARKER="$WSL_DEST/.goal-verify-workspace"
GO_BIN="$GV_HOME/toolchains/go${GO_VERSION}/bin"
# Explicitly allowed new (not yet tracked) files. Anything untracked outside
# this list is NEVER synced.
ALLOWED_NEW=("scripts/linux-verify.sh")

IS_ROOT=0
[ "$(id -u)" = "0" ] && IS_ROOT=1

DO_SYNC=1
DO_SUITES=1
SUITES=""
while [ $# -gt 0 ]; do
  case "$1" in
    --sync-only) DO_SUITES=0; shift ;;
    --no-sync)   DO_SYNC=0;   shift ;;
    --suites)    SUITES="$2"; shift 2 ;;
    *)           shift ;;
  esac
done

# Run a command as goalverify (directly when we already are that user).
as_gv() {
  if [ "$IS_ROOT" = "1" ]; then
    runuser -u goalverify -- env \
      HOME="$GV_HOME" \
      PATH="$GO_BIN:$GV_HOME/go/bin:/usr/local/bin:/usr/bin:/bin" \
      GOPATH="$GV_HOME/go" GOMODCACHE="$GV_HOME/go/pkg/mod" GOCACHE="$GV_HOME/.cache/go-build" \
      GOFLAGS=-buildvcs=false GOTOOLCHAIN=local \
      npm_config_cache="$GV_HOME/.npm" \
      "$@"
  else
    env \
      PATH="$GO_BIN:$GV_HOME/go/bin:/usr/local/bin:/usr/bin:/bin" \
      GOPATH="$GV_HOME/go" GOMODCACHE="$GV_HOME/go/pkg/mod" GOCACHE="$GV_HOME/.cache/go-build" \
      GOFLAGS=-buildvcs=false GOTOOLCHAIN=local \
      npm_config_cache="$GV_HOME/.npm" \
      "$@"
  fi
}

if [ "$DO_SYNC" = "1" ]; then
  echo "== sync $REPO_SRC -> $WSL_DEST (controlled manifest) =="
  # Destination guard: refuse any deletion-style sync to an unverified path.
  if [ ! -f "$MARKER" ]; then
    echo "REFUSED: destination guard failed — $MARKER not found." >&2
    echo "The workspace must be initialized once (marker file present) before --delete-style sync." >&2
    exit 2
  fi
  MANIFEST="$(mktemp /tmp/goal-verify-manifest.XXXXXX)"
  # The repository lives on a Windows drive: git refuses it for a different
  # uid (dubious ownership). Scope the exception to THIS invocation only —
  # no global git configuration is changed.
  if ! git -c safe.directory="$REPO_SRC" -C "$REPO_SRC" ls-files > "$MANIFEST"; then
    echo "manifest generation FAILED (git ls-files)" >&2
    rm -f "$MANIFEST"
    exit 2
  fi
  {
    printf '%s\n' "${ALLOWED_NEW[@]}"
  } >> "$MANIFEST"
  sort -u -o "$MANIFEST" "$MANIFEST"
  # Sanity: a near-empty manifest means git failed silently — refuse to sync
  # (and never to run the mirror sweep) on a truncated file set.
  if [ "$(wc -l < "$MANIFEST")" -lt 10 ]; then
    echo "REFUSED: manifest has fewer than 10 entries — git ls-files likely failed" >&2
    rm -f "$MANIFEST"
    exit 2
  fi
  # Drop manifest entries that do not exist in the source (renames/deletes).
  FILTERED="$(mktemp /tmp/goal-verify-manifest-f.XXXXXX)"
  while IFS= read -r f; do
    [ -f "$REPO_SRC/$f" ] && printf '%s\n' "$f" >> "$FILTERED"
  done < "$MANIFEST"
  # The mirror sweep runs as goalverify; make the manifest readable by it.
  chmod 644 "$FILTERED"
  RSYNC_OPTS=(-rt --files-from="$FILTERED")
  [ "$IS_ROOT" = "1" ] && RSYNC_OPTS+=(--chown=goalverify:goalverify)
  rsync "${RSYNC_OPTS[@]}" "$REPO_SRC/" "$WSL_DEST/"
  SYNC_RC=$?
  rm -f "$MANIFEST"
  if [ "$SYNC_RC" != "0" ]; then
    echo "sync FAILED (rsync exit $SYNC_RC)" >&2
    rm -f "$FILTERED"
    exit 2
  fi
  # Mirror cleanup: remove destination files outside the manifest (never
  # node_modules/, never the marker), then prune empty directories. Runs as
  # goalverify (least privilege) even when the script itself is root.
  as_gv bash -c '
    dest="$1"; manifest="$2"; tag="$$"
    cd "$dest" || exit 0
    find . -path ./node_modules -prune -o -path ./tests/browser/node_modules -prune -o \
      ! -name ".goal-verify-workspace" -type f -print | sed "s|^\./||" | sort > "/tmp/gv-dest-$tag.txt"
    sort -u "$manifest" > "/tmp/gv-manifest-$tag.txt"
    comm -23 "/tmp/gv-dest-$tag.txt" "/tmp/gv-manifest-$tag.txt" | while IFS= read -r stale; do
      rm -f -- "$dest/$stale"
    done
    find "$dest" -type d -empty -not -path "*/node_modules*" -delete 2>/dev/null
    rm -f "/tmp/gv-dest-$tag.txt" "/tmp/gv-manifest-$tag.txt"
  ' _ "$WSL_DEST" "$FILTERED"
  rm -f "$FILTERED"
  echo "sync done"
fi
[ "$DO_SUITES" = "1" ] || exit 0

if [ ! -d "$WSL_DEST/cmd" ]; then
  echo "workspace $WSL_DEST not initialized (run a sync first)" >&2
  exit 2
fi

FAILURES=0

run_leg() {
  local name="$1"; shift
  echo ""
  echo "== LEG: $name =="
  as_gv "$@"
  local rc=$?
  if [ "$rc" = "0" ]; then
    echo "== LEG PASS: $name =="
  else
    echo "== LEG FAIL: $name (exit $rc) =="
    FAILURES=$((FAILURES + 1))
  fi
}

run_leg "go vet" bash -c "cd '$WSL_DEST' && go vet ./..."
run_leg "go test" bash -c "cd '$WSL_DEST' && go test -timeout 20m ./..."
run_leg "go test -race" bash -c "cd '$WSL_DEST' && CGO_ENABLED=1 go test -race -timeout 20m ./..."
run_leg "linux build" bash -c "cd '$WSL_DEST' && go build -o /tmp/goal-linux-verify ./cmd/goal"

if as_gv bash -c 'command -v govulncheck >/dev/null 2>&1'; then
  run_leg "govulncheck" bash -c "cd '$WSL_DEST' && govulncheck ./..."
else
  echo "== LEG: govulncheck — NOT RUN (not installed for goalverify) =="
fi

if [ -d "$WSL_DEST/tests/browser" ]; then
  if [ ! -d "$WSL_DEST/tests/browser/node_modules" ]; then
    echo ""
    echo "== npm ci =="
    as_gv bash -c "cd '$WSL_DEST/tests/browser' && npm ci --no-audit --no-fund"
    if [ $? != "0" ]; then echo "npm ci FAILED"; FAILURES=$((FAILURES + 1)); fi
  fi
  if [ -z "$SUITES" ]; then
    SUITES=$(as_gv node -e 'const s=require(process.argv[1]).scripts.test; console.log(s.replace(/node /g,"").split(/\s+/).filter(t=>t.endsWith(".cjs")).join(" "))' "$WSL_DEST/tests/browser/package.json" 2>/dev/null || \
      echo "core.cjs responsive.cjs orphan.cjs migration.cjs pipeline.cjs stress.cjs validation.cjs i18n.cjs connection.cjs acceptance.cjs instance-id.cjs portable.cjs exit-reason.cjs https.cjs stopping.cjs resources.cjs branding.cjs entity-copy.cjs ui-feedback.cjs commands.cjs instructions.cjs instruction-editor.cjs form-standard.cjs")
  fi
  for suite in $SUITES; do
    run_leg "browser $suite" bash -c "cd '$WSL_DEST/tests/browser' && node '$suite'"
  done
fi

echo ""
if [ "$FAILURES" = "0" ]; then
  echo "LINUX VERIFY: ALL LEGS PASS"
else
  echo "LINUX VERIFY: $FAILURES LEG(S) FAILED"
fi
[ "$FAILURES" -gt 254 ] && FAILURES=254
exit "$FAILURES"