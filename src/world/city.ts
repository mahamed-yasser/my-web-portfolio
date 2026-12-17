import * as THREE from 'three'
import type { Collider } from './types.js'
import { RAMP_LAYOUT, WORLD } from './constants.js'
import { clamp, createGlowSprite, disposeObject, getGlowTexture, mulberry32 } from './utils.js'

/**
 * PortfolioCity — a procedural neon city wrapped around the existing world.
 *
 * Layout: a central roundabout, five spoke roads to the districts
 * (automation/about, projects, skills, video/experience, contact) and a
 * pentagonal loop road joining the district approaches, so the car can drive
 * centre → district → district without ever leaving tarmac. Roads stop short
 * of each district centre (approach point) and plazas / rings take over, so
 * zone markers and the four project stations are never covered.
 *
 * Performance: everything repetitive is instanced (buildings, roofs, beacons,
 * lamps, trees, boost pads) or merged into a handful of flat batches (roads,
 * sidewalks, neon lines). No dynamic lights are added — glow is faked with
 * emissive materials, additive sprites and ground decals. Typical draw calls
 * for the whole city: ~150–190 depending on quality (shadow pass excluded).
 *
 * Yaw convention (boost pads): forward = (sin yaw, cos yaw), matching the
 * car's `angle`, so gameplay code can steer/boost along `yaw` directly.
 */

export type CityQuality = 'low' | 'medium' | 'high'

export interface CityDistrict {
  id: 'automation' | 'projects' | 'skills' | 'video' | 'contact'
  x: number
  z: number
  color: number
  labelKey: string
}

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

// ─────────────────────────────────────────────────────────────
// Layout geometry (shared by roads, placement rejection, pads…)
// ─────────────────────────────────────────────────────────────

interface Vec2 { x: number; z: number }

const ROAD_WIDTH = 14
const ROAD_HALF = ROAD_WIDTH / 2
/** Project stations that must stay clear (mirrors portfolio-space.ts). */
const PROJECT_STATIONS: readonly Vec2[] = [
  { x: 94, z: -72 }, { x: 146, z: -72 }, { x: 120, z: -46 }, { x: 120, z: -98 }
]
const STATION_COLORS = [0x22d3ee, 0xa78bfa, 0x60a5fa, 0x34d399]
/** Geographic order around the loop road (contact sits south, skills SW). */
const LOOP_ORDER: readonly CityDistrict['id'][] = ['automation', 'projects', 'video', 'contact', 'skills']

const districtById = (id: CityDistrict['id']): CityDistrict =>
  CITY_DISTRICTS.find(d => d.id === id)!

/** Unit vector from the world centre toward a district. */
function outward(d: CityDistrict): Vec2 {
  const len = Math.hypot(d.x, d.z) || 1
  return { x: d.x / len, z: d.z / len }
}

/**
 * Where the road network meets a district: short of the centre so the plaza,
 * zone marker and (for projects) the station field stay uncovered. Projects
 * stops further out because its stations sit 26 units from the centre.
 */
function approachPoint(d: CityDistrict): Vec2 {
  const dir = outward(d)
  const stop = d.id === 'projects' ? 52 : 30
  return { x: d.x - dir.x * stop, z: d.z - dir.z * stop }
}

interface RoadSegment {
  a: Vec2
  b: Vec2
  color: number
  length: number
  dir: Vec2
}

function makeSegment(a: Vec2, b: Vec2, color: number): RoadSegment {
  const dx = b.x - a.x
  const dz = b.z - a.z
  const length = Math.hypot(dx, dz) || 1
  return { a, b, color, length, dir: { x: dx / length, z: dz / length } }
}

/** Five spokes (centre → approach) + the pentagonal loop (approach → approach). */
function buildRoadNetwork(): { spokes: RoadSegment[]; loop: RoadSegment[]; all: RoadSegment[] } {
  const spokes = CITY_DISTRICTS.map(d => {
    const dir = outward(d)
    return makeSegment({ x: dir.x * 26, z: dir.z * 26 }, approachPoint(d), d.color)
  })
  const loop = LOOP_ORDER.map((id, i) => {
    const next = LOOP_ORDER[(i + 1) % LOOP_ORDER.length]
    return makeSegment(approachPoint(districtById(id)), approachPoint(districtById(next)), districtById(next).color)
  })
  return { spokes, loop, all: [...spokes, ...loop] }
}

const ROADS = buildRoadNetwork()

function distanceToSegment(px: number, pz: number, s: RoadSegment): number {
  const t = clamp(((px - s.a.x) * s.dir.x + (pz - s.a.z) * s.dir.z) / s.length, 0, 1)
  const cx = s.a.x + s.dir.x * s.length * t
  const cz = s.a.z + s.dir.z * s.length * t
  return Math.hypot(px - cx, pz - cz)
}

const distanceToRoads = (x: number, z: number): number =>
  Math.min(...ROADS.all.map(s => distanceToSegment(x, z, s)))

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
  const onSegment = (s: RoadSegment, t: number): CityBoostPad => ({
    x: s.a.x + (s.b.x - s.a.x) * t,
    z: s.a.z + (s.b.z - s.a.z) * t,
    radius: 5.5,
    yaw: Math.atan2(s.dir.x, s.dir.z)
  })
  // One pad outbound on every spoke; the long contact spoke gets a second.
  ROADS.spokes.forEach((s, i) => {
    pads.push(onSegment(s, 0.45))
    if (CITY_DISTRICTS[i].id === 'contact') pads.push(onSegment(s, 0.75))
  })
  // One pad mid-way along every loop leg, pointing along the loop.
  for (const s of ROADS.loop) pads.push(onSegment(s, 0.5))
  return pads
}

const BOOST_PADS: readonly CityBoostPad[] = buildBoostPads()

interface QualityCounts {
  buildings: number
  trees: number
  lampSpacing: number
  dust: number
  drones: number
  vehicles: number
}

const QUALITY_COUNTS: Record<CityQuality, QualityCounts> = {
  low: { buildings: 70, trees: 45, lampSpacing: 64, dust: 120, drones: 3, vehicles: 3 },
  medium: { buildings: 120, trees: 85, lampSpacing: 48, dust: 260, drones: 5, vehicles: 5 },
  high: { buildings: 180, trees: 140, lampSpacing: 36, dust: 450, drones: 5, vehicles: 7 }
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

/** One shared facade: dark tower skin with a grid of lit/unlit windows. */
function makeFacadeTexture(rng: () => number): THREE.CanvasTexture {
  const [canvas, ctx] = makeCanvas(256, 512)
  const grad = ctx.createLinearGradient(0, 0, 0, 512)
  grad.addColorStop(0, '#161c38')
  grad.addColorStop(1, '#0a0e22')
  ctx.fillStyle = grad
  ctx.fillRect(0, 0, 256, 512)
  const lit = ['#9be7ff', '#ffd28a', '#c4b5fd', '#7ef0c9', '#f8fafc', '#f9a8d4']
  const cols = 8
  const rows = 20
  const cw = 256 / cols
  const rh = 512 / rows
  for (let r = 0; r < rows; r++) {
    const darkFloor = rng() < 0.08
    for (let c = 0; c < cols; c++) {
      const x = c * cw + 5
      const y = r * rh + 5
      if (!darkFloor && rng() < 0.44) {
        ctx.globalAlpha = 0.55 + rng() * 0.45
        ctx.fillStyle = lit[Math.floor(rng() * lit.length)]
      } else {
        ctx.globalAlpha = 1
        ctx.fillStyle = '#1c2447'
      }
      ctx.fillRect(x, y, cw - 10, rh - 10)
    }
  }
  ctx.globalAlpha = 1
  // Edge shading so box corners read as structure, not a flat print.
  ctx.fillStyle = 'rgba(0,0,0,0.35)'
  ctx.fillRect(0, 0, 6, 512)
  ctx.fillRect(250, 0, 6, 512)
  ctx.fillStyle = 'rgba(125,211,252,0.20)'
  ctx.fillRect(6, 0, 2, 512)
  const texture = toTexture(canvas)
  texture.wrapS = texture.wrapT = THREE.RepeatWrapping
  return texture
}

/** Clone of the facade with a different vertical repeat (per height class). */
function facadeVariant(base: THREE.CanvasTexture, repeatX: number, repeatY: number): THREE.CanvasTexture {
  const clone = base.clone()
  clone.wrapS = clone.wrapT = THREE.RepeatWrapping
  clone.repeat.set(repeatX, repeatY)
  clone.needsUpdate = true
  return clone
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

/** Video-studio screen: gradient, scanlines, play button, timecode bars. */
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
  // Play button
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
  // Timeline + timecode ticks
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

/** Small cratered moon disc texture. */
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
// Flat merged geometry (roads / sidewalks / neon lines)
// ─────────────────────────────────────────────────────────────

/** Accumulates flat quads/discs/rings with vertex colours into one mesh. */
class FlatBatch {
  private readonly positions: number[] = []
  private readonly colors: number[] = []
  private readonly indices: number[] = []
  private readonly tmpColor = new THREE.Color()

  private vertex(x: number, y: number, z: number): void {
    this.positions.push(x, y, z)
    this.colors.push(this.tmpColor.r, this.tmpColor.g, this.tmpColor.b)
  }

  /** Axis-aligned-in-segment-space quad: centre, direction, length × width. */
  quad(cx: number, cz: number, dir: Vec2, length: number, width: number, y: number, color: number): void {
    this.tmpColor.set(color)
    const px = dir.z
    const pz = -dir.x
    const hl = length / 2
    const hw = width / 2
    const base = this.positions.length / 3
    const corners: Array<[number, number]> = [
      [cx - dir.x * hl - px * hw, cz - dir.z * hl - pz * hw],
      [cx + dir.x * hl - px * hw, cz + dir.z * hl - pz * hw],
      [cx + dir.x * hl + px * hw, cz + dir.z * hl + pz * hw],
      [cx - dir.x * hl + px * hw, cz - dir.z * hl + pz * hw]
    ]
    for (const [x, z] of corners) this.vertex(x, y, z)
    this.indices.push(base, base + 2, base + 1, base, base + 3, base + 2)
  }

  disc(cx: number, cz: number, radius: number, y: number, color: number, segments = 40): void {
    this.tmpColor.set(color)
    const base = this.positions.length / 3
    this.vertex(cx, y, cz)
    for (let i = 0; i <= segments; i++) {
      const a = (i / segments) * Math.PI * 2
      this.vertex(cx + Math.cos(a) * radius, y, cz + Math.sin(a) * radius)
    }
    for (let i = 0; i < segments; i++) this.indices.push(base, base + i + 2, base + i + 1)
  }

  ring(cx: number, cz: number, inner: number, outer: number, y: number, color: number, segments = 56): void {
    this.tmpColor.set(color)
    const base = this.positions.length / 3
    for (let i = 0; i <= segments; i++) {
      const a = (i / segments) * Math.PI * 2
      const cos = Math.cos(a)
      const sin = Math.sin(a)
      this.vertex(cx + cos * inner, y, cz + sin * inner)
      this.vertex(cx + cos * outer, y, cz + sin * outer)
    }
    for (let i = 0; i < segments; i++) {
      const b = base + i * 2
      this.indices.push(b, b + 2, b + 1, b + 1, b + 2, b + 3)
    }
  }

  build(material: THREE.Material): THREE.Mesh {
    const geometry = new THREE.BufferGeometry()
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(this.positions, 3))
    geometry.setAttribute('color', new THREE.Float32BufferAttribute(this.colors, 3))
    const normals = new Float32Array(this.positions.length)
    for (let i = 1; i < normals.length; i += 3) normals[i] = 1
    geometry.setAttribute('normal', new THREE.BufferAttribute(normals, 3))
    geometry.setIndex(this.indices)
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

interface HoverVehicle {
  group: THREE.Group
  distance: number
  speed: number
  lane: number
  bobPhase: number
}

interface BuildingPlacement {
  x: number
  z: number
  w: number
  d: number
  h: number
  yaw: number
  tint: THREE.Color
  beaconColor: number
}

// ─────────────────────────────────────────────────────────────
// The city
// ─────────────────────────────────────────────────────────────

export class PortfolioCity {
  public readonly group = new THREE.Group()
  public readonly colliders: Collider[] = []
  public readonly checkpoints: readonly CityCheckpoint[] = CHECKPOINTS
  public readonly boostPads: readonly CityBoostPad[] = BOOST_PADS

  private readonly counts: QualityCounts
  private readonly rng = mulberry32(20261217)
  private readonly labels: LabelEntry[] = []
  private readonly gates: GateVisual[] = []
  private readonly drones: Drone[] = []
  private readonly vehicles: HoverVehicle[] = []
  /** Loop-road polyline with cumulative lengths, for hover traffic. */
  private readonly trafficPath: Array<{ a: Vec2; b: Vec2; dir: Vec2; length: number; start: number }> = []
  private trafficTotal = 0

  private facade: THREE.CanvasTexture | null = null
  private padMaterial: THREE.MeshBasicMaterial | null = null
  private padTexture: THREE.CanvasTexture | null = null
  private dust: THREE.Points | null = null
  private radar: THREE.Group | null = null
  private videoBeams: THREE.Group[] = []
  private videoScreen: THREE.MeshBasicMaterial | null = null
  private contactOrbit: THREE.Mesh | null = null
  private beaconMaterials: Array<{ material: THREE.MeshBasicMaterial; base: THREE.Color }> = []

  private phase = 0
  private disposed = false

  constructor(scene: THREE.Scene, options: { quality?: CityQuality; labelFor: (key: string) => string }) {
    this.counts = QUALITY_COUNTS[options.quality ?? 'medium']
    this.group.name = 'portfolio-city'

    this.buildRoads()
    this.buildBoostPads()
    const buildings = this.planBuildings()
    this.buildBuildings(buildings)
    this.buildLamps()
    this.buildTrees(buildings)
    for (const district of CITY_DISTRICTS) this.buildDistrictArch(district, options.labelFor)
    this.buildProjectBillboards(options.labelFor)
    this.buildLandmarks()
    this.buildCheckpointGates()
    this.buildSky()
    this.buildTraffic()
    this.buildDust()

    scene.add(this.group)
  }

  // ── Roads, roundabout, plazas ──────────────────────────────

  private buildRoads(): void {
    const asphalt = new FlatBatch()
    const sidewalk = new FlatBatch()
    const neon = new FlatBatch()
    const white = new THREE.Color(0xf8fafc)
    const tint = new THREE.Color()

    for (const s of ROADS.all) {
      const cx = (s.a.x + s.b.x) / 2
      const cz = (s.a.z + s.b.z) / 2
      // Extend past the ends so junctions have no wedge gaps.
      sidewalk.quad(cx, cz, s.dir, s.length + ROAD_WIDTH, ROAD_WIDTH + 3.4, 0.04, 0x1a2142)
      asphalt.quad(cx, cz, s.dir, s.length + ROAD_WIDTH, ROAD_WIDTH, 0.06, 0x11141f)
      // Neon edge lines in the segment colour.
      const px = s.dir.z
      const pz = -s.dir.x
      for (const side of [-1, 1]) {
        neon.quad(
          cx + px * (ROAD_HALF - 0.45) * side,
          cz + pz * (ROAD_HALF - 0.45) * side,
          s.dir, s.length, 0.38, 0.09, s.color
        )
      }
      // Centre dashes, whitened segment colour.
      const dashColor = tint.set(s.color).lerp(white, 0.55).getHex()
      for (let d = 5; d < s.length - 4; d += 9) {
        neon.quad(s.a.x + s.dir.x * d, s.a.z + s.dir.z * d, s.dir, 4.2, 0.55, 0.09, dashColor)
      }
    }

    // Junction aprons at every approach point.
    for (const district of CITY_DISTRICTS) {
      const p = approachPoint(district)
      sidewalk.disc(p.x, p.z, ROAD_HALF + 2.6, 0.04, 0x1a2142, 28)
      asphalt.disc(p.x, p.z, ROAD_HALF + 1.2, 0.06, 0x11141f, 28)
      neon.ring(p.x, p.z, ROAD_HALF + 0.7, ROAD_HALF + 1.05, 0.09, district.color, 36)
      // Zebra crossing just before the district arch.
      const dir = outward(district)
      const cross = { x: p.x - dir.x * 13, z: p.z - dir.z * 13 }
      for (let i = -2; i <= 2; i++) {
        neon.quad(
          cross.x + dir.z * i * 2.6, cross.z - dir.x * i * 2.6,
          dir, 3.4, 1.5, 0.09, 0xdbeafe
        )
      }
    }

    // Central roundabout around the hub (hub platform radius ≈ 16).
    sidewalk.ring(0, 0, 18.5, 34.5, 0.04, 0x1a2142, 64)
    asphalt.ring(0, 0, 19.5, 33, 0.06, 0x11141f, 64)
    neon.ring(0, 0, 19.9, 20.3, 0.09, 0x5268ff, 64)
    neon.ring(0, 0, 32.2, 32.6, 0.09, 0x36dcf2, 64)
    neon.ring(0, 0, 26, 26.35, 0.09, 0x334155, 64)

    // District plazas. Projects gets a ring around the station field instead
    // of a disc, so nothing is drawn under the stations themselves.
    for (const district of CITY_DISTRICTS) {
      if (district.id === 'projects') {
        sidewalk.ring(district.x, district.z, 33, 47, 0.04, 0x16203e, 56)
        asphalt.ring(district.x, district.z, 34.5, 45.5, 0.06, 0x10131e, 56)
        neon.ring(district.x, district.z, 44.6, 45.1, 0.09, district.color, 56)
        neon.ring(district.x, district.z, 34.8, 35.2, 0.09, district.color, 56)
      } else {
        const r = district.id === 'contact' ? 22 : 19
        sidewalk.disc(district.x, district.z, r + 1.8, 0.04, 0x1a2142, 44)
        asphalt.disc(district.x, district.z, r, 0.06, 0x121627, 44)
        neon.ring(district.x, district.z, r - 0.9, r - 0.45, 0.09, district.color, 48)
        neon.ring(district.x, district.z, r * 0.55, r * 0.55 + 0.35, 0.09, district.color, 40)
      }
    }

    const sidewalkMesh = sidewalk.build(new THREE.MeshStandardMaterial({
      vertexColors: true, roughness: 0.85, metalness: 0.15, side: THREE.DoubleSide
    }))
    const asphaltMesh = asphalt.build(new THREE.MeshStandardMaterial({
      vertexColors: true, roughness: 0.92, metalness: 0.1, side: THREE.DoubleSide
    }))
    asphaltMesh.receiveShadow = true
    sidewalkMesh.receiveShadow = true
    const neonMesh = neon.build(new THREE.MeshBasicMaterial({
      vertexColors: true, transparent: true, opacity: 0.9,
      blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide
    }))
    neonMesh.renderOrder = 1
    this.group.add(sidewalkMesh, asphaltMesh, neonMesh)
  }

  private buildBoostPads(): void {
    this.padTexture = makeChevronTexture()
    this.padMaterial = new THREE.MeshBasicMaterial({
      map: this.padTexture, transparent: true, opacity: 0.9,
      blending: THREE.AdditiveBlending, depthWrite: false
    })
    // rotateX lays the plane flat (texture-up → -Z); rotateY flips it to +Z
    // so group yaw points the chevrons along (sin yaw, cos yaw).
    const geometry = new THREE.PlaneGeometry(7.5, 10).rotateX(-Math.PI / 2).rotateY(Math.PI)
    const pads = new THREE.InstancedMesh(geometry, this.padMaterial, BOOST_PADS.length)
    const dummy = new THREE.Object3D()
    const color = new THREE.Color()
    BOOST_PADS.forEach((pad, i) => {
      dummy.position.set(pad.x, 0.12, pad.z)
      dummy.rotation.set(0, pad.yaw, 0)
      dummy.scale.setScalar(1)
      dummy.updateMatrix()
      pads.setMatrixAt(i, dummy.matrix)
      // Tint by the nearest district so pads read as part of the route.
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

  // ── Placement rules ────────────────────────────────────────

  /** Clear zones around landmarks/billboards, filled in as they are placed. */
  private readonly extraClear: Array<{ x: number; z: number; r: number }> = []

  private landmarkSpot(district: CityDistrict, out: number, side: number): Vec2 {
    const dir = outward(district)
    return {
      x: district.x + dir.x * out + dir.z * side,
      z: district.z + dir.z * out - dir.x * side
    }
  }

  /** Landmark footprints are known up-front so buildings/trees avoid them. */
  private seedLandmarkClearZones(): void {
    if (this.extraClear.length > 0) return
    const spots: Array<[CityDistrict['id'], number, number, number]> = [
      ['automation', 34, 12, 21],
      ['skills', 36, 12, 14],
      ['video', 36, 12, 20],
      ['contact', 32, -14, 11]
    ]
    for (const [id, out, side, r] of spots) {
      const p = this.landmarkSpot(districtById(id), out, side)
      this.extraClear.push({ x: p.x, z: p.z, r })
    }
    const projects = districtById('projects')
    for (const sx of [-1, 1]) {
      for (const sz of [-1, 1]) {
        this.extraClear.push({ x: projects.x + sx * 29.7, z: projects.z + sz * 29.7, r: 11 })
      }
    }
  }

  /**
   * Shared rejection test. `margin` is the candidate's own half-size, so
   * footprints (not just centres) respect the district/station/centre radii.
   */
  private isClear(x: number, z: number, margin: number, roadGap: number): boolean {
    if (Math.abs(x) > WORLD.HALF_SIZE - 18 || Math.abs(z) > WORLD.HALF_SIZE - 18) return false
    if (Math.hypot(x, z) < 22 + margin) return false
    for (const d of CITY_DISTRICTS) {
      if (Math.hypot(x - d.x, z - d.z) < 24 + margin) return false
    }
    for (const s of PROJECT_STATIONS) {
      if (Math.hypot(x - s.x, z - s.z) < 18 + margin) return false
    }
    for (const ramp of RAMP_LAYOUT) {
      if (Math.hypot(x - ramp.x, z - ramp.z) < 15 + margin) return false
    }
    for (const zone of this.extraClear) {
      if (Math.hypot(x - zone.x, z - zone.z) < zone.r + margin * 0.6) return false
    }
    return distanceToRoads(x, z) > roadGap + margin
  }

  // ── Buildings ──────────────────────────────────────────────

  private planBuildings(): BuildingPlacement[] {
    this.seedLandmarkClearZones()
    const rng = this.rng
    const target = this.counts.buildings
    const placed: BuildingPlacement[] = []
    const palette = [0x8ea6ff, 0xb79cff, 0x7dd3fc, 0x94a3c8, 0xf0abfc, 0x6ee7b7]

    for (let attempt = 0; attempt < target * 40 && placed.length < target; attempt++) {
      const roll = rng()
      let x = 0
      let z = 0
      let yaw = 0
      let maxH = 32
      if (roll < 0.55) {
        // Roadside: offset from a random road segment, aligned with it.
        const s = ROADS.all[Math.floor(rng() * ROADS.all.length)]
        const t = 0.06 + rng() * 0.88
        const side = rng() < 0.5 ? -1 : 1
        const offset = 21 + rng() * 26
        x = s.a.x + (s.b.x - s.a.x) * t + s.dir.z * offset * side
        z = s.a.z + (s.b.z - s.a.z) * t - s.dir.x * offset * side
        yaw = Math.atan2(s.dir.x, s.dir.z) + (rng() < 0.25 ? Math.PI / 2 : 0)
        maxH = 34
      } else if (roll < 0.85) {
        // District ring: a little skyline behind each plaza.
        const d = CITY_DISTRICTS[Math.floor(rng() * CITY_DISTRICTS.length)]
        const angle = rng() * Math.PI * 2
        const radius = (d.id === 'projects' ? 62 : 38) + rng() * 40
        x = d.x + Math.cos(angle) * radius
        z = d.z + Math.sin(angle) * radius
        yaw = Math.atan2(d.x - x, d.z - z)
        maxH = 42
      } else {
        // Outer skyline silhouettes near the world edge.
        const angle = rng() * Math.PI * 2
        const radius = 295 + rng() * 72
        x = Math.cos(angle) * radius
        z = Math.sin(angle) * radius
        yaw = Math.atan2(-x, -z)
        maxH = 56
      }

      const w = 8 + rng() * 10
      const dpt = 8 + rng() * 10
      const halfDiag = Math.hypot(w, dpt) / 2
      if (!this.isClear(x, z, halfDiag * 0.75, ROAD_HALF + 2.4)) continue
      if (placed.some(p => Math.hypot(p.x - x, p.z - z) < (Math.hypot(p.w, p.d) / 2 + halfDiag) * 0.8)) continue

      const h = 8 + Math.pow(rng(), 1.6) * (maxH - 8)
      // Beacon / accent colour from the nearest district.
      let nearest = CITY_DISTRICTS[0]
      let nearestDist = Infinity
      for (const d of CITY_DISTRICTS) {
        const dist = Math.hypot(x - d.x, z - d.z)
        if (dist < nearestDist) { nearestDist = dist; nearest = d }
      }
      placed.push({
        x, z, w, d: dpt, h, yaw,
        tint: new THREE.Color(palette[Math.floor(rng() * palette.length)]),
        beaconColor: nearest.color
      })
    }
    return placed
  }

  private buildBuildings(placements: BuildingPlacement[]): void {
    if (placements.length === 0) return
    this.facade = makeFacadeTexture(this.rng)
    const dummy = new THREE.Object3D()

    // Three height classes, each with its own facade repeat so windows keep
    // a believable size on short and tall towers alike.
    const classes: Array<{ test: (h: number) => boolean; repeatY: number }> = [
      { test: h => h < 16, repeatY: 1 },
      { test: h => h >= 16 && h < 30, repeatY: 2 },
      { test: h => h >= 30, repeatY: 3 }
    ]
    const unitBox = new THREE.BoxGeometry(1, 1, 1).translate(0, 0.5, 0)
    for (const cls of classes) {
      const members = placements.filter(p => cls.test(p.h))
      if (members.length === 0) continue
      const texture = facadeVariant(this.facade, 1, cls.repeatY)
      const material = new THREE.MeshStandardMaterial({
        map: texture, emissiveMap: texture, emissive: 0xffffff, emissiveIntensity: 0.85,
        roughness: 0.55, metalness: 0.35
      })
      const mesh = new THREE.InstancedMesh(unitBox, material, members.length)
      members.forEach((p, i) => {
        dummy.position.set(p.x, 0, p.z)
        dummy.rotation.set(0, p.yaw, 0)
        dummy.scale.set(p.w, p.h, p.d)
        dummy.updateMatrix()
        mesh.setMatrixAt(i, dummy.matrix)
        mesh.setColorAt(i, p.tint)
      })
      mesh.instanceMatrix.needsUpdate = true
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true
      mesh.castShadow = true
      mesh.receiveShadow = true
      mesh.frustumCulled = false
      this.group.add(mesh)
    }

    // Roof caps hide the facade texture on the top face.
    const roof = new THREE.InstancedMesh(
      unitBox,
      new THREE.MeshStandardMaterial({ color: 0x141a33, roughness: 0.7, metalness: 0.4 }),
      placements.length
    )
    placements.forEach((p, i) => {
      dummy.position.set(p.x, p.h, p.z)
      dummy.rotation.set(0, p.yaw, 0)
      dummy.scale.set(p.w + 0.4, 0.55, p.d + 0.4)
      dummy.updateMatrix()
      roof.setMatrixAt(i, dummy.matrix)
    })
    roof.instanceMatrix.needsUpdate = true
    roof.frustumCulled = false
    this.group.add(roof)

    // Rooftop beacons on the taller towers, tinted by nearest district.
    const tall = placements.filter(p => p.h > 24)
    if (tall.length > 0) {
      const beacons = new THREE.InstancedMesh(
        new THREE.SphereGeometry(0.42, 10, 8),
        new THREE.MeshBasicMaterial({ color: 0xffffff }),
        tall.length
      )
      const color = new THREE.Color()
      tall.forEach((p, i) => {
        dummy.position.set(p.x, p.h + 1.1, p.z)
        dummy.rotation.set(0, 0, 0)
        dummy.scale.setScalar(1)
        dummy.updateMatrix()
        beacons.setMatrixAt(i, dummy.matrix)
        beacons.setColorAt(i, color.set(p.beaconColor))
      })
      beacons.instanceMatrix.needsUpdate = true
      if (beacons.instanceColor) beacons.instanceColor.needsUpdate = true
      beacons.frustumCulled = false
      this.group.add(beacons)
    }

    for (const p of placements) {
      this.colliders.push({ x: p.x, z: p.z, r: Math.hypot(p.w, p.d) / 2 * 0.82, h: p.h })
    }
  }

  // ── Street lamps (instanced, no PointLights) ───────────────

  private buildLamps(): void {
    interface Lamp { x: number; z: number; color: number }
    const lamps: Lamp[] = []
    for (const s of ROADS.all) {
      let side = 1
      for (let d = 18; d < s.length - 14; d += this.counts.lampSpacing) {
        side = -side
        const x = s.a.x + s.dir.x * d + s.dir.z * (ROAD_HALF + 1.7) * side
        const z = s.a.z + s.dir.z * d - s.dir.x * (ROAD_HALF + 1.7) * side
        // Keep lamps out of plazas, station field and ramp landings.
        if (Math.hypot(x, z) < 24) continue
        if (CITY_DISTRICTS.some(dist => Math.hypot(x - dist.x, z - dist.z) < 25)) continue
        if (PROJECT_STATIONS.some(st => Math.hypot(x - st.x, z - st.z) < 19)) continue
        if (RAMP_LAYOUT.some(r => Math.hypot(x - r.x, z - r.z) < 13)) continue
        lamps.push({ x, z, color: s.color })
      }
    }
    if (lamps.length === 0) return
    const dummy = new THREE.Object3D()
    const color = new THREE.Color()

    const poles = new THREE.InstancedMesh(
      new THREE.CylinderGeometry(0.11, 0.17, 7, 6).translate(0, 3.5, 0),
      new THREE.MeshStandardMaterial({ color: 0x2a3358, roughness: 0.4, metalness: 0.75 }),
      lamps.length
    )
    const heads = new THREE.InstancedMesh(
      new THREE.SphereGeometry(0.42, 10, 8),
      new THREE.MeshBasicMaterial({ color: 0xffffff }),
      lamps.length
    )
    const pools = new THREE.InstancedMesh(
      new THREE.CircleGeometry(3.4, 20).rotateX(-Math.PI / 2),
      new THREE.MeshBasicMaterial({
        map: getGlowTexture(), transparent: true, opacity: 0.32,
        blending: THREE.AdditiveBlending, depthWrite: false
      }),
      lamps.length
    )
    lamps.forEach((lamp, i) => {
      dummy.rotation.set(0, 0, 0)
      dummy.scale.setScalar(1)
      dummy.position.set(lamp.x, 0, lamp.z)
      dummy.updateMatrix()
      poles.setMatrixAt(i, dummy.matrix)
      dummy.position.set(lamp.x, 7.15, lamp.z)
      dummy.updateMatrix()
      heads.setMatrixAt(i, dummy.matrix)
      heads.setColorAt(i, color.set(lamp.color).lerp(new THREE.Color(0xffffff), 0.35))
      dummy.position.set(lamp.x, 0.1, lamp.z)
      dummy.updateMatrix()
      pools.setMatrixAt(i, dummy.matrix)
      pools.setColorAt(i, color.set(lamp.color))
      this.colliders.push({ x: lamp.x, z: lamp.z, r: 0.35, h: 7 })
    })
    for (const mesh of [poles, heads, pools]) {
      mesh.instanceMatrix.needsUpdate = true
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true
      mesh.frustumCulled = false
      this.group.add(mesh)
    }
    pools.renderOrder = 1
  }

  // ── Futuristic trees (instanced) ───────────────────────────

  private buildTrees(buildings: BuildingPlacement[]): void {
    this.seedLandmarkClearZones()
    const rng = this.rng
    interface Tree { x: number; z: number; scale: number; yaw: number; color: number }
    const trees: Tree[] = []
    const canopyPalette = [0x2dd4bf, 0x38bdf8, 0xa78bfa, 0x34d399, 0xf472b6]
    const target = this.counts.trees

    for (let attempt = 0; attempt < target * 40 && trees.length < target; attempt++) {
      let x = 0
      let z = 0
      if (rng() < 0.7) {
        const s = ROADS.all[Math.floor(rng() * ROADS.all.length)]
        const t = rng()
        const side = rng() < 0.5 ? -1 : 1
        const offset = 12.5 + rng() * 10
        x = s.a.x + (s.b.x - s.a.x) * t + s.dir.z * offset * side
        z = s.a.z + (s.b.z - s.a.z) * t - s.dir.x * offset * side
      } else {
        const d = CITY_DISTRICTS[Math.floor(rng() * CITY_DISTRICTS.length)]
        const angle = rng() * Math.PI * 2
        const radius = (d.id === 'projects' ? 54 : 30) + rng() * 38
        x = d.x + Math.cos(angle) * radius
        z = d.z + Math.sin(angle) * radius
      }
      if (!this.isClear(x, z, 1.6, 10.5)) continue
      if (trees.some(t => Math.hypot(t.x - x, t.z - z) < 6)) continue
      if (buildings.some(b => Math.hypot(b.x - x, b.z - z) < Math.hypot(b.w, b.d) / 2 + 3)) continue
      trees.push({
        x, z,
        scale: 0.8 + rng() * 0.85,
        yaw: rng() * Math.PI * 2,
        color: canopyPalette[Math.floor(rng() * canopyPalette.length)]
      })
    }
    if (trees.length === 0) return
    const dummy = new THREE.Object3D()
    const color = new THREE.Color()

    const trunks = new THREE.InstancedMesh(
      new THREE.CylinderGeometry(0.16, 0.3, 3.4, 6).translate(0, 1.7, 0),
      new THREE.MeshStandardMaterial({
        color: 0x3b2d63, emissive: 0x6d28d9, emissiveIntensity: 0.35, roughness: 0.6, metalness: 0.3
      }),
      trees.length
    )
    const canopies = new THREE.InstancedMesh(
      new THREE.IcosahedronGeometry(1.95, 0),
      new THREE.MeshStandardMaterial({
        color: 0xffffff, emissive: 0xffffff, emissiveIntensity: 0.32,
        flatShading: true, roughness: 0.45, metalness: 0.1
      }),
      trees.length
    )
    const rings = new THREE.InstancedMesh(
      new THREE.TorusGeometry(1.7, 0.07, 6, 24).rotateX(Math.PI / 2),
      new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.8 }),
      trees.length
    )
    trees.forEach((tree, i) => {
      dummy.rotation.set(0, tree.yaw, 0)
      dummy.scale.setScalar(tree.scale)
      dummy.position.set(tree.x, 0, tree.z)
      dummy.updateMatrix()
      trunks.setMatrixAt(i, dummy.matrix)
      dummy.position.set(tree.x, 4.7 * tree.scale, tree.z)
      dummy.updateMatrix()
      canopies.setMatrixAt(i, dummy.matrix)
      canopies.setColorAt(i, color.set(tree.color))
      dummy.position.set(tree.x, 0.12, tree.z)
      dummy.updateMatrix()
      rings.setMatrixAt(i, dummy.matrix)
      rings.setColorAt(i, color.set(tree.color))
      this.colliders.push({ x: tree.x, z: tree.z, r: 0.45 * tree.scale, h: 6.5 * tree.scale })
    })
    for (const mesh of [trunks, canopies, rings]) {
      mesh.instanceMatrix.needsUpdate = true
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true
      mesh.frustumCulled = false
      this.group.add(mesh)
    }
    canopies.castShadow = true
  }

  // ── District entrance arches + signs ───────────────────────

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
    const p = approachPoint(district)
    const dir = outward(district)
    const group = new THREE.Group()
    group.position.set(p.x, 0, p.z)
    group.rotation.y = Math.atan2(dir.x, dir.z)

    const pillarMaterial = new THREE.MeshStandardMaterial({
      color: 0x1c2447, roughness: 0.35, metalness: 0.8,
      emissive: district.color, emissiveIntensity: 0.18
    })
    const pillarGeometry = new THREE.CylinderGeometry(0.55, 0.8, 10.4, 8)
    const capGeometry = new THREE.SphereGeometry(0.85, 12, 10)
    const capMaterial = new THREE.MeshBasicMaterial({ color: district.color })
    for (const side of [-1, 1]) {
      const pillar = new THREE.Mesh(pillarGeometry, pillarMaterial)
      pillar.position.set(side * 9, 5.2, 0)
      pillar.castShadow = true
      const cap = new THREE.Mesh(capGeometry, capMaterial)
      cap.position.set(side * 9, 10.9, 0)
      group.add(pillar, cap)
      // World-space collider for the pillar (group is rotated).
      const wx = p.x + dir.z * side * 9
      const wz = p.z - dir.x * side * 9
      this.colliders.push({ x: wx, z: wz, r: 0.95, h: 10.4 })
    }
    const beam = new THREE.Mesh(
      new THREE.BoxGeometry(19.6, 0.85, 0.85),
      new THREE.MeshStandardMaterial({
        color: 0x141a33, emissive: district.color, emissiveIntensity: 0.9,
        roughness: 0.4, metalness: 0.6
      })
    )
    beam.position.y = 10.4
    beam.castShadow = true
    group.add(beam)

    const sign = this.makeLabel(district.labelKey, district.color, labelFor, 24)
    sign.position.y = 14.6
    group.add(sign)
    this.group.add(group)
  }

  // ── Project billboards ─────────────────────────────────────

  private buildProjectBillboards(labelFor: (key: string) => string): void {
    const projects = districtById('projects')
    const poleMaterial = new THREE.MeshStandardMaterial({ color: 0x2a3358, roughness: 0.4, metalness: 0.75 })
    const poleGeometry = new THREE.CylinderGeometry(0.28, 0.38, 6.4, 8)
    const frameGeometry = new THREE.BoxGeometry(14.4, 4.5, 0.45)

    let index = 0
    for (const sx of [-1, 1]) {
      for (const sz of [-1, 1]) {
        const x = projects.x + sx * 29.7
        const z = projects.z + sz * 29.7
        const color = STATION_COLORS[index % STATION_COLORS.length]
        const group = new THREE.Group()
        group.position.set(x, 0, z)
        group.rotation.y = Math.atan2(projects.x - x, projects.z - z)

        const frame = new THREE.Mesh(frameGeometry, new THREE.MeshStandardMaterial({
          color: 0x10172d, emissive: color, emissiveIntensity: 0.35, roughness: 0.4, metalness: 0.7
        }))
        frame.position.y = 8.1
        frame.castShadow = true
        group.add(frame)
        for (const side of [-1, 1]) {
          const pole = new THREE.Mesh(poleGeometry, poleMaterial)
          pole.position.set(side * 5.6, 3.2, 0)
          pole.castShadow = true
          group.add(pole)
          const yaw = group.rotation.y
          this.colliders.push({
            x: x + Math.cos(yaw) * side * 5.6,
            z: z - Math.sin(yaw) * side * 5.6,
            r: 0.55, h: 6.4
          })
        }
        const sign = this.makeLabel(`project_title_${index}`, color, labelFor, 13.6)
        sign.position.set(0, 8.1, 0.4)
        group.add(sign)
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
    this.seedLandmarkClearZones()
    if (!this.facade) this.facade = makeFacadeTexture(this.rng)
    this.buildAutomationLab()
    this.buildSkillsTower()
    this.buildVideoStudio()
    this.buildContactBeacon()
  }

  /** Automation Lab: wide research block, glass dome, rotating radar. */
  private buildAutomationLab(): void {
    const district = districtById('automation')
    const p = this.landmarkSpot(district, 34, 12)
    const group = new THREE.Group()
    group.position.set(p.x, 0, p.z)
    group.rotation.y = Math.atan2(district.x - p.x, district.z - p.z)

    const texture = facadeVariant(this.facade!, 3, 1)
    const block = new THREE.Mesh(
      new THREE.BoxGeometry(27, 10, 18),
      new THREE.MeshStandardMaterial({
        map: texture, emissiveMap: texture, emissive: 0xffffff, emissiveIntensity: 0.8,
        roughness: 0.5, metalness: 0.4
      })
    )
    block.position.y = 5
    block.castShadow = true
    block.receiveShadow = true
    group.add(block)

    const dome = new THREE.Mesh(
      new THREE.SphereGeometry(7.5, 24, 12, 0, Math.PI * 2, 0, Math.PI / 2),
      new THREE.MeshStandardMaterial({
        color: 0x7c5cff, emissive: 0x8b5cf6, emissiveIntensity: 0.55,
        transparent: true, opacity: 0.72, roughness: 0.15, metalness: 0.2
      })
    )
    dome.position.set(-5, 10, 0)
    group.add(dome)

    // Radar dish on a mast, slowly sweeping (see update()).
    const mast = new THREE.Mesh(
      new THREE.CylinderGeometry(0.22, 0.32, 5, 8),
      new THREE.MeshStandardMaterial({ color: 0x334155, roughness: 0.4, metalness: 0.8 })
    )
    mast.position.set(8.5, 12.5, 0)
    group.add(mast)
    this.radar = new THREE.Group()
    this.radar.position.set(8.5, 15.2, 0)
    const dish = new THREE.Mesh(
      new THREE.SphereGeometry(3.4, 18, 8, 0, Math.PI * 2, 0, Math.PI / 3),
      new THREE.MeshStandardMaterial({
        color: 0xc4b5fd, emissive: 0x8b5cf6, emissiveIntensity: 0.4,
        roughness: 0.35, metalness: 0.6, side: THREE.DoubleSide
      })
    )
    dish.rotation.x = Math.PI * 0.72
    const tip = new THREE.Mesh(
      new THREE.SphereGeometry(0.34, 10, 8),
      new THREE.MeshBasicMaterial({ color: 0xe9d5ff })
    )
    tip.position.set(0, 1.1, 1.7)
    this.radar.add(dish, tip)
    group.add(this.radar)

    const trim = new THREE.Mesh(
      new THREE.BoxGeometry(27.6, 0.5, 18.6),
      new THREE.MeshBasicMaterial({ color: district.color })
    )
    trim.position.y = 10.15
    group.add(trim)

    this.group.add(group)
    this.colliders.push({ x: p.x, z: p.z, r: 14.5, h: 16 })
  }

  /** Skills Tower: tapered spire with glowing skill rings and a light beam. */
  private buildSkillsTower(): void {
    const district = districtById('skills')
    const p = this.landmarkSpot(district, 36, 12)
    const group = new THREE.Group()
    group.position.set(p.x, 0, p.z)

    const texture = facadeVariant(this.facade!, 4, 3)
    const tower = new THREE.Mesh(
      new THREE.CylinderGeometry(4.2, 7.2, 46, 10),
      new THREE.MeshStandardMaterial({
        map: texture, emissiveMap: texture, emissive: 0xffffff, emissiveIntensity: 0.8,
        roughness: 0.45, metalness: 0.45
      })
    )
    tower.position.y = 23
    tower.castShadow = true
    group.add(tower)

    const ringMaterial = new THREE.MeshBasicMaterial({ color: district.color })
    ;[12, 24, 36].forEach((y, i) => {
      const radius = 7.2 - (y / 46) * 3 + 0.55
      const ring = new THREE.Mesh(new THREE.TorusGeometry(radius, 0.22, 8, 40), ringMaterial)
      ring.rotation.x = Math.PI / 2
      ring.position.y = y
      ring.userData.pulseIndex = i
      group.add(ring)
    })

    const spire = new THREE.Mesh(
      new THREE.ConeGeometry(1.6, 9, 8),
      new THREE.MeshStandardMaterial({ color: 0x1e3a8a, emissive: 0x2563eb, emissiveIntensity: 0.7, roughness: 0.4, metalness: 0.6 })
    )
    spire.position.y = 50.5
    group.add(spire)
    const beaconMaterial = new THREE.MeshBasicMaterial({ color: 0xbfdbfe })
    this.beaconMaterials.push({ material: beaconMaterial, base: new THREE.Color(0xbfdbfe) })
    const beacon = new THREE.Mesh(new THREE.SphereGeometry(0.85, 12, 10), beaconMaterial)
    beacon.position.y = 55.6
    group.add(beacon)
    const glow = createGlowSprite(district.color, 13, 0.55)
    glow.position.y = 55.6
    group.add(glow)

    const beam = this.beamCone(district.color, 5.5, 60, 0.10)
    beam.position.y = 85
    group.add(beam)

    this.group.add(group)
    this.colliders.push({ x: p.x, z: p.z, r: 8.2, h: 56 })
  }

  /** Video Studio: screening block with a glowing screen and searchlights. */
  private buildVideoStudio(): void {
    const district = districtById('video')
    const p = this.landmarkSpot(district, 36, 12)
    const group = new THREE.Group()
    group.position.set(p.x, 0, p.z)
    group.rotation.y = Math.atan2(district.x - p.x, district.z - p.z)

    const texture = facadeVariant(this.facade!, 3, 1)
    const block = new THREE.Mesh(
      new THREE.BoxGeometry(25, 12, 17),
      new THREE.MeshStandardMaterial({
        map: texture, emissiveMap: texture, emissive: 0xffffff, emissiveIntensity: 0.75,
        roughness: 0.5, metalness: 0.4
      })
    )
    block.position.y = 6
    block.castShadow = true
    block.receiveShadow = true
    group.add(block)

    this.videoScreen = new THREE.MeshBasicMaterial({ map: makeScreenTexture() })
    const screen = new THREE.Mesh(new THREE.PlaneGeometry(17, 9.6), this.videoScreen)
    screen.position.set(0, 6.4, 8.56)
    group.add(screen)
    const marquee = new THREE.Mesh(
      new THREE.BoxGeometry(25.6, 0.65, 17.6),
      new THREE.MeshBasicMaterial({ color: district.color })
    )
    marquee.position.y = 12.2
    group.add(marquee)

    // Two searchlight beams sweeping from the roof corners.
    this.videoBeams = []
    for (const side of [-1, 1]) {
      const pivot = new THREE.Group()
      pivot.position.set(side * 10.5, 12.4, 6)
      const beam = this.beamCone(0xf9a8d4, 4.2, 46, 0.13)
      beam.position.y = 23 // apex sits on the pivot, opening upward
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
    this.colliders.push({ x: p.x, z: p.z, r: 14, h: 13 })
  }

  /** Contact beacon: comms tower behind the plaza with an orbiting ring. */
  private buildContactBeacon(): void {
    const district = districtById('contact')
    const p = this.landmarkSpot(district, 32, -14)
    const group = new THREE.Group()
    group.position.set(p.x, 0, p.z)

    const texture = facadeVariant(this.facade!, 3, 2)
    const tower = new THREE.Mesh(
      new THREE.CylinderGeometry(2.6, 5.2, 36, 10),
      new THREE.MeshStandardMaterial({
        map: texture, emissiveMap: texture, emissive: 0xffffff, emissiveIntensity: 0.8,
        roughness: 0.45, metalness: 0.45
      })
    )
    tower.position.y = 18
    tower.castShadow = true
    group.add(tower)

    this.contactOrbit = new THREE.Mesh(
      new THREE.TorusGeometry(6.4, 0.28, 8, 44),
      new THREE.MeshBasicMaterial({ color: district.color })
    )
    this.contactOrbit.position.y = 30
    this.contactOrbit.rotation.x = Math.PI / 2.6
    group.add(this.contactOrbit)

    const beaconMaterial = new THREE.MeshBasicMaterial({ color: 0xa7f3d0 })
    this.beaconMaterials.push({ material: beaconMaterial, base: new THREE.Color(0xa7f3d0) })
    const beacon = new THREE.Mesh(new THREE.SphereGeometry(1.05, 14, 12), beaconMaterial)
    beacon.position.y = 37.6
    group.add(beacon)
    const glow = createGlowSprite(district.color, 16, 0.6)
    glow.position.y = 37.6
    group.add(glow)

    const beam = this.beamCone(district.color, 4.5, 66, 0.11)
    beam.position.y = 70
    group.add(beam)

    this.group.add(group)
    this.colliders.push({ x: p.x, z: p.z, r: 6, h: 38 })
  }

  // ── Checkpoint gates ───────────────────────────────────────

  private buildCheckpointGates(): void {
    const pillarGeometry = new THREE.CylinderGeometry(0.5, 0.75, 10, 8)
    const pillarMaterial = new THREE.MeshStandardMaterial({
      color: 0x232c52, roughness: 0.35, metalness: 0.8
    })

    CHECKPOINTS.forEach((checkpoint, index) => {
      const district = districtById(checkpoint.districtId)
      const isFinish = index === CHECKPOINTS.length - 1
      const isStart = index === 0
      // Gate faces along the approach direction (centre → district); the
      // start arch faces +Z, the car's spawn heading.
      const dir = isStart ? { x: 0, z: 1 } : outward(district)
      const group = new THREE.Group()
      group.position.set(checkpoint.x, 0, checkpoint.z)
      group.rotation.y = Math.atan2(dir.x, dir.z)

      const material = new THREE.MeshStandardMaterial({
        color: district.color, emissive: district.color, emissiveIntensity: 0.35,
        roughness: 0.3, metalness: 0.4, transparent: true, opacity: 0.92
      })
      const ringRadius = isFinish ? 11 : 9.5
      const ring = new THREE.Mesh(new THREE.TorusGeometry(ringRadius, 0.34, 10, 48), material)
      ring.position.y = ringRadius + 0.4
      group.add(ring)

      const groundRing = new THREE.Mesh(
        new THREE.TorusGeometry(checkpoint.radius, 0.2, 6, 56).rotateX(Math.PI / 2),
        material
      )
      groundRing.position.y = 0.14
      group.add(groundRing)

      for (const side of [-1, 1]) {
        const pillar = new THREE.Mesh(pillarGeometry, pillarMaterial)
        pillar.position.set(side * (ringRadius + 1.1), 5, 0)
        pillar.castShadow = true
        group.add(pillar)
        this.colliders.push({
          x: checkpoint.x + dir.z * side * (ringRadius + 1.1),
          z: checkpoint.z - dir.x * side * (ringRadius + 1.1),
          r: 0.9, h: 10
        })
      }

      // Guidance beam, only lit for the active checkpoint.
      const beamMaterial = new THREE.MeshBasicMaterial({
        color: district.color, transparent: true, opacity: 0,
        blending: THREE.AdditiveBlending, depthWrite: false,
        side: THREE.DoubleSide, fog: false
      })
      const beam = new THREE.Mesh(
        new THREE.CylinderGeometry(2.6, 1.1, 52, 16, 1, true),
        beamMaterial
      )
      beam.position.y = 32
      beam.visible = false
      beam.renderOrder = 4
      group.add(beam)

      const glow = createGlowSprite(district.color, 12, 0.3)
      glow.position.y = ringRadius * 2 + 0.4
      group.add(glow)

      if (isFinish) {
        const banner = new THREE.Mesh(
          new THREE.PlaneGeometry(13, 1.7),
          new THREE.MeshBasicMaterial({ map: makeCheckerTexture(), side: THREE.DoubleSide })
        )
        banner.position.y = ringRadius * 2 + 1.6
        group.add(banner)
      }

      this.group.add(group)
      this.gates.push({
        group, ring, material, beam, beamMaterial, glow,
        baseColor: new THREE.Color(district.color)
      })
    })
  }

  // ── Sky: moon ──────────────────────────────────────────────

  private buildSky(): void {
    const moon = new THREE.Mesh(
      new THREE.SphereGeometry(40, 28, 20),
      new THREE.MeshBasicMaterial({ map: makeMoonTexture(this.rng), fog: false })
    )
    moon.position.set(-430, 315, -640)
    const glow = createGlowSprite(0xc7d2fe, 230, 0.5, false)
    glow.position.copy(moon.position)
    this.group.add(moon, glow)
  }

  // ── Ambient life: drones + hover traffic ───────────────────

  private buildTraffic(): void {
    // Closed loop polyline for hover vehicles.
    let start = 0
    for (const s of ROADS.loop) {
      this.trafficPath.push({ a: s.a, b: s.b, dir: s.dir, length: s.length, start })
      start += s.length
    }
    this.trafficTotal = start

    const bodyPalette = [0x334155, 0x4c1d95, 0x155e75, 0x831843, 0x14532d]
    for (let i = 0; i < this.counts.vehicles; i++) {
      const group = new THREE.Group()
      const accent = CITY_DISTRICTS[i % CITY_DISTRICTS.length].color
      const body = new THREE.Mesh(
        new THREE.BoxGeometry(2.2, 0.55, 4.6),
        new THREE.MeshStandardMaterial({
          color: bodyPalette[i % bodyPalette.length], roughness: 0.3, metalness: 0.8,
          emissive: accent, emissiveIntensity: 0.14
        })
      )
      body.castShadow = true
      const cabin = new THREE.Mesh(
        new THREE.BoxGeometry(1.7, 0.5, 2.1),
        new THREE.MeshStandardMaterial({
          color: 0x0b1226, emissive: accent, emissiveIntensity: 0.55, roughness: 0.15, metalness: 0.6
        })
      )
      cabin.position.set(0, 0.48, -0.2)
      const strip = new THREE.Mesh(
        new THREE.BoxGeometry(2.26, 0.13, 0.35),
        new THREE.MeshBasicMaterial({ color: accent })
      )
      strip.position.set(0, 0.02, 2.32)
      const underglow = createGlowSprite(accent, 5.2, 0.4)
      underglow.position.y = -0.55
      group.add(body, cabin, strip, underglow)
      group.position.y = 1.25
      this.group.add(group)
      const forward = i % 2 === 0
      this.vehicles.push({
        group,
        distance: (i / this.counts.vehicles) * this.trafficTotal,
        speed: (forward ? 1 : -1) * (13 + this.rng() * 7),
        lane: forward ? 3.6 : -3.6,
        bobPhase: this.rng() * Math.PI * 2
      })
    }
    this.placeVehicles(0)

    // One drone per district (fewer on low), orbiting above the plaza.
    CITY_DISTRICTS.slice(0, this.counts.drones).forEach((district, i) => {
      const group = new THREE.Group()
      const body = new THREE.Mesh(
        new THREE.SphereGeometry(0.95, 14, 10),
        new THREE.MeshStandardMaterial({
          color: 0x1e293b, emissive: district.color, emissiveIntensity: 0.35,
          roughness: 0.3, metalness: 0.8
        })
      )
      body.scale.set(1, 0.5, 1)
      const ring = new THREE.Mesh(
        new THREE.TorusGeometry(1.35, 0.08, 8, 28).rotateX(Math.PI / 2),
        new THREE.MeshBasicMaterial({ color: district.color })
      )
      const eye = new THREE.Mesh(
        new THREE.SphereGeometry(0.26, 10, 8),
        new THREE.MeshBasicMaterial({ color: 0xf8fafc })
      )
      eye.position.set(0, -0.12, 0.8)
      const glow = createGlowSprite(district.color, 4.2, 0.5)
      group.add(body, ring, eye, glow)
      this.group.add(group)
      this.drones.push({
        group,
        centre: { x: district.x, z: district.z },
        radius: district.id === 'projects' ? 40 : 27 + i * 1.5,
        height: 23 + i * 2.2,
        speed: (i % 2 === 0 ? 1 : -1) * (0.16 + this.rng() * 0.08),
        phase: this.rng() * Math.PI * 2
      })
    })
    this.placeDrones(0)
  }

  private placeVehicles(time: number): void {
    for (const vehicle of this.vehicles) {
      const wrapped = ((vehicle.distance % this.trafficTotal) + this.trafficTotal) % this.trafficTotal
      const leg = this.trafficPath.find(l => wrapped >= l.start && wrapped <= l.start + l.length)
        ?? this.trafficPath[0]
      const along = wrapped - leg.start
      const dir = vehicle.speed >= 0 ? leg.dir : { x: -leg.dir.x, z: -leg.dir.z }
      // Lane offset is signed in loop space, so opposing traffic keeps apart.
      const px = leg.dir.z * vehicle.lane
      const pz = -leg.dir.x * vehicle.lane
      vehicle.group.position.set(
        leg.a.x + leg.dir.x * along + px,
        1.25 + Math.sin(time * 2.1 + vehicle.bobPhase) * 0.14,
        leg.a.z + leg.dir.z * along + pz
      )
      vehicle.group.rotation.y = Math.atan2(dir.x, dir.z)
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

  // ── Ground dust (light; the sky already has stars/particles) ─

  private buildDust(): void {
    const count = this.counts.dust
    const positions = new Float32Array(count * 3)
    const colors = new Float32Array(count * 3)
    const color = new THREE.Color()
    for (let i = 0; i < count; i++) {
      const s = ROADS.all[Math.floor(this.rng() * ROADS.all.length)]
      const t = this.rng()
      const offset = (this.rng() * 2 - 1) * 16
      positions[i * 3] = s.a.x + (s.b.x - s.a.x) * t + s.dir.z * offset
      positions[i * 3 + 1] = 0.6 + this.rng() * 13
      positions[i * 3 + 2] = s.a.z + (s.b.z - s.a.z) * t - s.dir.x * offset
      color.set(s.color).lerp(new THREE.Color(0xffffff), 0.55)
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

  // ── Per-frame update ───────────────────────────────────────

  /**
   * @param time          elapsed seconds (pulse phases)
   * @param delta         frame delta seconds (traffic/drone motion)
   * @param reducedMotion freeze ambient motion and pulses; states stay readable
   * @param activeCheckpoint index into `checkpoints`, or -1 for no race
   *        (all gates dim but visible). Gates before it read as completed
   *        (green, calm), the active one pulses with a guidance beam,
   *        later ones stay dim.
   */
  public update(time: number, delta: number, reducedMotion: boolean, activeCheckpoint: number): void {
    if (this.disposed) return
    const dt = clamp(delta, 0, 0.05)
    if (!reducedMotion) this.phase += dt
    const t = reducedMotion ? 0 : time
    const pulse = reducedMotion ? 0.5 : 0.5 + 0.5 * Math.sin(time * 4.2)

    // Checkpoint gate states.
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
        // Upcoming, or no race at all: dim but clearly visible.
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
      this.padTexture.offset.y = reducedMotion ? 0 : -(this.phase * 0.85 % 1)
      this.padMaterial.opacity = reducedMotion ? 0.9 : 0.78 + pulse * 0.22
    }

    // Ambient motion (all frozen under reduced motion).
    if (!reducedMotion) {
      for (const vehicle of this.vehicles) vehicle.distance += vehicle.speed * dt
      this.placeVehicles(t)
      this.placeDrones(t)
      if (this.radar) this.radar.rotation.y = t * 0.55
      this.videoBeams.forEach((pivot, i) => {
        pivot.rotation.z = (i === 0 ? -1 : 1) * (0.38 + Math.sin(t * 0.7 + i * 2.1) * 0.22)
        pivot.rotation.x = Math.sin(t * 0.5 + i * 1.4) * 0.16
      })
      if (this.contactOrbit) {
        this.contactOrbit.rotation.z = t * 0.4
        this.contactOrbit.position.y = 30 + Math.sin(t * 0.9) * 1.2
      }
      if (this.dust) {
        this.dust.rotation.y = Math.sin(t * 0.045) * 0.012
        this.dust.position.y = Math.sin(t * 0.35) * 0.5
      }
    }
    if (this.videoScreen) {
      const flicker = reducedMotion ? 1 : 0.94 + Math.sin(time * 7.3) * 0.03 + Math.sin(time * 23.7) * 0.02
      this.videoScreen.color.setScalar(flicker)
    }
    this.beaconMaterials.forEach(({ material, base }, i) => {
      const on = reducedMotion || Math.sin(time * 2.4 + i * 2.2) > -0.25
      material.color.copy(base).multiplyScalar(on ? 1 : 0.25)
    })
  }

  /** Repaint every district sign and project billboard (language switch). */
  public refreshLabels(labelFor: (key: string) => string): void {
    for (const entry of this.labels) paintLabel(entry, labelFor(entry.key))
  }

  public dispose(): void {
    if (this.disposed) return
    this.disposed = true
    // Shared glow texture / unit plane are flagged userData.shared in utils,
    // so disposeObject leaves them alive for the rest of the world.
    disposeObject(this.group)
    this.colliders.length = 0
    this.labels.length = 0
    this.gates.length = 0
    this.drones.length = 0
    this.vehicles.length = 0
    this.videoBeams = []
    this.beaconMaterials = []
    this.facade = null
    this.padMaterial = null
    this.padTexture = null
    this.dust = null
    this.radar = null
    this.videoScreen = null
    this.contactOrbit = null
  }
}
