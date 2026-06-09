#!/usr/bin/env bash
# udev workspace entrypoint.
# Boots a project from its manifest: configure git -> clone -> setup -> build ->
# MCP config -> render supervisor/nginx -> launch all services.
# Best-effort by design: if clone/setup/build fail we STILL start the web UI so
# a human or Claude can open the workspace and fix it.
set -o pipefail

MANIFEST="${UDEV_MANIFEST:-/etc/udev/project.yaml}"
WORKSPACE="${UDEV_WORKSPACE:-/workspace}"
LOG_DIR="$WORKSPACE/.udev/logs"
RUN_DIR="${UDEV_RUN_DIR:-/opt/udev/run}"
RENDER="node /opt/udev/render.mjs"

mkdir -p "$LOG_DIR" "$RUN_DIR" "$(dirname "${UDEV_NGINX_CONF:-/etc/nginx/dynamic/x}")"
echo "[udev] manifest=$MANIFEST workspace=$WORKSPACE"

# ---------------------------------------------------------------------------
# Git credentials (passed through at runtime; never baked into the image).
# ---------------------------------------------------------------------------
[ -n "${GIT_USER_NAME:-}" ]  && git config --global user.name  "$GIT_USER_NAME"
[ -n "${GIT_USER_EMAIL:-}" ] && git config --global user.email "$GIT_USER_EMAIL"
git config --global --add safe.directory "$WORKSPACE" 2>/dev/null || true

if [ -n "${GIT_TOKEN:-}" ]; then
  git config --global credential.helper store
  printf 'https://%s:%s@%s\n' "${GIT_TOKEN_USER:-oauth2}" "$GIT_TOKEN" "${GIT_HOST:-github.com}" > "$HOME/.git-credentials"
  chmod 600 "$HOME/.git-credentials"
  echo "[udev] configured HTTPS git credentials for ${GIT_HOST:-github.com}"
fi

if [ -n "${GIT_SSH_KEY:-}" ] && [ -f "${GIT_SSH_KEY}" ]; then
  mkdir -p "$HOME/.ssh" && chmod 700 "$HOME/.ssh"
  cp "$GIT_SSH_KEY" "$HOME/.ssh/id_ed25519" && chmod 600 "$HOME/.ssh/id_ed25519"
  ssh-keyscan -H "${GIT_HOST:-github.com}" >> "$HOME/.ssh/known_hosts" 2>/dev/null || true
  echo "[udev] configured SSH key for ${GIT_HOST:-github.com}"
fi

# ---------------------------------------------------------------------------
# Manifest env -> this shell, so every child process inherits it.
# ---------------------------------------------------------------------------
eval "$($RENDER env)" || echo "[udev] WARN: failed to load manifest env"

# ---------------------------------------------------------------------------
# Clone repo if declared and workspace not already a checkout.
# ---------------------------------------------------------------------------
REPO_LINE="$($RENDER repo)"
REPO="$(printf '%s' "$REPO_LINE" | cut -f1)"
BRANCH="$(printf '%s' "$REPO_LINE" | cut -f2)"
if [ -n "$REPO" ] && [ ! -d "$WORKSPACE/.git" ]; then
  echo "[udev] cloning $REPO (branch=${BRANCH:-default})"
  if [ -n "$BRANCH" ]; then
    git clone --branch "$BRANCH" "$REPO" "$WORKSPACE" 2>&1 | tee "$LOG_DIR/git-clone.log" || echo "[udev] WARN: clone failed"
  else
    git clone "$REPO" "$WORKSPACE" 2>&1 | tee "$LOG_DIR/git-clone.log" || echo "[udev] WARN: clone failed"
  fi
fi

# ---------------------------------------------------------------------------
# In-repo manifest: a repo can ship its own udev.yaml describing how to build /
# run / route / which MCP servers to use. The mounted (bootstrap) manifest only
# needs repo+branch (+ optional prompt); after checkout we switch to the repo's.
# ---------------------------------------------------------------------------
REPO_MANIFEST="${UDEV_REPO_MANIFEST:-$WORKSPACE/udev.yaml}"
if [ -f "$REPO_MANIFEST" ]; then
  echo "[udev] using in-repo manifest $REPO_MANIFEST"
  export UDEV_MANIFEST="$REPO_MANIFEST"
  MANIFEST="$REPO_MANIFEST"
  eval "$($RENDER env)" || echo "[udev] WARN: failed to load repo manifest env"
fi

# ---------------------------------------------------------------------------
# Extra component repos (multi-repo): clone each component that declares its own
# repo into its path. Monorepo components have no repo (they're subdirs).
# ---------------------------------------------------------------------------
while IFS=$'\t' read -r CPATH CREPO CBRANCH; do
  [ -z "$CPATH" ] && continue
  DEST="$WORKSPACE/$CPATH"
  if [ -n "$CREPO" ] && [ ! -d "$DEST/.git" ]; then
    echo "[udev] cloning component $CREPO -> $CPATH (branch=${CBRANCH:-default})"
    mkdir -p "$DEST"
    if [ -n "$CBRANCH" ]; then
      git clone --branch "$CBRANCH" "$CREPO" "$DEST" 2>&1 | tee -a "$LOG_DIR/git-clone.log" || echo "[udev] WARN: component clone failed: $CREPO"
    else
      git clone "$CREPO" "$DEST" 2>&1 | tee -a "$LOG_DIR/git-clone.log" || echo "[udev] WARN: component clone failed: $CREPO"
    fi
  fi
done < <($RENDER component-repos)

# ---------------------------------------------------------------------------
# MCP servers for Claude: project servers from the manifest (merged into
# .mcp.json) + a built-in udev-logs server registered at user scope so Claude
# can list/tail/search every process and frontend log as first-class tools.
# ---------------------------------------------------------------------------
$RENDER mcp || true
$RENDER promote || true   # merge opted-in component .mcp.json / CLAUDE.md up to the workspace root
$RENDER approval || true  # install the Slack-approval PreToolUse hook (if UDEV_APPROVAL_GATE set)
if [ "${UDEV_MCP:-1}" != "0" ]; then
  claude mcp remove udev -s user >/dev/null 2>&1 || true
  claude mcp remove udev-logs -s user >/dev/null 2>&1 || true   # legacy name
  if claude mcp add -s user udev \
       -e UDEV_WORKSPACE="$WORKSPACE" \
       -e UDEV_LOG_DIR="$LOG_DIR" \
       -e UDEV_MANIFEST="$UDEV_MANIFEST" \
       -e UDEV_SUPERVISOR_CONF="$RUN_DIR/supervisord.conf" \
       -e UDEV_NGINX_CONF="${UDEV_NGINX_CONF:-/etc/nginx/dynamic/nginx.conf}" \
       -- node /opt/udev/udev-mcp.mjs >/dev/null 2>&1; then
    echo "[udev] registered udev MCP (describe/build/start/stop/restart + logs)"
  else
    echo "[udev] WARN: could not register udev MCP (logs still readable at $LOG_DIR)"
  fi
fi

# ---------------------------------------------------------------------------
# Setup + build steps, per component (best-effort; failures logged, not fatal).
# render emits a bash script that cd's into each component path with its env.
# ---------------------------------------------------------------------------
run_phase() {
  local phase="$1" script="$RUN_DIR/$1.sh"
  $RENDER steps "$phase" > "$script"
  bash "$script" 2>&1 | tee "$LOG_DIR/$phase.log"
}
run_phase setup
run_phase build

# ---------------------------------------------------------------------------
# Render runtime configs and launch everything under supervisord (PID 1).
# ---------------------------------------------------------------------------
$RENDER supervisor
$RENDER nginx || echo "[udev] WARN: nginx render failed (ok if routing handled externally)"

echo "[udev] starting services (claude-ui, code-server, logserver, run:*)"
exec supervisord -c "$RUN_DIR/supervisord.conf"
