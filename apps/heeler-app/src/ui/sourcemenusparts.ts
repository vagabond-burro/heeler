// sourcemenus.tsx's values and helpers that are not components, kept apart so
// sourcemenus.tsx exports components alone and Vite can refresh it in place as
// it is edited instead of reloading the window.
import { PARAM_OPTIONS } from "../state";

/** A menu choice. `experimental` marks one that works but is not yet
 * right: chosen, its row shows the Experimental chip beside the menu. */
export type Choice = { id: string; label: string; hint: string; experimental?: string };

export const HIGHLIGHT_HINTS: Record<string, string> = {
  clip: "Cut blown channels at sensor white: blown areas stay flat white",
  blend: "Fill a blown channel from the two that survived: blown areas stay neutral and keep their detail (the default)",
};

export const SOURCE_SHARPENING_HINTS: Record<string, string> = {
  off: "The RAW as the demosaic leaves it, no capture sharpening",
  low: "A light capture sharpening, for soft subjects and high ISO",
  standard: "Restores the fine detail the sensor and lens soften, like other editors' RAW default",
  high: "Crisper fine texture, for landscapes and architecture at base ISO",
};

export const WORKING_SPACE_HINTS: Record<string, string> = {
  rec709: "Edit in the sRGB primaries, the space every photograph has been worked in (the default)",
  rec2020: "Edit in wider primaries: the colors past sRGB a RAW or wide-gamut file holds, and those the edits make, reach a Display P3 or Rec. 2020 export",
};

/** Why Rec. 2020 carries the Experimental chip while it does. */
export const WORKING_SPACE_EXPERIMENTAL =
  "The curve histograms still show sRGB channels, and a LUT built for sRGB keeps colors inside sRGB";

export const PROFILE_HINTS: Record<string, string> = {
  linear: "Flattest start: scene-linear, no contrast curve",
  standard: "A conventional camera and editor starting contrast",
  film: "A film-like base contrast under every later edit",
};

export const withHints = (options: { id: string; label: string }[], hints: Record<string, string>): Choice[] =>
  options.map((o) => ({ ...o, hint: hints[o.id] ?? o.label }));

export const sourceOptions = (param: string) => PARAM_OPTIONS["heeler.image_source"]?.[param] ?? [];

/** The tone profile's modes; a text param with no PARAM_OPTIONS entry
 * of its own, so named here once for Develop, the inspector and
 * Preferences alike. */
export const PROFILE_CHOICES: Choice[] = withHints(
  [
    { id: "linear", label: "Linear" },
    { id: "standard", label: "Standard" },
    { id: "film", label: "Film" },
  ],
  PROFILE_HINTS,
);

/** Clip and Blend: LibRaw's Rebuild left with LibRaw (2026-10-26), and
 * a document saved with it develops with Clip. */
export const HIGHLIGHT_CHOICES: Choice[] = withHints(sourceOptions("highlights"), HIGHLIGHT_HINTS);

export const SHARPENING_CHOICES = withHints(sourceOptions("sharpening"), SOURCE_SHARPENING_HINTS);

export const WORKING_SPACE_CHOICES: Choice[] = withHints(sourceOptions("working_space"), WORKING_SPACE_HINTS).map((o) =>
  o.id === "rec2020" ? { ...o, experimental: WORKING_SPACE_EXPERIMENTAL } : o,
);

/** Every label in the given menus, once each: the list the fields fit. */
export const fitOf = (...menus: Choice[][]): string[] => [
  ...new Set(menus.flatMap((m) => m.map((o) => o.label))),
];

/** The Source section's menus fit the longest word in all of them. */
export const SOURCE_FIT = fitOf(HIGHLIGHT_CHOICES, SHARPENING_CHOICES, WORKING_SPACE_CHOICES, PROFILE_CHOICES);

/** The image source's decoder rows, in the order both seats show them:
 * [label, param, default, choices, accessible name]. (The Demosaic row
 * left with LibRaw's other demosaics, 2026-10-26.) */
export const SOURCE_MENU_ROWS = [
  ["Highlights", "highlights", "blend", HIGHLIGHT_CHOICES, "Highlight reconstruction"],
  ["Sharpening", "sharpening", "standard", SHARPENING_CHOICES, "Capture sharpening"],
  // The photograph's working space: not a decoder setting, but the
  // Source is where the photograph says it.
  ["Space", "working_space", "rec709", WORKING_SPACE_CHOICES, "Working color space"],
] as const;
