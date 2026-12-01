import { describe, expect, it } from "vitest";
import { curveSampleX } from "../ui/viewerparts";

// A red, green or blue curve acts on the photograph's own numbers, which
// in a photograph worked in Rec. 2020 are not Rec. 709's: the eyedropper
// reads the channel from `channels`, and luma, the same in either, as it was.
describe("the curve eyedropper's place on the axis", () => {
  const sample = { r: 0.6, g: 0.2, b: 0.1, luma_linear: 0.18, channels: [0.45, 0.22, 0.12] as [number, number, number] };
  const encode = (v: number) => 1.055 * Math.pow(v, 1 / 2.4) - 0.055;

  it("reads a channel curve from the working space numbers", () => {
    expect(curveSampleX(sample, "r")).toBeCloseTo(encode(0.45), 6);
    expect(curveSampleX(sample, "g")).toBeCloseTo(encode(0.22), 6);
    expect(curveSampleX(sample, "b")).toBeCloseTo(encode(0.12), 6);
  });

  it("reads the RGB and luminance curves from luma", () => {
    expect(curveSampleX(sample, "rgb")).toBeCloseTo(encode(0.18), 6);
    expect(curveSampleX(sample, "luma")).toBeCloseTo(encode(0.18), 6);
  });

  it("falls back to r, g and b for a sample without channels", () => {
    expect(curveSampleX({ r: 0.6, g: 0.2, b: 0.1 }, "r")).toBeCloseTo(encode(0.6), 6);
  });
});
