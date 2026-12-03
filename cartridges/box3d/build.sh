#!/bin/sh
# Build Erin Catto's Box3D + our cartridge wrapper to pure WASM (zero imports).
# timer.c is excluded — see wasm_stubs.c (no wall clock / threads inside
# the deterministic sandbox).
set -e
cd "$(dirname "$0")/../.."

SDK=vendor/wasi-sdk-25.0-arm64-macos
B3=vendor/box3d-catto

SRCS=$(ls $B3/src/*.c | grep -v timer.c)

$SDK/bin/clang \
  --target=wasm32-wasi -mexec-model=reactor \
  -O2 -DNDEBUG -std=c17 -msimd128 \
  -I $B3/include -I $B3/src \
  -Wl,-z,stack-size=1048576 \
  -o cartridges/box3d/site/box3d.wasm \
  $SRCS \
  cartridges/box3d/wasm_stubs.c \
  cartridges/box3d/cartridge.c

ls -la cartridges/box3d/site/box3d.wasm
