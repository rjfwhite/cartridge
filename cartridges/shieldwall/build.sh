#!/bin/sh
# Build SHIELDWALL (Box3D + the battle cartridge) to pure WASM (zero
# imports). No Recast/Detour here — soldiers are the AI. Reuses box3d's
# wasm stubs and object cache shape from the sumo build.
set -e
cd "$(dirname "$0")/../.."

SDK=vendor/wasi-sdk-25.0-arm64-macos
B3=vendor/box3d-catto
OBJ=target/shieldwall-obj
mkdir -p $OBJ

CFLAGS="--target=wasm32-wasi -O2 -DNDEBUG -msimd128"

for src in $(ls $B3/src/*.c | grep -v timer.c) cartridges/box3d/wasm_stubs.c cartridges/shieldwall/cartridge.c; do
  out=$OBJ/$(basename "$src" .c).o
  if [ ! -f "$out" ] || [ "$src" -nt "$out" ]; then
    $SDK/bin/clang -c $CFLAGS -std=c17 -I $B3/include -I $B3/src -o "$out" "$src"
  fi
done

# --initial-memory: Box3D grows contact arenas as the phalanxes collide;
# pre-sizing the heap keeps linear memory FIXED after init, which the
# snapshot/rollback contract requires (restore = memcpy of equal sizes)
$SDK/bin/clang \
  --target=wasm32-wasi -mexec-model=reactor \
  -Wl,-z,stack-size=1048576 \
  -Wl,--initial-memory=62914560 \
  -o cartridges/shieldwall/site/shieldwall.wasm \
  $OBJ/*.o

ls -la cartridges/shieldwall/site/shieldwall.wasm
