// WASM-safe replacements for vendor/Box2D/BOX3D/Common/b2Setting.cpp and
// b2Timer.cpp (which we do NOT compile). Those files pull in OS time and
// stdio — both would add WASI imports and break the zero-import determinism
// guarantee. Allocation stays malloc-backed (dlmalloc in wasi-libc is fully
// deterministic given a deterministic call sequence).

#include "Box2D/Common/b2Settings.h"
#include "Box2D/Common/b2Timer.h"
#include <stdlib.h>

void* b2Alloc(int32 size)
{
	return malloc(size);
}

void b2Free(void* mem)
{
	free(mem);
}

void b2Log(const char* string, ...)
{
	B2_NOT_USED(string); // no stdio inside the deterministic sandbox
}

b2Version b2_version = { 2, 3, 1 };

// libc++abi's pure-virtual-call handler prints to stderr, dragging in stdio
// and with it WASI fd_* imports. A pure module must trap instead.
extern "C" void __cxa_pure_virtual()
{
	__builtin_trap();
}

// Profiling timer: frozen. Wall-clock time must never be observable inside
// the module — it is the canonical source of nondeterminism.
b2Timer::b2Timer() {}
void b2Timer::Reset() {}
float32 b2Timer::GetMilliseconds() const { return 0.0f; }
