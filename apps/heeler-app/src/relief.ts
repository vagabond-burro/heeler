// The Relief scope's arithmetic: the photograph laid flat, each pixel
// raised by one measure of it, seen from a camera that orbits a point.
//
// No canvas and no React in here, as with the other scopes' math, so the
// camera and the reading under the cursor can be held to known inputs.
// The drawing itself is done on the graphics card (ui/relief.tsx); this
// file answers the same questions on the processor for the one thing the
// card cannot tell the page cheaply, which pixel the cursor is over.

/** What raises a pixel. */
export type ReliefMeasure = "luma" | "peak" | "sat" | "hue" | "warm" | "r" | "g" | "b";

/** The measures in the order the picker lists them, which is also the
 * number the shader is told. */
export const RELIEF_MEASURES: { id: ReliefMeasure; label: string; blurb: string }[] = [
  { id: "luma", label: "Luminance", blurb: "how bright the pixel reads" },
  { id: "peak", label: "Peak", blurb: "its highest channel, the one that clips first" },
  { id: "sat", label: "Saturation", blurb: "how far its channels stand apart" },
  { id: "hue", label: "Hue", blurb: "where its color sits around the wheel, red at the floor and round to red again at the top" },
  { id: "warm", label: "Warm / Cool", blurb: "red against blue: warm above the middle, cool below it" },
  { id: "r", label: "Red", blurb: "its red channel" },
  { id: "g", label: "Green", blurb: "its green channel" },
  { id: "b", label: "Blue", blurb: "its blue channel" },
];

export type ReliefStyle = "surface" | "ridges" | "points";

export const RELIEF_STYLES: { id: ReliefStyle; label: string }[] = [
  { id: "surface", label: "Surface" },
  { id: "ridges", label: "Ridges" },
  { id: "points", label: "Points" },
];

/** Luminance weights for the shown color space: Rec. 709 (sRGB) or Display P3. */
export function reliefLumaWeights(space: "srgb" | "p3" = "srgb"): [number, number, number] {
  return space === "p3" ? [0.2290, 0.6917, 0.0793] : [0.2126, 0.7152, 0.0722];
}

/** One measure of a displayed color, channels and result 0..1. The
 * luminance is the waveform's own (weights for the shown space over the
 * displayed values), so a height here and a level there are the same
 * number. On the scale of stops the relief does not use it: there the
 * channels are decoded before they are weighed (axisAt), which is what a
 * stop means, and a saturated color stands higher than its waveform
 * level decoded would put it. */
export function reliefMeasure(m: ReliefMeasure, r: number, g: number, b: number, space: "srgb" | "p3" = "srgb"): number {
  switch (m) {
    case "luma": {
      const [wr, wg, wb] = reliefLumaWeights(space);
      return wr * r + wg * g + wb * b;
    }
    case "peak":
      return Math.max(r, g, b);
    case "sat":
      return Math.max(r, g, b) - Math.min(r, g, b);
    case "hue": {
      const hi = Math.max(r, g, b);
      const d = hi - Math.min(r, g, b);
      // A gray has no hue and lies on the floor.
      if (d < 1e-6) return 0;
      const h = hi === r ? ((g - b) / d + 6) % 6 : hi === g ? (b - r) / d + 2 : (r - g) / d + 4;
      return h / 6;
    }
    case "warm":
      return 0.5 + (r - b) / 2;
    case "r":
      return r;
    case "g":
      return g;
    default:
      return b;
  }
}

/** How wide the photograph lies in the scene; its depth follows its
 * shape, and a height of 1 is the full scale of the measure. */
export const RELIEF_WIDTH = 2;

/** The camera's vertical field of view, in radians. */
export const RELIEF_FOV = (40 * Math.PI) / 180;

export type Vec3 = [number, number, number];

/** The camera: it looks at `target` from `dist` away, turned `yaw`
 * around the vertical and raised `pitch` above the floor. `flat` draws
 * without perspective, for the set views: seen square on from the side
 * the relief is then a waveform, and from above a map of the frame. */
export interface Orbit {
  yaw: number;
  pitch: number;
  dist: number;
  target: Vec3;
  flat?: boolean;
}

export type ReliefView = "top" | "front" | "side";

export const RELIEF_VIEWS: { id: ReliefView; label: string; hint: string }[] = [
  { id: "top", label: "Top", hint: "Straight down, without perspective: the frame as a map of its heights" },
  { id: "front", label: "Front", hint: "Square on from the near edge, without perspective: the heights of every row over each column, as a waveform draws them" },
  { id: "side", label: "Side", hint: "Square on from the right edge, without perspective: the heights of every column over each row" },
];

/** A set view of a photograph `depth` deep, in a plot of shape
 * `aspect`: flat, square on, and far enough back to take all of it in. */
export function viewOrbit(view: ReliefView, aspect: number, depth: number, scale: number): Orbit {
  const half = Math.tan(RELIEF_FOV / 2);
  const a = Math.max(0.1, aspect);
  // What must fit across and up the plot, with a little air around it.
  const [across, up] = view === "top" ? [RELIEF_WIDTH, depth] : view === "front" ? [RELIEF_WIDTH, Math.max(0.2, scale)] : [depth, Math.max(0.2, scale)];
  const dist = clamp((Math.max(across / a, up) * 0.58) / half, ...ORBIT_DIST);
  const y = view === "top" ? 0 : Math.max(0, scale) / 2;
  return {
    yaw: view === "side" ? Math.PI / 2 : 0,
    pitch: view === "top" ? Math.PI / 2 - 0.0005 : 0,
    dist,
    target: [0, y, 0],
    flat: true,
  };
}

export const ORBIT_PITCH: [number, number] = [0.03, 1.55];
export const ORBIT_DIST: [number, number] = [0.15, 12];

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** The opening view: over the near edge looking down the photograph,
 * far enough back to take in its whole width whatever shape the plot
 * is. */
export function homeOrbit(aspect: number): Orbit {
  const fit = (RELIEF_WIDTH * 0.6) / (Math.tan(RELIEF_FOV / 2) * Math.max(0.1, aspect));
  return { yaw: 0, pitch: 0.56, dist: clamp(Math.max(2.6, fit), ...ORBIT_DIST), target: [0, 0, 0] };
}

export function orbitEye(o: Orbit): Vec3 {
  const c = Math.cos(o.pitch);
  return [o.target[0] + o.dist * c * Math.sin(o.yaw), o.target[1] + o.dist * Math.sin(o.pitch), o.target[2] + o.dist * c * Math.cos(o.yaw)];
}

/** A drag: `dx` turns the camera around the target, `dy` raises it. */
export function orbitTurn(o: Orbit, dx: number, dy: number): Orbit {
  // A turn by hand leaves a set view: the perspective comes back.
  return { ...o, flat: false, yaw: o.yaw - dx, pitch: clamp(o.pitch + dy, ...ORBIT_PITCH) };
}

export function orbitZoom(o: Orbit, factor: number): Orbit {
  return { ...o, dist: clamp(o.dist * factor, ...ORBIT_DIST) };
}

const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const unit = (a: Vec3): Vec3 => {
  const n = Math.hypot(a[0], a[1], a[2]) || 1;
  return [a[0] / n, a[1] / n, a[2] / n];
};

/** The camera's own axes: where it looks, its right and its up. */
export function orbitAxes(o: Orbit): { forward: Vec3; right: Vec3; up: Vec3 } {
  const forward = unit(sub(o.target, orbitEye(o)));
  const right = unit(cross(forward, [0, 1, 0]));
  return { forward, right, up: cross(right, forward) };
}

/** Slides the target across the view: `dx` and `dy` are shares of the
 * plot's height, so the scene follows the pointer at the target's
 * distance. */
export function orbitPan(o: Orbit, dx: number, dy: number): Orbit {
  const { right, up } = orbitAxes(o);
  const k = 2 * o.dist * Math.tan(RELIEF_FOV / 2);
  return {
    ...o,
    target: [
      o.target[0] - right[0] * dx * k + up[0] * dy * k,
      o.target[1] - right[1] * dx * k + up[1] * dy * k,
      o.target[2] - right[2] * dx * k + up[2] * dy * k,
    ],
  };
}

/** The camera's matrix, projection times view, column by column as the
 * graphics card reads it. */
export function orbitMatrix(o: Orbit, aspect: number): Float32Array {
  const eye = orbitEye(o);
  const { forward: f, right: r, up: u } = orbitAxes(o);
  const view = [
    r[0], u[0], -f[0], 0,
    r[1], u[1], -f[1], 0,
    r[2], u[2], -f[2], 0,
    -(r[0] * eye[0] + r[1] * eye[1] + r[2] * eye[2]),
    -(u[0] * eye[0] + u[1] * eye[1] + u[2] * eye[2]),
    f[0] * eye[0] + f[1] * eye[1] + f[2] * eye[2],
    1,
  ];
  const near = o.flat ? -50 : 0.01;
  const far = o.flat ? 50 : 100;
  const t = 1 / Math.tan(RELIEF_FOV / 2);
  const a = Math.max(0.01, aspect);
  // Flat, the plot is as tall as the perspective view is at the target.
  const half = o.dist * Math.tan(RELIEF_FOV / 2);
  const proj = o.flat
    ? [1 / (half * a), 0, 0, 0, 0, 1 / half, 0, 0, 0, 0, -2 / (far - near), 0, 0, 0, -(far + near) / (far - near), 1]
    : [t / a, 0, 0, 0, 0, t, 0, 0, 0, 0, (far + near) / (near - far), -1, 0, 0, (2 * far * near) / (near - far), 0];
  const out = new Float32Array(16);
  for (let c = 0; c < 4; c++) {
    for (let row = 0; row < 4; row++) {
      let s = 0;
      for (let k = 0; k < 4; k++) s += proj[k * 4 + row] * view[c * 4 + k];
      out[c * 4 + row] = s;
    }
  }
  return out;
}

/** The ray under a point of the plot: `nx` and `ny` run -1..1 across
 * and up it. */
export function orbitRay(o: Orbit, aspect: number, nx: number, ny: number): { origin: Vec3; dir: Vec3 } {
  const { forward: f, right: r, up: u } = orbitAxes(o);
  const t = Math.tan(RELIEF_FOV / 2);
  if (o.flat) {
    // Every ray runs the way the camera looks, pulled back behind the
    // mesh so close zooms and tall portraits never start inside it.
    const eye = orbitEye(o);
    const ax = nx * t * aspect * o.dist;
    const by = ny * t * o.dist;
    const back = 20;
    return {
      origin: [
        eye[0] - f[0] * back + r[0] * ax + u[0] * by,
        eye[1] - f[1] * back + r[1] * ax + u[1] * by,
        eye[2] - f[2] * back + r[2] * ax + u[2] * by,
      ],
      dir: f,
    };
  }
  const a = nx * t * aspect;
  const b = ny * t;
  return { origin: orbitEye(o), dir: unit([f[0] + r[0] * a + u[0] * b, f[1] + r[1] * a + u[1] * b, f[2] + r[2] * a + u[2] * b]) };
}

export interface ReliefFrame {
  pixels: Uint8ClampedArray;
  w: number;
  h: number;
}

/** How deep the photograph lies, from its shape. */
export function reliefDepth(frame: { w: number; h: number }): number {
  return (RELIEF_WIDTH * frame.h) / Math.max(1, frame.w);
}

/** How the heights are worked out from the frame. */
export interface ReliefShape {
  measure: ReliefMeasure;
  /** raise each pixel by how far the edit moved it, and not by where it
   * stands: the middle of the scale is no change */
  change: boolean;
  /** the scale runs in stops around middle gray, and not in levels */
  stops: boolean;
  /** how far the heights are smoothed, 0..1 */
  smooth: number;
  /** the part of the scale that is stretched to the full height */
  lo: number;
  hi: number;
}

/** The stops the scale runs over: six under middle gray up to pure
 * white, which is a little under two and a half over it. */
export const RELIEF_EV_LO = -6;
export const RELIEF_EV_HI = Math.log2(1 / 0.18);

const decode = (v: number) => (v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));
const encode = (v: number) => (v <= 0.0031308 ? 12.92 * v : 1.055 * Math.pow(v, 1 / 2.4) - 0.055);

/** Whether a measure is a level of light, which is what stops count. */
export function reliefInStops(m: ReliefMeasure): boolean {
  return m === "luma" || m === "peak" || m === "r" || m === "g" || m === "b";
}

/** Where a linear light level stands on the scale of stops, 0..1. */
function axisOfLinear(lin: number): number {
  if (lin <= 0) return 0;
  return clamp((Math.log2(lin / 0.18) - RELIEF_EV_LO) / (RELIEF_EV_HI - RELIEF_EV_LO), 0, 1);
}

/** Where a displayed level stands on the scale of stops, 0..1. */
export function axisOfLevel(v: number): number {
  return axisOfLinear(decode(clamp(v, 0, 1)));
}

/** The stop a place on that scale stands for, and back. */
export const evOfAxis = (a: number) => RELIEF_EV_LO + a * (RELIEF_EV_HI - RELIEF_EV_LO);
export const axisOfEv = (ev: number) => (ev - RELIEF_EV_LO) / (RELIEF_EV_HI - RELIEF_EV_LO);
/** The displayed level a place on the scale of stops stands for. */
export const levelOfAxis = (a: number) => encode(0.18 * Math.pow(2, evOfAxis(a)));

/** Whether a shape's scale is in stops: asked for, and a measure of
 * light. */
export const shapeInStops = (shape: ReliefShape) => shape.stops && reliefInStops(shape.measure);

/** A place on the scale as a height, 0..1: the part between `lo` and
 * `hi` takes the whole height, and what lies outside it is held at the
 * floor or the top. */
export function reliefLift(a: number, lo: number, hi: number): number {
  // A range whose start lies past its end runs round the seam of a
  // circular scale, which only Hue has: it leaves by the top of the
  // scale and comes back in at the bottom.
  if (lo >= hi) {
    const d = a < lo ? a - lo + 1 : a - lo;
    const span = Math.max(1e-4, hi - lo + 1);
    // What the range leaves out is held at the end it lies nearer to,
    // the top after the range and the floor before it.
    if (d > span) return d - span < (1 - span) / 2 ? 1 : 0;
    return d / span;
  }
  return clamp((a - lo) / (hi - lo), 0, 1);
}

/** How a measure's range is chosen: two ends, two ends on a circle that
 * may pass its seam, or one reach either side of the middle. */
export type ReliefRangeKind = "span" | "wrap" | "mirror";

export function reliefRangeKind(shape: Pick<ReliefShape, "measure" | "change">): ReliefRangeKind {
  // Change and Warm and Cool both stand at the middle when there is
  // nothing to show, so the stretch keeps the middle where it is.
  if (shape.change || shape.measure === "warm") return "mirror";
  return shape.measure === "hue" ? "wrap" : "span";
}

/** How much of the scale a range takes, round the seam where it runs
 * that way. */
export const reliefSpan = (lo: number, hi: number) => (lo >= hi ? hi - lo + 1 : hi - lo);

/** Whether a place on the scale lies inside a range. Testing `lo >= hi`
 * before applying `eps` preserves a full-circle wrap (`lo === hi`). */
export const reliefInRange = (a: number, lo: number, hi: number, eps = 0) =>
  lo >= hi ? a >= lo - eps || a <= hi + eps : a >= lo - eps && a <= hi + eps;

/** A range after one of its ends is taken to `v`, or the range as it
 * was where that would leave less than `least` of the scale. */
export function reliefRangeMove(kind: ReliefRangeKind, lo: number, hi: number, end: "lo" | "hi", v: number, least: number): [number, number] {
  v = clamp(v, 0, 1);
  if (kind === "mirror") {
    const reach = clamp(Math.abs(v - 0.5), least / 2, 0.5);
    return [0.5 - reach, 0.5 + reach];
  }
  if (kind === "wrap") {
    const next: [number, number] = end === "lo" ? [v, hi] : [lo, v];
    return reliefSpan(next[0], next[1]) < least - 1e-9 ? [lo, hi] : next;
  }
  return end === "lo" ? [Math.min(v, hi - least), hi] : [lo, Math.max(v, lo + least)];
}

const HUE_NAMES: [number, string][] = [
  [15, "Red"],
  [45, "Orange"],
  [75, "Yellow"],
  [165, "Green"],
  [195, "Cyan"],
  [255, "Blue"],
  [285, "Purple"],
  [345, "Magenta"],
];

/** The name of the color a place on the hue scale falls in. */
export function reliefHueName(a: number): string {
  const deg = (((a * 360) % 360) + 360) % 360;
  return HUE_NAMES.find(([end]) => deg < end)?.[1] ?? "Red";
}

/** A range in words, for the readout beside it. */
export function reliefRangeText(shape: ReliefShape): string {
  const kind = reliefRangeKind(shape);
  if (kind === "mirror") {
    if (shape.change) return reliefScaleText(shape.hi, shape).replace(/^[+−]/, "±");
    return `±${Math.round((shape.hi - 0.5) * 200)}%`;
  }
  if (kind === "wrap") {
    if (reliefSpan(shape.lo, shape.hi) >= 1 - 1e-6) return "All hues";
    return `${reliefHueName(shape.lo)} ${reliefScaleText(shape.lo, shape)} to ${reliefHueName(shape.hi)} ${reliefScaleText(shape.hi, shape)}`;
  }
  return `${reliefScaleText(shape.lo, shape)} to ${reliefScaleText(shape.hi, shape)}`;
}

/** A place on the scale in words: a level, a stop, or with Change on
 * how far the edit moved the pixel. */
export function reliefScaleText(a: number, shape: ReliefShape): string {
  const stops = shapeInStops(shape);
  if (shape.change) {
    if (shape.measure === "hue") {
      const deg = (a - 0.5) * 360;
      return `${deg >= 0 ? "+" : "−"}${Math.round(Math.abs(deg))}°`;
    }
    const d = (a - 0.5) * 2;
    const n = stops ? d * (RELIEF_EV_HI - RELIEF_EV_LO) : d * 100;
    return `${n >= 0 ? "+" : "−"}${Math.abs(n).toFixed(stops ? 2 : 1)}${stops ? " EV" : "%"}`;
  }
  if (stops) {
    const ev = evOfAxis(a);
    return `${ev >= 0 ? "+" : "−"}${Math.abs(ev).toFixed(2)} EV`;
  }
  if (shape.measure === "hue") return `${Math.round(a * 360)}°`;
  if (shape.measure === "warm") {
    const pct = (a - 0.5) * 200;
    return `${pct >= 0 ? "+" : "−"}${Math.abs(pct).toFixed(1)}%`;
  }
  return `${(a * 100).toFixed(1)}%`;
}

/** A line of the scale as the number written beside it: short, since
 * there is one at every line. */
export function reliefTickText(a: number, shape: ReliefShape): string {
  const stops = shapeInStops(shape);
  const signed = (n: number, digits: number) => `${n > 0 ? "+" : n < 0 ? "−" : ""}${Math.abs(n).toFixed(digits)}`;
  if (shape.change) {
    if (shape.measure === "hue") return `${signed(Math.round((a - 0.5) * 360), 0)}°`;
    return stops ? signed((a - 0.5) * 2 * (RELIEF_EV_HI - RELIEF_EV_LO), 1) : signed(Math.round((a - 0.5) * 200), 0);
  }
  if (stops) return signed(Math.round(evOfAxis(a)), 0);
  if (shape.measure === "hue") return `${Math.round(a * 360)}°`;
  if (shape.measure === "warm") return signed(Math.round((a - 0.5) * 200), 0);
  return `${Math.round(a * 100)}`;
}

/** Where a point of the scene falls in a plot `w` by `h`, through the
 * camera's matrix, or null behind the camera. */
export function reliefProject(m: Float32Array, p: Vec3, w: number, h: number): [number, number] | null {
  const cw = m[3] * p[0] + m[7] * p[1] + m[11] * p[2] + m[15];
  if (cw <= 1e-6) return null;
  const cx = (m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12]) / cw;
  const cy = (m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13]) / cw;
  return [(cx * 0.5 + 0.5) * w, (0.5 - cy * 0.5) * h];
}

/** Where the lines of the scale fall, as places on it: every tenth in
 * levels, every stop in stops. */
export function reliefScaleLines(shape: ReliefShape): number[] {
  if (shapeInStops(shape)) {
    const span = RELIEF_EV_HI - RELIEF_EV_LO;
    if (shape.change) {
      // The scale is of change, so its stops run both ways from none.
      const out: number[] = [];
      for (let ev = -Math.floor(span); ev <= Math.floor(span); ev++) out.push(0.5 + ev / (2 * span));
      return out;
    }
    const out: number[] = [];
    for (let ev = Math.ceil(RELIEF_EV_LO); ev <= Math.floor(RELIEF_EV_HI); ev++) out.push(axisOfEv(ev));
    return out;
  }
  return [0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1];
}

/** The heights of a frame, one for each of its pixels. */
export interface ReliefField {
  w: number;
  h: number;
  /** each pixel's place on the scale, 0..1, before the stretch; -1 for
   * a pixel that is not part of the picture */
  axis: Float32Array;
  /** the frame the heights were read from, for its colors */
  pixels: Uint8ClampedArray;
  lo: number;
  hi: number;
}

function axisAt(pixels: Uint8ClampedArray, i: number, shape: ReliefShape, space: "srgb" | "p3" = "srgb"): number {
  const r = pixels[i] / 255;
  const g = pixels[i + 1] / 255;
  const b = pixels[i + 2] / 255;
  if (shapeInStops(shape) && shape.measure === "luma") {
    // Linearize each channel before weighting luminance so saturated
    // colors report true scene-relative stops instead of gamma-bent luma.
    const [wr, wg, wb] = reliefLumaWeights(space);
    return axisOfLinear(wr * decode(r) + wg * decode(g) + wb * decode(b));
  }
  const v = reliefMeasure(shape.measure, r, g, b, space);
  return shapeInStops(shape) ? axisOfLevel(v) : v;
}

/** One pass of a box average along the rows or the columns, leaving out
 * the pixels that are not part of the picture. Writes into `out` when
 * supplied so multi-pass smoothing ping-pongs two buffers instead of
 * allocating per pass. */
function boxPass(src: Float32Array, w: number, h: number, radius: number, down: boolean, out = new Float32Array(src.length)): Float32Array {
  const n = down ? h : w;
  const lines = down ? w : h;
  const step = down ? w : 1;
  for (let l = 0; l < lines; l++) {
    const base = down ? l : l * w;
    let sum = 0;
    let count = 0;
    for (let k = 0; k <= Math.min(n - 1, radius); k++) {
      const v = src[base + k * step];
      if (v >= 0) {
        sum += v;
        count++;
      }
    }
    for (let k = 0; k < n; k++) {
      const here = src[base + k * step];
      out[base + k * step] = here < 0 ? -1 : count > 0 ? sum / count : here;
      const add = k + radius + 1;
      if (add < n) {
        const v = src[base + add * step];
        if (v >= 0) {
          sum += v;
          count++;
        }
      }
      const drop = k - radius;
      if (drop >= 0) {
        const v = src[base + drop * step];
        if (v >= 0) {
          sum -= v;
          count--;
        }
      }
    }
  }
  return out;
}

/** One pass of a box average along the rows or the columns, skipping
 * pixels where `valid[i]` is 0. Used for circular cosine/sine smoothing
 * where valid values may be negative. */
function boxPassMasked(src: Float32Array, valid: Uint8Array, w: number, h: number, radius: number, down: boolean, out = new Float32Array(src.length)): Float32Array {
  const n = down ? h : w;
  const lines = down ? w : h;
  const step = down ? w : 1;
  for (let l = 0; l < lines; l++) {
    const base = down ? l : l * w;
    let sum = 0;
    let count = 0;
    for (let k = 0; k <= Math.min(n - 1, radius); k++) {
      const idx = base + k * step;
      if (valid[idx]) {
        sum += src[idx];
        count++;
      }
    }
    for (let k = 0; k < n; k++) {
      const idx = base + k * step;
      out[idx] = !valid[idx] ? 0 : count > 0 ? sum / count : src[idx];
      const add = k + radius + 1;
      if (add < n) {
        const aIdx = base + add * step;
        if (valid[aIdx]) {
          sum += src[aIdx];
          count++;
        }
      }
      const drop = k - radius;
      if (drop >= 0) {
        const dIdx = base + drop * step;
        if (valid[dIdx]) {
          sum -= src[dIdx];
          count--;
        }
      }
    }
  }
  return out;
}

/** How many pixels each way the smoothing reaches in a frame `w` wide. */
export function reliefSmoothRadius(smooth: number, w: number): number {
  return Math.round(clamp(smooth, 0, 1) * Math.max(1, w / 32));
}

/** Smooths an already-measured ReliefField without re-reading RGB pixels.
 * Ping-pongs two Float32Arrays across passes. */
export function reliefSmoothField(field: ReliefField, shape: Pick<ReliefShape, "measure" | "change" | "smooth">): ReliefField {
  const { w, h } = field;
  const radius = reliefSmoothRadius(shape.smooth, w);
  if (radius <= 0) return field;
  if (shape.measure === "hue" && !shape.change) {
    // Smooth circular hue via cos/sin vectors so 356° and 4° average to 0° red, not 180° cyan.
    const tau = Math.PI * 2;
    const valid = new Uint8Array(w * h);
    let cx = new Float32Array(w * h);
    let cy = new Float32Array(w * h);
    const scratch = new Float32Array(w * h);
    const srcAxis = field.axis;
    for (let p = 0; p < srcAxis.length; p++) {
      if (srcAxis[p] >= 0) {
        valid[p] = 1;
        const rad = srcAxis[p] * tau;
        cx[p] = Math.cos(rad);
        cy[p] = Math.sin(rad);
      }
    }
    for (let pass = 0; pass < 2; pass++) {
      boxPassMasked(cx, valid, w, h, radius, false, scratch);
      boxPassMasked(scratch, valid, w, h, radius, true, cx);
      boxPassMasked(cy, valid, w, h, radius, false, scratch);
      boxPassMasked(scratch, valid, w, h, radius, true, cy);
    }
    const out = new Float32Array(srcAxis.length);
    for (let p = 0; p < srcAxis.length; p++) {
      if (!valid[p]) {
        out[p] = -1;
        continue;
      }
      if (cx[p] === 0 && cy[p] === 0) {
        out[p] = srcAxis[p];
        continue;
      }
      const ang = Math.atan2(cy[p], cx[p]);
      out[p] = ang < 0 ? ang / tau + 1 : ang / tau;
    }
    return { ...field, axis: out };
  }
  const a = new Float32Array(field.axis);
  const b = new Float32Array(field.axis.length);
  // Twice over, which rounds the box's corners off.
  for (let pass = 0; pass < 2; pass++) {
    boxPass(a, w, h, radius, false, b);
    boxPass(b, w, h, radius, true, a);
  }
  return { ...field, axis: a };
}

/** The heights of a frame. With Change on they are how far each pixel
 * moved from `before`, the picture as it was, which is read at the
 * frame's own places whatever size it comes in; without a before
 * picture nothing has moved and the field is level at the middle. */
export function reliefField(
  frame: ReliefFrame,
  shape: ReliefShape,
  before?: ReliefFrame | null,
  space: "srgb" | "p3" = "srgb",
): ReliefField {
  const { w, h, pixels } = frame;
  if (w <= 0 || h <= 0) return { w: 0, h: 0, axis: new Float32Array(0), pixels, lo: shape.lo, hi: shape.hi };
  const validBefore = before && before.w > 0 && before.h > 0 ? before : null;
  const axis = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const by = validBefore ? Math.min(validBefore.h - 1, Math.floor(((y + 0.5) / h) * validBefore.h)) : 0;
    for (let x = 0; x < w; x++) {
      const p = y * w + x;
      const i = p * 4;
      if (pixels[i + 3] < 128) {
        axis[p] = -1;
        continue;
      }
      const a = axisAt(pixels, i, shape, space);
      if (!shape.change) {
        axis[p] = a;
        continue;
      }
      if (!validBefore) {
        axis[p] = 0.5;
        continue;
      }
      const bx = Math.min(validBefore.w - 1, Math.floor(((x + 0.5) / w) * validBefore.w));
      const beforeA = axisAt(validBefore.pixels, (by * validBefore.w + bx) * 4, shape, space);
      if (shape.measure === "hue") {
        // Shortest signed arc round the 0°/360° seam, mapped onto 0..1.
        let d = a - beforeA;
        if (d > 0.5) d -= 1;
        if (d < -0.5) d += 1;
        axis[p] = clamp(0.5 + d, 0, 1);
      } else {
        axis[p] = clamp(0.5 + (a - beforeA) / 2, 0, 1);
      }
    }
  }
  return reliefSmoothField({ w, h, axis, pixels, lo: shape.lo, hi: shape.hi }, shape);
}

export interface ReliefSample {
  /** where it is in the scene */
  at: Vec3;
  /** where it is in the frame, 0..1 across and down */
  u: number;
  v: number;
  /** its displayed channels, 0..1 */
  rgb: Vec3;
  /** its place on the scale, 0..1 */
  axis: number;
}

/** The pixel at a place in the frame, 0..1 across and down, or null off
 * the photograph or on a pixel that is not part of the picture
 * (transparent: outside a scoped selection, a panorama's corner). */
export function reliefAtFrame(field: ReliefField, scale: number, u: number, v: number): ReliefSample | null {
  if (field.w <= 0 || field.h <= 0 || !(u >= 0 && u <= 1 && v >= 0 && v <= 1)) return null;
  const px = Math.min(field.w - 1, Math.floor(u * field.w));
  const py = Math.min(field.h - 1, Math.floor(v * field.h));
  const axis = field.axis[py * field.w + px];
  if (!(axis >= 0)) return null;
  const i = (py * field.w + px) * 4;
  const rgb: Vec3 = [field.pixels[i] / 255, field.pixels[i + 1] / 255, field.pixels[i + 2] / 255];
  const depth = reliefDepth(field);
  return { at: [(u - 0.5) * RELIEF_WIDTH, reliefLift(axis, field.lo, field.hi) * scale, (v - 0.5) * depth], u, v, rgb, axis };
}

/** The pixel over a point of the floor. */
export function reliefAt(field: ReliefField, scale: number, x: number, z: number): ReliefSample | null {
  return reliefAtFrame(field, scale, x / RELIEF_WIDTH + 0.5, z / reliefDepth(field) + 0.5);
}

/** Where a ray first meets the relief: clipped to the scene bounding box
 * first so off-mesh rays exit immediately and backed-up orthographic rays
 * reach any part of the mesh, then walked in small steps. Null where it misses. */
export function reliefHit(field: ReliefField, scale: number, origin: Vec3, dir: Vec3): ReliefSample | null {
  const top = Math.max(0, scale) + 0.01;
  const halfW = RELIEF_WIDTH / 2;
  const halfD = reliefDepth(field) / 2;
  const bounds: [number, number][] = [
    [-halfW, halfW],
    [-0.01, top],
    [-halfD, halfD],
  ];
  let tMin = 0.02;
  let tMax = Infinity;
  for (let i = 0; i < 3; i++) {
    const d = dir[i];
    const [lo, hi] = bounds[i];
    if (Math.abs(d) < 1e-8) {
      if (origin[i] < lo || origin[i] > hi) return null;
    } else {
      let a = (lo - origin[i]) / d;
      let b = (hi - origin[i]) / d;
      if (a > b) [a, b] = [b, a];
      tMin = Math.max(tMin, a);
      tMax = Math.min(tMax, b);
      if (tMin > tMax) return null;
    }
  }
  const depth = reliefDepth(field);
  for (let t = tMin; t <= tMax; t += 0.006) {
    const x = origin[0] + dir[0] * t;
    const y = origin[1] + dir[1] * t;
    const z = origin[2] + dir[2] * t;
    const u = x / RELIEF_WIDTH + 0.5;
    const v = z / depth + 0.5;
    if (!(u >= 0 && u <= 1 && v >= 0 && v <= 1)) continue;
    const px = Math.min(field.w - 1, Math.floor(u * field.w));
    const py = Math.min(field.h - 1, Math.floor(v * field.h));
    const axis = field.axis[py * field.w + px];
    if (axis >= 0 && y <= reliefLift(axis, field.lo, field.hi) * scale) {
      return reliefAtFrame(field, scale, u, v);
    }
  }
  return null;
}

/** The measures as the reading names them: Luminance is the L the
 * photograph's own readout shows over the canvas. */
const RELIEF_SHORT: Record<ReliefMeasure, string> = { luma: "L", peak: "Peak", sat: "Sat", hue: "Hue", warm: "Warm", r: "R", g: "G", b: "B" };

/** How near the mark a click must fall to be a click on it, as a share
 * of the frame. */
export const RELIEF_MARK_REACH = 0.02;

/** The mark after a click at `at`: put there, or taken away where the
 * click fell on the mark that was already there. */
export function reliefMarkAfter(mark: readonly [number, number] | null, at: [number, number]): [number, number] | null {
  if (mark && Math.hypot(mark[0] - at[0], mark[1] - at[1]) <= RELIEF_MARK_REACH) return null;
  return at;
}

/** The reading under the cursor, in words for the status row. */
export function reliefReadout(s: ReliefSample, shape: ReliefShape): string {
  const n = (v: number) => Math.round(v * 255);
  const label = shape.change ? "Change in " : "";
  const name = RELIEF_SHORT[shape.measure];
  return `R ${n(s.rgb[0])} G ${n(s.rgb[1])} B ${n(s.rgb[2])} · ${label}${name} ${reliefScaleText(s.axis, shape)} · ${Math.round(s.u * 100)}% across, ${Math.round(s.v * 100)}% down`;
}

/** How many heights across and down the mesh takes for a frame: bounded
 * along the long edge by `detail`, and never more than the frame has pixels. */
export function reliefGrid(frame: { w: number; h: number }, detail: number): [number, number] {
  const long = Math.max(frame.w, frame.h, 1);
  const scale = Math.min(1, Math.max(2, Math.round(detail)) / long);
  return [
    Math.max(2, Math.min(frame.w, Math.round(frame.w * scale))),
    Math.max(2, Math.min(frame.h, Math.round(frame.h * scale))),
  ];
}
