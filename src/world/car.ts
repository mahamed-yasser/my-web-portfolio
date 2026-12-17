import * as THREE from 'three'
import type { CarControls, RampSample, RampSurface } from './types.js'
import { WORLD } from './constants.js'
import { clamp, createGlowSprite, damp, disposeObject, getGlowTexture, lerp, wrapAngle } from './utils.js'

export type { CarControls } from './types.js'

export interface HoverCarOptions {
  bodyColor?: number
  detailColor?: number
  neonColor?: number
  thrusterColor?: number
  maxSpeed?: number
  boostMaxSpeed?: number
  worldBound?: number
  /** Real point lights (front + underglow). Turn off on weak GPUs. */
  dynamicLights?: boolean
}

/** Shared crystal materials built once per car (see build()). */
interface CarMaterials {
  hull: THREE.MeshStandardMaterial
  blade: THREE.MeshStandardMaterial
  dark: THREE.MeshStandardMaterial
  glass: THREE.MeshStandardMaterial
  aurora: THREE.MeshBasicMaterial
  neonFront: THREE.MeshBasicMaterial
  neonRear: THREE.MeshBasicMaterial
  neonSide: THREE.MeshBasicMaterial
  ring: THREE.MeshStandardMaterial
  flame: THREE.MeshBasicMaterial
}

/** Physics values were tuned at 60 FPS, so dt is normalised to this. */
const REFERENCE_FPS = 60
/** Clamp dt so tab-switching / lag spikes don't teleport the car. */
const MAX_DELTA = 1 / 20
const GRAVITY = 28
const MIN_JUMP_AIRTIME = 0.4
const BASE_HOVER = 0.7
const RAMP_CLEARANCE = 0.8
/** Lowest the car body may sit above the surface (keeps it out of the deck). */
const MIN_CLEARANCE = 0.45
/** Recycled boost/drift particle pool size (hard cap, no allocation). */
const PARTICLE_CAPACITY = 240

export class FuturisticHoverCar {
  /** Root object: world position + yaw only. Add this to the scene. */
  public readonly group = new THREE.Group()
  /** Same reference as group.position. */
  public readonly position: THREE.Vector3 = this.group.position
  public velocity = 0
  public angle = 0
  public verticalVelocity = 0
  /** Total horizontal distance driven (world units). */
  public distanceTraveled = 0

  /** Fired on landing after a real jump (airTime in seconds). */
  public onJump?: (airTime: number) => void
  public onLand?: (impactSpeed: number) => void
  /** Fired when boost is pressed while moving. */
  public onBoost?: () => void

  // Visual body (pitch / roll / bobbing) – separate from the physics root
  private readonly body = new THREE.Group()

  private readonly bodyColor: number
  private readonly detailColor: number
  private readonly neonColor: number
  private readonly thrusterColor: number
  private readonly dynamicLights: boolean

  // Tuning
  private readonly MAX_SPEED: number
  private readonly BOOST_MAX: number
  private readonly WORLD_BOUND: number
  private readonly ACCELERATION = 0.035
  private readonly BRAKE_FORCE = 0.07
  private readonly FRICTION = 0.94
  private readonly TURN_RATE = 0.048
  private readonly BOB_AMPLITUDE = 0.05

  // State
  private ramps: readonly RampSurface[] = []
  private lastSample: RampSample | null = null
  private grounded = true
  private airTime = 0
  private groundHeight = 0
  private hoverTime = 0
  private pitch = 0
  private roll = 0
  private rampTilt = 0
  private impact = 0
  private boostFactor = 0
  private speedRatio = 0
  private lightingScale = 1
  private targetLightingScale = 1
  private wasBoosting = false
  private wasJumping = false
  private wasResetting = false
  private smoothedThrottle = 0
  private smoothedSteering = 0
  private driftFactor = 0
  private reducedMotion = false

  // Animated parts
  private frontLight?: THREE.PointLight
  private underglowLight?: THREE.PointLight
  private rearGlow!: THREE.Sprite
  private headGlow!: THREE.Sprite
  private thrusterGlowMaterial?: THREE.MeshStandardMaterial
  private shadow!: THREE.Mesh
  private coreGroup!: THREE.Group
  private coreMesh!: THREE.Mesh
  private coreInner!: THREE.Mesh
  private coreGlow!: THREE.Sprite
  private coreMaterial!: THREE.MeshStandardMaterial
  private coreRings: THREE.Mesh[] = []
  private wingPivots: THREE.Group[] = []
  private canardPivots: THREE.Group[] = []
  private flameMeshes: THREE.Mesh[] = []
  private flameMaterial!: THREE.MeshBasicMaterial
  private auroraMaterial!: THREE.MeshBasicMaterial
  /** Unlit neon materials whose brightness follows speed/boost/lighting. */
  private glowMaterials: Array<{
    material: THREE.MeshBasicMaterial
    base: THREE.Color
    strength: number
  }> = []
  // Recycled particle pool (boost trail + drift sparks), world-space.
  private particlePoints!: THREE.Points
  private particlePositions!: Float32Array
  private particleColors!: Float32Array
  private particleVelocities!: Float32Array
  private particleBaseColors!: Float32Array
  private particleLife!: Float32Array
  private particleMaxLife!: Float32Array
  private particleCursor = 0
  private particleSpawnAccumulator = 0
  private readonly _emitter = new THREE.Vector3()
  private readonly _particleColor = new THREE.Color()

  private readonly _forward = new THREE.Vector3()

  constructor(options: HoverCarOptions = {}) {
    this.bodyColor = options.bodyColor ?? 0x565fd6
    this.detailColor = options.detailColor ?? 0xd65eff
    this.neonColor = options.neonColor ?? 0x00e5ff
    this.thrusterColor = options.thrusterColor ?? 0x8a5cff
    this.MAX_SPEED = options.maxSpeed ?? 1.2
    this.BOOST_MAX = options.boostMaxSpeed ?? 2.2
    this.WORLD_BOUND = options.worldBound ?? WORLD.HALF_SIZE
    this.dynamicLights = options.dynamicLights ?? true

    this.group.add(this.body)
    this.build()
    this.group.position.set(0, BASE_HOVER, 0)
  }

  // ───────────────────────────────────────────────────────────
  // Public API
  // ───────────────────────────────────────────────────────────

  /** Approximate speed for HUDs. */
  public get speedKmh(): number {
    return Math.abs(this.velocity) * REFERENCE_FPS * 3.6 * 0.5
  }

  public get isAirborne(): boolean {
    return !this.grounded
  }

  public get isOnRamp(): boolean {
    return this.grounded && this.lastSample !== null
  }

  /** Smoothed steering input (-1 right … 1 left), for HUD/camera feedback. */
  public get steeringInput(): number { return this.smoothedSteering }

  /** 0 = gripping, 1 = full handbrake drift. */
  public get driftAmount(): number { return this.driftFactor }
  public get isDrifting(): boolean { return this.driftFactor > 0.35 }
  public get boostAmount(): number { return this.boostFactor }

  /** Launch-pad impulse: jump straight to near boost speed, forward only. */
  public applyBoostPad(): void {
    if (this.velocity < 0) this.velocity = 0
    this.velocity = Math.max(this.velocity, this.BOOST_MAX * 0.92)
    this.onBoost?.()
  }

  /** Reduce bobbing/roll/pulsing for prefers-reduced-motion visitors. */
  public setReducedMotion(reduced: boolean): void { this.reducedMotion = reduced }

  /** Unit vector the car faces (reused instance – clone if you keep it). */
  public get forwardVector(): THREE.Vector3 {
    return this._forward.set(Math.sin(this.angle), 0, Math.cos(this.angle))
  }

  /** Surfaces the car can drive on / launch from. Call once (or when they change). */
  public setRamps(ramps: readonly RampSurface[]): void {
    this.ramps = ramps
  }

  /** Smoothly adapt vehicle glow and local lights to the active world style. */
  public setLightingScale(scale: number): void {
    this.targetLightingScale = clamp(scale, 0.4, 1)
  }

  /**
   * @deprecated Ramps are now processed inside update(). This only stores the
   * list so old call sites keep working without double-stepping the physics.
   */
  public handleRampCollisions(ramps: readonly RampSurface[], _delta?: number): void {
    this.ramps = ramps
  }

  public update(delta: number, controls: CarControls): void {
    const dt = Math.min(delta, MAX_DELTA)
    const k = dt * REFERENCE_FPS // 1.0 at 60 FPS

    this.hoverTime += dt * 4.5

    // Edge-triggered: holding R must not pin the car at spawn forever.
    if (controls.reset && !this.wasResetting) this.reset()
    this.wasResetting = !!controls.reset
    // Self-recovery if physics ever produces a non-finite / fallen state.
    if (!Number.isFinite(this.position.x + this.position.y + this.position.z) || this.position.y < -4) this.reset()

    if (controls.jump && !this.wasJumping) this.tryJump()
    this.wasJumping = !!controls.jump

    this.updateBoostEvent(controls)
    this.updateVelocity(dt, k, controls)
    this.updateSteering(dt, k, controls)
    this.updateMovement(k)
    this.updateVertical(dt)
    this.updateVisuals(dt, controls)
  }

  /** Start a jump whenever the car is grounded, independent of its drive speed. */
  private tryJump(): void {
    if (!this.grounded) return
    this.grounded = false
    this.airTime = 0
    this.verticalVelocity = 9
    this.lastSample = null
  }

  /** Teleport back to the origin and clear all motion state. */
  public reset(): void {
    this.group.position.set(0, BASE_HOVER, 0)
    this.velocity = 0
    this.verticalVelocity = 0
    this.angle = 0
    this.pitch = 0
    this.roll = 0
    this.rampTilt = 0
    this.impact = 0
    this.boostFactor = 0
    this.airTime = 0
    this.grounded = true
    this.wasJumping = false
    this.smoothedThrottle = 0
    this.smoothedSteering = 0
    this.driftFactor = 0
    this.lastSample = null
    this.group.rotation.set(0, 0, 0)
    this.body.rotation.set(0, 0, 0)
  }

  /** Free GPU memory and detach from the scene. */
  public dispose(): void {
    disposeObject(this.group)
    // Particles are reparented to the scene (world-space trail), so free
    // them separately when they no longer live inside the group tree.
    if (this.particlePoints.parent && this.particlePoints.parent !== this.group) {
      disposeObject(this.particlePoints)
    }
    this.thrusterGlowMaterial = undefined
  }

  // ───────────────────────────────────────────────────────────
  // Model
  // ───────────────────────────────────────────────────────────

  /** Unlit neon material registered for speed/boost/lighting brightness. */
  private glowMaterial(color: THREE.Color, strength: number): THREE.MeshBasicMaterial {
    const material = new THREE.MeshBasicMaterial({ color: color.clone().multiplyScalar(strength) })
    this.glowMaterials.push({ material, base: color.clone(), strength })
    return material
  }

  /**
   * Crystal hovercraft for the Neon Archipelago: a faceted lathe-turned hull
   * with a dorsal blade, glass canopy, exposed glowing core, translucent
   * aurora wings and torus drive rings. The four option colours are reused
   * as the crystal palette (hull / accent / neon / thruster).
   */
  private build(): void {
    const body = new THREE.Color(this.bodyColor)
    const detail = new THREE.Color(this.detailColor)
    const neon = new THREE.Color(this.neonColor)
    const thruster = new THREE.Color(this.thrusterColor)
    const mats: CarMaterials = {
      // No env map in the scene, so keep metalness modest and let a slight
      // emissive tint + flat facets carry the crystal look.
      hull: new THREE.MeshStandardMaterial({
        color: body,
        metalness: 0.35,
        roughness: 0.27,
        flatShading: true,
        emissive: body.clone().multiplyScalar(0.16)
      }),
      blade: new THREE.MeshStandardMaterial({
        color: detail.clone().lerp(body, 0.45).multiplyScalar(0.8),
        metalness: 0.4,
        roughness: 0.3,
        flatShading: true,
        emissive: detail.clone().multiplyScalar(0.12)
      }),
      dark: new THREE.MeshStandardMaterial({
        color: 0x14142b,
        metalness: 0.55,
        roughness: 0.35,
        flatShading: true,
        emissive: thruster.clone().multiplyScalar(0.08)
      }),
      // No transmission/clearcoat: they force extra render passes / shader
      // programs. Tinted standard glass reads fine against the neon world.
      glass: new THREE.MeshStandardMaterial({
        color: 0x1b2a6b,
        metalness: 0.15,
        roughness: 0.08,
        transparent: true,
        opacity: 0.78,
        emissive: neon.clone().multiplyScalar(0.14)
      }),
      aurora: new THREE.MeshBasicMaterial({
        vertexColors: true,
        transparent: true,
        opacity: 0.5,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        side: THREE.DoubleSide
      }),
      neonFront: this.glowMaterial(neon, 1.6),
      neonRear: this.glowMaterial(detail, 1.7),
      neonSide: this.glowMaterial(thruster, 1.5),
      ring: new THREE.MeshStandardMaterial({
        color: thruster,
        emissive: thruster,
        emissiveIntensity: 2.2,
        metalness: 0.2,
        roughness: 0.3
      }),
      flame: new THREE.MeshBasicMaterial({
        vertexColors: true,
        transparent: true,
        opacity: 0.85,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        side: THREE.DoubleSide
      })
    }
    this.auroraMaterial = mats.aurora
    this.flameMaterial = mats.flame
    this.thrusterGlowMaterial = mats.ring

    this.buildHull(mats)
    this.buildCanopy(mats)
    this.buildCore(mats)
    this.buildWings(mats)
    this.buildLights(mats)
    this.buildThrusters(mats)
    this.buildNeonLines(mats)
    this.buildParticles()
    this.buildShadow()
  }

  private buildHull(mats: CarMaterials): void {
    // Teardrop profile (radius, length) revolved around the car's long axis,
    // then flattened: a sculpted, faceted hull instead of stacked boxes.
    // Length runs tail (-1.95) to nose (+2.0), matching the old footprint.
    const profile: Array<[number, number]> = [
      [0.02, -1.95], [0.34, -1.88], [0.58, -1.66], [0.78, -1.3], [0.9, -0.85],
      [0.95, -0.35], [0.94, 0.15], [0.86, 0.65], [0.72, 1.1], [0.52, 1.5],
      [0.3, 1.78], [0.1, 1.93], [0.02, 2.0]
    ]
    const hullGeo = new THREE.LatheGeometry(
      profile.map(([radius, y]) => new THREE.Vector2(radius, y)),
      26
    )
    hullGeo.rotateX(Math.PI / 2) // lathe axis Y -> car length Z, nose +Z
    const hull = new THREE.Mesh(hullGeo, mats.hull)
    hull.scale.set(1, 0.44, 1)
    hull.position.y = 0.02
    hull.castShadow = true
    hull.receiveShadow = true
    this.body.add(hull)

    // Dorsal blade + keel + tail fin as one extruded side profile.
    const bladeShape = new THREE.Shape()
    bladeShape.moveTo(1.85, -0.02)
    bladeShape.quadraticCurveTo(1.2, -0.3, 0.35, -0.36)
    bladeShape.quadraticCurveTo(-0.9, -0.38, -1.7, -0.18)
    bladeShape.quadraticCurveTo(-2.02, -0.05, -2.02, 0.34)
    bladeShape.quadraticCurveTo(-2.0, 0.62, -1.72, 0.6)
    bladeShape.quadraticCurveTo(-1.25, 0.44, -0.85, 0.34)
    bladeShape.quadraticCurveTo(-0.2, 0.26, 0.7, 0.2)
    bladeShape.quadraticCurveTo(1.45, 0.14, 1.85, -0.02)
    const bladeGeo = new THREE.ExtrudeGeometry(bladeShape, {
      depth: 0.14,
      bevelEnabled: true,
      bevelThickness: 0.05,
      bevelSize: 0.05,
      bevelSegments: 1,
      steps: 1
    })
    bladeGeo.rotateY(-Math.PI / 2) // shape X -> +Z (nose), extrusion -> -X
    bladeGeo.translate(0.07, 0, 0)
    const blade = new THREE.Mesh(bladeGeo, mats.blade)
    blade.castShadow = true
    this.body.add(blade)

    // Crystal haunches over the rear shoulders (shared geo/material).
    const haunchGeo = new THREE.OctahedronGeometry(0.32, 0)
    const haunches = new THREE.InstancedMesh(haunchGeo, mats.blade, 2)
    const haunchTransform = new THREE.Object3D()
    for (const [index, side] of [1, -1].entries()) {
      haunchTransform.position.set(side * 0.62, 0.2, -0.95)
      haunchTransform.rotation.set(0, -side * 0.12, side * 0.18)
      haunchTransform.scale.set(0.55, 0.5, 2.6)
      haunchTransform.updateMatrix()
      haunches.setMatrixAt(index, haunchTransform.matrix)
    }
    haunches.instanceMatrix.needsUpdate = true
    haunches.castShadow = true
    this.body.add(haunches)
  }

  private buildCanopy(mats: CarMaterials): void {
    // Glass dome (partial sphere) sunk into the hull so only the bubble shows.
    const canopyGeo = new THREE.SphereGeometry(1, 30, 18, 0, Math.PI * 2, 0, Math.PI * 0.58)
    const canopy = new THREE.Mesh(canopyGeo, mats.glass)
    canopy.scale.set(0.6, 0.42, 1.02)
    canopy.position.set(0, 0.24, 0.12)
    canopy.rotation.x = -0.05
    this.body.add(canopy)
  }

  private buildCore(mats: CarMaterials): void {
    // Exposed crystal core behind the canopy, held in a double drive ring.
    // Clearly visible from the chase camera; pulses with speed/boost.
    this.coreGroup = new THREE.Group()
    this.coreGroup.position.set(0, 0.5, -1.08)

    const ringGeo = new THREE.TorusGeometry(0.34, 0.045, 10, 36)
    const ringA = new THREE.Mesh(ringGeo, mats.ring)
    ringA.rotation.x = Math.PI / 2.6
    const ringB = new THREE.Mesh(ringGeo, mats.dark)
    ringB.rotation.set(0.4, 0.6, 0)
    ringB.scale.setScalar(1.12)
    this.coreRings = [ringA, ringB]

    this.coreMaterial = new THREE.MeshStandardMaterial({
      color: new THREE.Color(this.neonColor).lerp(new THREE.Color(0xffffff), 0.25),
      emissive: this.neonColor,
      emissiveIntensity: 2.6,
      metalness: 0.1,
      roughness: 0.15,
      flatShading: true,
      transparent: true,
      opacity: 0.94
    })
    this.coreMesh = new THREE.Mesh(new THREE.OctahedronGeometry(0.27, 0), this.coreMaterial)
    this.coreMesh.scale.set(0.8, 1.45, 0.8)
    this.coreInner = new THREE.Mesh(
      new THREE.OctahedronGeometry(0.15, 0),
      this.glowMaterial(new THREE.Color(0xdff7ff), 1.8)
    )
    this.coreInner.scale.set(0.8, 1.45, 0.8)

    this.coreGlow = createGlowSprite(this.neonColor, 1.5, 0.5)
    this.coreGroup.add(ringA, ringB, this.coreMesh, this.coreInner, this.coreGlow)
    this.body.add(this.coreGroup)

    // Cradle struts from the hull up to the core.
    const strutGeo = new THREE.CapsuleGeometry(0.05, 0.34, 3, 8)
    const struts = new THREE.InstancedMesh(strutGeo, mats.dark, 2)
    const strutTransform = new THREE.Object3D()
    for (const [index, side] of [1, -1].entries()) {
      strutTransform.position.set(side * 0.2, 0.3, -1.08)
      strutTransform.rotation.set(0, 0, side * 0.55)
      strutTransform.scale.set(1, 1, 1)
      strutTransform.updateMatrix()
      struts.setMatrixAt(index, strutTransform.matrix)
    }
    struts.instanceMatrix.needsUpdate = true
    this.body.add(struts)
  }

  /** Swept aurora fin with a root->tip vertex-colour gradient. +X = outward. */
  private auroraWingGeometry(span: number, chord: number): THREE.BufferGeometry {
    const shape = new THREE.Shape()
    shape.moveTo(0, -chord * 0.52)
    shape.quadraticCurveTo(span * 0.55, -chord * 0.34, span * 0.97, chord * 0.18)
    shape.quadraticCurveTo(span * 1.04, chord * 0.34, span * 0.9, chord * 0.52)
    shape.quadraticCurveTo(span * 0.45, chord * 0.42, 0, chord * 0.5)
    shape.closePath()
    const geo = new THREE.ShapeGeometry(shape, 14)
    geo.rotateX(-Math.PI / 2) // shape +Y (swept-back) -> -Z (tail), normal up

    const root = new THREE.Color(this.neonColor)
    const mid = new THREE.Color(this.thrusterColor)
    const tip = new THREE.Color(this.detailColor)
    const color = new THREE.Color()
    const positions = geo.attributes.position
    const colors = new Float32Array(positions.count * 3)
    for (let i = 0; i < positions.count; i++) {
      const t = clamp(positions.getX(i) / span, 0, 1)
      if (t < 0.5) color.copy(root).lerp(mid, t * 2)
      else color.copy(mid).lerp(tip, (t - 0.5) * 2)
      colors.set([color.r, color.g, color.b], i * 3)
    }
    geo.setAttribute('color', new THREE.BufferAttribute(colors, 3))
    return geo
  }

  private buildWings(mats: CarMaterials): void {
    const tipGeo = new THREE.SphereGeometry(0.045, 10, 8)
    // Main aurora wings on steering pivots (+X is the car's left facing +Z).
    const wingGeo = this.auroraWingGeometry(0.95, 1.15)
    const sparGeo = new THREE.TubeGeometry(
      new THREE.CatmullRomCurve3([
        new THREE.Vector3(0, 0, 0.58),
        new THREE.Vector3(0.45, 0.01, 0.3),
        new THREE.Vector3(0.8, 0.01, -0.05),
        new THREE.Vector3(0.95, 0, -0.2)
      ]),
      20,
      0.028,
      6
    )
    this.wingPivots = [1, -1].map(side => {
      const pivot = new THREE.Group()
      pivot.position.set(side * 0.42, 0.16, -0.78)
      pivot.rotation.z = side * 0.1
      const wing = new THREE.Mesh(wingGeo, mats.aurora)
      wing.scale.x = side
      wing.renderOrder = 3
      const spar = new THREE.Mesh(sparGeo, mats.blade)
      spar.scale.x = side
      const tipLight = new THREE.Mesh(tipGeo, side > 0 ? mats.neonRear : mats.neonFront)
      tipLight.position.set(side * 0.93, 0.02, -0.32)
      pivot.add(wing, spar, tipLight)
      this.body.add(pivot)
      return pivot
    })

    // Smaller front canards, counter-tilting against the main wings.
    const canardGeo = this.auroraWingGeometry(0.55, 0.62)
    this.canardPivots = [1, -1].map(side => {
      const pivot = new THREE.Group()
      pivot.position.set(side * 0.5, 0.0, 1.02)
      pivot.rotation.z = -side * 0.05
      const canard = new THREE.Mesh(canardGeo, mats.aurora)
      canard.scale.x = side
      canard.renderOrder = 3
      const tipLight = new THREE.Mesh(tipGeo, side > 0 ? mats.neonRear : mats.neonFront)
      tipLight.position.set(side * 0.53, 0.01, -0.16)
      pivot.add(canard, tipLight)
      this.body.add(pivot)
      return pivot
    })
  }

  private buildLights(mats: CarMaterials): void {
    // Front light brow following the nose curve + two lens crystals.
    const browPoints: THREE.Vector3[] = []
    for (let i = 0; i <= 6; i++) {
      const t = i / 3 - 1
      browPoints.push(new THREE.Vector3(0.5 * t, 0.25 - 0.02 * t * t, 1.5 - 0.4 * t * t))
    }
    const brow = new THREE.Mesh(
      new THREE.TubeGeometry(new THREE.CatmullRomCurve3(browPoints), 24, 0.032, 6),
      mats.neonFront
    )
    this.body.add(brow)

    const lensGeo = new THREE.SphereGeometry(0.09, 14, 10)
    const lenses = new THREE.InstancedMesh(lensGeo, mats.neonFront, 2)
    const lensTransform = new THREE.Object3D()
    for (const [index, side] of [1, -1].entries()) {
      lensTransform.position.set(side * 0.33, 0.15, 1.58)
      lensTransform.rotation.set(0, side * 0.35, 0)
      lensTransform.scale.set(1.4, 0.55, 0.6)
      lensTransform.updateMatrix()
      lenses.setMatrixAt(index, lensTransform.matrix)
    }
    lenses.instanceMatrix.needsUpdate = true
    this.body.add(lenses)

    this.headGlow = createGlowSprite(this.neonColor, 1.6, 0.45)
    this.headGlow.position.set(0, 0.18, 1.85)
    this.body.add(this.headGlow)

    // Rear light arc across the tail.
    const tailPoints: THREE.Vector3[] = []
    for (let i = 0; i <= 6; i++) {
      const t = i / 3 - 1
      tailPoints.push(new THREE.Vector3(0.62 * t, 0.1, -1.86 + 0.34 * t * t))
    }
    const tailArc = new THREE.Mesh(
      new THREE.TubeGeometry(new THREE.CatmullRomCurve3(tailPoints), 24, 0.035, 6),
      mats.neonRear
    )
    this.body.add(tailArc)

    // Rear light is a glow sprite (free); front + underglow are real lights.
    // These remain the only two dynamic lights on the car.
    this.rearGlow = createGlowSprite(this.detailColor, 2.2, 0.65)
    this.rearGlow.position.set(0, 0.1, -2.05)
    this.body.add(this.rearGlow)

    if (this.dynamicLights) {
      this.frontLight = new THREE.PointLight(this.neonColor, 1.15, 5)
      this.frontLight.position.set(0, 0.1, 2.2)
      this.body.add(this.frontLight)

      this.underglowLight = new THREE.PointLight(this.neonColor, 1.25, 3.5)
      this.underglowLight.position.set(0, -0.4, 0)
      this.body.add(this.underglowLight)
    }
  }

  private buildThrusters(mats: CarMaterials): void {
    const podPositions: Array<[number, number]> = [
      [0.8, 1.02], [-0.8, 1.02], [0.8, -1.02], [-0.8, -1.02]
    ]
    const dummy = new THREE.Object3D()

    // Sculpted hover pods (capsules along the car's length).
    const podGeo = new THREE.CapsuleGeometry(0.17, 0.52, 4, 12)
    podGeo.rotateX(Math.PI / 2)
    const pods = new THREE.InstancedMesh(podGeo, mats.dark, podPositions.length)
    // Anti-grav drive rings under each pod.
    const ringGeo = new THREE.TorusGeometry(0.24, 0.04, 10, 30)
    ringGeo.rotateX(Math.PI / 2)
    const rings = new THREE.InstancedMesh(ringGeo, mats.ring, podPositions.length)
    // Glowing disc inside each ring.
    const discMat = this.glowMaterial(new THREE.Color(this.thrusterColor), 1.1)
    discMat.transparent = true
    discMat.opacity = 0.75
    discMat.blending = THREE.AdditiveBlending
    discMat.depthWrite = false
    discMat.side = THREE.DoubleSide
    const discGeo = new THREE.CircleGeometry(0.2, 24)
    discGeo.rotateX(-Math.PI / 2)
    const discs = new THREE.InstancedMesh(discGeo, discMat, podPositions.length)

    // Shared unit flame cone: bright base at origin, fading tip at -Z.
    // Rear flames stretch it backwards; hover beams rotate it downwards.
    const flameGeo = new THREE.ConeGeometry(1, 1, 20, 1, true)
    flameGeo.translate(0, 0.5, 0) // base y=0, apex y=1
    {
      const base = new THREE.Color(this.neonColor).lerp(new THREE.Color(0xffffff), 0.55)
      const mid = new THREE.Color(this.thrusterColor)
      const color = new THREE.Color()
      const positions = flameGeo.attributes.position
      const colors = new Float32Array(positions.count * 3)
      for (let i = 0; i < positions.count; i++) {
        const t = clamp(positions.getY(i), 0, 1)
        color.copy(base).lerp(mid, t).multiplyScalar(Math.pow(1 - t, 1.4) * 1.5)
        colors.set([color.r, color.g, color.b], i * 3)
      }
      flameGeo.setAttribute('color', new THREE.BufferAttribute(colors, 3))
    }
    flameGeo.rotateX(-Math.PI / 2) // apex -> -Z
    const beams = new THREE.InstancedMesh(flameGeo, mats.flame, podPositions.length)

    podPositions.forEach(([x, z], index) => {
      dummy.rotation.set(0, 0, 0)
      dummy.scale.set(1, 1, 1)
      dummy.position.set(x, -0.2, z)
      dummy.updateMatrix()
      pods.setMatrixAt(index, dummy.matrix)
      dummy.position.y = -0.36
      dummy.updateMatrix()
      rings.setMatrixAt(index, dummy.matrix)
      dummy.position.y = -0.37
      dummy.updateMatrix()
      discs.setMatrixAt(index, dummy.matrix)
      dummy.rotation.set(-Math.PI / 2, 0, 0) // flame -Z -> straight down
      dummy.scale.set(0.24, 0.24, 0.42)
      dummy.position.set(x, -0.34, z)
      dummy.updateMatrix()
      beams.setMatrixAt(index, dummy.matrix)
    })
    for (const instanced of [pods, rings, discs, beams]) {
      instanced.instanceMatrix.needsUpdate = true
      this.body.add(instanced)
    }
    pods.castShadow = true

    // Twin rear drive rings with nozzles, glow hearts and flame cones.
    const rearRingGeo = new THREE.TorusGeometry(0.27, 0.055, 12, 36)
    const rearRings = new THREE.InstancedMesh(rearRingGeo, mats.ring, 2)
    const nozzleGeo = new THREE.CylinderGeometry(0.24, 0.29, 0.22, 24, 1, true)
    nozzleGeo.rotateX(Math.PI / 2)
    const nozzles = new THREE.InstancedMesh(nozzleGeo, mats.dark, 2)
    const heartGeo = new THREE.SphereGeometry(0.09, 12, 10)
    const hearts = new THREE.InstancedMesh(heartGeo, mats.neonSide, 2)
    this.flameMeshes = [1, -1].map((side, index) => {
      dummy.rotation.set(0, 0, 0)
      dummy.scale.set(1, 1, 1)
      dummy.position.set(side * 0.46, 0.02, -1.82)
      dummy.updateMatrix()
      rearRings.setMatrixAt(index, dummy.matrix)
      dummy.position.z = -1.8
      dummy.updateMatrix()
      nozzles.setMatrixAt(index, dummy.matrix)
      dummy.position.z = -1.9
      dummy.updateMatrix()
      hearts.setMatrixAt(index, dummy.matrix)

      const flame = new THREE.Mesh(flameGeo, mats.flame)
      flame.position.set(side * 0.46, 0.02, -1.86)
      flame.scale.set(0.17, 0.17, 0.55)
      flame.renderOrder = 4
      this.body.add(flame)
      return flame
    })
    for (const instanced of [rearRings, nozzles, hearts]) {
      instanced.instanceMatrix.needsUpdate = true
      this.body.add(instanced)
    }
  }

  private buildNeonLines(mats: CarMaterials): void {
    // Streamlines hugging the hull sides, nose to tail.
    const sideProfile: Array<[number, number, number]> = [
      [0.34, 0.22, 1.42], [0.66, 0.18, 0.85], [0.92, 0.1, 0.1],
      [0.88, 0.12, -0.75], [0.6, 0.18, -1.45], [0.52, 0.16, -1.62]
    ]
    for (const side of [1, -1]) {
      const curve = new THREE.CatmullRomCurve3(
        sideProfile.map(([x, y, z]) => new THREE.Vector3(side * x, y, z))
      )
      const line = new THREE.Mesh(new THREE.TubeGeometry(curve, 40, 0.024, 6), mats.neonSide)
      this.body.add(line)
    }

    // Light spine over the glass canopy.
    const spine = new THREE.Mesh(
      new THREE.TubeGeometry(
        new THREE.CatmullRomCurve3([
          new THREE.Vector3(0, 0.34, 1.3),
          new THREE.Vector3(0, 0.58, 0.7),
          new THREE.Vector3(0, 0.68, 0.12),
          new THREE.Vector3(0, 0.6, -0.5),
          new THREE.Vector3(0, 0.44, -0.88)
        ]),
        32,
        0.02,
        6
      ),
      mats.neonFront
    )
    this.body.add(spine)

    // Neon edge along the tail fin.
    const finEdge = new THREE.Mesh(
      new THREE.TubeGeometry(
        new THREE.CatmullRomCurve3([
          new THREE.Vector3(0, 0.47, -1.25),
          new THREE.Vector3(0, 0.6, -1.7),
          new THREE.Vector3(0, 0.64, -1.95)
        ]),
        16,
        0.02,
        6
      ),
      mats.neonRear
    )
    this.body.add(finEdge)

    // Hover frame ring linking the four pods under the hull.
    const framePoints = [
      [0.8, 1.02], [0.88, 0], [0.8, -1.02], [0, -1.25],
      [-0.8, -1.02], [-0.88, 0], [-0.8, 1.02], [0, 1.25]
    ].map(([x, z]) => new THREE.Vector3(x, -0.33, z))
    const frame = new THREE.Mesh(
      new THREE.TubeGeometry(new THREE.CatmullRomCurve3(framePoints, true), 48, 0.028, 6),
      mats.neonSide
    )
    this.body.add(frame)
  }

  private buildParticles(): void {
    // One recycled Points pool for the boost trail and drift sparks.
    // It is reparented to the scene on first update so particles stay in
    // world space and trail behind the car instead of following it.
    this.particlePositions = new Float32Array(PARTICLE_CAPACITY * 3)
    this.particleColors = new Float32Array(PARTICLE_CAPACITY * 3)
    this.particleVelocities = new Float32Array(PARTICLE_CAPACITY * 3)
    this.particleBaseColors = new Float32Array(PARTICLE_CAPACITY * 3)
    this.particleLife = new Float32Array(PARTICLE_CAPACITY)
    this.particleMaxLife = new Float32Array(PARTICLE_CAPACITY)
    for (let i = 0; i < PARTICLE_CAPACITY; i++) this.particlePositions[i * 3 + 1] = -999

    const geo = new THREE.BufferGeometry()
    geo.setAttribute('position', new THREE.BufferAttribute(this.particlePositions, 3))
    geo.setAttribute('color', new THREE.BufferAttribute(this.particleColors, 3))
    const material = new THREE.PointsMaterial({
      size: 0.32,
      map: getGlowTexture(),
      vertexColors: true,
      transparent: true,
      opacity: 0.9,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      sizeAttenuation: true
    })
    this.particlePoints = new THREE.Points(geo, material)
    this.particlePoints.frustumCulled = false
    this.particlePoints.renderOrder = 5
    this.group.add(this.particlePoints)
  }

  private buildShadow(): void {
    // Lives on the yaw-only root so it never tilts with the body.
    this.shadow = new THREE.Mesh(
      new THREE.CircleGeometry(1.6, 32),
      new THREE.MeshBasicMaterial({
        color: 0x000000,
        transparent: true,
        opacity: 0.5,
        depthWrite: false
      })
    )
    this.shadow.rotation.x = -Math.PI / 2
    this.shadow.scale.set(0.75, 1.5, 1)
    this.shadow.renderOrder = -1
    this.group.add(this.shadow)
  }

  // ───────────────────────────────────────────────────────────
  // Physics
  // ───────────────────────────────────────────────────────────

  private updateBoostEvent(c: CarControls): void {
    const boosting = !!c.boost
    if (boosting && !this.wasBoosting && Math.abs(this.velocity) > 0.1) this.onBoost?.()
    this.wasBoosting = boosting
  }

  private updateVelocity(dt: number, k: number, c: CarControls): void {
    const maxSpeed = c.boost ? this.BOOST_MAX : this.MAX_SPEED
    const control = this.grounded ? 1 : 0.35 // little thrust control in the air
    const friction = this.grounded ? this.FRICTION : 0.997

    const rawThrottle = clamp(c.throttle ?? (c.forward && !c.backward ? 1 : c.backward && !c.forward ? -1 : 0), -1, 1)
    // Smooth digital keys so launches/braking ramp instead of snapping;
    // releasing (or reversing) responds faster than pressing.
    const throttleLambda = rawThrottle === 0 || Math.sign(rawThrottle) !== Math.sign(this.smoothedThrottle) ? 14 : 8
    this.smoothedThrottle = damp(this.smoothedThrottle, rawThrottle, throttleLambda, dt)
    if (rawThrottle === 0 && Math.abs(this.smoothedThrottle) < 0.02) this.smoothedThrottle = 0
    const throttle = this.smoothedThrottle

    // Drift state: handbrake + steering at speed. Bleeds speed, sharpens
    // steering (see updateSteering) and rolls/yaws the body (updateVisuals).
    const steeringNow = clamp(c.steering ?? (c.left && !c.right ? 1 : c.right && !c.left ? -1 : 0), -1, 1)
    const wantsDrift = !!c.brake && this.grounded && Math.abs(steeringNow) > 0.25 && Math.abs(this.velocity) > this.MAX_SPEED * 0.38
    this.driftFactor = damp(this.driftFactor, wantsDrift ? 1 : 0, wantsDrift ? 7 : 5, dt)

    if (throttle > 0.01) {
      if (this.velocity > maxSpeed) {
        // Boost released above normal top speed: ease down instead of snapping.
        this.velocity = Math.max(maxSpeed, this.velocity * Math.pow(this.FRICTION, k))
      } else {
        // Strong launch that tapers near top speed; boost pulls harder.
        const headroom = clamp(1 - Math.max(0, this.velocity) / maxSpeed, 0.18, 1)
        const accel = this.ACCELERATION * (c.boost ? 1.7 : 1.25) * headroom * k * control
        this.velocity = Math.min(this.velocity + accel * throttle, maxSpeed)
      }
    } else if (throttle < -0.01) {
      const braking = this.velocity > 0.02
      const factor = braking ? 2.4 : 1 // S/Down is a real brake first, then reverse
      const accel = this.ACCELERATION * 1.25 * k * control
      this.velocity = Math.max(this.velocity - accel * Math.abs(throttle) * factor, -maxSpeed * 0.42)
    } else {
      this.velocity *= Math.pow(friction, k)
    }

    if (c.brake && this.grounded) {
      // Handbrake: firm stop in a straight line, controlled bleed in a drift.
      const bleed = lerp(1 - this.BRAKE_FORCE * 1.6, 1 - this.BRAKE_FORCE * 0.55, this.driftFactor)
      this.velocity *= Math.pow(Math.max(0.8, bleed), k)
    }
    if (Math.abs(this.velocity) < 0.0005 && throttle === 0) this.velocity = 0
  }

  private updateSteering(dt: number, k: number, c: CarControls): void {
    const rawSteering = clamp(c.steering ?? (c.left && !c.right ? 1 : c.right && !c.left ? -1 : 0), -1, 1)
    // Attack/release smoothing removes keyboard twitch while staying responsive.
    const lambda = rawSteering === 0 ? 13 : 10
    this.smoothedSteering = damp(this.smoothedSteering, rawSteering, lambda, dt)
    if (rawSteering === 0 && Math.abs(this.smoothedSteering) < 0.02) this.smoothedSteering = 0
    if (Math.abs(this.velocity) <= 0.015) return

    const speedRatio = Math.abs(this.velocity) / this.MAX_SPEED
    // Easy to place at low speed, calmer at boost speed, sharp again in a drift.
    const authority = clamp(speedRatio / 0.3, 0.35, 1) * lerp(1, 0.68, clamp(speedRatio - 0.7, 0, 1))
    const driftBoost = 1 + this.driftFactor * 0.65
    const turn = this.TURN_RATE * authority * driftBoost * Math.sign(this.velocity) * k
    this.angle = wrapAngle(this.angle + turn * this.smoothedSteering)
  }

  private updateMovement(k: number): void {
    const step = this.velocity * k
    this.distanceTraveled += Math.abs(step)
    this.position.x += Math.sin(this.angle) * step
    this.position.z += Math.cos(this.angle) * step

    const b = this.WORLD_BOUND
    const cx = clamp(this.position.x, -b, b)
    const cz = clamp(this.position.z, -b, b)
    if (cx !== this.position.x || cz !== this.position.z) this.velocity *= 0.9 // bleed speed on the wall
    this.position.x = cx
    this.position.z = cz
  }

  private sampleGround(x: number, z: number): RampSample | null {
    let best: RampSample | null = null
    for (const ramp of this.ramps) {
      const s = ramp.sample(x, z)
      if (s && (!best || s.height > best.height)) best = s
    }
    return best
  }

  private updateVertical(dt: number): void {
    const sample = this.sampleGround(this.position.x, this.position.z)
    const groundH = sample ? sample.height : 0
    const targetY = groundH + (sample ? RAMP_CLEARANCE : BASE_HOVER)
    this.groundHeight = groundH

    if (this.grounded) {
      // Leaving the top of a ramp at speed → launch into the air.
      const prev = this.lastSample
      if (!sample && prev && prev.height > 1.2 && this.velocity > 0.3) {
        const dot = Math.sin(this.angle) * prev.uphillX + Math.cos(this.angle) * prev.uphillZ
        if (dot > 0.5) {
          this.grounded = false
          this.airTime = 0
          this.verticalVelocity = this.velocity * REFERENCE_FPS * Math.tan(prev.slope) * dot * 0.95
        }
      }

      if (this.grounded) {
        if (sample) {
          // Stick to the deck (never sink below it, even while climbing fast).
          this.position.y = Math.max(damp(this.position.y, targetY, 25, dt), groundH + MIN_CLEARANCE)
        } else {
          this.position.y = damp(this.position.y, targetY, 6, dt)
        }
      }
    } else {
      this.verticalVelocity -= GRAVITY * dt
      this.position.y += this.verticalVelocity * dt
      this.airTime += dt

      if (this.position.y <= targetY && this.verticalVelocity <= 0) {
        const impactSpeed = -this.verticalVelocity
        this.position.y = targetY
        this.verticalVelocity = 0
        this.grounded = true
        this.impact = clamp(impactSpeed * 0.012, 0, 0.6)
        if (this.airTime >= MIN_JUMP_AIRTIME) this.onJump?.(this.airTime)
        this.onLand?.(impactSpeed)
        this.airTime = 0
      }
    }

    this.lastSample = sample
  }

  // ───────────────────────────────────────────────────────────
  // Visuals
  // ───────────────────────────────────────────────────────────

  private updateVisuals(dt: number, c: CarControls): void {
    const boosting = !!c.boost && this.velocity > this.MAX_SPEED * 0.5
    this.speedRatio = Math.min(Math.abs(this.velocity) / this.MAX_SPEED, 1.8)
    this.boostFactor = damp(this.boostFactor, boosting ? 1 : 0, 6, dt)
    this.lightingScale = damp(this.lightingScale, this.targetLightingScale, 3.5, dt)

    this.group.rotation.y = this.angle

    // Ramp pitch: nose up going up, nose down going down; follows the arc in the air.
    let targetRampPitch = 0
    if (!this.grounded) {
      const fwd = Math.max(Math.abs(this.velocity) * REFERENCE_FPS, 8)
      targetRampPitch = clamp(-Math.atan2(this.verticalVelocity, fwd) * 0.7, -0.5, 0.5)
    } else if (this.lastSample) {
      const s = this.lastSample
      const dot = Math.sin(this.angle) * s.uphillX + Math.cos(this.angle) * s.uphillZ
      targetRampPitch = -s.slope * dot
    }
    this.rampTilt = damp(this.rampTilt, targetRampPitch, 8, dt)

    const steer = this.smoothedSteering
    const speedFactor = Math.min(this.speedRatio, 1)
    const motionScale = this.reducedMotion ? 0.35 : 1
    const targetPitch = (-this.speedRatio * 0.08 + this.rampTilt) * motionScale
    const targetRoll = (-steer * (0.06 + this.driftFactor * 0.09) * speedFactor * (this.velocity < 0 ? -1 : 1)) * motionScale

    this.pitch = damp(this.pitch, targetPitch, 8, dt)
    this.roll = damp(this.roll, targetRoll, 6, dt)
    this.impact = damp(this.impact, 0, 8, dt)

    this.body.rotation.x = this.pitch
    this.body.rotation.z = this.roll
    // Visible drift slip angle: body points into the slide, root keeps physics yaw.
    this.body.rotation.y = steer * this.driftFactor * 0.32 * motionScale
    this.body.position.y = (this.reducedMotion ? 0 : Math.sin(this.hoverTime) * this.BOB_AMPLITUDE) - this.impact

    // Crystal core + drive-ring pulse: faster and brighter with speed,
    // strongest on boost, frozen under reduced motion.
    const pulse = this.reducedMotion
      ? 1
      : 1 + Math.sin(this.hoverTime * (2 + this.speedRatio * 2.5)) * (0.05 + this.speedRatio * 0.05)
    const glow = (1.7 + this.speedRatio * 1.2 + this.boostFactor * 1.1) * pulse * this.lightingScale
    if (this.thrusterGlowMaterial) this.thrusterGlowMaterial.emissiveIntensity = glow
    this.coreMaterial.emissiveIntensity =
      (2.4 + this.speedRatio * 1.6 + this.boostFactor * 1.8) * pulse * this.lightingScale
    const coreScale = this.reducedMotion ? 1 : 1 + (pulse - 1) * 1.4 + this.boostFactor * 0.12
    this.coreMesh.scale.set(0.8 * coreScale, 1.45 * coreScale, 0.8 * coreScale)
    this.coreInner.scale.set(0.8 * coreScale, 1.45 * coreScale, 0.8 * coreScale)
    if (!this.reducedMotion) {
      this.coreMesh.rotation.y += dt * (0.9 + this.speedRatio * 2.2 + this.boostFactor * 2)
      this.coreInner.rotation.y -= dt * (1.4 + this.speedRatio * 3)
      this.coreRings[0].rotation.z += dt * 0.7
      this.coreRings[1].rotation.z -= dt * 0.5
    }
    const coreGlowMaterial = this.coreGlow.material as THREE.SpriteMaterial
    coreGlowMaterial.opacity = clamp(
      (0.38 + this.speedRatio * 0.16 + this.boostFactor * 0.3) * this.lightingScale,
      0,
      1
    )
    const coreGlowSize = 1.5 * (1 + this.boostFactor * 0.35)
    this.coreGlow.scale.set(coreGlowSize, coreGlowSize, 1)

    // Neon lines, aurora wings and flames brighten with speed/boost and
    // follow the world lighting scale.
    const neonBoost = (0.85 + this.speedRatio * 0.35 + this.boostFactor * 0.55) * this.lightingScale
    for (const entry of this.glowMaterials) {
      entry.material.color.copy(entry.base).multiplyScalar(entry.strength * neonBoost)
    }
    this.auroraMaterial.opacity =
      (0.42 + this.speedRatio * 0.14 + this.boostFactor * 0.22) * this.lightingScale
    this.flameMaterial.opacity =
      clamp(0.55 + this.speedRatio * 0.25 + this.boostFactor * 0.35, 0, 1) * this.lightingScale

    // Rear flames stretch on boost (and shrink in reverse).
    const flicker = this.reducedMotion ? 0 : Math.sin(this.hoverTime * 9) * 0.05
    const flameLength =
      (0.45 + this.speedRatio * 0.35 + this.boostFactor * 0.95 + flicker) *
      (this.velocity < -0.02 ? 0.25 : 1)
    const flameWidth = 0.17 + this.boostFactor * 0.05
    for (const flame of this.flameMeshes) flame.scale.set(flameWidth, flameWidth, flameLength)

    // Aurora wings bank with steering (more in a drift); canards counter-tilt.
    const wingTilt = steer * (0.16 + this.driftFactor * 0.14) * speedFactor * motionScale
    this.wingPivots[0].rotation.z = 0.1 + wingTilt
    this.wingPivots[1].rotation.z = -0.1 + wingTilt
    this.wingPivots[0].rotation.x = this.boostFactor * 0.08 * motionScale
    this.wingPivots[1].rotation.x = this.boostFactor * 0.08 * motionScale
    this.canardPivots[0].rotation.z = -0.05 - wingTilt * 0.7
    this.canardPivots[1].rotation.z = 0.05 - wingTilt * 0.7

    if (this.frontLight) this.frontLight.intensity = (1.15 + this.speedRatio * 0.55) * this.lightingScale
    if (this.underglowLight) {
      this.underglowLight.intensity = (1.25 + this.speedRatio * 0.65 + this.boostFactor * 0.45) * this.lightingScale
    }
    ;(this.rearGlow.material as THREE.SpriteMaterial).opacity =
      clamp(0.5 + (c.brake ? 0.4 : 0) + this.speedRatio * 0.1, 0, 1) * this.lightingScale
    ;(this.headGlow.material as THREE.SpriteMaterial).opacity =
      clamp(0.35 + this.speedRatio * 0.12, 0, 1) * this.lightingScale

    // Shadow stays on the ground (also on ramps) and fades with height.
    const height = this.position.y - this.groundHeight
    this.shadow.position.y = -height + 0.03
    const fade = clamp(1.4 - height * 0.35, 0.12, 1)
    ;(this.shadow.material as THREE.MeshBasicMaterial).opacity = 0.5 * fade

    this.updateParticles(dt)
  }

  // ───────────────────────────────────────────────────────────
  // Particles (boost trail + drift sparks, recycled pool)
  // ───────────────────────────────────────────────────────────

  private updateParticles(dt: number): void {
    const points = this.particlePoints
    if (this.reducedMotion) {
      points.visible = false
      return
    }
    points.visible = true
    // Adopt the scene as parent once the car is added, so the trail stays
    // in world space while the car drives away from it.
    const scene = this.group.parent
    if (scene && points.parent !== scene) scene.add(points)
    if (points.parent === this.group) return // not in a scene yet

    const boosting = this.boostFactor > 0.2 && this.velocity > 0
    const drifting = this.driftFactor > 0.35 && Math.abs(this.velocity) > 0.2
    const rate = (boosting ? 110 * this.boostFactor : 0) + (drifting ? 80 * this.driftFactor : 0)
    this.particleSpawnAccumulator += rate * dt
    if (this.particleSpawnAccumulator >= 1) this.body.updateWorldMatrix(true, false)
    while (this.particleSpawnAccumulator >= 1) {
      this.particleSpawnAccumulator -= 1
      if (boosting && (!drifting || Math.random() < 0.6)) this.spawnBoostParticle()
      else if (drifting) this.spawnDriftSpark()
    }

    for (let i = 0; i < PARTICLE_CAPACITY; i++) {
      if (this.particleLife[i] <= 0) continue
      this.particleLife[i] -= dt
      const o = i * 3
      if (this.particleLife[i] <= 0) {
        this.particlePositions[o + 1] = -999
        this.particleColors[o] = this.particleColors[o + 1] = this.particleColors[o + 2] = 0
        continue
      }
      this.particleVelocities[o + 1] -= 3.5 * dt
      this.particlePositions[o] += this.particleVelocities[o] * dt
      this.particlePositions[o + 1] += this.particleVelocities[o + 1] * dt
      this.particlePositions[o + 2] += this.particleVelocities[o + 2] * dt
      const fade = this.particleLife[i] / this.particleMaxLife[i]
      this.particleColors[o] = this.particleBaseColors[o] * fade
      this.particleColors[o + 1] = this.particleBaseColors[o + 1] * fade
      this.particleColors[o + 2] = this.particleBaseColors[o + 2] * fade
    }
    const geo = points.geometry
    ;(geo.attributes.position as THREE.BufferAttribute).needsUpdate = true
    ;(geo.attributes.color as THREE.BufferAttribute).needsUpdate = true
  }

  private writeParticle(
    x: number, y: number, z: number,
    vx: number, vy: number, vz: number,
    life: number, color: THREE.Color
  ): void {
    const i = this.particleCursor
    this.particleCursor = (this.particleCursor + 1) % PARTICLE_CAPACITY
    const o = i * 3
    this.particlePositions[o] = x
    this.particlePositions[o + 1] = y
    this.particlePositions[o + 2] = z
    this.particleVelocities[o] = vx
    this.particleVelocities[o + 1] = vy
    this.particleVelocities[o + 2] = vz
    this.particleBaseColors[o] = color.r
    this.particleBaseColors[o + 1] = color.g
    this.particleBaseColors[o + 2] = color.b
    this.particleColors[o] = color.r
    this.particleColors[o + 1] = color.g
    this.particleColors[o + 2] = color.b
    this.particleLife[i] = life
    this.particleMaxLife[i] = life
  }

  private spawnBoostParticle(): void {
    const side = Math.random() < 0.5 ? 1 : -1
    this._emitter.set(side * 0.46 + (Math.random() - 0.5) * 0.16, 0.02, -1.95)
    this.body.localToWorld(this._emitter)
    const sin = Math.sin(this.angle)
    const cos = Math.cos(this.angle)
    const back = 5 + Math.random() * 7
    const lateral = (Math.random() - 0.5) * 2.4
    this._particleColor
      .set(this.neonColor)
      .lerp(new THREE.Color(this.thrusterColor), Math.random())
      .multiplyScalar(1.6 * this.lightingScale)
    this.writeParticle(
      this._emitter.x, this._emitter.y, this._emitter.z,
      -sin * back + cos * lateral,
      (Math.random() - 0.3) * 1.6,
      -cos * back - sin * lateral,
      0.38 + Math.random() * 0.25,
      this._particleColor
    )
  }

  private spawnDriftSpark(): void {
    const side = Math.random() < 0.5 ? 1 : -1
    this._emitter.set(side * 0.85, -0.38, -1.0)
    this.body.localToWorld(this._emitter)
    const sin = Math.sin(this.angle)
    const cos = Math.cos(this.angle)
    const outward = side * (2.5 + Math.random() * 4)
    const back = 1.5 + Math.random() * 2
    this._particleColor
      .set(this.detailColor)
      .lerp(new THREE.Color(0xffffff), Math.random() * 0.65)
      .multiplyScalar(1.8 * this.lightingScale)
    this.writeParticle(
      this._emitter.x, this._emitter.y, this._emitter.z,
      cos * outward - sin * back,
      1.5 + Math.random() * 2.5,
      -sin * outward - cos * back,
      0.3 + Math.random() * 0.2,
      this._particleColor
    )
  }
}
