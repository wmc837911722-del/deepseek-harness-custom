#!/bin/bash
# Build the last all-JavaScript plugin set from a clean historical checkout.
set -euo pipefail
root=$1
out=$2
mkdir -p "$root" "$out"
git archive 61bffb53ee6cc8cf2cf474df4fc493589df24955 | tar -xf - -C "$root"
cd "$root"
python3 -B dsh-bot-skill-catalog/build.py "$3" "$out"
python3 -B dsh-weixin-ticket-replies/build_from_upstream.py "$4" "$out"
python3 -B dsh-plugin-agent-workbench/scripts/codingns-package.py "$5" "$out/codingns-js.tgz"
(
  cd dsh-plugin-agent-workbench
  npm ci --ignore-scripts --include=dev --no-audit --no-fund
  node build.mjs
  node windows/build.mjs
)
for name in agent-workbench codex-cli git-env macos-sidebar-rail; do
  (cd "dsh-plugin-$name" && npm pack --ignore-scripts --silent --pack-destination "$out")
done
