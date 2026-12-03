// Deterministic Box2D world compiled to pure WASM (zero imports).
// Same ABI as the Rust cartridge: init(seed) / input_ptr / step() / state_ptr /
// state_len / events_ptr, all state in linear memory so the host can
// snapshot, roll back, and hash it as raw bytes.
//
// Scene: ground + walls, a pyramid of boxes (seed-jittered), and 4
// player-controlled boxes. Input byte per player: bit0=jump bit2=left
// bit3=right.
//
// State buffer layout (little-endian, written after every step):
//   u32 tick, u32 nBodies, then per body: f32 x, y, angle, hx, hy

#include "Box2D/Dynamics/b2World.h"
#include "Box2D/Dynamics/b2Body.h"
#include "Box2D/Dynamics/b2Fixture.h"
#include "Box2D/Collision/Shapes/b2PolygonShape.h"
#include <stdint.h>
#include <string.h>
#include <new>

#define WASM_EXPORT(name) __attribute__((export_name(name)))

static const int NUM_PLAYERS = 4;
static const int PYRAMID_ROWS = 6;
static const int MAX_BODIES = 64;

alignas(b2World) static unsigned char g_world_mem[sizeof(b2World)];
static b2World* g_world = nullptr;

struct TrackedBody {
	b2Body* body;
	float hx, hy;
};
static TrackedBody g_bodies[MAX_BODIES];
static int g_num_bodies = 0;

static uint8_t g_inputs[NUM_PLAYERS];
static uint32_t g_tick = 0;
static uint8_t g_events[8]; // ABI compatibility; no events emitted yet

// tick u32 + nBodies u32 + 64 bodies * 5 floats
static uint8_t g_state[8 + MAX_BODIES * 20];

static uint32_t g_rng = 1;
static uint32_t rng_next()
{
	uint32_t x = g_rng;
	x ^= x << 13;
	x ^= x >> 17;
	x ^= x << 5;
	g_rng = x;
	return x;
}

static b2Body* add_box(float x, float y, float hx, float hy, bool dynamic, float density)
{
	b2BodyDef bd;
	bd.type = dynamic ? b2_dynamicBody : b2_staticBody;
	bd.position.Set(x, y);
	b2Body* body = g_world->CreateBody(&bd);
	b2PolygonShape shape;
	shape.SetAsBox(hx, hy);
	b2Fixture* f = body->CreateFixture(&shape, density);
	f->SetFriction(0.4f);
	g_bodies[g_num_bodies].body = body;
	g_bodies[g_num_bodies].hx = hx;
	g_bodies[g_num_bodies].hy = hy;
	g_num_bodies++;
	return body;
}

static void write_state()
{
	uint8_t* p = g_state;
	memcpy(p, &g_tick, 4); p += 4;
	uint32_t n = (uint32_t)g_num_bodies;
	memcpy(p, &n, 4); p += 4;
	for (int i = 0; i < g_num_bodies; i++)
	{
		const b2Vec2& pos = g_bodies[i].body->GetPosition();
		float vals[5] = { pos.x, pos.y, g_bodies[i].body->GetAngle(),
						  g_bodies[i].hx, g_bodies[i].hy };
		memcpy(p, vals, 20); p += 20;
	}
}

WASM_EXPORT("init")
extern "C" void init(uint32_t seed)
{
	if (g_world) g_world->~b2World();
	g_num_bodies = 0;
	g_tick = 0;
	g_rng = seed | 1;
	memset(g_inputs, 0, sizeof(g_inputs));

	g_world = new (g_world_mem) b2World(b2Vec2(0.0f, -10.0f));

	// players first (bodies 0..3), then scenery
	const float px[NUM_PLAYERS] = { -16.0f, -12.0f, 12.0f, 16.0f };
	for (int i = 0; i < NUM_PLAYERS; i++)
		add_box(px[i], 0.8f, 0.8f, 0.8f, true, 2.0f);

	add_box(0.0f, -1.0f, 24.0f, 1.0f, false, 0.0f);   // ground, top at y=0
	add_box(-24.0f, 10.0f, 1.0f, 12.0f, false, 0.0f); // left wall
	add_box(24.0f, 10.0f, 1.0f, 12.0f, false, 0.0f);  // right wall
	add_box(0.0f, 23.0f, 24.0f, 1.0f, false, 0.0f);   // ceiling — sealed arena

	// pyramid with seed-dependent jitter so init(seed) actually differs
	for (int row = 0; row < PYRAMID_ROWS; row++)
	{
		int count = PYRAMID_ROWS - row;
		for (int i = 0; i < count; i++)
		{
			float jitter = ((float)(rng_next() & 0xff) / 255.0f - 0.5f) * 0.05f;
			float x = (i - (count - 1) * 0.5f) * 1.1f + jitter;
			float y = 0.55f + row * 1.1f;
			add_box(x, y, 0.5f, 0.5f, true, 1.0f);
		}
	}

	// grow the dlmalloc arena to its peak once, so linear memory never grows
	// mid-session (keeps snapshots a constant size in the browser)
	void* slab = malloc(2 * 1024 * 1024);
	free(slab);

	write_state();
}

WASM_EXPORT("step")
extern "C" uint32_t step()
{
	for (int i = 0; i < NUM_PLAYERS; i++)
	{
		b2Body* body = g_bodies[i].body;
		uint8_t inp = g_inputs[i];
		float fx = 0.0f;
		if (inp & 0x4) fx -= 60.0f;
		if (inp & 0x8) fx += 60.0f;
		if (fx != 0.0f) body->ApplyForceToCenter(b2Vec2(fx, 0.0f), true);
		if (inp & 0x1) body->ApplyForceToCenter(b2Vec2(0.0f, 85.0f), true);

		// speed cap keeps the demo readable and prevents tunneling
		b2Vec2 v = body->GetLinearVelocity();
		float sq = v.x * v.x + v.y * v.y;
		if (sq > 400.0f)
		{
			float scale = 20.0f / b2Sqrt(sq);
			body->SetLinearVelocity(b2Vec2(v.x * scale, v.y * scale));
		}
	}

	g_world->Step(1.0f / 60.0f, 8, 3);
	g_tick++;
	write_state();
	return 0; // no events in this demo
}

WASM_EXPORT("input_ptr")
extern "C" uint8_t* input_ptr() { return g_inputs; }

WASM_EXPORT("events_ptr")
extern "C" const uint8_t* events_ptr() { return g_events; }

WASM_EXPORT("state_ptr")
extern "C" const uint8_t* state_ptr() { return g_state; }

WASM_EXPORT("state_len")
extern "C" uint32_t state_len() { return 8 + (uint32_t)g_num_bodies * 20; }
