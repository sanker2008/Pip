#!/bin/sh
set -eu
cd "$(dirname "$0")/../.."
service="$PWD/dist/Pip.app/Contents/Resources/service"
node="$service/runtime/node"
[ -x "$node" ] || { echo "Build Pip.app before running the desktop smoke test." >&2; exit 1; }
scratch=$(mktemp -d "${TMPDIR:-/tmp}/pip-mac-smoke.XXXXXX")
export PIP_RUNTIME_DIR="$scratch/runtime"
export PIP_WORKSPACE="$scratch/workspace"
export PIP_PORT
PIP_PORT=$("$node" -e "const s=require('node:net').createServer(); s.listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()})")
cleanup() {
  "$node" "$service/desktop/macos/host.mjs" shutdown >/dev/null 2>&1 || true
  rm -rf "$scratch"
}
trap cleanup EXIT
mkdir -p "$PIP_RUNTIME_DIR" "$PIP_WORKSPACE"
printf "previous version\n" > "$scratch/saved.txt"
"$node" --input-type=module <<'JS'
import {writeFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
const cwd = process.env.PIP_WORKSPACE;
writeFileSync(join(cwd,'native-asset.txt'), 'Pip native download\n');
const run = {id:randomUUID(),botId:randomUUID(),taskId:randomUUID(),cwd,title:'Desktop smoke',status:'completed',
  result:'[asset](native-asset.txt)',createdAt:new Date().toISOString()};
writeFileSync(join(process.env.PIP_RUNTIME_DIR,'workbench-'+process.env.PIP_PORT+'.json'),
  JSON.stringify({version:1,bots:[],bindings:[],tasks:[],runs:[run]}));
JS
xcrun swiftc -swift-version 5 desktop/macos/PipApp.swift desktop/macos/DownloadTarget.swift desktop/tests/macos-download.swift -o "$scratch/smoke" -framework AppKit -framework WebKit
"$node" "$service/desktop/macos/host.mjs" open | "$scratch/smoke" "$scratch/saved.txt"
