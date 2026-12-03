// CUBE SUMO — a deterministic multiplayer game on Erin Catto's Box3D,
// compiled to pure WASM (zero imports). Built on the shared cartridge core
// (../common/cartridge_core.h): tick ABI plumbing, events, rng, tracked
// bodies, the velocity-servo movement, the park/spawn freeze, and the
// pyramid scatter all live there — this file is the GAME: the shrinking
// platform, the vortex boom, the zombie waves.
//
// Rules: 4 player cubes on a 6x6 tile platform floating in the void. Shove
// the others off. The platform falls away under you — the outer ring of
// tiles drops tile-by-tile from 15s, the middle ring from 35s; only the
// center 2x2 is forever. Last cube standing scores; 75s with no result is
// a draw. Rounds reset in place (teleport, not world rebuild), forever.
//
// Input byte per player: bit0=hold-to-charge/release-to-BOOM, bit1=-Z
// bit2=-X bit3=+X bit4=+Z. bit7=VACANT: the arcade stamps it on slots with
// no client connected — vacant players are parked out of the world, don't
// count toward rounds, and drop in live the moment the bit clears. A
// 100-slot room with 3 humans is a 3-player game, not 3 humans + 97
// statues for the zombies to farm.
//
// State buffer (little-endian, written after every step):
//   u32 tick, u32 nBodies, then per body 10 f32:
//     pos.x pos.y pos.z  quat.x quat.y quat.z quat.s  hx hy hz
//   bodies 0..3 are players, 4..147 the platform tiles (row-major 12x12),
//   148..2147 small crates in seed-scattered pyramids (bases up to 12),
//   2148..2171 the zombie pool (Recast/Detour navmesh AI, see nav.cpp):
//   2x-player capsules that spawn in ramping waves from the platform edge.
//   Then the game block (28 + NUM_PLAYERS*8 bytes):
//     u32 round        completed rounds before this one (0-based counter)
//     u32 phase        0 = playing, 1 = round-end pause
//     u32 roundTick    ticks since this round started (frozen if room empty)
//     u32 nextDropTick roundTick of the next tile drop, 0xFFFFFFFF if none
//     u32 lastWinner   winner of the last completed round, 0xFF = none/draw
//     u32 npcAlive     bitmask of living zombies
//     u32 playerCount  NUM_PLAYERS (so clients need not hardcode it)
//     then per player 8 bytes:
//       u16 score, u8 alive, u8 present, u16 boomCd, u16 charge
//
// Events (length-prefixed records, u32 LE len + payload):
//   HIT       (kind 1, 21 bytes) u8 kind, u16 bodyA, u16 bodyB,
//             f32 point.xyz, f32 approachSpeed — same layout as box3d
//   KNOCKOUT  (kind 2, 8 bytes)  u8 kind, u8 player (200+ = drone), u8 attacker (0xFF
//             environment), u8 pad, u32 round
//   ROUND_END (kind 3, 24 bytes) u8 kind, u8 winner (0xFF draw), u16 pad,
//             u32 round, u32 score[4]
//   BOOM      (kind 4, 20 bytes) u8 kind, u8 player, u16 pad, f32 x y z,
//             f32 power (0..1: charge fraction at release)

#include <stdlib.h>

// scale knobs, overridable from the build (-DNUM_PLAYERS=1000 -DGRID=40 ...)
// for scale experiments; the committed defaults are the century build
#ifndef NUM_PLAYERS
#define NUM_PLAYERS 1000 // the KILO experiment: a thousand pills, one sim
#endif
#ifndef GRID
#define GRID 40 // 120x120m platform: room for a thousand pills
#endif
#define NUM_TILES ( GRID * GRID )
#ifndef NUM_OBS
#define NUM_OBS 500 // crates in seed-scattered pyramids. Contact work scales
					// with crate density and every browser pays it twice per
					// frame (confirmed + predicted) — at 1000 players the
					// debris field stays sparse so the crowd stays 60Hz
#endif
#define OBS_BASE ( NUM_PLAYERS + NUM_TILES )
#define NUM_NPC 24 // zombie pool: they spawn in waves and ramp up
#define NPC_BASE ( NUM_PLAYERS + NUM_TILES + NUM_OBS )
#define NUM_BODIES ( NUM_PLAYERS + NUM_TILES + NUM_OBS + NUM_NPC )

#define CORE_MAX_INPUTS NUM_PLAYERS
#define CORE_MAX_BODIES NUM_BODIES
#define CORE_STATE_BYTES ( 8 + NUM_BODIES * 40 + ( 28 + NUM_PLAYERS * 8 ) )
#include "../common/cartridge_core.h"

// Recast/Detour, baked in-cartridge at init (see nav.cpp)
extern int nav_build( const float* boxes, int nboxes );
extern void nav_set_tile( int tx, int tz, int present );
extern int nav_dir( float x, float z, float tx, float tz, float* out_dx, float* out_dz );

#define TILE_HX 1.5f
#define TILE_HY 0.5f
#define TILE_HZ 1.5f

// players are dynamic capsules with all rotation locked: they can be shoved
// like any body but never tip over — a physical character controller
#define PLAYER_R 0.55f		// capsule radius
#define PLAYER_SEG 0.35f	// half-length of the cylindrical segment
#define PLAYER_HALF_H ( PLAYER_SEG + PLAYER_R ) // half of total height
#define PLAYER_CENTER_Y ( PLAYER_HALF_H + 0.05f )
#define PLAYER_DENSITY 2000.0f // mass ~2.7t, same as the old cube: feel preserved

// zombies: 2x the player capsule and ~4x the mass — slow, relentless
// bulldozers that shove players around on contact. They spawn at the
// platform edge in an accelerating trickle and hunt via the navmesh.
#define NPC_R 1.1f
#define NPC_SEG 0.7f
#define NPC_HALF_H ( NPC_SEG + NPC_R )
#define NPC_CENTER_Y ( NPC_HALF_H + 0.05f )
#define NPC_DENSITY 1000.0f // ~10.8t vs the player's 2.7t
#define NPC_SPEED 5.0f
#define NPC_ACCEL 60.0f
#define NPC_REPATH 12		  // ticks between Detour queries per zombie (staggered)
#define ZOMBIE_FIRST 300	  // first spawn 5s into the round
#define ZOMBIE_INTERVAL_0 240 // 4s between spawns at round start...
#define ZOMBIE_INTERVAL_MIN 75 // ...ramping to 1.25s
#define ZOMBIE_DROP_Y 6.0f	  // they fall in from above the edge

#define KILL_Y -6.0f
#define TILE_PARK_Y -30.0f
// rings drop outermost-first, every 10s from 10s in; the center 2x2 is
// forever (GRID/2-1 dropping rings, e.g. 9 for GRID 20).
#define RING_COUNT ( GRID / 2 - 1 )
#define RING_START( r ) ( 600 + (r)*600 )
#define DROP_SPACING 4	// one tile every 1/15th of a second
#define ROUND_CAP 6600	// 110s -> draw
#define END_PAUSE 180	// 3s winner banner between rounds
#define ATTACKER_WINDOW 180

// movement: the core's velocity servo — input demands a horizontal velocity
// and the body gets exactly enough force (capped) to reach it NOW.
#define MAX_SPEED 20.0f		 // m/s, held direction
#define SERVO_TAU 0.05f		 // seconds to close the velocity gap (unclamped)
#define MAX_ACCEL 220.0f	 // m/s^2 cap on the servo (what a shove fights)
// no air control: airborne pills are ballistic — a boom or a shove owns
// your trajectory until you land. The servo only exists on the ground.
#define EXTRA_GRAVITY 18.0f	 // m/s^2 added while airborne (world is -10)

// space is not jump. HOLD space to become a vortex — everything nearby is
// pulled toward you, swirling — then RELEASE to detonate it all outward.
// The longer the hold, the harder both the pull and the blast. The blast
// can't move you, only everyone and everything else.
#define BOOM_RADIUS 7.0f
#define BOOM_UP 0.5f		  // upward bias on release: things should FLY
#define CHARGE_MAX 180		  // 3s to a full charge
#define PULL_ACCEL 45.0f	  // m/s^2 toward the charger at full charge
#define PULL_DEADZONE 1.3f	  // no pull once something reaches you
#define KICK_MIN 18.0f		  // dv for a tap
#define KICK_MAX 55.0f		  // dv for a full 3s charge
#define BOOM_CD_BASE 120	  // release cooldown: 2s + the ticks you held

#define EVENT_HIT 1
#define EVENT_KNOCKOUT 2
#define EVENT_ROUND_END 3
#define EVENT_BOOM 4

#define PHASE_PLAY 0
#define PHASE_END 1

// game state
static uint32_t g_round = 0;
static uint32_t g_phase = PHASE_PLAY;
static uint32_t g_round_tick = 0;
static uint8_t g_alive[NUM_PLAYERS];
static uint8_t g_present[NUM_PLAYERS]; // bit7 of the input, inverted
static uint32_t g_score[NUM_PLAYERS];
static uint32_t g_last_winner = 0xFF;
static uint32_t g_end_timer = 0;

// tiles: 0 intact, 1 falling, 2 parked. Drop schedule: perimeter walks of
// the outer and middle rings, one tile per DROP_SPACING ticks.
static uint8_t g_tile_state[NUM_TILES];
static uint32_t g_drop_tick[NUM_TILES]; // roundTick when this tile drops (0 = never)

// debris: 0 active, 2 parked (fell off). Spawn layout is seed-derived at
// init and restored every round.
static uint8_t g_obs_state[NUM_OBS];
static float g_obs_spawn[NUM_OBS][3];
static float g_obs_r[NUM_OBS]; // footprint radius, for overlap-free scatter

// who shoved player i last, and when (for knockout attribution)
static uint8_t g_last_hitter[NUM_PLAYERS];
static uint32_t g_last_hit_tick[NUM_PLAYERS];

static bool g_boom_was_held[NUM_PLAYERS];
static uint32_t g_boom_cd[NUM_PLAYERS];  // ticks until charging is armed again
static uint32_t g_charge[NUM_PLAYERS];	 // ticks space has been held (the vortex)

// drones
static uint32_t g_npc_alive = 0;
static float g_npc_dir[NUM_NPC][2];		   // current steer direction (from Detour)
static uint8_t g_npc_last_hitter[NUM_NPC]; // player who last shoved this zombie
static uint32_t g_npc_last_hit_tick[NUM_NPC];
static uint32_t g_zombie_next; // roundTick of the next spawn

// spawns: concentric rings from the platform edge inward, each holding as
// many pills as its circumference allows at ~2.4m spacing — works for any
// NUM_PLAYERS/GRID combination (the century's 60/40 pair generalized)
static float g_spawn[NUM_PLAYERS][2];

static void compute_spawns( void )
{
	float r = GRID * TILE_HX - 6.0f;
	int placed = 0;
	while ( placed < NUM_PLAYERS && r > 3.0f )
	{
		int cap = (int)( 6.2831853f * r / 2.4f );
		if ( cap > NUM_PLAYERS - placed )
			cap = NUM_PLAYERS - placed;
		if ( cap < 1 )
			cap = 1;
		for ( int k = 0; k < cap && placed < NUM_PLAYERS; k++ )
		{
			float ang = (float)k / (float)cap * 6.2831853f + r * 0.5f; // per-ring phase twist
			g_spawn[placed][0] = cosf( ang ) * r;
			g_spawn[placed][1] = sinf( ang ) * r;
			placed++;
		}
		r -= 2.2f;
	}
	while ( placed < NUM_PLAYERS ) // overflow fallback: center pile-up (never at sane scales)
	{
		g_spawn[placed][0] = 0.0f;
		g_spawn[placed][1] = 0.0f;
		placed++;
	}
}

static float tile_x( int ix )
{
	return ( ix - ( GRID - 1 ) * 0.5f ) * ( TILE_HX * 2.0f );
}

static float tile_z( int iz )
{
	return ( iz - ( GRID - 1 ) * 0.5f ) * ( TILE_HZ * 2.0f );
}

// walk the square ring at inset r (0 = outermost) clockwise, assigning
// staggered drop ticks. The walk's start rotates a quarter turn per round
// so no corner is systematically the last to fall (mirrored in render.js).
static void schedule_ring( int r, uint32_t start_tick, uint32_t round )
{
	int order[GRID * 4];
	int lo = r, hi = GRID - 1 - r;
	int len = 0;
	int ix, iz;
	for ( ix = lo; ix <= hi; ix++ ) // top edge, left -> right
		order[len++] = lo * GRID + ix;
	for ( iz = lo + 1; iz <= hi; iz++ ) // right edge, down
		order[len++] = iz * GRID + hi;
	for ( ix = hi - 1; ix >= lo; ix-- ) // bottom edge, right -> left
		order[len++] = hi * GRID + ix;
	for ( iz = hi - 1; iz >= lo + 1; iz-- ) // left edge, up
		order[len++] = iz * GRID + lo;
	int offset = (int)( round % 4 ) * ( len / 4 );
	for ( int k = 0; k < len; k++ )
		g_drop_tick[order[( k + offset ) % len]] = start_tick + (uint32_t)k * DROP_SPACING;
}

static uint32_t next_drop_tick( void )
{
	uint32_t best = 0xFFFFFFFFu;
	for ( int t = 0; t < NUM_TILES; t++ )
		if ( g_tile_state[t] == 0 && g_drop_tick[t] != 0 && g_drop_tick[t] >= g_round_tick && g_drop_tick[t] < best )
			best = g_drop_tick[t];
	return best;
}

static void write_state( void )
{
	uint8_t* p = core_write_bodies();
	uint32_t nd = next_drop_tick();
	memcpy( p, &g_round, 4 );
	memcpy( p + 4, &g_phase, 4 );
	memcpy( p + 8, &g_round_tick, 4 );
	memcpy( p + 12, &nd, 4 );
	memcpy( p + 16, &g_last_winner, 4 );
	memcpy( p + 20, &g_npc_alive, 4 );
	uint32_t pc = NUM_PLAYERS;
	memcpy( p + 24, &pc, 4 );
	for ( int i = 0; i < NUM_PLAYERS; i++ )
	{
		uint8_t* q = p + 28 + i * 8;
		uint16_t score16 = (uint16_t)g_score[i];
		memcpy( q, &score16, 2 );
		q[2] = g_alive[i];
		q[3] = g_present[i];
		uint16_t cd16 = (uint16_t)( g_boom_cd[i] > 0xFFFF ? 0xFFFF : g_boom_cd[i] );
		memcpy( q + 4, &cd16, 2 );
		uint16_t ch16 = (uint16_t)g_charge[i];
		memcpy( q + 6, &ch16, 2 );
	}
}

// a player entering the world: at their spawn point, slightly airborne,
// clean slate. Used by round resets and by mid-round joins (vacant->present).
static void spawn_player( int i, float drop )
{
	g_alive[i] = 1;
	b3Body_Enable( g_bodies[i].id );
	core_freeze_at( i, g_spawn[i][0], PLAYER_CENTER_Y + drop, g_spawn[i][1] );
	g_last_hitter[i] = 0xFF;
	g_last_hit_tick[i] = 0;
	g_boom_was_held[i] = false;
	g_boom_cd[i] = 0;
	g_charge[i] = 0;
}

// a player leaving the world (knockout or disconnect): parked in the void
static void park_player( int i )
{
	g_alive[i] = 0;
	g_charge[i] = 0;
	core_freeze_at( i, 0, -200.0f - i * 4, 0 );
	b3Body_Disable( g_bodies[i].id );
}

static void reset_round( void )
{
	g_phase = PHASE_PLAY;
	g_round_tick = 0;

	for ( int i = 0; i < NUM_PLAYERS; i++ )
	{
		if ( g_present[i] )
			spawn_player( i, 0.0f );
		else if ( g_alive[i] )
			park_player( i );
	}
	for ( int t = 0; t < NUM_TILES; t++ )
	{
		if ( g_tile_state[t] != 0 )
		{
			int b = NUM_PLAYERS + t;
			b3Body_Enable( g_bodies[b].id );
			core_freeze_at( b, tile_x( t % GRID ), -TILE_HY, tile_z( t / GRID ) );
			b3Body_SetType( g_bodies[b].id, b3_staticBody );
			g_tile_state[t] = 0;
			nav_set_tile( t % GRID, t / GRID, 1 );
		}
	}
	for ( int i = 0; i < NUM_NPC; i++ )
	{
		int b = NPC_BASE + i;
		if ( g_npc_alive & ( 1u << i ) )
		{
			core_freeze_at( b, 0, -260.0f - i * 4.0f, 0 );
			b3Body_Disable( g_bodies[b].id );
		}
		g_npc_dir[i][0] = g_npc_dir[i][1] = 0.0f;
		g_npc_last_hitter[i] = 0xFF;
	}
	g_npc_alive = 0;
	g_zombie_next = ZOMBIE_FIRST;
	for ( int i = 0; i < NUM_OBS; i++ )
	{
		int b = OBS_BASE + i;
		if ( g_obs_state[i] == 2 )
			b3Body_Enable( g_bodies[b].id );
		core_freeze_at( b, g_obs_spawn[i][0], g_obs_spawn[i][1], g_obs_spawn[i][2] );
		// teleport wakes the body — put the whole city back to sleep, or
		// every round opens with a multi-second NUM_OBS-wide settle storm.
		// Spawn poses are a hair above rest; the island settles locally the
		// first time something touches it, same as after the init bake.
		b3Body_SetAwake( g_bodies[b].id, false );
		g_obs_state[i] = 0;
	}
	for ( int r = 0; r < RING_COUNT; r++ )
		schedule_ring( r, RING_START( r ), g_round );
}

// pyramid sites roam the whole platform (square bounds, margin for the rim)
static void pyramid_bounds( float r, float* xr, float* zr )
{
	*xr = *zr = GRID * TILE_HX - 2.0f - r;
}

WASM_EXPORT( "init" )
void init( uint32_t seed )
{
	core_begin_init( seed ); // the seed scatters the debris field: every room is a different arena
	g_round = 0;
	g_last_winner = 0xFF;
	g_end_timer = 0;
	memset( g_inputs, 0, sizeof( g_inputs ) );
	memset( g_events, 0, sizeof( g_events ) );
	memset( g_score, 0, sizeof( g_score ) );
	memset( g_tile_state, 0, sizeof( g_tile_state ) );
	memset( g_drop_tick, 0, sizeof( g_drop_tick ) );

	compute_spawns();

	core_create_world();

	// players first (bodies 0..3): upright capsules — dynamic (pushable),
	// rotation fully locked (never tip), sleep off so a vanishing tile under
	// a perfectly-still player never leaves them floating
	for ( int i = 0; i < NUM_PLAYERS; i++ )
		core_add_capsule( g_spawn[i][0], PLAYER_CENTER_Y, g_spawn[i][1], PLAYER_R, PLAYER_SEG,
						  PLAYER_DENSITY, true );

	// the platform: static tiles, tops at y=0
	for ( int t = 0; t < NUM_TILES; t++ )
		core_add_box( tile_x( t % GRID ), -TILE_HY, tile_z( t / GRID ), TILE_HX, TILE_HY, TILE_HZ, false );

	for ( int r = 0; r < RING_COUNT; r++ )
		schedule_ring( r, RING_START( r ), 0 ); // innermost ring (the center 2x2) never drops

	// the debris field: square-base PYRAMIDS of small crates, scattered by
	// the seed — a city of them (the core's generator). A thousand crates in
	// resting-contact pyramids is the lockstep proof: only 4 input bytes/tick
	// cross the wire no matter how much of this collapses at once.
	{
		static const CorePyramidRoll rolls[] = { { 12, 12 }, { 32, 10 }, { 62, 8 }, { 85, 6 }, { 100, 4 } };
		CorePyramidCfg cfg = {
			.half_base = 0.28f, .half_scale = 0.0008f,
			.rolls = rolls, .n_rolls = 5,
			.attempts = 80, .site_margin = 0.4f, .max_sites = 256,
			.bounds = pyramid_bounds,
			.clear_pts = &g_spawn[0][0], .clear_count = NUM_PLAYERS, .clear_extra = 2.5f,
			.rain_xr = GRID * TILE_HX - 2.0f, .rain_zr = GRID * TILE_HX - 2.0f,
			.rain_y0 = 10.0f, .rain_y_step = 0.8f, .rain_y_mod = 48,
			.spawn_asleep = false,
		};
		core_scatter_pyramids( &cfg, g_obs_spawn, g_obs_r, NUM_OBS );
		memset( g_obs_state, 0, sizeof( g_obs_state ) );
	}

	memset( g_alive, 1, sizeof( g_alive ) );
	memset( g_present, 1, sizeof( g_present ) ); // inputs start at 0 = present
	g_phase = PHASE_PLAY;
	g_round_tick = 0;
	for ( int i = 0; i < NUM_PLAYERS; i++ )
	{
		g_last_hitter[i] = 0xFF;
		g_last_hit_tick[i] = 0;
		g_boom_was_held[i] = false;
		g_boom_cd[i] = 0;
		g_charge[i] = 0;
	}

	// the zombie pool (bodies NPC_BASE..): big locked capsules, parked in
	// the void until the spawner wakes them
	for ( int i = 0; i < NUM_NPC; i++ )
	{
		core_add_capsule( 0.0f, -260.0f - i * 4.0f, 0.0f, NPC_R, NPC_SEG, NPC_DENSITY, true );
		b3Body_Disable( g_bodies[g_num_bodies - 1].id );
		g_npc_dir[i][0] = g_npc_dir[i][1] = 0.0f;
		g_npc_last_hitter[i] = 0xFF;
	}
	g_npc_alive = 0;
	g_zombie_next = ZOMBIE_FIRST;

	// bake the navmesh (Recast, in-sandbox, deterministic) — one-time.
	// Crate spawns are blockers: drones path around pyramids, not into them.
	{
		static float boxes[NUM_OBS * 4];
		for ( int i = 0; i < NUM_OBS; i++ )
		{
			boxes[i * 4] = g_obs_spawn[i][0];
			boxes[i * 4 + 1] = g_obs_spawn[i][1];
			boxes[i * 4 + 2] = g_obs_spawn[i][2];
			boxes[i * 4 + 3] = g_obs_r[i];
		}
		nav_build( boxes, NUM_OBS );
	}

	// grow the dlmalloc arena to its peak once so linear memory never grows
	// mid-session (constant snapshot size across replicas)
	volatile uint8_t* big = malloc( 32 * 1024 * 1024 );
	if ( big )
	{
		big[0] = 1;
		big[32 * 1024 * 1024 - 1] = 1;
	}
	free( (void*)big );

	write_state();
}

WASM_EXPORT( "step" )
uint32_t step( void )
{
	g_events_len = 0;
	g_events_count = 0;

	// presence transitions (input bit7): disconnects park the pill mid-round;
	// joins drop it onto its spawn point immediately — no waiting for a reset
	int npresent = 0;
	for ( int i = 0; i < NUM_PLAYERS; i++ )
	{
		uint8_t present = ( g_inputs[i] & 0x80 ) == 0;
		if ( present && !g_present[i] )
			spawn_player( i, 2.5f );
		else if ( !present && g_present[i] && g_alive[i] )
			park_player( i );
		g_present[i] = present;
		npresent += present;
	}

	// controls (dead players' inputs are ignored)
	for ( int i = 0; i < NUM_PLAYERS; i++ )
	{
		if ( !g_alive[i] )
			continue;
		uint8_t inp = g_inputs[i];
		b3BodyId body = g_bodies[i].id;
		b3Pos pos = b3Body_GetPosition( body );

		// the core's velocity servo drives the pill; airborne it's ballistic
		float dx, dz;
		core_input_dir( inp, &dx, &dz );
		core_ground_servo( i, PLAYER_HALF_H, dx, dz, MAX_SPEED, SERVO_TAU, MAX_ACCEL, EXTRA_GRAVITY );

		// the vortex: hold to pull, release to detonate, power scales with hold
		bool boomHeld = ( inp & 0x01 ) != 0;
		if ( boomHeld && g_boom_cd[i] == 0 )
		{
			// charging: accumulate and drag everything in range toward us
			if ( g_charge[i] < CHARGE_MAX )
				g_charge[i]++;
			float frac = (float)g_charge[i] / (float)CHARGE_MAX;
			float pull = PULL_ACCEL * ( 0.35f + 0.65f * frac );
			for ( int b = 0; b < NUM_BODIES; b++ )
			{
				if ( b == i )
					continue;
				if ( b < NUM_PLAYERS && !g_alive[b] )
					continue;
				if ( b >= NUM_PLAYERS && b < OBS_BASE && g_tile_state[b - NUM_PLAYERS] != 1 )
					continue;
				if ( b >= NPC_BASE )
				{
					if ( !( g_npc_alive & ( 1u << ( b - NPC_BASE ) ) ) )
						continue;
				}
				else if ( b >= OBS_BASE && g_obs_state[b - OBS_BASE] != 0 )
					continue;
				b3Pos bp = b3Body_GetPosition( g_bodies[b].id );
				float ddx = (float)( pos.x - bp.x ), ddy = (float)( pos.y - bp.y ), ddz = (float)( pos.z - bp.z );
				float d2 = ddx * ddx + ddy * ddy + ddz * ddz;
				if ( d2 > BOOM_RADIUS * BOOM_RADIUS || d2 < PULL_DEADZONE * PULL_DEADZONE )
					continue;
				float d = sqrtf( d2 );
				float a = pull * ( 1.0f - d / BOOM_RADIUS );
				float bm = b3Body_GetMass( g_bodies[b].id );
				b3Body_ApplyForceToCenter( g_bodies[b].id,
										   ( b3Vec3 ){ bm * a * ddx / d, bm * a * ddy / d, bm * a * ddz / d }, true );
				if ( b < NUM_PLAYERS )
				{
					g_last_hitter[b] = (uint8_t)i; // dragged into the void = your kill
					g_last_hit_tick[b] = g_tick;
				}
				else if ( b >= NPC_BASE )
				{
					g_npc_last_hitter[b - NPC_BASE] = (uint8_t)i;
					g_npc_last_hit_tick[b - NPC_BASE] = g_tick;
				}
			}
		}
		else if ( !boomHeld && g_charge[i] > 0 )
		{
			// release: the blast, scaled by how long the vortex was held
			float frac = (float)g_charge[i] / (float)CHARGE_MAX;
			float kick = KICK_MIN + ( KICK_MAX - KICK_MIN ) * frac;
			g_boom_cd[i] = BOOM_CD_BASE + g_charge[i];
			g_charge[i] = 0;

			uint8_t ev[20];
			ev[0] = EVENT_BOOM;
			ev[1] = (uint8_t)i;
			ev[2] = ev[3] = 0;
			float epos[3] = { (float)pos.x, (float)pos.y, (float)pos.z };
			memcpy( ev + 4, epos, 12 );
			memcpy( ev + 16, &frac, 4 );
			emit_event( ev, sizeof( ev ) );

			for ( int b = 0; b < NUM_BODIES; b++ )
			{
				if ( b == i )
					continue;
				if ( b < NUM_PLAYERS && !g_alive[b] )
					continue;
				if ( b >= NUM_PLAYERS && b < OBS_BASE && g_tile_state[b - NUM_PLAYERS] != 1 )
					continue;
				if ( b >= NPC_BASE )
				{
					if ( !( g_npc_alive & ( 1u << ( b - NPC_BASE ) ) ) )
						continue;
				}
				else if ( b >= OBS_BASE && g_obs_state[b - OBS_BASE] != 0 )
					continue;
				b3Pos bp = b3Body_GetPosition( g_bodies[b].id );
				float ddx = (float)( bp.x - pos.x ), ddy = (float)( bp.y - pos.y ), ddz = (float)( bp.z - pos.z );
				float d2 = ddx * ddx + ddy * ddy + ddz * ddz;
				if ( d2 > BOOM_RADIUS * BOOM_RADIUS )
					continue;
				float d = sqrtf( d2 );
				float nx, ny, nz;
				if ( d > 0.01f )
				{
					nx = ddx / d;
					ny = ddy / d;
					nz = ddz / d;
				}
				else
				{
					nx = 0.0f;
					ny = 1.0f;
					nz = 0.0f;
				}
				float dv = kick * ( 1.0f - d / BOOM_RADIUS );
				float bm = b3Body_GetMass( g_bodies[b].id );
				b3Vec3 imp = { bm * dv * nx, bm * dv * ( ny + BOOM_UP ), bm * dv * nz };
				b3Body_ApplyLinearImpulseToCenter( g_bodies[b].id, imp, true );
				if ( b < NUM_PLAYERS )
				{
					g_last_hitter[b] = (uint8_t)i;
					g_last_hit_tick[b] = g_tick;
				}
				else if ( b >= NPC_BASE )
				{
					g_npc_last_hitter[b - NPC_BASE] = (uint8_t)i;
					g_npc_last_hit_tick[b - NPC_BASE] = g_tick;
				}
			}
		}
		else if ( g_boom_cd[i] > 0 )
		{
			g_boom_cd[i]--;
		}
		g_boom_was_held[i] = boomHeld;
	}

	// the spawner: zombies trickle in from the platform edge, faster as the
	// round ages. A dead zombie's pool slot is reused by a later wave.
	if ( g_phase == PHASE_PLAY && npresent > 0 && g_round_tick >= g_zombie_next )
	{
		int slot = -1;
		for ( int i = 0; i < NUM_NPC; i++ )
			if ( !( g_npc_alive & ( 1u << i ) ) )
			{
				slot = i;
				break;
			}
		if ( slot >= 0 )
		{
			// an intact tile near the rim, seed-deterministic
			float sx = 0, sz = 0;
			for ( int attempt = 0; attempt < 10; attempt++ )
			{
				int t = (int)( rng_next() % NUM_TILES );
				int ix = t % GRID, iz = t / GRID;
				int inset = ix < GRID - 1 - ix ? ix : GRID - 1 - ix;
				int insetZ = iz < GRID - 1 - iz ? iz : GRID - 1 - iz;
				if ( insetZ < inset )
					inset = insetZ;
				if ( g_tile_state[t] == 0 && inset <= 1 )
				{
					sx = tile_x( ix );
					sz = tile_z( iz );
					break;
				}
				sx = tile_x( GRID / 2 ) - 4.5f; // fallback: inner ring
				sz = tile_z( GRID / 2 ) - 4.5f;
			}
			int b = NPC_BASE + slot;
			b3Body_Enable( g_bodies[b].id );
			core_freeze_at( b, sx, NPC_CENTER_Y + ZOMBIE_DROP_Y, sz );
			g_npc_dir[slot][0] = g_npc_dir[slot][1] = 0.0f;
			g_npc_last_hitter[slot] = 0xFF;
			g_npc_alive |= ( 1u << slot );
		}
		// ramp: intervals shrink as the round ages
		uint32_t interval = ZOMBIE_INTERVAL_0 > g_round_tick / 15 ? ZOMBIE_INTERVAL_0 - g_round_tick / 15 : 0;
		if ( interval < ZOMBIE_INTERVAL_MIN )
			interval = ZOMBIE_INTERVAL_MIN;
		g_zombie_next = g_round_tick + interval;
	}

	// the zombies hunt: nearest living player via the navmesh, same servo
	// movement as players (grounded), ballistic when airborne
	for ( int i = 0; i < NUM_NPC; i++ )
	{
		if ( !( g_npc_alive & ( 1u << i ) ) )
			continue;
		int bidx = NPC_BASE + i;
		b3Pos pos = b3Body_GetPosition( g_bodies[bidx].id );

		if ( g_tick % NPC_REPATH == ( (uint32_t)i * 2 ) % NPC_REPATH )
		{
			// nearest living player (deterministic argmin)
			int best = -1;
			float bestD2 = 1e30f;
			for ( int pl = 0; pl < NUM_PLAYERS; pl++ )
			{
				if ( !g_alive[pl] )
					continue;
				b3Pos pp = b3Body_GetPosition( g_bodies[pl].id );
				float dx = (float)( pp.x - pos.x ), dz = (float)( pp.z - pos.z );
				float d2 = dx * dx + dz * dz;
				if ( d2 < bestD2 )
				{
					bestD2 = d2;
					best = pl;
				}
			}
			if ( best < 0 )
			{
				// nobody to hunt: drift to the safe center
				float d = sqrtf( (float)( pos.x * pos.x + pos.z * pos.z ) );
				g_npc_dir[i][0] = d > 1.0f ? (float)-pos.x / d : 0.0f;
				g_npc_dir[i][1] = d > 1.0f ? (float)-pos.z / d : 0.0f;
			}
			else
			{
				b3Pos pp = b3Body_GetPosition( g_bodies[best].id );
				if ( bestD2 < 5.5f * 5.5f )
				{
					// close range: straight at them
					float d = sqrtf( bestD2 );
					g_npc_dir[i][0] = (float)( pp.x - pos.x ) / d;
					g_npc_dir[i][1] = (float)( pp.z - pos.z ) / d;
				}
				else if ( !nav_dir( (float)pos.x, (float)pos.z, (float)pp.x, (float)pp.z,
									&g_npc_dir[i][0], &g_npc_dir[i][1] ) )
				{
					// no path (cut off by holes): head for the center
					float d = sqrtf( (float)( pos.x * pos.x + pos.z * pos.z ) );
					g_npc_dir[i][0] = d > 1.0f ? (float)-pos.x / d : 0.0f;
					g_npc_dir[i][1] = d > 1.0f ? (float)-pos.z / d : 0.0f;
				}
			}
		}

		core_ground_servo( bidx, NPC_HALF_H, g_npc_dir[i][0], g_npc_dir[i][1], NPC_SPEED, SERVO_TAU,
						   NPC_ACCEL, EXTRA_GRAVITY );
	}

	// scheduled tile drops: the floor gives way
	if ( g_phase == PHASE_PLAY )
	{
		for ( int t = 0; t < NUM_TILES; t++ )
		{
			if ( g_tile_state[t] == 0 && g_drop_tick[t] != 0 && g_round_tick == g_drop_tick[t] )
			{
				b3Body_SetType( g_bodies[NUM_PLAYERS + t].id, b3_dynamicBody );
				g_tile_state[t] = 1;
				nav_set_tile( t % GRID, t / GRID, 0 ); // hole in the world = hole in the navmesh
			}
		}
	}

	// 2 substeps (was 4): the solver is the whole late-round budget at 50
	// players — pyramids still stack, booms still launch, and ms/tick halves
	b3World_Step( g_world, 1.0f / 60.0f, 2 );

	// HIT events (same layout as box3d) + attacker tracking for knockouts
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
		if ( a < NUM_PLAYERS && b < NUM_PLAYERS )
		{
			g_last_hitter[a] = (uint8_t)b;
			g_last_hitter[b] = (uint8_t)a;
			g_last_hit_tick[a] = g_tick;
			g_last_hit_tick[b] = g_tick;
		}
		else if ( a < NUM_PLAYERS && b >= NPC_BASE )
		{
			g_npc_last_hitter[b - NPC_BASE] = (uint8_t)a;
			g_npc_last_hit_tick[b - NPC_BASE] = g_tick;
		}
		else if ( b < NUM_PLAYERS && a >= NPC_BASE )
		{
			g_npc_last_hitter[a - NPC_BASE] = (uint8_t)b;
			g_npc_last_hit_tick[a - NPC_BASE] = g_tick;
		}
	}

	// park runaway tiles and debris far below the arena
	for ( int t = 0; t < NUM_TILES; t++ )
	{
		if ( g_tile_state[t] == 1 && b3Body_GetPosition( g_bodies[NUM_PLAYERS + t].id ).y < TILE_PARK_Y )
		{
			int b = NUM_PLAYERS + t;
			core_freeze_at( b, 0, -100.0f - t, 0 );
			b3Body_Disable( g_bodies[b].id );
			g_tile_state[t] = 2;
		}
	}
	for ( int i = 0; i < NUM_OBS; i++ )
	{
		if ( g_obs_state[i] == 0 && b3Body_GetPosition( g_bodies[OBS_BASE + i].id ).y < TILE_PARK_Y )
		{
			int b = OBS_BASE + i;
			core_freeze_at( b, 0, -150.0f - i * 2, 0 );
			b3Body_Disable( g_bodies[b].id );
			g_obs_state[i] = 2;
		}
	}

	// knockouts
	if ( g_phase == PHASE_PLAY )
	{
		for ( int i = 0; i < NUM_PLAYERS; i++ )
		{
			if ( !g_alive[i] )
				continue;
			if ( b3Body_GetPosition( g_bodies[i].id ).y < KILL_Y )
			{
				g_alive[i] = 0;
				uint8_t attacker = 0xFF;
				if ( g_last_hitter[i] != 0xFF && g_tick - g_last_hit_tick[i] <= ATTACKER_WINDOW &&
					 g_alive[g_last_hitter[i]] )
					attacker = g_last_hitter[i];
				uint8_t p[8];
				p[0] = EVENT_KNOCKOUT;
				p[1] = (uint8_t)i;
				p[2] = attacker;
				p[3] = 0;
				memcpy( p + 4, &g_round, 4 );
				emit_event( p, sizeof( p ) );

				core_freeze_at( i, 0, -200.0f - i * 4, 0 );
				b3Body_Disable( g_bodies[i].id );
				g_charge[i] = 0;
			}
		}

		// drone knockouts: same void, same rules, feed credit to the shover
		for ( int i = 0; i < NUM_NPC; i++ )
		{
			if ( !( g_npc_alive & ( 1u << i ) ) )
				continue;
			if ( b3Body_GetPosition( g_bodies[NPC_BASE + i].id ).y < KILL_Y )
			{
				g_npc_alive &= ~( 1u << i );
				uint8_t p2[8];
				p2[0] = EVENT_KNOCKOUT;
				p2[1] = (uint8_t)( 200 + i ); // 200+ = drone ids in events
				p2[2] = ( g_npc_last_hitter[i] != 0xFF && g_tick - g_npc_last_hit_tick[i] <= ATTACKER_WINDOW )
							? g_npc_last_hitter[i]
							: 0xFF;
				p2[3] = 0;
				memcpy( p2 + 4, &g_round, 4 );
				emit_event( p2, sizeof( p2 ) );
				core_freeze_at( NPC_BASE + i, 0, -260.0f - i * 3, 0 );
				b3Body_Disable( g_bodies[NPC_BASE + i].id );
			}
		}

		// round over? last pill standing among those present (or timeout /
		// simultaneous KO = draw). A lone player only ends the round by
		// dying or by the cap; with nobody present the round never ends
		// (and the clock below is frozen anyway).
		int alive = 0;
		for ( int i = 0; i < NUM_PLAYERS; i++ )
			alive += g_alive[i];
		bool over = alive == 0 || ( npresent >= 2 && alive <= 1 ) || g_round_tick >= ROUND_CAP;
		if ( npresent > 0 && over )
		{
			uint32_t winner = 0xFF;
			if ( alive == 1 && npresent >= 2 )
			{
				for ( int i = 0; i < NUM_PLAYERS; i++ )
					if ( g_alive[i] )
						winner = (uint32_t)i;
				g_score[winner]++;
			}
			g_last_winner = winner;
			uint8_t p[8];
			p[0] = EVENT_ROUND_END;
			p[1] = (uint8_t)winner;
			p[2] = p[3] = 0;
			memcpy( p + 4, &g_round, 4 );
			emit_event( p, sizeof( p ) );
			g_phase = PHASE_END;
			g_end_timer = END_PAUSE;
		}
	}
	else // PHASE_END: physics keeps running under the banner, then reset
	{
		if ( --g_end_timer == 0 )
		{
			g_round++;
			reset_round();
		}
	}

	g_tick++;
	// an empty room's round clock freezes: no tile drops, no zombie waves,
	// no round cycling while nobody is actually in the world
	if ( g_phase != PHASE_PLAY || npresent > 0 )
		g_round_tick++;
	write_state();
	return g_events_count;
}

WASM_EXPORT( "input_len" )
uint32_t input_len( void )
{
	return NUM_PLAYERS;
}

WASM_EXPORT( "state_len" )
uint32_t state_len( void )
{
	return 8 + (uint32_t)g_num_bodies * 40 + ( 28 + NUM_PLAYERS * 8 );
}
