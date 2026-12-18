import * as THREE from 'three'
import { RING_LAYOUT } from './constants.js'
import { createGlowSprite, disposeObject } from './utils.js'

// Collectible rings only. They are deliberately small and low (see
// RING_LAYOUT) so they read as pickups at the island edges, never as
// gates blocking the driving view.

// ─────────────────────────────────────────────────────────────
// Ring
// ─────────────────────────────────────────────────────────────

let ringGeo: THREE.TorusGeometry | null = null
let innerRingGeo: THREE.TorusGeometry | null = null

const COLLECT_DURATION = 0.5

export class NeonRing {
  public readonly group = new THREE.Group()
  public readonly position: THREE.Vector3 = this.group.position
  public readonly baseY: number
  public collected = false
  // Generous vs the 1.55-unit visual, so a ground pass or a Space jump collects.
  public readonly collectRadius = 4

  private bobTime = Math.random() * Math.PI * 2
  private collectT = -1
  private readonly ringMat: THREE.MeshStandardMaterial
  private readonly innerMat: THREE.MeshStandardMaterial
  private readonly glow: THREE.Sprite

  constructor(x: number, y: number, z: number, color: number = 0xff00ff) {
    this.baseY = y
    const c = new THREE.Color(color)

    if (!ringGeo || !innerRingGeo) {
      ringGeo = new THREE.TorusGeometry(1.55, 0.09, 12, 36)
      innerRingGeo = new THREE.TorusGeometry(1.22, 0.035, 8, 32)
      ringGeo.userData.shared = true
      innerRingGeo.userData.shared = true
    }

    this.ringMat = new THREE.MeshStandardMaterial({
      color: c,
      emissive: c,
      emissiveIntensity: 2.6,
      transparent: true,
      opacity: 0.92
    })
    this.innerMat = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      emissive: c,
      emissiveIntensity: 1.6,
      transparent: true,
      opacity: 0.45
    })
    this.group.add(new THREE.Mesh(ringGeo, this.ringMat), new THREE.Mesh(innerRingGeo, this.innerMat))

    // Fake light (sprite) instead of a PointLight
    this.glow = createGlowSprite(c, 4.2, 0.32)
    this.group.add(this.glow)

    this.group.position.set(x, y, z)
  }

  public update(delta: number): void {
    if (this.collectT >= 0) {
      this.collectT += delta
      const t = Math.min(this.collectT / COLLECT_DURATION, 1)
      this.group.scale.setScalar(1 + t * 0.9)
      this.ringMat.opacity = 0.92 * (1 - t)
      this.innerMat.opacity = 0.45 * (1 - t)
      this.glow.material.opacity = 0.32 * (1 - t)
      if (t >= 1) {
        this.group.visible = false
        this.collectT = -1
      }
      return
    }
    if (this.collected) return

    this.bobTime += delta * 2
    this.group.position.y = this.baseY + Math.sin(this.bobTime) * 0.22
    this.group.rotation.y += delta * 0.4
    this.group.rotation.x = Math.sin(this.bobTime * 0.5) * 0.1
  }

  public contains(point: THREE.Vector3): boolean {
    return !this.collected && this.group.position.distanceToSquared(point) <= this.collectRadius ** 2
  }

  /** Marks the ring collected and plays the pop animation. Returns false if already collected. */
  public collect(): boolean {
    if (this.collected) return false
    this.collected = true
    this.collectT = 0
    return true
  }

  public reset(): void {
    this.collected = false
    this.collectT = -1
    this.group.visible = true
    this.group.scale.setScalar(1)
    this.ringMat.opacity = 0.92
    this.innerMat.opacity = 0.45
    this.glow.material.opacity = 0.32
  }

  public dispose(): void {
    disposeObject(this.group)
  }
}

// ─────────────────────────────────────────────────────────────
// Field (everything together)
// ─────────────────────────────────────────────────────────────

export interface RingCollectEvent {
  ring: NeonRing
  index: number
  /** Stable id ("ring-0" …) – use it for persistent achievements. */
  id: string
}

export const ringId = (index: number): string => `ring-${index}`

export class MiniGameField {
  public readonly group = new THREE.Group()
  public readonly rings: NeonRing[] = []

  constructor(scene?: THREE.Scene) {
    for (const p of RING_LAYOUT) {
      const ring = new NeonRing(p.x, p.y, p.z, p.color)
      this.rings.push(ring)
      this.group.add(ring.group)
    }
    scene?.add(this.group)
  }

  public get totalRings(): number {
    return this.rings.length
  }

  public get collectedRings(): number {
    return this.rings.reduce((n, r) => n + (r.collected ? 1 : 0), 0)
  }

  public update(delta: number): void {
    for (const ring of this.rings) ring.update(delta)
  }

  /** Collects every ring within reach of `point`. Returns how many were collected. */
  public collectRings(point: THREE.Vector3, onCollect?: (event: RingCollectEvent) => void): number {
    let count = 0
    this.rings.forEach((ring, index) => {
      if (ring.contains(point) && ring.collect()) {
        count++
        onCollect?.({ ring, index, id: ringId(index) })
      }
    })
    return count
  }

  public resetRings(): void {
    for (const ring of this.rings) ring.reset()
  }

  public dispose(): void {
    disposeObject(this.group)
  }
}

/** Legacy helper – prefer `new MiniGameField(scene)`. */
export function createMiniGameElements(scene: THREE.Scene) {
  const field = new MiniGameField(scene)
  return { rings: field.rings, field }
}

