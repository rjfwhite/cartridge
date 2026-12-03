// Force-included into every Lua translation unit (build.sh -include).
//
// Lua's error handling is setjmp/longjmp; wasmtime 27 has no exception
// support and nondeterministic unwinding has no place in the sandbox
// anyway. So errors are FATAL: LUAI_THROW hands the lua_State to the shim,
// which copies the message into the exported error buffer and traps. The
// happy path never jumps, so LUAI_TRY degenerates to "just run it".
void luacart_throw( void* L );
#define LUAI_THROW( L, c ) luacart_throw( L )
#define LUAI_TRY( L, c, a ) { a }
#define luai_jmpbuf int

// wasm has no signals; the GC's interrupt flag is a plain int here
#define l_signalT int

// table.sort's pivot "randomization" reads clock()+time() — wasi-libc has
// no clock() and the sandbox has no wall time. A constant pivot is exactly
// as good and exactly deterministic.
#define l_randomizePivot( L ) 0xC0FFEEu

// deterministic string-hash seed: the default mixes time(NULL) and ASLR;
// wasm addresses are already deterministic and our time() is stubbed to 0,
// but a constant seed removes the dependency outright
#define luai_makeseed( L ) 0x5EEDCA27u
