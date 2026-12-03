// Sever WASI at the syscall layer (the box3d wasm_stubs.c pattern): defining
// these import shims locally means the module needs ZERO imports. Lua's
// stdio bottoms out in fd_* (writes fail harmlessly, no filesystem exists),
// and its seed-entropy reads of time()/clock() bottom out in clock_time_get,
// which always returns 0 — wall-clock time does not exist inside the
// deterministic sandbox.

#include <stdint.h>
#include <string.h>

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

int32_t __imported_wasi_snapshot_preview1_fd_fdstat_set_flags( int32_t fd, int32_t flags )
{
	(void)fd; (void)flags;
	return WASI_ERRNO_BADF;
}

int32_t __imported_wasi_snapshot_preview1_fd_read( int32_t fd, int32_t iovs, int32_t iovs_len, int32_t nread )
{
	(void)fd; (void)iovs; (void)iovs_len; (void)nread;
	return WASI_ERRNO_BADF;
}

int32_t __imported_wasi_snapshot_preview1_fd_renumber( int32_t from, int32_t to )
{
	(void)from; (void)to;
	return WASI_ERRNO_BADF;
}

int32_t __imported_wasi_snapshot_preview1_path_open( int32_t dirfd, int32_t dirflags, int32_t path, int32_t path_len,
													 int32_t oflags, int64_t rights_base, int64_t rights_inheriting,
													 int32_t fdflags, int32_t fd_out )
{
	(void)dirfd; (void)dirflags; (void)path; (void)path_len; (void)oflags;
	(void)rights_base; (void)rights_inheriting; (void)fdflags; (void)fd_out;
	return WASI_ERRNO_BADF;
}

int32_t __imported_wasi_snapshot_preview1_clock_time_get( int32_t id, int64_t precision, int32_t time_out )
{
	(void)id; (void)precision;
	*(uint64_t*)(uintptr_t)time_out = 0; // there is no clock in here
	return 0;
}

int32_t __imported_wasi_snapshot_preview1_environ_sizes_get( int32_t count_out, int32_t size_out )
{
	*(uint32_t*)(uintptr_t)count_out = 0;
	*(uint32_t*)(uintptr_t)size_out = 0;
	return 0;
}

int32_t __imported_wasi_snapshot_preview1_environ_get( int32_t environ, int32_t buf )
{
	(void)environ; (void)buf;
	return 0;
}

int32_t __imported_wasi_snapshot_preview1_random_get( int32_t buf, int32_t len )
{
	memset( (void*)(uintptr_t)buf, 0, (size_t)len ); // "random"
	return 0;
}

_Noreturn void __imported_wasi_snapshot_preview1_proc_exit( int32_t code )
{
	(void)code;
	__builtin_trap();
}
