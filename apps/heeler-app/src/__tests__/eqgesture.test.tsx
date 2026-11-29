// A drag in a graph that keeps its curve somewhere other than the
// node's own `points` (Recolor's six curves in one `curves` map, the
// Black & White curves, a Color Set's grade curves) is one undo step.
// The shared editor opened the step as `points` whatever the host
// wrote, so the reducer never gathered the drag's moves: each was its
// own step, and one Undo took back only the last small move, which
// looked like Undo doing nothing ("I dragged a point in the graph and
// when I went to UNDO it didn't undo the change in the graph", with By
// on Depth and Adjust on Saturation).
//
// Recolor is mounted over the real reducer and a point is dragged in
// every By and Adjust pair that draws through the shared editor; the
// other hosts are held to naming the param they write.

import { useReducer } from "react";
import { act, cleanup, render } from "@testing-library/react";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { initialState } from "../data";
import { RECOLOR_CELLS, parseRecolorCurves, recolorDefaultPoints, type RecolorCellId } from "../eqcurve";
import { reduce, type State } from "../state";
import { RecolorBlock } from "../ui/recolor";

afterEach(cleanup);

let live: State;

function Harness({ start, cell }: { start: State; cell: RecolorCellId }) {
  const [s, dispatch] = useReducer(reduce, start);
  live = s;
  const node = s.nodes.find((n) => n.id === "recolor")!;
  return <RecolorBlock node={node} dispatch={dispatch} cell={cell} onCell={() => {}} clipboard={null} />;
}

/** jsdom has no PointerEvent; a MouseEvent under the pointer event's
 * name carries the coordinates, and React routes by name. */
function pointer(el: Element, type: "pointerdown" | "pointermove" | "pointerup", init: MouseEventInit = {}) {
  act(() => {
    el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, ...init }));
  });
}

const W = 272;
const H = 160;

/** The plot, given the box its math expects, or null where the pair
 * draws through another editor. */
function plot(): SVGSVGElement | null {
  const svg = document.querySelector<SVGSVGElement>('[data-testid="eq-plot"]');
  if (!svg) return null;
  svg.getBoundingClientRect = () => ({ left: 0, top: 0, width: W, height: H, right: W, bottom: H, x: 0, y: 0 }) as DOMRect;
  return svg;
}

const cellOf = (s: State, cell: RecolorCellId) =>
  parseRecolorCurves(s.nodes.find((n) => n.id === "recolor")!.textParams?.curves)[cell] ?? recolorDefaultPoints(cell);

const recolorOn = () => reduce(initialState(), { type: "set_category", title: "Recolor", on: true });

describe("a point dragged in Recolor's graph", () => {
  const drawn: RecolorCellId[] = [];
  for (const spec of RECOLOR_CELLS) {
    it(`${spec.id}: is one undo step, and Undo puts the point back`, () => {
      render(<Harness start={recolorOn()} cell={spec.id} />);
      const svg = plot();
      if (!svg) return;
      drawn.push(spec.id);
      const before = cellOf(live, spec.id);
      const steps = live.undoStack.length;
      const at = document.querySelector<SVGCircleElement>('[data-testid="eq-point-1"]')!;
      const [cx, cy] = [Number(at.getAttribute("cx")), Number(at.getAttribute("cy"))];
      pointer(svg, "pointerdown", { clientX: cx, clientY: cy, button: 0 });
      // A drag is many moves; the fault was one step for each of them.
      for (let k = 1; k <= 6; k++) pointer(svg, "pointermove", { clientX: cx, clientY: cy - 5 * k, buttons: 1 });
      pointer(svg, "pointerup", {});
      const after = cellOf(live, spec.id);
      expect(after[1].y).not.toBeCloseTo(before[1].y, 4);
      expect(live.undoStack.length).toBe(steps + 1);
      expect(live.gesture).toBeNull();
      act(() => {
        live = reduce(live, { type: "undo" });
      });
      expect(cellOf(live, spec.id)).toEqual(before);
      act(() => {
        live = reduce(live, { type: "redo" });
      });
      expect(cellOf(live, spec.id)).toEqual(after);
    });
  }

  it("covers By Depth with Adjust Saturation, the pair it was met on", () => {
    expect(drawn).toContain("depth_sat");
    expect(drawn.length).toBeGreaterThan(3);
  });

  it("closes a drag on pointer cancellation and takes no later moves", () => {
    render(<Harness start={recolorOn()} cell="depth_sat" />);
    const svg = plot()!;
    const at = document.querySelector<SVGCircleElement>('[data-testid="eq-point-1"]')!;
    const [cx, cy] = [Number(at.getAttribute("cx")), Number(at.getAttribute("cy"))];
    pointer(svg, "pointerdown", { clientX: cx, clientY: cy, button: 0 });
    pointer(svg, "pointermove", { clientX: cx, clientY: cy - 20, buttons: 1 });
    const after = cellOf(live, "depth_sat");
    expect(live.gesture).toBe("recolor.curves");
    act(() => {
      svg.dispatchEvent(new MouseEvent("pointercancel", { bubbles: true }));
    });
    expect(live.gesture).toBeNull();
    pointer(svg, "pointermove", { clientX: cx + 30, clientY: cy + 30 });
    expect(cellOf(live, "depth_sat")).toEqual(after);
  });

  it("closes a drag when its editor unmounts", () => {
    let s = recolorOn();
    const dispatch = (c: Parameters<typeof reduce>[1]) => {
      s = reduce(s, c);
    };
    const view = render(
      <RecolorBlock
        node={s.nodes.find((n) => n.id === "recolor")!}
        dispatch={dispatch}
        cell="depth_sat"
        onCell={() => {}}
        clipboard={null}
      />,
    );
    const svg = plot()!;
    const at = document.querySelector<SVGCircleElement>('[data-testid="eq-point-1"]')!;
    pointer(svg, "pointerdown", {
      clientX: Number(at.getAttribute("cx")),
      clientY: Number(at.getAttribute("cy")),
      button: 0,
    });
    expect(s.gesture).toBe("recolor.curves");
    view.unmount();
    expect(s.gesture).toBeNull();
  });
});

describe("every host that keeps the editor's points elsewhere", () => {
  it("names the param it writes, so the undo step is opened under it", () => {
    const dir = resolve(process.cwd(), "src/ui");
    const found: string[] = [];
    for (const file of readdirSync(dir).filter((f) => f.endsWith(".tsx"))) {
      const src = readFileSync(resolve(dir, file), "utf8");
      for (const m of src.matchAll(/<EqEditor\b[\s\S]*?\n\s*\/>/g)) {
        if (!/\bonPoints=/.test(m[0])) continue;
        found.push(file);
        expect(m[0], `${file}: an EqEditor with onPoints and no pointsParam`).toMatch(/\bpointsParam="[a-z_]+"/);
        const written = /onPoints=\{[^\n]*param: "([a-z_]+)"/.exec(m[0]);
        if (written) expect(m[0]).toContain(`pointsParam="${written[1]}"`);
      }
    }
    expect(new Set(found)).toEqual(new Set(["recolor.tsx", "colorsets.tsx", "bwcontrols.tsx"]));
    expect(found.length).toBe(5);
  });
});
