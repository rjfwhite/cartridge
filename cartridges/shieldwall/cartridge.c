// SHIELDWALL — a 500v500 deterministic medieval battle on Erin Catto's
// Box3D, compiled to pure WASM (zero imports). Built on the shared cartridge
// core (../common/cartridge_core.h): tick ABI plumbing, events, rng, config,
// tracked bodies, the velocity-servo movement, the park/spawn freeze, and
// the pyramid scatter all live there — this file is the BATTLE: formations,
// swords, rounds.
//
// Rules: two armies (slots 0..499 RED, 500..999 BLUE) form up on opposite
// sides of a 140x90m field floating in the void. Hold a direction to march,
// tap ATTACK (bit0) to swing: a short arc in your facing direction. Three
// hits fells a soldier (no respawn within the round); shoving someone off
// the field kills too. A round ends when an army is wiped or the 2-minute
// horn sounds (most kills wins). Short banner pause, re-form, again.
//
// Input byte per soldier: bit0=swing, bit1=-Z bit2=-X bit3=+X bit4=+Z,
// bit7=VACANT (arcade-stamped on empty slots: parked, not a statue).
//
// State (little-endian, after every step):
//   u32 tick, u32 nBodies, then per body 10 f32:
//     pos.xyz quat.xyzs hx hy hz
//   bodies 0..NP-1 soldiers, NP..NP+NUM_OBS-1 barricade crates, last = field
//   then the game block:
//     u32 phase        0 playing, 1 round-end banner
//     u32 roundTick
//     u32 round        completed rounds
//     u32 lastWinner   0 red, 1 blue, 0xFF draw/none
//     u32 kills[2]     this round, per team
//     u32 playerCount  NP
//     per soldier 4 bytes: u8 alive, u8 present, u8 hp, u8 facing (angle*256/2pi)
//
// Events (u32 LE len + payload):
//   HIT    (1, 16B) u8 kind, u8 pad, u16 victim, f32 x y z
//   DEATH  (2,  8B) u8 kind, u8 pad, u16 victim, u16 attacker (0xFFFF env), u16 pad
//   ROUND_END (3, 16B) u8 kind, u8 winner, u16 pad, u32 kills[2], u32 pad
//   SWING  (5, 20B) u8 kind, u8 team, u16 attacker, f32 x, f32 z, f32 fx, f32 fz

#ifndef NUM_PLAYERS
#define NUM_PLAYERS 2000 // the MAXIMUM (static arrays); rooms configure fewer
#endif
#define MAX_OBS 4000
#ifndef NUM_OBS
#define NUM_OBS 600 // crates in no-man's-land ziggurats (config key obs=N, up to MAX_OBS)
#endif
#define NUM_BODIES ( NUM_PLAYERS + MAX_OBS + 1 ) // +1: the field itself

#define CORE_MAX_INPUTS NUM_PLAYERS
#define CORE_MAX_BODIES NUM_BODIES
#define CORE_STATE_BYTES ( 8 + NUM_BODIES * 40 + ( 28 + NUM_PLAYERS * 4 ) )
#include "../common/cartridge_core.h"

// room config keys: slots=N (2..NUM_PLAYERS, rounded down to even — two
// armies), obs=N (0..MAX_OBS). Absent/zeroed config = full scale.
static uint32_t g_slots = NUM_PLAYERS;
static uint32_t g_team_size = NUM_PLAYERS / 2;
static uint32_t g_obs = NUM_OBS;

#define FIELD_HX 70.0f
#define FIELD_HZ 45.0f
#define FIELD_HY 0.5f

#define PLAYER_R 0.55f
#define PLAYER_SEG 0.35f
#define PLAYER_HALF_H ( PLAYER_SEG + PLAYER_R )
#define PLAYER_CENTER_Y ( PLAYER_HALF_H + 0.05f )
#define PLAYER_DENSITY 2000.0f

#define MAX_SPEED 9.0f	  // soldiers march, they don't rocket
#define SERVO_TAU 0.06f
#define MAX_ACCEL 160.0f
#define EXTRA_GRAVITY 18.0f

#define HP_MAX 3
#define SWING_CD 24		   // 0.4s between swings
#define SWING_RANGE 2.4f   // arc reach from the capsule center
#define SWING_COS 0.5f	   // +-60 degrees
#define KNOCK_DV 8.0f	   // horizontal Δv on hit
#define KNOCK_UP 3.0f	   // a little pop so hits read
#define ATTACKER_WINDOW 180

#define KILL_Y -6.0f
#define ROUND_CAP 7200 // 2 minutes -> horn: most kills wins
#define END_PAUSE 240  // 4s banner between rounds

#define EVENT_HIT 1
#define EVENT_DEATH 2
#define EVENT_ROUND_END 3
#define EVENT_SWING 5

#define PHASE_PLAY 0
#define PHASE_END 1

static uint8_t g_alive[NUM_PLAYERS];
static uint8_t g_present[NUM_PLAYERS];
static uint8_t g_hp[NUM_PLAYERS];
static float g_face[NUM_PLAYERS];	// facing angle over (x, z)
static uint32_t g_swing_cd[NUM_PLAYERS];
static uint16_t g_last_hitter[NUM_PLAYERS];
static uint32_t g_last_hit_tick[NUM_PLAYERS];

static uint32_t g_phase = PHASE_PLAY;
static uint32_t g_round_tick = 0;
static uint32_t g_round = 0;
static uint32_t g_last_winner = 0xFF;
static uint32_t g_kills[2];
static uint32_t g_end_timer = 0;

static float g_obs_spawn[MAX_OBS][3];
static float g_obs_half[MAX_OBS];

static int team_of( int i )
{
	return (uint32_t)i < g_team_size ? 0 : 1;
}

// formation spot for soldier i: enough columns per army that the ranks stay
// on the field at any configured team size, RED at -z facing +z, BLUE
// mirrored. Also the mid-round join point.
static void formation( int i, float* out_x, float* out_z, float* out_face )
{
	int t = team_of( i );
	int cols = g_team_size <= 500 ? 25 : 50;
	int k = t == 0 ? i : i - (int)g_team_size;
	int col = k % cols;
	int row = k / cols;
	float x = ( (float)col - (float)( cols - 1 ) * 0.5f ) * 2.2f + ( (float)( ( i * 2654435761u ) >> 28 ) - 8.0f ) * 0.04f;
	float z = 14.0f + (float)row * 1.4f;
	if ( t == 0 )
	{
		*out_z = -z;
		*out_face = 1.5707963f; // toward +z: the enemy
	}
	else
	{
		*out_z = z;
		*out_face = -1.5707963f;
	}
	*out_x = x;
}

static void spawn_player( int i )
{
	float x, z, face;
	formation( i, &x, &z, &face );
	b3Body_Enable( g_bodies[i].id );
	core_freeze_at( i, x, PLAYER_CENTER_Y, z );
	g_alive[i] = 1;
	g_hp[i] = HP_MAX;
	g_face[i] = face;
	g_swing_cd[i] = 0;
	g_last_hitter[i] = 0xFFFF;
	g_last_hit_tick[i] = 0;
}

static void park_player( int i )
{
	g_alive[i] = 0;
	g_hp[i] = 0;
	core_freeze_at( i, 0, -200.0f - (float)i * 0.5f, 0 );
	b3Body_Disable( g_bodies[i].id );
}

static void kill_player( int victim, uint16_t attacker )
{
	park_player( victim );
	if ( attacker != 0xFFFF && team_of( attacker ) != team_of( victim ) )
		g_kills[team_of( attacker )]++;
	uint8_t ev[8] = { EVENT_DEATH, 0 };
	uint16_t v = (uint16_t)victim;
	memcpy( ev + 2, &v, 2 );
	memcpy( ev + 4, &attacker, 2 );
	emit_event( ev, 8 );
}

static void reset_round( void )
{
	g_kills[0] = g_kills[1] = 0;
	g_round_tick = 0;
	g_phase = PHASE_PLAY;
	for ( int i = 0; i < (int)g_slots; i++ )
	{
		if ( g_present[i] )
			spawn_player( i );
		else if ( g_alive[i] )
			park_player( i );
	}
	for ( int i = 0; i < (int)g_obs; i++ )
	{
		int b = (int)g_slots + i;
		b3Body_Enable( g_bodies[b].id );
		core_freeze_at( b, g_obs_spawn[i][0], g_obs_spawn[i][1], g_obs_spawn[i][2] );
		b3Body_SetAwake( g_bodies[b].id, false ); // no settle storm at the horn
	}
}

// ---- the swing grid: a per-tick uniform hash over soldier positions so a
// swing scans ~a dozen neighbors, not a thousand. Cell 4m; field + margin.
#define GCELL 4.0f
#define GDIMX 40 // covers x in [-80, 80)
#define GDIMZ 28 // covers z in [-56, 56)
static int16_t g_grid_head[GDIMX * GDIMZ];
static int16_t g_grid_next[NUM_PLAYERS];
static float g_px[NUM_PLAYERS], g_py[NUM_PLAYERS], g_pz[NUM_PLAYERS];

static int grid_cell( float x, float z )
{
	int cx = (int)( ( x + 80.0f ) / GCELL );
	int cz = (int)( ( z + 56.0f ) / GCELL );
	if ( cx < 0 ) cx = 0;
	if ( cx >= GDIMX ) cx = GDIMX - 1;
	if ( cz < 0 ) cz = 0;
	if ( cz >= GDIMZ ) cz = GDIMZ - 1;
	return cz * GDIMX + cx;
}

static void write_state( void )
{
	uint8_t* p = core_write_bodies();
	memcpy( p, &g_phase, 4 );
	p += 4;
	memcpy( p, &g_round_tick, 4 );
	p += 4;
	memcpy( p, &g_round, 4 );
	p += 4;
	memcpy( p, &g_last_winner, 4 );
	p += 4;
	memcpy( p, &g_kills[0], 4 );
	p += 4;
	memcpy( p, &g_kills[1], 4 );
	p += 4;
	uint32_t pc = g_slots;
	memcpy( p, &pc, 4 );
	p += 4;
	for ( int i = 0; i < (int)g_slots; i++ )
	{
		p[0] = g_alive[i];
		p[1] = g_present[i];
		p[2] = g_hp[i];
		float a = g_face[i];
		while ( a < 0.0f )
			a += 6.2831853f;
		p[3] = (uint8_t)( a * ( 256.0f / 6.2831853f ) );
		p += 4;
	}
}

// ziggurat placement stays inside the mid-band between the armies
static void ziggurat_bounds( float r, float* xr, float* zr )
{
	*xr = FIELD_HX - 4.0f - r;
	*zr = 10.0f - r; // stay out of the formation zones
	if ( *zr < 0.5f )
		*zr = 0.5f;
}

WASM_EXPORT( "init" )
void init( uint32_t seed )
{
	core_begin_init( seed );
	g_slots = core_config_u32( "slots=", NUM_PLAYERS, 2, NUM_PLAYERS ) & ~1u; // two even armies
	g_obs = core_config_u32( "obs=", NUM_OBS, 0, MAX_OBS );
	g_team_size = g_slots / 2;
	g_phase = PHASE_PLAY;
	g_round_tick = 0;
	g_round = 0;
	g_last_winner = 0xFF;
	g_kills[0] = g_kills[1] = 0;
	g_end_timer = 0;

	core_create_world();

	// soldiers: upright capsules, rotation locked, sleep off (they are the game)
	for ( int i = 0; i < (int)g_slots; i++ )
	{
		float x, z, face;
		formation( i, &x, &z, &face );
		core_add_capsule( x, PLAYER_CENTER_Y, z, PLAYER_R, PLAYER_SEG, PLAYER_DENSITY, false );
		g_alive[i] = 0;
		g_present[i] = 0;
		g_hp[i] = 0;
		g_face[i] = face;
		g_swing_cd[i] = 0;
		g_last_hitter[i] = 0xFFFF;
		g_last_hit_tick[i] = 0;
		park_player( i );
	}

	// the ziggurats: square-base pyramids of crates rising out of no-man's-
	// land — cover to fight around, walls to shove enemies against, debris
	// to kick loose. Seed-scattered in the mid-band between the armies with
	// shrink-to-fit placement (the core's generator, battle-tuned), asleep
	// until the first shield wall crashes into them.
	{
		static const CorePyramidRoll rolls[] = { { 25, 8 }, { 60, 6 }, { 100, 4 } };
		CorePyramidCfg cfg = {
			.half_base = 0.30f, .half_scale = 0.0022f,
			.rolls = rolls, .n_rolls = 3,
			.attempts = 60, .site_margin = 0.5f, .max_sites = 64,
			.bounds = ziggurat_bounds,
			.clear_pts = 0, .clear_count = 0, .clear_extra = 0.0f,
			.rain_xr = FIELD_HX - 4.0f, .rain_zr = 9.0f,
			.rain_y0 = 6.0f, .rain_y_step = 0.7f, .rain_y_mod = 24,
			.spawn_asleep = true,
		};
		core_scatter_pyramids( &cfg, g_obs_spawn, g_obs_half, g_obs );
	}

	// the field itself, last body: one static slab floating in the void
	core_add_box( 0.0f, -FIELD_HY, 0.0f, FIELD_HX, FIELD_HY, FIELD_HZ, false );

	write_state();
}

WASM_EXPORT( "input_len" )
uint32_t input_len( void )
{
	return g_slots;
}

WASM_EXPORT( "state_len" )
uint32_t state_len( void )
{
	// dynamic: sized by the configured slot count, not the compile-time max
	return 8 + (uint32_t)( g_slots + g_obs + 1 ) * 40 + 28 + g_slots * 4;
}

WASM_EXPORT( "step" )
uint32_t step( void )
{
	g_events_len = 0;
	g_events_count = 0;

	// presence: the vacant bit parks and revives soldiers mid-round
	int present_count = 0, alive_count[2] = { 0, 0 };
	for ( int i = 0; i < (int)g_slots; i++ )
	{
		uint8_t present = ( g_inputs[i] & 0x80 ) == 0;
		if ( present && !g_present[i] )
		{
			g_present[i] = 1;
			if ( g_phase == PHASE_PLAY )
				spawn_player( i );
		}
		else if ( !present && g_present[i] )
		{
			g_present[i] = 0;
			if ( g_alive[i] )
				park_player( i );
		}
		if ( g_present[i] )
			present_count++;
		if ( g_alive[i] )
			alive_count[team_of( i )]++;
	}

	// an empty room idles: physics coasts, the round clock freezes
	if ( present_count == 0 )
	{
		b3World_Step( g_world, 1.0f / 60.0f, 2 );
		g_tick++;
		write_state();
		return g_events_count;
	}

	if ( g_phase == PHASE_PLAY )
	{
		// cache positions + build the swing grid
		memset( g_grid_head, 0xFF, sizeof( g_grid_head ) );
		for ( int i = 0; i < (int)g_slots; i++ )
		{
			if ( !g_alive[i] )
				continue;
			b3Pos pos = b3Body_GetPosition( g_bodies[i].id );
			g_px[i] = pos.x;
			g_py[i] = pos.y;
			g_pz[i] = pos.z;
			int c = grid_cell( pos.x, pos.z );
			g_grid_next[i] = g_grid_head[c];
			g_grid_head[c] = (int16_t)i;
		}

		for ( int i = 0; i < (int)g_slots; i++ )
		{
			if ( !g_alive[i] )
				continue;
			if ( g_swing_cd[i] > 0 )
				g_swing_cd[i]--;
			uint8_t inp = g_inputs[i];

			float dx, dz;
			core_input_dir( inp, &dx, &dz );
			if ( dx != 0.0f || dz != 0.0f )
				g_face[i] = atan2f( dz, dx );

			core_ground_servo( i, PLAYER_HALF_H, dx, dz, MAX_SPEED, SERVO_TAU, MAX_ACCEL, EXTRA_GRAVITY );

			// the swing: an arc of steel in the facing direction
			if ( ( inp & 0x01 ) && g_swing_cd[i] == 0 )
			{
				g_swing_cd[i] = SWING_CD;
				float fx = cosf( g_face[i] ), fz = sinf( g_face[i] );
				{
					uint8_t ev[20] = { EVENT_SWING, (uint8_t)team_of( i ) };
					uint16_t a = (uint16_t)i;
					memcpy( ev + 2, &a, 2 );
					memcpy( ev + 4, &g_px[i], 4 );
					memcpy( ev + 8, &g_pz[i], 4 );
					memcpy( ev + 12, &fx, 4 );
					memcpy( ev + 16, &fz, 4 );
					emit_event( ev, 20 );
				}
				int c0x = (int)( ( g_px[i] + 80.0f ) / GCELL ), c0z = (int)( ( g_pz[i] + 56.0f ) / GCELL );
				for ( int cz = c0z - 1; cz <= c0z + 1; cz++ )
				{
					for ( int cx = c0x - 1; cx <= c0x + 1; cx++ )
					{
						if ( cx < 0 || cx >= GDIMX || cz < 0 || cz >= GDIMZ )
							continue;
						for ( int16_t j = g_grid_head[cz * GDIMX + cx]; j >= 0; j = g_grid_next[j] )
						{
							if ( j == i || !g_alive[j] || team_of( j ) == team_of( i ) )
								continue;
							float tx = g_px[j] - g_px[i], tz = g_pz[j] - g_pz[i];
							float d2 = tx * tx + tz * tz;
							if ( d2 > SWING_RANGE * SWING_RANGE || d2 < 1e-6f )
								continue;
							float d = sqrtf( d2 );
							if ( ( tx * fx + tz * fz ) / d < SWING_COS )
								continue;
							// hit: knockback + damage
							float m = b3Body_GetMass( g_bodies[j].id );
							b3Body_ApplyLinearImpulseToCenter(
								g_bodies[j].id,
								( b3Vec3 ){ m * ( tx / d ) * KNOCK_DV, m * KNOCK_UP, m * ( tz / d ) * KNOCK_DV },
								true );
							g_last_hitter[j] = (uint16_t)i;
							g_last_hit_tick[j] = g_tick;
							{
								uint8_t ev[16] = { EVENT_HIT, 0 };
								uint16_t v = (uint16_t)j;
								memcpy( ev + 2, &v, 2 );
								memcpy( ev + 4, &g_px[j], 4 );
								memcpy( ev + 8, &g_py[j], 4 );
								memcpy( ev + 12, &g_pz[j], 4 );
								emit_event( ev, 16 );
							}
							if ( g_hp[j] > 0 && --g_hp[j] == 0 )
								kill_player( j, (uint16_t)i );
						}
					}
				}
			}
		}
	}

	b3World_Step( g_world, 1.0f / 60.0f, 2 );

	// fell into the void (recent hitter gets the credit)
	for ( int i = 0; i < (int)g_slots; i++ )
	{
		if ( !g_alive[i] )
			continue;
		b3Pos pos = b3Body_GetPosition( g_bodies[i].id );
		if ( pos.y < KILL_Y )
		{
			uint16_t attacker = 0xFFFF;
			if ( g_last_hitter[i] != 0xFFFF && g_tick - g_last_hit_tick[i] <= ATTACKER_WINDOW )
				attacker = g_last_hitter[i];
			kill_player( i, attacker );
		}
	}
	// barricades knocked off the field: park them
	for ( int i = 0; i < (int)g_obs; i++ )
	{
		int b = (int)g_slots + i;
		b3Pos pos = b3Body_GetPosition( g_bodies[b].id );
		if ( pos.y < -12.0f && b3Body_IsEnabled( g_bodies[b].id ) )
		{
			b3Body_SetLinearVelocity( g_bodies[b].id, ( b3Vec3 ){ 0, 0, 0 } );
			b3Body_Disable( g_bodies[b].id );
		}
	}

	// round state machine
	if ( g_phase == PHASE_PLAY )
	{
		g_round_tick++;
		int alive_team[2] = { 0, 0 }, present_teams[2] = { 0, 0 };
		for ( int i = 0; i < (int)g_slots; i++ )
		{
			if ( g_alive[i] )
				alive_team[team_of( i )]++;
			if ( g_present[i] )
				present_teams[team_of( i )] = 1;
		}
		int red = alive_team[0], blue = alive_team[1];
		bool wiped = ( red == 0 && present_teams[0] ) || ( blue == 0 && present_teams[1] );
		// with one army entirely vacant there is nobody to wipe: rely on the horn
		bool horn = g_round_tick >= ROUND_CAP;
		if ( ( wiped || horn ) && g_round_tick > 60 )
		{
			g_phase = PHASE_END;
			g_end_timer = END_PAUSE;
			if ( red == 0 && blue == 0 )
				g_last_winner = 0xFF;
			else if ( red == 0 )
				g_last_winner = 1;
			else if ( blue == 0 )
				g_last_winner = 0;
			else
				g_last_winner = g_kills[0] > g_kills[1] ? 0 : g_kills[1] > g_kills[0] ? 1 : 0xFF;
			uint8_t ev[16] = { EVENT_ROUND_END, (uint8_t)g_last_winner };
			memcpy( ev + 4, &g_kills[0], 4 );
			memcpy( ev + 8, &g_kills[1], 4 );
			emit_event( ev, 16 );
		}
	}
	else
	{
		if ( g_end_timer > 0 )
			g_end_timer--;
		if ( g_end_timer == 0 )
		{
			g_round++;
			reset_round();
		}
	}

	g_tick++;
	write_state();
	return g_events_count;
}
