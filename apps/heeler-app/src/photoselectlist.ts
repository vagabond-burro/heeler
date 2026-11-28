// The select-by commands that need no further word (a tag needs its
// name), in a file with nothing behind it, so the hotkey table can list
// them without pulling the app's state in after it.

import type { PhotoMatch } from "./photoselect";

/** The select-by commands that need no further word, with the match
 * each one makes. The Photo menu, the thumbnail menu, the command list
 * and the hotkey table all read this one list. */
export const PHOTO_SELECT_COMMANDS: { id: string; label: string; menu: string; match: PhotoMatch; hint: string }[] = [
  { id: "photos.select.picks", label: "Select Picks", menu: "Picks", match: { kind: "flag", flag: "pick" }, hint: "Select every photograph flagged Pick" },
  { id: "photos.select.rejected", label: "Select Rejected", menu: "Rejected", match: { kind: "flag", flag: "reject" }, hint: "Select every photograph flagged Reject" },
  ...[5, 4, 3, 2, 1].map((n) => ({
    id: `photos.select.stars.${n}`,
    label: `Select ${n}-Star Photos`,
    menu: `${n} Star${n === 1 ? "" : "s"}`,
    match: { kind: "stars", stars: n } as PhotoMatch,
    hint: `Select every photograph rated exactly ${n} star${n === 1 ? "" : "s"}`,
  })),
  { id: "photos.select.unrated", label: "Select Unrated Photos", menu: "Unrated", match: { kind: "stars", stars: 0 }, hint: "Select every photograph with no star rating" },
];

/** What every select-by row adds to its own hint. */
export const PHOTO_SELECT_MODIFIERS = "among those shown. Shift-click adds them to the selection; Option-click (Alt) takes them out";
