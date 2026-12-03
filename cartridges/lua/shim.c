// LUACART — a whole Lua 5.4 VM inside the deterministic cartridge sandbox.
//
// The cartridge contract is a zero-import wasm module with the tick ABI;
// snapshots are copies of linear memory and rollback is memcpy + resim.
// Put the interpreter INSIDE the module and all of that comes for free:
// the Lua heap snapshots with the rest of memory, rolls back with it, and
// hashes with it. The game is game.lua, embedded at build time — it defines
// three functions and never learns it lives in a rollback netcode engine:
//
//   init(seed)   -- build the world (cart.slots() players)
//   step(tick)   -- one 60Hz tick: read cart.input(i), cart.emit(ev)
//   state()      -- return the state buffer as a string (string.pack);
//                   its length is FIXED after init (hosts cache state_len)
//
// Determinism notes: wasm float ops are deterministic; time()/clock() are
// stubbed to 0 (wasi_stubs.c); the string-hash seed is constant
// (luacart_conf.h); dlmalloc inside fixed linear memory hands out
// deterministic addresses, so even table iteration order replays exactly.
// Lua errors cannot unwind (no setjmp in the sandbox): any error copies its
// message to the exported error buffer and traps the module.

#include <lauxlib.h>
#include <lua.h>
#include <lualib.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#define WASM_EXPORT( name ) __attribute__( ( export_name( name ) ) )

#define MAX_INPUTS 64
#define DEFAULT_SLOTS 8
#define STATE_CAP ( 64 * 1024 )
#define EVENTS_CAP 16384
#define CONFIG_CAP 256
#define ERROR_CAP 512
#define LUA_HEAP_CAP ( 8u * 1024 * 1024 ) // abort rather than grow memory

static uint8_t g_inputs[MAX_INPUTS];
static uint8_t g_state[STATE_CAP];
static uint32_t g_state_len = 0;
static uint8_t g_events[EVENTS_CAP];
static uint32_t g_events_len = 0;
static uint32_t g_events_count = 0;
static uint8_t g_config[CONFIG_CAP];
static char g_error[ERROR_CAP]; // the post-mortem: read via error_ptr after a trap
static uint32_t g_slots = DEFAULT_SLOTS;
static uint32_t g_tick = 0;

static lua_State* L = NULL;
static size_t g_lua_mem = 0;

// the embedded game (generated from game.lua by build.sh)
#include "game_lua.h"

WASM_EXPORT( "input_ptr" ) void* input_ptr( void ) { return g_inputs; }
WASM_EXPORT( "input_len" ) uint32_t input_len( void ) { return g_slots; }
WASM_EXPORT( "state_ptr" ) void* state_ptr( void ) { return g_state; }
WASM_EXPORT( "state_len" ) uint32_t state_len( void ) { return g_state_len; }
WASM_EXPORT( "events_ptr" ) void* events_ptr( void ) { return g_events; }
WASM_EXPORT( "config_ptr" ) void* config_ptr( void ) { return g_config; }
WASM_EXPORT( "error_ptr" ) void* error_ptr( void ) { return g_error; }

static _Noreturn void fail( const char* msg )
{
	strncpy( g_error, msg, ERROR_CAP - 1 );
	__builtin_trap();
}

// fatal Lua error (LUAI_THROW and the panic handler both land here): copy
// the message where the host can read it, then trap the module
void luacart_throw( void* Lv )
{
	lua_State* l = (lua_State*)Lv;
	const char* msg = NULL;
	if ( lua_type( l, -1 ) == LUA_TSTRING )
		msg = lua_tostring( l, -1 );
	strncpy( g_error, msg ? msg : "lua error (non-string)", ERROR_CAP - 1 );
	__builtin_trap();
}

static int panic( lua_State* l )
{
	luacart_throw( l );
	return 0;
}

// fixed-budget allocator over dlmalloc: the arena is pre-grown at first
// init, and the budget guarantees Lua can never push linear memory past it
// (memory must not grow after init — snapshots are equal-size memcpys)
static void* l_alloc( void* ud, void* ptr, size_t osize, size_t nsize )
{
	(void)ud;
	size_t old = ptr ? osize : 0;
	if ( nsize == 0 )
	{
		free( ptr );
		g_lua_mem -= old;
		return NULL;
	}
	if ( g_lua_mem - old + nsize > LUA_HEAP_CAP )
		fail( "lua heap budget exceeded" );
	void* p = realloc( ptr, nsize );
	if ( !p )
		fail( "lua out of memory" );
	g_lua_mem += nsize - old;
	return p;
}

// ---- the cart API (everything game.lua may touch outside pure Lua) --------

static int cart_slots( lua_State* l )
{
	lua_pushinteger( l, g_slots );
	return 1;
}

static int cart_input( lua_State* l )
{
	lua_Integer i = luaL_checkinteger( l, 1 );
	if ( i < 0 || i >= (lua_Integer)g_slots )
		return luaL_error( l, "cart.input: slot %d out of range", (int)i );
	lua_pushinteger( l, g_inputs[i] );
	return 1;
}

static int cart_emit( lua_State* l )
{
	size_t len;
	const char* p = luaL_checklstring( l, 1, &len );
	if ( g_events_len + 4 + len > EVENTS_CAP )
		return 0;
	uint32_t len32 = (uint32_t)len;
	memcpy( g_events + g_events_len, &len32, 4 );
	g_events_len += 4;
	memcpy( g_events + g_events_len, p, len );
	g_events_len += (uint32_t)len;
	g_events_count++;
	return 0;
}

static int cart_config( lua_State* l )
{
	uint32_t len;
	memcpy( &len, g_config, 4 );
	if ( len > CONFIG_CAP - 4 )
		len = 0;
	lua_pushlstring( l, (const char*)g_config + 4, len );
	return 1;
}

static const luaL_Reg cart_funcs[] = {
	{ "slots", cart_slots },
	{ "input", cart_input },
	{ "emit", cart_emit },
	{ "config", cart_config },
	{ NULL, NULL },
};

// ---- host lifecycle --------------------------------------------------------

static void call_global( const char* name, int nargs ) // args already pushed
{
	lua_getglobal( L, name );
	if ( !lua_isfunction( L, -1 ) )
		fail( "game.lua must define init(seed), step(tick) and state()" );
	lua_insert( L, -1 - nargs ); // function under its args
	lua_call( L, nargs, 0 );	 // unprotected: errors -> luacart_throw
}

// state() -> copy the packed string into the state region
static void pull_state( bool first )
{
	lua_getglobal( L, "state" );
	if ( !lua_isfunction( L, -1 ) )
		fail( "game.lua must define state()" );
	lua_call( L, 0, 1 );
	size_t len;
	const char* p = lua_tolstring( L, -1, &len );
	if ( !p || len == 0 || len > STATE_CAP )
		fail( "state() must return a non-empty string under 64KB" );
	if ( !first && len != g_state_len )
		fail( "state() length changed after init (hosts cache state_len)" );
	memcpy( g_state, p, len );
	g_state_len = (uint32_t)len;
	lua_pop( L, 1 );
}

static uint32_t config_slots( void )
{
	uint32_t len;
	memcpy( &len, g_config, 4 );
	if ( len == 0 || len > CONFIG_CAP - 4 )
		return DEFAULT_SLOTS;
	char buf[CONFIG_CAP + 1];
	memcpy( buf, g_config + 4, len );
	buf[len] = 0;
	const char* p = strstr( buf, "slots=" );
	if ( !p )
		return DEFAULT_SLOTS;
	uint32_t v = 0;
	for ( p += 6; *p >= '0' && *p <= '9'; p++ )
		v = v * 10 + (uint32_t)( *p - '0' );
	return ( v >= 1 && v <= MAX_INPUTS ) ? v : DEFAULT_SLOTS;
}

WASM_EXPORT( "init" )
void init( uint32_t seed )
{
	// pre-grow the dlmalloc arena past the Lua budget once, so linear memory
	// never grows mid-session (constant snapshot size across replicas)
	static bool warmed = false;
	if ( !warmed )
	{
		warmed = true;
		volatile uint8_t* big = malloc( LUA_HEAP_CAP + 2 * 1024 * 1024 );
		if ( big )
		{
			big[0] = 1;
			big[LUA_HEAP_CAP + 2 * 1024 * 1024 - 1] = 1;
		}
		free( (void*)big );
	}

	if ( L )
	{
		lua_close( L );
		L = NULL;
		g_lua_mem = 0;
	}
	g_tick = 0;
	g_events_len = 0;
	g_events_count = 0;
	g_error[0] = 0;
	g_slots = config_slots();

	L = lua_newstate( l_alloc, NULL );
	if ( !L )
		fail( "lua_newstate failed" );
	lua_atpanic( L, panic );

	// the deterministic subset: base + table + string + math. No os, no io,
	// no coroutines (they need longjmp), no package/debug.
	luaL_requiref( L, LUA_GNAME, luaopen_base, 1 );
	luaL_requiref( L, LUA_TABLIBNAME, luaopen_table, 1 );
	luaL_requiref( L, LUA_STRLIBNAME, luaopen_string, 1 );
	luaL_requiref( L, LUA_MATHLIBNAME, luaopen_math, 1 );
	lua_settop( L, 0 );

	luaL_newlib( L, cart_funcs );
	lua_setglobal( L, "cart" );

	if ( luaL_loadbuffer( L, (const char*)game_lua, sizeof( game_lua ) - 1, "game.lua" ) != LUA_OK )
		luacart_throw( L );
	lua_call( L, 0, 0 );

	lua_pushinteger( L, seed );
	call_global( "init", 1 );
	pull_state( true );
}

WASM_EXPORT( "step" )
uint32_t step( void )
{
	g_events_len = 0;
	g_events_count = 0;
	lua_pushinteger( L, g_tick );
	call_global( "step", 1 );
	g_tick++;
	pull_state( false );
	return g_events_count;
}
