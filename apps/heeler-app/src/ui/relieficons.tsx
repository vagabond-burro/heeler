// The Relief scope's buttons, as pictures.
//
// Eleven words in a 285 pixel panel took three rows and still wrapped.
// Drawn the way the panel's tabs are: 16 by 16 with a 1.4 stroke, colored
// by the button that holds them, the name left to the tooltip.

import type { ReliefView } from "../relief";
import type { ReliefGlyph } from "./reliefparts";

const CUBE = "M8 2 13.5 5V11L8 14 2.5 11V5ZM2.5 5 8 8 13.5 5M8 8V14";

/** The face of the cube each set view looks at. */
const FACE: Record<ReliefView, string> = {
  top: "M8 2 13.5 5 8 8 2.5 5Z",
  front: "M2.5 5 8 8V14L2.5 11Z",
  side: "M8 8 13.5 5V11L8 14Z",
};

/** One glyph, colored by whoever is drawing it. */
export function ReliefIcon({ glyph }: { glyph: ReliefGlyph }) {
  const common = {
    width: 16,
    height: 16,
    viewBox: "0 0 16 16",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.4,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    // Decorative: the name is on the button.
    "aria-hidden": true,
    focusable: false,
    style: { display: "block" },
  };
  const solid = { fill: "currentColor", stroke: "none" };
  // A hill, which the three ways of drawing each show their own way.
  const HILL = "M1.5 12.5C5 12.5 5 4 8 4s3 8.5 6.5 8.5";
  const grid = (n: number) => {
    const at = Array.from({ length: n - 1 }, (_, i) => 2.5 + ((i + 1) * 11) / n);
    return at.map((v) => `M${v} 2.5v11M2.5 ${v}h11`).join("");
  };
  const eye = "M1.5 8c1.8-3 4-4.5 6.5-4.5S12.7 5 14.5 8c-1.8 3-4 4.5-6.5 4.5S3.3 11 1.5 8Z";
  switch (glyph) {
    // The cube with no face picked out: turned about freely.
    case "perspective":
      return (
        <svg {...common}>
          <path d={CUBE} />
        </svg>
      );
    case "surface":
      return (
        <svg {...common}>
          <path d={`${HILL}Z`} {...solid} opacity={0.35} />
          <path d={`${HILL}Z`} />
        </svg>
      );
    case "ridges":
      return (
        <svg {...common}>
          <path d="M2 6C4 6 4.5 3 6.5 3S9 6 14 6M2 9.5c2 0 2.5-3 4.5-3s2.5 3 7.500 3M2 13c2 0 2.5-3 4.5-3s2.5 3 7.500 3" />
        </svg>
      );
    case "points":
      return (
        <svg {...common}>
          {[3.5, 8, 12.5].map((y) => [3.5, 8, 12.5].map((x) => <circle key={`${x} ${y}`} cx={x} cy={y} r="1.1" {...solid} />))}
        </svg>
      );
    // A mesh of four squares, nine, or sixteen.
    case "draft":
    case "normal":
    case "fine":
      return (
        <svg {...common}>
          <path d={grid(glyph === "draft" ? 2 : glyph === "normal" ? 3 : 4)} strokeWidth={1} />
          <rect x="2.5" y="2.5" width="11" height="11" rx="1" />
        </svg>
      );
    // An eye on the center's mark, struck through while it is hidden.
    case "center":
    case "center-off":
      return (
        <svg {...common}>
          <path d={eye} />
          <circle cx="8" cy="8" r="1.7" {...solid} />
          {glyph === "center-off" && <path d="M3 13.5 13 2.5" />}
        </svg>
      );
    // One cube, the face looked at filled in, so the three read as a set.
    case "top":
    case "front":
    case "side":
      return (
        <svg {...common}>
          <path d={FACE[glyph]} {...solid} />
          <path d={CUBE} />
        </svg>
      );
    // A crosshair: a place on the relief is about to be clicked.
    case "pick":
      return (
        <svg {...common}>
          <circle cx="8" cy="8" r="4" />
          <path d="M8 1.5v3M8 11.5v3M1.5 8h3M11.5 8h3" />
          <circle cx="8" cy="8" r="1" {...solid} />
        </svg>
      );
    // Three axes meeting at the point everything is measured from.
    case "origin":
      return (
        <svg {...common}>
          <path d="M8 9V2.2M8 9l5.6 3.2M8 9 2.4 12.2" />
          <path d="M6.6 3.6 8 2.2l1.4 1.4" />
          <circle cx="8" cy="9" r="1.7" {...solid} />
        </svg>
      );
    // The turn back, with a dot in it so it is not the History tab.
    case "home":
      return (
        <svg {...common}>
          <path d="M2.6 8a5.4 5.4 0 1 0 1.7-3.9" />
          <path d="M2.2 2.4v2.4h2.4" />
          <circle cx="8" cy="8" r="1.2" {...solid} />
        </svg>
      );
    // A bar stepping from empty to solid.
    case "ramp":
      return (
        <svg {...common}>
          <rect x="5.5" y="4.5" width="3" height="7" {...solid} opacity={0.3} />
          <rect x="8.5" y="4.5" width="3" height="7" {...solid} opacity={0.6} />
          <rect x="11.5" y="4.5" width="2.5" height="7" {...solid} />
          <rect x="2" y="4.5" width="12" height="7" rx="1" />
        </svg>
      );
    // A peak cut flat at a ceiling, the lost tip dotted above it.
    case "clip":
      return (
        <svg {...common}>
          <path d="M1.5 4h13" />
          <path d="M2.5 13.5 6 4h4l3.5 9.5" />
          <path d="M6 4 8 1.2 10 4" strokeDasharray="1.2 1.6" />
        </svg>
      );
    // Contour rings, as on a map.
    case "contours":
      return (
        <svg {...common}>
          <path d="M8 2.2c3.6 0 6 2.2 6 5.4 0 3.4-2.8 6.2-6.4 6.2C4.4 13.8 2 11.6 2 8.4 2 5 4.6 2.2 8 2.2Z" />
          <path d="M8.3 5.2c1.8 0 3 1.1 3 2.7 0 1.7-1.4 3-3.2 3-1.6 0-2.8-1.1-2.8-2.7 0-1.7 1.3-3 3-3Z" />
          <circle cx="8.2" cy="8" r="0.9" {...solid} />
        </svg>
      );
    // A ruler whose ticks close up the way doubling does.
    case "stops":
      return (
        <svg {...common}>
          <path d="M1.5 11.5h13" />
          <path d="M2 11.5v-6M8 11.5v-6M11 11.5v-6M12.6 11.5v-6M14 11.5v-6" />
        </svg>
      );
    // A delta.
    default:
      return (
        <svg {...common}>
          <path d="M8 2.5 14 13H2Z" />
        </svg>
      );
  }
}
