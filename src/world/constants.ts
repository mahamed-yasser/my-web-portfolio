/**
 * Single source of truth for world dimensions and layouts.
 * (Before, the car was clamped to ±200 while ramps/rings were placed up to
 *  ±320, so many of them were physically unreachable.)
 */
export const WORLD = {
  /** The drivable square is [-HALF_SIZE, HALF_SIZE] on X and Z. */
  HALF_SIZE: 400,
  /** Camera far plane – must reach the sky dome. */
  CAMERA_FAR: 3000,
  /** Radius of the sky dome (stars, planets, sun). */
  SKY_RADIUS: 900
} as const

export interface RampPlacement {
  x: number
  z: number
  color: number
  /** Rotation around Y. The ramp climbs toward its local -Z. */
  yaw?: number
}

export interface RingPlacement {
  x: number
  y: number
  z: number
  color: number
}

export const RAMP_LAYOUT: readonly RampPlacement[] = [
  // One optional jump ramp on the outer rim of each island, facing outward.
  // Centres are >26 units from every bridge centreline (deck half-width 6.5),
  // so no ramp ever sits in or blocks a driving route.
  { x: 0, z: -34, color: 0x7dd3fc, yaw: 0 },
  { x: -155, z: -133, color: 0xa78bfa, yaw: 0.835 },
  { x: 153, z: -39, color: 0x22d3ee, yaw: -0.785 },
  { x: -155, z: 153, color: 0x60a5fa, yaw: 2.307 },
  { x: 155, z: 163, color: 0xf472b6, yaw: -2.307 },
  { x: 0, z: 315, color: 0x34d399, yaw: Math.PI }
]

export const RING_LAYOUT: readonly RingPlacement[] = [
  // Six rings beyond the island-rim jump ramps, then reachable rings over
  // island plazas and bridge approaches (never physical obstacles).
  { x: 0, y: 9, z: -48, color: 0x7dd3fc },
  { x: -166, y: 10, z: -143, color: 0xa78bfa },
  { x: 164, y: 10, z: -28, color: 0x22d3ee },
  { x: -166, y: 10, z: 163, color: 0x60a5fa },
  { x: 166, y: 10, z: 173, color: 0xf472b6 },
  { x: 0, y: 10, z: 329, color: 0x34d399 },
  { x: -130, y: 11, z: -110, color: 0xa78bfa },
  { x: 120, y: 12, z: -72, color: 0x22d3ee },
  { x: -130, y: 11, z: 130, color: 0x60a5fa },
  { x: 130, y: 11, z: 140, color: 0xf472b6 },
  { x: 0, y: 12, z: 280, color: 0x34d399 },
  { x: -62, y: 10, z: -53, color: 0xaa00ff },
  { x: 62, y: 10, z: 70, color: 0xffaa00 },
  { x: 0, y: 10, z: 150, color: 0x00ff88 }
]

export const TOTAL_RINGS = RING_LAYOUT.length

