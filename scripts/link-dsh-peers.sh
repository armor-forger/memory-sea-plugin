#!/usr/bin/env sh
set -eu
ROOT=$(CDPATH= cd "$(dirname "$0")/.." && pwd)
GLOBAL=${DSH_GLOBAL_DIR:?set DSH_GLOBAL_DIR to the DSH install dir (contains node_modules/@deepseek-ai)}
if [ ! -d "$GLOBAL/node_modules/@deepseek-ai" ]; then
  printf '%s\n' "DSH_GLOBAL_DIR=$GLOBAL has no node_modules/@deepseek-ai" >&2
  exit 1
fi
mkdir -p "$ROOT/node_modules/@deepseek-ai"
for package in cordis dsh-credentials dsh-session dsh-session-store dsh-session-query dsh-settings dsh-system-prompt dsh-tools schemastery; do
  src="$GLOBAL/node_modules/@deepseek-ai/$package"
  dst="$ROOT/node_modules/@deepseek-ai/$package"
  if [ -e "$src" ] && [ ! -e "$dst" ]; then
    ln -s "$src" "$dst"
  fi
done
if [ -e "$GLOBAL/node_modules/zod" ] && [ ! -e "$ROOT/node_modules/zod" ]; then
  ln -s "$GLOBAL/node_modules/zod" "$ROOT/node_modules/zod"
fi
printf '%s\n' "DSH peer links ready under $ROOT/node_modules"
