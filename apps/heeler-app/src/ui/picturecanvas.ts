// The settings of a 2D canvas that holds the photograph's own pixels.
// A canvas is sRGB unless it is asked otherwise, and a frame sent in
// Display P3 drawn into one is cut back to sRGB: what it shows loses
// the colors the frame carried, and what is read from it are sRGB
// numbers. A canvas made with these settings keeps the frame's space,
// so a copy of the photograph looks like the photograph and the scopes
// read the numbers the screen is sent.

import type { ViewSpace } from "../state";

type Settings = CanvasRenderingContext2DSettings;

/** The context settings for a canvas in `space`: `more` as it is for
 * sRGB, so an sRGB canvas is made exactly as it always was. */
export function pictureSettings(space: ViewSpace, more?: Settings): Settings | undefined {
  return space === "p3" ? { ...more, colorSpace: "display-p3" } : more;
}

/** A 2D context for a canvas that holds the photograph in `space`. Falls back
 * to an sRGB context if an older WebView rejects `"display-p3"` (throwing
 * TypeError) or returns null for it. */
export function pictureContext(canvas: HTMLCanvasElement, space: ViewSpace, more?: Settings): CanvasRenderingContext2D | null {
  if (space !== "p3") return canvas.getContext("2d", more);
  try {
    const ctx = canvas.getContext("2d", pictureSettings(space, more));
    if (ctx) return ctx;
  } catch {
    // Older WebViews reject "display-p3" in PredefinedColorSpace; fall back to sRGB.
  }
  return canvas.getContext("2d", more);
}

/** Whether `ctx` actually runs in Display P3: checks `getContextAttributes()`
 * when available so a silent fallback to sRGB is never misread as Display P3. */
export function contextIsWide(ctx: CanvasRenderingContext2D, requested: ViewSpace): boolean {
  if (typeof ctx.getContextAttributes === "function") {
    const actual = ctx.getContextAttributes()?.colorSpace;
    if (actual) return actual === "display-p3";
  }
  return requested === "p3";
}

// The space the canvas is shown in now, for the canvases that copy the
// photograph where no state reaches: the app sets it as it renders.
let shown: ViewSpace = "srgb";

/** Tells the picture canvases which space the photograph is shown in. */
export function setShownSpace(space: ViewSpace): void {
  shown = space;
}

/** The space the photograph is shown in now. */
export function shownSpace(): ViewSpace {
  return shown;
}

/** A 2D context for a canvas that copies the photograph as it is
 * shown now. A canvas keeps the space it was first given, so one made
 * before the space changed stays as it was until it is made again. */
export function shownContext(canvas: HTMLCanvasElement, more?: Settings): CanvasRenderingContext2D | null {
  return pictureContext(canvas, shown, more);
}
