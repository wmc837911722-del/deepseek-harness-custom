#!/bin/sh
set -eu
unset NODE_OPTIONS NODE_PATH ELECTRON_RUN_AS_NODE
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)
if [ -z "${DSH_DESKTOP_DIR:-}" ]; then
  DSH_DESKTOP_DIR="/Applications/DeepSeek Harness.app"
  if [ ! -d "$DSH_DESKTOP_DIR" ]; then DSH_DESKTOP_DIR="$HOME/Applications/DeepSeek Harness.app"; fi
fi
export DSH_DESKTOP_DIR
node="$DSH_DESKTOP_DIR/Contents/Resources/runtime/primary-runtime/dependencies/node/bin/node"
result=1
if [ -x "$node" ]; then
  result=0
  "$node" "$here/installer/launch.mjs" @ACTION@ || result=$?
else
  echo '请先安装并启动一次 DeepSeek Harness Desktop，或用 DSH_DESKTOP_DIR 指定 .app 的绝对路径。'
fi
if [ -t 0 ]; then printf '按回车键关闭。'; read -r _ || true; fi
exit "$result"
