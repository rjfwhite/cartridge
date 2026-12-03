// Zero-import replacements for src/timer.c (which we do NOT compile).
// Wall-clock time and OS threads must not exist inside the deterministic
// sandbox. The engine runs single-threaded (workerCount <= 1), so the
// mutex/semaphore ops are correct as no-ops; thread creation traps loudly.

#include "core.h"
#include <string.h>

// b3Hash lives in timer.c upstream; copied verbatim (it is pure computation,
// unlike the rest of that file).
uint32_t b3Hash( uint32_t hash, const uint8_t* data, int count )
{
	uint32_t result = hash;
	int i = 0;

	while ( i + 8 <= count )
	{
		uint64_t word;
		memcpy( &word, data + i, sizeof( word ) );
		result = ( result << 5 ) + result + (uint32_t)word;
		result = ( result << 5 ) + result + (uint32_t)( word >> 32 );
		i += 8;
	}

	while ( i < count )
	{
		result = ( result << 5 ) + result + data[i];
		i++;
	}

	return result;
}

// ---------------------------------------------------------------------------
// Sever WASI at the syscall layer. The engine's debug dumps and disk-recording
// features go through libc stdio, which bottoms out in these seven WASI
// "imports". Defining the shim symbols locally means the module needs zero
// imports: stdout writes fail harmlessly, fopen finds no filesystem and
// returns NULL (the recording paths already treat that as "unavailable").
#define WASI_ERRNO_BADF 8

int32_t __imported_wasi_snapshot_preview1_fd_write( int32_t fd, int32_t iovs, int32_t iovs_len, int32_t nwritten )
{
	(void)fd; (void)iovs; (void)iovs_len; (void)nwritten;
	return WASI_ERRNO_BADF;
}

int32_t __imported_wasi_snapshot_preview1_fd_close( int32_t fd )
{
	(void)fd;
	return WASI_ERRNO_BADF;
}

int32_t __imported_wasi_snapshot_preview1_fd_seek( int32_t fd, int64_t offset, int32_t whence, int32_t newoffset )
{
	(void)fd; (void)offset; (void)whence; (void)newoffset;
	return WASI_ERRNO_BADF;
}

int32_t __imported_wasi_snapshot_preview1_fd_fdstat_get( int32_t fd, int32_t buf )
{
	(void)fd; (void)buf;
	return WASI_ERRNO_BADF;
}

int32_t __imported_wasi_snapshot_preview1_fd_prestat_get( int32_t fd, int32_t buf )
{
	(void)fd; (void)buf;
	return WASI_ERRNO_BADF;
}

int32_t __imported_wasi_snapshot_preview1_fd_prestat_dir_name( int32_t fd, int32_t path, int32_t path_len )
{
	(void)fd; (void)path; (void)path_len;
	return WASI_ERRNO_BADF;
}

_Noreturn void __imported_wasi_snapshot_preview1_proc_exit( int32_t code )
{
	(void)code;
	__builtin_trap();
}

// ---------------------------------------------------------------------------

uint64_t b3GetTicks( void )
{
	return 0;
}

float b3GetMilliseconds( uint64_t ticks )
{
	(void)ticks;
	return 0.0f;
}

float b3GetMillisecondsAndReset( uint64_t* ticks )
{
	(void)ticks;
	return 0.0f;
}

void b3Yield( void )
{
}

void b3Sleep( int milliseconds )
{
	(void)milliseconds;
}

struct b3Mutex
{
	int unused;
};

static struct b3Mutex g_dummyMutex;

b3Mutex* b3CreateMutex( void )
{
	return &g_dummyMutex;
}

void b3DestroyMutex( b3Mutex* m )
{
	(void)m;
}

void b3LockMutex( b3Mutex* m )
{
	(void)m;
}

void b3UnlockMutex( b3Mutex* m )
{
	(void)m;
}

struct b3Semaphore
{
	int unused;
};

static struct b3Semaphore g_dummySemaphore;

b3Semaphore* b3CreateSemaphore( int initCount )
{
	(void)initCount;
	return &g_dummySemaphore;
}

void b3DestroySemaphore( b3Semaphore* s )
{
	(void)s;
}

void b3WaitSemaphore( b3Semaphore* s )
{
	(void)s;
}

void b3SignalSemaphore( b3Semaphore* s )
{
	(void)s;
}

b3Thread* b3CreateThread( b3ThreadFunction* function, void* context, const char* name )
{
	(void)function;
	(void)context;
	(void)name;
	__builtin_trap(); // single-threaded build: must never be reached
}

void b3JoinThread( b3Thread* t )
{
	(void)t;
	__builtin_trap();
}
