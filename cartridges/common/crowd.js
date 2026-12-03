// The instanced character crowd — the COMMON capability behind SHIELDWALL's
// armies and PILLDRIVER's kilo-crowd. The mechanism is appropriated from
// mml-io/3d-web-experience (CharacterInstances + the skeleton feature of its
// vendored InstancedMesh2, both MIT — https://github.com/mml-io/3d-web-experience,
// https://github.com/agargaro/instanced-mesh):
//
//   - every character is ONE instance of ONE merged low-poly SkinnedMesh
//     (their instancing LoD model, 1.4k tris / 89 joints)
//   - all animation clips are appended onto a SINGLE timeline, with gap
//     keyframes so segments never bleed into each other
//   - one AnimationMixer is scrubbed to each instance's own time within its
//     segment, and the resulting bone matrices are written into that
//     instance's rows of a float DataTexture
//   - a patched vertex shader skins each instance from its own texture rows
//
// One draw call for the whole crowd; per-instance pose, phase, speed, height,
// and tint (instanceColor over per-vertex part luminance). Their frustum-
// culling hook becomes a plain distance throttle (these cameras see the whole
// field anyway) plus a hard per-frame budget.
//
// Asset URLs resolve against THIS module (import.meta.url), so any page depth
// works — including the pilldriver vanity host, where /common/ is an alias.

import * as THREE from "./three.module.js";
import { GLTFLoader } from "./GLTFLoader.js";
import { mergeGeometries } from "./BufferGeometryUtils.js";

export const STATE = { idle: 0, run: 1, air: 2 };

const asset = f => new URL(`assets/${f}`, import.meta.url).href;
const MODEL_URL = asset("low-poly-humanoid.glb");
const ANIM_URLS = [asset("anim_idle.glb"), asset("anim_run.glb"), asset("anim_air.glb")]; // indexed by STATE
const SEG_GAP = 1.0;     // seconds of hold keyframes between timeline segments
const NEAR = 25;         // closer than this: repose every frame
const MAX_FPS = 60, MIN_FPS = 30; // pose refresh vs camera distance
const FALLOFF = 0.5;     // fps lost per meter beyond NEAR
const POSE_BUDGET = 1200; // hard cap on mixer scrubs per frame (a safety, not a pace)

// keep only rotation tracks for bones the rig actually has (clips carry
// twist/corrective bones this model lacks, and position/scale tracks that
// fight the rest pose) — same filter the sumo avatars use
function cleanClip(boneNames, clip) {
  const c = clip.clone();
  c.tracks = c.tracks.filter(tr => {
    const [bone, prop] = tr.name.split(".");
    if (bone === "root" && prop === "position") return true;
    return boneNames.has(bone) && prop === "quaternion";
  });
  return c;
}

// their createSingleTimeline: append every clip onto one timeline with hold
// keyframes across the gaps, and hold-fill tracks a clip is missing so a
// scrub into any segment fully determines every bone
function mergeTimeline(clips) {
  const segs = [];
  let t = 0;
  for (const clip of clips) {
    segs.push({ start: t, end: t + clip.duration, dur: clip.duration });
    t += clip.duration + SEG_GAP;
  }
  const total = t - SEG_GAP;

  const names = new Map(); // track name -> valueSize
  for (const clip of clips)
    for (const tr of clip.tracks) names.set(tr.name, tr.getValueSize());

  const tracks = [];
  for (const [name, size] of names) {
    const times = [], values = [];
    const prop = name.split(".")[1];
    let hold = prop === "quaternion" ? [0, 0, 0, 1]
             : prop === "position" ? [0, 0, 0] : [1, 1, 1];
    const push = (time, v) => { times.push(time); values.push(...v); };
    for (let s = 0; s < clips.length; s++) {
      const seg = segs[s];
      const tr = clips[s].tracks.find(x => x.name === name);
      if (tr) {
        for (let i = 0; i < tr.times.length; i++) {
          times.push(tr.times[i] + seg.start);
          for (let j = 0; j < size; j++) values.push(tr.values[i * size + j]);
        }
        hold = Array.from(tr.values.slice(-size));
        if (tr.times[tr.times.length - 1] < seg.dur - 1e-5) push(seg.end, hold);
      } else {
        push(seg.start, hold);
        push(seg.end, hold);
      }
      if (seg.end < total - 1e-5) push(seg.end + SEG_GAP - 1e-4, hold);
    }
    const Type = prop === "quaternion" ? THREE.QuaternionKeyframeTrack : THREE.VectorKeyframeTrack;
    tracks.push(new Type(name, times, values));
  }
  return { clip: new THREE.AnimationClip("crowd-timeline", total, tracks), segs };
}

// their mergeSkinnedMeshes, with the material step swapped: part colors
// become per-vertex LUMINANCE so instanceColor (a team or slot tint) can
// color the whole character and the parts still read
function mergeParts(meshes) {
  const skeleton = meshes[0].skeleton;
  const geometries = meshes.map(m => {
    const g = m.geometry.clone();
    // remap skinIndex if this part's skin lists the shared joints differently
    if (m.skeleton !== skeleton) {
      const canon = new Map(skeleton.bones.map((b, i) => [b.name, i]));
      const remap = m.skeleton.bones.map(b => canon.get(b.name) ?? 0);
      const si = g.getAttribute("skinIndex");
      for (let i = 0; i < si.count * si.itemSize; i++) si.array[i] = remap[si.array[i]];
    }
    const col = m.material.color ?? new THREE.Color(1, 1, 1);
    const lum = 0.35 + 0.65 * Math.min(1, 0.2126 * col.r + 0.7152 * col.g + 0.0722 * col.b);
    const n = g.getAttribute("position").count;
    const c = new Float32Array(n * 3).fill(lum);
    g.setAttribute("color", new THREE.BufferAttribute(c, 3));
    return g;
  });
  const merged = mergeGeometries(geometries, false);
  if (!merged) throw new Error("crowd: failed to merge soldier parts");
  const mesh = new THREE.SkinnedMesh(merged, null);
  mesh.skeleton = skeleton;
  mesh.bind(skeleton, meshes[0].bindMatrix);
  return mesh;
}

/** Instanced skinned crowd. Loads async; drive it every frame regardless —
 *  `live` flips true once every active instance has a pose. */
export function createCrowd(scene, capacity) {
  const crowd = {
    ready: false, live: false,
    begin() {}, set() {}, hide() {}, setColor() {}, commit() {},
    poses: 0, // mixer scrubs last frame, for the perf-curious
  };

  const loader = new GLTFLoader();
  Promise.all([MODEL_URL, ...ANIM_URLS].map(u => loader.loadAsync(u))).then(([model, ...anims]) => {
    // ---- the shared skinned mesh: merge every body part into one geometry
    model.scene.updateMatrixWorld(true); // freeze static non-bone parents
    const parts = [];
    model.scene.traverse(o => { if (o.isSkinnedMesh) parts.push(o); });
    const skinned = mergeParts(parts);
    const skeleton = skinned.skeleton;
    const bones = skeleton.bones;
    const nBones = bones.length;

    // feet-anchored uniform scale to soldier height (set per set() call)
    const box = new THREE.Box3().setFromObject(model.scene);
    const modelH = box.max.y - box.min.y;
    const yOff = -box.min.y;

    // pose in model space: bone matrixWorlds hang off static identity roots,
    // recomputed by hand parent-before-child (their setBonesAt)
    for (const b of bones) { b.matrixAutoUpdate = false; b.matrixWorldAutoUpdate = false; }
    const order = [];
    { const seen = new Set();
      const visit = b => {
        if (seen.has(b)) return;
        if (b.parent && b.parent.isBone) visit(b.parent);
        seen.add(b); order.push(b);
      };
      bones.forEach(visit); }

    // ---- the single timeline
    const boneNames = new Set(bones.map(b => b.name));
    const { clip, segs } = mergeTimeline(anims.map(a => cleanClip(boneNames, a.animations[0])));
    const mixer = new THREE.AnimationMixer(skinned);
    mixer.clipAction(clip).play();
    mixer.setTime(0);

    // ---- the bone texture: nBones mat4s per instance, one row per instance
    const texW = 4 * nBones;
    const texData = new Float32Array(capacity * nBones * 16);
    const boneTex = new THREE.DataTexture(texData, texW, capacity, THREE.RGBAFormat, THREE.FloatType);
    boneTex.magFilter = boneTex.minFilter = THREE.NearestFilter;
    boneTex.generateMipmaps = false;

    // ---- the material: standard shading, but skinning reads THIS instance's
    // rows of the bone texture (their instanced_skinning chunk, scoped to one
    // material via onBeforeCompile instead of patching global ShaderChunk)
    const material = new THREE.MeshStandardMaterial({ roughness: 0.75, metalness: 0.05, vertexColors: true });
    const bindMatrix = skinned.bindMatrix.clone();
    const bindMatrixInverse = bindMatrix.clone().invert();
    material.onBeforeCompile = shader => {
      shader.uniforms.crowdBoneTexture = { value: boneTex };
      shader.uniforms.crowdBind = { value: bindMatrix };
      shader.uniforms.crowdBindInverse = { value: bindMatrixInverse };
      shader.uniforms.bonesPerInstance = { value: nBones };
      shader.vertexShader = shader.vertexShader
        .replace("#include <common>", /* glsl */`
          attribute vec4 skinIndex;
          attribute vec4 skinWeight;
          uniform highp sampler2D crowdBoneTexture;
          uniform mat4 crowdBind;
          uniform mat4 crowdBindInverse;
          uniform int bonesPerInstance;
          mat4 getCrowdBoneMatrix( const in float i ) {
            int size = textureSize( crowdBoneTexture, 0 ).x;
            int j = ( bonesPerInstance * gl_InstanceID + int( i ) ) * 4;
            int x = j % size;
            int y = j / size;
            return mat4( texelFetch( crowdBoneTexture, ivec2( x, y ), 0 ),
                         texelFetch( crowdBoneTexture, ivec2( x + 1, y ), 0 ),
                         texelFetch( crowdBoneTexture, ivec2( x + 2, y ), 0 ),
                         texelFetch( crowdBoneTexture, ivec2( x + 3, y ), 0 ) );
          }
          #include <common>`)
        .replace("#include <skinbase_vertex>", /* glsl */`
          mat4 boneMatX = getCrowdBoneMatrix( skinIndex.x );
          mat4 boneMatY = getCrowdBoneMatrix( skinIndex.y );
          mat4 boneMatZ = getCrowdBoneMatrix( skinIndex.z );
          mat4 boneMatW = getCrowdBoneMatrix( skinIndex.w );`)
        .replace("#include <skinnormal_vertex>", /* glsl */`
          mat4 crowdSkinMatrix = skinWeight.x * boneMatX + skinWeight.y * boneMatY
                               + skinWeight.z * boneMatZ + skinWeight.w * boneMatW;
          crowdSkinMatrix = crowdBindInverse * crowdSkinMatrix * crowdBind;
          objectNormal = vec4( crowdSkinMatrix * vec4( objectNormal, 0.0 ) ).xyz;`)
        .replace("#include <skinning_vertex>", /* glsl */`
          vec4 crowdSkinVertex = crowdBind * vec4( transformed, 1.0 );
          vec4 crowdSkinned = boneMatX * crowdSkinVertex * skinWeight.x
                            + boneMatY * crowdSkinVertex * skinWeight.y
                            + boneMatZ * crowdSkinVertex * skinWeight.z
                            + boneMatW * crowdSkinVertex * skinWeight.w;
          transformed = ( crowdBindInverse * crowdSkinned ).xyz;`);
    };

    const mesh = new THREE.InstancedMesh(skinned.geometry, material, capacity);
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.setColorAt(0, new THREE.Color(1, 1, 1)); // allocate instanceColor
    mesh.frustumCulled = false; // instances move; geometry bounds are a lie
    mesh.count = capacity;
    mesh.visible = false;
    scene.add(mesh);
    const matArr = mesh.instanceMatrix.array;
    for (let i = 0; i < capacity; i++) matArr[i * 16 + 15] = 1; // w, scale stays 0 until set()

    // ---- per-instance animation state
    const active = new Uint8Array(capacity);
    const posed = new Uint8Array(capacity);
    const state = new Uint8Array(capacity);
    const animTime = new Float32Array(capacity);
    const acc = new Float32Array(capacity);   // wall time since last repose
    const speed = new Float32Array(capacity); // anim rate (run cadence)
    const offset = new Float32Array(capacity);
    const posX = new Float32Array(capacity), posZ = new Float32Array(capacity);
    for (let i = 0; i < capacity; i++) {
      const k = (Math.imul(i + 11, 2654435761) >>> 20) / 4096;
      offset[i] = k * 0.9; // desync the ranks — their Math.random()*0.5, but stable
      speed[i] = 1;
    }

    let dt = 0, scan = 0;
    const camPos = new THREE.Vector3();

    // scrub the mixer to this instance's time and write its texture rows
    // (their setBonesAt + multiplyBoneMatricesAt, inlined)
    function pose(i) {
      const seg = segs[state[i]];
      animTime[i] = (animTime[i] + acc[i] * speed[i]) % seg.dur;
      acc[i] = 0;
      mixer.setTime(seg.start + (animTime[i] + offset[i]) % seg.dur);
      for (const bone of order) {
        bone.updateMatrix();
        bone.matrixWorld.multiplyMatrices(bone.parent.matrixWorld, bone.matrix);
      }
      const inv = skeleton.boneInverses;
      for (let b = 0; b < nBones; b++) {
        const ae = bones[b].matrixWorld.elements;
        const be = inv[b].elements;
        const o = (i * nBones + b) * 16;
        for (let c = 0; c < 4; c++) { // column of the product
          const b0 = be[c * 4], b1 = be[c * 4 + 1], b2 = be[c * 4 + 2], b3 = be[c * 4 + 3];
          texData[o + c * 4]     = ae[0] * b0 + ae[4] * b1 + ae[8] * b2 + ae[12] * b3;
          texData[o + c * 4 + 1] = ae[1] * b0 + ae[5] * b1 + ae[9] * b2 + ae[13] * b3;
          texData[o + c * 4 + 2] = ae[2] * b0 + ae[6] * b1 + ae[10] * b2 + ae[14] * b3;
          texData[o + c * 4 + 3] = ae[3] * b0 + ae[7] * b1 + ae[11] * b2 + ae[15] * b3;
        }
      }
      posed[i] = 1;
    }

    crowd.begin = (frameDt, cameraPosition) => {
      dt = frameDt;
      camPos.copy(cameraPosition);
    };

    /** feetY: soldier's sole height (body center y - hy). */
    crowd.set = (i, x, feetY, z, yaw, st, animSpeed, height) => {
      if (state[i] !== st) { state[i] = st; animTime[i] = 0; }
      active[i] = 1;
      speed[i] = animSpeed;
      posX[i] = x; posZ[i] = z;
      const s = height / modelH;
      const c = Math.cos(yaw) * s, n = Math.sin(yaw) * s;
      const e = matArr, o = i * 16;
      e[o] = c;      e[o + 1] = 0; e[o + 2] = -n;
      e[o + 4] = 0;  e[o + 5] = s; e[o + 6] = 0;
      e[o + 8] = n;  e[o + 9] = 0; e[o + 10] = c;
      e[o + 12] = x; e[o + 13] = feetY + yOff * s; e[o + 14] = z;
    };

    crowd.hide = i => {
      active[i] = 0;
      const e = matArr, o = i * 16;
      e[o] = e[o + 5] = e[o + 10] = 0; e[o + 2] = e[o + 8] = 0;
    };

    crowd.setColor = (i, color) => {
      mesh.setColorAt(i, color);
      mesh.instanceColor.needsUpdate = true;
    };

    crowd.commit = () => {
      let budget = POSE_BUDGET, waiting = 0, posesThisFrame = 0;
      const n = capacity;
      for (let k = 0; k < n; k++) {
        const i = (scan + k) % n;
        if (!active[i]) continue;
        acc[i] += dt;
        if (budget === 0) { if (!posed[i]) waiting++; continue; }
        const dx = posX[i] - camPos.x, dz = posZ[i] - camPos.z;
        const dist = Math.sqrt(dx * dx + dz * dz);
        const fps = Math.min(MAX_FPS, Math.max(MIN_FPS, 60 - (dist - NEAR) * FALLOFF));
        // half-frame tolerance: without it a 60fps-rated instance misses its
        // 16.67ms deadline by the vsync jitter and halves its refresh
        if (!posed[i] || dist < NEAR || acc[i] + dt * 0.5 >= 1 / fps) {
          pose(i);
          budget--; posesThisFrame++;
        }
      }
      scan = (scan + POSE_BUDGET) % n;
      crowd.poses = posesThisFrame;
      if (posesThisFrame > 0) boneTex.needsUpdate = true;
      mesh.instanceMatrix.needsUpdate = true;
      if (!crowd.live && waiting === 0) { crowd.live = true; mesh.visible = true; }
    };

    crowd.ready = true;
  }).catch(e => console.warn("crowd: falling back to capsules —", e));

  return crowd;
}

/** The per-instance animation brain both games used to duplicate: velocity
 *  from position deltas picks idle / run / air with hysteresis, yaw chases a
 *  target (the sim's facing if given, else the movement heading), run cadence
 *  follows speed. Call move()/hide() per body between begin() and commit().
 *  Model yaw convention: forward is +z (atan2(x, z)). */
export function createCrowdDriver(crowd, capacity) {
  const px = new Float32Array(capacity), py = new Float32Array(capacity), pz = new Float32Array(capacity);
  const vx = new Float32Array(capacity), vy = new Float32Array(capacity), vz = new Float32Array(capacity);
  const yaw = new Float32Array(capacity);
  const air = new Uint8Array(capacity), st = new Uint8Array(capacity), hasPrev = new Uint8Array(capacity);
  let dt = 0;

  return {
    begin(frameDt, cameraPosition) {
      dt = frameDt;
      crowd.begin(frameDt, cameraPosition);
    },

    /** Drive instance i from a body center (x,y,z) + half-height hy.
     *  yawTarget (model yaw, radians) is optional — omit to face movement. */
    move(i, x, y, z, hy, yawTarget) {
      if (hasPrev[i] && dt > 0) {
        const dx = x - px[i], dy = y - py[i], dz = z - pz[i];
        // a >45 m/s jump in one frame is a respawn/rollback — snap, don't slide
        if (Math.hypot(dx, dy, dz) / dt < 45) {
          const k = 1 - Math.exp(-dt / 0.06);
          vx[i] += (dx / dt - vx[i]) * k;
          vy[i] += (dy / dt - vy[i]) * k;
          vz[i] += (dz / dt - vz[i]) * k;
        } else { vx[i] = vy[i] = vz[i] = 0; air[i] = 0; }
      }
      px[i] = x; py[i] = y; pz[i] = z;

      const hspeed = Math.hypot(vx[i], vz[i]);
      air[i] = Math.abs(vy[i]) > 2.0 ? Math.min(air[i] + 1, 200) : 0;
      let s = st[i];
      if (air[i] >= 3) s = STATE.air;
      else if (s === STATE.air) { if (Math.abs(vy[i]) < 0.8) s = hspeed > 1.2 ? STATE.run : STATE.idle; }
      else if (s === STATE.run) { if (hspeed < 0.8) s = STATE.idle; }
      else if (hspeed > 1.5) s = STATE.run;
      st[i] = s;

      const target = yawTarget !== undefined ? yawTarget
                   : hspeed > 0.5 ? Math.atan2(vx[i], vz[i]) : yaw[i];
      if (!hasPrev[i]) yaw[i] = target;
      let d = target - yaw[i];
      d -= Math.round(d / (2 * Math.PI)) * 2 * Math.PI; // shortest arc
      yaw[i] += d * Math.min(1, dt * 10);
      hasPrev[i] = 1;

      crowd.set(i, x, y - hy, z, yaw[i], s,
                s === STATE.run ? Math.min(1.5, Math.max(0.6, hspeed / 6)) : 1,
                2 * hy);
    },

    hide(i) {
      crowd.hide(i);
      hasPrev[i] = 0;
    },

    setColor(i, color) { crowd.setColor(i, color); },
    commit() { crowd.commit(); },
  };
}
