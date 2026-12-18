import * as THREE from 'three'
import type { Collider } from './types.js'
import { clamp, createGlowSprite, disposeObject, getGlowTexture, mulberry32 } from './utils.js'

/**
 * PortfolioCity — the Neon Archipelago.
 *
 * A floating-island world that replaces the old procedural city while keeping
 * its exact public interface (the file/class/constant names stay for
 * compatibility with main.ts; `PortfolioArchipelago` / `ARCHIPELAGO_DISTRICTS`
 * aliases are exported for new code).
 *
 * Layout: one central island plus five district islands at the historical
 * district coordinates. Every island is an organic disc (flat, drivable top
 * at y≈0) with a faceted rocky cone hanging underneath, light waterfalls
 * pouring off the rim, instanced giant crystals and glowing trees. Flat
 * light-bridges (deck surface at y≈0.07, because the car drives on a single
 * plane) link centre → each district and form a ring between the district
 * approaches; the "curve" of a bridge lives only in its side rails, hanging
 * pylons and edge crystals. No buildings, no window towers anywhere.
 *
 * Landmarks: small project signs floating at the diagonals (never over) the
 * four project stations, an automation glass dome + sweeping radar, a giant knowledge
 * tree for skills, a floating cinema screen with searchlights for video, and
 * an orbital ring around a levitating crystal for contact. Aurora bands,
 * stars, a ringed moon, a cloud sea far below, drones, sky-skiffs and
 * sky-whales / sail-boats fill the sky without ever blocking the driving
 * plane. Checkpoint markers (6) are flat ground rings with slim side pillars, and
 * boost pads are flat side-lane decals — nothing tall sits on a route.
 * Scatter decoration is rim-only: every crystal/tree/rock/shroom centre is
 * ≥12 units from a bridge centreline and ≥18.5 from a project station
 * (checked by scripts/verify-clearance.mjs against `decorationPositions`).
 *
 * Performance: static geometry is merged into four vertex-coloured batches
 * (rock / deck / additive glow / solid glow); everything repetitive is
 * instanced (crystals, trees, rocks, glow-shrooms, clouds, bridge shards).
 * No dynamic lights are added — glow is emissive/additive fakery. Measured
 * draw calls for the whole archipelago: ≈182 (low) / 196 (medium) / 203
 * (high), shadow pass excluded; ≈85k–122k triangles.
 *
 * Yaw convention (boost pads): forward = (sin yaw, cos yaw), matching the
 * car's `angle`, so gameplay code can steer/boost along `yaw` directly.
 *
 * Integration note: the island undersides, waterfalls and cloud sea live at
 * y < 0. If the host scene still renders a solid ground plane at y≈0 (the
 * old synthwave ground), it will occlude them — remove/lower that plane to
 * see the archipelago float.
 */

export type CityQuality = 'low' | 'medium' | 'high'

export interface CityDistrict {
  id: 'automation' | 'projects' | 'skills' | 'video' | 'contact'
  x: number
  z: number
  color: number
  labelKey: string
}

/** Unchanged from the city era: same ids, coordinates, colours, label keys. */
export const CITY_DISTRICTS: readonly CityDistrict[] = [
  { id: 'automation', x: -130, z: -110, color: 0xa78bfa, labelKey: 'district_automation' },
  { id: 'projects', x: 120, z: -72, color: 0x22d3ee, labelKey: 'district_projects' },
  { id: 'skills', x: -130, z: 130, color: 0x60a5fa, labelKey: 'district_skills' },
  { id: 'video', x: 130, z: 140, color: 0xf472b6, labelKey: 'district_video' },
  { id: 'contact', x: 0, z: 280, color: 0x34d399, labelKey: 'district_contact' }
]

export interface CityCheckpoint {
  x: number
  z: number
  radius: number
  districtId: CityDistrict['id']
}

export interface CityBoostPad {
  x: number
  z: number
  radius: number
  yaw: number
}

export interface CityOptions {
  quality?: CityQuality
  labelFor: (key: string) => string
}

// ── Archipelago aliases (new code may use these names) ───────
export type ArchipelagoQuality = CityQuality
export type ArchipelagoDistrict = CityDistrict
export type ArchipelagoCheckpoint = CityCheckpoint
export type ArchipelagoBoostPad = CityBoostPad
export type ArchipelagoOptions = CityOptions
export const ARCHIPELAGO_DISTRICTS = CITY_DISTRICTS

// ─────────────────────────────────────────────────────────────
// Layout geometry (shared by bridges, placement rejection, pads…)
// ─────────────────────────────────────────────────────────────

interface Vec2 { x: number; z: number }

const BRIDGE_WIDTH = 13
const BRIDGE_HALF = BRIDGE_WIDTH / 2
/** Project stations that must stay clear (mirrors portfolio-space.ts). */
const PROJECT_STATIONS: readonly Vec2[] = [
  { x: 94, z: -72 }, { x: 146, z: -72 }, { x: 120, z: -46 }, { x: 120, z: -98 }
]
const STATION_COLORS = [0x22d3ee, 0xa78bfa, 0x60a5fa, 0x34d399]
/** Geographic order around the ring bridges (contact south, skills SW). */
const LOOP_ORDER: readonly CityDistrict['id'][] = ['automation', 'projects', 'video', 'contact', 'skills']

const districtById = (id: CityDistrict['id']): CityDistrict =>
  CITY_DISTRICTS.find(d => d.id === id)!

/** Unit vector from the world centre toward a district. */
function outward(d: CityDistrict): Vec2 {
  const len = Math.hypot(d.x, d.z) || 1
  return { x: d.x / len, z: d.z / len }
}

/**
 * Where the bridge network meets a district: short of the centre so the
 * plaza, zone marker and (for projects) the station field stay uncovered.
 * Projects stops further out because its stations sit 26 units from centre.
 */
function approachPoint(d: CityDistrict): Vec2 {
  const dir = outward(d)
  const stop = d.id === 'projects' ? 52 : 30
  return { x: d.x - dir.x * stop, z: d.z - dir.z * stop }
}

interface BridgeSegment {
  a: Vec2
  b: Vec2
  color: number
  length: number
  dir: Vec2
}

function makeSegment(a: Vec2, b: Vec2, color: number): BridgeSegment {
  const dx = b.x - a.x
  const dz = b.z - a.z
  const length = Math.hypot(dx, dz) || 1
  return { a, b, color, length, dir: { x: dx / length, z: dz / length } }
}

/** Five spokes (centre → approach) + the pentagonal ring (approach → approach). */
function buildBridgeNetwork(): { spokes: BridgeSegment[]; loop: BridgeSegment[]; all: BridgeSegment[] } {
  const spokes = CITY_DISTRICTS.map(d => {
    const dir = outward(d)
    return makeSegment({ x: dir.x * 20, z: dir.z * 20 }, approachPoint(d), d.color)
  })
  const loop = LOOP_ORDER.map((id, i) => {
    const next = LOOP_ORDER[(i + 1) % LOOP_ORDER.length]
    return makeSegment(approachPoint(districtById(id)), approachPoint(districtById(next)), districtById(next).color)
  })
  return { spokes, loop, all: [...spokes, ...loop] }
}

const BRIDGES = buildBridgeNetwork()

/** Bridge centreline segments (spokes + ring), exported for clearance checks. */
export const BRIDGE_SEGMENTS: readonly { a: Vec2; b: Vec2 }[] =
  BRIDGES.all.map(s => ({ a: s.a, b: s.b }))

/** Project station centres, exported for clearance checks. */
export const PROJECT_STATION_POSITIONS: readonly Vec2[] = PROJECT_STATIONS

/** One placed decoration footprint, recorded for clearance verification. */
export interface DecorationPosition {
  kind: 'crystal' | 'tree' | 'rock' | 'shroom' | 'centre-stone'
    | 'arch-pillar' | 'checkpoint-pillar' | 'hologram-pedestal'
  x: number
  z: number
  /** Approximate footprint radius of the visual. */
  radius: number
}

function distanceToSegment(px: number, pz: number, s: BridgeSegment): number {
  const t = clamp(((px - s.a.x) * s.dir.x + (pz - s.a.z) * s.dir.z) / s.length, 0, 1)
  const cx = s.a.x + s.dir.x * s.length * t
  const cz = s.a.z + s.dir.z * s.length * t
  return Math.hypot(px - cx, pz - cz)
}

const distanceToBridges = (x: number, z: number): number =>
  Math.min(...BRIDGES.all.map(s => distanceToSegment(x, z, s)))

/** Race route: start arch over the spawn, then each district, contact = finish. */
const CHECKPOINTS: readonly CityCheckpoint[] = [
  // Start gate at the centre; districtId names the first leg's destination.
  { x: 0, z: 0, radius: 14, districtId: 'automation' },
  { x: -130, z: -110, radius: 16, districtId: 'automation' },
  { x: 120, z: -72, radius: 22, districtId: 'projects' },
  { x: -130, z: 130, radius: 16, districtId: 'skills' },
  { x: 130, z: 140, radius: 16, districtId: 'video' },
  { x: 0, z: 280, radius: 18, districtId: 'contact' }
]

function buildBoostPads(): CityBoostPad[] {
  const pads: CityBoostPad[] = []
  // Flat pads sit in a side lane (centre 4.2 off the centreline, decal
  // 3.4 wide → spans 2.5…5.9, inside the 6.5 deck half-width), never in
  // the middle of the bridge and never raised like an obstacle.
  const onSegment = (s: BridgeSegment, t: number): CityBoostPad => ({
    x: s.a.x + (s.b.x - s.a.x) * t + s.dir.z * 4.2,
    z: s.a.z + (s.b.z - s.a.z) * t - s.dir.x * 4.2,
    radius: 4,
    yaw: Math.atan2(s.dir.x, s.dir.z)
  })
  // One pad outbound on every spoke; the long contact spoke gets a second.
  BRIDGES.spokes.forEach((s, i) => {
    pads.push(onSegment(s, 0.45))
    if (CITY_DISTRICTS[i].id === 'contact') pads.push(onSegment(s, 0.75))
  })
  // One pad mid-way along every ring leg, pointing along the ring.
  for (const s of BRIDGES.loop) pads.push(onSegment(s, 0.5))
  return pads
}

const BOOST_PADS: readonly CityBoostPad[] = buildBoostPads()

// ─────────────────────────────────────────────────────────────
// Islands
// ─────────────────────────────────────────────────────────────

interface Island {
  x: number
  z: number
  /** Nominal top radius; the rim undulates ±8% around it. */
  radius: number
  color: number
  /** Depth of the rocky cone underneath. */
  depth: number
  seed: number
  districtId: CityDistrict['id'] | 'centre'
}

const CENTRE_ISLAND: Island = {
  x: 0, z: 0, radius: 44, color: 0x5268ff, depth: 46, seed: 11, districtId: 'centre'
}

const DISTRICT_ISLAND_RADII: Record<CityDistrict['id'], number> = {
  automation: 44, projects: 56, skills: 44, video: 44, contact: 46
}

const ISLANDS: readonly Island[] = [
  CENTRE_ISLAND,
  ...CITY_DISTRICTS.map((d, i): Island => ({
    x: d.x,
    z: d.z,
    radius: DISTRICT_ISLAND_RADII[d.id],
    color: d.color,
    depth: 38 + (i % 3) * 5,
    seed: 101 + i * 37,
    districtId: d.id
  }))
]

const islandOf = (id: CityDistrict['id']): Island =>
  ISLANDS.find(island => island.districtId === id)!

/** Organic rim undulation: deterministic per island + angle. */
function rimFactor(island: Island, angle: number): number {
  const s = island.seed
  return 1
    + Math.sin(angle * 3 + s) * 0.045
    + Math.sin(angle * 5 + s * 1.7) * 0.03
    + Math.sin(angle * 8 + s * 0.6) * 0.018
}

// ─────────────────────────────────────────────────────────────
// Mini-game data (drift arena + crystal hunt)
// ─────────────────────────────────────────────────────────────

export interface DriftArena { x: number; z: number; radius: number }

/**
 * Open drift circle on the central island, east of the hub between the
 * projects and video spokes. Clear of the hub platform (r≈16), every bridge
 * deck, the start checkpoint (r=14 at origin) and boost pads.
 */
export const DRIFT_ARENA: DriftArena = { x: 27, z: 4.5, radius: 9.5 }

export interface CrystalHuntSpot { x: number; z: number; color: number }

/** Point at `dist` from a district centre, rotated `offset` rad from outward. */
function districtPolar(id: CityDistrict['id'], dist: number, offset: number): Vec2 {
  const d = districtById(id)
  const base = Math.atan2(d.z, d.x) + offset
  return { x: d.x + Math.cos(base) * dist, z: d.z + Math.sin(base) * dist }
}

/** Point along a bridge segment, offset sideways from the deck centreline. */
function bridgePoint(s: BridgeSegment, t: number, side: number): Vec2 {
  return {
    x: s.a.x + (s.b.x - s.a.x) * t + s.dir.z * side,
    z: s.a.z + (s.b.z - s.a.z) * t - s.dir.x * side
  }
}

function buildCrystalHuntSpots(): CrystalHuntSpot[] {
  const spots: CrystalHuntSpot[] = []
  // One on each district island rim, on the side away from its landmark.
  const islandSpots: Array<[CityDistrict['id'], number, number]> = [
    ['automation', 34, 0.9],
    ['projects', 47, 0.42],
    ['skills', 34, -0.95],
    ['video', 34, 0.95],
    ['contact', 36, -0.95]
  ]
  for (const [id, dist, offset] of islandSpots) {
    const p = districtPolar(id, dist, offset)
    spots.push({ x: p.x, z: p.z, color: districtById(id).color })
  }
  // One on the central island's west rim, between automation/skills spokes.
  spots.push({ x: -34, z: 0, color: 0x7dd3fc })
  // Six on bridge decks, at the edge (offset 5.1 < deck half-width 6.5),
  // at t values that keep them clear of the boost pads (spokes .45/.75,
  // ring .5).
  const spoke = (id: CityDistrict['id']): BridgeSegment =>
    BRIDGES.spokes[CITY_DISTRICTS.findIndex(d => d.id === id)]
  const loopLeg = (from: CityDistrict['id']): BridgeSegment =>
    BRIDGES.loop[LOOP_ORDER.indexOf(from)]
  const bridgeSpots: Array<[BridgeSegment, number, number]> = [
    [spoke('projects'), 0.62, 5.1],
    [spoke('skills'), 0.35, -5.1],
    [spoke('contact'), 0.6, 5.1],
    [loopLeg('automation'), 0.32, 5.1],
    [loopLeg('video'), 0.68, -5.1],
    [loopLeg('skills'), 0.4, 5.1]
  ]
  for (const [segment, t, side] of bridgeSpots) {
    const p = bridgePoint(segment, t, side)
    spots.push({ x: p.x, z: p.z, color: segment.color })
  }
  return spots
}

/**
 * Twelve collectable crystals: 5 district-island rims + 1 centre rim +
 * 6 bridge decks. Index-stable; pair with `setCrystalCollected(index, …)`
 * and `crystalMeshes[index]`. Collection radius is the game's choice
 * (≈4 units reads well at driving speed); the crystals themselves have no
 * colliders, so the car can always reach them.
 */
export const CRYSTAL_HUNT_SPOTS: readonly CrystalHuntSpot[] = buildCrystalHuntSpots()

// ─────────────────────────────────────────────────────────────
// Quality scaling
// ─────────────────────────────────────────────────────────────

interface QualityCounts {
  crystalClusters: number
  giantCrystals: number
  trees: number
  rocks: number
  shrooms: number
  islets: number
  stars: number
  clouds: number
  dust: number
  drones: number
  skiffs: number
  skyFauna: number
  auroraBands: number
  waterfallsPerIsland: number
}

const QUALITY_COUNTS: Record<CityQuality, QualityCounts> = {
  low: {
    crystalClusters: 14, giantCrystals: 3, trees: 24, rocks: 18, shrooms: 28,
    islets: 10, stars: 800, clouds: 46, dust: 140, drones: 3, skiffs: 2,
    skyFauna: 2, auroraBands: 2, waterfallsPerIsland: 1
  },
  medium: {
    crystalClusters: 20, giantCrystals: 4, trees: 36, rocks: 28, shrooms: 44,
    islets: 16, stars: 1300, clouds: 72, dust: 260, drones: 5, skiffs: 4,
    skyFauna: 3, auroraBands: 3, waterfallsPerIsland: 2
  },
  high: {
    crystalClusters: 26, giantCrystals: 5, trees: 48, rocks: 36, shrooms: 60,
    islets: 24, stars: 2000, clouds: 100, dust: 420, drones: 5, skiffs: 5,
    skyFauna: 4, auroraBands: 4, waterfallsPerIsland: 2
  }
}

// ─────────────────────────────────────────────────────────────
// Canvas textures (all procedural, shared where possible)
// ─────────────────────────────────────────────────────────────

const hex = (color: number): string => `#${color.toString(16).padStart(6, '0')}`

function makeCanvas(width: number, height: number): [HTMLCanvasElement, CanvasRenderingContext2D] {
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  return [canvas, canvas.getContext('2d')!]
}

function toTexture(canvas: HTMLCanvasElement): THREE.CanvasTexture {
  const texture = new THREE.CanvasTexture(canvas)
  texture.colorSpace = THREE.SRGBColorSpace
  texture.anisotropy = 4
  return texture
}

/** Chevron arrows for boost pads, pointing up (+V) in texture space. */
function makeChevronTexture(): THREE.CanvasTexture {
  const [canvas, ctx] = makeCanvas(256, 256)
  ctx.clearRect(0, 0, 256, 256)
  ctx.strokeStyle = '#ffffff'
  ctx.lineWidth = 26
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  ctx.shadowColor = 'rgba(255,255,255,0.9)'
  ctx.shadowBlur = 16
  for (let i = 0; i < 3; i++) {
    const y = 196 - i * 72
    ctx.beginPath()
    ctx.moveTo(38, y)
    ctx.lineTo(128, y - 52)
    ctx.lineTo(218, y)
    ctx.stroke()
  }
  const texture = toTexture(canvas)
  texture.wrapT = THREE.RepeatWrapping
  return texture
}

/** Video-island cinema screen: gradient, scanlines, play button, timeline. */
function makeScreenTexture(): THREE.CanvasTexture {
  const [canvas, ctx] = makeCanvas(512, 288)
  const grad = ctx.createLinearGradient(0, 0, 512, 288)
  grad.addColorStop(0, '#3b0764')
  grad.addColorStop(0.55, '#831843')
  grad.addColorStop(1, '#0e7490')
  ctx.fillStyle = grad
  ctx.fillRect(0, 0, 512, 288)
  ctx.fillStyle = 'rgba(255,255,255,0.10)'
  for (let y = 0; y < 288; y += 6) ctx.fillRect(0, y, 512, 2)
  ctx.beginPath()
  ctx.arc(256, 132, 52, 0, Math.PI * 2)
  ctx.fillStyle = 'rgba(8,12,30,0.55)'
  ctx.fill()
  ctx.lineWidth = 5
  ctx.strokeStyle = '#f9a8d4'
  ctx.stroke()
  ctx.beginPath()
  ctx.moveTo(240, 104)
  ctx.lineTo(240, 160)
  ctx.lineTo(288, 132)
  ctx.closePath()
  ctx.fillStyle = '#ffffff'
  ctx.fill()
  ctx.fillStyle = 'rgba(255,255,255,0.35)'
  ctx.fillRect(36, 238, 440, 8)
  ctx.fillStyle = '#f472b6'
  ctx.fillRect(36, 238, 176, 8)
  ctx.beginPath()
  ctx.arc(212, 242, 10, 0, Math.PI * 2)
  ctx.fillStyle = '#ffffff'
  ctx.fill()
  for (let i = 0; i < 12; i++) {
    ctx.fillStyle = 'rgba(255,255,255,0.75)'
    ctx.fillRect(36 + i * 38, 262, 20, 6)
  }
  return toTexture(canvas)
}

/** Small cratered moon texture. */
function makeMoonTexture(rng: () => number): THREE.CanvasTexture {
  const [canvas, ctx] = makeCanvas(256, 256)
  const grad = ctx.createRadialGradient(96, 88, 20, 128, 128, 150)
  grad.addColorStop(0, '#f4f6ff')
  grad.addColorStop(0.7, '#c3cbe8')
  grad.addColorStop(1, '#8b96bd')
  ctx.fillStyle = grad
  ctx.fillRect(0, 0, 256, 256)
  for (let i = 0; i < 46; i++) {
    const r = 4 + rng() * 20
    ctx.beginPath()
    ctx.arc(rng() * 256, rng() * 256, r, 0, Math.PI * 2)
    ctx.fillStyle = `rgba(90,102,140,${0.10 + rng() * 0.20})`
    ctx.fill()
  }
  return toTexture(canvas)
}

/** Chequered finish banner. */
function makeCheckerTexture(): THREE.CanvasTexture {
  const [canvas, ctx] = makeCanvas(256, 32)
  for (let r = 0; r < 2; r++) {
    for (let c = 0; c < 16; c++) {
      ctx.fillStyle = (r + c) % 2 === 0 ? '#f8fafc' : '#0b1020'
      ctx.fillRect(c * 16, r * 16, 16, 16)
    }
  }
  return toTexture(canvas)
}

/**
 * Vertical light streaks for the waterfalls. White on transparent; the mesh
 * vertex colour supplies the district tint. Tiles vertically so the texture
 * offset can stream downward forever.
 */
function makeWaterfallTexture(rng: () => number): THREE.CanvasTexture {
  const [canvas, ctx] = makeCanvas(128, 256)
  ctx.clearRect(0, 0, 128, 256)
  for (let i = 0; i < 46; i++) {
    const x = rng() * 128
    const w = 1 + rng() * 3.2
    const len = 60 + rng() * 190
    const y = rng() * 256
    const grad = ctx.createLinearGradient(0, y, 0, y + len)
    grad.addColorStop(0, 'rgba(255,255,255,0)')
    grad.addColorStop(0.25, `rgba(255,255,255,${0.35 + rng() * 0.5})`)
    grad.addColorStop(1, 'rgba(255,255,255,0)')
    ctx.fillStyle = grad
    // Draw twice (y and y-256) so the vertical tiling is seamless.
    ctx.fillRect(x, y, w, len)
    ctx.fillRect(x, y - 256, w, len)
  }
  // Soft side fade so the sheet edges dissolve.
  const fade = ctx.createLinearGradient(0, 0, 128, 0)
  fade.addColorStop(0, 'rgba(0,0,0,1)')
  fade.addColorStop(0.22, 'rgba(0,0,0,0)')
  fade.addColorStop(0.78, 'rgba(0,0,0,0)')
  fade.addColorStop(1, 'rgba(0,0,0,1)')
  ctx.globalCompositeOperation = 'destination-out'
  ctx.fillStyle = fade
  ctx.fillRect(0, 0, 128, 256)
  ctx.globalCompositeOperation = 'source-over'
  const texture = toTexture(canvas)
  texture.wrapS = texture.wrapT = THREE.RepeatWrapping
  return texture
}

/**
 * Aurora curtain: vertical gradient (bright lower edge dissolving upward)
 * with soft vertical rays. White; material colour tints each band.
 */
function makeAuroraTexture(rng: () => number): THREE.CanvasTexture {
  const [canvas, ctx] = makeCanvas(512, 256)
  ctx.clearRect(0, 0, 512, 256)
  const grad = ctx.createLinearGradient(0, 256, 0, 0)
  grad.addColorStop(0, 'rgba(255,255,255,0.85)')
  grad.addColorStop(0.25, 'rgba(255,255,255,0.45)')
  grad.addColorStop(0.65, 'rgba(255,255,255,0.16)')
  grad.addColorStop(1, 'rgba(255,255,255,0)')
  ctx.fillStyle = grad
  ctx.fillRect(0, 0, 512, 256)
  // Rays: erase soft vertical stripes of varying strength (wrap-safe pairs).
  ctx.globalCompositeOperation = 'destination-out'
  for (let i = 0; i < 90; i++) {
    const x = rng() * 512
    const w = 3 + rng() * 14
    ctx.fillStyle = `rgba(0,0,0,${0.12 + rng() * 0.4})`
    ctx.fillRect(x, 0, w, 256)
    ctx.fillRect(x - 512, 0, w, 256)
  }
  ctx.globalCompositeOperation = 'source-over'
  const texture = toTexture(canvas)
  texture.wrapS = THREE.RepeatWrapping
  return texture
}

/** Nebula cloud-sea disc far below the islands (radial, edge-transparent). */
function makeCloudSeaTexture(rng: () => number): THREE.CanvasTexture {
  const [canvas, ctx] = makeCanvas(512, 512)
  const base = ctx.createRadialGradient(256, 256, 30, 256, 256, 256)
  base.addColorStop(0, 'rgba(46,32,96,0.96)')
  base.addColorStop(0.55, 'rgba(34,26,78,0.88)')
  base.addColorStop(0.85, 'rgba(22,18,56,0.45)')
  base.addColorStop(1, 'rgba(16,12,44,0)')
  ctx.fillStyle = base
  ctx.fillRect(0, 0, 512, 512)
  const tints = ['rgba(103,232,249,', 'rgba(196,181,253,', 'rgba(249,168,212,', 'rgba(110,231,183,']
  for (let i = 0; i < 130; i++) {
    const a = rng() * Math.PI * 2
    const r = Math.sqrt(rng()) * 225
    const x = 256 + Math.cos(a) * r
    const y = 256 + Math.sin(a) * r
    const blob = 18 + rng() * 62
    const g = ctx.createRadialGradient(x, y, 0, x, y, blob)
    const tint = tints[Math.floor(rng() * tints.length)]
    g.addColorStop(0, `${tint}${0.05 + rng() * 0.10})`)
    g.addColorStop(1, `${tint}0)`)
    ctx.fillStyle = g
    ctx.beginPath()
    ctx.arc(x, y, blob, 0, Math.PI * 2)
    ctx.fill()
  }
  return toTexture(canvas)
}

// ─────────────────────────────────────────────────────────────
// Labels (canvas sprites, repaintable for language switches)
// ─────────────────────────────────────────────────────────────

interface LabelEntry {
  key: string
  color: number
  canvas: HTMLCanvasElement
  texture: THREE.CanvasTexture
}

function paintLabel(entry: LabelEntry, text: string): void {
  const { canvas, color } = entry
  const ctx = canvas.getContext('2d')!
  const w = canvas.width
  const h = canvas.height
  const rtl = document.documentElement.dir === 'rtl' || document.dir === 'rtl'
  ctx.clearRect(0, 0, w, h)
  ctx.fillStyle = 'rgba(7, 11, 28, 0.93)'
  ctx.beginPath()
  ctx.roundRect(6, 6, w - 12, h - 12, 30)
  ctx.fill()
  ctx.strokeStyle = hex(color)
  ctx.lineWidth = 6
  ctx.stroke()
  // Accent bar on the reading-start side.
  ctx.fillStyle = hex(color)
  const barX = rtl ? w - 44 : 32
  ctx.beginPath()
  ctx.roundRect(barX, 38, 12, h - 76, 6)
  ctx.fill()
  // Text, shrunk until it fits.
  ctx.direction = rtl ? 'rtl' : 'ltr'
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.fillStyle = '#f8fafc'
  let size = 92
  ctx.font = `700 ${size}px system-ui, sans-serif`
  while (ctx.measureText(text).width > w - 170 && size > 34) {
    size -= 6
    ctx.font = `700 ${size}px system-ui, sans-serif`
  }
  ctx.fillText(text, w / 2 + (rtl ? -14 : 14), h / 2 - 8, w - 170)
  // Underline flourish.
  ctx.fillStyle = hex(color)
  ctx.globalAlpha = 0.75
  ctx.beginPath()
  ctx.roundRect(w / 2 - 90, h - 44, 180, 7, 3)
  ctx.fill()
  ctx.globalAlpha = 1
  entry.texture.needsUpdate = true
}

// ─────────────────────────────────────────────────────────────
// Merged static geometry (vertex colours, flat facets)
// ─────────────────────────────────────────────────────────────

type V3 = readonly [number, number, number]

/**
 * Accumulates triangles with per-face vertex colours into one mesh. All
 * static archipelago geometry (islands, bridges, stones, branches…) is
 * poured into a handful of these, one per material family.
 */
class Batch {
  private readonly positions: number[] = []
  private readonly normals: number[] = []
  private readonly colors: number[] = []
  private readonly tmpColor = new THREE.Color()
  private readonly ab = new THREE.Vector3()
  private readonly ac = new THREE.Vector3()
  private readonly n = new THREE.Vector3()

  private pushVertex(p: V3): void {
    this.positions.push(p[0], p[1], p[2])
    this.normals.push(this.n.x, this.n.y, this.n.z)
    this.colors.push(this.tmpColor.r, this.tmpColor.g, this.tmpColor.b)
  }

  tri(a: V3, b: V3, c: V3, color: number | THREE.Color): void {
    this.tmpColor.set(color as number)
    this.ab.set(b[0] - a[0], b[1] - a[1], b[2] - a[2])
    this.ac.set(c[0] - a[0], c[1] - a[1], c[2] - a[2])
    this.n.crossVectors(this.ab, this.ac)
    const len = this.n.length()
    if (len > 0) this.n.divideScalar(len)
    else this.n.set(0, 1, 0)
    this.pushVertex(a)
    this.pushVertex(b)
    this.pushVertex(c)
  }

  quad(a: V3, b: V3, c: V3, d: V3, color: number | THREE.Color): void {
    this.tri(a, b, c, color)
    this.tri(a, c, d, color)
  }

  /** Flat disc on the XZ plane (normal +Y). */
  disc(cx: number, cz: number, radius: number, y: number, color: number | THREE.Color, segments = 40): void {
    for (let i = 0; i < segments; i++) {
      const a0 = (i / segments) * Math.PI * 2
      const a1 = ((i + 1) / segments) * Math.PI * 2
      this.tri(
        [cx, y, cz],
        [cx + Math.cos(a1) * radius, y, cz + Math.sin(a1) * radius],
        [cx + Math.cos(a0) * radius, y, cz + Math.sin(a0) * radius],
        color
      )
    }
  }

  /** Flat annulus on the XZ plane (normal +Y). */
  ring(cx: number, cz: number, inner: number, outer: number, y: number, color: number | THREE.Color, segments = 56): void {
    for (let i = 0; i < segments; i++) {
      const a0 = (i / segments) * Math.PI * 2
      const a1 = ((i + 1) / segments) * Math.PI * 2
      const c0 = Math.cos(a0)
      const s0 = Math.sin(a0)
      const c1 = Math.cos(a1)
      const s1 = Math.sin(a1)
      this.quad(
        [cx + c0 * inner, y, cz + s0 * inner],
        [cx + c1 * inner, y, cz + s1 * inner],
        [cx + c1 * outer, y, cz + s1 * outer],
        [cx + c0 * outer, y, cz + s0 * outer],
        color
      )
    }
  }

  /** Flat quad centred at (cx,cz), aligned to a 2D direction. */
  flatQuad(cx: number, cz: number, dir: Vec2, length: number, width: number, y: number, color: number | THREE.Color): void {
    const px = dir.z
    const pz = -dir.x
    const hl = length / 2
    const hw = width / 2
    this.quad(
      [cx - dir.x * hl - px * hw, y, cz - dir.z * hl - pz * hw],
      [cx + dir.x * hl - px * hw, y, cz + dir.z * hl - pz * hw],
      [cx + dir.x * hl + px * hw, y, cz + dir.z * hl + pz * hw],
      [cx - dir.x * hl + px * hw, y, cz - dir.z * hl + pz * hw],
      color
    )
  }

  /** Box with full Euler rotation (standing stones, hulls, frames…). */
  box(
    cx: number, cy: number, cz: number,
    sx: number, sy: number, sz: number,
    euler: THREE.Euler, color: number | THREE.Color
  ): void {
    const m = new THREE.Matrix4().makeRotationFromEuler(euler)
    const corner = (x: number, y: number, z: number): V3 => {
      const v = new THREE.Vector3(x * sx / 2, y * sy / 2, z * sz / 2).applyMatrix4(m)
      return [cx + v.x, cy + v.y, cz + v.z]
    }
    const c: V3[] = [
      corner(-1, -1, -1), corner(1, -1, -1), corner(1, 1, -1), corner(-1, 1, -1),
      corner(-1, -1, 1), corner(1, -1, 1), corner(1, 1, 1), corner(-1, 1, 1)
    ]
    const faces: Array<[number, number, number, number]> = [
      [0, 1, 2, 3], [5, 4, 7, 6], [4, 0, 3, 7],
      [1, 5, 6, 2], [3, 2, 6, 7], [4, 5, 1, 0]
    ]
    for (const [a, b, cc, d] of faces) this.quad(c[a], c[b], c[cc], c[d], color)
  }

  /** Vertical tapered cylinder / cone (rTop = 0 → cone). Optional caps. */
  frustum(
    cx: number, cy: number, cz: number,
    rBottom: number, rTop: number, height: number,
    segments: number, yaw: number, color: number | THREE.Color,
    capTop = true, capBottom = false
  ): void {
    const y0 = cy - height / 2
    const y1 = cy + height / 2
    for (let i = 0; i < segments; i++) {
      const a0 = yaw + (i / segments) * Math.PI * 2
      const a1 = yaw + ((i + 1) / segments) * Math.PI * 2
      const b0: V3 = [cx + Math.cos(a0) * rBottom, y0, cz + Math.sin(a0) * rBottom]
      const b1: V3 = [cx + Math.cos(a1) * rBottom, y0, cz + Math.sin(a1) * rBottom]
      const t0: V3 = [cx + Math.cos(a0) * rTop, y1, cz + Math.sin(a0) * rTop]
      const t1: V3 = [cx + Math.cos(a1) * rTop, y1, cz + Math.sin(a1) * rTop]
      this.quad(b0, b1, t1, t0, color)
      if (capTop && rTop > 0.01) this.tri([cx, y1, cz], t1, t0, color)
      if (capBottom && rBottom > 0.01) this.tri([cx, y0, cz], b0, b1, color)
    }
  }

  /** Elongated octahedron — the archipelago's crystal shard shape. */
  gem(
    cx: number, cy: number, cz: number,
    sx: number, sy: number, sz: number,
    euler: THREE.Euler, color: number | THREE.Color
  ): void {
    const m = new THREE.Matrix4().makeRotationFromEuler(euler)
    const pt = (x: number, y: number, z: number): V3 => {
      const v = new THREE.Vector3(x * sx, y * sy, z * sz).applyMatrix4(m)
      return [cx + v.x, cy + v.y, cz + v.z]
    }
    const top = pt(0, 1, 0)
    const bottom = pt(0, -1, 0)
    const eq = [pt(1, 0, 0), pt(0, 0, 1), pt(-1, 0, 0), pt(0, 0, -1)]
    for (let i = 0; i < 4; i++) {
      const a = eq[i]
      const b = eq[(i + 1) % 4]
      this.tri(top, b, a, color)
      this.tri(bottom, a, b, color)
    }
  }

  /** Tapered tube along a polyline (bridge rails, tree branches, trunks). */
  tube(points: THREE.Vector3[], radiusStart: number, radiusEnd: number, color: number | THREE.Color, radialSegments = 6): void {
    if (points.length < 2) return
    const up = new THREE.Vector3(0, 1, 0)
    const tangent = new THREE.Vector3()
    const side = new THREE.Vector3()
    const binormal = new THREE.Vector3()
    const rings: V3[][] = []
    for (let i = 0; i < points.length; i++) {
      const p = points[i]
      const prev = points[Math.max(0, i - 1)]
      const next = points[Math.min(points.length - 1, i + 1)]
      tangent.subVectors(next, prev).normalize()
      side.crossVectors(up, tangent)
      if (side.lengthSq() < 0.001) side.set(1, 0, 0)
      side.normalize()
      binormal.crossVectors(tangent, side).normalize()
      const radius = radiusStart + (radiusEnd - radiusStart) * (i / (points.length - 1))
      const ring: V3[] = []
      for (let j = 0; j < radialSegments; j++) {
        const a = (j / radialSegments) * Math.PI * 2
        const ox = side.x * Math.cos(a) + binormal.x * Math.sin(a)
        const oy = side.y * Math.cos(a) + binormal.y * Math.sin(a)
        const oz = side.z * Math.cos(a) + binormal.z * Math.sin(a)
        ring.push([p.x + ox * radius, p.y + oy * radius, p.z + oz * radius])
      }
      rings.push(ring)
    }
    for (let i = 0; i < rings.length - 1; i++) {
      for (let j = 0; j < radialSegments; j++) {
        const j1 = (j + 1) % radialSegments
        this.quad(rings[i][j], rings[i][j1], rings[i + 1][j1], rings[i + 1][j], color)
      }
    }
  }

  get triangleCount(): number {
    return this.positions.length / 9
  }

  build(material: THREE.Material): THREE.Mesh {
    const geometry = new THREE.BufferGeometry()
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(this.positions, 3))
    geometry.setAttribute('normal', new THREE.Float32BufferAttribute(this.normals, 3))
    geometry.setAttribute('color', new THREE.Float32BufferAttribute(this.colors, 3))
    const mesh = new THREE.Mesh(geometry, material)
    mesh.frustumCulled = false
    return mesh
  }
}

// ─────────────────────────────────────────────────────────────
// Internal animated pieces
// ─────────────────────────────────────────────────────────────

interface GateVisual {
  group: THREE.Group
  ring: THREE.Mesh
  material: THREE.MeshStandardMaterial
  beam: THREE.Mesh
  beamMaterial: THREE.MeshBasicMaterial
  glow: THREE.Sprite
  baseColor: THREE.Color
}

interface Drone {
  group: THREE.Group
  centre: Vec2
  radius: number
  height: number
  speed: number
  phase: number
}

interface Skiff {
  group: THREE.Group
  distance: number
  speed: number
  lane: number
  bobPhase: number
}

interface SkyFauna {
  group: THREE.Group
  tail: THREE.Object3D | null
  radius: number
  height: number
  speed: number
  phase: number
  bobPhase: number
}

interface Spinner {
  object: THREE.Object3D
  axis: 'x' | 'y' | 'z'
  speed: number
  base: number
}

interface Bobber {
  object: THREE.Object3D
  baseY: number
  amplitude: number
  speed: number
  phase: number
}

interface CrystalHuntVisual {
  group: THREE.Group
  crystal: THREE.Mesh
  material: THREE.MeshStandardMaterial
  ringMaterial: THREE.MeshBasicMaterial
  glow: THREE.Sprite
  baseColor: THREE.Color
  collected: boolean
  phase: number
}

/** Landmark footprints, known up-front so scatter placement avoids them. */
interface ClearCircle { x: number; z: number; r: number }

function landmarkSpot(district: CityDistrict, out: number, side: number): Vec2 {
  const dir = outward(district)
  return {
    x: district.x + dir.x * out + dir.z * side,
    z: district.z + dir.z * out - dir.x * side
  }
}

const LANDMARK_SPOTS = {
  automation: landmarkSpot(districtById('automation'), 27, 15),
  skills: landmarkSpot(districtById('skills'), 28, -15),
  video: landmarkSpot(districtById('video'), 27, 15),
  contact: landmarkSpot(districtById('contact'), 26, -16)
} as const

// ─────────────────────────────────────────────────────────────
// The archipelago
// ─────────────────────────────────────────────────────────────

export class PortfolioCity {
  public readonly group = new THREE.Group()
  public readonly colliders: Collider[] = []
  public readonly checkpoints: readonly CityCheckpoint[] = CHECKPOINTS
  public readonly boostPads: readonly CityBoostPad[] = BOOST_PADS
  /** Drift mini-game circle (same object as the exported DRIFT_ARENA). */
  public readonly driftArena: DriftArena = DRIFT_ARENA
  /** Crystal-hunt spots (same array as the exported CRYSTAL_HUNT_SPOTS). */
  public readonly crystalHuntSpots: readonly CrystalHuntSpot[] = CRYSTAL_HUNT_SPOTS
  /** One group per CRYSTAL_HUNT_SPOTS entry, index-aligned. */
  public readonly crystalMeshes: THREE.Group[] = []
  /** Placed decoration footprints (scatter, stones, gateway pillars,
   *  hologram pedestals) — the clearance script verifies these stay off
   *  the bridge decks and away from the project stations. */
  public readonly decorationPositions: DecorationPosition[] = []

  private readonly counts: QualityCounts
  private readonly rng = mulberry32(20261217)
  private readonly labels: LabelEntry[] = []
  private readonly gates: GateVisual[] = []
  private readonly drones: Drone[] = []
  private readonly skiffs: Skiff[] = []
  private readonly skyFauna: SkyFauna[] = []
  private readonly spinners: Spinner[] = []
  private readonly bobbers: Bobber[] = []
  private readonly crystalVisuals: CrystalHuntVisual[] = []
  /** Ring-bridge polyline with cumulative lengths, for sky-skiff traffic. */
  private readonly trafficPath: Array<{ a: Vec2; b: Vec2; dir: Vec2; length: number; start: number }> = []
  private trafficTotal = 0

  // Static geometry batches, finalised at the end of construction.
  private readonly rockBatch = new Batch()
  private readonly deckBatch = new Batch()
  private readonly glowBatch = new Batch()
  private readonly solidBatch = new Batch()

  private padMaterial: THREE.MeshBasicMaterial | null = null
  private padTexture: THREE.CanvasTexture | null = null
  private waterfallTexture: THREE.CanvasTexture | null = null
  private auroraMaterials: THREE.MeshBasicMaterial[] = []
  private starsMaterial: THREE.PointsMaterial | null = null
  private clouds: THREE.InstancedMesh | null = null
  private dust: THREE.Points | null = null
  private radar: THREE.Group | null = null
  private videoBeams: THREE.Group[] = []
  private videoScreen: THREE.MeshBasicMaterial | null = null
  private beaconMaterials: Array<{ material: THREE.MeshBasicMaterial; base: THREE.Color }> = []
  private arenaRingMaterial: THREE.MeshBasicMaterial | null = null
  private arenaDiscMaterial: THREE.MeshBasicMaterial | null = null
  private arenaDashRing: THREE.Mesh | null = null
  private arenaActive = false

  /** Decorative-motion clock: only advances when reduced motion is off. */
  private animTime = 0
  private disposed = false

  constructor(scene: THREE.Scene, options: CityOptions) {
    this.counts = QUALITY_COUNTS[options.quality ?? 'medium']
    this.group.name = 'neon-archipelago'

    this.buildIslands()
    this.buildBridges()
    this.buildPlazas()
    this.buildBoostPads()
    this.buildScatter()
    this.buildIslets()
    for (const district of CITY_DISTRICTS) this.buildDistrictArch(district, options.labelFor)
    this.buildProjectHolograms(options.labelFor)
    this.buildLandmarks()
    this.buildCheckpointGates()
    this.buildDriftArena()
    this.buildCrystalHunt()
    this.buildWaterfalls()
    this.buildSky()
    this.buildTraffic()
    this.buildDust()
    this.finaliseBatches()

    scene.add(this.group)
  }

  // ── Placement rules ────────────────────────────────────────

  /** Extra keep-clear circles: landmarks, hologram pedestals, arch pillars.
   *  Seeded up-front (scatter runs before those builders). */
  private readonly extraClear: ClearCircle[] = [
    { ...LANDMARK_SPOTS.automation, r: 12 },
    { ...LANDMARK_SPOTS.skills, r: 10 },
    { ...LANDMARK_SPOTS.video, r: 13 },
    { ...LANDMARK_SPOTS.contact, r: 11 },
    // Project hologram pedestals (diagonals around the station field).
    ...[-1, 1].flatMap(sx => [-1, 1].map(sz => ({
      x: districtById('projects').x + sx * 29.7,
      z: districtById('projects').z + sz * 29.7,
      r: 5
    }))),
    // District arch crystal pillars (arch sits 10 units district-side of
    // the landing so its feet clear both the spoke and ring decks).
    ...CITY_DISTRICTS.flatMap(district => {
      const p = approachPoint(district)
      const dir = outward(district)
      return [-1, 1].map(side => ({
        x: p.x + dir.x * 10 + dir.z * side * 9.2,
        z: p.z + dir.z * 10 - dir.x * side * 9.2,
        r: 3
      }))
    })
  ]

  /**
   * Shared rejection test for scatter props. `margin` is the candidate's own
   * half-size, so footprints (not just centres) respect every clear zone:
   * hub, district plazas, project stations, landmarks, the drift arena,
   * crystal-hunt spots, boost pads and the bridge decks. Callers pass a
   * `roadGap` of BRIDGE_HALF + 5…6.5, so decoration lives on the island
   * rims, well clear of every driving line.
   */
  private isClear(x: number, z: number, margin: number, roadGap: number): boolean {
    if (Math.hypot(x, z) < 20 + margin) return false
    for (const d of CITY_DISTRICTS) {
      const clear = d.id === 'projects' ? 16 : 23
      if (Math.hypot(x - d.x, z - d.z) < clear + margin) return false
    }
    for (const s of PROJECT_STATIONS) {
      if (Math.hypot(x - s.x, z - s.z) < 18 + margin) return false
    }
    for (const zone of this.extraClear) {
      if (Math.hypot(x - zone.x, z - zone.z) < zone.r + margin) return false
    }
    if (Math.hypot(x - DRIFT_ARENA.x, z - DRIFT_ARENA.z) < DRIFT_ARENA.radius + 2.5 + margin) return false
    for (const spot of CRYSTAL_HUNT_SPOTS) {
      if (Math.hypot(x - spot.x, z - spot.z) < 4.5 + margin) return false
    }
    for (const pad of BOOST_PADS) {
      if (Math.hypot(x - pad.x, z - pad.z) < 7 + margin) return false
    }
    return distanceToBridges(x, z) > roadGap + margin
  }

  /** Random point on an island top, biased toward the rim. */
  private sampleIslandPoint(minFrac: number, maxFrac: number): { island: Island; x: number; z: number } {
    const island = ISLANDS[Math.floor(this.rng() * ISLANDS.length)]
    const angle = this.rng() * Math.PI * 2
    const frac = minFrac + (maxFrac - minFrac) * Math.sqrt(this.rng())
    const r = island.radius * frac * rimFactor(island, angle)
    return { island, x: island.x + Math.cos(angle) * r, z: island.z + Math.sin(angle) * r }
  }

  // ── Islands ────────────────────────────────────────────────

  private buildIslands(): void {
    const rng = this.rng
    const topBase = new THREE.Color(0x16222e)
    const rimBase = new THREE.Color(0x2b2440)
    const underBase = new THREE.Color(0x1c1733)
    const tint = new THREE.Color()
    const face = new THREE.Color()

    for (const island of ISLANDS) {
      const segments = island.radius > 50 ? 44 : 38
      // Polar rings from centre to rim (top), then the hanging cone.
      // [radiusFraction, y] — the top stays at y=0 (drivable plane) until
      // the cliff ring; only the rim/underside undulate.
      const rings: Array<[number, number]> = [
        [0.0, 0],
        [0.34, 0],
        [0.62, 0],
        [0.84, 0],
        [0.96, -0.35],
        [1.0, -2.4],
        [0.86, -island.depth * 0.22],
        [0.62, -island.depth * 0.48],
        [0.38, -island.depth * 0.72],
        [0.16, -island.depth * 0.9],
        [0.0, -island.depth]
      ]
      const ringPoints: V3[][] = rings.map(([frac, y], ringIndex) => {
        const points: V3[] = []
        for (let i = 0; i < segments; i++) {
          const angle = (i / segments) * Math.PI * 2
          // Undulation grows toward the rim and down the cone.
          const wobble = frac === 0 ? 1 : 1 + (rimFactor(island, angle) - 1) * Math.min(1, frac + ringIndex * 0.06)
          const r = island.radius * frac * wobble
          const yy = ringIndex >= 5 && frac > 0
            ? y + Math.sin(angle * 4 + island.seed * 2.3) * island.depth * 0.035
            : y
          // Slight centre offset on the deep rings so the cone leans organically.
          const lean = ringIndex >= 6 ? (ringIndex - 5) * 0.9 : 0
          points.push([
            island.x + Math.cos(angle) * r + Math.cos(island.seed) * lean,
            yy,
            island.z + Math.sin(angle) * r + Math.sin(island.seed) * lean
          ])
        }
        return points
      })

      for (let ringIndex = 0; ringIndex < rings.length - 1; ringIndex++) {
        const isTop = ringIndex < 4
        const isCliff = ringIndex === 4 || ringIndex === 5
        for (let i = 0; i < segments; i++) {
          const j = (i + 1) % segments
          const a = ringPoints[ringIndex][i]
          const b = ringPoints[ringIndex][j]
          const c = ringPoints[ringIndex + 1][j]
          const d = ringPoints[ringIndex + 1][i]
          if (isTop) {
            face.copy(topBase).lerp(tint.set(island.color), 0.10 + rng() * 0.13)
          } else if (isCliff) {
            face.copy(rimBase).lerp(tint.set(island.color), 0.08 + rng() * 0.16)
          } else {
            const depthShade = 1 - ringIndex / rings.length * 0.55
            face.copy(underBase).lerp(tint.set(island.color), 0.05 + rng() * 0.12).multiplyScalar(depthShade)
          }
          face.multiplyScalar(0.88 + rng() * 0.24)
          if (rings[ringIndex][0] === 0) {
            this.rockBatch.tri(a, c, d, face)
          } else if (rings[ringIndex + 1][0] === 0) {
            this.rockBatch.tri(a, b, c, face)
          } else {
            this.rockBatch.quad(a, b, c, d, face)
          }
        }
      }

      // Glowing rim seam: a thin additive ring hugging the cliff edge.
      const seamColor = tint.set(island.color).multiplyScalar(0.85).clone()
      for (let i = 0; i < segments; i++) {
        const j = (i + 1) % segments
        const a = ringPoints[5][i]
        const b = ringPoints[5][j]
        this.glowBatch.quad(
          [a[0], a[1] + 0.55, a[2]], [b[0], b[1] + 0.55, b[2]],
          [b[0], b[1] + 0.1, b[2]], [a[0], a[1] + 0.1, a[2]],
          seamColor
        )
      }

      // Crystal shards studding the underside, pointing down/outward.
      const shardCount = 14
      for (let i = 0; i < shardCount; i++) {
        const angle = rng() * Math.PI * 2
        const frac = 0.3 + rng() * 0.55
        const y = -island.depth * (0.25 + (1 - frac) * 0.55)
        const r = island.radius * frac
        const s = 0.8 + rng() * 1.6
        this.solidBatch.gem(
          island.x + Math.cos(angle) * r, y, island.z + Math.sin(angle) * r,
          0.42 * s, 1.5 * s, 0.42 * s,
          new THREE.Euler(Math.sin(angle) * 0.7, angle, -Math.cos(angle) * 0.7),
          tint.set(island.color).lerp(new THREE.Color(0xffffff), 0.25).multiplyScalar(0.8)
        )
      }
    }
  }

  // ── Bridges ────────────────────────────────────────────────

  private buildBridges(): void {
    const deckBase = new THREE.Color(0x1a2138)
    const skirtBase = new THREE.Color(0x241c42)
    const tint = new THREE.Color()
    const white = new THREE.Color(0xf8fafc)

    for (const s of BRIDGES.all) {
      const cx = (s.a.x + s.b.x) / 2
      const cz = (s.a.z + s.b.z) / 2
      const px = s.dir.z
      const pz = -s.dir.x

      // Flat driving deck (y=0.07) + slightly wider under-deck slab.
      this.deckBatch.flatQuad(cx, cz, s.dir, s.length + BRIDGE_WIDTH, BRIDGE_WIDTH + 1.6, 0.02,
        tint.copy(skirtBase).lerp(new THREE.Color(s.color), 0.12))
      this.deckBatch.flatQuad(cx, cz, s.dir, s.length + BRIDGE_WIDTH, BRIDGE_WIDTH, 0.07,
        tint.copy(deckBase).lerp(new THREE.Color(s.color), 0.10))

      // Side skirts dropping below the deck edge (visual thickness).
      for (const side of [-1, 1]) {
        const ex = px * (BRIDGE_HALF + 0.8) * side
        const ez = pz * (BRIDGE_HALF + 0.8) * side
        const x0 = s.a.x - s.dir.x * BRIDGE_HALF + ex
        const z0 = s.a.z - s.dir.z * BRIDGE_HALF + ez
        const x1 = s.b.x + s.dir.x * BRIDGE_HALF + ex
        const z1 = s.b.z + s.dir.z * BRIDGE_HALF + ez
        this.rockBatch.quad(
          [x0, 0.02, z0], [x1, 0.02, z1], [x1, -1.9, z1], [x0, -1.9, z0],
          tint.copy(skirtBase).lerp(new THREE.Color(s.color), 0.16)
        )
        // Neon edge line on the deck.
        this.glowBatch.flatQuad(
          cx + px * (BRIDGE_HALF - 0.5) * side,
          cz + pz * (BRIDGE_HALF - 0.5) * side,
          s.dir, s.length, 0.42, 0.1,
          tint.set(s.color).multiplyScalar(0.95)
        )
      }

      // Centre energy dashes, whitened segment colour.
      const dashColor = tint.set(s.color).lerp(white, 0.55).clone()
      for (let d = 6; d < s.length - 5; d += 10) {
        this.glowBatch.flatQuad(
          s.a.x + s.dir.x * d, s.a.z + s.dir.z * d,
          s.dir, 4.4, 0.6, 0.1, dashColor
        )
      }

      // Curved light rails: the bridge's only "arc" — rails rise and sag in
      // a gentle sine while the deck stays perfectly flat.
      for (const side of [-1, 1]) {
        const points: THREE.Vector3[] = []
        const steps = Math.max(8, Math.floor(s.length / 14))
        for (let i = 0; i <= steps; i++) {
          const t = i / steps
          const arc = Math.sin(t * Math.PI)
          points.push(new THREE.Vector3(
            s.a.x + (s.b.x - s.a.x) * t + px * (BRIDGE_HALF + 0.55) * side,
            0.95 + arc * 1.5,
            s.a.z + (s.b.z - s.a.z) * t + pz * (BRIDGE_HALF + 0.55) * side
          ))
        }
        this.solidBatch.tube(points, 0.13, 0.13, tint.set(s.color).lerp(white, 0.3), 6)
        // Rail posts down to the deck edge.
        for (let i = 1; i < steps; i += 2) {
          const p = points[i]
          this.solidBatch.tube(
            [new THREE.Vector3(p.x, 0.05, p.z), new THREE.Vector3(p.x, p.y, p.z)],
            0.07, 0.07, tint.set(s.color).multiplyScalar(0.7), 5
          )
        }
      }

      // Hanging rock pylons under the deck (only over the void, not where
      // the bridge crosses an island top). Lengths follow the same arc.
      const pylonSpacing = 27
      for (let d = pylonSpacing; d < s.length - 8; d += pylonSpacing) {
        const x = s.a.x + s.dir.x * d
        const z = s.a.z + s.dir.z * d
        const overIsland = ISLANDS.some(island =>
          Math.hypot(x - island.x, z - island.z) < island.radius * 0.94)
        if (overIsland) continue
        const arc = Math.sin((d / s.length) * Math.PI)
        const len = 9 + arc * 11
        this.rockBatch.frustum(x, -1.6 - len / 2, z, 0.4, 2.6, len, 7, d * 0.37,
          tint.copy(skirtBase).lerp(new THREE.Color(s.color), 0.14))
        this.solidBatch.gem(x, -2.1 - len, z, 0.5, 1.15, 0.5,
          new THREE.Euler(0, d, 0), tint.set(s.color).lerp(white, 0.35))
      }

      // Landing aprons where bridges meet islands.
      for (const end of [s.a, s.b]) {
        this.deckBatch.disc(end.x, end.z, BRIDGE_HALF + 2.2, 0.05,
          tint.copy(deckBase).lerp(new THREE.Color(s.color), 0.14), 26)
        this.glowBatch.ring(end.x, end.z, BRIDGE_HALF + 1.5, BRIDGE_HALF + 1.85, 0.09,
          tint.set(s.color).multiplyScalar(0.8), 30)
      }
    }
  }

  // ── Plazas & paths on the island tops ──────────────────────

  private buildPlazas(): void {
    const plazaBase = new THREE.Color(0x1c2440)
    const tint = new THREE.Color()
    const white = new THREE.Color(0xf8fafc)

    // Central island: annulus path around the hub + spoke strips + rings.
    this.deckBatch.ring(0, 0, 16.5, 34, 0.045, tint.copy(plazaBase).lerp(new THREE.Color(0x5268ff), 0.16), 64)
    this.glowBatch.ring(0, 0, 33.4, 33.75, 0.08, tint.set(0x36dcf2).multiplyScalar(0.85), 64)
    this.glowBatch.ring(0, 0, 17.1, 17.4, 0.08, tint.set(0x5268ff), 56)
    for (const district of CITY_DISTRICTS) {
      const dir = outward(district)
      const mid = 27
      this.deckBatch.flatQuad(dir.x * mid, dir.z * mid, dir, 26, 9.5, 0.055,
        tint.copy(plazaBase).lerp(new THREE.Color(district.color), 0.2))
      for (const side of [-1, 1]) {
        this.glowBatch.flatQuad(
          dir.x * mid + dir.z * 4.4 * side, dir.z * mid - dir.x * 4.4 * side,
          dir, 26, 0.36, 0.09, tint.set(district.color).multiplyScalar(0.9)
        )
      }
    }

    // District islands: path from the arch landing to the plaza.
    for (const district of CITY_DISTRICTS) {
      const dir = outward(district)
      const approach = approachPoint(district)
      const island = islandOf(district.id)
      if (district.id === 'projects') {
        // Ring path around the station field + centre disc; stations at
        // r=26 stay on open island top, never covered by deck geometry.
        this.deckBatch.ring(district.x, district.z, 32.5, 40, 0.045,
          tint.copy(plazaBase).lerp(new THREE.Color(district.color), 0.16), 60)
        this.glowBatch.ring(district.x, district.z, 39.4, 39.75, 0.08,
          tint.set(district.color).multiplyScalar(0.9), 60)
        this.glowBatch.ring(district.x, district.z, 33.1, 33.4, 0.08,
          tint.set(district.color).multiplyScalar(0.7), 56)
        this.deckBatch.disc(district.x, district.z, 11, 0.05,
          tint.copy(plazaBase).lerp(new THREE.Color(district.color), 0.22), 36)
        this.glowBatch.ring(district.x, district.z, 10.2, 10.55, 0.09, tint.set(district.color), 40)
        // Short path from the landing to the ring.
        const pathLen = Math.hypot(approach.x - district.x, approach.z - district.z) - 36
        if (pathLen > 2) {
          const midDist = 36 + pathLen / 2
          this.deckBatch.flatQuad(
            district.x - dir.x * midDist, district.z - dir.z * midDist,
            dir, pathLen + 4, 9.5, 0.055,
            tint.copy(plazaBase).lerp(new THREE.Color(district.color), 0.2)
          )
        }
      } else {
        const plazaR = district.id === 'contact' ? 20 : 18
        this.deckBatch.disc(district.x, district.z, plazaR, 0.05,
          tint.copy(plazaBase).lerp(new THREE.Color(district.color), 0.18), 44)
        this.glowBatch.ring(district.x, district.z, plazaR - 0.9, plazaR - 0.5, 0.09,
          tint.set(district.color), 48)
        this.glowBatch.ring(district.x, district.z, plazaR * 0.55, plazaR * 0.55 + 0.35, 0.09,
          tint.set(district.color).multiplyScalar(0.75), 40)
        const pathLen = Math.hypot(approach.x - district.x, approach.z - district.z)
        this.deckBatch.flatQuad(
          (approach.x + district.x) / 2, (approach.z + district.z) / 2,
          dir, pathLen + 6, 9.5, 0.055,
          tint.copy(plazaBase).lerp(new THREE.Color(district.color), 0.2)
        )
        for (const side of [-1, 1]) {
          this.glowBatch.flatQuad(
            (approach.x + district.x) / 2 + dir.z * 4.4 * side,
            (approach.z + district.z) / 2 - dir.x * 4.4 * side,
            dir, pathLen + 4, 0.36, 0.09,
            tint.set(district.color).multiplyScalar(0.9)
          )
        }
      }
      // Rim rune ring just inside the cliff edge.
      this.glowBatch.ring(island.x, island.z, island.radius * 0.9, island.radius * 0.9 + 0.4, 0.06,
        tint.set(district.color).lerp(white, 0.2).multiplyScalar(0.5), 56)
    }
  }

  private buildBoostPads(): void {
    this.padTexture = makeChevronTexture()
    this.padMaterial = new THREE.MeshBasicMaterial({
      map: this.padTexture, transparent: true, opacity: 0.55,
      blending: THREE.AdditiveBlending, depthWrite: false
    })
    // rotateX lays the plane flat (texture-up → -Z); rotateY flips it to +Z
    // so group yaw points the chevrons along (sin yaw, cos yaw).
    const geometry = new THREE.PlaneGeometry(3.4, 6.5).rotateX(-Math.PI / 2).rotateY(Math.PI)
    const pads = new THREE.InstancedMesh(geometry, this.padMaterial, BOOST_PADS.length)
    const dummy = new THREE.Object3D()
    const color = new THREE.Color()
    BOOST_PADS.forEach((pad, i) => {
      dummy.position.set(pad.x, 0.13, pad.z)
      dummy.rotation.set(0, pad.yaw, 0)
      dummy.scale.setScalar(1)
      dummy.updateMatrix()
      pads.setMatrixAt(i, dummy.matrix)
      let best = CITY_DISTRICTS[0]
      let bestDist = Infinity
      for (const d of CITY_DISTRICTS) {
        const dist = Math.hypot(pad.x - d.x, pad.z - d.z)
        if (dist < bestDist) { bestDist = dist; best = d }
      }
      pads.setColorAt(i, color.set(best.color).lerp(new THREE.Color(0xffffff), 0.25))
    })
    pads.instanceMatrix.needsUpdate = true
    if (pads.instanceColor) pads.instanceColor.needsUpdate = true
    pads.frustumCulled = false
    pads.renderOrder = 2
    this.group.add(pads)
  }

  // ── Instanced scatter: crystals, glowing trees, rocks, shrooms ──

  private buildScatter(): void {
    const rng = this.rng
    const dummy = new THREE.Object3D()
    const color = new THREE.Color()
    const white = new THREE.Color(0xffffff)
    const crystalPalette = [0x22d3ee, 0xa78bfa, 0x60a5fa, 0xf472b6, 0x34d399, 0x7dd3fc, 0xf0abfc]

    // Crystals grow in clusters; a few giants anchor each island rim.
    interface Crystal { x: number; z: number; scale: number; yaw: number; tilt: number; color: number }
    const crystals: Crystal[] = []
    const addCrystal = (x: number, z: number, scale: number, islandColor: number): void => {
      this.decorationPositions.push({ kind: 'crystal', x, z, radius: 0.58 * scale })
      crystals.push({
        x, z, scale,
        yaw: rng() * Math.PI * 2,
        tilt: (rng() - 0.5) * 0.42,
        color: rng() < 0.55 ? islandColor : crystalPalette[Math.floor(rng() * crystalPalette.length)]
      })
      if (scale > 1.15) this.colliders.push({ x, z, r: 0.62 * scale, h: 3.1 * scale })
    }
    for (let cluster = 0; cluster < this.counts.crystalClusters; cluster++) {
      for (let attempt = 0; attempt < 24; attempt++) {
        const { island, x, z } = this.sampleIslandPoint(0.62, 0.95)
        if (!this.isClear(x, z, 2.2, BRIDGE_HALF + 6.5)) continue
        const shards = 2 + Math.floor(rng() * 2)
        for (let i = 0; i < shards; i++) {
          const a = rng() * Math.PI * 2
          const d = i === 0 ? 0 : 1.1 + rng() * 1.9
          const sx = x + Math.cos(a) * d
          const sz = z + Math.sin(a) * d
          if (i > 0 && !this.isClear(sx, sz, 1.2, BRIDGE_HALF + 6.5)) continue
          addCrystal(sx, sz, (i === 0 ? 1.0 : 0.45) + rng() * 0.65, island.color)
        }
        break
      }
    }
    for (let giant = 0; giant < this.counts.giantCrystals; giant++) {
      for (let attempt = 0; attempt < 32; attempt++) {
        const { island, x, z } = this.sampleIslandPoint(0.78, 0.93)
        if (!this.isClear(x, z, 3.4, BRIDGE_HALF + 7)) continue
        addCrystal(x, z, 2.0 + rng() * 0.7, island.color)
        if (this.isClear(x + 2.6, z + 1.4, 1.6, BRIDGE_HALF + 6.5)) {
          addCrystal(x + 2.6, z + 1.4, 1.0 + rng() * 0.5, island.color)
        }
        break
      }
    }
    if (crystals.length > 0) {
      const crystalGeometry = new THREE.OctahedronGeometry(1, 0)
      const crystalMesh = new THREE.InstancedMesh(
        crystalGeometry,
        new THREE.MeshStandardMaterial({
          color: 0xffffff, emissive: 0x888899, emissiveIntensity: 0.55,
          flatShading: true, roughness: 0.22, metalness: 0.1,
          transparent: true, opacity: 0.92
        }),
        crystals.length
      )
      const wireMesh = new THREE.InstancedMesh(
        crystalGeometry,
        new THREE.MeshBasicMaterial({
          color: 0xffffff, wireframe: true, transparent: true, opacity: 0.18,
          blending: THREE.AdditiveBlending, depthWrite: false
        }),
        crystals.length
      )
      crystals.forEach((crystal, i) => {
        dummy.position.set(crystal.x, 1.32 * crystal.scale, crystal.z)
        dummy.rotation.set(crystal.tilt, crystal.yaw, crystal.tilt * 0.6)
        dummy.scale.set(0.58 * crystal.scale, 1.72 * crystal.scale, 0.58 * crystal.scale)
        dummy.updateMatrix()
        crystalMesh.setMatrixAt(i, dummy.matrix)
        wireMesh.setMatrixAt(i, dummy.matrix)
        crystalMesh.setColorAt(i, color.set(crystal.color).lerp(white, 0.18))
        wireMesh.setColorAt(i, color.set(crystal.color).lerp(white, 0.45))
      })
      for (const mesh of [crystalMesh, wireMesh]) {
        mesh.instanceMatrix.needsUpdate = true
        if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true
        mesh.frustumCulled = false
        this.group.add(mesh)
      }
      crystalMesh.castShadow = true
    }

    // Glowing trees: tapered trunk + faceted canopy + ground rune ring.
    interface Tree { x: number; z: number; scale: number; yaw: number; color: number }
    const trees: Tree[] = []
    const canopyPalette = [0x2dd4bf, 0x38bdf8, 0xa78bfa, 0x34d399, 0xf472b6, 0x818cf8]
    for (let attempt = 0; attempt < this.counts.trees * 30 && trees.length < this.counts.trees; attempt++) {
      const { island, x, z } = this.sampleIslandPoint(0.58, 0.94)
      if (!this.isClear(x, z, 2.4, BRIDGE_HALF + 6.5)) continue
      if (trees.some(t => Math.hypot(t.x - x, t.z - z) < 9)) continue
      const scale = 0.65 + rng() * 0.5
      this.decorationPositions.push({ kind: 'tree', x, z, radius: 2.05 * scale })
      trees.push({
        x, z,
        scale,
        yaw: rng() * Math.PI * 2,
        color: rng() < 0.5 ? island.color : canopyPalette[Math.floor(rng() * canopyPalette.length)]
      })
    }
    if (trees.length > 0) {
      const trunks = new THREE.InstancedMesh(
        new THREE.CylinderGeometry(0.17, 0.42, 3.8, 6).translate(0, 1.9, 0),
        new THREE.MeshStandardMaterial({
          color: 0x3b2d63, emissive: 0x6d28d9, emissiveIntensity: 0.4, roughness: 0.6, metalness: 0.25
        }),
        trees.length
      )
      const canopies = new THREE.InstancedMesh(
        new THREE.IcosahedronGeometry(2.05, 0),
        new THREE.MeshStandardMaterial({
          color: 0xffffff, emissive: 0x666677, emissiveIntensity: 0.6,
          flatShading: true, roughness: 0.45, metalness: 0.1
        }),
        trees.length
      )
      const rings = new THREE.InstancedMesh(
        new THREE.TorusGeometry(1.75, 0.07, 6, 24).rotateX(Math.PI / 2),
        new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.75 }),
        trees.length
      )
      trees.forEach((tree, i) => {
        dummy.rotation.set(0, tree.yaw, 0)
        dummy.scale.setScalar(tree.scale)
        dummy.position.set(tree.x, 0, tree.z)
        dummy.updateMatrix()
        trunks.setMatrixAt(i, dummy.matrix)
        dummy.position.set(tree.x, 5.1 * tree.scale, tree.z)
        dummy.scale.set(tree.scale, tree.scale * 1.18, tree.scale)
        dummy.updateMatrix()
        canopies.setMatrixAt(i, dummy.matrix)
        canopies.setColorAt(i, color.set(tree.color).lerp(white, 0.12))
        dummy.position.set(tree.x, 0.12, tree.z)
        dummy.scale.setScalar(tree.scale)
        dummy.updateMatrix()
        rings.setMatrixAt(i, dummy.matrix)
        rings.setColorAt(i, color.set(tree.color))
        this.colliders.push({ x: tree.x, z: tree.z, r: 0.5 * tree.scale, h: 7 * tree.scale })
      })
      for (const mesh of [trunks, canopies, rings]) {
        mesh.instanceMatrix.needsUpdate = true
        if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true
        mesh.frustumCulled = false
        this.group.add(mesh)
      }
      canopies.castShadow = true
    }

    // Faceted rocks near the rims.
    interface Rock { x: number; z: number; scale: number; yaw: number }
    const rocks: Rock[] = []
    for (let attempt = 0; attempt < this.counts.rocks * 24 && rocks.length < this.counts.rocks; attempt++) {
      const { x, z } = this.sampleIslandPoint(0.68, 0.96)
      if (!this.isClear(x, z, 1.4, BRIDGE_HALF + 6)) continue
      const scale = 0.4 + rng() * 0.7
      this.decorationPositions.push({ kind: 'rock', x, z, radius: scale })
      rocks.push({ x, z, scale, yaw: rng() * Math.PI * 2 })
    }
    if (rocks.length > 0) {
      const rockMesh = new THREE.InstancedMesh(
        new THREE.DodecahedronGeometry(1, 0),
        new THREE.MeshStandardMaterial({
          color: 0x453a6b, emissive: 0x241a4d, emissiveIntensity: 0.35,
          flatShading: true, roughness: 0.9, metalness: 0.08
        }),
        rocks.length
      )
      rocks.forEach((rock, i) => {
        dummy.position.set(rock.x, 0.32 * rock.scale, rock.z)
        dummy.rotation.set(rng() * 0.6, rock.yaw, rng() * 0.6)
        dummy.scale.set(rock.scale, rock.scale * 0.72, rock.scale)
        dummy.updateMatrix()
        rockMesh.setMatrixAt(i, dummy.matrix)
        rockMesh.setColorAt(i, color.setHSL(0.72 + rng() * 0.08, 0.32, 0.3 + rng() * 0.16))
        if (rock.scale > 1.05) this.colliders.push({ x: rock.x, z: rock.z, r: 0.85 * rock.scale, h: 1.5 * rock.scale })
      })
      rockMesh.instanceMatrix.needsUpdate = true
      if (rockMesh.instanceColor) rockMesh.instanceColor.needsUpdate = true
      rockMesh.frustumCulled = false
      rockMesh.castShadow = true
      this.group.add(rockMesh)
    }

    // Glow-shrooms / spirit flowers: tiny emissive caps, no colliders.
    const shroomPositions: Array<{ x: number; z: number; scale: number; color: number }> = []
    for (let attempt = 0; attempt < this.counts.shrooms * 16 && shroomPositions.length < this.counts.shrooms; attempt++) {
      const { island, x, z } = this.sampleIslandPoint(0.55, 0.95)
      if (!this.isClear(x, z, 0.5, BRIDGE_HALF + 5)) continue
      const scale = 0.35 + rng() * 0.5
      this.decorationPositions.push({ kind: 'shroom', x, z, radius: 0.42 * scale })
      shroomPositions.push({
        x, z,
        scale,
        color: rng() < 0.6 ? island.color : canopyPalette[Math.floor(rng() * canopyPalette.length)]
      })
    }
    if (shroomPositions.length > 0) {
      const stems = new THREE.InstancedMesh(
        new THREE.CylinderGeometry(0.06, 0.1, 0.85, 5).translate(0, 0.42, 0),
        new THREE.MeshStandardMaterial({ color: 0xcfd8ff, emissive: 0x8ea6ff, emissiveIntensity: 0.5, roughness: 0.6 }),
        shroomPositions.length
      )
      const caps = new THREE.InstancedMesh(
        new THREE.ConeGeometry(0.42, 0.5, 8).translate(0, 1.05, 0),
        new THREE.MeshBasicMaterial({ color: 0xffffff }),
        shroomPositions.length
      )
      shroomPositions.forEach((shroom, i) => {
        dummy.position.set(shroom.x, 0, shroom.z)
        dummy.rotation.set(0, rng() * Math.PI * 2, 0)
        dummy.scale.setScalar(shroom.scale)
        dummy.updateMatrix()
        stems.setMatrixAt(i, dummy.matrix)
        caps.setMatrixAt(i, dummy.matrix)
        caps.setColorAt(i, color.set(shroom.color).lerp(white, 0.3))
      })
      for (const mesh of [stems, caps]) {
        mesh.instanceMatrix.needsUpdate = true
        if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true
        mesh.frustumCulled = false
        this.group.add(mesh)
      }
    }

    // Glowing moss patches on the island tops (additive, very faint).
    for (let i = 0; i < 36; i++) {
      const { island, x, z } = this.sampleIslandPoint(0.6, 0.95)
      if (!this.isClear(x, z, 2.8, BRIDGE_HALF + 5)) continue
      this.glowBatch.disc(x, z, 1.0 + rng() * 1.8, 0.06,
        color.set(island.color).multiplyScalar(0.08 + rng() * 0.08), 14)
    }
  }

  // ── Satellite islets (decorative, off the driving plane) ───

  private buildIslets(): void {
    const rng = this.rng
    const tint = new THREE.Color()
    const rockBase = new THREE.Color(0x2b2440)
    const topBase = new THREE.Color(0x16222e)
    const palette = [0x22d3ee, 0xa78bfa, 0x60a5fa, 0xf472b6, 0x34d399]

    for (let i = 0; i < this.counts.islets; i++) {
      // Ring the archipelago at a distance, above or below the plane, and
      // never over a bridge deck (checked against the bridge network).
      let x = 0
      let z = 0
      let placed = false
      for (let attempt = 0; attempt < 40 && !placed; attempt++) {
        const angle = rng() * Math.PI * 2
        const dist = 190 + rng() * 260
        x = Math.cos(angle) * dist
        z = Math.sin(angle) * dist
        placed = distanceToBridges(x, z) > 46
          && ISLANDS.every(island => Math.hypot(x - island.x, z - island.z) > island.radius + 34)
      }
      if (!placed) continue
      const radius = 6 + rng() * 13
      const y = (rng() < 0.55 ? -1 : 1) * (10 + rng() * 30)
      const depth = radius * (1.1 + rng() * 0.9)
      const color = palette[Math.floor(rng() * palette.length)]
      const segments = 12
      const seed = rng() * 20
      const ringAt = (frac: number, yy: number): V3[] => {
        const points: V3[] = []
        for (let j = 0; j < segments; j++) {
          const a = (j / segments) * Math.PI * 2
          const r = radius * frac * (1 + Math.sin(a * 3 + seed) * 0.09)
          points.push([x + Math.cos(a) * r, yy, z + Math.sin(a) * r])
        }
        return points
      }
      const top = ringAt(1, y)
      const mid = ringAt(0.62, y - depth * 0.45)
      const tip: V3 = [x, y - depth, z]
      for (let j = 0; j < segments; j++) {
        const k = (j + 1) % segments
        this.rockBatch.tri([x, y, z], top[k], top[j],
          tint.copy(topBase).lerp(new THREE.Color(color), 0.14 + rng() * 0.1))
        this.rockBatch.quad(top[j], top[k], mid[k], mid[j],
          tint.copy(rockBase).lerp(new THREE.Color(color), 0.1 + rng() * 0.12))
        this.rockBatch.tri(mid[j], mid[k], tip,
          tint.copy(rockBase).multiplyScalar(0.75).lerp(new THREE.Color(color), 0.08))
      }
      // A crystal or a tiny glowing tree crowns most islets.
      if (rng() < 0.65) {
        const s = 1 + rng() * 1.6
        this.solidBatch.gem(x, y + 1.5 * s, z, 0.55 * s, 1.7 * s, 0.55 * s,
          new THREE.Euler((rng() - 0.5) * 0.3, rng() * Math.PI, (rng() - 0.5) * 0.3),
          tint.set(color).lerp(new THREE.Color(0xffffff), 0.25))
      } else {
        this.rockBatch.frustum(x, y + 1.6, z, 0.42, 0.18, 3.2, 6, rng() * Math.PI, 0x3b2d63)
        this.solidBatch.gem(x, y + 4.6, z, 1.9, 2.3, 1.9,
          new THREE.Euler(0, rng() * Math.PI, 0),
          tint.set(color).lerp(new THREE.Color(0xffffff), 0.15).multiplyScalar(0.85))
      }
    }
  }

  // ── District portal arches + signs ─────────────────────────

  private makeLabel(key: string, color: number, labelFor: (key: string) => string, scaleX: number): THREE.Sprite {
    const [canvas] = makeCanvas(1024, 256)
    const entry: LabelEntry = { key, color, canvas, texture: toTexture(canvas) }
    paintLabel(entry, labelFor(key))
    this.labels.push(entry)
    const sprite = new THREE.Sprite(new THREE.SpriteMaterial({
      map: entry.texture, transparent: true, depthWrite: false
    }))
    sprite.scale.set(scaleX, scaleX / 4, 1)
    sprite.renderOrder = 3
    return sprite
  }

  private buildDistrictArch(district: CityDistrict, labelFor: (key: string) => string): void {
    const landing = approachPoint(district)
    const dir = outward(district)
    // Shifted 10 units toward the district so the pillars clear both the
    // spoke and the ring-bridge decks departing the landing point.
    const p = { x: landing.x + dir.x * 10, z: landing.z + dir.z * 10 }
    const group = new THREE.Group()
    group.position.set(p.x, 0, p.z)
    group.rotation.y = Math.atan2(dir.x, dir.z)

    // Two slim crystal pillars flanking the route (9.2 off the centreline,
    // 2.7 beyond the deck edge) — no overhead arc blocking the view.
    const tint = new THREE.Color()
    for (const side of [-1, 1]) {
      const wx = p.x + dir.z * side * 9.2
      const wz = p.z - dir.x * side * 9.2
      this.solidBatch.gem(wx, 1.7, wz, 0.5, 1.9, 0.5,
        new THREE.Euler(dir.x * side * 0.1, 0, -dir.z * side * 0.1),
        tint.set(district.color).lerp(new THREE.Color(0xffffff), 0.22))
      this.rockBatch.frustum(wx, 0.4, wz, 1.15, 0.85, 0.8, 8, side, 0x2b2440)
      this.colliders.push({ x: wx, z: wz, r: 0.8, h: 3.6 })
      this.decorationPositions.push({ kind: 'arch-pillar', x: wx, z: wz, radius: 0.6 })
    }

    // Small, high district sign — readable from the bridge, never a wall
    // in front of the chase camera.
    const sign = this.makeLabel(district.labelKey, district.color, labelFor, 13)
    sign.position.y = 9.6
    group.add(sign)
    this.group.add(group)
  }

  // ── Project title signs (diagonals, never over the stations) ───

  private buildProjectHolograms(labelFor: (key: string) => string): void {
    const projects = districtById('projects')
    const tint = new THREE.Color()
    let index = 0
    for (const sx of [-1, 1]) {
      for (const sz of [-1, 1]) {
        const x = projects.x + sx * 29.7
        const z = projects.z + sz * 29.7
        const color = STATION_COLORS[index % STATION_COLORS.length]
        const group = new THREE.Group()
        group.position.set(x, 0, z)
        group.rotation.y = Math.atan2(projects.x - x, projects.z - z)

        // Slim pedestal at the island diagonal, ~29.9 from the nearest
        // station — the only ground footprint.
        this.rockBatch.frustum(x, 0.55, z, 1.6, 1.1, 1.1, 8, index * 0.7, 0x2b2440)
        this.solidBatch.gem(x, 2.0, z, 0.42, 1.25, 0.42,
          new THREE.Euler(0.1, index, -0.08),
          tint.set(color).lerp(new THREE.Color(0xffffff), 0.25))
        this.colliders.push({ x, z, r: 1.15, h: 3.4 })
        this.decorationPositions.push({ kind: 'hologram-pedestal', x, z, radius: 1.1 })

        // Small floating title sign, high and off to the side. No
        // surrounding rings or projection cone to block the stations.
        const sign = this.makeLabel(`project_title_${index}`, color, labelFor, 8.4)
        sign.position.y = 8.8
        group.add(sign)
        this.bobbers.push({ object: sign, baseY: 8.8, amplitude: 0.3, speed: 0.9, phase: index * 1.7 })

        this.group.add(group)
        index++
      }
    }
  }

  // ── District landmarks ─────────────────────────────────────

  private beamCone(color: number, radius: number, height: number, opacity: number): THREE.Mesh {
    const material = new THREE.MeshBasicMaterial({
      color, transparent: true, opacity, blending: THREE.AdditiveBlending,
      depthWrite: false, side: THREE.DoubleSide, fog: false
    })
    // rotateX(PI): apex at the bottom (the light source), opening upward.
    const cone = new THREE.Mesh(
      new THREE.ConeGeometry(radius, height, 20, 1, true).rotateX(Math.PI), material
    )
    cone.renderOrder = 4
    return cone
  }

  private buildLandmarks(): void {
    this.buildAutomationDome()
    this.buildSkillsTree()
    this.buildVideoScreen()
    this.buildContactOrbit()
    this.buildCentreStones()
  }

  /** Automation: glass dome on a rocky knoll, levitating core, radar sweep. */
  private buildAutomationDome(): void {
    const district = districtById('automation')
    const p = LANDMARK_SPOTS.automation
    const group = new THREE.Group()
    group.position.set(p.x, 0, p.z)
    group.rotation.y = Math.atan2(district.x - p.x, district.z - p.z)
    const tint = new THREE.Color()

    // Rocky knoll + glowing base ring.
    this.rockBatch.frustum(p.x, 1.0, p.z, 10.5, 8.6, 2.0, 18, 0.4, 0x2b2440)
    this.glowBatch.ring(p.x, p.z, 8.9, 9.3, 2.05, tint.set(district.color).multiplyScalar(0.9), 40)

    const dome = new THREE.Mesh(
      new THREE.SphereGeometry(8.2, 28, 14, 0, Math.PI * 2, 0, Math.PI / 2),
      new THREE.MeshStandardMaterial({
        color: 0x7c5cff, emissive: 0x8b5cf6, emissiveIntensity: 0.5,
        transparent: true, opacity: 0.42, roughness: 0.12, metalness: 0.2,
        side: THREE.DoubleSide, depthWrite: false
      })
    )
    dome.position.y = 2.0
    dome.renderOrder = 3
    group.add(dome)

    // Levitating automation core inside the dome.
    const core = new THREE.Mesh(
      new THREE.OctahedronGeometry(2.3, 0),
      new THREE.MeshStandardMaterial({
        color: 0xc4b5fd, emissive: district.color, emissiveIntensity: 1.15,
        flatShading: true, roughness: 0.2, metalness: 0.1
      })
    )
    core.scale.set(0.72, 1.35, 0.72)
    core.position.y = 6.4
    group.add(core)
    this.spinners.push({ object: core, axis: 'y', speed: 0.7, base: 0 })
    this.bobbers.push({ object: core, baseY: 6.4, amplitude: 0.5, speed: 1.1, phase: 0.4 })
    for (let i = 0; i < 2; i++) {
      const ring = new THREE.Mesh(
        new THREE.TorusGeometry(3.0 - i * 0.6, 0.09, 8, 40),
        new THREE.MeshBasicMaterial({ color: i === 0 ? district.color : 0xf8fafc, transparent: true, opacity: 0.8 })
      )
      ring.position.y = 6.4
      ring.rotation.x = Math.PI / 2.4 + i * 0.5
      group.add(ring)
      this.spinners.push({ object: ring, axis: 'z', speed: (i === 0 ? 0.55 : -0.8), base: ring.rotation.z })
    }
    const glow = createGlowSprite(district.color, 9, 0.35)
    glow.position.y = 6.4
    group.add(glow)

    // Radar dish on a crystal mast beside the dome, slowly sweeping.
    const mastX = 10.6
    const mast = new THREE.Mesh(
      new THREE.CylinderGeometry(0.24, 0.5, 7.5, 7),
      new THREE.MeshStandardMaterial({ color: 0x453a6b, emissive: 0x6d28d9, emissiveIntensity: 0.35, roughness: 0.5, metalness: 0.4 })
    )
    mast.position.set(mastX, 3.75, -2)
    mast.castShadow = true
    group.add(mast)
    this.radar = new THREE.Group()
    this.radar.position.set(mastX, 8.1, -2)
    const dish = new THREE.Mesh(
      new THREE.SphereGeometry(3.6, 20, 9, 0, Math.PI * 2, 0, Math.PI / 3),
      new THREE.MeshStandardMaterial({
        color: 0xc4b5fd, emissive: 0x8b5cf6, emissiveIntensity: 0.45,
        roughness: 0.35, metalness: 0.6, side: THREE.DoubleSide
      })
    )
    dish.rotation.x = Math.PI * 0.72
    const tip = new THREE.Mesh(
      new THREE.SphereGeometry(0.36, 10, 8),
      new THREE.MeshBasicMaterial({ color: 0xe9d5ff })
    )
    tip.position.set(0, 1.15, 1.8)
    this.radar.add(dish, tip)
    group.add(this.radar)
    // Radar mast world collider (group faces the district centre).
    const yaw = group.rotation.y
    this.colliders.push({
      x: p.x + Math.cos(yaw) * mastX + Math.sin(yaw) * -2,
      z: p.z - Math.sin(yaw) * mastX + Math.cos(yaw) * -2,
      r: 0.9, h: 8
    })

    // Antenna crystals around the knoll.
    for (let i = 0; i < 5; i++) {
      const a = (i / 5) * Math.PI * 2 + 0.5
      const wx = p.x + Math.cos(a) * 11.4
      const wz = p.z + Math.sin(a) * 11.4
      this.solidBatch.gem(wx, 2.0, wz, 0.5, 2.3, 0.5,
        new THREE.Euler(Math.sin(a) * 0.22, a, -Math.cos(a) * 0.22),
        tint.set(district.color).lerp(new THREE.Color(0xffffff), 0.3))
    }

    this.group.add(group)
    this.colliders.push({ x: p.x, z: p.z, r: 9.2, h: 10.5 })
  }

  /** Skills: a giant knowledge tree — crystal canopy, orbiting rune rings. */
  private buildSkillsTree(): void {
    const district = districtById('skills')
    const p = LANDMARK_SPOTS.skills
    const rng = this.rng
    const tint = new THREE.Color()
    const group = new THREE.Group()
    group.position.set(p.x, 0, p.z)

    // Curved trunk (tapered tube) + root flares + branches, all merged.
    const trunkPoints = [
      new THREE.Vector3(p.x, -0.5, p.z),
      new THREE.Vector3(p.x + 0.8, 7, p.z - 0.5),
      new THREE.Vector3(p.x - 0.6, 14, p.z + 0.7),
      new THREE.Vector3(p.x + 0.4, 21, p.z - 0.3),
      new THREE.Vector3(p.x, 26, p.z)
    ]
    this.rockBatch.tube(trunkPoints, 3.1, 1.15, 0x352a5e, 9)
    for (let i = 0; i < 6; i++) {
      const a = (i / 6) * Math.PI * 2 + 0.4
      this.rockBatch.tube([
        new THREE.Vector3(p.x, 2.6, p.z),
        new THREE.Vector3(p.x + Math.cos(a) * 3.4, 0.9, p.z + Math.sin(a) * 3.4),
        new THREE.Vector3(p.x + Math.cos(a) * 5.6, -0.4, p.z + Math.sin(a) * 5.6)
      ], 0.85, 0.3, 0x2e2452, 6)
    }
    const branchEnds: THREE.Vector3[] = []
    for (let i = 0; i < 7; i++) {
      const a = (i / 7) * Math.PI * 2 + rng() * 0.5
      const reach = 7.5 + rng() * 4.5
      const end = new THREE.Vector3(
        p.x + Math.cos(a) * reach,
        27 + rng() * 5,
        p.z + Math.sin(a) * reach
      )
      branchEnds.push(end)
      this.rockBatch.tube([
        new THREE.Vector3(p.x, 20 + rng() * 4, p.z),
        new THREE.Vector3(p.x + Math.cos(a) * reach * 0.55, 24.5 + rng() * 2, p.z + Math.sin(a) * reach * 0.55),
        end
      ], 0.75, 0.22, 0x3b2d63, 6)
      // Hanging knowledge orbs at the branch tips.
      this.solidBatch.gem(end.x, end.y - 2.1, end.z, 0.55, 0.85, 0.55,
        new THREE.Euler(0, a, 0),
        tint.set(district.color).lerp(new THREE.Color(0xffffff), 0.45))
    }

    // Canopy: cluster of faceted glowing crowns.
    const canopyGeometry = new THREE.IcosahedronGeometry(1, 1)
    const canopyMaterials = [
      new THREE.MeshStandardMaterial({
        color: 0x2f6fd0, emissive: 0x2563eb, emissiveIntensity: 0.55,
        flatShading: true, roughness: 0.5, metalness: 0.1
      }),
      new THREE.MeshStandardMaterial({
        color: 0x1f9d8f, emissive: 0x0d9488, emissiveIntensity: 0.55,
        flatShading: true, roughness: 0.5, metalness: 0.1
      })
    ]
    const crowns: Array<[number, number, number, number]> = [
      [0, 31.5, 0, 8.6], [-6.5, 28.5, 2.5, 6.2], [6.8, 29, -2, 6.6],
      [2.5, 27.5, 6.8, 5.6], [-3, 27, -6.6, 5.8], [0.5, 36, 0.5, 6.4],
      [-8.5, 31, -4, 4.8], [8.8, 32.5, 4.2, 5.0]
    ]
    crowns.forEach(([x, y, z, s], i) => {
      const crown = new THREE.Mesh(canopyGeometry, canopyMaterials[i % 2])
      crown.position.set(x, y, z)
      crown.scale.set(s, s * 0.82, s)
      crown.rotation.y = rng() * Math.PI * 2
      crown.castShadow = true
      group.add(crown)
    })

    // Orbiting rune rings around the canopy.
    for (let i = 0; i < 2; i++) {
      const ring = new THREE.Mesh(
        new THREE.TorusGeometry(9.5 - i * 1.7, 0.11, 8, 56),
        new THREE.MeshBasicMaterial({ color: i === 0 ? district.color : 0x7dd3fc, transparent: true, opacity: 0.75 })
      )
      ring.position.y = 29.5 - i * 2.5
      ring.rotation.x = Math.PI / 2.15 + i * 0.42
      group.add(ring)
      this.spinners.push({ object: ring, axis: 'z', speed: i === 0 ? 0.22 : -0.34, base: 0 })
    }
    const glow = createGlowSprite(district.color, 18, 0.3)
    glow.position.y = 30
    group.add(glow)

    // Giant crystal cluster at the roots.
    for (let i = 0; i < 4; i++) {
      const a = rng() * Math.PI * 2
      const wx = p.x + Math.cos(a) * (4.6 + rng() * 1.6)
      const wz = p.z + Math.sin(a) * (4.6 + rng() * 1.6)
      const s = 1.6 + rng() * 1.5
      this.solidBatch.gem(wx, 1.35 * s, wz, 0.58 * s, 1.72 * s, 0.58 * s,
        new THREE.Euler((rng() - 0.5) * 0.4, a, (rng() - 0.5) * 0.4),
        tint.set(district.color).lerp(new THREE.Color(0xffffff), 0.25))
      this.colliders.push({ x: wx, z: wz, r: 0.62 * s, h: 3.1 * s })
    }

    this.group.add(group)
    this.colliders.push({ x: p.x, z: p.z, r: 3.4, h: 26 })
  }

  /** Video: floating cinema screen on crystal pylons + searchlights. */
  private buildVideoScreen(): void {
    const district = districtById('video')
    const p = LANDMARK_SPOTS.video
    const group = new THREE.Group()
    group.position.set(p.x, 0, p.z)
    group.rotation.y = Math.atan2(district.x - p.x, district.z - p.z)
    const tint = new THREE.Color()

    // Crystal pylons holding the screen aloft.
    const yaw = group.rotation.y
    for (const side of [-1, 1]) {
      const local = { x: side * 8.6, z: -1.5 }
      const wx = p.x + Math.cos(yaw) * local.x + Math.sin(yaw) * local.z
      const wz = p.z - Math.sin(yaw) * local.x + Math.cos(yaw) * local.z
      this.solidBatch.gem(wx, 4.6, wz, 1.05, 5.4, 1.05,
        new THREE.Euler(0.1 * side, yaw, -0.14 * side),
        tint.set(district.color).lerp(new THREE.Color(0xffffff), 0.28))
      this.rockBatch.frustum(wx, 0.6, wz, 2.3, 1.6, 1.2, 8, side, 0x2b2440)
      this.colliders.push({ x: wx, z: wz, r: 1.35, h: 10 })
    }

    // The screen itself, tilted slightly down toward the plaza.
    const screenGroup = new THREE.Group()
    screenGroup.position.set(0, 13.2, 0)
    screenGroup.rotation.x = -0.07
    this.videoScreen = new THREE.MeshBasicMaterial({ map: makeScreenTexture() })
    const screen = new THREE.Mesh(new THREE.PlaneGeometry(20.5, 11.5), this.videoScreen)
    screenGroup.add(screen)
    const back = new THREE.Mesh(
      new THREE.PlaneGeometry(20.5, 11.5),
      new THREE.MeshStandardMaterial({
        color: 0x2b1538, emissive: 0x831843, emissiveIntensity: 0.5,
        roughness: 0.5, metalness: 0.4, side: THREE.BackSide
      })
    )
    back.position.z = -0.18
    screenGroup.add(back)
    // Neon frame + marquee orbs (merged locally, one mesh).
    const frameBatch = new Batch()
    const frameColor = new THREE.Color(district.color)
    frameBatch.box(0, 6.05, -0.05, 21.6, 0.55, 0.5, new THREE.Euler(), frameColor)
    frameBatch.box(0, -6.05, -0.05, 21.6, 0.55, 0.5, new THREE.Euler(), frameColor)
    frameBatch.box(-10.55, 0, -0.05, 0.55, 12.6, 0.5, new THREE.Euler(), frameColor)
    frameBatch.box(10.55, 0, -0.05, 0.55, 12.6, 0.5, new THREE.Euler(), frameColor)
    for (let i = 0; i < 11; i++) {
      frameBatch.gem(-9.5 + i * 1.9, 6.85, 0, 0.3, 0.42, 0.3,
        new THREE.Euler(), tint.set(i % 2 === 0 ? 0xfbcfe8 : district.color))
    }
    const frame = frameBatch.build(new THREE.MeshBasicMaterial({ vertexColors: true }))
    screenGroup.add(frame)
    const glow = createGlowSprite(district.color, 16, 0.24)
    glow.position.z = 1.5
    screenGroup.add(glow)
    group.add(screenGroup)
    this.bobbers.push({ object: screenGroup, baseY: 13.2, amplitude: 0.45, speed: 0.65, phase: 1.2 })

    // Two searchlight beams sweeping from the pylon tops.
    this.videoBeams = []
    for (const side of [-1, 1]) {
      const pivot = new THREE.Group()
      pivot.position.set(side * 8.6, 10.3, -1.5)
      const beam = this.beamCone(0xf9a8d4, 2.6, 42, 0.08)
      beam.position.y = 24 // apex sits on the pivot, opening upward
      pivot.add(beam)
      const lamp = new THREE.Mesh(
        new THREE.SphereGeometry(0.55, 10, 8),
        new THREE.MeshBasicMaterial({ color: 0xfbcfe8 })
      )
      pivot.add(lamp)
      pivot.rotation.z = side * 0.38
      group.add(pivot)
      this.videoBeams.push(pivot)
    }

    this.group.add(group)
  }

  /** Contact: orbital rings around a levitating crystal over a stone circle. */
  private buildContactOrbit(): void {
    const district = districtById('contact')
    const p = LANDMARK_SPOTS.contact
    const group = new THREE.Group()
    group.position.set(p.x, 0, p.z)
    const tint = new THREE.Color()

    // Stone circle with gaps the car can slip through.
    for (let i = 0; i < 8; i++) {
      const a = (i / 8) * Math.PI * 2 + 0.39
      const wx = p.x + Math.cos(a) * 6.8
      const wz = p.z + Math.sin(a) * 6.8
      const h = 3.4 + (i % 3) * 0.9
      this.rockBatch.box(wx, h / 2, wz, 1.5, h, 0.9,
        new THREE.Euler(Math.sin(a) * 0.09, -a, Math.cos(a) * 0.09), 0x334155)
      this.solidBatch.gem(wx, h + 0.55, wz, 0.34, 0.6, 0.34,
        new THREE.Euler(0, a, 0),
        tint.set(district.color).lerp(new THREE.Color(0xffffff), 0.35))
      this.colliders.push({ x: wx, z: wz, r: 0.95, h })
    }
    this.glowBatch.ring(p.x, p.z, 6.2, 6.55, 0.09, tint.set(district.color).multiplyScalar(0.85), 44)
    this.rockBatch.frustum(p.x, 0.75, p.z, 3.1, 2.2, 1.5, 10, 0.3, 0x2b2440)
    this.colliders.push({ x: p.x, z: p.z, r: 2.5, h: 1.6 })

    // Levitating core crystal + beam to the sky.
    const core = new THREE.Mesh(
      new THREE.OctahedronGeometry(2.6, 0),
      new THREE.MeshStandardMaterial({
        color: 0xa7f3d0, emissive: district.color, emissiveIntensity: 1.2,
        flatShading: true, roughness: 0.2, metalness: 0.1
      })
    )
    core.scale.set(0.7, 1.45, 0.7)
    core.position.y = 11.5
    group.add(core)
    this.spinners.push({ object: core, axis: 'y', speed: 0.6, base: 0 })
    this.bobbers.push({ object: core, baseY: 11.5, amplitude: 0.7, speed: 0.85, phase: 2.1 })
    const beam = this.beamCone(district.color, 2.8, 52, 0.07)
    beam.position.y = 42
    group.add(beam)
    const glow = createGlowSprite(district.color, 12, 0.38)
    glow.position.y = 11.5
    group.add(glow)
    const beaconMaterial = new THREE.MeshBasicMaterial({ color: 0xa7f3d0 })
    this.beaconMaterials.push({ material: beaconMaterial, base: new THREE.Color(0xa7f3d0) })
    const beacon = new THREE.Mesh(new THREE.SphereGeometry(0.8, 12, 10), beaconMaterial)
    beacon.position.y = 16.4
    group.add(beacon)
    this.bobbers.push({ object: beacon, baseY: 16.4, amplitude: 0.7, speed: 0.85, phase: 2.1 })

    // Three orbital rings with rider orbs, each on its own axis.
    const ringSpecs: Array<{ radius: number; tilt: number; speed: number; color: number }> = [
      { radius: 5.2, tilt: Math.PI / 2.7, speed: 0.5, color: district.color },
      { radius: 6.4, tilt: Math.PI / 1.9, speed: -0.36, color: 0x7dd3fc },
      { radius: 7.6, tilt: Math.PI / 3.4, speed: 0.27, color: 0xf8fafc }
    ]
    ringSpecs.forEach((spec, i) => {
      const orbit = new THREE.Group()
      orbit.position.y = 11.5
      orbit.rotation.x = spec.tilt
      orbit.rotation.z = i * 0.7
      const ring = new THREE.Mesh(
        new THREE.TorusGeometry(spec.radius, 0.15, 8, 52),
        new THREE.MeshBasicMaterial({ color: spec.color, transparent: true, opacity: 0.85 })
      )
      ring.rotation.x = Math.PI / 2
      orbit.add(ring)
      const orbBatch = new Batch()
      for (let k = 0; k < 3; k++) {
        const a = (k / 3) * Math.PI * 2 + i
        orbBatch.gem(
          Math.cos(a) * spec.radius, 0, Math.sin(a) * spec.radius,
          0.55, 0.88, 0.55, new THREE.Euler(0, a, 0), spec.color
        )
      }
      orbit.add(orbBatch.build(new THREE.MeshBasicMaterial({ vertexColors: true })))
      group.add(orbit)
      this.spinners.push({ object: orbit, axis: 'y', speed: spec.speed, base: 0 })
      this.bobbers.push({ object: orbit, baseY: 11.5, amplitude: 0.7, speed: 0.85, phase: 2.1 })
    })

    this.group.add(group)
  }

  /** Standing crystals around the central island rim (spoke gaps kept open). */
  private buildCentreStones(): void {
    const tint = new THREE.Color()
    const spokeAngles = CITY_DISTRICTS.map(d => Math.atan2(d.z, d.x))
    const arenaAngle = Math.atan2(DRIFT_ARENA.z, DRIFT_ARENA.x)
    for (let i = 0; i < 16; i++) {
      const a = (i / 16) * Math.PI * 2 + 0.14
      const nearSpoke = spokeAngles.some(sa => Math.abs(Math.atan2(Math.sin(a - sa), Math.cos(a - sa))) < 0.38)
      const nearArena = Math.abs(Math.atan2(Math.sin(a - arenaAngle), Math.cos(a - arenaAngle))) < 0.46
      if (nearSpoke || nearArena) continue
      const r = 39
      const x = Math.cos(a) * r
      const z = Math.sin(a) * r
      if (Math.hypot(x - DRIFT_ARENA.x, z - DRIFT_ARENA.z) < DRIFT_ARENA.radius + 3) continue
      const s = 0.9 + (i % 4) * 0.22
      this.decorationPositions.push({ kind: 'centre-stone', x, z, radius: 0.6 * s })
      this.solidBatch.gem(x, 1.3 * s, z, 0.6 * s, 1.75 * s, 0.6 * s,
        new THREE.Euler(Math.sin(a) * 0.18, a, -Math.cos(a) * 0.18),
        tint.set(0x5268ff).lerp(new THREE.Color(0x7dd3fc), (i % 5) / 5).lerp(new THREE.Color(0xffffff), 0.2))
      this.rockBatch.frustum(x, 0.4, z, 1.15, 0.85, 0.8, 7, a, 0x2b2440)
      this.colliders.push({ x, z, r: 0.75, h: 3.2 * s })
    }
  }

  // ── Checkpoint markers (flat rings, slim side pillars) ─────

  private buildCheckpointGates(): void {
    const tint = new THREE.Color()
    CHECKPOINTS.forEach((checkpoint, index) => {
      const district = districtById(checkpoint.districtId)
      const isFinish = index === CHECKPOINTS.length - 1
      const isStart = index === 0
      // Marker faces along the approach direction (centre → district); the
      // start marker faces +Z, the car's spawn heading.
      const dir = isStart ? { x: 0, z: 1 } : outward(district)
      const group = new THREE.Group()
      group.position.set(checkpoint.x, 0, checkpoint.z)
      group.rotation.y = Math.atan2(dir.x, dir.z)

      const material = new THREE.MeshStandardMaterial({
        color: district.color, emissive: district.color, emissiveIntensity: 0.35,
        roughness: 0.3, metalness: 0.4, transparent: true, opacity: 0.92
      })
      // Flat ground ring only — no vertical hoop over the route. The ring
      // pulses (scale) while this checkpoint is active.
      const ring = new THREE.Mesh(
        new THREE.TorusGeometry(checkpoint.radius, 0.16, 6, 56).rotateX(Math.PI / 2),
        material
      )
      ring.position.y = 0.14
      group.add(ring)
      const innerRing = new THREE.Mesh(
        new THREE.TorusGeometry(checkpoint.radius * 0.72, 0.09, 6, 48).rotateX(Math.PI / 2),
        material
      )
      innerRing.position.y = 0.12
      group.add(innerRing)

      // Slim crystal pillars well to the sides (13.5 off centre).
      for (const side of [-1, 1]) {
        const wx = checkpoint.x + dir.z * side * 13.5
        const wz = checkpoint.z - dir.x * side * 13.5
        this.solidBatch.gem(wx, 1.9, wz, 0.5, 2.1, 0.5,
          new THREE.Euler(dir.x * side * 0.1, 0, -dir.z * side * 0.1),
          tint.set(district.color).lerp(new THREE.Color(0xffffff), 0.25))
        this.rockBatch.frustum(wx, 0.4, wz, 1.15, 0.85, 0.8, 8, side * 0.6, 0x2b2440)
        this.colliders.push({ x: wx, z: wz, r: 0.8, h: 4 })
        this.decorationPositions.push({ kind: 'checkpoint-pillar', x: wx, z: wz, radius: 0.6 })
      }

      // Guidance beam, only lit for the active checkpoint.
      const beamMaterial = new THREE.MeshBasicMaterial({
        color: district.color, transparent: true, opacity: 0,
        blending: THREE.AdditiveBlending, depthWrite: false,
        side: THREE.DoubleSide, fog: false
      })
      const beam = new THREE.Mesh(
        new THREE.CylinderGeometry(1.3, 0.6, 36, 14, 1, true),
        beamMaterial
      )
      beam.position.y = 21
      beam.visible = false
      beam.renderOrder = 4
      group.add(beam)

      const glow = createGlowSprite(district.color, 6, 0.28)
      glow.position.y = 5.5
      group.add(glow)

      if (isFinish) {
        // Chequered finish strip painted flat on the ground.
        const strip = new THREE.Mesh(
          new THREE.PlaneGeometry(11, 1.6).rotateX(-Math.PI / 2),
          new THREE.MeshBasicMaterial({ map: makeCheckerTexture(), transparent: true, opacity: 0.9 })
        )
        strip.position.y = 0.16
        strip.renderOrder = 2
        group.add(strip)
      }

      this.group.add(group)
      this.gates.push({
        group, ring, material, beam, beamMaterial, glow,
        baseColor: new THREE.Color(district.color)
      })
    })
  }

  // ── Drift arena ────────────────────────────────────────────

  private buildDriftArena(): void {
    const { x, z, radius } = DRIFT_ARENA
    const group = new THREE.Group()
    group.position.set(x, 0, z)

    this.arenaDiscMaterial = new THREE.MeshBasicMaterial({
      color: 0xf59e0b, transparent: true, opacity: 0.07,
      blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide
    })
    const disc = new THREE.Mesh(new THREE.CircleGeometry(radius, 48).rotateX(-Math.PI / 2), this.arenaDiscMaterial)
    disc.position.y = 0.09
    disc.renderOrder = 1
    group.add(disc)

    this.arenaRingMaterial = new THREE.MeshBasicMaterial({
      color: 0xf59e0b, transparent: true, opacity: 0.4
    })
    const ring = new THREE.Mesh(
      new THREE.TorusGeometry(radius, 0.17, 8, 64).rotateX(Math.PI / 2),
      this.arenaRingMaterial
    )
    ring.position.y = 0.14
    group.add(ring)
    const innerRing = new THREE.Mesh(
      new THREE.TorusGeometry(radius * 0.55, 0.1, 6, 48).rotateX(Math.PI / 2),
      this.arenaRingMaterial
    )
    innerRing.position.y = 0.12
    group.add(innerRing)

    // Rotating dashed ring, only visible while the arena is active.
    const dashBatch = new Batch()
    const dashColor = new THREE.Color(0xfbbf24)
    for (let i = 0; i < 18; i++) {
      const a = (i / 18) * Math.PI * 2
      dashBatch.flatQuad(
        Math.cos(a) * (radius + 1.1), Math.sin(a) * (radius + 1.1),
        { x: -Math.sin(a), z: Math.cos(a) }, 2.4, 0.5, 0, dashColor
      )
    }
    this.arenaDashRing = dashBatch.build(new THREE.MeshBasicMaterial({
      vertexColors: true, transparent: true, opacity: 0,
      blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide
    }))
    this.arenaDashRing.position.y = 0.13
    this.arenaDashRing.renderOrder = 2
    group.add(this.arenaDashRing)

    // Small amber crystals just outside the circle (no colliders: the arena
    // must stay fully open; they sit beyond the drift radius).
    const tint = new THREE.Color()
    for (let i = 0; i < 6; i++) {
      const a = (i / 6) * Math.PI * 2 + 0.26
      this.solidBatch.gem(
        x + Math.cos(a) * (radius + 2.6), 0.7, z + Math.sin(a) * (radius + 2.6),
        0.3, 0.8, 0.3, new THREE.Euler(Math.sin(a) * 0.2, a, -Math.cos(a) * 0.2),
        tint.set(0xf59e0b).lerp(new THREE.Color(0xffffff), 0.3)
      )
    }

    this.group.add(group)
  }

  /**
   * Light up / dim the drift arena. Active: bright amber rings, rotating
   * dashed halo, pulsing disc. Inactive: faint outline so drivers can still
   * find it. Safe to call every frame; reduced motion freezes the motion
   * but keeps the active state clearly lit.
   */
  public setDriftArenaActive(active: boolean): void {
    this.arenaActive = active
    if (this.arenaRingMaterial) this.arenaRingMaterial.opacity = active ? 0.95 : 0.4
    if (this.arenaDiscMaterial) this.arenaDiscMaterial.opacity = active ? 0.16 : 0.07
    if (this.arenaDashRing) {
      const material = this.arenaDashRing.material as THREE.MeshBasicMaterial
      material.opacity = active ? 0.9 : 0
    }
  }

  // ── Crystal hunt ───────────────────────────────────────────

  private buildCrystalHunt(): void {
    const crystalGeometry = new THREE.OctahedronGeometry(1, 0)
    CRYSTAL_HUNT_SPOTS.forEach((spot, index) => {
      const group = new THREE.Group()
      group.position.set(spot.x, 0, spot.z)

      const material = new THREE.MeshStandardMaterial({
        color: spot.color, emissive: spot.color, emissiveIntensity: 1.05,
        flatShading: true, roughness: 0.18, metalness: 0.1,
        transparent: true, opacity: 0.96
      })
      const crystal = new THREE.Mesh(crystalGeometry, material)
      crystal.scale.set(0.55, 1.25, 0.55)
      crystal.position.y = 1.65
      crystal.castShadow = true
      group.add(crystal)

      const ringMaterial = new THREE.MeshBasicMaterial({
        color: spot.color, transparent: true, opacity: 0.85,
        blending: THREE.AdditiveBlending, depthWrite: false
      })
      const ring = new THREE.Mesh(
        new THREE.TorusGeometry(1.45, 0.09, 6, 32).rotateX(Math.PI / 2),
        ringMaterial
      )
      ring.position.y = 0.16
      ring.renderOrder = 2
      group.add(ring)

      const glow = createGlowSprite(spot.color, 4.2, 0.4)
      glow.position.y = 1.65
      group.add(glow)

      // Tiny satellite shards around the main crystal, merged into one mesh
      // sharing its material (so they dim together when collected).
      const shardBatch = new Batch()
      for (let i = 0; i < 3; i++) {
        const a = (i / 3) * Math.PI * 2 + index
        shardBatch.gem(
          Math.cos(a) * 1.15, 1.0 + (i % 2) * 0.55, Math.sin(a) * 1.15,
          0.15, 0.34, 0.15, new THREE.Euler(0.2, a, -0.15), 0xffffff
        )
      }
      group.add(shardBatch.build(material))

      this.group.add(group)
      this.crystalMeshes.push(group)
      this.crystalVisuals.push({
        group, crystal, material, ringMaterial, glow,
        baseColor: new THREE.Color(spot.color),
        collected: false,
        phase: index * 1.31
      })
    })
  }

  /**
   * Mark a crystal-hunt crystal collected (dim, shrunk, glow/ring off) or
   * restore it. Index matches CRYSTAL_HUNT_SPOTS / crystalMeshes.
   * Out-of-range indices are ignored.
   */
  public setCrystalCollected(index: number, collected: boolean): void {
    const visual = this.crystalVisuals[index]
    if (!visual) return
    visual.collected = collected
    if (collected) {
      visual.material.color.copy(visual.baseColor).lerp(new THREE.Color(0x64748b), 0.75)
      visual.material.emissive.copy(visual.baseColor).multiplyScalar(0.12)
      visual.material.emissiveIntensity = 0.4
      visual.material.opacity = 0.28
      visual.crystal.scale.set(0.34, 0.75, 0.34)
      visual.crystal.position.y = 1.0
      visual.ringMaterial.opacity = 0.14
      visual.glow.visible = false
    } else {
      visual.material.color.copy(visual.baseColor)
      visual.material.emissive.copy(visual.baseColor)
      visual.material.emissiveIntensity = 1.05
      visual.material.opacity = 0.96
      visual.crystal.scale.set(0.55, 1.25, 0.55)
      visual.crystal.position.y = 1.65
      visual.ringMaterial.opacity = 0.85
      visual.glow.visible = true
    }
  }

  // ── Light waterfalls ───────────────────────────────────────

  private buildWaterfalls(): void {
    const rng = this.rng
    this.waterfallTexture = makeWaterfallTexture(rng)
    const positions: number[] = []
    const colors: number[] = []
    const uvs: number[] = []
    const indices: number[] = []
    const tint = new THREE.Color()
    const white = new THREE.Color(0xffffff)

    for (const island of ISLANDS) {
      // Forbidden rim angles: bridge landings (approach directions) and the
      // landmark, so falls never pour across a deck or a landmark.
      const forbidden: number[] = []
      if (island.districtId === 'centre') {
        for (const d of CITY_DISTRICTS) forbidden.push(Math.atan2(d.z, d.x))
      } else {
        const district = districtById(island.districtId)
        const approach = approachPoint(district)
        forbidden.push(Math.atan2(approach.z - island.z, approach.x - island.x))
        const landmark = LANDMARK_SPOTS[island.districtId as keyof typeof LANDMARK_SPOTS]
        if (landmark) forbidden.push(Math.atan2(landmark.z - island.z, landmark.x - island.x))
        // Ring-bridge landings share the approach point, already covered.
      }
      const wanted = this.counts.waterfallsPerIsland + (island.districtId === 'projects' ? 1 : 0)
      let placedFalls = 0
      for (let attempt = 0; attempt < 60 && placedFalls < wanted; attempt++) {
        const angle = rng() * Math.PI * 2
        const tooClose = forbidden.some(f =>
          Math.abs(Math.atan2(Math.sin(angle - f), Math.cos(angle - f))) < 0.55)
        if (tooClose) continue
        forbidden.push(angle)
        placedFalls++

        const width = 3.2 + rng() * 3.4
        const length = island.depth * (0.72 + rng() * 0.3)
        const rimR = island.radius * rimFactor(island, angle)
        const dirX = Math.cos(angle)
        const dirZ = Math.sin(angle)
        const tanX = -dirZ
        const tanZ = dirX
        tint.set(island.color).lerp(white, 0.45)
        // Two crossed sheets (tangent + radial) so the fall reads from
        // every driving angle. Each sheet curves slightly outward.
        for (const sheet of [0, 1]) {
          const sheetWidth = sheet === 0 ? width : width * 0.55
          const base = positions.length / 3
          const rows = 6
          for (let row = 0; row <= rows; row++) {
            const t = row / rows
            const out = rimR * (0.97 + t * 0.10)
            const y = -0.6 - t * length
            const cx = island.x + dirX * out
            const cz = island.z + dirZ * out
            const spread = sheetWidth * (0.75 + t * 0.55) / 2
            const ox = sheet === 0 ? tanX : dirX
            const oz = sheet === 0 ? tanZ : dirZ
            positions.push(cx - ox * spread, y, cz - oz * spread)
            positions.push(cx + ox * spread, y, cz + oz * spread)
            colors.push(tint.r, tint.g, tint.b, tint.r, tint.g, tint.b)
            uvs.push(0, t * 2.2, 1, t * 2.2)
          }
          for (let row = 0; row < rows; row++) {
            const a = base + row * 2
            indices.push(a, a + 1, a + 2, a + 1, a + 3, a + 2)
          }
        }
        // Mist pool where the fall dissolves into the void (merged glow).
        this.glowBatch.disc(
          island.x + dirX * rimR * 1.08, island.z + dirZ * rimR * 1.08,
          width * 1.7, -0.6 - length,
          tint.set(island.color).multiplyScalar(0.30), 18
        )
      }
    }

    const geometry = new THREE.BufferGeometry()
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3))
    geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3))
    geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2))
    geometry.setIndex(indices)
    const falls = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({
      map: this.waterfallTexture, vertexColors: true, transparent: true, opacity: 0.62,
      blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide
    }))
    falls.frustumCulled = false
    falls.renderOrder = 3
    this.group.add(falls)
  }

  // ── Sky: aurora, stars, moon, cloud sea ───────────────────

  private buildSky(): void {
    const rng = this.rng

    // Aurora curtains: wide arcs high above the archipelago.
    const auroraTexture = makeAuroraTexture(rng)
    const auroraSpecs = [
      { radius: 640, y: 210, height: 150, color: 0x2dd4bf, arc: 2.4, start: -0.4 },
      { radius: 700, y: 260, height: 180, color: 0xa78bfa, arc: 2.0, start: 1.9 },
      { radius: 590, y: 175, height: 120, color: 0xf472b6, arc: 1.7, start: 3.6 },
      { radius: 740, y: 310, height: 200, color: 0x38bdf8, arc: 2.6, start: 5.0 }
    ]
    this.auroraMaterials = []
    auroraSpecs.slice(0, this.counts.auroraBands).forEach((spec, bandIndex) => {
      const segments = 56
      const positions: number[] = []
      const uvs: number[] = []
      const indices: number[] = []
      for (let i = 0; i <= segments; i++) {
        const t = i / segments
        const angle = spec.start + t * spec.arc
        const wave = Math.sin(t * Math.PI * 3 + bandIndex * 1.7) * 26
        const x = Math.cos(angle) * spec.radius
        const z = Math.sin(angle) * spec.radius
        positions.push(x, spec.y + wave, z)
        positions.push(x, spec.y + wave + spec.height, z)
        uvs.push(t * 3, 0, t * 3, 1)
      }
      for (let i = 0; i < segments; i++) {
        const a = i * 2
        indices.push(a, a + 1, a + 2, a + 1, a + 3, a + 2)
      }
      const geometry = new THREE.BufferGeometry()
      geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3))
      geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2))
      geometry.setIndex(indices)
      const texture = auroraTexture.clone()
      texture.wrapS = THREE.RepeatWrapping
      texture.needsUpdate = true
      const material = new THREE.MeshBasicMaterial({
        map: texture, color: spec.color, transparent: true, opacity: 0.5,
        blending: THREE.AdditiveBlending, depthWrite: false,
        side: THREE.DoubleSide, fog: false
      })
      this.auroraMaterials.push(material)
      const band = new THREE.Mesh(geometry, material)
      band.frustumCulled = false
      band.renderOrder = -1
      this.group.add(band)
    })

    // Stars all around (the void below is sky too).
    const starCount = this.counts.stars
    const starPositions = new Float32Array(starCount * 3)
    const starColors = new Float32Array(starCount * 3)
    const starColor = new THREE.Color()
    const starPalette = [0xffffff, 0xbfdbfe, 0xfbcfe8, 0xa7f3d0, 0xfde68a]
    for (let i = 0; i < starCount; i++) {
      const theta = rng() * Math.PI * 2
      const phi = Math.acos(rng() * 2 - 1)
      const r = 760 + rng() * 140
      starPositions[i * 3] = r * Math.sin(phi) * Math.cos(theta)
      starPositions[i * 3 + 1] = r * Math.cos(phi) * 0.72
      starPositions[i * 3 + 2] = r * Math.sin(phi) * Math.sin(theta)
      starColor.set(starPalette[Math.floor(rng() * starPalette.length)])
        .multiplyScalar(0.45 + rng() * 0.55)
      starColors[i * 3] = starColor.r
      starColors[i * 3 + 1] = starColor.g
      starColors[i * 3 + 2] = starColor.b
    }
    const starGeometry = new THREE.BufferGeometry()
    starGeometry.setAttribute('position', new THREE.BufferAttribute(starPositions, 3))
    starGeometry.setAttribute('color', new THREE.BufferAttribute(starColors, 3))
    this.starsMaterial = new THREE.PointsMaterial({
      size: 2.1, sizeAttenuation: false, map: getGlowTexture(), vertexColors: true,
      transparent: true, opacity: 0.9, blending: THREE.AdditiveBlending,
      depthWrite: false, fog: false
    })
    const stars = new THREE.Points(starGeometry, this.starsMaterial)
    stars.frustumCulled = false
    stars.renderOrder = -2
    this.group.add(stars)

    // Ringed moon.
    const moon = new THREE.Mesh(
      new THREE.SphereGeometry(42, 28, 20),
      new THREE.MeshBasicMaterial({ map: makeMoonTexture(rng), fog: false })
    )
    moon.position.set(-450, 330, -660)
    const moonRing = new THREE.Mesh(
      new THREE.TorusGeometry(66, 1.6, 6, 72),
      new THREE.MeshBasicMaterial({
        color: 0x93c5fd, transparent: true, opacity: 0.4,
        blending: THREE.AdditiveBlending, depthWrite: false, fog: false
      })
    )
    moonRing.position.copy(moon.position)
    moonRing.rotation.set(Math.PI / 2.4, 0.4, 0.2)
    const moonGlow = createGlowSprite(0xc7d2fe, 240, 0.5, false)
    moonGlow.position.copy(moon.position)
    this.group.add(moon, moonRing, moonGlow)

    // Nebula cloud-sea disc far below + instanced cloud puffs.
    const sea = new THREE.Mesh(
      new THREE.CircleGeometry(760, 48).rotateX(-Math.PI / 2),
      new THREE.MeshBasicMaterial({
        map: makeCloudSeaTexture(rng), transparent: true, opacity: 0.95,
        depthWrite: false, fog: false
      })
    )
    sea.position.y = -92
    sea.renderOrder = -3
    this.group.add(sea)

    const cloudGeometry = new THREE.IcosahedronGeometry(1, 1)
    this.clouds = new THREE.InstancedMesh(
      cloudGeometry,
      new THREE.MeshBasicMaterial({
        color: 0xffffff, transparent: true, opacity: 0.15,
        depthWrite: false, fog: false
      }),
      this.counts.clouds
    )
    const dummy = new THREE.Object3D()
    const cloudColor = new THREE.Color()
    const cloudPalette = [0x8b7fd4, 0x5f7fd9, 0xc084c8, 0x4f9db8, 0x7a6fd0]
    for (let i = 0; i < this.counts.clouds; i++) {
      const angle = rng() * Math.PI * 2
      const high = rng() < 0.22
      const dist = high ? 400 + rng() * 260 : 90 + rng() * 520
      dummy.position.set(
        Math.cos(angle) * dist,
        high ? 34 + rng() * 46 : -58 - rng() * 34,
        Math.sin(angle) * dist
      )
      dummy.rotation.set(0, rng() * Math.PI * 2, 0)
      dummy.scale.set(20 + rng() * 34, 3.6 + rng() * 4.4, 13 + rng() * 20)
      dummy.updateMatrix()
      this.clouds.setMatrixAt(i, dummy.matrix)
      this.clouds.setColorAt(i, cloudColor.set(cloudPalette[Math.floor(rng() * cloudPalette.length)]))
    }
    this.clouds.instanceMatrix.needsUpdate = true
    if (this.clouds.instanceColor) this.clouds.instanceColor.needsUpdate = true
    this.clouds.frustumCulled = false
    this.clouds.renderOrder = -1
    this.group.add(this.clouds)
  }

  // ── Ambient life: drones, sky-skiffs, whales & sail-boats ──

  private buildTraffic(): void {
    const rng = this.rng
    let start = 0
    for (const s of BRIDGES.loop) {
      this.trafficPath.push({ a: s.a, b: s.b, dir: s.dir, length: s.length, start })
      start += s.length
    }
    this.trafficTotal = start

    // Sky-skiffs gliding above the ring bridges (well over the car).
    const skiffBatch = new Batch()
    skiffBatch.box(0, 0, 0, 1.9, 0.5, 4.4, new THREE.Euler(), 0x334155)
    skiffBatch.box(0, 0.42, -0.3, 1.4, 0.45, 2.0, new THREE.Euler(), 0x1e293b)
    skiffBatch.gem(0, 0.95, -1.2, 0.34, 0.85, 0.34, new THREE.Euler(), 0x7dd3fc)
    skiffBatch.box(0, 0.05, 2.25, 1.95, 0.16, 0.3, new THREE.Euler(), 0xf8fafc)
    skiffBatch.box(-1.5, 0.1, -1.6, 1.6, 0.12, 1.1, new THREE.Euler(0, 0.35, 0.18), 0x475569)
    skiffBatch.box(1.5, 0.1, -1.6, 1.6, 0.12, 1.1, new THREE.Euler(0, -0.35, -0.18), 0x475569)
    const skiffGeometryMesh = skiffBatch.build(new THREE.MeshStandardMaterial({
      vertexColors: true, roughness: 0.35, metalness: 0.7, side: THREE.DoubleSide
    }))
    for (let i = 0; i < this.counts.skiffs; i++) {
      const group = new THREE.Group()
      const body = new THREE.Mesh(skiffGeometryMesh.geometry, skiffGeometryMesh.material)
      body.castShadow = true
      const accent = CITY_DISTRICTS[i % CITY_DISTRICTS.length].color
      const underglow = createGlowSprite(accent, 5.4, 0.42)
      underglow.position.y = -0.6
      group.add(body, underglow)
      group.position.y = 6.5
      this.group.add(group)
      const forward = i % 2 === 0
      this.skiffs.push({
        group,
        distance: (i / this.counts.skiffs) * this.trafficTotal,
        speed: (forward ? 1 : -1) * (12 + rng() * 6),
        lane: forward ? 3.4 : -3.4,
        bobPhase: rng() * Math.PI * 2
      })
    }
    this.placeSkiffs(0)

    // One drone per district (fewer on low), orbiting above the plaza.
    CITY_DISTRICTS.slice(0, this.counts.drones).forEach((district, i) => {
      const group = new THREE.Group()
      const body = new THREE.Mesh(
        new THREE.OctahedronGeometry(0.95, 0),
        new THREE.MeshStandardMaterial({
          color: 0x1e293b, emissive: district.color, emissiveIntensity: 0.55,
          flatShading: true, roughness: 0.3, metalness: 0.7
        })
      )
      body.scale.set(0.8, 1.15, 0.8)
      const ring = new THREE.Mesh(
        new THREE.TorusGeometry(1.4, 0.08, 8, 28).rotateX(Math.PI / 2),
        new THREE.MeshBasicMaterial({ color: district.color })
      )
      const glow = createGlowSprite(district.color, 4.4, 0.5)
      group.add(body, ring, glow)
      this.group.add(group)
      this.drones.push({
        group,
        centre: { x: district.x, z: district.z },
        radius: district.id === 'projects' ? 42 : 28 + i * 1.5,
        height: 24 + i * 2.2,
        speed: (i % 2 === 0 ? 1 : -1) * (0.15 + rng() * 0.08),
        phase: rng() * Math.PI * 2
      })
    })
    this.placeDrones(0)

    // Sky-whales and sail-boats on slow, high circuits — pure scenery.
    for (let i = 0; i < this.counts.skyFauna; i++) {
      const isWhale = i % 2 === 0
      const built = isWhale ? this.buildSkyWhale(i) : this.buildSailBoat(i)
      this.group.add(built.group)
      this.skyFauna.push({
        group: built.group,
        tail: built.tail,
        radius: 255 + i * 38 + rng() * 30,
        height: 56 + i * 11 + rng() * 10,
        speed: (i % 2 === 0 ? 1 : -1) * (0.021 + rng() * 0.012),
        phase: rng() * Math.PI * 2,
        bobPhase: rng() * Math.PI * 2
      })
    }
    this.placeSkyFauna(0)
  }

  private buildSkyWhale(index: number): { group: THREE.Group; tail: THREE.Object3D } {
    const palette = [0x4c3a8f, 0x2b5f8a, 0x6d3a7a, 0x2f7a72]
    const bodyColor = palette[index % palette.length]
    const batch = new Batch()
    // Body: stretched faceted ellipsoid approximated by stacked gems.
    batch.gem(0, 0, 1.2, 2.1, 1.75, 4.6, new THREE.Euler(), bodyColor)
    batch.gem(0, -0.55, 1.4, 1.75, 1.15, 3.9, new THREE.Euler(),
      new THREE.Color(bodyColor).lerp(new THREE.Color(0xf8fafc), 0.45))
    // Pectoral fins.
    batch.box(-2.9, -0.7, 2.2, 3.4, 0.28, 1.5, new THREE.Euler(0.15, 0.5, 0.4), bodyColor)
    batch.box(2.9, -0.7, 2.2, 3.4, 0.28, 1.5, new THREE.Euler(0.15, -0.5, -0.4), bodyColor)
    // Dorsal crystal + glowing eye dots + belly light strip.
    batch.gem(0, 2.15, 0.4, 0.55, 1.5, 0.55, new THREE.Euler(-0.25, 0, 0), 0x7dd3fc)
    batch.gem(-1.55, 0.45, 4.6, 0.2, 0.2, 0.2, new THREE.Euler(), 0xf8fafc)
    batch.gem(1.55, 0.45, 4.6, 0.2, 0.2, 0.2, new THREE.Euler(), 0xf8fafc)
    batch.box(0, -1.55, 1.2, 0.5, 0.22, 5.6, new THREE.Euler(), 0xa5f3fc)
    const whaleMaterial = new THREE.MeshStandardMaterial({
      vertexColors: true, flatShading: true, roughness: 0.55, metalness: 0.15,
      emissive: 0x1c1440, emissiveIntensity: 0.5, side: THREE.DoubleSide
    })
    const body = batch.build(whaleMaterial)
    const group = new THREE.Group()
    group.add(body)

    // Tail fluke on its own pivot for the swimming sway.
    const tailBatch = new Batch()
    tailBatch.gem(0, 0, -1.6, 0.95, 0.8, 2.1, new THREE.Euler(), bodyColor)
    tailBatch.box(-2.2, 0.25, -3.6, 4.2, 0.3, 1.7, new THREE.Euler(0, 0.55, 0.22), bodyColor)
    tailBatch.box(2.2, 0.25, -3.6, 4.2, 0.3, 1.7, new THREE.Euler(0, -0.55, -0.22), bodyColor)
    const tail = tailBatch.build(whaleMaterial)
    const tailPivot = new THREE.Group()
    tailPivot.position.set(0, 0.1, -3.2)
    tailPivot.add(tail)
    group.add(tailPivot)

    const glow = createGlowSprite(0x7dd3fc, 13, 0.3)
    glow.position.y = -2.4
    group.add(glow)
    group.scale.setScalar(1.25)
    return { group, tail: tailPivot }
  }

  private buildSailBoat(index: number): { group: THREE.Group; tail: null } {
    const palette = [0x7a4a2b, 0x4a3a7a, 0x2b5f6d, 0x6d2b4a]
    const hullColor = palette[index % palette.length]
    const batch = new Batch()
    // Hull: tapered boxes + prow, keel crystal underneath.
    batch.box(0, 0, 0, 2.6, 1.5, 7.6, new THREE.Euler(), hullColor)
    batch.box(0, 0.35, 4.3, 1.5, 1.1, 2.2, new THREE.Euler(-0.35, 0, 0), hullColor)
    batch.box(0, 0.85, -3.4, 2.2, 1.6, 1.4, new THREE.Euler(), hullColor)
    batch.box(0, 0.85, 0, 2.9, 0.28, 8.0, new THREE.Euler(), 0xf59e0b)
    batch.gem(0, -1.9, 0, 0.6, 1.7, 0.6, new THREE.Euler(), 0x34d399)
    // Mast + boom.
    batch.tube([new THREE.Vector3(0, 0.8, 0.6), new THREE.Vector3(0, 8.6, 0.6)], 0.16, 0.1, 0x453a2b, 6)
    batch.tube([new THREE.Vector3(0, 1.5, 0.6), new THREE.Vector3(0, 2.1, -3.6)], 0.09, 0.07, 0x453a2b, 5)
    const hull = batch.build(new THREE.MeshStandardMaterial({
      vertexColors: true, flatShading: true, roughness: 0.6, metalness: 0.2,
      emissive: 0x140f2e, emissiveIntensity: 0.5, side: THREE.DoubleSide
    }))
    const group = new THREE.Group()
    group.add(hull)

    // Glowing sail: a curved triangle sheet.
    const sailBatch = new Batch()
    const sailColor = new THREE.Color(0xfdf4ff)
    const top: V3 = [0, 8.4, 0.6]
    const footFront: V3 = [0, 1.7, 0.6]
    const footBack: V3 = [0, 2.3, -3.5]
    const belly: V3 = [1.15, 4.6, -1.5]
    sailBatch.tri(top, footFront, belly, sailColor)
    sailBatch.tri(top, belly, footBack, sailColor.clone().multiplyScalar(0.88))
    sailBatch.tri(footFront, footBack, belly, sailColor.clone().multiplyScalar(0.94))
    const sail = sailBatch.build(new THREE.MeshBasicMaterial({
      vertexColors: true, transparent: true, opacity: 0.82,
      side: THREE.DoubleSide, depthWrite: false
    }))
    group.add(sail)

    const lantern = createGlowSprite(0xfbbf24, 5.5, 0.65)
    lantern.position.set(0, 2.6, -3.6)
    group.add(lantern)
    const glow = createGlowSprite(0x34d399, 9, 0.3)
    glow.position.y = -2.6
    group.add(glow)
    group.scale.setScalar(1.35)
    return { group, tail: null }
  }

  private placeSkiffs(time: number): void {
    for (const skiff of this.skiffs) {
      const wrapped = ((skiff.distance % this.trafficTotal) + this.trafficTotal) % this.trafficTotal
      const leg = this.trafficPath.find(l => wrapped >= l.start && wrapped <= l.start + l.length)
        ?? this.trafficPath[0]
      const along = wrapped - leg.start
      const dir = skiff.speed >= 0 ? leg.dir : { x: -leg.dir.x, z: -leg.dir.z }
      const px = leg.dir.z * skiff.lane
      const pz = -leg.dir.x * skiff.lane
      skiff.group.position.set(
        leg.a.x + leg.dir.x * along + px,
        6.5 + Math.sin(time * 2.0 + skiff.bobPhase) * 0.35,
        leg.a.z + leg.dir.z * along + pz
      )
      skiff.group.rotation.y = Math.atan2(dir.x, dir.z)
      skiff.group.rotation.z = Math.sin(time * 1.6 + skiff.bobPhase) * 0.06
    }
  }

  private placeDrones(time: number): void {
    for (const drone of this.drones) {
      const a = drone.phase + time * drone.speed
      drone.group.position.set(
        drone.centre.x + Math.cos(a) * drone.radius,
        drone.height + Math.sin(time * 1.3 + drone.phase) * 1.1,
        drone.centre.z + Math.sin(a) * drone.radius
      )
      drone.group.rotation.y = Math.atan2(-Math.sin(a) * Math.sign(drone.speed), Math.cos(a) * Math.sign(drone.speed))
    }
  }

  private placeSkyFauna(time: number): void {
    for (const fauna of this.skyFauna) {
      const a = fauna.phase + time * fauna.speed
      fauna.group.position.set(
        Math.cos(a) * fauna.radius,
        fauna.height + Math.sin(time * 0.45 + fauna.bobPhase) * 3.2,
        Math.sin(a) * fauna.radius
      )
      // Face along the circuit tangent, bank gently into the turn.
      const dirSign = Math.sign(fauna.speed)
      fauna.group.rotation.y = Math.atan2(-Math.sin(a) * dirSign, Math.cos(a) * dirSign)
      fauna.group.rotation.z = dirSign * 0.10 + Math.sin(time * 0.6 + fauna.bobPhase) * 0.05
      fauna.group.rotation.x = Math.sin(time * 0.5 + fauna.bobPhase) * 0.045
      if (fauna.tail) fauna.tail.rotation.y = Math.sin(time * 1.7 + fauna.bobPhase) * 0.38
    }
  }

  // ── Drifting spirit dust ───────────────────────────────────

  private buildDust(): void {
    const count = this.counts.dust
    const positions = new Float32Array(count * 3)
    const colors = new Float32Array(count * 3)
    const color = new THREE.Color()
    for (let i = 0; i < count; i++) {
      if (this.rng() < 0.6) {
        const { island, x, z } = this.sampleIslandPoint(0.15, 1.05)
        positions[i * 3] = x
        positions[i * 3 + 2] = z
        color.set(island.color)
      } else {
        const s = BRIDGES.all[Math.floor(this.rng() * BRIDGES.all.length)]
        const t = this.rng()
        const offset = (this.rng() * 2 - 1) * 15
        positions[i * 3] = s.a.x + (s.b.x - s.a.x) * t + s.dir.z * offset
        positions[i * 3 + 2] = s.a.z + (s.b.z - s.a.z) * t - s.dir.x * offset
        color.set(s.color)
      }
      positions[i * 3 + 1] = 0.7 + this.rng() * 15
      color.lerp(new THREE.Color(0xffffff), 0.55)
      colors[i * 3] = color.r
      colors[i * 3 + 1] = color.g
      colors[i * 3 + 2] = color.b
    }
    const geometry = new THREE.BufferGeometry()
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3))
    geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3))
    this.dust = new THREE.Points(geometry, new THREE.PointsMaterial({
      size: 0.55, map: getGlowTexture(), vertexColors: true, transparent: true,
      opacity: 0.45, blending: THREE.AdditiveBlending, depthWrite: false, sizeAttenuation: true
    }))
    this.dust.frustumCulled = false
    this.group.add(this.dust)
  }

  private finaliseBatches(): void {
    const rock = this.rockBatch.build(new THREE.MeshStandardMaterial({
      vertexColors: true, flatShading: true, roughness: 0.88, metalness: 0.08,
      side: THREE.DoubleSide
    }))
    rock.receiveShadow = true
    rock.castShadow = true
    const deck = this.deckBatch.build(new THREE.MeshStandardMaterial({
      vertexColors: true, roughness: 0.55, metalness: 0.35, side: THREE.DoubleSide
    }))
    deck.receiveShadow = true
    const glow = this.glowBatch.build(new THREE.MeshBasicMaterial({
      vertexColors: true, transparent: true, opacity: 0.92,
      blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide
    }))
    glow.renderOrder = 1
    const solid = this.solidBatch.build(new THREE.MeshStandardMaterial({
      vertexColors: true, flatShading: true, roughness: 0.28, metalness: 0.12,
      emissive: 0x555566, emissiveIntensity: 0.65, side: THREE.DoubleSide
    }))
    solid.castShadow = true
    this.group.add(rock, deck, glow, solid)
  }

  // ── Per-frame update ───────────────────────────────────────

  /**
   * @param time          elapsed seconds (kept for interface compatibility;
   *        decorative motion runs on an internal clock so reduced-motion
   *        freezes everything in place instead of snapping to t=0)
   * @param delta         frame delta seconds
   * @param reducedMotion freeze all decorative motion and pulses; gameplay
   *        states (gate colours, arena lit/dim, collected crystals) stay
   *        readable
   * @param activeCheckpoint index into `checkpoints`, or -1 for no race
   *        (all markers dim but visible). Markers before it read as completed
   *        (green, calm), the active one pulses with a guidance beam,
   *        later ones stay dim.
   */
  public update(time: number, delta: number, reducedMotion: boolean, activeCheckpoint: number): void {
    if (this.disposed) return
    const dt = clamp(delta, 0, 0.05)
    if (!reducedMotion) this.animTime += dt
    const t = this.animTime
    const pulse = reducedMotion ? 0.5 : 0.5 + 0.5 * Math.sin(t * 4.2)
    void time

    // Checkpoint marker states.
    const completed = new THREE.Color(0x34d399)
    this.gates.forEach((gate, i) => {
      const glowMaterial = gate.glow.material as THREE.SpriteMaterial
      if (activeCheckpoint >= 0 && i < activeCheckpoint) {
        gate.material.color.copy(completed)
        gate.material.emissive.copy(completed)
        gate.material.emissiveIntensity = 0.75
        gate.material.opacity = 0.85
        gate.ring.scale.setScalar(1)
        gate.beam.visible = false
        glowMaterial.color.copy(completed)
        glowMaterial.opacity = 0.22
      } else if (i === activeCheckpoint) {
        gate.material.color.copy(gate.baseColor)
        gate.material.emissive.copy(gate.baseColor)
        gate.material.emissiveIntensity = 1.5 + pulse * 1.5
        gate.material.opacity = 1
        gate.ring.scale.setScalar(1 + pulse * 0.035)
        gate.beam.visible = true
        gate.beamMaterial.color.copy(gate.baseColor)
        gate.beamMaterial.opacity = 0.13 + pulse * 0.13
        glowMaterial.color.copy(gate.baseColor)
        glowMaterial.opacity = 0.45 + pulse * 0.4
      } else {
        gate.material.color.copy(gate.baseColor).multiplyScalar(0.55)
        gate.material.emissive.copy(gate.baseColor)
        gate.material.emissiveIntensity = activeCheckpoint < 0 ? 0.4 : 0.28
        gate.material.opacity = 0.8
        gate.ring.scale.setScalar(1)
        gate.beam.visible = false
        glowMaterial.color.copy(gate.baseColor)
        glowMaterial.opacity = 0.16
      }
    })

    // Boost pads: chevrons stream toward the boost direction.
    if (this.padTexture && this.padMaterial) {
      this.padTexture.offset.y = -(t * 0.85 % 1)
      this.padMaterial.opacity = reducedMotion ? 0.55 : 0.42 + pulse * 0.16
    }

    // Waterfalls stream downward; aurora rays drift sideways.
    if (this.waterfallTexture) this.waterfallTexture.offset.y = -(t * 0.55 % 1)
    this.auroraMaterials.forEach((material, i) => {
      if (material.map) material.map.offset.x = (t * 0.006 * (i + 1)) % 1
      material.opacity = reducedMotion ? 0.5 : 0.42 + 0.14 * Math.sin(t * 0.35 + i * 1.9)
    })
    if (this.starsMaterial) {
      this.starsMaterial.opacity = reducedMotion ? 0.9 : 0.82 + 0.12 * Math.sin(t * 0.9)
    }
    if (this.clouds) this.clouds.rotation.y = t * 0.0022

    // Drift arena halo.
    if (this.arenaDashRing) {
      this.arenaDashRing.rotation.y = t * 0.55
      if (this.arenaActive && !reducedMotion && this.arenaDiscMaterial) {
        this.arenaDiscMaterial.opacity = 0.13 + pulse * 0.07
      }
    }

    // Crystal-hunt crystals bob and spin (collected ones rest dim).
    for (const visual of this.crystalVisuals) {
      if (visual.collected) {
        visual.crystal.rotation.y = visual.phase
      } else {
        visual.crystal.rotation.y = t * 1.15 + visual.phase
        visual.crystal.position.y = 1.65 + Math.sin(t * 1.6 + visual.phase) * 0.2
        const glowMaterial = visual.glow.material as THREE.SpriteMaterial
        glowMaterial.opacity = reducedMotion ? 0.4 : 0.3 + pulse * 0.18
      }
    }

    // Ambient motion (all frozen under reduced motion via the anim clock).
    if (!reducedMotion) {
      for (const skiff of this.skiffs) skiff.distance += skiff.speed * dt
    }
    this.placeSkiffs(t)
    this.placeDrones(t)
    this.placeSkyFauna(t)
    if (this.radar) this.radar.rotation.y = t * 0.55
    this.videoBeams.forEach((pivot, i) => {
      pivot.rotation.z = (i === 0 ? -1 : 1) * (0.38 + Math.sin(t * 0.7 + i * 2.1) * 0.22)
      pivot.rotation.x = Math.sin(t * 0.5 + i * 1.4) * 0.16
    })
    for (const spinner of this.spinners) {
      spinner.object.rotation[spinner.axis] = spinner.base + t * spinner.speed
    }
    for (const bobber of this.bobbers) {
      bobber.object.position.y = bobber.baseY + Math.sin(t * bobber.speed + bobber.phase) * bobber.amplitude
    }
    if (this.dust) {
      this.dust.rotation.y = Math.sin(t * 0.045) * 0.012
      this.dust.position.y = Math.sin(t * 0.35) * 0.5
    }
    if (this.videoScreen) {
      const flicker = reducedMotion ? 1 : 0.94 + Math.sin(t * 7.3) * 0.03 + Math.sin(t * 23.7) * 0.02
      this.videoScreen.color.setScalar(flicker)
    }
    this.beaconMaterials.forEach(({ material, base }, i) => {
      const on = reducedMotion || Math.sin(t * 2.4 + i * 2.2) > -0.25
      material.color.copy(base).multiplyScalar(on ? 1 : 0.25)
    })
  }

  /** Repaint every district sign and project title sign (language switch). */
  public refreshLabels(labelFor: (key: string) => string): void {
    for (const entry of this.labels) paintLabel(entry, labelFor(entry.key))
  }

  public dispose(): void {
    if (this.disposed) return
    this.disposed = true
    // Shared glow texture is flagged userData.shared in utils, so
    // disposeObject leaves it alive for the rest of the world.
    disposeObject(this.group)
    this.colliders.length = 0
    this.labels.length = 0
    this.gates.length = 0
    this.drones.length = 0
    this.skiffs.length = 0
    this.skyFauna.length = 0
    this.spinners.length = 0
    this.bobbers.length = 0
    this.crystalVisuals.length = 0
    this.crystalMeshes.length = 0
    this.auroraMaterials = []
    this.videoBeams = []
    this.beaconMaterials = []
    this.padMaterial = null
    this.padTexture = null
    this.waterfallTexture = null
    this.starsMaterial = null
    this.clouds = null
    this.dust = null
    this.radar = null
    this.videoScreen = null
    this.arenaRingMaterial = null
    this.arenaDiscMaterial = null
    this.arenaDashRing = null
  }
}

/** Preferred name for new code; identical class, identical interface. */
export const PortfolioArchipelago = PortfolioCity
/** Alias matching the world's display name. */
export const NeonArchipelago = PortfolioCity
