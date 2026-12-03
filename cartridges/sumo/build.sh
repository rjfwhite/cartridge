#!/bin/sh
# Build PILLDRIVER (Box3D + Recast/Detour + the sumo cartridge) to pure WASM
# (zero imports). C and C++ compiled separately, linked with wasm-ld via
# clang++. Reuses box3d's wasm stubs — no wall clock / threads in the sandbox.
set -e
cd "$(dirname "$0")/../.."

SDK=vendor/wasi-sdk-25.0-arm64-macos
B3=vendor/box3d-catto
RN=vendor/recastnavigation
OBJ=target/sumo-obj
mkdir -p $OBJ

CFLAGS="--target=wasm32-wasi -O2 -DNDEBUG -msimd128"

# C: Box3D + the cartridge + stubs
for src in $(ls $B3/src/*.c | grep -v timer.c) cartridges/box3d/wasm_stubs.c cartridges/sumo/cartridge.c; do
  out=$OBJ/$(basename "$src" .c).o
  if [ ! -f "$out" ] || [ "$src" -nt "$out" ]; then
    $SDK/bin/clang -c $CFLAGS -std=c17 -I $B3/include -I $B3/src -o "$out" "$src"
  fi
done

# C++: Recast + Detour + the nav wrapper
for src in $RN/Recast/Source/*.cpp $RN/Detour/Source/*.cpp cartridges/sumo/nav.cpp; do
  out=$OBJ/$(basename "$src" .cpp).o
  if [ ! -f "$out" ] || [ "$src" -nt "$out" ]; then
    $SDK/bin/clang++ -c $CFLAGS -std=c++17 -fno-exceptions -fno-rtti \
      -I $RN/Recast/Include -I $RN/Detour/Include -o "$out" "$src"
  fi
done

$SDK/bin/clang++ \
  --target=wasm32-wasi -mexec-model=reactor \
  -fno-exceptions -fno-rtti \
  -Wl,-z,stack-size=1048576 \
  -o cartridges/sumo/site/sumo.wasm \
  $OBJ/*.o

ls -la cartridges/sumo/site/sumo.wasm
