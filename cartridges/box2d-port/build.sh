#!/bin/sh
# Build the Box2D 2.3.1 cartridge to pure WASM (zero imports) with wasi-sdk.
# We deliberately do NOT compile vendor b2Settings.cpp / b2Timer.cpp — see
# b2_shims.cpp (no stdio, no wall clock inside the deterministic sandbox).
set -e
cd "$(dirname "$0")/../.."

SDK=vendor/wasi-sdk-25.0-arm64-macos
B2=vendor/box2d-2.3.1/Box2D/Box2D

$SDK/bin/clang++ \
  --target=wasm32-wasi -mexec-model=reactor \
  -O2 -DNDEBUG -fno-exceptions -fno-rtti -Wno-nonportable-include-path \
  -I vendor/box2d-2.3.1/Box2D \
  -Wl,-z,stack-size=1048576 \
  -o cartridges/box2d-port/site/box2dport.wasm \
  $B2/Common/b2BlockAllocator.cpp \
  $B2/Common/b2Draw.cpp \
  $B2/Common/b2Math.cpp \
  $B2/Common/b2StackAllocator.cpp \
  $B2/Collision/*.cpp \
  $B2/Collision/Shapes/*.cpp \
  $B2/Dynamics/*.cpp \
  $B2/Dynamics/Contacts/*.cpp \
  $B2/Dynamics/Joints/b2Joint.cpp \
  cartridges/box2d-port/b2_shims.cpp \
  cartridges/box2d-port/box2d_cartridge.cpp

ls -la cartridges/box2d-port/site/box2dport.wasm
