// Deterministic 3D world on Erin Catto's Box3D, compiled to pure WASM
// (zero imports). Same tick ABI as the other cartridges: init(seed) / input_ptr /
// step() / state_ptr / state_len — all state in linear memory so the host can
// snapshot, roll back, and hash it as raw bytes.
//
// Scene: ground + 4 walls, a 3D cube stack (seed-jittered), 4 player cubes.
// Input byte per player: bit0=jump(+Y) bit1=-Z bit2=-X bit3=+X bit4=+Z.
//
// State buffer (little-endian, written after every step):
//   u32 tick, u32 nBodies, then per body 10 f32:
//   pos.x pos.y pos.z  quat.x quat.y quat.z quat.s  hx hy hz
//
// Events: step() returns the count; the buffer at events_ptr holds that many
// length-prefixed records (u32 LE payload length, then the payload).
//   HIT (kind 1, 21 bytes): Box3D contact hit — two shapes collided faster
//   than the threshold. u8 kind, u16 bodyA, u16 bodyB (body indices; < 4 is
//   a player), f32 point.xyz, f32 approachSpeed (m/s).

#include "box3d/box3d.h"
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#define WASM_EXPORT( name ) __attribute__( ( export_name( name ) ) )

#define NUM_PLAYERS 4
#define MAX_BODIES 256

static b3WorldId g_world;
static bool g_world_alive = false;

typedef struct TrackedBody
{
	b3BodyId id;
	float hx, hy, hz;
} TrackedBody;

static TrackedBody g_bodies[MAX_BODIES];
static int g_num_bodies = 0;

#define EVENT_HIT 1
#define EVENTS_CAP 4096

static uint8_t g_inputs[NUM_PLAYERS];
static uint32_t g_tick = 0;
// the tick's events as length-prefixed records: u32 LE payload length, then
// the payload bytes. Rewritten from the start every step.
static uint8_t g_events[EVENTS_CAP];
static uint32_t g_events_len = 0;
static uint32_t g_events_count = 0;
static uint8_t g_state[8 + MAX_BODIES * 40];

static void emit_event( const uint8_t* payload, uint32_t len )
{
	if ( g_events_len + 4 + len > EVENTS_CAP )
	{
		return; // full: drop the event rather than corrupt the stream
	}
	memcpy( g_events + g_events_len, &len, 4 );
	g_events_len += 4;
	memcpy( g_events + g_events_len, payload, len );
	g_events_len += len;
	g_events_count++;
}

static uint32_t g_rng = 1;
static uint32_t rng_next( void )
{
	uint32_t x = g_rng;
	x ^= x << 13;
	x ^= x >> 17;
	x ^= x << 5;
	g_rng = x;
	return x;
}

// jitter in [-0.02, 0.02]
static float rng_jitter( void )
{
	return ( (float)( rng_next() & 0xff ) / 255.0f - 0.5f ) * 0.04f;
}

static void add_box( float x, float y, float z, float hx, float hy, float hz, bool dynamic )
{
	b3BodyDef bd = b3DefaultBodyDef();
	bd.type = dynamic ? b3_dynamicBody : b3_staticBody;
	bd.position = ( b3Pos ){ x, y, z };
	bd.userData = (void*)(intptr_t)g_num_bodies; // body index, recovered in hit events
	b3BodyId body = b3CreateBody( g_world, &bd );
	b3ShapeDef sd = b3DefaultShapeDef();
	// hit events fire when either shape has the flag, so dynamic-only still
	// covers impacts with the ground and walls
	sd.enableHitEvents = dynamic;
	b3BoxHull hull = b3MakeBoxHull( hx, hy, hz );
	b3CreateHullShape( body, &sd, &hull.base );
	g_bodies[g_num_bodies].id = body;
	g_bodies[g_num_bodies].hx = hx;
	g_bodies[g_num_bodies].hy = hy;
	g_bodies[g_num_bodies].hz = hz;
	g_num_bodies++;
}

static void write_state( void )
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
		float vals[10] = { (float)pos.x, (float)pos.y, (float)pos.z,
						   q.v.x, q.v.y, q.v.z, q.s,
						   g_bodies[i].hx, g_bodies[i].hy, g_bodies[i].hz };
		memcpy( p, vals, 40 );
		p += 40;
	}
}

WASM_EXPORT( "init" )
void init( uint32_t seed )
{
	if ( g_world_alive )
	{
		b3DestroyWorld( g_world );
	}
	g_num_bodies = 0;
	g_tick = 0;
	g_rng = seed | 1;
	memset( g_inputs, 0, sizeof( g_inputs ) );
	memset( g_events, 0, sizeof( g_events ) );
	g_events_len = 0;
	g_events_count = 0;

	b3WorldDef wd = b3DefaultWorldDef();
	wd.gravity = ( b3Vec3 ){ 0.0f, -10.0f, 0.0f };
	wd.workerCount = 1;
	wd.maximumLinearSpeed = 40.0f;
	g_world = b3CreateWorld( &wd );
	g_world_alive = true;

	// players first (bodies 0..3)
	const float ppos[NUM_PLAYERS][2] = { { -13, -13 }, { 13, -13 }, { -13, 13 }, { 13, 13 } };
	for ( int i = 0; i < NUM_PLAYERS; i++ )
		add_box( ppos[i][0], 0.7f, ppos[i][1], 0.7f, 0.7f, 0.7f, true );

	add_box( 0, -1, 0, 20, 1, 20, false );			// ground, top at y=0
	add_box( -19.5f, 4, 0, 0.5f, 4, 20, false );	// -X wall
	add_box( 19.5f, 4, 0, 0.5f, 4, 20, false );		// +X wall
	add_box( 0, 4, -19.5f, 20, 4, 0.5f, false );	// -Z wall
	add_box( 0, 4, 19.5f, 20, 4, 0.5f, false );		// +Z wall

	// 3D cube ziggurat: 8x8 down to 1x1 — 204 cubes, seed-jittered
	for ( int level = 0; level < 8; level++ )
	{
		int count = 8 - level;
		for ( int ix = 0; ix < count; ix++ )
		{
			for ( int iz = 0; iz < count; iz++ )
			{
				float x = ( ix - ( count - 1 ) * 0.5f ) * 1.05f + rng_jitter();
				float z = ( iz - ( count - 1 ) * 0.5f ) * 1.05f + rng_jitter();
				float y = 0.55f + level * 1.05f;
				add_box( x, y, z, 0.5f, 0.5f, 0.5f, true );
			}
		}
	}

	// the meteor: a 64-tonne cube dropped on the ziggurat from on high,
	// offset a little by the seed so every seed collapses differently
	add_box( rng_jitter() * 60.0f, 22.0f, rng_jitter() * 60.0f, 2.0f, 2.0f, 2.0f, true );

	// grow the dlmalloc arena to its peak once so linear memory never grows
	// mid-session (constant snapshot size; server/client stay byte-comparable
	// even when one of them re-simulates more). The volatile store stops LLVM
	// from eliding the dead malloc/free pair.
	volatile uint8_t* big = malloc( 24 * 1024 * 1024 );
	if ( big )
	{
		big[0] = 1;
		big[24 * 1024 * 1024 - 1] = 1;
	}
	free( (void*)big );

	write_state();
}

WASM_EXPORT( "step" )
uint32_t step( void )
{
	for ( int i = 0; i < NUM_PLAYERS; i++ )
	{
		uint8_t inp = g_inputs[i];
		// default shape density is water (1000 kg/m^3): a 1.4m player cube
		// masses ~2.7 tonnes, so forces are in kilonewtons
		b3Vec3 f = { 0.0f, 0.0f, 0.0f };
		if ( inp & 0x02 ) f.z -= 60000.0f;
		if ( inp & 0x04 ) f.x -= 60000.0f;
		if ( inp & 0x08 ) f.x += 60000.0f;
		if ( inp & 0x10 ) f.z += 60000.0f;
		// jump only works near the ground so nobody can fly over the walls
		if ( ( inp & 0x01 ) && b3Body_GetPosition( g_bodies[i].id ).y < 2.0f )
			f.y += 90000.0f;
		if ( f.x != 0.0f || f.y != 0.0f || f.z != 0.0f )
			b3Body_ApplyForceToCenter( g_bodies[i].id, f, true );
	}

	b3World_Step( g_world, 1.0f / 60.0f, 4 );

	// collisions faster than the world's hit threshold -> HIT events
	g_events_len = 0;
	g_events_count = 0;
	b3ContactEvents ce = b3World_GetContactEvents( g_world );
	for ( int i = 0; i < ce.hitCount; i++ )
	{
		const b3ContactHitEvent* h = ce.hitEvents + i;
		uint16_t a = (uint16_t)(intptr_t)b3Body_GetUserData( b3Shape_GetBody( h->shapeIdA ) );
		uint16_t b = (uint16_t)(intptr_t)b3Body_GetUserData( b3Shape_GetBody( h->shapeIdB ) );
		float point[3] = { (float)h->point.x, (float)h->point.y, (float)h->point.z };
		uint8_t p[21];
		p[0] = EVENT_HIT;
		memcpy( p + 1, &a, 2 );
		memcpy( p + 3, &b, 2 );
		memcpy( p + 5, point, 12 );
		memcpy( p + 17, &h->approachSpeed, 4 );
		emit_event( p, sizeof( p ) );
	}

	g_tick++;
	write_state();
	return g_events_count;
}

WASM_EXPORT( "input_ptr" )
uint8_t* input_ptr( void )
{
	return g_inputs;
}

WASM_EXPORT( "events_ptr" )
const uint8_t* events_ptr( void )
{
	return g_events;
}

WASM_EXPORT( "state_ptr" )
const uint8_t* state_ptr( void )
{
	return g_state;
}

WASM_EXPORT( "state_len" )
uint32_t state_len( void )
{
	return 8 + (uint32_t)g_num_bodies * 40;
}
