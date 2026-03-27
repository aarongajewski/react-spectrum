#!/usr/bin/env bash

# Reset this repository to a repeatable "clean slate" and ensure dependencies
# are installed so the project is runnable afterward.
#
# What this script does:
#   1) Verifies we're inside a git work tree.
#   2) Detects the default branch from origin/HEAD (falls back to main/master).
#   3) Fetches the latest commit for that branch from origin.
#   4) Discards all local changes (staged + unstaged).
#   5) Removes untracked files/directories.
#   6) Reinstalls dependencies via Yarn (if available).
#
# Safe to run repeatedly:
#   - git reset/clean are idempotent for an already-clean repo.
#   - install step can be run multiple times.

set -euo pipefail

# Resolve the directory containing this script, even when invoked via a
# relative path, absolute path, or symlink.
SCRIPT_SOURCE="${BASH_SOURCE[0]}"
while [[ -h "$SCRIPT_SOURCE" ]]; do
  SCRIPT_DIR="$(cd -P "$(dirname "$SCRIPT_SOURCE")" && pwd)"
  SCRIPT_SOURCE="$(readlink "$SCRIPT_SOURCE")"
  [[ "$SCRIPT_SOURCE" != /* ]] && SCRIPT_SOURCE="$SCRIPT_DIR/$SCRIPT_SOURCE"
done
SCRIPT_DIR="$(cd -P "$(dirname "$SCRIPT_SOURCE")" && pwd)"

# Resolve the git repository by the script location (not caller CWD) so the
# script consistently resets the intended repository.
if ! REPO_ROOT="$(git -C "$SCRIPT_DIR" rev-parse --show-toplevel 2>/dev/null)"; then
  echo "Error: could not find a git repository for script path: $SCRIPT_DIR"
  exit 1
fi

# Always run against the repository root so behavior is consistent no matter
# where the script is invoked from.
cd "$REPO_ROOT"

echo "==> Determining default branch from origin/HEAD"
DEFAULT_BRANCH=""
if DEFAULT_REF="$(git symbolic-ref -q --short refs/remotes/origin/HEAD 2>/dev/null)"; then
  DEFAULT_BRANCH="${DEFAULT_REF#origin/}"
fi

# Fallbacks if origin/HEAD is unavailable in this clone.
if [[ -z "$DEFAULT_BRANCH" ]]; then
  if git show-ref --verify --quiet refs/remotes/origin/main; then
    DEFAULT_BRANCH="main"
  elif git show-ref --verify --quiet refs/remotes/origin/master; then
    DEFAULT_BRANCH="master"
  else
    echo "Error: could not determine default branch (origin/HEAD, origin/main, origin/master)."
    exit 1
  fi
fi

echo "==> Default branch: $DEFAULT_BRANCH"
echo "==> Fetching latest commit from origin/$DEFAULT_BRANCH"
git fetch origin "$DEFAULT_BRANCH"

echo "==> Resetting tracked files to origin/$DEFAULT_BRANCH"
git reset --hard "origin/$DEFAULT_BRANCH"

echo "==> Removing untracked files/directories"
# Keep ignored files (e.g., caches) by default; remove only untracked content.
git clean -fd

if command -v yarn >/dev/null 2>&1; then
  echo "==> Installing dependencies with Yarn"
  yarn install
else
  echo "Warning: Yarn is not installed; skipping dependency install."
  echo "Install Yarn and run 'yarn install' manually to ensure runnable state."
fi

echo
echo "Repository reset complete."
echo "Current branch: $(git branch --show-current)"
echo "Current commit: $(git rev-parse --short HEAD)"
echo "Working tree status:"
git status --short
