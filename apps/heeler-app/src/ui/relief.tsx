// The Relief scope: the frame laid flat and every pixel raised by one
// measure of it, turned about with the pointer.
//
// It reads the same frame the other scopes read, the one going to the
// display, so an edit reshapes it when its render lands. Each pixel's
// place on the scale is worked out here and handed to the graphics card
// as a texture; how tall the scale stands and the part of it stretched
// are numbers handed to the card, which cost nothing to change.
//
// A prototype: the controls and the camera are here to be tried in the
// panel and in the window before the scope's place is settled.

import React, { useEffect, useImperativeHandle, useMemo, useRef, useState } from "react";
import type { ViewSpace } from "../state";
import {
  RELIEF_FOV,
  RELIEF_MEASURES,
  RELIEF_STYLES,
  RELIEF_WIDTH,
  homeOrbit,
  orbitMatrix,
  orbitPan,
  orbitRay,
  orbitTurn,
  orbitZoom,
  reliefAtFrame,
  reliefDepth,
  reliefField,
  reliefGrid,
  reliefHit,
  reliefInRange,
  reliefInStops,
  reliefProject,
  reliefTickText,
  reliefRangeKind,
  reliefRangeMove,
  reliefRangeText,
  reliefLift,
  reliefMarkAfter,
  reliefReadout,
  reliefScaleLines,
  reliefScaleText,
  reliefSmoothField,
  viewOrbit,
  type Orbit,
  type ReliefField,
  type ReliefFrame,
  type ReliefMeasure,
  type ReliefRangeKind,
  type ReliefShape,
  type Vec3,
} from "../relief";
import { DETAILS, DETAIL_GLYPHS, RELIEF_DEFAULTS, RELIEF_LOOKS, STYLE_HINTS, detailHint, nextOf, type ReliefLook, RELIEF_MIN_SPAN, reliefShape, type Relief, type ReliefGlyph, type ReliefHandle, type ReliefSettings } from "./reliefparts";
import { pxBox } from "./hooks";
import { MenuField } from "./menufield";
import { ReliefIcon } from "./relieficons";
import { TrackSlider } from "./track";
import { modLabel } from "../platform";

/** What a slider's hint says about putting it back. */
const resetHint = (hint: string, percent: number) => `${hint}; ${modLabel("alt")}-click sets it back to ${percent}`;

/** A slider that goes back to where it started on a click with Option
 * (Alt) held. The click is taken before the track hears it, so it does
 * not also move the handle to the pointer. */
function Resettable({ onReset, disabled = false, children }: { onReset: () => void; disabled?: boolean; children: React.ReactNode }) {
  return (
    <div
      className="strack-flex"
      style={{ flex: 1, minWidth: 0 }}
      onPointerDownCapture={(e) => {
        if (!e.altKey || e.button !== 0) return;
        e.preventDefault();
        e.stopPropagation();
        if (!disabled) onReset();
      }}
    >
      {children}
    </div>
  );
}

/** One of the scope's picture buttons: the name is the tooltip and what
 * a screen reader says, and the status line says what it does. `on` is
 * given for the ones that stay down; `off` is one that cannot be used
 * here, which still answers the pointer so its hint can say why. */
function GlyphButton({
  glyph,
  name,
  testid,
  hint,
  on,
  off = false,
  value,
  onClick,
}: {
  glyph: ReliefGlyph;
  name: string;
  testid: string;
  hint: string;
  on?: boolean;
  off?: boolean;
  /** for a button that steps through states: the one it is in */
  value?: string;
  onClick: () => void;
}) {
  return (
    <button
      className="chip"
      data-testid={testid}
      aria-label={name}
      data-tip={name}
      data-hint={hint}
      data-active={on || undefined}
      data-value={value}
      aria-pressed={on === undefined ? undefined : on}
      aria-disabled={off || undefined}
      style={{ flex: "none", padding: "3px 5px", opacity: off ? 0.45 : undefined }}
      onClick={() => !off && onClick()}
    >
      <ReliefIcon glyph={glyph} />
    </button>
  );
}

/** What the strip under a range is painted with: what the measure runs
 * across, low end to high. */
function rangePaint(shape: ReliefShape): string {
  if (shape.change) return "linear-gradient(90deg, #14181d, #777, #f4f1ea)";
  switch (shape.measure) {
    case "hue":
      return "linear-gradient(90deg, #f00, #ff0, #0f0, #0ff, #00f, #f0f, #f00)";
    case "warm":
      return "linear-gradient(90deg, #3d78c2, #7a7a7a, #e0892f)";
    case "sat":
      return "linear-gradient(90deg, #808080, #e8452c)";
    case "r":
      return "linear-gradient(90deg, #000, #f33)";
    case "g":
      return "linear-gradient(90deg, #000, #3d3)";
    case "b":
      return "linear-gradient(90deg, #000, #46f)";
    default:
      return "linear-gradient(90deg, #000, #fff)";
  }
}

const RANGE_HINT: Record<ReliefRangeKind, string> = {
  span: "The part of the scale that takes the full height, so small differences inside it show; what lies outside is held at the floor or the top",
  wrap: "The hues that take the full height, from the first handle round to the second; take the first past the second to run through red",
  mirror: "How far either side of the middle takes the full height: the middle stays where it is, and a shorter reach shows smaller differences",
};

/** The stretch, as one strip with a handle at each end of the part that
 * takes the full height. Hue is a circle, so its two handles may pass
 * each other and the part runs round through red; a measure that rests
 * at the middle has one reach, mirrored about it. */
function RangeStrip({ shape, onChange }: { shape: ReliefShape; onChange: (lo: number, hi: number) => void }) {
  const kind = reliefRangeKind(shape);
  const { lo, hi } = shape;
  const track = useRef<HTMLDivElement>(null);
  const dragging = useRef<"lo" | "hi" | null>(null);
  const move = (end: "lo" | "hi", v: number) => {
    const [a, b] = reliefRangeMove(kind, lo, hi, end, v, RELIEF_MIN_SPAN);
    if (a !== lo || b !== hi) onChange(a, b);
  };
  const reset = () => onChange(RELIEF_DEFAULTS.lo, RELIEF_DEFAULTS.hi);
  const at = (clientX: number) => {
    const r = track.current?.getBoundingClientRect();
    // The handles keep inside the strip, so the scale runs between the
    // middles of where they stand at its two ends.
    return r && r.width > 6 ? (clientX - r.left - 3) / (r.width - 6) : 0;
  };
  const hint = `${RANGE_HINT[kind]}; ${modLabel("alt")}-click sets it back to all of the scale`;
  const handle = (end: "lo" | "hi") => {
    const v = end === "lo" ? lo : hi;
    return (
      <div
        role="slider"
        tabIndex={0}
        data-testid={`relief-${end}`}
        aria-label={kind === "mirror" ? (end === "lo" ? "Relief range below the middle" : "Relief range above the middle") : end === "lo" ? "Relief range from" : "Relief range to"}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(v * 100)}
        aria-valuetext={reliefScaleText(v, shape)}
        data-hint={hint}
        onKeyDown={(e) => {
          const step = e.shiftKey ? 0.1 : 0.01;
          const dir = e.key === "ArrowRight" || e.key === "ArrowUp" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowDown" ? -1 : 0;
          const to = dir !== 0 ? v + dir * step : e.key === "Home" ? 0 : e.key === "End" ? 1 : null;
          if (to === null) return;
          e.preventDefault();
          const target = Math.round(to * 100) / 100;
          const [a, b] = reliefRangeMove(kind, lo, hi, end, target, RELIEF_MIN_SPAN);
          if (a !== lo || b !== hi) {
            onChange(a, b);
            return;
          }
          // In wrap mode, stepping by 0.01 toward the other handle hits the
          // RELIEF_MIN_SPAN (0.02) dead zone; hop cleanly past it so keyboard
          // users can cross the other handle and wrap around red.
          if (kind === "wrap" && dir !== 0) {
            const other = end === "lo" ? hi : lo;
            const raw = other + dir * step;
            const hopped = Math.round((((raw % 1) + 1) % 1) * 100) / 100;
            const [ha, hb] = reliefRangeMove(kind, lo, hi, end, hopped, RELIEF_MIN_SPAN);
            if (ha !== lo || hb !== hi) onChange(ha, hb);
          }
        }}
        style={{
          position: "absolute",
          top: -2,
          bottom: -2,
          left: `calc(${v} * (100% - 6px))`,
          width: 6,
          borderRadius: 2,
          background: "var(--text)",
          border: "1px solid rgba(0,0,0,.7)",
          boxSizing: "border-box",
          cursor: "ew-resize",
        }}
      />
    );
  };
  const dim = (from: number, to: number) => <div style={{ position: "absolute", top: 0, bottom: 0, left: `${from * 100}%`, width: `${Math.max(0, to - from) * 100}%`, background: "rgba(12,11,10,.72)" }} />;
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
      <span style={label}>Range</span>
      <div style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", gap: 3 }}>
        <div
          ref={track}
          data-testid="relief-range"
          data-kind={kind}
          data-hint={hint}
          style={{ position: "relative", height: 12, borderRadius: 2, background: rangePaint(shape), touchAction: "none", cursor: "pointer" }}
          onPointerDown={(e) => {
            if (e.button !== 0) return;
            e.preventDefault();
            if (e.altKey) return reset();
            const v = at(e.clientX);
            // Pick the visually nearer handle on the 0..1 strip (wrap distance
            // makes lo=0 and hi=1 equidistant everywhere on the bar); if both
            // handles coincide, pick hi when clicking to its right.
            const dl = Math.abs(v - lo);
            const dh = Math.abs(v - hi);
            const end = dl < dh || (dl === dh && v <= hi) ? "lo" : "hi";
            dragging.current = end;
            e.currentTarget.setPointerCapture?.(e.pointerId);
            (e.currentTarget.querySelector(`[data-testid="relief-${end}"]`) as HTMLElement | null)?.focus({ preventScroll: true });
            move(end, v);
          }}
          onPointerMove={(e) => dragging.current && move(dragging.current, at(e.clientX))}
          onPointerUp={() => (dragging.current = null)}
          onPointerCancel={() => (dragging.current = null)}
          onLostPointerCapture={() => (dragging.current = null)}
        >
          {lo >= hi ? (
            dim(hi, lo)
          ) : (
            <>
              {dim(0, lo)}
              {dim(hi, 1)}
            </>
          )}
          {handle("lo")}
          {handle("hi")}
        </div>
        <span className="tnum" data-testid="relief-range-readout" style={{ fontSize: 11, color: "var(--text-faint)", textAlign: "right" }}>
          {reliefRangeText(shape)}
        </span>
      </div>
    </div>
  );
}

const label: React.CSSProperties = { fontSize: 11, letterSpacing: ".06em", color: "var(--text-faint)", flex: "none", width: 50 };

/** The scope's controls: what raises a pixel and how it is drawn on one
 * row, and the rest in a fold under it, so the panel gives the plot its
 * room until more is asked for. */
export function ReliefControls({
  relief,
  fill,
  metrics,
  canChange,
}: {
  relief: Relief;
  fill: boolean;
  metrics: React.CSSProperties;
  /** whether the app can be asked for the picture before the edit */
  canChange: boolean;
}) {
  const { settings: s, set, picking, setPicking, look, setLook, handle } = relief;
  const shape = reliefShape(s);
  const stopsFit = reliefInStops(s.measure);
  const readout: React.CSSProperties = { fontSize: 11, color: "var(--text-faint)", width: 52, textAlign: "right", flex: "none" };
  const chip = { ...metrics, flex: "none" } as React.CSSProperties;
  const measure = RELIEF_MEASURES.find((m) => m.id === s.measure)!;
  const style = RELIEF_STYLES.find((m) => m.id === s.style)!;
  const detail = DETAILS.find((d) => Number(d.id) === s.detail) ?? DETAILS[1];
  const lookNow = RELIEF_LOOKS.find((v) => v.id === look)!;
  const goTo = (id: ReliefLook) => {
    setLook(id);
    if (id === "perspective") handle.current?.home();
    else handle.current?.view(id);
  };
  return (
    <div data-testid="relief-controls" style={{ display: "flex", flexDirection: "column", gap: 5, padding: fill ? "0 10px 6px" : "0 0 6px" }}>
      {/* Stretched, so the menu and the fold's button stand as tall as the
          picture buttons between them. */}
      <div style={{ display: "flex", alignItems: "stretch", gap: 4 }}>
        <MenuField
          testid="relief-measure"
          label="Height from"
          hint={`Each pixel rises by ${measure.blurb}`}
          value={s.measure}
          options={RELIEF_MEASURES.map((m) => ({ id: m.id, label: m.label }))}
          onChange={(id) => set({ measure: id as ReliefMeasure })}
          minWidth={86}
          size="regular"
        />
        <GlyphButton
          glyph={s.style}
          name={`Draw as ${style.label}`}
          testid="relief-style"
          value={s.style}
          hint={`${STYLE_HINTS[s.style]}; click for ${nextOf(RELIEF_STYLES, s.style).label}`}
          onClick={() => set({ style: nextOf(RELIEF_STYLES, s.style).id })}
        />
        <GlyphButton
          glyph={DETAIL_GLYPHS[detail.id]}
          name={`${detail.label} Detail`}
          testid="relief-detail"
          value={detail.id}
          hint={`${detailHint(detail.id)}; click for ${nextOf(DETAILS, detail.id).label}`}
          onClick={() => set({ detail: Number(nextOf(DETAILS, detail.id).id) })}
        />
        <div style={{ flex: 1 }} />
        <button
          className="chip"
          data-testid="relief-more"
          data-active={s.open || undefined}
          aria-expanded={s.open}
          data-hint="Height, shading, color, detail and the point the view turns around"
          style={{ ...chip, display: "inline-flex", alignItems: "center" }}
          onClick={() => set({ open: !s.open })}
        >
          {s.open ? "Less" : "More"}
        </button>
      </div>
      {s.open && (
        <div data-testid="relief-fold" style={{ display: "flex", flexDirection: "column", gap: 5 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <span style={label}>Height</span>
            <Resettable onReset={() => set({ scale: RELIEF_DEFAULTS.scale })}>
              <TrackSlider
                label="Relief height"
                lo={0}
                hi={120}
                step={1}
                testid="relief-scale"
                hint={resetHint("How tall the full scale stands; at 0 the photograph lies flat", RELIEF_DEFAULTS.scale * 100)}
                value={Math.round(s.scale * 100)}
                onChange={(v) => set({ scale: v / 100 })}
              />
            </Resettable>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <span style={label}>Shading</span>
            <Resettable onReset={() => set({ shade: RELIEF_DEFAULTS.shade })}>
              <TrackSlider
                label="Relief shading"
                lo={0}
                hi={100}
                step={1}
                testid="relief-shade"
                hint={resetHint("How much the slopes are lit from one side, which shows the shape and darkens the colors; 0 leaves the colors as they are", RELIEF_DEFAULTS.shade * 100)}
                value={Math.round(s.shade * 100)}
                onChange={(v) => set({ shade: v / 100 })}
              />
            </Resettable>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <span style={label}>Smooth</span>
            <Resettable onReset={() => set({ smooth: RELIEF_DEFAULTS.smooth })}>
              <TrackSlider
                label="Relief smoothing"
                lo={0}
                hi={100}
                step={1}
                testid="relief-smooth"
                hint={resetHint("Average each height with its neighbors, so noise and fine texture give way to the broad shape", 0)}
                value={Math.round(s.smooth * 100)}
                onChange={(v) => set({ smooth: v / 100 })}
              />
            </Resettable>
          </div>
          <RangeStrip shape={shape} onChange={(lo, hi) => set({ lo, hi })} />
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <button
              className="chip"
              data-testid="relief-plane"
              data-active={s.plane || undefined}
              aria-pressed={s.plane}
              data-hint="Stand a see-through plane at one level of the scale: what rises through it is above that level, and what shows under it is below"
              style={{ ...chip, width: 50, padding: "2px 0", textAlign: "center" }}
              onClick={() => set(s.plane ? { plane: false, band: false } : { plane: true })}
            >
              Plane
            </button>
            <Resettable disabled={!s.plane && !s.band} onReset={() => set({ level: RELIEF_DEFAULTS.level })}>
              <TrackSlider
                label="Plane level"
                lo={0}
                hi={100}
                step={1}
                disabled={!s.plane && !s.band}
                testid="relief-level"
                hint={resetHint("The level the plane stands at, as a share of the full scale", RELIEF_DEFAULTS.level * 100)}
                value={Math.round(s.level * 100)}
                onChange={(v) => set({ level: v / 100 })}
              />
            </Resettable>
            <span className="tnum" data-testid="relief-level-readout" style={readout}>
              {reliefScaleText(s.level, shape)}
            </span>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <button
              className="chip"
              data-testid="relief-band"
              data-active={s.band || undefined}
              aria-pressed={s.band}
              data-hint="Stand a second plane: only what lies between the two keeps its color, and the rest goes gray"
              style={{ ...chip, width: 50, padding: "2px 0", textAlign: "center" }}
              onClick={() => set(s.band ? { band: false } : { band: true, plane: true })}
            >
              Band
            </button>
            <Resettable disabled={!s.band} onReset={() => set({ level2: RELIEF_DEFAULTS.level2 })}>
              <TrackSlider
                label="Second plane level"
                lo={0}
                hi={100}
                step={1}
                disabled={!s.band}
                testid="relief-level2"
                hint={resetHint("The level the second plane stands at; the band runs between it and the first plane", RELIEF_DEFAULTS.level2 * 100)}
                value={Math.round(s.level2 * 100)}
                onChange={(v) => set({ level2: v / 100 })}
              />
            </Resettable>
            <span className="tnum" data-testid="relief-level2-readout" style={readout}>
              {reliefScaleText(s.level2, shape)}
            </span>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
            <GlyphButton glyph="ramp" name="Ramp" testid="relief-ramp" on={s.ramp} hint="Color by height, dark low and bright high, instead of the photograph's own colors" onClick={() => set({ ramp: !s.ramp })} />
            <GlyphButton glyph="clip" name="Clip" testid="relief-clip" on={s.clip} hint="Mark pixels at pure white in red and pixels at pure black in blue" onClick={() => set({ clip: !s.clip })} />
            <GlyphButton
              glyph="contours"
              name="Lines"
              testid="relief-contours"
              on={s.contours}
              hint="Draw a line on the relief at each step of the scale: every tenth of it, or every stop with Stops on"
              onClick={() => set({ contours: !s.contours })}
            />
            <GlyphButton
              glyph="stops"
              name="Stops"
              testid="relief-stops"
              on={s.stops && stopsFit}
              off={!stopsFit}
              hint={
                stopsFit
                  ? "Run the scale in stops around middle gray and not in levels: each stop takes the same height, which opens up the shadows"
                  : `Stops count light, and ${measure.label} is not a level of light`
              }
              onClick={() => set({ stops: !s.stops })}
            />
            <GlyphButton
              glyph="change"
              name="Change"
              testid="relief-change"
              on={s.change}
              off={!canChange}
              hint={
                canChange
                  ? "Raise each pixel by how far the edit moved it from the original: the middle of the scale is no change, above it lifted, below it lowered"
                  : "Change needs the photograph open in the main window"
              }
              onClick={() => set({ change: !s.change })}
            />
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
            <GlyphButton
              glyph={look}
              name={`View: ${lookNow.label}`}
              testid="relief-view"
              value={look}
              hint={`${lookNow.hint}; click for ${nextOf(RELIEF_LOOKS, look).label}`}
              onClick={() => goTo(nextOf(RELIEF_LOOKS, look).id)}
            />
            <GlyphButton
              glyph="pick"
              name="Pick Center"
              testid="relief-pick"
              on={picking}
              hint="Click a point on the relief to turn the view around it; a double-click on the relief does the same at any time"
              onClick={() => setPicking(!picking)}
            />
            <GlyphButton glyph="origin" name="Center 0, 0, 0" testid="relief-origin" hint="Turn the view around the middle of the photograph, on the floor, again" onClick={() => handle.current?.origin()} />
            <GlyphButton
              glyph={s.center ? "center" : "center-off"}
              name={s.center ? "Hide Center" : "Show Center"}
              testid="relief-center"
              on={s.center}
              hint="Show or hide the mark at the point the view turns around"
              onClick={() => set({ center: !s.center })}
            />
            <GlyphButton glyph="home" name="Reset View" testid="relief-home" hint="Back to the opening view, turning around the middle of the photograph" onClick={() => goTo("perspective")} />
          </div>
        </div>
      )}
    </div>
  );
}

const VERT = `#version 300 es
precision highp float;
in vec2 aUv;
uniform sampler2D uHeight;
uniform mat4 uMvp;
uniform float uScale;
uniform float uDepth;
uniform float uPoint;
uniform float uLo;
uniform float uHi;
out vec2 vUv;
out float vAxis;
out float vLift;
out vec3 vPos;
void main() {
  // Each pixel's place on the scale, worked out by the page; under zero
  // is a pixel that is not part of the picture, which stays on the floor.
  float a = texture(uHeight, aUv).r;
  // A range that starts past its end runs round the seam of the scale.
  // Shift vAxis into the same continuous wrapped coordinate starting at uLo
  // so Band dimming and contour lines stay continuous across the 0°/360° seam.
  float span = uHi - uLo;
  float d = a - uLo;
  float axisOut = a;
  if (span <= 0.0) {
    span += 1.0;
    if (d < 0.0) d += 1.0;
    axisOut = d;
    // What the range leaves out is held at the end it lies nearer to.
    if (d > span) d = d - span < (1.0 - span) * 0.5 ? span : 0.0;
  }
  vAxis = a < 0.0 ? a : axisOut;
  vLift = a < 0.0 ? 0.0 : clamp(d / max(0.0001, span), 0.0, 1.0);
  vec3 p = vec3((aUv.x - 0.5) * ${RELIEF_WIDTH.toFixed(1)}, vLift * uScale, (aUv.y - 0.5) * uDepth);
  vPos = p;
  vUv = aUv;
  gl_Position = uMvp * vec4(p, 1.0);
  gl_PointSize = max(1.0, uPoint / max(0.05, gl_Position.w));
}`;

const FRAG = `#version 300 es
precision highp float;
in vec2 vUv;
in float vAxis;
in float vLift;
in vec3 vPos;
uniform sampler2D uTex;
uniform float uRamp;
uniform float uDiverge;
uniform float uShade;
uniform float uClip;
uniform float uSolid;
uniform float uBand;
uniform vec2 uBandAt;
uniform float uStep;
uniform float uStepFrom;
uniform float uPoints;
out vec4 color;
vec3 ramp(float t) {
  vec3 a = vec3(0.07, 0.09, 0.22), b = vec3(0.16, 0.36, 0.62), c = vec3(0.20, 0.66, 0.60);
  vec3 d = vec3(0.93, 0.74, 0.30), e = vec3(1.0, 0.96, 0.88);
  if (t < 0.25) return mix(a, b, t * 4.0);
  if (t < 0.5) return mix(b, c, (t - 0.25) * 4.0);
  if (t < 0.75) return mix(c, d, (t - 0.5) * 4.0);
  return mix(d, e, (t - 0.75) * 4.0);
}
// Lowered in blue, unmoved in gray, lifted in amber.
vec3 diverge(float a) {
  vec3 mid = vec3(0.34, 0.34, 0.33);
  float d = clamp(abs(a - 0.5) * 6.0, 0.0, 1.0);
  return mix(mid, a < 0.5 ? vec3(0.22, 0.52, 1.0) : vec3(1.0, 0.62, 0.18), d);
}
void main() {
  vec4 t = texture(uTex, vUv);
  if (t.a < 0.5 || vAxis < 0.0) discard;
  // The ground color, drawn under the ridges to hide the lines behind.
  if (uSolid > 0.5) { color = vec4(0.075, 0.071, 0.067, 1.0); return; }
  vec3 c = uRamp > 0.5 ? (uDiverge > 0.5 ? diverge(vAxis) : ramp(vLift)) : t.rgb;
  if (uShade > 0.0) {
    vec3 cr = cross(dFdx(vPos), dFdy(vPos));
    float len = length(cr);
    if (len > 1e-8) {
      vec3 n = cr / len;
      if (n.y < 0.0) n = -n;
      float d = max(dot(n, normalize(vec3(0.45, 0.8, 0.35))), 0.0);
      c *= mix(1.0, 0.3 + 0.85 * d, uShade);
    }
  }
  if (uClip > 0.5) {
    if (min(t.r, min(t.g, t.b)) >= 0.995) c = vec3(1.0, 0.16, 0.12);
    else if (max(t.r, max(t.g, t.b)) <= 0.005) c = vec3(0.15, 0.35, 1.0);
  }
  // Outside the band between the two planes the color is taken away.
  if (uBand > 0.5 && (vAxis < uBandAt.x || vAxis > uBandAt.y)) {
    float g = dot(c, vec3(0.2126, 0.7152, 0.0722));
    c = mix(vec3(g), vec3(0.075, 0.071, 0.067), 0.55);
  }
  // A line at each step of the scale, one pixel wide at any distance,
  // light on dark ground and dark on light.
  if (uStep > 0.0) {
    float g = (vAxis - uStepFrom) / uStep;
    float fw = uPoints > 0.5 ? 0.06 : max(0.00001, fwidth(g));
    float d = abs(fract(g - 0.5) - 0.5) / fw;
    float on = 1.0 - smoothstep(0.6, 1.4, d);
    float lum = dot(c, vec3(0.2126, 0.7152, 0.0722));
    c = mix(c, lum > 0.45 ? vec3(0.05) : vec3(0.95), on * 0.75);
  }
  color = vec4(c, 1.0);
}`;

const LINE_VERT = `#version 300 es
precision highp float;
in vec3 aPos;
uniform mat4 uMvp;
uniform float uSize;
void main() {
  gl_Position = uMvp * vec4(aPos, 1.0);
  gl_PointSize = uSize;
}`;

const LINE_FRAG = `#version 300 es
precision highp float;
uniform vec4 uColor;
out vec4 color;
void main() { color = uColor; }`;

function program(gl: WebGL2RenderingContext, vs: string, fs: string): WebGLProgram | null {
  const make = (type: number, src: string) => {
    const sh = gl.createShader(type);
    if (!sh) return null;
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      console.warn("relief shader:", gl.getShaderInfoLog(sh));
      gl.deleteShader(sh);
      return null;
    }
    return sh;
  };
  const v = make(gl.VERTEX_SHADER, vs);
  const f = make(gl.FRAGMENT_SHADER, fs);
  const p = v && f ? gl.createProgram() : null;
  if (!v || !f || !p) {
    if (v) gl.deleteShader(v);
    if (f) gl.deleteShader(f);
    if (p) gl.deleteProgram(p);
    return null;
  }
  gl.attachShader(p, v);
  gl.attachShader(p, f);
  gl.linkProgram(p);
  gl.deleteShader(v);
  gl.deleteShader(f);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
    console.warn("relief program:", gl.getProgramInfoLog(p));
    gl.deleteProgram(p);
    return null;
  }
  return p;
}

function setDrawingSpace(gl: WebGL2RenderingContext, space: ViewSpace) {
  const colored = gl as WebGL2RenderingContext & { drawingBufferColorSpace?: string };
  if (!("drawingBufferColorSpace" in colored)) return;
  try {
    colored.drawingBufferColorSpace = space === "p3" ? "display-p3" : "srgb";
  } catch {
    // Older WebViews may reject display-p3; stay on srgb.
  }
}

/** Everything the card holds for the scope. */
interface Scene {
  gl: WebGL2RenderingContext;
  mesh: WebGLProgram;
  line: WebGLProgram;
  meshU: {
    uMvp: WebGLUniformLocation | null;
    uTex: WebGLUniformLocation | null;
    uHeight: WebGLUniformLocation | null;
    uScale: WebGLUniformLocation | null;
    uDepth: WebGLUniformLocation | null;
    uLo: WebGLUniformLocation | null;
    uHi: WebGLUniformLocation | null;
    uRamp: WebGLUniformLocation | null;
    uDiverge: WebGLUniformLocation | null;
    uClip: WebGLUniformLocation | null;
    uBand: WebGLUniformLocation | null;
    uBandAt: WebGLUniformLocation | null;
    uStep: WebGLUniformLocation | null;
    uStepFrom: WebGLUniformLocation | null;
    uPoints: WebGLUniformLocation | null;
    uPoint: WebGLUniformLocation | null;
    uShade: WebGLUniformLocation | null;
    uSolid: WebGLUniformLocation | null;
  };
  lineU: {
    uMvp: WebGLUniformLocation | null;
    uColor: WebGLUniformLocation | null;
    uSize: WebGLUniformLocation | null;
  };
  vao: WebGLVertexArrayObject;
  uv: WebGLBuffer;
  tris: WebGLBuffer;
  rows: WebGLBuffer;
  lineVao: WebGLVertexArrayObject;
  lineBuf: WebGLBuffer;
  /** the frame's colors */
  tex: WebGLTexture;
  /** each pixel's place on the scale */
  heights: WebGLTexture;
  grid: [number, number];
  counts: { tris: number; rows: number; points: number };
  frame: [number, number];
}

function createScene(canvas: HTMLCanvasElement, space: ViewSpace): Scene | null {
  const gl = canvas.getContext("webgl2", { antialias: true, alpha: false });
  if (!gl || gl.isContextLost()) return null;
  setDrawingSpace(gl, space);
  const mesh = program(gl, VERT, FRAG);
  const line = mesh ? program(gl, LINE_VERT, LINE_FRAG) : null;
  if (!mesh || !line) {
    if (mesh) gl.deleteProgram(mesh);
    if (line) gl.deleteProgram(line);
    return null;
  }
  const vao = gl.createVertexArray();
  const uv = gl.createBuffer();
  const tris = gl.createBuffer();
  const rows = gl.createBuffer();
  const lineVao = gl.createVertexArray();
  const lineBuf = gl.createBuffer();
  const aUv = gl.getAttribLocation(mesh, "aUv");
  const aPos = gl.getAttribLocation(line, "aPos");
  const texture = (filter: number) => {
    const t = gl.createTexture();
    if (!t) return null;
    gl.bindTexture(gl.TEXTURE_2D, t);
    for (const [k, v] of [
      [gl.TEXTURE_MIN_FILTER, filter],
      [gl.TEXTURE_MAG_FILTER, filter],
      [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE],
      [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE],
    ]) {
      gl.texParameteri(gl.TEXTURE_2D, k, v);
    }
    return t;
  };
  const tex = texture(gl.LINEAR);
  const heights = texture(gl.NEAREST);
  if (!vao || !uv || !tris || !rows || !lineVao || !lineBuf || !tex || !heights || aUv < 0 || aPos < 0) {
    gl.deleteProgram(mesh);
    gl.deleteProgram(line);
    for (const b of [uv, tris, rows, lineBuf]) if (b) gl.deleteBuffer(b);
    if (vao) gl.deleteVertexArray(vao);
    if (lineVao) gl.deleteVertexArray(lineVao);
    if (tex) gl.deleteTexture(tex);
    if (heights) gl.deleteTexture(heights);
    return null;
  }
  gl.bindVertexArray(vao);
  gl.bindBuffer(gl.ARRAY_BUFFER, uv);
  gl.enableVertexAttribArray(aUv);
  gl.vertexAttribPointer(aUv, 2, gl.FLOAT, false, 0, 0);
  gl.bindVertexArray(lineVao);
  gl.bindBuffer(gl.ARRAY_BUFFER, lineBuf);
  gl.enableVertexAttribArray(aPos);
  gl.vertexAttribPointer(aPos, 3, gl.FLOAT, false, 0, 0);
  gl.bindVertexArray(null);
  const meshU = {
    uMvp: gl.getUniformLocation(mesh, "uMvp"),
    uTex: gl.getUniformLocation(mesh, "uTex"),
    uHeight: gl.getUniformLocation(mesh, "uHeight"),
    uScale: gl.getUniformLocation(mesh, "uScale"),
    uDepth: gl.getUniformLocation(mesh, "uDepth"),
    uLo: gl.getUniformLocation(mesh, "uLo"),
    uHi: gl.getUniformLocation(mesh, "uHi"),
    uRamp: gl.getUniformLocation(mesh, "uRamp"),
    uDiverge: gl.getUniformLocation(mesh, "uDiverge"),
    uClip: gl.getUniformLocation(mesh, "uClip"),
    uBand: gl.getUniformLocation(mesh, "uBand"),
    uBandAt: gl.getUniformLocation(mesh, "uBandAt"),
    uStep: gl.getUniformLocation(mesh, "uStep"),
    uStepFrom: gl.getUniformLocation(mesh, "uStepFrom"),
    uPoints: gl.getUniformLocation(mesh, "uPoints"),
    uPoint: gl.getUniformLocation(mesh, "uPoint"),
    uShade: gl.getUniformLocation(mesh, "uShade"),
    uSolid: gl.getUniformLocation(mesh, "uSolid"),
  };
  const lineU = {
    uMvp: gl.getUniformLocation(line, "uMvp"),
    uColor: gl.getUniformLocation(line, "uColor"),
    uSize: gl.getUniformLocation(line, "uSize"),
  };
  // The heights are whole numbers of nothing in particular, which the
  // card will not blend for itself: each is read as it stands.
  return { gl, mesh, line, meshU, lineU, vao, uv, tris, rows, lineVao, lineBuf, tex, heights, grid: [0, 0], counts: { tris: 0, rows: 0, points: 0 }, frame: [0, 0] };
}

function disposeScene(sc: Scene) {
  const { gl } = sc;
  if (gl.isContextLost()) return;
  gl.deleteProgram(sc.mesh);
  gl.deleteProgram(sc.line);
  for (const b of [sc.uv, sc.tris, sc.rows, sc.lineBuf]) gl.deleteBuffer(b);
  gl.deleteVertexArray(sc.vao);
  gl.deleteVertexArray(sc.lineVao);
  gl.deleteTexture(sc.tex);
  gl.deleteTexture(sc.heights);
}

function uploadFrame(sc: Scene, frame: ReliefFrame | null, detail: number) {
  const { gl } = sc;
  if (gl.isContextLost()) return;
  if (!frame || frame.w <= 0 || frame.h <= 0) {
    sc.frame = [0, 0];
    return;
  }
  gl.bindTexture(gl.TEXTURE_2D, sc.tex);
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, frame.w, frame.h, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(frame.pixels.buffer, frame.pixels.byteOffset, frame.pixels.byteLength));
  sc.frame = [frame.w, frame.h];
  const [gw, gh] = reliefGrid(frame, detail);
  if (gw !== sc.grid[0] || gh !== sc.grid[1]) buildGrid(sc, gw, gh);
}

function uploadField(sc: Scene, field: ReliefField | null) {
  const { gl } = sc;
  if (!field || field.w <= 0 || field.h <= 0 || gl.isContextLost()) return;
  gl.bindTexture(gl.TEXTURE_2D, sc.heights);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.R32F, field.w, field.h, 0, gl.RED, gl.FLOAT, field.axis);
}

/** The mesh for a grid of heights: where each sits in the frame, the
 * triangles between them, and the row lines the ridges draw. */
function buildGrid(sc: Scene, gw: number, gh: number) {
  const { gl } = sc;
  const uv = new Float32Array(gw * gh * 2);
  for (let j = 0; j < gh; j++) {
    for (let i = 0; i < gw; i++) {
      uv[(j * gw + i) * 2] = (i + 0.5) / gw;
      uv[(j * gw + i) * 2 + 1] = (j + 0.5) / gh;
    }
  }
  const tris = new Uint32Array((gw - 1) * (gh - 1) * 6);
  let n = 0;
  for (let j = 0; j < gh - 1; j++) {
    for (let i = 0; i < gw - 1; i++) {
      const a = j * gw + i;
      tris[n++] = a;
      tris[n++] = a + gw;
      tris[n++] = a + 1;
      tris[n++] = a + 1;
      tris[n++] = a + gw;
      tris[n++] = a + gw + 1;
    }
  }
  // About ninety ridges whatever the detail, so each reads as a line.
  const every = Math.max(1, Math.round(gh / 90));
  const rows: number[] = [];
  for (let j = 0; j < gh; j += every) for (let i = 0; i < gw - 1; i++) rows.push(j * gw + i, j * gw + i + 1);
  gl.bindVertexArray(null);
  gl.bindBuffer(gl.ARRAY_BUFFER, sc.uv);
  gl.bufferData(gl.ARRAY_BUFFER, uv, gl.STATIC_DRAW);
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, sc.tris);
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, tris, gl.STATIC_DRAW);
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, sc.rows);
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint32Array(rows), gl.STATIC_DRAW);
  sc.grid = [gw, gh];
  sc.counts = { tris: tris.length, rows: rows.length, points: gw * gh };
}

/** A point marked on the relief: a stem from the floor and a dot. */
interface Marker {
  at: Vec3;
  color: [number, number, number];
}

const PLANE: [number, number, number] = [0.55, 0.78, 0.95];
const PLANE_2: [number, number, number] = [0.95, 0.72, 0.5];

function draw(sc: Scene, s: ReliefSettings, shape: ReliefShape, orbit: Orbit, depth: number, markers: Marker[]) {
  const { gl } = sc;
  if (gl.isContextLost()) return;
  const w = gl.drawingBufferWidth;
  const h = gl.drawingBufferHeight;
  gl.viewport(0, 0, w, h);
  gl.clearColor(0.075, 0.071, 0.067, 1);
  gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
  if (sc.frame[0] === 0 || sc.frame[1] === 0 || sc.counts.points === 0) return;
  const mvp = orbitMatrix(orbit, w / Math.max(1, h));
  const lift = (a: number) => reliefLift(a, s.lo, s.hi) * s.scale;
  const lines = reliefScaleLines(shape);
  gl.enable(gl.DEPTH_TEST);

  gl.useProgram(sc.mesh);
  const u = sc.meshU;
  gl.uniformMatrix4fv(u.uMvp, false, mvp);
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, sc.tex);
  gl.uniform1i(u.uTex, 0);
  gl.activeTexture(gl.TEXTURE1);
  gl.bindTexture(gl.TEXTURE_2D, sc.heights);
  gl.uniform1i(u.uHeight, 1);
  gl.activeTexture(gl.TEXTURE0);
  gl.uniform1f(u.uScale, s.scale);
  gl.uniform1f(u.uDepth, depth);
  gl.uniform1f(u.uLo, s.lo);
  gl.uniform1f(u.uHi, s.hi);
  gl.uniform1f(u.uRamp, s.ramp ? 1 : 0);
  gl.uniform1f(u.uDiverge, s.change ? 1 : 0);
  gl.uniform1f(u.uClip, s.clip ? 1 : 0);
  gl.uniform1f(u.uBand, s.band ? 1 : 0);
  const wrapped = s.lo >= s.hi;
  const wrapAxis = (a: number) => (a < s.lo ? a - s.lo + 1 : a - s.lo);
  const b1 = wrapped ? wrapAxis(s.level) : s.level;
  const b2 = wrapped ? wrapAxis(s.level2) : s.level2;
  gl.uniform2f(u.uBandAt, Math.min(b1, b2), Math.max(b1, b2));
  gl.uniform1f(u.uStep, s.contours && lines.length > 1 ? lines[1] - lines[0] : 0);
  const stepFrom = lines[0] ?? 0;
  gl.uniform1f(u.uStepFrom, wrapped ? (((stepFrom - s.lo) % 1) + 1) % 1 : stepFrom);
  gl.uniform1f(u.uPoints, s.style === "points" ? 1 : 0);
  // One point a height, sized to close the gaps between neighbors.
  const pointPx = (RELIEF_WIDTH / sc.grid[0]) * h * (0.5 / Math.tan(RELIEF_FOV / 2)) * 1.15;
  gl.uniform1f(u.uPoint, orbit.flat ? pointPx / Math.max(0.05, orbit.dist) : pointPx);
  gl.bindVertexArray(sc.vao);
  if (s.style === "surface") {
    gl.uniform1f(u.uShade, s.shade);
    gl.uniform1f(u.uSolid, 0);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, sc.tris);
    gl.drawElements(gl.TRIANGLES, sc.counts.tris, gl.UNSIGNED_INT, 0);
  } else if (s.style === "ridges") {
    gl.uniform1f(u.uShade, 0);
    gl.uniform1f(u.uSolid, 1);
    gl.enable(gl.POLYGON_OFFSET_FILL);
    gl.polygonOffset(1, 2);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, sc.tris);
    gl.drawElements(gl.TRIANGLES, sc.counts.tris, gl.UNSIGNED_INT, 0);
    gl.disable(gl.POLYGON_OFFSET_FILL);
    gl.uniform1f(u.uSolid, 0);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, sc.rows);
    gl.drawElements(gl.LINES, sc.counts.rows, gl.UNSIGNED_INT, 0);
  } else {
    gl.uniform1f(u.uShade, 0);
    gl.uniform1f(u.uSolid, 0);
    gl.drawArrays(gl.POINTS, 0, sc.counts.points);
  }

  // The floor's outline and the scale at its far left corner, with a
  // tick at each line of the scale where the stretch leaves it.
  const x = RELIEF_WIDTH / 2;
  const z = depth / 2;
  const frame: number[] = [-x, 0, -z, x, 0, -z, x, 0, -z, x, 0, z, x, 0, z, -x, 0, z, -x, 0, z, -x, 0, -z, -x, 0, -z, -x, s.scale, -z];
  for (const a of lines) {
    if (!reliefInRange(a, s.lo, s.hi, 1e-6)) continue;
    frame.push(-x, lift(a), -z, -x - 0.04, lift(a), -z);
  }
  gl.useProgram(sc.line);
  const lu = sc.lineU;
  gl.uniformMatrix4fv(lu.uMvp, false, mvp);
  gl.bindVertexArray(sc.lineVao);
  gl.bindBuffer(gl.ARRAY_BUFFER, sc.lineBuf);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(frame), gl.DYNAMIC_DRAW);
  gl.uniform4f(lu.uColor, 0.3, 0.29, 0.27, 1);
  gl.drawArrays(gl.LINES, 0, frame.length / 3);
  // The planes, after everything solid: each is hidden by what rises
  // through it and tints what lies under it, and writes no depth of its
  // own so the markers still show.
  const planes: [number, [number, number, number]][] = [];
  if (s.plane || s.band) planes.push([lift(s.level), PLANE]);
  if (s.band) planes.push([lift(s.level2), PLANE_2]);
  if (planes.length) {
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.depthMask(false);
    for (const [y, c] of planes) {
      const quad = [-x, y, -z, x, y, -z, x, y, z, -x, y, -z, x, y, z, -x, y, z];
      const edge = [-x, y, -z, x, y, -z, x, y, -z, x, y, z, x, y, z, -x, y, z, -x, y, z, -x, y, -z];
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([...quad, ...edge]), gl.DYNAMIC_DRAW);
      gl.uniform4f(lu.uColor, c[0], c[1], c[2], 0.24);
      gl.drawArrays(gl.TRIANGLES, 0, 6);
      gl.uniform4f(lu.uColor, c[0], c[1], c[2], 0.85);
      gl.drawArrays(gl.LINES, 6, 8);
    }
    gl.depthMask(true);
    gl.disable(gl.BLEND);
  }
  // The marked points, over everything: the one the view turns around
  // and any marked from the relief or from the photograph.
  gl.disable(gl.DEPTH_TEST);
  gl.uniform1f(lu.uSize, 6 * Math.min(2, window.devicePixelRatio || 1));
  for (const m of markers) {
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([m.at[0], 0, m.at[2], m.at[0], m.at[1], m.at[2]]), gl.DYNAMIC_DRAW);
    gl.uniform4f(lu.uColor, m.color[0], m.color[1], m.color[2], 1);
    gl.drawArrays(gl.LINES, 0, 2);
    gl.drawArrays(gl.POINTS, 1, 1);
  }
  gl.bindVertexArray(null);
}

const HINT =
  "Drag or arrow keys to turn · Shift-drag, right-drag or Shift+arrows to slide · scroll or +/− to zoom · Home resets view · click to mark on the photograph, double-click to turn around it";

/** A place in the frame, 0..1 across and down. */
type FramePoint = [number, number];

/** The plot inside its border, in the window pixels a pointer event is
 * in, whatever the panel's zoom (pxBox). The plot's own size where
 * nothing is laid out to measure. */
function plotBox(c: HTMLElement): { left: number; top: number; w: number; h: number } {
  const b = pxBox(c);
  const w = b.right - b.left;
  const h = b.bottom - b.top;
  const laid = w > 0 && h > 0;
  return {
    left: b.left + c.clientLeft * b.z,
    top: b.top + c.clientTop * b.z,
    w: laid ? w - (c.offsetWidth - c.clientWidth) * b.z : c.clientWidth,
    h: laid ? h - (c.offsetHeight - c.clientHeight) * b.z : c.clientHeight,
  };
}

/** The plot. */
export const ReliefPlot = React.forwardRef<
  ReliefHandle,
  {
    frame: ReliefFrame | null;
    /** the picture as it was before the edit, for Change */
    before: ReliefFrame | null;
    settings: ReliefSettings;
    picking: boolean;
    onPicked: () => void;
    onReadout: (text: string | null) => void;
    /** the point marked on the photograph, and the one under the
     * pointer there */
    mark: FramePoint | null;
    probe: FramePoint | null;
    /** a click on the relief: the pixel under it, or null off it */
    onMark: (at: FramePoint | null) => void;
    /** a set view was turned out of, back into perspective */
    onTurned?: () => void;
    /** write the scale's numbers beside its ticks: for a plot with the
     * room, which the panel's is not */
    numbered?: boolean;
    /** the color space the frame pixels live in */
    space?: ViewSpace;
  }
>(function ReliefPlot({ frame, before, settings, picking, onPicked, onReadout, mark, probe, onMark, onTurned, numbered = false, space = "srgb" }, ref) {
  const numbersRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const scene = useRef<Scene | null>(null);
  const [failed, setFailed] = useState(false);
  const [lost, setLost] = useState(false);
  const orbit = useRef<Orbit>(homeOrbit(1.8));
  // The view opens fitted to the plot's shape, once it has one.
  const fitted = useRef(false);
  const queued = useRef(0);
  const shape = reliefShape(settings);
  // Raw heights are measured only when the frame or measure changes; smoothing
  // runs separately so dragging Smooth skips RGB decoding and measurement.
  const baseField = useMemo<ReliefField | null>(
    () => (frame ? reliefField(frame, { ...shape, smooth: 0, lo: 0, hi: 1 }, shape.change ? before : null, space) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [frame, before, shape.measure, shape.change, shape.stops, space],
  );
  const field = useMemo<ReliefField | null>(
    () => (baseField ? reliefSmoothField(baseField, shape) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [baseField, shape.smooth, shape.measure, shape.change],
  );
  const stretched = useMemo<ReliefField | null>(() => (field ? { ...field, lo: settings.lo, hi: settings.hi } : null), [field, settings.lo, settings.hi]);
  const live = useRef({ frame, rawField: field, field: stretched, settings, shape, picking, onPicked, onReadout, onMark, mark, probe, space });
  live.current = { frame, rawField: field, field: stretched, settings, shape, picking, onPicked, onReadout, onMark, mark, probe, space };

  const aspect = () => {
    const c = canvasRef.current;
    return c && c.clientHeight > 0 ? c.clientWidth / c.clientHeight : 1.8;
  };
  // The scale's numbers, set beside its ticks each time the plot is
  // drawn. They are the page's text over the canvas, placed by hand: the
  // view turns without a render, so there is no render to place them.
  const numberedNow = useRef(numbered);
  numberedNow.current = numbered;
  const number = (s: ReliefSettings, sh: ReliefShape, depth: number) => {
    const box = numbersRef.current;
    const c = canvasRef.current;
    if (!box || !c) return;
    const at: { y: number; x: number; text: string }[] = [];
    // Nothing is numbered until there is a picture to draw a scale for.
    if (numberedNow.current && depth > 0 && c.clientHeight > 1) {
      const m = orbitMatrix(orbit.current, c.clientWidth / c.clientHeight);
      for (const a of reliefScaleLines(sh)) {
        if (!reliefInRange(a, s.lo, s.hi, 1e-6)) continue;
        const p = reliefProject(m, [-RELIEF_WIDTH / 2 - 0.06, reliefLift(a, s.lo, s.hi) * s.scale, -depth / 2], c.clientWidth, c.clientHeight);
        // One too near the last would be written over it: seen from
        // above the scale is end on, and none is written past the first.
        if (p && at.every((q) => Math.hypot(q.x - p[0], q.y - p[1]) >= 13)) at.push({ x: p[0], y: p[1], text: reliefTickText(a, sh) });
      }
    }
    while (box.children.length > at.length) box.lastChild!.remove();
    while (box.children.length < at.length) {
      const el = document.createElement("span");
      el.className = "tnum";
      el.style.cssText = "position:absolute;transform:translate(-100%,-50%);font-size:11px;line-height:1;color:var(--text-faint);white-space:nowrap";
      box.appendChild(el);
    }
    at.forEach((q, i) => {
      const el = box.children[i] as HTMLElement;
      el.style.left = `${q.x}px`;
      el.style.top = `${q.y}px`;
      if (el.textContent !== q.text) el.textContent = q.text;
    });
  };

  // Drawn when something changed, once a frame at most, and not at all
  // while nothing does.
  const redraw = () => {
    if (queued.current) return;
    queued.current = requestAnimationFrame(() => {
      queued.current = 0;
      const sc = scene.current;
      const { field: f, settings: s, shape: sh, mark: m, probe: p } = live.current;
      if (!sc) return;
      const markers: Marker[] = s.center ? [{ at: orbit.current.target, color: [0.91, 0.66, 0.29] }] : [];
      if (f) {
        const pinned = m && reliefAtFrame(f, s.scale, m[0], m[1]);
        if (pinned) markers.push({ at: pinned.at, color: [1, 1, 1] });
        const under = p && reliefAtFrame(f, s.scale, p[0], p[1]);
        if (under) markers.push({ at: under.at, color: [0.21, 0.72, 0.88] });
      }
      draw(sc, s, sh, orbit.current, f ? reliefDepth(f) : 1, markers);
      number(s, sh, f ? reliefDepth(f) : 0);
    });
  };

  useImperativeHandle(ref, () => ({
    origin: () => {
      orbit.current = { ...orbit.current, target: [0, 0, 0] };
      redraw();
    },
    home: () => {
      orbit.current = homeOrbit(aspect());
      redraw();
    },
    view: (v) => {
      const f = live.current.field;
      orbit.current = viewOrbit(v, aspect(), f ? reliefDepth(f) : 1, live.current.settings.scale);
      redraw();
    },
  }));

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const sc = createScene(canvas, live.current.space);
    scene.current = sc;
    if (!sc) {
      setFailed(true);
      return;
    }
    const measure = () => {
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const w = Math.max(1, Math.round(canvas.clientWidth * dpr));
      const h = Math.max(1, Math.round(canvas.clientHeight * dpr));
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }
      if (!fitted.current && canvas.clientHeight > 1) {
        fitted.current = true;
        orbit.current = homeOrbit(aspect());
      }
      redraw();
    };
    const onLost = (e: Event) => {
      e.preventDefault();
      if (queued.current) {
        cancelAnimationFrame(queued.current);
        queued.current = 0;
      }
      scene.current = null;
      setLost(true);
    };
    const onRestored = () => {
      const restored = createScene(canvas, live.current.space);
      scene.current = restored;
      setLost(false);
      if (!restored) {
        setFailed(true);
        return;
      }
      setFailed(false);
      uploadFrame(restored, live.current.frame, live.current.settings.detail);
      uploadField(restored, live.current.rawField);
      measure();
    };
    measure();
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    ro?.observe(canvas);
    // The wheel zooms, which the page must be told ahead of the scroll
    // it would otherwise do.
    const wheel = (e: WheelEvent) => {
      e.preventDefault();
      const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaMode === 2 ? e.deltaY * 120 : e.deltaY;
      orbit.current = orbitZoom(orbit.current, Math.exp(dy * 0.0015));
      redraw();
    };
    canvas.addEventListener("wheel", wheel, { passive: false });
    canvas.addEventListener("webglcontextlost", onLost);
    canvas.addEventListener("webglcontextrestored", onRestored);
    return () => {
      ro?.disconnect();
      canvas.removeEventListener("wheel", wheel);
      canvas.removeEventListener("webglcontextlost", onLost);
      canvas.removeEventListener("webglcontextrestored", onRestored);
      if (queued.current) cancelAnimationFrame(queued.current);
      queued.current = 0;
      if (scene.current) disposeScene(scene.current);
      scene.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const sc = scene.current;
    if (!sc || sc.gl.isContextLost()) return;
    setDrawingSpace(sc.gl, space);
    redraw();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [space]);

  // A new frame is a new texture of colors; the mesh is rebuilt only
  // when its grid changes, with the frame's shape or the detail asked for.
  useEffect(() => {
    const sc = scene.current;
    if (!sc) return;
    uploadFrame(sc, frame, settings.detail);
    redraw();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [frame, settings.detail]);

  // And the heights are a texture of their own, one number a pixel.
  useEffect(() => {
    const sc = scene.current;
    if (!sc || !field) return;
    uploadField(sc, field);
    redraw();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [field]);

  useEffect(redraw, [settings, stretched, mark?.[0], mark?.[1], probe?.[0], probe?.[1], numbered]);

  // The pixel under the pointer on the photograph is read out here too.
  useEffect(() => {
    if (!probe) return;
    const { field: f, settings: s, shape: sh } = live.current;
    const under = f && reliefAtFrame(f, s.scale, probe[0], probe[1]);
    onReadout(under ? reliefReadout(under, sh) : null);
    return () => onReadout(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [probe?.[0], probe?.[1], stretched]);

  // Escape cancels Pick Center.
  useEffect(() => {
    if (!picking) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      live.current.onPicked();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [picking]);

  const hit = (e: { clientX: number; clientY: number }) => {
    const c = canvasRef.current;
    const f = live.current.field;
    if (!c || !f) return null;
    const { left, top, w, h } = plotBox(c);
    if (w <= 0 || h <= 0) return null;
    const ray = orbitRay(orbit.current, w / h, ((e.clientX - left) / w) * 2 - 1, 1 - ((e.clientY - top) / h) * 2);
    return reliefHit(f, live.current.settings.scale, ray.origin, ray.dir);
  };
  const center = (e: { clientX: number; clientY: number }) => {
    const s = hit(e);
    if (!s) return;
    orbit.current = { ...orbit.current, target: s.at };
    live.current.onPicked();
    redraw();
  };

  const drag = useRef<{ pointerId: number; x: number; y: number; pan: boolean; moved: number; dragging: boolean } | null>(null);
  const lastClick = useRef<{ at: number; x: number; y: number; prevMark: FramePoint | null } | null>(null);
  const waiting = settings.change && !before;
  const plotHint = picking ? "Click a point on the relief to turn the view around it" : HINT;
  return (
    <div style={{ position: "absolute", inset: 0 }}>
      <canvas
        ref={canvasRef}
        tabIndex={0}
        data-testid="relief-canvas"
        data-hint={plotHint}
        role="application"
        aria-label="The photograph as a relief"
        onContextMenu={(e) => e.preventDefault()}
        onKeyDown={(e) => {
          if (e.metaKey || e.ctrlKey || e.altKey) return;
          const step = e.shiftKey ? 0.08 : 0.14;
          if (e.key === "ArrowLeft" || e.key === "ArrowRight" || e.key === "ArrowUp" || e.key === "ArrowDown") {
            e.preventDefault();
            e.stopPropagation();
            const dx = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
            const dy = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
            if (e.shiftKey) {
              orbit.current = orbitPan(orbit.current, dx * step, dy * step);
            } else {
              if (orbit.current.flat) onTurned?.();
              orbit.current = orbitTurn(orbit.current, dx * step, dy * step);
            }
            redraw();
          } else if (e.key === "+" || e.key === "=" || e.key === "-") {
            e.preventDefault();
            e.stopPropagation();
            orbit.current = orbitZoom(orbit.current, e.key === "-" ? 1.15 : 1 / 1.15);
            redraw();
          } else if (e.key === "Home") {
            e.preventDefault();
            e.stopPropagation();
            orbit.current = homeOrbit(aspect());
            onTurned?.();
            redraw();
          }
        }}
        // Its keys are for whoever tabbed to it. A click leaves the
        // keyboard with the app, whose arrows step through photographs,
        // and still ends a field being typed in, as a click elsewhere does.
        onMouseDown={(e) => {
          e.preventDefault();
          const at = document.activeElement;
          if (at instanceof HTMLElement && at !== e.currentTarget) at.blur();
        }}
        onPointerDown={(e) => {
          if (e.button !== 0 && e.button !== 2) return;
          if (drag.current && drag.current.pointerId !== e.pointerId) return;
          drag.current = { pointerId: e.pointerId, x: e.clientX, y: e.clientY, pan: e.button === 2 || e.shiftKey, moved: 0, dragging: false };
          e.currentTarget.setPointerCapture?.(e.pointerId);
        }}
        onPointerMove={(e) => {
          const d = drag.current;
          if (!d) {
            const s = hit(e);
            // The reading goes ahead of the plot's own help in the status
            // line, and does not take its place.
            onReadout(s ? `${reliefReadout(s, shape)} · ${plotHint}` : plotHint);
            return;
          }
          if (d.pointerId !== e.pointerId) return;
          const dx = e.clientX - d.x;
          const dy = e.clientY - d.y;
          if (!d.dragging) {
            // How far from the press, not how far traveled: a hand that
            // trembles on the spot has gone nowhere.
            d.moved = Math.hypot(dx, dy);
            if (d.moved < 5 || (live.current.picking && !d.pan)) return;
            d.dragging = true;
          }
          d.x = e.clientX;
          d.y = e.clientY;
          const h = Math.max(1, plotBox(e.currentTarget).h);
          if (!d.pan && orbit.current.flat) onTurned?.();
          orbit.current = d.pan ? orbitPan(orbit.current, dx / h, dy / h) : orbitTurn(orbit.current, dx * 0.008, dy * 0.008);
          redraw();
        }}
        onPointerUp={(e) => {
          const d = drag.current;
          if (!d || d.pointerId !== e.pointerId) return;
          drag.current = null;
          if (d.dragging || d.moved >= 5 || d.pan) return;
          if (picking) {
            center(e);
            return;
          }
          // Skip mark toggle on the second click of a double-click so centering
          // does not delete an existing pinned mark (matches onDoubleClick's 500ms window).
          const now = performance.now();
          const prev = lastClick.current;
          if (prev && now - prev.at < 500 && Math.hypot(e.clientX - prev.x, e.clientY - prev.y) < 10) {
            return;
          }
          lastClick.current = { at: now, x: e.clientX, y: e.clientY, prevMark: live.current.mark };
          // A click marks the pixel under it on the photograph; a click
          // on the mark, or off the relief, takes the mark away.
          const s = hit(e);
          onMark(s ? reliefMarkAfter(live.current.mark, [s.u, s.v]) : null);
        }}
        onPointerCancel={(e) => {
          if (drag.current?.pointerId === e.pointerId) drag.current = null;
        }}
        onLostPointerCapture={(e) => {
          if (drag.current?.pointerId === e.pointerId) drag.current = null;
        }}
        onPointerLeave={() => onReadout(null)}
        onDoubleClick={(e) => {
          const prev = lastClick.current;
          if (prev && performance.now() - prev.at < 500) {
            lastClick.current = null;
            onMark(prev.prevMark);
          }
          center(e);
        }}
        style={{
          position: "absolute",
          inset: 0,
          width: "100%",
          height: "100%",
          display: "block",
          background: "#131211",
          border: "1px solid var(--line-2)",
          boxSizing: "border-box",
          cursor: picking ? "crosshair" : "grab",
          touchAction: "none",
        }}
      />
      <div ref={numbersRef} data-testid="relief-numbers" aria-hidden style={{ position: "absolute", inset: 0, overflow: "hidden", pointerEvents: "none" }} />
      {(failed || lost || waiting) && (
        <div
          data-testid={failed ? "relief-unavailable" : lost ? "relief-restoring" : "relief-waiting"}
          style={{ position: "absolute", inset: 0, display: "flex", alignItems: failed || lost ? "center" : "flex-end", justifyContent: "center", padding: 6, fontSize: 11, color: "var(--text-faint)", pointerEvents: "none" }}
        >
          {failed ? "The relief needs 3D drawing, which is not available here" : lost ? "Restoring 3D view…" : "Waiting for the photograph as it was before the edit"}
        </div>
      )}
    </div>
  );
});
