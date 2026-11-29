/** The Tone Profile's profile menu, with the saved profiles listed
 * beside the built-in modes, and the Custom curve's editor: points on
 * an axis of stops around middle gray against the display value, the
 * Curves editor's interpolation between them (toneprofile.ts). Drawn
 * the same in Develop's Source block and the graph inspector. */

import { useRef, useState } from "react";
import { toneProfileExport, toneProfileImport, toneProfileSave } from "../bridge";
import type { Command, CurveHandle, NodeCard } from "../state";
import {
  AXIS_MAX,
  AXIS_MIN,
  MAX_POINTS,
  WHITE_STOPS,
  curveBroken,
  curveOf,
  profileChoices,
  profileMenuValue,
  profilePick,
  reloadToneProfiles,
  toneCurveAt,
  toneCurveJson,
  toneCurvePath,
  standardSeed,
  toneTangents,
  useToneProfiles,
  useToneProfilesError,
  type ToneCurveDoc,
} from "../toneprofile";
import { vtToDisplay } from "../viewtransform";
import { modLabel } from "../platform";
import { InterpCycle } from "./interpglyph";
import { CURVE_POINT_CURSOR, CURVE_TANGENT_CURSOR } from "./cursors";
import { monotoneTangents } from "../curvesampler";
import { ResetIcon } from "./panelicons";
import { SourceMenuRow } from "./sourcemenus";
import { CURVE_KEYS_HINT, useCurvePointKeys } from "./curvekeys";

type D = React.Dispatch<Command>;

export function ProfileMenuRow({ node, dispatch, testid }: { node: NodeCard; dispatch: D; testid: string }) {
  const saved = useToneProfiles();
  const listError = useToneProfilesError();
  const choices = profileChoices(saved);
  return (
    <>
      <SourceMenuRow
        label="Profile"
        name="Tone profile"
        value={profileMenuValue(node, saved)}
        choices={choices}
        testid={testid}
        onChange={(id) => {
          const cmd = profilePick(node, id, saved);
          if (cmd) dispatch(cmd);
        }}
      />
      {listError && (
        <div data-testid={`${testid}-list-error`} style={{ fontSize: 11, color: "var(--text-ghost)", lineHeight: 1.5, margin: "2px 0 4px" }}>
          The saved tone profiles could not be read: {listError}
        </div>
      )}
    </>
  );
}

const H = 150;
const PAD = { l: 22, r: 8, t: 8, b: 16 };
const round4 = (v: number) => Math.round(v * 1e4) / 1e4;
const say = (dispatch: D, text: string) => dispatch({ type: "set_notice", text });
/** The panels' chip, at the panel's 11 px. */
const CHIP: React.CSSProperties = { fontSize: 11, padding: "2px 10px" };
/** How near a press has to land to take a point, as in Curves: the
 * drawn dots are far smaller than anyone can click, so a near miss
 * added a stray point beside the one meant (2026-10-29: "Impossible to
 * edit, isn't it supposed to behave like the curve editor?"). */
const GRAB_PX = 11;
/** The least room between neighbors, in stops: closer, two points read
 * as one and the curve between them as a cliff. */
const MIN_GAP = 0.25;
/** Curves' remove chord: CTRL, or CMD where macOS keeps CTRL-click for
 * the context menu. */
const removeClick = (e: { ctrlKey: boolean; metaKey: boolean }) => e.ctrlKey || e.metaKey;

export function ToneCurveBlock({ node, dispatch, width = 260 }: { node: NodeCard; dispatch: D; width?: number }) {
  const broken = curveBroken(node);
  const curve = curveOf(node);
  const [name, setName] = useState<string | null>(null);
  const shownName = name ?? (curve.name || "Custom");
  const write = (c: ToneCurveDoc) => dispatch({ type: "set_tone_curve", id: node.id, curve: toneCurveJson(c) });

  const save = async () => {
    try {
      await toneProfileSave(toneCurveJson(curve), shownName);
      // The node takes the saved name too, so the menu finds it.
      write({ ...curve, name: shownName.trim() });
      await reloadToneProfiles();
      say(dispatch, `Saved the tone profile ${shownName.trim()}`);
      setName(null);
    } catch (e) {
      say(dispatch, `The tone profile was not saved: ${String(e)}`);
    }
  };
  const importFile = async () => {
    try {
      const got = await toneProfileImport();
      if (!got) return;
      dispatch({ type: "set_tone_curve", id: node.id, curve: got.curve });
      setName(null);
      if (got.saved) await reloadToneProfiles();
      say(dispatch, got.saved ? `Imported the tone profile ${got.name}` : `Read the curve from ${got.name}; Save keeps it as a profile`);
    } catch (e) {
      say(dispatch, `The curve was not imported: ${String(e)}`);
    }
  };
  const exportFile = async () => {
    try {
      const dest = await toneProfileExport(toneCurveJson(curve), shownName);
      if (dest) say(dispatch, `Exported ${shownName} to ${dest}`);
    } catch (e) {
      say(dispatch, `The tone profile was not exported: ${String(e)}`);
    }
  };

  // A curve the engine refuses is shown as broken, not drawn as the seed,
  // and stays in the document until Reset or Import replaces it.
  if (broken) {
    return (
      <div data-testid="tone-curve-block" style={{ display: "flex", flexDirection: "column", gap: 6, margin: "2px 0 4px" }}>
        <div data-testid="tone-curve-broken" role="alert" style={{ fontSize: 11, color: "var(--text-ghost)", lineHeight: 1.5 }}>
          This document's custom curve cannot be read, and the render reports it. Reset starts a new curve from Standard;
          Import reads one from a file.
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <button
            className="chip"
            style={CHIP}
            data-testid="tone-curve-reset"
            data-hint="Replace the unreadable curve with one that starts on the Standard curve"
            onClick={() => dispatch({ type: "set_tone_curve", id: node.id, curve: toneCurveJson(standardSeed()) })}
          >
            Reset
          </button>
          <button className="chip" style={CHIP} data-testid="tone-curve-import" data-hint="Replace the unreadable curve with one read from a file" onClick={() => void importFile()}>
            Import…
          </button>
        </div>
      </div>
    );
  }

  return (
    <div data-testid="tone-curve-block" style={{ display: "flex", flexDirection: "column", gap: 6, margin: "2px 0 4px" }}>
      <ToneCurveEditor curve={curve} width={width} nodeId={node.id} dispatch={dispatch} onChange={write} />
      <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
        <div className="kicker" style={{ width: 78, flex: "none" }}>
          Shape
        </div>
        {/* The Curves editor's one button, cycling the faces this curve
            has (2026-10-29: "Why is tone profile curve not using the
            same smooth/linear buttons used on the curve editors?"). */}
        <InterpCycle
          mode={curve.interp}
          testid="tone-curve-interp"
          onChange={(m) =>
            // Into Tangent, every point starts on the smooth curve's own
            // slope and automatic, so the curve does not move until a
            // handle does (Curves' entry into the mode).
            write(
              m === "tangent"
                ? { ...curve, interp: m, tangents: toneTangents(curve), handles: curve.handles?.length === curve.points.length ? curve.handles : curve.points.map(() => null) }
                : { ...curve, interp: m },
            )
          }
        />
        {/* Back to the curve Custom starts on, the name kept (2026-10-29:
            "Also need a reset on the curve"). One undo step. */}
        <button
          className="chip"
          data-testid="tone-curve-reset"
          aria-label="Reset the curve"
          data-hint="Reset the curve: back to the Standard curve Custom starts on; the name is kept"
          style={{ padding: "2px 6px", display: "inline-flex", alignItems: "center" }}
          onClick={() => write({ ...standardSeed(), name: curve.name })}
        >
          <ResetIcon />
        </button>
      </div>
      <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
        <input
          className="field"
          data-testid="tone-curve-name"
          aria-label="Profile name"
          value={shownName}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") void save();
          }}
          style={{ flex: 1, minWidth: 0 }}
        />
        <button className="chip" style={CHIP} data-testid="tone-curve-save" disabled={!shownName.trim()} data-hint="Save this curve as a tone profile in the profiles folder; it then lists in the Profile menu" onClick={() => void save()}>
          Save
        </button>
      </div>
      <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
        <button
          className="chip"
          style={CHIP}
          data-testid="tone-curve-import"
          data-hint="Read a curve from a tone profile file, a 1D .cube LUT, a two-column text file (stops, display), or a DNG or camera profile's tone curve"
          onClick={() => void importFile()}
        >
          Import…
        </button>
        <button className="chip" style={CHIP} data-testid="tone-curve-export" data-hint="Write this curve to a .heelerprofile file to share" onClick={() => void exportFile()}>
          Export…
        </button>
      </div>
      <div style={{ fontSize: 11, color: "var(--text-ghost)", lineHeight: 1.5 }}>
        Scene light in stops around middle gray, left to right, against the display value. Drag a point; click to add one;
        {` ${modLabel("ctrl")}`}-click one to remove it.
        {curve.interp === "tangent" &&
          ` In Tangent, drag a point's handles to steer and stretch its slope; ${modLabel("alt")}-click a handle to break the pair; ${modLabel("ctrl")}-click a handle or double-click its point to make it automatic again.`}
        {` ${CURVE_KEYS_HINT}.`}
        {" "}The curve is saved in the document, so it renders the same without the profile file.
        Toe and Highlight roll stand down: the curve is its own.
      </div>
    </div>
  );
}

function ToneCurveEditor({
  curve,
  width,
  nodeId,
  dispatch,
  onChange,
}: {
  curve: ToneCurveDoc;
  width: number;
  nodeId: string;
  dispatch: D;
  onChange: (c: ToneCurveDoc) => void;
}) {
  const svg = useRef<SVGSVGElement>(null);
  const drag = useRef<number | null>(null);
  const tanDrag = useRef<{ i: number; side: "l" | "r" } | null>(null);
  const pts = curve.points;
  const tangentMode = curve.interp === "tangent";
  const slopes = tangentMode ? toneTangents(curve) : [];
  const handles = tangentMode && curve.handles?.length === pts.length ? curve.handles : pts.map(() => null);
  /** The curve with its points replaced, tangent mode's lists kept in
   * step: `keep` maps each new point to the old one it was, or -1 for a
   * new point, which gets its chord's slope and is automatic. */
  const withPoints = (next: [number, number][], keep: number[]): ToneCurveDoc => {
    if (!tangentMode) return { ...curve, points: next };
    const fresh = monotoneTangents(next);
    return {
      ...curve,
      points: next,
      tangents: keep.map((k, i) => (k >= 0 ? slopes[k] : fresh[i])),
      handles: keep.map((k) => (k >= 0 ? handles[k] : null)),
    };
  };
  /** A point's handles back to automatic: no vectors, the monotone slope. */
  const automatic = (i: number) => {
    const t = [...slopes];
    t[i] = monotoneTangents(pts)[i] ?? 0;
    const h = [...handles];
    h[i] = null;
    dispatch({ type: "begin_gesture", key: `${nodeId}.tone_curve` });
    onChange({ ...curve, tangents: t, handles: h });
    dispatch({ type: "end_gesture" });
  };
  const lo = Math.min(AXIS_MIN, Math.floor(pts[0][0]));
  const hi = Math.max(AXIS_MAX, Math.ceil(pts[pts.length - 1][0]));
  const plotW = width - PAD.l - PAD.r;
  const plotH = H - PAD.t - PAD.b;
  const xPx = (x: number) => PAD.l + ((x - lo) / (hi - lo)) * plotW;
  const yPx = (y: number) => PAD.t + (1 - y) * plotH;
  /** The plot as drawn on the page: its box, and how many page pixels
   * one of its own units takes. The panel's zoom draws it larger than
   * its own units, and pointer positions read unscaled took a press
   * over one point for another and dragged it to the wrong height
   * (2026-10-29: "I clicked the dot over -4 but the dot 3 to the right
   * snapped to the bottom"), the scaling Curves' editor already does. */
  const drawn = () => {
    const r = svg.current!.getBoundingClientRect();
    return { r, sx: (r.width || width) / width, sy: (r.height || H) / H };
  };
  const at = (e: { clientX: number; clientY: number }): [number, number] => {
    const { r, sx, sy } = drawn();
    const x = lo + (((e.clientX - r.left) / sx - PAD.l) / plotW) * (hi - lo);
    const y = 1 - ((e.clientY - r.top) / sy - PAD.t) / plotH;
    return [Math.min(hi, Math.max(lo, x)), Math.min(1, Math.max(0, y))];
  };
  const moved = (i: number, [x, y]: [number, number]): ToneCurveDoc => {
    // A point stays between its neighbors, so the order never changes
    // under the pointer.
    const left = i > 0 ? pts[i - 1][0] + MIN_GAP : lo;
    const right = i < pts.length - 1 ? pts[i + 1][0] - MIN_GAP : hi;
    // Neighbors closer than two gaps (a curve saved before the gap grew,
    // or imported) leave no room: the point keeps its stop and moves up
    // and down only, rather than snapping onto or past a neighbor.
    const nx = left <= right ? Math.min(right, Math.max(left, x)) : pts[i][0];
    const next = pts.map((p, k): [number, number] => (k === i ? [round4(nx), round4(y)] : p));
    return { ...curve, points: next };
  };
  /** The curve without an inner point; the ends hold its reach. */
  const removeAt = (i: number) => {
    if (i <= 0 || i >= pts.length - 1) return;
    const keep = pts.map((_, k) => k).filter((k) => k !== i);
    onChange(withPoints(keep.map((k) => pts[k]), keep));
  };
  /** One more point, in stop order, and where in the curve it sits; null
   * where one more would be a curve the engine refuses. */
  const added = (point: [number, number]): { curve: ToneCurveDoc; at: number } | null => {
    if (pts.length >= MAX_POINTS) {
      say(dispatch, `A tone curve may have at most ${MAX_POINTS} points; remove one to add another`);
      return null;
    }
    const keep = [...pts.map((_, k) => k), -1].sort((a, b) => (a < 0 ? point : pts[a])[0] - (b < 0 ? point : pts[b])[0]);
    return { curve: withPoints(keep.map((k) => (k < 0 ? point : pts[k])), keep), at: keep.indexOf(-1) };
  };

  // The keys of a focused point (curvekeys.ts): a tenth of a stop and a
  // hundredth of the display range a step.
  const keys = useCurvePointKeys({
    begin: () => dispatch({ type: "begin_gesture", key: `${nodeId}.tone_curve` }),
    end: () => dispatch({ type: "end_gesture" }),
    move: (i, dx, dy) => {
      const p = pts[i];
      if (!p) return;
      const next = moved(i, [Math.min(hi, Math.max(lo, p[0] + dx * 0.1)), Math.min(1, Math.max(0, p[1] + dy * 0.01))]);
      // A press against a neighbor or an edge moves nothing, and writes
      // nothing.
      if (next.points[i][0] === p[0] && next.points[i][1] === p[1]) return;
      onChange(next);
    },
    add: (i) => {
      // Halfway to the next point, on the curve as drawn; from the last
      // point, halfway back to the one before it. Points keep their
      // quarter stop apart, so a gap under two of those has no room.
      const from = Math.min(i, pts.length - 2);
      const [a, b] = [pts[from], pts[from + 1]];
      if (!a || !b || b[0] - a[0] < 2 * MIN_GAP) return null;
      const x = (a[0] + b[0]) / 2;
      const made = added([round4(x), round4(Math.min(1, Math.max(0, toneCurveAt(curve, x))))]);
      if (!made) return null;
      onChange(made.curve);
      return made.at;
    },
    remove: removeAt,
  });

  const line = (from: number, to: number, f: (x: number) => number, n = 64) =>
    Array.from({ length: n + 1 }, (_, k) => {
      const x = from + ((to - from) * k) / n;
      return `${k ? "L" : "M"}${xPx(x).toFixed(1)},${yPx(f(x)).toFixed(1)}`;
    }).join(" ");
  const body = toneCurvePath(curve)
    .map(([x, y], k) => `${k ? "L" : "M"}${xPx(x).toFixed(1)},${yPx(Math.min(1, Math.max(0, y))).toFixed(1)}`)
    .join(" ");
  const first = pts[0];
  const last = pts[pts.length - 1];
  const linear = (x: number) => Math.min(1, vtToDisplay(0.18 * 2 ** x));
  const ticks = [];
  for (let x = Math.ceil(lo / 2) * 2; x <= hi; x += 2) ticks.push(x);
  /** The point within GRAB_PX of the press, the nearest, and only where
   * the press is nearer it than halfway to the next one, so the gap
   * between close points still takes a new point (Curves' rule). */
  const nearest = (clientX: number, clientY: number): number | null => {
    const { r, sx, sy } = drawn();
    const px = (i: number) => [r.left + xPx(pts[i][0]) * sx, r.top + yPx(pts[i][1]) * sy];
    let best: number | null = null;
    let bestD = GRAB_PX;
    pts.forEach((_, i) => {
      const [cx, cy] = px(i);
      const d = Math.hypot(clientX - cx, clientY - cy);
      if (d <= bestD) {
        bestD = d;
        best = i;
      }
    });
    if (best !== null) {
      const [bx, by] = px(best);
      const spacing = Math.min(
        ...pts.map((_, i) => {
          if (i === best) return Infinity;
          const [cx, cy] = px(i);
          return Math.hypot(cx - bx, cy - by);
        }),
      );
      if (bestD > spacing * 0.45) return null;
    }
    return best;
  };
  const finish = () => {
    if (drag.current === null && tanDrag.current === null) return;
    drag.current = null;
    tanDrag.current = null;
    dispatch({ type: "end_gesture" });
  };
  /** A handle dragged: the vector from its point to the pointer, in
   * stops and display units, its run held to its own side so the curve
   * cannot fold back through the point; the other side mirrors it,
   * length and all, unless the pair is broken; the slope follows the
   * dragged side. Curves' tangent drag, on this axis. */
  const steered = (i: number, side: "l" | "r", e: { clientX: number; clientY: number }): ToneCurveDoc => {
    const { r, sx, sy } = drawn();
    const px = lo + (((e.clientX - r.left) / sx - PAD.l) / plotW) * (hi - lo);
    const py = 1 - ((e.clientY - r.top) / sy - PAD.t) / plotH;
    const [x0, y0] = pts[i];
    let dx = px - x0;
    const dy = py - y0;
    dx = side === "r" ? Math.max(0.05, dx) : Math.min(-0.05, dx);
    const v: [number, number] = [round4(dx), round4(dy)];
    const cur: CurveHandle = { ...(handles[i] ?? {}) };
    cur[side] = v;
    if (!cur.broken) cur[side === "r" ? "l" : "r"] = [round4(-dx), round4(-dy)];
    const h = [...handles];
    h[i] = cur;
    const t = [...slopes];
    t[i] = round4(Math.min(20, Math.max(-20, dy / dx)));
    return { ...curve, tangents: t, handles: h };
  };

  return (
    <svg
      ref={svg}
      data-testid="tone-curve-editor"
      role="group"
      aria-label="Custom tone curve"
      width={width}
      height={H}
      style={{ background: "var(--bg-app)", borderRadius: "var(--radius-btn)", touchAction: "none", cursor: "crosshair" }}
      onContextMenu={(e) => e.preventDefault()}
      // As Curves' plot: the press's own default is held back (selection,
      // native drags), and the point pressed or added is given the keys
      // by hand.
      onMouseDown={(e) => e.preventDefault()}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        const hit = nearest(e.clientX, e.clientY);
        if (hit !== null) {
          // Curves' grammar: the chord removes an inner point (the ends
          // hold the curve's reach), a plain press drags it.
          if (removeClick(e)) {
            removeAt(hit);
            return;
          }
          drag.current = hit;
          // The point in hand takes the keyboard, as in Curves.
          keys.focus(hit);
          dispatch({ type: "begin_gesture", key: `${nodeId}.tone_curve` });
          svg.current?.setPointerCapture(e.pointerId);
          return;
        }
        // A remove-click that misses every point adds nothing.
        if (removeClick(e)) return;
        // A click off the points adds one there and drags it.
        const [x, y] = at(e);
        if (pts.some(([px]) => Math.abs(px - x) < MIN_GAP)) return;
        const made = added([round4(x), round4(y)]);
        if (!made) return;
        drag.current = made.at;
        keys.focus(made.at);
        dispatch({ type: "begin_gesture", key: `${nodeId}.tone_curve` });
        svg.current?.setPointerCapture(e.pointerId);
        onChange(made.curve);
      }}
      onPointerMove={(e) => {
        const t = tanDrag.current;
        if (t) {
          onChange(steered(t.i, t.side, e));
          return;
        }
        if (drag.current === null) return;
        onChange(moved(drag.current, at(e)));
      }}
      onPointerUp={finish}
      onPointerCancel={finish}
      onLostPointerCapture={finish}
    >
      {ticks.map((x) => (
        <g key={x}>
          <line x1={xPx(x)} x2={xPx(x)} y1={PAD.t} y2={PAD.t + plotH} stroke={x === 0 ? "#2c353a" : "#232120"} />
          <text x={xPx(x)} y={H - 4} fill="#4c5357" fontSize={9.2} textAnchor="middle" fontFamily="ui-monospace, monospace">
            {`${x > 0 ? "+" : ""}${x}`}
          </text>
        </g>
      ))}
      {[0.25, 0.5, 0.75].map((y) => (
        <line key={y} x1={PAD.l} x2={PAD.l + plotW} y1={yPx(y)} y2={yPx(y)} stroke="#232120" />
      ))}
      {/* Scene white, where the linear rendering clips. */}
      <line x1={xPx(WHITE_STOPS)} x2={xPx(WHITE_STOPS)} y1={PAD.t} y2={PAD.t + plotH} stroke="#4c5357" strokeDasharray="2 3" />
      {/* Linear, for reference: the profile at amount 0. */}
      <path d={line(lo, hi, linear)} stroke="var(--text-ghost)" strokeWidth={1} fill="none" opacity={0.5} />
      {/* Past the ends the end's value holds. */}
      <path d={`M${xPx(lo)},${yPx(first[1])} L${xPx(first[0])},${yPx(first[1])}`} stroke="var(--accent)" strokeDasharray="3 3" fill="none" />
      <path d={`M${xPx(last[0])},${yPx(last[1])} L${xPx(hi)},${yPx(last[1])}`} stroke="var(--accent)" strokeDasharray="3 3" fill="none" />
      <path data-testid="tone-curve-path" d={body} stroke="var(--accent)" strokeWidth={1.5} fill="none" />
      {/* Tangent mode's handles, under the points so the point stays the
          easier grab where they meet: Curves' sticks, an automatic side
          along the slope, a manual one at its true reach. An automatic
          stick is Curves' 24 px only where there is room: never past
          four tenths of the way to its neighbor, or on a curve with its
          points close together (the Standard seed's are 20 px apart) one
          point's handle lay on the next point and a press took the wrong
          one. */}
      {tangentMode &&
        pts.map(([x, y], i) => {
          const [cx, cy] = [xPx(x), yPx(y)];
          const ux0 = plotW / (hi - lo);
          const uy0 = -(slopes[i] ?? 0) * plotH;
          const len = Math.hypot(ux0, uy0) || 1;
          const h = handles[i];
          const room = (k: number) => (pts[k] ? Math.hypot(xPx(pts[k][0]) - cx, yPx(pts[k][1]) - cy) * 0.4 : 24);
          const end = (side: "l" | "r"): [number, number] => {
            const v = h?.[side];
            if (v) return [xPx(x + v[0]), yPx(y + v[1])];
            const reach = Math.min(24, room(side === "l" ? i - 1 : i + 1));
            const [ux, uy] = [(ux0 / len) * reach, (uy0 / len) * reach];
            return side === "l" ? [cx - ux, cy - uy] : [cx + ux, cy + uy];
          };
          return (
            <g key={`tan-${i}`} data-testid={`tone-curve-tangent-${i}`}>
              {(["l", "r"] as const).map((side) => {
                const [hx, hy] = end(side);
                return (
                  <g key={side}>
                    <line x1={cx} y1={cy} x2={hx} y2={hy} stroke="var(--accent)" strokeWidth={1} opacity={0.55} />
                    <rect
                      x={hx - 3.2}
                      y={hy - 3.2}
                      width={6.4}
                      height={6.4}
                      fill={h?.broken ? "#a08048" : "#78838a"}
                      stroke="#131211"
                      strokeWidth={0.75}
                      style={{ cursor: CURVE_TANGENT_CURSOR }}
                      data-testid={`tone-curve-tangent-${i}-${side}`}
                      onPointerDown={(e) => {
                        if (e.button !== 0) return;
                        e.preventDefault();
                        e.stopPropagation();
                        if (e.ctrlKey) {
                          automatic(i);
                          return;
                        }
                        dispatch({ type: "begin_gesture", key: `${nodeId}.tone_curve` });
                        if (e.altKey || e.metaKey) {
                          // Broken, and kept broken between gestures;
                          // CTRL-click is the way back.
                          const nh = [...handles];
                          nh[i] = { ...(nh[i] ?? {}), broken: true };
                          onChange({ ...curve, tangents: slopes, handles: nh });
                        }
                        tanDrag.current = { i, side };
                        svg.current?.setPointerCapture(e.pointerId);
                      }}
                    />
                  </g>
                );
              })}
            </g>
          );
        })}
      {/* The ring of the point the keyboard has, a shape of its own so
          it does not rest on color alone. */}
      {keys.focused !== null && pts[keys.focused] && (
        <circle
          data-testid="tone-curve-focus-ring"
          cx={xPx(pts[keys.focused][0])}
          cy={yPx(pts[keys.focused][1])}
          r={8}
          fill="none"
          stroke="var(--text-hi)"
          strokeWidth={1.5}
          pointerEvents="none"
        />
      )}
      {pts.map(([x, y], i) => (
        <circle
          key={i}
          data-testid={`tone-curve-point-${i}`}
          cx={xPx(x)}
          cy={yPx(y)}
          r={4}
          fill="#131211"
          stroke="var(--accent)"
          strokeWidth={1.5}
          style={{ cursor: CURVE_POINT_CURSOR, outline: "none" }}
          {...keys.props(i)}
          role="slider"
          aria-roledescription="curve point"
          aria-label={`Point ${i + 1} of ${pts.length}: ${x >= 0 ? "+" : ""}${x.toFixed(2)} stops, display ${y.toFixed(3)}`}
          aria-valuemin={0}
          aria-valuemax={1}
          aria-valuenow={Number(y.toFixed(3))}
          aria-valuetext={`display ${y.toFixed(3)}`}
          onDoubleClick={(e) => {
            // Curves' way back: a point's handles to automatic.
            e.preventDefault();
            if (tangentMode) automatic(i);
          }}
        >
          <title>{`${x >= 0 ? "+" : ""}${x.toFixed(2)} stops: ${toneCurveAt(curve, x).toFixed(3)}`}</title>
        </circle>
      ))}
    </svg>
  );
}
