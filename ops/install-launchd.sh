#!/bin/sh
# Copyright 2026 Quantangle
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.
# Install + load the ctxgraph hydrate launchd agent (macOS). Idempotent.
#   ops/install-launchd.sh [--uninstall]
# Env: CTXGRAPH_APP (default ~/.claude/ctxgraph/app), NODE_BIN (default: $(command -v node))
set -e
LABEL=com.ctxgraph.hydrate
HERE="$(cd "$(dirname "$0")" && pwd)"
APP="${CTXGRAPH_APP:-$HOME/.claude/ctxgraph/app}"
NODE="${NODE_BIN:-$(command -v node)}"
DEST="$HOME/Library/LaunchAgents/$LABEL.plist"
DOM="gui/$(id -u)"
if [ "$1" = "--uninstall" ]; then
  launchctl bootout "$DOM/$LABEL" 2>/dev/null || true; rm -f "$DEST"; echo "removed $LABEL"; exit 0
fi
[ -x "$NODE" ] || { echo "install-launchd: node not found (set NODE_BIN)"; exit 1; }
[ -f "$APP/bin/ctxgraph-hydrate" ] || { echo "install-launchd: $APP/bin/ctxgraph-hydrate missing — run ctxgraph-sync first"; exit 1; }
mkdir -p "$HOME/Library/LaunchAgents" "$HOME/.claude/ctxgraph"
sed -e "s#__NODE__#$NODE#g" -e "s#__APP__#$APP#g" -e "s#__HOME__#$HOME#g" "$HERE/$LABEL.plist" > "$DEST.tmp"
plutil -lint "$DEST.tmp" >/dev/null
mv "$DEST.tmp" "$DEST"
launchctl bootout "$DOM/$LABEL" 2>/dev/null || true
launchctl bootstrap "$DOM" "$DEST"
launchctl enable "$DOM/$LABEL" 2>/dev/null || true
echo "installed + loaded $LABEL (every 15 min) -> $DEST"
