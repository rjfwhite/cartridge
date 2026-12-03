#!/bin/sh
# Build LUACART (Lua 5.4 + shim + embedded game.lua) to pure WASM (zero
# imports). The interpreter compiles under wasi-sdk with two adaptations:
# WASI severed at the syscall layer (wasi_stubs.c) and setjmp-free fatal
# error handling (luacart_conf.h, force-included into every Lua TU).
set -e
cd "$(dirname "$0")/../.."

SDK=vendor/wasi-sdk-25.0-arm64-macos
LUA=vendor/lua-5.4.7/src
OBJ=target/luacart-obj
mkdir -p $OBJ

CFLAGS="--target=wasm32-wasi -O2 -DNDEBUG"

# embed the game: game.lua -> a C byte array the shim compiles in
python3 - <<'PY'
data = open("cartridges/lua/game.lua", "rb").read()
out = open("cartridges/lua/game_lua.h", "w")
out.write("// generated from game.lua by build.sh — do not edit\n")
out.write("static const unsigned char game_lua[] = {\n")
for i in range(0, len(data), 16):
    out.write("\t" + "".join(f"0x{b:02x}, " for b in data[i:i+16]) + "\n")
out.write("\t0x00\n};\n")
PY

# the deterministic Lua subset: core VM + base/table/string/math. No io, no
# os, no coroutines (longjmp), no package/debug/utf8.
LUA_SRCS="lapi lauxlib lbaselib lcode lctype ldebug ldo ldump lfunc lgc llex \
lmathlib lmem lobject lopcodes lparser lstate lstring lstrlib ltable ltablib \
ltm lundump lvm lzio"

for name in $LUA_SRCS; do
  src=$LUA/$name.c
  out=$OBJ/$name.o
  if [ ! -f "$out" ] || [ "$src" -nt "$out" ] || [ cartridges/lua/luacart_conf.h -nt "$out" ]; then
    $SDK/bin/clang -c $CFLAGS -std=c99 -include cartridges/lua/luacart_conf.h -I cartridges/lua -I $LUA -o "$out" "$src"
  fi
done

# the shim + stubs recompile every build (game_lua.h just regenerated)
$SDK/bin/clang -c $CFLAGS -std=c17 -I $LUA -I cartridges/lua -o $OBJ/shim.o cartridges/lua/shim.c
$SDK/bin/clang -c $CFLAGS -std=c17 -o $OBJ/wasi_stubs.o cartridges/lua/wasi_stubs.c

# --initial-memory: the shim pre-grows the dlmalloc arena past the Lua heap
# budget at first init, so linear memory stays FIXED (snapshot contract)
$SDK/bin/clang \
  --target=wasm32-wasi -mexec-model=reactor \
  -Wl,-z,stack-size=1048576 \
  -Wl,--initial-memory=25165824 \
  -o cartridges/lua/site/luacart.wasm \
  $OBJ/*.o

ls -la cartridges/lua/site/luacart.wasm
