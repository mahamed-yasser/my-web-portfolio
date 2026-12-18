// Geometric clearance check for the archipelago world.
//
// Builds PortfolioCity headlessly (canvas stubbed) at high quality and
// measures every placed decoration footprint against the bridge
// centrelines and the project stations, so routes and stations stay
// visually clear. Also checks the gameplay markers that intentionally
// sit near a route: boost pads (flat, side lane), crystal-hunt spots
// (deck edge) and collectible rings (low, off-route, Space-reachable).
//
// Run: node scripts/verify-clearance.mjs
import assert from 'node:assert/strict'
import { register } from 'node:module'

// Source files import each other with bundler-style `.js` specifiers;
// map those to the `.ts` files so Node's type stripping can load them.
register(
  'data:text/javascript,' +
    encodeURIComponent(`
      import { existsSync } from 'node:fs'
      import { fileURLToPath } from 'node:url'
      export async function resolve(specifier, context, next) {
        if (specifier.endsWith('.js') && context.parentURL) {
          const candidate = new URL(specifier.replace(/\\.js$/, '.ts'), context.parentURL)
          if (existsSync(fileURLToPath(candidate))) {
            return { url: candidate.href, shortCircuit: true }
          }
        }
        return next(specifier, context)
      }
    `)
)

// ── Minimal canvas/DOM stub (city textures are procedural) ──────
const gradient = { addColorStop() {} }
const ctxStub = new Proxy({}, {
  get: (_target, prop) => {
    if (prop === 'measureText') return () => ({ width: 10 })
    if (prop === 'createLinearGradient' || prop === 'createRadialGradient') return () => gradient
    return () => {}
  },
  set: () => true
})
globalThis.document = {
  dir: 'ltr',
  documentElement: { dir: 'ltr' },
  createElement: () => ({
    width: 0,
    height: 0,
    getContext: () => ctxStub
  })
}

const THREE = await import('three')
const {
  PortfolioCity,
  BRIDGE_SEGMENTS,
  PROJECT_STATION_POSITIONS,
  CRYSTAL_HUNT_SPOTS
} = await import('../src/world/city.ts')
const { RING_LAYOUT } = await import('../src/world/constants.ts')

const BRIDGE_HALF = 6.5 // deck half-width (city.ts BRIDGE_WIDTH / 2)
const STATION_PLATFORM_R = 3.6

const city = new PortfolioCity(new THREE.Scene(), {
  quality: 'high',
  labelFor: key => key
})

function distanceToSegment(px, pz, { a, b }) {
  const dx = b.x - a.x
  const dz = b.z - a.z
  const lengthSq = dx * dx + dz * dz || 1
  const t = Math.max(0, Math.min(1, ((px - a.x) * dx + (pz - a.z) * dz) / lengthSq))
  return Math.hypot(px - (a.x + dx * t), pz - (a.z + dz * t))
}
const toBridges = (x, z) => Math.min(...BRIDGE_SEGMENTS.map(s => distanceToSegment(x, z, s)))
const toStations = (x, z) =>
  Math.min(...PROJECT_STATION_POSITIONS.map(s => Math.hypot(x - s.x, z - s.z)))

const fmt = n => n.toFixed(2)

// ── Scatter + stones + gateway pillars + hologram pedestals ─────
const scatterKinds = new Set(['crystal', 'tree', 'rock', 'shroom', 'centre-stone'])
const byKind = new Map()
for (const d of city.decorationPositions) {
  const entry = {
    ...d,
    bridge: toBridges(d.x, d.z),
    station: toStations(d.x, d.z)
  }
  if (!byKind.has(d.kind)) byKind.set(d.kind, [])
  byKind.get(d.kind).push(entry)
}

console.log('Decoration clearance (high quality, actual placed footprints):')
let scatterMinBridge = Infinity
let scatterMinStation = Infinity
for (const [kind, items] of [...byKind.entries()].sort()) {
  const minBridge = Math.min(...items.map(i => i.bridge))
  const minBridgeEdge = Math.min(...items.map(i => i.bridge - i.radius - BRIDGE_HALF))
  const minStation = Math.min(...items.map(i => i.station))
  const minStationEdge = Math.min(...items.map(i => i.station - i.radius - STATION_PLATFORM_R))
  console.log(
    `  ${kind.padEnd(18)} n=${String(items.length).padStart(3)}  ` +
    `bridge centre ≥ ${fmt(minBridge)} (edge clear of deck ≥ ${fmt(minBridgeEdge)})  ` +
    `station centre ≥ ${fmt(minStation)} (edge clear of platform ≥ ${fmt(minStationEdge)})`
  )
  if (scatterKinds.has(kind)) {
    scatterMinBridge = Math.min(scatterMinBridge, minBridge)
    scatterMinStation = Math.min(scatterMinStation, minStation)
    // Rim-only rule: centres well off every deck and away from stations.
    assert.ok(minBridge >= 12, `${kind} centre ${fmt(minBridge)} from a bridge centreline (< 12)`)
    assert.ok(minBridgeEdge >= 4, `${kind} edge only ${fmt(minBridgeEdge)} clear of a deck (< 4)`)
    assert.ok(minStation >= 18.5, `${kind} centre ${fmt(minStation)} from a project station (< 18.5)`)
  }
}
// Intentional side pillars / pedestals: off the deck, away from stations.
for (const kind of ['arch-pillar', 'checkpoint-pillar', 'hologram-pedestal']) {
  const items = byKind.get(kind) ?? []
  assert.ok(items.length > 0, `no ${kind} recorded`)
  const minBridgeEdge = Math.min(...items.map(i => i.bridge - i.radius - BRIDGE_HALF))
  const minStation = Math.min(...items.map(i => i.station))
  assert.ok(minBridgeEdge >= 1.5, `${kind} edge only ${fmt(minBridgeEdge)} clear of a deck (< 1.5)`)
  assert.ok(minStation >= 14, `${kind} centre ${fmt(minStation)} from a project station (< 14)`)
}

// ── Boost pads: flat side-lane decals ───────────────────────────
const padOffsets = city.boostPads.map(p => toBridges(p.x, p.z))
console.log(
  `Boost pads: n=${city.boostPads.length}, centre offset from centreline ` +
  `${fmt(Math.min(...padOffsets))}…${fmt(Math.max(...padOffsets))} ` +
  `(decal 3.4 wide spans ${fmt(Math.min(...padOffsets) - 1.7)}…${fmt(Math.max(...padOffsets) + 1.7)}, deck half-width ${BRIDGE_HALF})`
)
assert.ok(Math.min(...padOffsets) >= 4, 'boost pad centre too close to the centreline')
assert.ok(Math.max(...padOffsets) + 1.7 <= BRIDGE_HALF, 'boost pad decal spills off the deck')

// ── Crystal-hunt spots on decks: at the edge, small visual ──────
const huntBridge = CRYSTAL_HUNT_SPOTS.map(s => toBridges(s.x, s.z)).filter(d => d < BRIDGE_HALF)
console.log(
  `Crystal-hunt spots: n=${CRYSTAL_HUNT_SPOTS.length}, on-deck spots=${huntBridge.length} ` +
  `at offset ${huntBridge.map(fmt).join(', ')} (deck half-width ${BRIDGE_HALF})`
)
assert.ok(huntBridge.every(d => d >= 5), 'crystal-hunt spot too close to a bridge centreline')

// ── Collectible rings: low, off-route, reachable without structures ──
// Car hover height 0.7, Space jump apex ≈ 0.7 + 9²/(2·28) ≈ 2.15,
// pickup radius 4 (minigames.ts) — a ground pass under a y=2 ring collects.
const ringBridge = Math.min(...RING_LAYOUT.map(r => toBridges(r.x, r.z)))
const ringStation = Math.min(...RING_LAYOUT.map(r => toStations(r.x, r.z)))
const ringY = RING_LAYOUT.map(r => r.y)
console.log(
  `Collectible rings: n=${RING_LAYOUT.length}, y=${Math.min(...ringY)}…${Math.max(...ringY)}, ` +
  `bridge centre ≥ ${fmt(ringBridge)}, station centre ≥ ${fmt(ringStation)}`
)
assert.ok(Math.max(...ringY) <= 2.2, 'ring too high to collect with a Space jump')
assert.ok(ringBridge >= 12, `ring centre ${fmt(ringBridge)} from a bridge centreline (< 12)`)
assert.ok(ringStation >= 14, `ring centre ${fmt(ringStation)} from a project station (< 14)`)

console.log(
  `Clearance OK: scatter bridge centre ≥ ${fmt(scatterMinBridge)}, ` +
  `station centre ≥ ${fmt(scatterMinStation)}; routes and stations are clear.`
)
city.dispose()
