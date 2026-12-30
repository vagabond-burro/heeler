// The color space the canvas is shown in: the screen's own under
// Automatic, or one held; sent with every frame the engine is asked
// for and with the gamut report; part of what makes a frame the same
// frame; and the space the scopes' and the copies' canvases are made in.

import { afterEach, describe, expect, it, vi } from "vitest";
import { initialState } from "../data";
import { PREVIEW_SPACES, frameLook, reduce, viewSpace, type State } from "../state";
import { settleSignature } from "../appparts";
import { gamutReport, renderOriginal, renderPreview } from "../bridge";
import { contextIsWide, pictureContext, pictureSettings, setShownSpace, shownContext, shownSpace } from "../ui/picturecanvas";
import { SETTINGS } from "../ui/preferencesparts";

const invoked = vi.hoisted(() => [] as [string, Record<string, unknown>][]);
vi.mock("@tauri-apps/api/core", () => ({
  invoke: async (cmd: string, args: Record<string, unknown>) => {
    invoked.push([cmd, args]);
    throw new Error("no engine in this test");
  },
}));

afterEach(() => {
  delete (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
  invoked.length = 0;
  setShownSpace("srgb");
});

const withPref = (s: State, previewSpace: unknown) => reduce(s, { type: "set_prefs", prefs: { previewSpace } as never });

describe("the shown space", () => {
  it("is sRGB until the screen says it shows more, under Automatic", () => {
    let s = initialState();
    expect(s.prefs.previewSpace).toBe("auto");
    expect(viewSpace(s)).toBe("srgb");
    s = reduce(s, { type: "set_screen_wide", wide: true });
    expect(viewSpace(s)).toBe("p3");
    s = reduce(s, { type: "set_screen_wide", wide: false });
    expect(viewSpace(s)).toBe("srgb");
  });

  it("is held by the preference whatever the screen is", () => {
    const wide = reduce(initialState(), { type: "set_screen_wide", wide: true });
    expect(viewSpace(withPref(wide, "srgb"))).toBe("srgb");
    expect(viewSpace(withPref(initialState(), "p3"))).toBe("p3");
  });

  it("reads a preference it does not know as Automatic", () => {
    expect(PREVIEW_SPACES.map((p) => p.id)).toEqual(["auto", "srgb", "p3"]);
    expect(withPref(initialState(), "rec2020").prefs.previewSpace).toBe("auto");
    expect(viewSpace({ prefs: {} })).toBe("srgb");
  });

  it("keeps the same state when the screen says what it said", () => {
    const s = initialState();
    expect(reduce(s, { type: "set_screen_wide", wide: false })).toBe(s);
  });

  it("makes a frame in another space another frame", () => {
    const s = initialState();
    const wide = reduce(s, { type: "set_screen_wide", wide: true });
    expect(frameLook(wide)).not.toBe(frameLook(s));
    expect(settleSignature(wide)).not.toBe(settleSignature(s));
    expect(frameLook(withPref(wide, "srgb"))).toBe(frameLook(s));
  });

  it("has a setting in Preferences", () => {
    expect(SETTINGS.some((x) => x.id === "preview-color")).toBe(true);
  });
});

describe("the wire", () => {
  it("sends the space with the frame and with the gamut report", async () => {
    (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {};
    const s = initialState();
    const wide = reduce(s, { type: "set_screen_wide", wide: true });
    await renderPreview(s).catch(() => undefined);
    await renderPreview(wide).catch(() => undefined);
    await renderOriginal(wide).catch(() => undefined);
    await gamutReport(wide);
    const sent = invoked.filter(([cmd]) => cmd === "render_preview" || cmd === "render_original" || cmd === "gamut_report").map(([cmd, a]) => [cmd, a.space]);
    expect(sent).toEqual([
      ["render_preview", "srgb"],
      ["render_preview", "p3"],
      ["render_original", "p3"],
      ["gamut_report", "p3"],
    ]);
  });
});

describe("a picture canvas", () => {
  it("is made as it always was for sRGB and in Display P3 for the wider space", () => {
    expect(pictureSettings("srgb")).toBeUndefined();
    expect(pictureSettings("srgb", { willReadFrequently: true })).toEqual({ willReadFrequently: true });
    expect(pictureSettings("p3", { willReadFrequently: true })).toEqual({ willReadFrequently: true, colorSpace: "display-p3" });
  });

  it("copies the photograph in the space it is shown in", () => {
    const asked: unknown[] = [];
    const fake = {} as CanvasRenderingContext2D;
    const canvas = { getContext: (_kind: string, settings?: unknown) => (asked.push(settings), fake) } as unknown as HTMLCanvasElement;
    expect(shownSpace()).toBe("srgb");
    shownContext(canvas);
    setShownSpace("p3");
    shownContext(canvas);
    expect(asked).toEqual([undefined, { colorSpace: "display-p3" }]);
  });

  it("falls back to sRGB when a WebView throws or returns null for Display P3, and checks actual attributes", () => {
    const fake = { getContextAttributes: () => ({ colorSpace: "srgb" }) } as unknown as CanvasRenderingContext2D;
    const throwingCanvas = {
      getContext: (_kind: string, settings?: { colorSpace?: string }) => {
        if (settings?.colorSpace === "display-p3") throw new TypeError("unsupported colorSpace");
        return fake;
      },
    } as unknown as HTMLCanvasElement;
    const ctx1 = pictureContext(throwingCanvas, "p3", { willReadFrequently: true });
    expect(ctx1).toBe(fake);
    expect(contextIsWide(ctx1!, "p3")).toBe(false);

    const nullCanvas = {
      getContext: (_kind: string, settings?: { colorSpace?: string }) => (settings?.colorSpace === "display-p3" ? null : fake),
    } as unknown as HTMLCanvasElement;
    const ctx2 = pictureContext(nullCanvas, "p3");
    expect(ctx2).toBe(fake);

    const wideCtx = { getContextAttributes: () => ({ colorSpace: "display-p3" }) } as unknown as CanvasRenderingContext2D;
    expect(contextIsWide(wideCtx, "p3")).toBe(true);
  });

  it("lineProfile uses Display P3 luma weights when space is p3", async () => {
    const { lineProfile } = await import("../spectrums");
    const frame = { w: 4, h: 4, pixels: new Uint8ClampedArray(4 * 4 * 4) };
    for (let i = 0; i < 16; i++) {
      frame.pixels[i * 4] = 255;
      frame.pixels[i * 4 + 3] = 255;
    }
    const line = { points: [[0, 0.5], [1, 0.5]] as [number, number][] };
    const srgb = lineProfile(frame, line, 4, 0, "srgb");
    const p3 = lineProfile(frame, line, 4, 0, "p3");
    expect(srgb.luma[0]).toBeCloseTo(0.2126, 4);
    expect(p3.luma[0]).toBeCloseTo(0.2290, 4);
  });
});
