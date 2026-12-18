/** Shared contracts used across the synthwave world modules. */

export interface CarControls {
  forward?: boolean
  backward?: boolean
  left?: boolean
  right?: boolean
  brake?: boolean
  jump?: boolean
  boost?: boolean
  reset?: boolean
  /** Normalized joystick axis: negative is reverse, positive is forward. */
  throttle?: number
  /** Normalized joystick axis: positive steers left, negative steers right. */
  steering?: number
}

export interface Disposable {
  dispose(): void
}

/** Circle on the XZ plane. `h` = height of the obstacle (optional: infinite). */
export interface Collider {
  x: number
  z: number
  r: number
  h?: number
}

/** Area that procedural scenery must avoid. */
export interface ClearZone {
  x: number
  z: number
  r: number
}

