// Recast/Detour navigation for the sumo cartridge, exposed as a tiny C ABI.
//
// The whole pipeline runs INSIDE the deterministic sandbox: Recast bakes a
// tiled navmesh at init() (pure computation over the platform geometry —
// bit-identical on every replica, verified by the same cross-runtime hash
// gates as the physics), one Detour navmesh tile per 3m floor tile. The 400
// baked tile blobs are kept for the cartridge's lifetime, so the collapsing
// floor is mirrored in the navmesh by removeTile/addTile — no re-baking.
//
// NPCs query with findNearestPoly + findPath + findStraightPath and steer
// toward the first waypoint. Crates are deliberately NOT in the navmesh:
// they are pushable, and drones bulldoze like everyone else.

#include "DetourNavMesh.h"
#include "DetourNavMeshBuilder.h"
#include "DetourNavMeshQuery.h"
#include "Recast.h"
#include <math.h>
#include <string.h>

#ifndef NAV_GRID
#define NAV_GRID 40 // must match GRID in cartridge.c (override with -DNAV_GRID for scale builds)
#endif
#define NAV_TILE 3.0f
#define NAV_MIN ( -( NAV_GRID / 2 ) * NAV_TILE ) // -30
#define AGENT_RADIUS 0.42f
#define AGENT_HEIGHT 1.3f
#define AGENT_CLIMB 0.4f
#define CELL_SIZE 0.15f
#define CELL_HEIGHT 0.2f

static dtNavMesh* g_nav = nullptr;
static dtNavMeshQuery* g_query = nullptr;
static unsigned char* g_tile_blob[NAV_GRID * NAV_GRID];
static int g_tile_blob_size[NAV_GRID * NAV_GRID];
static dtTileRef g_tile_ref[NAV_GRID * NAV_GRID];

// obstacle boxes (the crate pyramids at their spawn layout): baked into the
// navmesh as blocking geometry so paths route AROUND piles instead of
// sending featherweight drones to bulldoze them. [x,y,z,h]*n (cubes).
static const float* g_boxes = nullptr;
static int g_nboxes = 0;

#define MAX_TILE_BOXES 1200
static float s_verts[( 4 + MAX_TILE_BOXES * 8 ) * 3];
static int s_tris[( 2 + MAX_TILE_BOXES * 12 ) * 3];
static unsigned char s_areas[2 + MAX_TILE_BOXES * 12];

// append a cube's 12 triangles as RC_NULL_AREA blockers
static void emit_box( float x, float y, float z, float h, int* nv, int* nt )
{
	const int v0 = *nv;
	const float xs[2] = { x - h, x + h }, ys[2] = { y - h, y + h }, zs[2] = { z - h, z + h };
	for ( int i = 0; i < 8; i++ )
	{
		s_verts[( v0 + i ) * 3] = xs[i & 1];
		s_verts[( v0 + i ) * 3 + 1] = ys[( i >> 1 ) & 1];
		s_verts[( v0 + i ) * 3 + 2] = zs[( i >> 2 ) & 1];
	}
	static const int F[12][3] = { { 0, 1, 3 }, { 0, 3, 2 }, { 4, 6, 7 }, { 4, 7, 5 }, { 0, 4, 5 }, { 0, 5, 1 },
								  { 2, 3, 7 }, { 2, 7, 6 }, { 0, 2, 6 }, { 0, 6, 4 }, { 1, 5, 7 }, { 1, 7, 3 } };
	for ( int f = 0; f < 12; f++ )
	{
		s_tris[( *nt ) * 3] = v0 + F[f][0];
		s_tris[( *nt ) * 3 + 1] = v0 + F[f][1];
		s_tris[( *nt ) * 3 + 2] = v0 + F[f][2];
		s_areas[*nt] = RC_NULL_AREA;
		( *nt )++;
	}
	*nv += 8;
}

// build one Recast->Detour tile covering floor tile (tx, tz)
static bool build_tile( int tx, int tz )
{
	// geometry: the platform top (walkable) plus every crate box whose
	// footprint touches this tile's bbox (blocking) — Recast rasterizes the
	// blockers and erosion carves drone-width lanes around the pyramids
	const float S = -NAV_MIN;
	int nv = 4, nt = 2;
	memcpy( s_verts, ( const float[] ){ -S, 0, -S, S, 0, -S, S, 0, S, -S, 0, S }, 4 * 3 * sizeof( float ) );
	s_tris[0] = 0; s_tris[1] = 2; s_tris[2] = 1;
	s_tris[3] = 0; s_tris[4] = 3; s_tris[5] = 2;
	s_areas[0] = RC_WALKABLE_AREA;
	s_areas[1] = RC_WALKABLE_AREA;

	const float pad = 1.5f; // include boxes just outside: their erosion halo matters
	const float tx0 = NAV_MIN + tx * NAV_TILE - pad, tx1 = NAV_MIN + ( tx + 1 ) * NAV_TILE + pad;
	const float tz0 = NAV_MIN + tz * NAV_TILE - pad, tz1 = NAV_MIN + ( tz + 1 ) * NAV_TILE + pad;
	for ( int b = 0; b < g_nboxes && nv + 8 <= 4 + MAX_TILE_BOXES * 8; b++ )
	{
		const float bx = g_boxes[b * 4], by = g_boxes[b * 4 + 1], bz = g_boxes[b * 4 + 2], bh = g_boxes[b * 4 + 3];
		if ( by > 2.0f )
			continue; // only ground-level crates block paths; upper layers sit on them
		if ( bx + bh < tx0 || bx - bh > tx1 || bz + bh < tz0 || bz - bh > tz1 )
			continue;
		emit_box( bx, by, bz, bh, &nv, &nt );
	}
	const float* verts = s_verts;
	const int* tris = s_tris;
	const int ntris = nt;

	rcConfig cfg;
	memset( &cfg, 0, sizeof( cfg ) );
	cfg.cs = CELL_SIZE;
	cfg.ch = CELL_HEIGHT;
	cfg.walkableSlopeAngle = 45.0f;
	cfg.walkableHeight = (int)ceilf( AGENT_HEIGHT / cfg.ch );
	cfg.walkableClimb = (int)floorf( AGENT_CLIMB / cfg.ch );
	cfg.walkableRadius = (int)ceilf( AGENT_RADIUS / cfg.cs );
	cfg.maxEdgeLen = (int)( 12.0f / cfg.cs );
	cfg.maxSimplificationError = 1.3f;
	cfg.minRegionArea = 8;
	cfg.mergeRegionArea = 20;
	cfg.maxVertsPerPoly = 6;
	cfg.tileSize = (int)( NAV_TILE / cfg.cs );
	cfg.borderSize = cfg.walkableRadius + 3;
	cfg.width = cfg.tileSize + cfg.borderSize * 2;
	cfg.height = cfg.tileSize + cfg.borderSize * 2;
	cfg.detailSampleDist = 6.0f * cfg.cs;
	cfg.detailSampleMaxError = 1.0f * cfg.ch;

	cfg.bmin[0] = NAV_MIN + tx * NAV_TILE - cfg.borderSize * cfg.cs;
	cfg.bmin[1] = -1.0f;
	cfg.bmin[2] = NAV_MIN + tz * NAV_TILE - cfg.borderSize * cfg.cs;
	cfg.bmax[0] = NAV_MIN + ( tx + 1 ) * NAV_TILE + cfg.borderSize * cfg.cs;
	cfg.bmax[1] = 2.0f;
	cfg.bmax[2] = NAV_MIN + ( tz + 1 ) * NAV_TILE + cfg.borderSize * cfg.cs;

	rcContext ctx( false );

	rcHeightfield* hf = rcAllocHeightfield();
	if ( !hf || !rcCreateHeightfield( &ctx, *hf, cfg.width, cfg.height, cfg.bmin, cfg.bmax, cfg.cs, cfg.ch ) )
		return false;

	if ( !rcRasterizeTriangles( &ctx, verts, nv, tris, s_areas, ntris, *hf, cfg.walkableClimb ) )
		return false;

	rcFilterLowHangingWalkableObstacles( &ctx, cfg.walkableClimb, *hf );
	rcFilterLedgeSpans( &ctx, cfg.walkableHeight, cfg.walkableClimb, *hf );
	rcFilterWalkableLowHeightSpans( &ctx, cfg.walkableHeight, *hf );

	rcCompactHeightfield* chf = rcAllocCompactHeightfield();
	if ( !chf || !rcBuildCompactHeightfield( &ctx, cfg.walkableHeight, cfg.walkableClimb, *hf, *chf ) )
		return false;
	rcFreeHeightField( hf );

	if ( !rcErodeWalkableArea( &ctx, cfg.walkableRadius, *chf ) )
		return false;
	// monotone regions: deterministic and fast, no distance field needed
	if ( !rcBuildRegionsMonotone( &ctx, *chf, cfg.borderSize, cfg.minRegionArea, cfg.mergeRegionArea ) )
		return false;

	rcContourSet* cset = rcAllocContourSet();
	if ( !cset || !rcBuildContours( &ctx, *chf, cfg.maxSimplificationError, cfg.maxEdgeLen, *cset ) )
		return false;

	rcPolyMesh* pmesh = rcAllocPolyMesh();
	if ( !pmesh || !rcBuildPolyMesh( &ctx, *cset, cfg.maxVertsPerPoly, *pmesh ) )
		return false;

	rcPolyMeshDetail* dmesh = rcAllocPolyMeshDetail();
	if ( !dmesh || !rcBuildPolyMeshDetail( &ctx, *pmesh, *chf, cfg.detailSampleDist, cfg.detailSampleMaxError, *dmesh ) )
		return false;

	rcFreeCompactHeightfield( chf );
	rcFreeContourSet( cset );

	if ( pmesh->npolys == 0 )
	{
		rcFreePolyMesh( pmesh );
		rcFreePolyMeshDetail( dmesh );
		g_tile_blob[tz * NAV_GRID + tx] = nullptr;
		return true; // an empty tile is legal (shouldn't happen on a full platform)
	}

	for ( int i = 0; i < pmesh->npolys; i++ )
		pmesh->flags[i] = 1; // one walkable flag for everything

	dtNavMeshCreateParams params;
	memset( &params, 0, sizeof( params ) );
	params.verts = pmesh->verts;
	params.vertCount = pmesh->nverts;
	params.polys = pmesh->polys;
	params.polyAreas = pmesh->areas;
	params.polyFlags = pmesh->flags;
	params.polyCount = pmesh->npolys;
	params.nvp = pmesh->nvp;
	params.detailMeshes = dmesh->meshes;
	params.detailVerts = dmesh->verts;
	params.detailVertsCount = dmesh->nverts;
	params.detailTris = dmesh->tris;
	params.detailTriCount = dmesh->ntris;
	params.walkableHeight = AGENT_HEIGHT;
	params.walkableRadius = AGENT_RADIUS;
	params.walkableClimb = AGENT_CLIMB;
	rcVcopy( params.bmin, pmesh->bmin );
	rcVcopy( params.bmax, pmesh->bmax );
	params.cs = cfg.cs;
	params.ch = cfg.ch;
	params.buildBvTree = true;
	params.tileX = tx;
	params.tileY = tz;
	params.tileLayer = 0;

	unsigned char* data = nullptr;
	int size = 0;
	if ( !dtCreateNavMeshData( &params, &data, &size ) )
		return false;

	rcFreePolyMesh( pmesh );
	rcFreePolyMeshDetail( dmesh );

	g_tile_blob[tz * NAV_GRID + tx] = data;
	g_tile_blob_size[tz * NAV_GRID + tx] = size;
	return true;
}

extern "C" {

// bake all tiles and stand the navmesh up (all tiles present). ~one-time
// cost at init(); returns 0 on success.
int nav_build( const float* boxes, int nboxes )
{
	g_boxes = boxes;
	g_nboxes = nboxes;
	if ( g_nav )
	{
		dtFreeNavMeshQuery( g_query );
		dtFreeNavMesh( g_nav ); // frees added tiles' refs, not our blobs
		for ( int i = 0; i < NAV_GRID * NAV_GRID; i++ )
			if ( g_tile_blob[i] )
			{
				dtFree( g_tile_blob[i] );
				g_tile_blob[i] = nullptr;
			}
	}

	g_nav = dtAllocNavMesh();
	dtNavMeshParams np;
	memset( &np, 0, sizeof( np ) );
	np.orig[0] = NAV_MIN;
	np.orig[1] = 0;
	np.orig[2] = NAV_MIN;
	np.tileWidth = NAV_TILE;
	np.tileHeight = NAV_TILE;
	np.maxTiles = 512; // >= NAV_GRID*NAV_GRID (400); dtNavMesh rounds to a power of two
	np.maxPolys = 256;
	if ( dtStatusFailed( g_nav->init( &np ) ) )
		return 1;

	for ( int tz = 0; tz < NAV_GRID; tz++ )
		for ( int tx = 0; tx < NAV_GRID; tx++ )
			if ( !build_tile( tx, tz ) )
				return 2;

	for ( int i = 0; i < NAV_GRID * NAV_GRID; i++ )
	{
		g_tile_ref[i] = 0;
		if ( g_tile_blob[i] &&
			 dtStatusFailed( g_nav->addTile( g_tile_blob[i], g_tile_blob_size[i], 0, 0, &g_tile_ref[i] ) ) )
			return 3;
	}

	g_query = dtAllocNavMeshQuery();
	if ( dtStatusFailed( g_query->init( g_nav, 2048 ) ) )
		return 4;
	return 0;
}

// mirror a floor tile into the navmesh: present=0 when it drops,
// present=1 when the round reset restores it
void nav_set_tile( int tx, int tz, int present )
{
	const int i = tz * NAV_GRID + tx;
	if ( !g_nav || !g_tile_blob[i] )
		return;
	if ( !present && g_tile_ref[i] )
	{
		g_nav->removeTile( g_tile_ref[i], nullptr, nullptr );
		g_tile_ref[i] = 0;
	}
	else if ( present && !g_tile_ref[i] )
	{
		g_nav->addTile( g_tile_blob[i], g_tile_blob_size[i], 0, 0, &g_tile_ref[i] );
	}
}

// steer from (x,z) toward (tx,tz): writes a unit direction for the next
// path waypoint. Returns 1 if a path exists, 0 otherwise.
int nav_dir( float x, float z, float tx, float tz, float* out_dx, float* out_dz )
{
	if ( !g_query )
		return 0;
	const dtQueryFilter filter; // defaults: include everything
	const float ext[3] = { 1.6f, 4.0f, 1.6f };
	const float sp[3] = { x, 0.5f, z };
	const float ep[3] = { tx, 0.5f, tz };

	dtPolyRef sref = 0, eref = 0;
	float snap[3], enap[3];
	g_query->findNearestPoly( sp, ext, &filter, &sref, snap );
	g_query->findNearestPoly( ep, ext, &filter, &eref, enap );
	if ( !sref || !eref )
		return 0;

	dtPolyRef path[128];
	int npath = 0;
	g_query->findPath( sref, eref, snap, enap, &filter, path, &npath, 128 );
	if ( npath == 0 )
		return 0;

	float straight[32 * 3];
	unsigned char sflags[32];
	dtPolyRef spolys[32];
	int nstraight = 0;
	g_query->findStraightPath( snap, enap, path, npath, straight, sflags, spolys, &nstraight, 32 );
	if ( nstraight == 0 )
		return 0;

	// first waypoint meaningfully ahead of us
	for ( int i = 0; i < nstraight; i++ )
	{
		const float dx = straight[i * 3] - x;
		const float dz = straight[i * 3 + 2] - z;
		const float d = sqrtf( dx * dx + dz * dz );
		if ( d > 0.35f )
		{
			*out_dx = dx / d;
			*out_dz = dz / d;
			return 1;
		}
	}
	// already on top of the last waypoint
	*out_dx = 0;
	*out_dz = 0;
	return 1;
}

} // extern "C"
