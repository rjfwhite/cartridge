// Shadows the wasi-sysroot <setjmp.h>, which #errors without wasm exception
// handling. ldo.c includes it unconditionally, but with the luacart_conf.h
// overrides (LUAI_THROW -> fatal trap, luai_jmpbuf -> int) nothing in the
// build actually uses setjmp/longjmp — an empty header satisfies the include.
