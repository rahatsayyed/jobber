#!/usr/bin/env bash
# Launch Claude Code for a named window of the Jobber tmux session (manager and any window listed in config/manager-windows.json).
# Loads the project env line by line (plain parsing, nothing in it is ever executed)
# so MCP servers get their credentials, and never skips permissions.
# The Telegram bridge keys are NOT exported into the Claude process.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && cd .. && pwd)"
ENV_FILE="$ROOT/.env"

if [ -f "$ENV_FILE" ]; then
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%$'\r'}"
    case "$line" in
      ''|'#'*) continue ;;
    esac
    line="${line#export }"
    if [[ ! "$line" =~ ^[A-Za-z_][A-Za-z0-9_]*= ]]; then
      continue
    fi
    k="${line%%=*}"
    v="${line#*=}"
    case "$k" in
      TELEGRAM_BOT_TOKEN|ALLOWED_USERS) continue ;;
      PATH|HOME|SHELL|IFS|ENV|BASH_ENV|BASH_*|LD_*|DYLD_*|NODE_OPTIONS|PYTHON*|PS4|PROMPT_COMMAND) continue ;;
      UID|EUID|PPID|BASHOPTS|SHELLOPTS) continue ;;
    esac
    if [[ "$v" =~ ^\"(.*)\"$ ]]; then
      v="${BASH_REMATCH[1]}"
    elif [[ "$v" =~ ^\'(.*)\'$ ]]; then
      v="${BASH_REMATCH[1]}"
    fi
    export "$k=$v"
  done < "$ENV_FILE"
fi
# Choke point: refuse any request to skip or bypass permissions. Messages are fixed and never
# echo argument or variable values.
shopt -s nocasematch
for arg in "$@"; do
  case "$arg" in
    *skip-permissions*|*bypasspermissions*)
      echo "claude-session: refusing to start Claude with a permission-skipping argument" >&2
      exit 1
      ;;
  esac
done
if [ -n "${IS_SANDBOX:-}" ]; then
  echo "claude-session: refusing to start Claude with IS_SANDBOX set" >&2
  exit 1
fi
while IFS= read -r name; do
  case "$name" in
    *SKIP*|*BYPASS*)
      echo "claude-session: refusing to start Claude with a permission-skipping CLAUDE_CODE_ variable set" >&2
      exit 1
      ;;
  esac
done < <(compgen -v CLAUDE_CODE_ || true)
shopt -u nocasematch
cd "$ROOT"
# The bot token must never reach a Claude window, even when the parent environment carries it.
unset TELEGRAM_BOT_TOKEN
# Project MCP servers only: the owner's user-level servers (for example a python code-review-graph server) would start in the chat
# window and eat memory and CPU. The chat window gets only the servers of config/window-mcp.json (written by ensureChatWindow to
# .jobber/window-mcp/chat.json); without that file it gets all of .mcp.json.
MCP_CONFIG="$ROOT/.jobber/window-mcp/chat.json"
if [ ! -f "$MCP_CONFIG" ]; then
  MCP_CONFIG="$ROOT/.mcp.json"
fi
if [ -f "$MCP_CONFIG" ]; then
  exec claude "$@" --mcp-config "$MCP_CONFIG" --strict-mcp-config
fi
exec claude "$@"
