#!/bin/bash
# Build the last all-JavaScript plugin set from a clean historical checkout.
set -euo pipefail
root=$1
out=$2
mkdir -p "$root" "$out"
git archive 61bffb53ee6cc8cf2cf474df4fc493589df24955 | tar -xf - -C "$root"
# The original Windows ACL probe could not initialize the JS workbench on
# Server 2025. Apply only the existing Windows filesystem adapter to this
# disposable baseline. Never relax the private-directory requirement.
if [[ "${6:-}" == --windows-acl ]]; then
  adapter=dsh-plugin-agent-workbench/windows/setup/home.mjs
  git show "865e057969c0f09bddcce4f454aa0cb018af8195:$adapter" > "$root/$adapter"
  echo "6210c2264e85933eec7c0d9be444036a140b70fff374e35c202788157b5718a4  $root/$adapter" | sha256sum --check -
fi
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
