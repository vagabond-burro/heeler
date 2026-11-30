// What the Relief scope's controls and its plot share: the settings,
// remembered with the other scopes' choices, and the hook that holds
// them. Beside the components and not among them, so an edit to either
// refreshes in place.

import { useRef, useState, useSyncExternalStore } from "react";
import { RELIEF_MEASURES, RELIEF_STYLES, RELIEF_VIEWS, type ReliefMeasure, type ReliefShape, type ReliefStyle, type ReliefView } from "../relief";
import { setUiPref, uiPref } from "../uiprefs";

export interface ReliefSettings {
  measure: ReliefMeasure;
  style: ReliefStyle;
  /** color by height instead of by the photograph's own colors */
  ramp: boolean;
  /** mark pixels at pure white and pure black */
  clip: boolean;
  /** how tall the full scale stands, 0..1.2 */
  scale: number;
  /** how much the slopes are lit, 0..1 */
  shade: number;
  /** heights across the mesh */
  detail: number;
  /** a see-through plane stands at one level of the scale */
  plane: boolean;
  /** that level, a place on the scale, 0..1 */
  level: number;
  /** a second plane, and only what lies between the two keeps its color */
  band: boolean;
  /** the second plane's level */
  level2: number;
  /** lines drawn on the relief at each step of the scale */
  contours: boolean;
  /** the scale in stops around middle gray */
  stops: boolean;
  /** heights from how far the edit moved each pixel */
  change: boolean;
  /** how far the heights are smoothed, 0..1 */
  smooth: number;
  /** the part of the scale stretched to the full height */
  lo: number;
  hi: number;
  /** the point the view turns around is marked on the floor */
  center: boolean;
  /** the fold of further controls is open */
  open: boolean;
}

/** Where the sliders start, and where a reset puts them back. */
export const RELIEF_DEFAULTS = { scale: 0.45, shade: 0.55, level: 0.5, level2: 0.7, smooth: 0, lo: 0, hi: 1 } as const;

/** The least of the scale the stretch may be asked to fill the height. */
export const RELIEF_MIN_SPAN = 0.02;

/** What of the settings shapes the heights. */
export function reliefShape(s: ReliefSettings): ReliefShape {
  return { measure: s.measure, change: s.change, stops: s.stops, smooth: s.smooth, lo: s.lo, hi: s.hi };
}

/** The pictures the scope's buttons wear. */
export type ReliefGlyph =
  | ReliefLook
  | ReliefStyle
  | "draft"
  | "normal"
  | "fine"
  | "pick"
  | "origin"
  | "center"
  | "center-off"
  | "home"
  | "ramp"
  | "clip"
  | "contours"
  | "stops"
  | "change";

/** How the relief is looked at: turned about freely, or one of the set
 * views. One button steps through them in this order. */
export type ReliefLook = "perspective" | ReliefView;

export const RELIEF_LOOKS: { id: ReliefLook; label: string; hint: string }[] = [
  { id: "perspective", label: "Perspective", hint: "The opening view, in perspective, turned about with the pointer" },
  ...RELIEF_VIEWS,
];

/** The one after `id` in a list a button steps through, round to the
 * first again. */
export function nextOf<T extends { id: string }>(list: readonly T[], id: string): T {
  return list[(list.findIndex((x) => x.id === id) + 1) % list.length];
}

const DETAIL_HINTS: Record<string, string> = {
  "160": "A light mesh, quick to turn and smooth to look at",
  "320": "A mesh fine enough for most photographs",
  "640": "The finest mesh, which shows texture and costs the most to draw",
};

/** The same choices with the picture each wears on its button. */
export const DETAIL_GLYPHS: Record<string, "draft" | "normal" | "fine"> = { "160": "draft", "320": "normal", "640": "fine" };
export const detailHint = (id: string) => DETAIL_HINTS[id] ?? "";

export const STYLE_HINTS: Record<ReliefStyle, string> = {
  surface: "A lit surface",
  ridges: "Lines along the rows, with the ones behind hidden",
  points: "One point a pixel",
};

export const DETAILS = [
  { id: "160", label: "Draft" },
  { id: "320", label: "Normal" },
  { id: "640", label: "Fine" },
];

function readSettings(): ReliefSettings {
  const measure = uiPref("reliefMeasure", "luma");
  const style = uiPref("reliefStyle", "surface");
  const detail = uiPref("reliefDetail", 320);
  return {
    measure: RELIEF_MEASURES.some((m) => m.id === measure) ? (measure as ReliefMeasure) : "luma",
    style: RELIEF_STYLES.some((s) => s.id === style) ? (style as ReliefStyle) : "surface",
    ramp: uiPref<boolean>("reliefRamp", false),
    clip: uiPref<boolean>("reliefClip", false),
    scale: Math.min(1.2, Math.max(0, uiPref<number>("reliefScale", RELIEF_DEFAULTS.scale))),
    shade: Math.min(1, Math.max(0, uiPref<number>("reliefShade", RELIEF_DEFAULTS.shade))),
    detail: DETAILS.some((d) => Number(d.id) === detail) ? detail : 320,
    plane: uiPref<boolean>("reliefPlane", false),
    level: Math.min(1, Math.max(0, uiPref<number>("reliefLevel", RELIEF_DEFAULTS.level))),
    band: uiPref<boolean>("reliefBand", false),
    level2: Math.min(1, Math.max(0, uiPref<number>("reliefLevel2", RELIEF_DEFAULTS.level2))),
    contours: uiPref<boolean>("reliefContours", false),
    stops: uiPref<boolean>("reliefStops", false),
    // Never remembered on: it asks the app for a second picture.
    change: false,
    smooth: Math.min(1, Math.max(0, uiPref<number>("reliefSmooth", RELIEF_DEFAULTS.smooth))),
    lo: 0,
    hi: 1,
    center: uiPref<boolean>("reliefCenter", true),
    open: uiPref<boolean>("reliefOpen", false),
  };
}

const PREF: Record<keyof ReliefSettings, string> = {
  measure: "reliefMeasure",
  style: "reliefStyle",
  ramp: "reliefRamp",
  clip: "reliefClip",
  scale: "reliefScale",
  shade: "reliefShade",
  detail: "reliefDetail",
  plane: "reliefPlane",
  level: "reliefLevel",
  band: "reliefBand",
  level2: "reliefLevel2",
  contours: "reliefContours",
  stops: "reliefStops",
  change: "",
  smooth: "reliefSmooth",
  lo: "",
  hi: "",
  center: "reliefCenter",
  open: "reliefOpen",
};

export interface ReliefHandle {
  /** orbit around the middle of the floor again */
  origin: () => void;
  /** the opening view */
  home: () => void;
  /** a set view, flat and square on */
  view: (v: ReliefView) => void;
}

/** The scope's settings, remembered with the other scopes' choices, and
 * what its controls and its plot share. */
export function useRelief() {
  const [settings, setSettings] = useState<ReliefSettings>(readSettings);
  const [picking, setPicking] = useState(false);
  // Which view the plot is in, for the button that steps through them.
  // Not remembered: the plot opens in perspective.
  const [look, setLook] = useState<ReliefLook>("perspective");
  const handle = useRef<ReliefHandle>(null);
  const set = (patch: Partial<ReliefSettings>) => {
    for (const k of Object.keys(patch) as (keyof ReliefSettings)[]) if (PREF[k]) setUiPref(PREF[k], patch[k] as boolean | number | string);
    setSettings((was) => {
      const next = { ...was, ...patch };
      // A range is a part of one scale: another measure, or the change in
      // one, is another scale, and starts with all of it.
      if (next.measure !== was.measure || next.change !== was.change) {
        next.lo = RELIEF_DEFAULTS.lo;
        next.hi = RELIEF_DEFAULTS.hi;
      }
      return next;
    });
  };
  return { settings, set, picking, setPicking, look, setLook, handle };
}

export type Relief = ReturnType<typeof useRelief>;


// The picture as it was before the edit, for Change. The app's main
// window renders it and hands it here; the Spectrums window is handed it
// with each frame. One place for both, so the scope reads it the same
// way wherever it is drawn.
let beforeUrl: string | null = null;
const beforeListeners = new Set<() => void>();

export function setReliefBefore(url: string | null) {
  if (url === beforeUrl) return;
  beforeUrl = url;
  for (const l of beforeListeners) l();
}

export function useReliefBefore(): string | null {
  return useSyncExternalStore(
    (l) => {
      beforeListeners.add(l);
      return () => beforeListeners.delete(l);
    },
    () => beforeUrl,
    () => beforeUrl,
  );
}
