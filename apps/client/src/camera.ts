/**
 * Distance along the view direction at which the whole arena stays in view.
 *
 * The camera looks at the arena center from `offset` (y up, z toward the
 * viewer), so the near arena edge is closer to the camera than the center by
 * `offsetZ / |offset| * arenaHalf`. Its screen-space half-width is the arena
 * half-width over that smaller depth, which is what the horizontal field of
 * view has to cover. Wide viewports keep the base distance; portrait ones
 * back the camera off until the near corners fit.
 */
export function cameraDistance(aspect: number, fovDeg: number, offsetY: number, offsetZ: number, arenaHalf: number): number {
  const base = Math.hypot(offsetY, offsetZ);
  const safeAspect = Number.isFinite(aspect) && aspect > 0 ? aspect : 1;
  const tanH = Math.tan((fovDeg * Math.PI) / 360) * safeAspect;
  const nearOffset = (offsetZ / base) * arenaHalf;
  return Math.max(base, nearOffset + arenaHalf / tanH);
}
