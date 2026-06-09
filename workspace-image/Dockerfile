# udev workspace image (Linux).
# Per-project runtime: Claude Code CLI + CloudCLI (claudecodeui) web IDE +
# code-server + git + toolchain, all driven by a project manifest.
FROM node:22-bookworm

ENV DEBIAN_FRONTEND=noninteractive

# System packages: git/ssh for checkouts, build tools for native npm modules
# (node-pty, better-sqlite3, bcrypt), ripgrep for search, supervisor for PID 1.
RUN apt-get update && apt-get install -y --no-install-recommends \
      git openssh-client ca-certificates curl jq \
      build-essential python3 python3-setuptools \
      ripgrep sqlite3 zip unzip tree less procps \
      supervisor \
    && rm -rf /var/lib/apt/lists/*

# mikefarah yq (handy for manifest tweaks from the shell inside the workspace).
RUN curl -fsSL https://github.com/mikefarah/yq/releases/latest/download/yq_linux_amd64 \
      -o /usr/local/bin/yq && chmod +x /usr/local/bin/yq

# Claude Code CLI + CloudCLI (claudecodeui) web UI, installed globally.
RUN npm install -g @anthropic-ai/claude-code @cloudcli-ai/cloudcli \
    && claude --version && cloudcli --version

# code-server (browser VS Code) for manual editing.
RUN curl -fsSL https://code-server.dev/install.sh | sh \
    && code-server --version

# udev tooling (manifest renderer, log search, MCP, approval). bin/ -> /opt/udev.
WORKDIR /opt/udev
COPY package.json ./
RUN npm install --omit=dev
COPY bin/ ./
RUN chmod +x entrypoint.sh render.mjs logserver.mjs udev-mcp.mjs approval-broker.mjs approval-hook.mjs

# Minimal default manifest (override by mounting /etc/udev/project.yaml). The
# full schema/reference lives in docs/manifest-reference.yaml.
COPY default-project.yaml /etc/udev/project.yaml

# Run as non-root: Claude Code refuses --dangerously-skip-permissions under root
# for security, and CloudCLI's terminal/agent relies on that flag. The node base
# image already ships a `node` user (uid 1000) — reuse it.
RUN mkdir -p /workspace /opt/udev/run /etc/nginx/dynamic \
    && chown -R node:node /workspace /opt/udev/run /etc/nginx/dynamic

ENV HOME=/home/node \
    UDEV_WORKSPACE=/workspace \
    UDEV_MANIFEST=/etc/udev/project.yaml \
    UDEV_NGINX_CONF=/etc/nginx/dynamic/nginx.conf \
    HOST=0.0.0.0 \
    CLAUDE_CLI_PATH=claude \
    # Claude Code is installed globally as root; as non-root it can't self-update
    # (and shouldn't in a container). Pin the version via the image; rebuild to bump.
    DISABLE_AUTOUPDATER=1
USER node
WORKDIR /workspace

# 3001 claude-ui (CloudCLI) | 8080 code-server | 8090 log search
EXPOSE 3001 8080 8090
ENTRYPOINT ["/opt/udev/entrypoint.sh"]
