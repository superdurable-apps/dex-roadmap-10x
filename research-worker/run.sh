#!/usr/bin/env bash
# Starts the roadmap research worker on this machine. It sources its settings from
# RESEARCH_WORKER_ENV (default ~/.dex/agents/roadmap-research.env, mode 600)
# and pulls the roadmap-research task queue until Ctrl+C or SIGTERM.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
root="$(cd "${here}/.." && pwd -P)"
env_file="${RESEARCH_WORKER_ENV:-${HOME}/.dex/agents/roadmap-research.env}"

if [[ ! -f "${env_file}" ]]; then
  echo "run.sh: no env file at ${env_file}; copy research-worker/env.example there and chmod 600 it" >&2
  exit 1
fi
mode="$(stat -f %Lp "${env_file}" 2>/dev/null || stat -c %a "${env_file}")"
if [[ "${mode}" != 600 && "${mode}" != 400 ]]; then
  echo "run.sh: ${env_file} is mode ${mode}; it holds an API key, chmod 600 it" >&2
  exit 1
fi

export PATH="${HOME}/.local/bin:${HOME}/.local/node/bin:${PATH}"
set -a
# shellcheck disable=SC1090
source "${env_file}"
set +a

if [[ -n "${DEX_API_KEY:-}" && "${DEX_API_KEY}" == REPLACE_ME* ]]; then
  echo "run.sh: DEX_API_KEY in ${env_file} is still the template placeholder" >&2
  exit 1
fi
# claude uses this machine's Claude Code login, not an API key, unless the env file says otherwise.
if [[ "${RESEARCH_KEEP_ANTHROPIC_API_KEY:-false}" != true ]]; then
  unset ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN
fi
# The worker runs on the repository root's node_modules (one @superdurable/dex with the engine).
if [[ ! -f "${root}/node_modules/@superdurable/dex/package.json" ]]; then
  echo "run.sh: run 'npm ci' (or 'make bootstrap') in ${root} first" >&2
  exit 1
fi

cd "${here}"
exec node src/main.ts
