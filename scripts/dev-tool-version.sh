#!/usr/bin/env bash
# Read bootstrap versions without requiring Mise, Node or another TOML parser.
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
key="${1:?Usage: dev-tool-version.sh TOOL}"
if [[ "$key" == rust ]]; then
    awk -F '"' '/^channel = "/ { print $2; found = 1; exit } END { if (!found) exit 1 }' "$root/rust-toolchain.toml"
else
    awk -v key="$key" '
        /^\[tools\]$/ { tools = 1; next }
        /^\[/ { tools = 0 }
        tools {
            name = $0
            sub(/[[:space:]]*=.*/, "", name)
            gsub(/^"|"$/, "", name)
            if (name != key) next
            value = $0
            sub(/^[^=]*=[[:space:]]*"/, "", value)
            sub(/".*$/, "", value)
            if (value !~ /^[0-9][0-9A-Za-z.+-]*$/) exit 1
            print value
            found = 1
            exit
        }
        END { if (!found) exit 1 }
    ' "$root/mise.toml"
fi
