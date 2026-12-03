#!/bin/sh
# Fetch the build inputs that are not committed (regenerable — see .gitignore):
# the WASI SDK (~335MB) used to build all C/C++ cartridges, and the Box2D
# 2.3.1 sources used by the box2d-port cartridge.
set -e
cd "$(dirname "$0")/.."

VERSION=25
ARCH=$(uname -m)
case "$(uname -s)" in
  Darwin) OS=macos ;;
  Linux)  OS=linux ;;
  *) echo "unsupported OS"; exit 1 ;;
esac

DEST="vendor/wasi-sdk-${VERSION}.0-${ARCH}-${OS}"
mkdir -p vendor
if [ -x "$DEST/bin/clang" ]; then
  echo "wasi-sdk already present at $DEST"
else
  URL="https://github.com/WebAssembly/wasi-sdk/releases/download/wasi-sdk-${VERSION}/wasi-sdk-${VERSION}.0-${ARCH}-${OS}.tar.gz"
  echo "fetching $URL"
  curl -sL "$URL" | tar -xz -C vendor/
  echo "installed: $DEST"
fi

# the v2.3.1 tag tarball extracts to box2d-2.3.1/ — exactly the path we build from
if [ -d vendor/box2d-2.3.1/Box2D ]; then
  echo "Box2D 2.3.1 already present at vendor/box2d-2.3.1"
else
  echo "fetching Box2D v2.3.1"
  curl -sL "https://github.com/erincatto/box2d/archive/refs/tags/v2.3.1.tar.gz" | tar -xz -C vendor/
  echo "installed: vendor/box2d-2.3.1"
fi
