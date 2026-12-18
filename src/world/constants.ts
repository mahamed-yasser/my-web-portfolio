/**
 * Single source of truth for world dimensions and layouts.
 * (Before, the car was clamped to ±200 while rings were placed up to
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

export interface RingPlacement {
  x: number
  y: number
  z: number
  color: number
}

/**
 * Collectible rings: small, low (y = 2, inside the Space-jump arc and the
 * 4-unit pickup radius from the ground) and parked on island rims / open
 * plaza edges — never over a bridge deck or a project station. Every centre
 * is ≥13.9 units from a bridge centreline (deck half-width 6.5) and ≥16
 * units from a project station; scripts/verify-clearance.mjs checks this.
 * Count stays at 14 so achievement totals and saved ring ids are unchanged.
 */
export const RING_LAYOUT: readonly RingPlacement[] = [
  { x: 0, y: 2, z: -34, color: 0x7dd3fc },
  { x: -38, y: 2, z: -14, color: 0x7dd3fc },
  { x: -155, y: 2, z: -133, color: 0xa78bfa },
  { x: -106, y: 2, z: -128, color: 0xa78bfa },
  { x: -154, y: 2, z: -92, color: 0xa78bfa },
  { x: 153, y: 2, z: -39, color: 0x22d3ee },
  { x: 162, y: 2, z: -72, color: 0x22d3ee },
  { x: -155, y: 2, z: 153, color: 0x60a5fa },
  { x: -154, y: 2, z: 112, color: 0x60a5fa },
  { x: 155, y: 2, z: 163, color: 0xf472b6 },
  { x: 154, y: 2, z: 122, color: 0xf472b6 },
  { x: 106, y: 2, z: 158, color: 0xf472b6 },
  { x: 0, y: 2, z: 315, color: 0x34d399 },
  { x: 34, y: 2, z: 296, color: 0x34d399 }
]

export const TOTAL_RINGS = RING_LAYOUT.length
