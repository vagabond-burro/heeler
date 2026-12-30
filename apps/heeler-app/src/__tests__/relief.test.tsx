// The Relief scope: the frame laid flat and each pixel raised by one
// measure of it. The drawing is the graphics card's and cannot be held
// here; what is held is the arithmetic the page does itself (the
// measures, the camera, the pixel under the cursor) and the controls
// folding away in the panel.

import { describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { initialState } from "../data";
import { SPECTRUM_KINDS, chromaticity } from "../spectrums";
import {
  RELIEF_EV_HI,
  RELIEF_EV_LO,
  RELIEF_WIDTH,
  axisOfEv,
  axisOfLevel,
  evOfAxis,
  homeOrbit,
  levelOfAxis,
  orbitEye,
  orbitMatrix,
  orbitPan,
  orbitRay,
  orbitTurn,
  orbitZoom,
  reliefAt,
  reliefAtFrame,
  reliefDepth,
  reliefField,
  reliefGrid,
  reliefHit,
  reliefLift,
  reliefMarkAfter,
  reliefProject,
  reliefTickText,
  reliefHueName,
  reliefInRange,
  reliefMeasure,
  reliefRangeKind,
  reliefRangeMove,
  reliefRangeText,
  reliefReadout,
  reliefScaleLines,
  reliefScaleText,
  reliefSmoothRadius,
  viewOrbit,
  type ReliefFrame,
  type ReliefShape,
} from "../relief";
import { reduce } from "../state";
import { ReliefPlot } from "../ui/relief";
import { RELIEF_DEFAULTS, type ReliefSettings } from "../ui/reliefparts";
import { Spectrums } from "../ui/spectrum";

/** A frame four across and two down: black, with one white pixel at the
 * right of the top row and one transparent pixel under it. */
function frame(): ReliefFrame {
  const pixels = new Uint8ClampedArray(4 * 2 * 4);
  for (let i = 3; i < pixels.length; i += 4) pixels[i] = 255;
  pixels.set([255, 255, 255, 255], 3 * 4);
  pixels.set([200, 100, 50, 0], (4 + 3) * 4);
  return { pixels, w: 4, h: 2 };
}

const LUMA: ReliefShape = { measure: "luma", change: false, stops: false, smooth: 0, lo: 0, hi: 1 };
const field = (f: ReliefFrame, shape: Partial<ReliefShape> = {}, before?: ReliefFrame) => reliefField(f, { ...LUMA, ...shape }, before);

/** A frame of one color all over. */
function flat(w: number, h: number, rgb: [number, number, number]): ReliefFrame {
  const pixels = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) pixels.set([...rgb, 255], i * 4);
  return { pixels, w, h };
}

describe("what raises a pixel", () => {
  it("each measure reads its own part of the color", () => {
    expect(reliefMeasure("luma", 1, 1, 1)).toBeCloseTo(1, 6);
    expect(reliefMeasure("luma", 0, 1, 0)).toBeCloseTo(0.7152, 6);
    expect(reliefMeasure("peak", 0.2, 0.9, 0.4)).toBe(0.9);
    expect(reliefMeasure("sat", 0.2, 0.9, 0.4)).toBeCloseTo(0.7, 6);
    expect(reliefMeasure("sat", 0.5, 0.5, 0.5)).toBe(0);
    // Hue runs round the wheel from red, and a gray has none.
    expect(reliefMeasure("hue", 1, 0, 0)).toBe(0);
    expect(reliefMeasure("hue", 0, 1, 0)).toBeCloseTo(1 / 3, 6);
    expect(reliefMeasure("hue", 0, 0, 1)).toBeCloseTo(2 / 3, 6);
    expect(reliefMeasure("hue", 0.4, 0.4, 0.4)).toBe(0);
    // Warm above the middle, cool below it, neutral on it.
    expect(reliefMeasure("warm", 1, 0.5, 0)).toBe(1);
    expect(reliefMeasure("warm", 0, 0.5, 1)).toBe(0);
    expect(reliefMeasure("warm", 0.3, 0.9, 0.3)).toBe(0.5);
    expect([reliefMeasure("r", 0.1, 0.2, 0.3), reliefMeasure("g", 0.1, 0.2, 0.3), reliefMeasure("b", 0.1, 0.2, 0.3)]).toEqual([0.1, 0.2, 0.3]);
  });
});

describe("the camera", () => {
  it("opens far enough back to take in the photograph's width", () => {
    expect(homeOrbit(1.8).dist).toBe(2.6);
    expect(homeOrbit(0.5).dist).toBeGreaterThan(homeOrbit(1.8).dist);
    expect(homeOrbit(1).target).toEqual([0, 0, 0]);
  });

  it("turns about its target, keeps above the floor, and zooms within limits", () => {
    const o = homeOrbit(1.5);
    const turned = orbitTurn(o, 1, 0);
    const d = (a: number[], b: number[]) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
    expect(d(orbitEye(turned), turned.target)).toBeCloseTo(o.dist, 6);
    expect(orbitTurn(o, 0, -9).pitch).toBeGreaterThan(0);
    expect(orbitTurn(o, 0, 9).pitch).toBeLessThan(Math.PI / 2);
    expect(orbitZoom(o, 1000).dist).toBe(12);
    expect(orbitZoom(o, 0).dist).toBe(0.15);
  });

  it("a pan slides the target and leaves the turn alone", () => {
    const o = homeOrbit(1.5);
    const p = orbitPan(o, 0.1, 0);
    expect(p.target[0]).toBeLessThan(0);
    expect([p.yaw, p.pitch, p.dist]).toEqual([o.yaw, o.pitch, o.dist]);
  });

  it("puts its target in the middle of the picture", () => {
    const o = { ...homeOrbit(1.5), target: [0.3, 0.2, -0.1] as [number, number, number] };
    const m = orbitMatrix(o, 1.5);
    const [x, y, z] = o.target;
    const clip = [0, 1, 3].map((row) => m[row] * x + m[4 + row] * y + m[8 + row] * z + m[12 + row]);
    expect(clip[0] / clip[2]).toBeCloseTo(0, 5);
    expect(clip[1] / clip[2]).toBeCloseTo(0, 5);
    expect(clip[2]).toBeGreaterThan(0);
  });
});

describe("the pixel under the cursor", () => {
  it("is read from the frame, at the height its measure gives it", () => {
    const f = field(frame());
    expect(reliefDepth(f)).toBe(1);
    const white = reliefAt(f, 0.5, RELIEF_WIDTH * 0.4, -0.25)!;
    expect(white.axis).toBeCloseTo(1, 6);
    expect(white.at[1]).toBeCloseTo(0.5, 6);
    expect(reliefAt(f, 0.5, -0.9, -0.25)!.axis).toBe(0);
    // Off the photograph, and on a pixel that is not part of the picture.
    expect(reliefAt(f, 0.5, 1.2, 0)).toBeNull();
    expect(reliefAt(f, 0.5, RELIEF_WIDTH * 0.4, 0.25)).toBeNull();
    // The same pixel by its place in the frame, as the photograph names it.
    expect(reliefAtFrame(f, 0.5, 0.9, 0.25)!.at).toEqual(white.at);
    expect(reliefAtFrame(f, 0.5, 1.5, 0.25)).toBeNull();
  });

  it("a ray down onto the raised pixel meets it at its top, and one past the edge meets nothing", () => {
    const f = field(frame());
    const hit = reliefHit(f, 0.5, [0.8, 3, -0.25], [0, -1, 0])!;
    expect(hit.axis).toBeCloseTo(1, 6);
    expect(hit.u).toBeCloseTo(0.9, 6);
    const floor = reliefHit(f, 0.5, [-0.8, 3, -0.25], [0, -1, 0])!;
    expect(floor.at[1]).toBe(0);
    expect(reliefHit(f, 0.5, [3, 3, 0], [0, -1, 0])).toBeNull();
    expect(reliefHit(f, 0.5, [0, 3, 0], [0, 1, 0])).toBeNull();
  });

  it("the ray through the middle of the plot runs at the target", () => {
    const o = homeOrbit(1.5);
    const { origin, dir } = orbitRay(o, 1.5, 0, 0);
    const t = -origin[1] / dir[1];
    expect(origin[0] + dir[0] * t).toBeCloseTo(0, 5);
    expect(origin[2] + dir[2] * t).toBeCloseTo(0, 5);
  });

  it("the mesh takes the detail asked for and never more than the frame has", () => {
    expect(reliefGrid({ w: 512, h: 256 }, 320)).toEqual([320, 160]);
    expect(reliefGrid({ w: 100, h: 50 }, 640)).toEqual([100, 50]);
  });
});

/** A press with Option held. A MouseEvent by hand, since the pointer
 * events the test library makes here carry no modifier keys. */
function optionPress(el: Element) {
  act(() => {
    el.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, cancelable: true, altKey: true, button: 0 }));
  });
}

describe("the scale", () => {
  it("in stops gives each stop the same height, middle gray where its stop falls", () => {
    expect(RELIEF_EV_LO).toBe(-6);
    expect(axisOfLevel(1)).toBeCloseTo(1, 6);
    expect(axisOfLevel(0)).toBe(0);
    const gray = levelOfAxis(axisOfEv(0));
    expect(gray).toBeCloseTo(0.4614, 3);
    expect(axisOfLevel(gray)).toBeCloseTo(axisOfEv(0), 6);
    // A stop down is one step of the scale, wherever it starts.
    const step = 1 / (RELIEF_EV_HI - RELIEF_EV_LO);
    expect(axisOfEv(0) - axisOfEv(-1)).toBeCloseTo(step, 6);
    expect(axisOfEv(-4) - axisOfEv(-5)).toBeCloseTo(step, 6);
    // The field is on that scale when asked, for a measure of light only.
    const f = flat(2, 2, [118, 118, 118]);
    expect(field(f, { stops: true }).axis[0]).toBeCloseTo(axisOfLevel(118 / 255), 5);
    expect(field(f, { stops: true, measure: "sat" }).axis[0]).toBe(0);
  });

  it("is read out as a level, a stop, or how far the edit moved it", () => {
    expect(reliefScaleText(0.5, LUMA)).toBe("50.0%");
    expect(reliefScaleText(axisOfEv(0), { ...LUMA, stops: true })).toBe("+0.00 EV");
    expect(reliefScaleText(axisOfEv(-2), { ...LUMA, stops: true })).toBe("\u22122.00 EV");
    expect(reliefScaleText(0.5, { ...LUMA, change: true })).toBe("+0.0%");
    expect(reliefScaleText(0.6, { ...LUMA, change: true })).toBe("+20.0%");
    expect(reliefScaleText(0.4, { ...LUMA, change: true })).toBe("\u221220.0%");
    // Stops asked of a measure that is not light stay levels.
    expect(reliefScaleText(0.5, { ...LUMA, measure: "sat", stops: true })).toBe("50.0%");
  });

  it("has a line every tenth, or every stop", () => {
    expect(reliefScaleLines(LUMA)).toHaveLength(11);
    const stops = reliefScaleLines({ ...LUMA, stops: true });
    expect(stops).toHaveLength(9);
    expect(stops[0]).toBe(0);
    expect(stops[6]).toBeCloseTo(axisOfEv(0), 6);
    expect(stops[1] - stops[0]).toBeCloseTo(stops[5] - stops[4], 6);
    // Of change too, both ways from none.
    const change = { ...LUMA, stops: true, change: true };
    expect(reliefScaleLines(change).map((a) => reliefTickText(a, change))).toEqual(
      ["−8.0", "−7.0", "−6.0", "−5.0", "−4.0", "−3.0", "−2.0", "−1.0", "0.0", "+1.0", "+2.0", "+3.0", "+4.0", "+5.0", "+6.0", "+7.0", "+8.0"],
    );
  });

  it("stretches one part of itself to the full height", () => {
    expect(reliefLift(0.5, 0, 1)).toBe(0.5);
    expect(reliefLift(0.5, 0.4, 0.6)).toBeCloseTo(0.5, 6);
    expect(reliefLift(0.45, 0.4, 0.6)).toBeCloseTo(0.25, 6);
    expect(reliefLift(0.2, 0.4, 0.6)).toBe(0);
    expect(reliefLift(0.9, 0.4, 0.6)).toBe(1);
    // The height the cursor finds is the stretched one; the reading is not.
    const f = { ...field(flat(2, 2, [128, 128, 128])), lo: 0.4, hi: 0.6 };
    const s = reliefAtFrame(f, 1, 0.5, 0.5)!;
    expect(s.axis).toBeCloseTo(128 / 255, 5);
    expect(s.at[1]).toBeCloseTo((128 / 255 - 0.4) / 0.2, 5);
    expect(reliefReadout(s, LUMA)).toContain(" · L 50.2% · ");
  });
});

describe("the change an edit made", () => {
  it("raises what it lifted, lowers what it darkened and leaves the rest at the middle", () => {
    const before = flat(4, 1, [100, 100, 100]);
    const after = flat(4, 1, [100, 100, 100]);
    after.pixels.set([151, 151, 151, 255], 0);
    after.pixels.set([49, 49, 49, 255], 4);
    const f = field(after, { change: true }, before);
    expect(f.axis[0]).toBeCloseTo(0.6, 5);
    expect(f.axis[1]).toBeCloseTo(0.4, 5);
    expect(f.axis[2]).toBeCloseTo(0.5, 6);
    expect(reliefReadout(reliefAtFrame(f, 1, 0.1, 0.5)!, { ...LUMA, change: true })).toContain("Change in L +20.0%");
  });

  it("reads the picture before at the frame's own places, whatever size it comes in", () => {
    const before = flat(8, 2, [0, 0, 0]);
    for (let y = 0; y < 2; y++) for (let x = 4; x < 8; x++) before.pixels.set([255, 255, 255, 255], (y * 8 + x) * 4);
    const f = field(flat(2, 1, [255, 255, 255]), { change: true }, before);
    expect(f.axis[0]).toBeCloseTo(1, 6);
    expect(f.axis[1]).toBeCloseTo(0.5, 6);
  });

  it("with no picture before, nothing has moved", () => {
    expect(Array.from(field(flat(2, 1, [200, 10, 10]), { change: true }).axis)).toEqual([0.5, 0.5]);
  });
});

describe("smoothing", () => {
  it("reaches further as it is raised, and not at all at nothing", () => {
    expect(reliefSmoothRadius(0, 512)).toBe(0);
    expect(reliefSmoothRadius(1, 512)).toBe(16);
    expect(reliefSmoothRadius(0.5, 512)).toBe(8);
  });

  it("spreads a spike over its neighbors, keeps a level field level, and leaves out what is not picture", () => {
    const spike = flat(64, 1, [0, 0, 0]);
    spike.pixels.set([255, 255, 255, 255], 32 * 4);
    const sharp = field(spike);
    const soft = field(spike, { smooth: 1 });
    expect(sharp.axis[32]).toBeCloseTo(1, 6);
    expect(soft.axis[32]).toBeLessThan(0.5);
    expect(soft.axis[31]).toBeGreaterThan(0);
    const sum = (a: Float32Array) => a.reduce((t, v) => t + v, 0);
    expect(sum(soft.axis)).toBeCloseTo(sum(sharp.axis), 3);
    const level = field(flat(40, 6, [128, 128, 128]), { smooth: 1 });
    for (const v of level.axis) expect(v).toBeCloseTo(128 / 255, 5);
    // A hole stays a hole, and does not pull its neighbors down.
    const holed = flat(40, 1, [255, 255, 255]);
    holed.pixels[20 * 4 + 3] = 0;
    const out = field(holed, { smooth: 1 });
    expect(out.axis[20]).toBe(-1);
    expect(out.axis[19]).toBeCloseTo(1, 6);
  });
});

describe("the set views", () => {
  const clipOf = (m: Float32Array, p: number[]) => [0, 1, 3].map((row) => m[row] * p[0] + m[4 + row] * p[1] + m[8 + row] * p[2] + m[12 + row]);

  it("are flat and square on, and a turn by hand brings the perspective back", () => {
    for (const v of ["top", "front", "side"] as const) expect(viewOrbit(v, 1.6, 1.2, 0.5).flat).toBe(true);
    expect(orbitTurn(viewOrbit("front", 1.6, 1.2, 0.5), 0.1, 0).flat).toBe(false);
  });

  it("from the front the depth is gone: every row lands on its column, at its height", () => {
    const o = viewOrbit("front", 1.6, 1.2, 0.5);
    const m = orbitMatrix(o, 1.6);
    const near = clipOf(m, [0.4, 0.3, 0.6]);
    const far = clipOf(m, [0.4, 0.3, -0.6]);
    expect(near[2]).toBeCloseTo(1, 6);
    expect(near[0]).toBeCloseTo(far[0], 5);
    expect(near[1]).toBeCloseTo(far[1], 5);
    // And all of it is inside the plot.
    for (const p of [[-1, 0, 0], [1, 0.5, 0]]) for (const c of clipOf(m, p).slice(0, 2)) expect(Math.abs(c)).toBeLessThan(1);
  });

  it("from the top the heights are gone and the far edge is up", () => {
    const o = viewOrbit("top", 1.6, 1.2, 0.5);
    const m = orbitMatrix(o, 1.6);
    const low = clipOf(m, [0.4, 0, 0.2]);
    const high = clipOf(m, [0.4, 0.5, 0.2]);
    expect(low[0]).toBeCloseTo(high[0], 3);
    expect(low[1]).toBeCloseTo(high[1], 2);
    expect(clipOf(m, [0, 0, -0.5])[1]).toBeGreaterThan(clipOf(m, [0, 0, 0.5])[1]);
  });

  it("the ray under the cursor runs the way the view looks, from its own place", () => {
    const o = viewOrbit("front", 1.6, 1.2, 0.5);
    const mid = orbitRay(o, 1.6, 0, 0);
    const right = orbitRay(o, 1.6, 0.5, 0);
    expect(right.dir).toEqual(mid.dir);
    expect(right.origin[0]).toBeGreaterThan(mid.origin[0]);
    // It meets the relief where the picture says it is.
    const hit = reliefHit(field(flat(4, 4, [255, 255, 255])), 0.5, mid.origin, mid.dir)!;
    expect(hit.u).toBeCloseTo(0.5, 2);
  });
});

describe("what the scope and the photograph tell each other", () => {
  it("is kept as it is told, and a telling of the same thing changes nothing", () => {
    let s = initialState();
    expect(s.relief).toEqual({ on: false, before: false, mark: null, probe: null });
    s = reduce(s, { type: "set_relief", patch: { on: true, mark: [0.25, 0.5] } });
    expect(s.relief).toEqual({ on: true, before: false, mark: [0.25, 0.5], probe: null });
    expect(reduce(s, { type: "set_relief", patch: { mark: [0.25, 0.5] } })).toBe(s);
    const steps = s.undoStack.length;
    s = reduce(s, { type: "set_relief", patch: { probe: [0.1, 0.9], before: true } });
    expect(s.relief.probe).toEqual([0.1, 0.9]);
    // A view setting: never an undo step.
    expect(s.undoStack.length).toBe(steps);
  });
});

describe("the plot's pointer and keys", () => {
  const SETTINGS: ReliefSettings = {
    ...RELIEF_DEFAULTS,
    measure: "luma",
    style: "surface",
    ramp: false,
    clip: false,
    detail: 256,
    plane: false,
    band: false,
    contours: false,
    change: false,
    stops: false,
    center: false,
    open: false,
  };
  const plot = (onReadout: (s: string | null) => void = () => {}) => (
    <ReliefPlot frame={flat(40, 20, [120, 120, 120])} before={null} settings={SETTINGS} picking={false} onPicked={() => {}} onReadout={onReadout} mark={null} probe={null} onMark={() => {}} />
  );

  it("reads the same pixel in a zoomed panel, whichever units the engine's rects are in", () => {
    // A 200 by 100 plot, 40 down and 20 across a panel at (30, 60), at 150 percent.
    const Z = 1.5;
    const readAt = (rects: "window" | "own") => {
      let read: string | null = null;
      const { container, unmount } = render(<div data-testid="panel">{plot((s) => (read = s))}</div>);
      const panel = container.querySelector<HTMLElement>("[data-testid=panel]")!;
      const canvas = container.querySelector<HTMLElement>("[data-testid=relief-canvas]")!;
      const size = (el: HTMLElement, l: number, t: number, w: number, h: number) => {
        for (const [k, v] of Object.entries({ offsetLeft: l, offsetTop: t, offsetWidth: w, offsetHeight: h, clientWidth: w, clientHeight: h })) {
          Object.defineProperty(el, k, { configurable: true, value: v });
        }
      };
      size(panel, 20, 40, 300, 200);
      size(canvas, 20, 40, 200, 100);
      Object.defineProperty(canvas, "offsetParent", { configurable: true, value: panel });
      const k = rects === "window" ? 1 : 1 / Z;
      const rect = (l: number, t: number, w: number, h: number) =>
        () => ({ left: l * k, top: t * k, width: w * k, height: h * k, right: (l + w) * k, bottom: (t + h) * k, x: l * k, y: t * k, toJSON: () => ({}) }) as DOMRect;
      panel.getBoundingClientRect = rect(30, 60, 450, 300);
      canvas.getBoundingClientRect = rect(60, 120, 300, 150);
      const real = window.getComputedStyle.bind(window);
      const style = vi.spyOn(window, "getComputedStyle").mockImplementation((el, p) => (el === panel ? ({ zoom: String(Z) } as CSSStyleDeclaration) : real(el, p)));
      // The middle of the plot, in window pixels: the middle of the frame.
      fireEvent(canvas, new MouseEvent("pointermove", { bubbles: true, clientX: 210, clientY: 195 }));
      style.mockRestore();
      unmount();
      return read;
    };
    const read = readAt("window");
    expect(read).toMatch(/50% across/);
    expect(readAt("own")).toBe(read);
  });

  it("answers its keys once tabbed to, and leaves the keyboard alone on a click", () => {
    const { container } = render(<div>{plot()}<input data-testid="typing" /></div>);
    const canvas = container.querySelector<HTMLElement>("[data-testid=relief-canvas]")!;
    const typing = screen.getByTestId("typing");
    expect(canvas).toHaveAttribute("role", "application");
    typing.focus();
    // A default prevented is a click that does not move the focus.
    expect(fireEvent.mouseDown(canvas)).toBe(false);
    expect(document.activeElement).toBe(document.body);

    const outer: string[] = [];
    const onKey = (e: KeyboardEvent) => outer.push(e.key);
    window.addEventListener("keydown", onKey);
    canvas.focus();
    for (const key of ["ArrowDown", "ArrowLeft", "+", "Home"]) fireEvent.keyDown(canvas, { key });
    expect(outer).toEqual([]);
    // Clear Rating's key is not the plot's.
    fireEvent.keyDown(canvas, { key: "0" });
    expect(outer).toEqual(["0"]);
    window.removeEventListener("keydown", onKey);
  });
});

describe("in the Spectrums panel", () => {
  it("is one of the scopes, with its controls folded until asked for", () => {
    localStorage.clear();
    expect(SPECTRUM_KINDS.map((k) => k.id)).toContain("relief");
    render(<Spectrums state={initialState()} dispatch={() => {}} frame={null} />);
    fireEvent.click(screen.getByTestId("spectrum-relief"));
    expect(screen.getByTestId("relief-canvas")).toBeInTheDocument();
    expect(screen.getByTestId("relief-measure")).toBeInTheDocument();
    expect(screen.queryByTestId("relief-fold")).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("relief-more"));
    for (const id of ["relief-scale", "relief-shade", "relief-smooth", "relief-lo", "relief-hi", "relief-plane", "relief-level", "relief-band", "relief-level2", "relief-ramp", "relief-clip", "relief-contours", "relief-stops", "relief-change", "relief-detail", "relief-style", "relief-view", "relief-pick", "relief-origin", "relief-center", "relief-home"]) {
      expect(screen.getByTestId(id)).toBeInTheDocument();
    }
    // The plane's level is off until the plane is on.
    expect(screen.getByTestId("relief-plane")).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(screen.getByTestId("relief-plane"));
    expect(screen.getByTestId("relief-plane")).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(screen.getByTestId("relief-pick"));
    expect(screen.getByTestId("relief-pick")).toHaveAttribute("aria-pressed", "true");
    localStorage.clear();
  });

  it("a slider goes back to where it started on a click with Option held, and its hint says so", () => {
    localStorage.clear();
    render(<Spectrums state={initialState()} dispatch={() => {}} frame={null} />);
    fireEvent.click(screen.getByTestId("spectrum-relief"));
    fireEvent.click(screen.getByTestId("relief-more"));
    const height = screen.getByTestId("relief-scale");
    expect(height).toHaveAttribute("aria-valuenow", "45");
    fireEvent.keyDown(height, { key: "End" });
    expect(height).toHaveAttribute("aria-valuenow", "120");
    optionPress(height);
    expect(height).toHaveAttribute("aria-valuenow", "45");
    expect(height.getAttribute("data-hint")).toMatch(/-click sets it back to 45$/);
    // The plane's level answers only while the plane is on.
    const level = screen.getByTestId("relief-level");
    fireEvent.click(screen.getByTestId("relief-plane"));
    fireEvent.keyDown(level, { key: "Home" });
    expect(level).toHaveAttribute("aria-valuenow", "0");
    optionPress(level);
    expect(level).toHaveAttribute("aria-valuenow", "50");
    localStorage.clear();
  });

  it("the planes read in the scale's own words, and the range keeps a floor under its top", () => {
    localStorage.clear();
    const sent: unknown[] = [];
    render(<Spectrums state={initialState()} dispatch={(c) => sent.push(c)} frame={null} />);
    fireEvent.click(screen.getByTestId("spectrum-relief"));
    fireEvent.click(screen.getByTestId("relief-more"));
    expect(screen.getByTestId("relief-level-readout")).toHaveTextContent("50.0%");
    fireEvent.click(screen.getByTestId("relief-stops"));
    expect(screen.getByTestId("relief-stops")).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByTestId("relief-level-readout").textContent).toMatch(/EV$/);
    // The second plane's level answers only while the band is on.
    expect(screen.getByTestId("relief-level2")).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(screen.getByTestId("relief-band"));
    expect(screen.getByTestId("relief-level2")).not.toHaveAttribute("aria-disabled");
    // From cannot pass To.
    fireEvent.keyDown(screen.getByTestId("relief-lo"), { key: "End" });
    expect(Number(screen.getByTestId("relief-lo").getAttribute("aria-valuenow"))).toBe(98);
    // Change asks the app for the picture before the edit, and lets it go.
    expect(sent).toContainEqual({ type: "set_relief", patch: { on: true, before: false } });
    fireEvent.click(screen.getByTestId("relief-change"));
    expect(sent).toContainEqual({ type: "set_relief", patch: { on: true, before: true } });
    expect(screen.getByTestId("relief-level-readout")).toHaveTextContent("+0.0");
    // Stops are for light: on a measure that is not, the chip stands down.
    fireEvent.click(screen.getByTestId("relief-measure"));
    fireEvent.click(screen.getByTestId("relief-measure-option-sat"));
    expect(screen.getByTestId("relief-stops")).toHaveAttribute("aria-disabled", "true");
    localStorage.clear();
  });

  it("the measure's menu is set at the slider labels' size, in the panel and in the pop-out window", () => {
    localStorage.clear();
    const panel = render(<Spectrums state={initialState()} dispatch={() => {}} frame={null} />);
    fireEvent.click(screen.getByTestId("spectrum-relief"));
    expect(screen.getByTestId("relief-measure").style.fontSize).toBe("11px");
    // Its row is stretched, so the menu stands as tall as the buttons beside it.
    expect(screen.getByTestId("relief-more").parentElement!.style.alignItems).toBe("stretch");
    panel.unmount();
    render(<Spectrums state={initialState()} dispatch={() => {}} frame={null} fill />);
    fireEvent.click(screen.getByTestId("spectrum-relief"));
    expect(screen.getByTestId("relief-measure").style.fontSize).toBe("11px");
    expect(screen.getByTestId("relief-measure")).toHaveTextContent("Luminance");
    localStorage.clear();
  });

  it("a range is two ends, two ends on a circle for Hue, or one reach about the middle", () => {
    const shape = (measure: ReliefShape["measure"], change = false, lo = 0, hi = 1): ReliefShape => ({ measure, change, stops: false, smooth: 0, lo, hi });
    expect(reliefRangeKind(shape("luma"))).toBe("span");
    expect(reliefRangeKind(shape("hue"))).toBe("wrap");
    expect(reliefRangeKind(shape("warm"))).toBe("mirror");
    expect(reliefRangeKind(shape("hue", true))).toBe("mirror");
    // Two ends do not pass each other.
    expect(reliefRangeMove("span", 0.2, 0.6, "lo", 0.9, 0.02)).toEqual([0.58, 0.6]);
    // On the circle they do, and the range then runs through red.
    expect(reliefRangeMove("wrap", 0.2, 0.6, "lo", 0.9, 0.02)).toEqual([0.9, 0.6]);
    expect(reliefInRange(0.95, 0.9, 0.1)).toBe(true);
    expect(reliefInRange(0.05, 0.9, 0.1)).toBe(true);
    expect(reliefInRange(0.5, 0.9, 0.1)).toBe(false);
    expect(reliefLift(0.9, 0.9, 0.1)).toBeCloseTo(0);
    expect(reliefLift(0, 0.9, 0.1)).toBeCloseTo(0.5);
    expect(reliefLift(0.1, 0.9, 0.1)).toBeCloseTo(1);
    // What the range leaves out is held at the nearer end of it.
    expect(reliefLift(0.2, 0.9, 0.1)).toBe(1);
    expect(reliefLift(0.8, 0.9, 0.1)).toBe(0);
    // A handle set down on the other is refused, not a range of nothing.
    expect(reliefRangeMove("wrap", 0.2, 0.6, "lo", 0.595, 0.02)).toEqual([0.2, 0.6]);
    // One reach moves both ends, whichever is taken.
    const [lo, hi] = reliefRangeMove("mirror", 0, 1, "lo", 0.4, 0.02);
    expect(lo).toBeCloseTo(0.4);
    expect(hi).toBeCloseTo(0.6);
    expect(reliefRangeMove("mirror", 0, 1, "hi", 0.5, 0.02)[1]).toBeCloseTo(0.51);
    // In words.
    expect(reliefHueName(30 / 360)).toBe("Orange");
    expect(reliefHueName(350 / 360)).toBe("Red");
    expect(reliefRangeText(shape("hue"))).toBe("All hues");
    expect(reliefRangeText(shape("hue", false, 300 / 360, 60 / 360))).toBe("Magenta 300° to Yellow 60°");
    expect(reliefRangeText(shape("warm", false, 0.25, 0.75))).toBe("±50%");
    expect(reliefRangeText(shape("luma", false, 0.2, 0.6))).toBe("20.0% to 60.0%");
  });

  it("the buttons are pictures with their names in a tooltip, and the range strip follows the measure", () => {
    localStorage.clear();
    render(<Spectrums state={initialState()} dispatch={() => {}} frame={null} />);
    fireEvent.click(screen.getByTestId("spectrum-relief"));
    fireEvent.click(screen.getByTestId("relief-more"));
    const names: Record<string, string> = {
      "relief-ramp": "Ramp",
      "relief-clip": "Clip",
      "relief-contours": "Lines",
      "relief-stops": "Stops",
      "relief-change": "Change",
      "relief-style": "Draw as Surface",
      "relief-detail": "Normal Detail",
      "relief-view": "View: Perspective",
      "relief-center": "Hide Center",
      "relief-pick": "Pick Center",
      "relief-origin": "Center 0, 0, 0",
      "relief-home": "Reset View",
    };
    for (const [id, name] of Object.entries(names)) {
      const b = screen.getByTestId(id);
      expect(b).toHaveAttribute("aria-label", name);
      expect(b).toHaveAttribute("data-tip", name);
      expect(b.getAttribute("data-hint")).toBeTruthy();
      expect(b.querySelector("svg")).not.toBeNull();
      expect(b.textContent).toBe("");
    }
    // Five to a row, in columns, with nothing between them.
    const toggles = screen.getByTestId("relief-ramp").parentElement!;
    expect(Array.from(toggles.children).map((c) => c.getAttribute("data-testid"))).toEqual(["relief-ramp", "relief-clip", "relief-contours", "relief-stops", "relief-change"]);
    const views = screen.getByTestId("relief-home").parentElement!;
    expect(Array.from(views.children).map((c) => c.getAttribute("data-testid"))).toEqual(["relief-view", "relief-pick", "relief-origin", "relief-center", "relief-home"]);
    // How it is drawn and how finely sit beside the measure, each one
    // button that steps through its choices and round again.
    const top = screen.getByTestId("relief-more").parentElement!;
    expect(top.contains(screen.getByTestId("relief-measure"))).toBe(true);
    expect(top.contains(screen.getByTestId("relief-style"))).toBe(true);
    expect(top.contains(screen.getByTestId("relief-detail"))).toBe(true);
    const steps = (id: string, n: number) => {
      const seen: string[] = [];
      for (let i = 0; i < n; i++) {
        fireEvent.click(screen.getByTestId(id));
        seen.push(screen.getByTestId(id).getAttribute("aria-label")!);
      }
      return seen;
    };
    expect(steps("relief-style", 3)).toEqual(["Draw as Ridges", "Draw as Points", "Draw as Surface"]);
    expect(steps("relief-detail", 3)).toEqual(["Fine Detail", "Draft Detail", "Normal Detail"]);
    expect(screen.getByTestId("relief-detail")).toHaveAttribute("data-value", "320");
    expect(steps("relief-view", 4)).toEqual(["View: Top", "View: Front", "View: Side", "View: Perspective"]);
    // The tooltip and the status line follow the view, and say what comes next.
    fireEvent.click(screen.getByTestId("relief-view"));
    expect(screen.getByTestId("relief-view")).toHaveAttribute("data-tip", "View: Top");
    expect(screen.getByTestId("relief-view").getAttribute("data-hint")).toMatch(/Straight down.*click for Front$/);
    // Reset View is perspective again.
    fireEvent.click(screen.getByTestId("relief-home"));
    expect(screen.getByTestId("relief-view")).toHaveAttribute("data-value", "perspective");
    // The center's mark can be put away.
    expect(screen.getByTestId("relief-center")).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(screen.getByTestId("relief-center"));
    expect(screen.getByTestId("relief-center")).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByTestId("relief-center")).toHaveAttribute("data-tip", "Show Center");
    fireEvent.click(screen.getByTestId("relief-center"));

    // Two ends on a level of light.
    expect(screen.getByTestId("relief-range")).toHaveAttribute("data-kind", "span");
    fireEvent.keyDown(screen.getByTestId("relief-lo"), { key: "ArrowRight", shiftKey: true });
    expect(screen.getByTestId("relief-range-readout")).toHaveTextContent("10.0% to 100.0%");
    // Another measure is another scale: Hue starts with all of it, on a circle.
    fireEvent.click(screen.getByTestId("relief-measure"));
    fireEvent.click(screen.getByTestId("relief-measure-option-hue"));
    expect(screen.getByTestId("relief-range")).toHaveAttribute("data-kind", "wrap");
    expect(screen.getByTestId("relief-range-readout")).toHaveTextContent("All hues");
    // From goes past To, and the range runs through red.
    fireEvent.keyDown(screen.getByTestId("relief-hi"), { key: "Home" });
    for (let i = 0; i < 2; i++) fireEvent.keyDown(screen.getByTestId("relief-hi"), { key: "ArrowRight", shiftKey: true });
    for (let i = 0; i < 8; i++) fireEvent.keyDown(screen.getByTestId("relief-lo"), { key: "ArrowRight", shiftKey: true });
    expect(screen.getByTestId("relief-range-readout")).toHaveTextContent("Magenta 288° to Yellow 72°");
    // Warm and Cool rests at the middle, and one reach moves both ends.
    fireEvent.click(screen.getByTestId("relief-measure"));
    fireEvent.click(screen.getByTestId("relief-measure-option-warm"));
    expect(screen.getByTestId("relief-range")).toHaveAttribute("data-kind", "mirror");
    fireEvent.keyDown(screen.getByTestId("relief-hi"), { key: "ArrowLeft", shiftKey: true });
    expect(screen.getByTestId("relief-range-readout")).toHaveTextContent("±80%");
    expect(screen.getByTestId("relief-lo")).toHaveAttribute("aria-valuenow", "10");
    // Option-click on the strip takes all of the scale again.
    const down = new MouseEvent("pointerdown", { bubbles: true, cancelable: true, button: 0, altKey: true });
    act(() => {
      screen.getByTestId("relief-range").dispatchEvent(down);
    });
    expect(screen.getByTestId("relief-range-readout")).toHaveTextContent("±100%");
    localStorage.clear();
  });

  it("a click puts the mark down, and a click on the mark takes it away", () => {
    expect(reliefMarkAfter(null, [0.4, 0.6])).toEqual([0.4, 0.6]);
    // Somewhere else moves it.
    expect(reliefMarkAfter([0.4, 0.6], [0.7, 0.2])).toEqual([0.7, 0.2]);
    // On it, or as near as a hand lands twice, clears it.
    expect(reliefMarkAfter([0.4, 0.6], [0.4, 0.6])).toBeNull();
    expect(reliefMarkAfter([0.4, 0.6], [0.41, 0.61])).toBeNull();
    expect(reliefMarkAfter([0.4, 0.6], [0.44, 0.6])).toEqual([0.44, 0.6]);
  });

  it("the scale's numbers are short, and are placed through the camera", () => {
    const shape = (over: Partial<ReliefShape>): ReliefShape => ({ measure: "luma", change: false, stops: false, smooth: 0, lo: 0, hi: 1, ...over });
    expect(reliefTickText(0.3, shape({}))).toBe("30");
    expect(reliefTickText(axisOfEv(-2), shape({ stops: true }))).toBe("−2");
    expect(reliefTickText(axisOfEv(0), shape({ stops: true }))).toBe("0");
    expect(reliefTickText(0.25, shape({ measure: "hue" }))).toBe("90°");
    expect(reliefTickText(0.6, shape({ change: true }))).toBe("+20");
    expect(reliefTickText(0.5, shape({ change: true }))).toBe("0");
    // The point the view turns around lands in the middle of the plot,
    // and a higher one above it.
    const o = homeOrbit(1.5);
    const m = orbitMatrix(o, 1.5);
    const mid = reliefProject(m, o.target, 300, 200)!;
    expect(mid[0]).toBeCloseTo(150, 3);
    expect(mid[1]).toBeCloseTo(100, 3);
    const up = reliefProject(m, [o.target[0], o.target[1] + 0.3, o.target[2]], 300, 200)!;
    expect(up[1]).toBeLessThan(mid[1]);
    // The pop-out window's plot has the layer the numbers are written in.
    localStorage.clear();
    render(<Spectrums state={initialState()} dispatch={() => {}} frame={null} fill />);
    fireEvent.click(screen.getByTestId("spectrum-relief"));
    expect(screen.getByTestId("relief-numbers")).toBeInTheDocument();
    localStorage.clear();
  });

  it("Hue range strip right handle can be grabbed from default All hues state", () => {
    localStorage.clear();
    render(<Spectrums state={initialState()} dispatch={() => {}} frame={null} />);
    fireEvent.click(screen.getByTestId("spectrum-relief"));
    fireEvent.click(screen.getByTestId("relief-more"));
    fireEvent.click(screen.getByTestId("relief-measure"));
    fireEvent.click(screen.getByTestId("relief-measure-option-hue"));
    const range = screen.getByTestId("relief-range");
    range.getBoundingClientRect = () => ({ left: 0, width: 200, top: 0, bottom: 12, right: 200, height: 12, x: 0, y: 0, toJSON: () => ({}) });
    // Click near the right handle (x = 180 -> 90%): must move hi to 90%, keeping lo at 0%.
    const down = new MouseEvent("pointerdown", { bubbles: true, cancelable: true, button: 0, clientX: 180 });
    act(() => {
      range.dispatchEvent(down);
    });
    expect(screen.getByTestId("relief-lo")).toHaveAttribute("aria-valuenow", "0");
    expect(Number(screen.getByTestId("relief-hi").getAttribute("aria-valuenow"))).toBeLessThan(100);
    expect(Number(screen.getByTestId("relief-hi").getAttribute("aria-valuenow"))).toBeGreaterThan(80);
    localStorage.clear();
  });

  it("Stops mode on Luminance linearizes RGB channels before weighting", () => {
    const stopsLuma: ReliefShape = { measure: "luma", change: false, stops: true, smooth: 0, lo: 0, hi: 1 };
    const blue = reliefField(flat(2, 2, [0, 0, 255]), stopsLuma);
    const red = reliefField(flat(2, 2, [255, 0, 0]), stopsLuma);
    expect(evOfAxis(blue.axis[0])).toBeCloseTo(Math.log2(0.0722 / 0.18), 2);
    expect(evOfAxis(red.axis[0])).toBeCloseTo(Math.log2(0.2126 / 0.18), 2);
  });

  it("orthographic flat views never clip front geometry on tall portraits or close zoom and pick cleanly", () => {
    const portrait = flat(20, 40, [128, 128, 128]);
    const depth = reliefDepth(portrait);
    expect(depth).toBe(4);
    const front = orbitZoom(viewOrbit("front", 1.5, depth, 0.8), 0.2);
    const m = orbitMatrix(front, 1.5);
    // Front edge of the portrait sits at z = +depth/2 = +2, closer than eye.
    const zNearClip = m[2] * 0 + m[6] * 0.4 + m[10] * (depth / 2) + m[14];
    expect(Math.abs(zNearClip)).toBeLessThan(1);
    const f = reliefField(portrait, { measure: "luma", change: false, stops: false, smooth: 0, lo: 0, hi: 1 });
    const ray = orbitRay(front, 1.5, 0, 0);
    const hit = reliefHit(f, 0.8, ray.origin, ray.dir);
    expect(hit).not.toBeNull();
  });

  it("Hue Change wraps across the 0/360 seam and labels in degrees", () => {
    const shape: ReliefShape = { measure: "hue", change: true, stops: false, smooth: 0, lo: 0, hi: 1 };
    // 355° (255, 0, 21) -> 5° (255, 21, 0) is roughly +10°, not -97%.
    const before = flat(2, 2, [255, 0, 21]);
    const after = flat(2, 2, [255, 21, 0]);
    const f = reliefField(after, shape, before);
    const deltaDeg = (f.axis[0] - 0.5) * 360;
    expect(deltaDeg).toBeGreaterThan(5);
    expect(deltaDeg).toBeLessThan(15);
    expect(reliefScaleText(0.5 + 10 / 360, shape)).toBe("+10°");
    expect(reliefTickText(0.75, shape)).toBe("+90°");
    expect(reliefRangeText(shape)).toBe("±180°");
  });

  it("Display P3 chromaticity and luma weights match Display P3 primaries", () => {
    const srgbRed = chromaticity(255, 0, 0, "srgb")!;
    const p3Red = chromaticity(255, 0, 0, "p3")!;
    expect(srgbRed[0]).toBeCloseTo(0.64, 3);
    expect(p3Red[0]).toBeCloseTo(0.68, 3);
    expect(p3Red[1]).toBeCloseTo(0.32, 3);
    expect(reliefMeasure("luma", 0, 1, 0, "p3")).toBeCloseTo(0.6917, 4);
  });

  it("closing popped-out Spectrums resets stuck relief on/before/probe state", () => {
    let s = reduce(initialState(), { type: "set_spectrums_popped_out", out: true });
    s = reduce(s, { type: "set_relief", patch: { on: true, before: true, probe: [0.5, 0.5] } });
    expect(s.relief.on).toBe(true);
    expect(s.relief.before).toBe(true);
    const closed = reduce(s, { type: "set_spectrums_popped_out", out: false });
    expect(closed.relief.on).toBe(false);
    expect(closed.relief.before).toBe(false);
    expect(closed.relief.probe).toBeNull();
  });

  it("wrapped Hue range lo === hi keeps all scale ticks in range with eps", () => {
    for (const a of [0, 0.1, 0.4, 0.5, 0.9, 1]) {
      expect(reliefInRange(a, 0.4, 0.4, 1e-6)).toBe(true);
    }
  });

  it("enabling Band while Plane is off unlocks the first Plane level slider", () => {
    localStorage.clear();
    render(<Spectrums state={initialState()} dispatch={() => {}} frame={null} />);
    fireEvent.click(screen.getByTestId("spectrum-relief"));
    fireEvent.click(screen.getByTestId("relief-more"));
    expect(screen.getByTestId("relief-level")).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(screen.getByTestId("relief-band"));
    expect(screen.getByTestId("relief-level")).not.toHaveAttribute("aria-disabled", "true");
    localStorage.clear();
  });

  it("circular Hue smoothing averages across the 0/360 seam without creating cyan artifacts", () => {
    // Alternating 356° red (255, 0, 17) and 4° red (255, 17, 0) columns.
    const w = 32;
    const h = 4;
    const pixels = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        pixels[i] = 255;
        pixels[i + 1] = x % 2 === 0 ? 0 : 17;
        pixels[i + 2] = x % 2 === 0 ? 17 : 0;
        pixels[i + 3] = 255;
      }
    }
    const smoothed = reliefField({ w, h, pixels }, { measure: "hue", change: false, stops: false, smooth: 0.5, lo: 0, hi: 1 });
    const mid = smoothed.axis[Math.floor(h / 2) * w + Math.floor(w / 2)];
    // Near 0° or 360° red (distance from 0/1 < 0.05), definitely NOT cyan (~0.5).
    const distFromRed = Math.min(mid, 1 - mid);
    expect(distFromRed).toBeLessThan(0.05);
  });

  it("toggling Change while Relief is shown never flickers relief.on to false", () => {
    localStorage.clear();
    const patches: Array<{ on?: boolean; before?: boolean }> = [];
    render(
      <Spectrums
        state={initialState()}
        dispatch={(c) => {
          if (c.type === "set_relief") patches.push(c.patch);
        }}
        frame={null}
      />,
    );
    fireEvent.click(screen.getByTestId("spectrum-relief"));
    fireEvent.click(screen.getByTestId("relief-more"));
    patches.length = 0;
    fireEvent.click(screen.getByTestId("relief-change"));
    expect(patches.some((p) => p.before === true)).toBe(true);
    expect(patches.some((p) => p.on === false)).toBe(false);
    localStorage.clear();
  });

  it("Warm/Cool scale and tick text use signed percentages and select_image clears relief mark", () => {
    const warm: ReliefShape = { measure: "warm", change: false, stops: false, smooth: 0, lo: 0, hi: 1 };
    expect(reliefScaleText(0.5, warm)).toBe("+0.0%");
    expect(reliefScaleText(1, warm)).toBe("+100.0%");
    expect(reliefScaleText(0, warm)).toBe("−100.0%");
    expect(reliefTickText(0.75, warm)).toBe("+50");
    expect(reliefTickText(0.25, warm)).toBe("−50");

    const s0 = reduce(initialState(), { type: "set_relief", patch: { mark: [0.3, 0.4], probe: [0.5, 0.5] } });
    const other = s0.images.find((i) => i.id !== s0.activeImage)!.id;
    const switched = reduce(s0, { type: "select_image", id: other });
    expect(switched.relief.mark).toBeNull();
    expect(switched.relief.probe).toBeNull();
  });

  it("handles 0-dimension frames cleanly without NaN and couples Plane with Band", () => {
    const empty = reliefField({ w: 0, h: 0, pixels: new Uint8ClampedArray(0) }, LUMA);
    expect(empty.w).toBe(0);
    expect(reliefAtFrame(empty, 1, 0.5, 0.5)).toBeNull();
    // 0-dimension before frame falls back to neutral 0.5 change without NaN.
    const ch = reliefField(
      { w: 2, h: 2, pixels: new Uint8ClampedArray(16).fill(200) },
      { ...LUMA, change: true },
      { w: 0, h: 0, pixels: new Uint8ClampedArray(0) },
    );
    expect(Array.from(ch.axis).every((v) => Number.isFinite(v) && v === 0.5)).toBe(true);

    localStorage.clear();
    render(<Spectrums state={initialState()} dispatch={() => {}} frame={null} />);
    fireEvent.click(screen.getByTestId("spectrum-relief"));
    fireEvent.click(screen.getByTestId("relief-more"));
    fireEvent.click(screen.getByTestId("relief-band"));
    expect(screen.getByTestId("relief-band")).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByTestId("relief-plane")).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(screen.getByTestId("relief-plane"));
    expect(screen.getByTestId("relief-plane")).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByTestId("relief-band")).toHaveAttribute("aria-pressed", "false");
    localStorage.clear();
  });

  it("Hue range strip steps past the minimum-span dead zone on single-step arrows", () => {
    localStorage.clear();
    render(<Spectrums state={initialState()} dispatch={() => {}} frame={null} />);
    fireEvent.click(screen.getByTestId("spectrum-relief"));
    fireEvent.click(screen.getByTestId("relief-more"));
    fireEvent.click(screen.getByTestId("relief-measure"));
    fireEvent.click(screen.getByTestId("relief-measure-option-hue"));
    // Put hi at 0.20 and lo at 0.18 (distance = RELIEF_MIN_SPAN = 0.02).
    fireEvent.keyDown(screen.getByTestId("relief-hi"), { key: "Home" });
    fireEvent.keyDown(screen.getByTestId("relief-hi"), { key: "ArrowRight", shiftKey: true });
    fireEvent.keyDown(screen.getByTestId("relief-hi"), { key: "ArrowRight", shiftKey: true });
    fireEvent.keyDown(screen.getByTestId("relief-lo"), { key: "ArrowRight", shiftKey: true });
    for (let i = 0; i < 8; i++) fireEvent.keyDown(screen.getByTestId("relief-lo"), { key: "ArrowRight" });
    expect(screen.getByTestId("relief-lo")).toHaveAttribute("aria-valuenow", "18");
    // One more ArrowRight crosses hi instead of deadlocking at 18.
    fireEvent.keyDown(screen.getByTestId("relief-lo"), { key: "ArrowRight" });
    expect(Number(screen.getByTestId("relief-lo").getAttribute("aria-valuenow"))).toBeGreaterThan(20);
    localStorage.clear();
  });
});
