#!/bin/sh
set -eu
cd "$(dirname "$0")/../.."
[ "$(uname -s)" = Darwin ] || { echo 'Build Pip.app on macOS.' >&2; exit 1; }
node -e 'if (+process.versions.node.split(".")[0] < 22) process.exit(1)'
if [ ! -d node_modules/sharp ]; then npm ci --omit=dev; fi
mkdir -p dist
stage=$(mktemp -d "$PWD/dist/.pip-build.XXXXXX")
trap 'rm -rf "$stage"' EXIT HUP INT TERM
bundle="$stage/Pip.app/Contents"
res="$bundle/Resources/service"
mkdir -p "$bundle/MacOS" "$res/desktop/macos" "$res/runtime" dist/.node-cache
version=v24.23.0
case "$(uname -m)" in
  arm64) node_arch=arm64; checksum=fceeebf57c1f4f18aa6aa92114e60e3a55fa8a31210fffac52a2886b24a957c6 ;;
  x86_64) node_arch=x64; checksum=fea7684ed898b204119a840a8283e7062eb61c5a185c1965996d2ebfc36ef666 ;;
  *) echo 'Unsupported macOS architecture.' >&2; exit 1 ;;
esac
node_dist="node-$version-darwin-$node_arch"
archive="dist/.node-cache/$node_dist.tar.gz"
verify_node() { printf '%s  %s\n' "$checksum" "$1" | shasum -a 256 -c - >/dev/null; }
if [ ! -f "$archive" ] || ! verify_node "$archive"; then
  curl --proto '=https' --fail --location --retry 2 "https://nodejs.org/dist/$version/$node_dist.tar.gz" -o "$stage/node.tar.gz"
  verify_node "$stage/node.tar.gz"
  mv "$stage/node.tar.gz" "$archive"
fi
tar -xzOf "$archive" "$node_dist/bin/node" > "$res/runtime/node"
tar -xzOf "$archive" "$node_dist/LICENSE" > "$res/runtime/LICENSE"
chmod 755 "$res/runtime/node"
"$res/runtime/node" --version
xcrun swiftc -O -swift-version 5 -target "$(uname -m)-apple-macos14.0" desktop/macos/*.swift -o "$bundle/MacOS/Pip" -framework AppKit -framework WebKit
cp desktop/macos/Info.plist "$bundle/Info.plist"
cp server.mjs package.json "$res/"
cp -R lib web node_modules "$res/"
mkdir -p "$res/scripts"
cp scripts/import-link.mjs "$res/scripts/"
cp desktop/session.mjs "$res/desktop/"
cp desktop/macos/host.mjs "$res/desktop/macos/"
mkdir "$stage/Pip.iconset"
for size in 16 32 128 256 512; do
  sips -z "$size" "$size" desktop/Pip.png --out "$stage/Pip.iconset/icon_${size}x${size}.png" >/dev/null
  double=$((size*2))
  sips -z "$double" "$double" desktop/Pip.png --out "$stage/Pip.iconset/icon_${size}x${size}@2x.png" >/dev/null
done
iconutil -c icns "$stage/Pip.iconset" -o "$bundle/Resources/Pip.icns"
codesign --force --sign - "$stage/Pip.app"
if [ -e dist/Pip.app ]; then mv dist/Pip.app "$stage/previous.app"; fi
mv "$stage/Pip.app" dist/Pip.app
echo "Built $PWD/dist/Pip.app"
