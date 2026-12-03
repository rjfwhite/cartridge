// cartridges/common/cartridge_core.h — the shared bones of a Box3D cartridge.
//
// Every cartridge speaks the same tick ABI (init(seed) / input_ptr / step()
// / state_ptr / state_len / events_ptr / config_ptr) and grows the same
// organs around it: a length-prefixed event buffer, a seeded xorshift RNG,
// a room-config region, a tracked-body table serialized as the state
// prefix, locked upright capsules for players, the freeze-teleport that
// park/spawn lifecycles are made of, a ground-probed velocity servo for
// movement, and a seed-scattered shrink-to-fit pyramid generator for debris
// fields. This header IS that core — header-only, because a cartridge is a
// single translation unit compiled to a self-contained wasm module.
//
// Usage: define the capacity macros, then include:
//
//   #define CORE_MAX_INPUTS  2000                    // input region bytes
//   #define CORE_MAX_BODIES  6001                    // tracked-body table
//   #define CORE_STATE_BYTES ( 8 + 6001 * 40 + 92 )  // full state buffer
//   #include "../common/cartridge_core.h"
//
// The core owns the input/state/events/config regions and exports their
// pointers. The game defines init / step / input_len / state_len (those are
// game layout), writes its game block after core_write_bodies(), and calls
// core_begin_init + core_create_world from init.
//
// DETERMINISM: these helpers were extracted VERBATIM from sumo and
// shieldwall — float expression order is preserved so the games' state
// hashes do not move. Change nothing here casually.

#pragma once

#include "box3d/box3d.h"
#include <math.h>
#include <stdbool.h>
#include <stdint.h>
#include <string.h>

#define WASM_EXPORT( name ) __attribute__( ( export_name( name ) ) )

#define CORE_CONFIG_CAP 256
#define CORE_EVENTS_CAP 16384
#define CORE_GROUND_PROBE 0.28f
#define CORE_PLAYER_CATEGORY ( 1ull << 1 ) // capsules; ground probes mask these out

// ---- the regions the host talks to ----------------------------------------

static b3WorldId g_world;
static bool g_world_alive = false;

typedef struct TrackedBody
{
	b3BodyId id;
	float hx, hy, hz;
} TrackedBody;

static TrackedBody g_bodies[CORE_MAX_BODIES];
static int g_num_bodies = 0;

static uint8_t g_inputs[CORE_MAX_INPUTS];
static uint32_t g_tick = 0;
static uint8_t g_state[CORE_STATE_BYTES];
static uint8_t g_events[CORE_EVENTS_CAP];
static uint32_t g_events_len = 0;
static uint32_t g_events_count = 0;
// room initialization data: the host may write `u32 LE len + "key=value&..."`
// here before init; a zeroed region means defaults
static uint8_t g_config[CORE_CONFIG_CAP];

WASM_EXPORT( "input_ptr" )
void* input_ptr( void )
{
	return g_inputs;
}

WASM_EXPORT( "state_ptr" )
void* state_ptr( void )
{
	return g_state;
}

WASM_EXPORT( "events_ptr" )
void* events_ptr( void )
{
	return g_events;
}

WASM_EXPORT( "config_ptr" )
void* config_ptr( void )
{
	return g_config;
}

// ---- rng + events ----------------------------------------------------------

static uint32_t g_rng = 1;
static inline uint32_t rng_next( void )
{
	g_rng ^= g_rng << 13;
	g_rng ^= g_rng >> 17;
	g_rng ^= g_rng << 5;
	return g_rng;
}

static inline void emit_event( const uint8_t* payload, uint32_t len )
{
	if ( g_events_len + 4 + len > CORE_EVENTS_CAP )
		return;
	memcpy( g_events + g_events_len, &len, 4 );
	g_events_len += 4;
	memcpy( g_events + g_events_len, payload, len );
	g_events_len += len;
	g_events_count++;
}

// ---- config ----------------------------------------------------------------

// parse "key=" (pass the trailing '=') out of the config region; returns the
// value when present and within [min,max], else def
static inline uint32_t core_config_u32( const char* key, uint32_t def, uint32_t min, uint32_t max )
{
	uint32_t len;
	memcpy( &len, g_config, 4 );
	if ( len == 0 || len > CORE_CONFIG_CAP - 4 )
		return def;
	char buf[CORE_CONFIG_CAP + 1];
	memcpy( buf, g_config + 4, len );
	buf[len] = 0;
	const char* p = strstr( buf, key );
	if ( !p )
		return def;
	uint32_t v = 0;
	for ( p += strlen( key ); *p >= '0' && *p <= '9'; p++ )
		v = v * 10 + (uint32_t)( *p - '0' );
	return ( v >= min && v <= max ) ? v : def;
}

// ---- lifecycle -------------------------------------------------------------

// start of init(seed): tear down any previous world, zero the counters, seed
// the rng. The game applies config / clears its own state, then calls
// core_create_world() and starts adding bodies.
static inline void core_begin_init( uint32_t seed )
{
	if ( g_world_alive )
		b3DestroyWorld( g_world );
	g_num_bodies = 0;
	g_tick = 0;
	g_events_len = 0;
	g_events_count = 0;
	g_rng = seed | 1;
}

static inline void core_create_world( void )
{
	b3WorldDef wd = b3DefaultWorldDef();
	wd.gravity = ( b3Vec3 ){ 0.0f, -10.0f, 0.0f };
	wd.workerCount = 1;
	wd.maximumLinearSpeed = 64.0f;
	g_world = b3CreateWorld( &wd );
	g_world_alive = true;
}

// ---- bodies ----------------------------------------------------------------

static inline void core_add_box( float x, float y, float z, float hx, float hy, float hz, bool dynamic )
{
	b3BodyDef bd = b3DefaultBodyDef();
	bd.type = dynamic ? b3_dynamicBody : b3_staticBody;
	bd.position = ( b3Pos ){ x, y, z };
	bd.userData = (void*)(intptr_t)g_num_bodies;
	b3BodyId body = b3CreateBody( g_world, &bd );
	b3ShapeDef sd = b3DefaultShapeDef();
	// boxes don't emit hit events: a mega-collapse floods the event stream
	// and taxes contact processing — capsules opt in on their own shapes
	sd.enableHitEvents = false;
	b3BoxHull hull = b3MakeBoxHull( hx, hy, hz );
	b3CreateHullShape( body, &sd, &hull.base );
	g_bodies[g_num_bodies].id = body;
	g_bodies[g_num_bodies].hx = hx;
	g_bodies[g_num_bodies].hy = hy;
	g_bodies[g_num_bodies].hz = hz;
	g_num_bodies++;
}

// an upright character capsule: dynamic (pushable), rotation fully locked
// (never tips), sleep off (they are the game). hx/hz carry the radius and hy
// the half-height — renderers rebuild their capsule from those three.
static inline void core_add_capsule( float x, float y, float z, float r, float seg, float density,
									 bool hit_events )
{
	b3BodyDef bd = b3DefaultBodyDef();
	bd.type = b3_dynamicBody;
	bd.position = ( b3Pos ){ x, y, z };
	bd.motionLocks.angularX = true;
	bd.motionLocks.angularY = true;
	bd.motionLocks.angularZ = true;
	bd.userData = (void*)(intptr_t)g_num_bodies;
	b3BodyId body = b3CreateBody( g_world, &bd );
	b3ShapeDef sd = b3DefaultShapeDef();
	sd.enableHitEvents = hit_events;
	sd.density = density;
	sd.filter.categoryBits = CORE_PLAYER_CATEGORY;
	b3Capsule capsule = { { 0.0f, -seg, 0.0f }, { 0.0f, seg, 0.0f }, r };
	b3CreateCapsuleShape( body, &sd, &capsule );
	g_bodies[g_num_bodies].id = body;
	g_bodies[g_num_bodies].hx = r;
	g_bodies[g_num_bodies].hy = seg + r;
	g_bodies[g_num_bodies].hz = r;
	g_num_bodies++;
	b3Body_EnableSleep( body, false );
}

// the freeze-teleport every park/spawn/reset is made of: velocities zeroed,
// upright, placed. Enable/Disable/SetAwake wrap it per call site.
static inline void core_freeze_at( int body, float x, float y, float z )
{
	static const b3Quat identity = { { 0.0f, 0.0f, 0.0f }, 1.0f };
	b3Body_SetLinearVelocity( g_bodies[body].id, ( b3Vec3 ){ 0, 0, 0 } );
	b3Body_SetAngularVelocity( g_bodies[body].id, ( b3Vec3 ){ 0, 0, 0 } );
	b3Body_SetTransform( g_bodies[body].id, ( b3Pos ){ x, y, z }, identity );
}

// ---- state prefix ----------------------------------------------------------

// u32 tick, u32 nBodies, then 10 f32 per body (pos.xyz quat.xyzs hx hy hz).
// Returns the write cursor for the game block that follows.
static inline uint8_t* core_write_bodies( void )
{
	uint8_t* p = g_state;
	memcpy( p, &g_tick, 4 );
	p += 4;
	uint32_t n = (uint32_t)g_num_bodies;
	memcpy( p, &n, 4 );
	p += 4;
	for ( int i = 0; i < g_num_bodies; i++ )
	{
		b3Pos pos = b3Body_GetPosition( g_bodies[i].id );
		b3Quat q = b3Body_GetRotation( g_bodies[i].id );
		float rec[10] = { (float)pos.x, (float)pos.y, (float)pos.z,
						  q.v.x, q.v.y, q.v.z, q.s,
						  g_bodies[i].hx, g_bodies[i].hy, g_bodies[i].hz };
		memcpy( p, rec, 40 );
		p += 40;
	}
	return p;
}

// ---- movement --------------------------------------------------------------

// input direction bits: bit1=-Z bit2=-X bit3=+X bit4=+Z, diagonals normalized
static inline void core_input_dir( uint8_t inp, float* dx, float* dz )
{
	*dx = ( ( inp & 0x08 ) ? 1.0f : 0.0f ) - ( ( inp & 0x04 ) ? 1.0f : 0.0f );
	*dz = ( ( inp & 0x10 ) ? 1.0f : 0.0f ) - ( ( inp & 0x02 ) ? 1.0f : 0.0f );
	if ( *dx != 0.0f && *dz != 0.0f )
	{
		*dx *= 0.70710678f; // diagonals are not faster
		*dz *= 0.70710678f;
	}
}

// grounded: short ray straight down from just under the capsule — boxes and
// tiles count as footing, capsules (ourselves included) don't
static inline bool core_grounded( b3Pos pos, float half_h )
{
	b3QueryFilter qf = b3DefaultQueryFilter();
	qf.maskBits = ~CORE_PLAYER_CATEGORY;
	b3Pos probe = { pos.x, pos.y - half_h + 0.05f, pos.z };
	b3RayResult ray =
		b3World_CastRayClosest( g_world, probe, ( b3Vec3 ){ 0.0f, -( CORE_GROUND_PROBE + 0.05f ), 0.0f }, qf );
	return ray.hit;
}

// the velocity servo: input demands a horizontal velocity and the body gets
// exactly enough force (capped) to reach it NOW — snappy start, snappy stop,
// and shoves still win because the corrective force is bounded. Airborne
// bodies are ballistic with extra gravity so arcs feel weighty, not floaty.
// Returns grounded.
static inline bool core_ground_servo( int body, float half_h, float dx, float dz, float max_speed,
									  float tau, float max_accel, float extra_gravity )
{
	b3BodyId id = g_bodies[body].id;
	b3Pos pos = b3Body_GetPosition( id );
	b3Vec3 vel = b3Body_GetLinearVelocity( id );
	float mass = b3Body_GetMass( id );
	bool grounded = core_grounded( pos, half_h );
	if ( grounded )
	{
		float ax = ( dx * max_speed - vel.x ) / tau;
		float az = ( dz * max_speed - vel.z ) / tau;
		float amag = sqrtf( ax * ax + az * az );
		if ( amag > max_accel )
		{
			ax *= max_accel / amag;
			az *= max_accel / amag;
		}
		b3Body_ApplyForceToCenter( id, ( b3Vec3 ){ mass * ax, 0.0f, mass * az }, true );
	}
	else
	{
		b3Body_ApplyForceToCenter( id, ( b3Vec3 ){ 0.0f, mass * -extra_gravity, 0.0f }, true );
	}
	return grounded;
}

// ---- the pyramid scatter ---------------------------------------------------

// seed-scattered square-base pyramids of crates with shrink-to-fit placement:
// a pyramid that can't find room becomes a smaller one, down to a lone crate
// rained from the sky (guaranteed placement, no overlap, and a nice opening
// shower). Sites never overlap each other or the optional clear points.
// The rng call order (half, roll, per-attempt x/z, rain x/z, per-crate
// jitter) is part of both games' determinism — do not reorder.
typedef struct CorePyramidRoll
{
	uint8_t below; // roll < below (percent) ...
	uint8_t base;  // ... picks this base size
} CorePyramidRoll;

typedef struct CorePyramidCfg
{
	float half_base, half_scale; // crate half-extent = base + (rng%100)*scale
	const CorePyramidRoll* rolls; // base-size table, last entry .below = 100
	int n_rolls;
	int attempts;	   // placement tries per base size before shrinking
	float site_margin; // clearance between pyramid footprints
	int max_sites;	   // sites remembered for overlap checks (<= 256)
	void ( *bounds )( float r, float* xr, float* zr ); // placement half-ranges for a footprint r
	const float* clear_pts; // optional keep-out points, 2 floats each
	int clear_count;
	float clear_extra; // keep-out radius = r + this
	float rain_xr, rain_zr; // half-ranges for rained singles
	float rain_y0, rain_y_step;
	int rain_y_mod;
	bool spawn_asleep; // put each crate to sleep as it lands (no settle storm)
} CorePyramidCfg;

static inline void core_scatter_pyramids( const CorePyramidCfg* cfg, float ( *spawn )[3],
										  float* half_out, uint32_t count )
{
	float site_x[256], site_z[256], site_r[256];
	int sites = 0;
	uint32_t placed = 0;
	while ( placed < count )
	{
		// crates in one pyramid share a size so the layers seat cleanly
		float half = cfg->half_base + ( rng_next() % 100 ) * cfg->half_scale;
		uint32_t roll = rng_next() % 100;
		int base = cfg->rolls[cfg->n_rolls - 1].base;
		for ( int k = 0; k < cfg->n_rolls; k++ )
		{
			if ( roll < cfg->rolls[k].below )
			{
				base = cfg->rolls[k].base;
				break;
			}
		}
		// shrink to fit the remaining crate budget
		for ( ;; )
		{
			uint32_t need = 0;
			for ( int k = base; k >= 1; k-- )
				need += (uint32_t)( k * k );
			if ( need <= count - placed || base == 1 )
				break;
			base--;
		}
		float pitch = half * 2.0f + 0.005f;
		float r = 0, x = 0, z = 0;
		bool sited = false;
		while ( base >= 1 && !sited )
		{
			r = (float)base * pitch * 0.5f + 0.3f; // footprint radius
			float xr, zr;
			cfg->bounds( r, &xr, &zr );
			for ( int attempt = 0; attempt < cfg->attempts && !sited; attempt++ )
			{
				x = ( (float)( rng_next() % 2000 ) / 2000.0f - 0.5f ) * 2.0f * xr;
				z = ( (float)( rng_next() % 2000 ) / 2000.0f - 0.5f ) * 2.0f * zr;
				bool clear = true;
				for ( int s = 0; s < cfg->clear_count; s++ )
				{
					float dx = x - cfg->clear_pts[s * 2], dz = z - cfg->clear_pts[s * 2 + 1];
					float min = r + cfg->clear_extra;
					if ( dx * dx + dz * dz < min * min )
						clear = false;
				}
				for ( int p = 0; p < sites; p++ )
				{
					float dx = x - site_x[p], dz = z - site_z[p];
					float min = r + site_r[p] + cfg->site_margin;
					if ( dx * dx + dz * dz < min * min )
						clear = false;
				}
				sited = clear;
			}
			if ( !sited )
				base--;
		}
		float y0 = 0.0f;
		if ( !sited )
		{
			// the floor is packed: rain this crate from the sky instead
			base = 1;
			r = half;
			x = ( (float)( rng_next() % 2000 ) / 2000.0f - 0.5f ) * 2.0f * cfg->rain_xr;
			z = ( (float)( rng_next() % 2000 ) / 2000.0f - 0.5f ) * 2.0f * cfg->rain_zr;
			y0 = cfg->rain_y0 + (float)( placed % (uint32_t)cfg->rain_y_mod ) * cfg->rain_y_step;
		}
		if ( sites < cfg->max_sites )
		{
			site_x[sites] = x;
			site_z[sites] = z;
			site_r[sites] = r;
			sites++;
		}
		for ( int level = 0; level < base && placed < count; level++ )
		{
			int count2 = base - level;
			float y = y0 + half + (float)level * ( half * 2.0f + 0.002f ) + 0.02f;
			for ( int ix = 0; ix < count2 && placed < count; ix++ )
			{
				for ( int iz = 0; iz < count2 && placed < count; iz++ )
				{
					uint32_t i = placed++;
					// a whisker of jitter so collapses vary with the seed
					float jx = ( (float)( rng_next() % 100 ) / 100.0f - 0.5f ) * 0.03f;
					float jz = ( (float)( rng_next() % 100 ) / 100.0f - 0.5f ) * 0.03f;
					spawn[i][0] = x + ( (float)ix - (float)( count2 - 1 ) * 0.5f ) * pitch + jx;
					spawn[i][1] = y;
					spawn[i][2] = z + ( (float)iz - (float)( count2 - 1 ) * 0.5f ) * pitch + jz;
					half_out[i] = half;
					core_add_box( spawn[i][0], spawn[i][1], spawn[i][2], half, half, half, true );
					if ( cfg->spawn_asleep )
						b3Body_SetAwake( g_bodies[g_num_bodies - 1].id, false );
				}
			}
		}
	}
}
