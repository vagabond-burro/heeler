// Selecting photographs in the thumbnails by what they carry: a star
// rating, a flag, a tag. The filters narrow what the panel shows; these
// take the matches into the selection and leave what is shown alone, so
// "every pick" no longer means filtering down to them, selecting all
// and clearing the filter again.
//
// The match is made among the photographs the panel is showing, in the
// order it shows them, so an active filter narrows it as it narrows
// Select All. This file owns what matches and what the selection
// becomes; the menus and the commands only say which and how.

import { visibleImages, type Command, type State } from "./state";

/** What a photograph has to carry to be taken. Stars are exact, and 0
 * is unrated; a tag arrives with the ids the catalog holds under it. */
export type PhotoMatch =
  | { kind: "stars"; stars: number }
  | { kind: "flag"; flag: "pick" | "reject" }
  | { kind: "tag"; term: string; ids: string[] };

/** What the matches do to the selection: become it, join it, or leave
 * it. */
export type SelectHow = "replace" | "add" | "remove";

/** How a click says it: Shift adds, Option or Alt removes, as the
 * selection tools read the same two keys on the canvas. */
export function selectHowOf(e: { shiftKey: boolean; altKey: boolean }): SelectHow {
  return e.altKey ? "remove" : e.shiftKey ? "add" : "replace";
}

/** The shown photographs that match, in the order they are shown. */
export function matchingPhotos(s: State, match: PhotoMatch): string[] {
  const tagged = match.kind === "tag" ? new Set(match.ids) : null;
  return visibleImages(s)
    .filter((img) =>
      match.kind === "stars"
        ? img.stars === match.stars
        : match.kind === "flag"
          ? img.flag === match.flag
          : tagged!.has(img.id),
    )
    .map((img) => img.id);
}

/** The matches in words, for the status line: one of them, or several. */
export function photoMatchName(match: PhotoMatch, count: number): string {
  const many = count !== 1;
  if (match.kind === "flag") {
    return match.flag === "pick" ? (many ? "picks" : "pick") : many ? "rejected photographs" : "rejected photograph";
  }
  const photos = many ? "photographs" : "photograph";
  if (match.kind === "tag") return `${photos} tagged "${match.term}"`;
  return match.stars === 0 ? `unrated ${photos}` : `${match.stars}-star ${photos}`;
}

/** The selection as it stands: the photographs selected, or the open
 * one where nothing else is. */
function standing(s: State): string[] {
  if (s.imageSelection.length > 0) return s.imageSelection;
  return s.activeImage ? [s.activeImage] : [];
}

/** What a select-by does: the ids the selection becomes and what the
 * status line says, or the reason alone where it changes nothing. A
 * match of nothing leaves the selection as it was, and so does a
 * removal that would empty it: the viewer never shows a photograph
 * outside the selection, so there is always one in it. */
export function selectByOutcome(s: State, match: PhotoMatch, how: SelectHow): { ids?: string[]; note: string } {
  const found = matchingPhotos(s, match);
  const filtered = visibleImages(s).length < s.images.length ? " among the photographs shown" : "";
  if (found.length === 0) return { note: `No ${photoMatchName(match, 2)}${filtered}; the selection is as it was.` };
  if (how === "replace") return { ids: found, note: `Selected ${found.length} ${photoMatchName(match, found.length)}.` };
  const base = standing(s);
  if (how === "add") {
    const fresh = found.filter((id) => !base.includes(id));
    if (fresh.length === 0) return { note: `Every one of the ${photoMatchName(match, 2)} is already selected.` };
    return { ids: [...base, ...fresh], note: `Added ${fresh.length} ${photoMatchName(match, fresh.length)} to the selection.` };
  }
  const leaving = base.filter((id) => found.includes(id));
  if (leaving.length === 0) return { note: `None of the selected photographs are ${photoMatchName(match, 2)}.` };
  const kept = base.filter((id) => !found.includes(id));
  if (kept.length === 0) {
    return { note: `Every selected photograph is among the ${photoMatchName(match, 2)}; taking them out would leave nothing selected.` };
  }
  return { ids: kept, note: `Took ${leaving.length} ${photoMatchName(match, leaving.length)} out of the selection.` };
}

/** Selects by a rating or a flag, and says what happened. */
export function selectPhotosBy(s: State, dispatch: (c: Command) => void, match: PhotoMatch, how: SelectHow = "replace"): void {
  const { ids, note } = selectByOutcome(s, match, how);
  if (ids) dispatch({ type: "select_images", ids, keepActive: true });
  dispatch({ type: "set_notice", text: note });
}

/** Selects the photographs carrying a tag. The catalog says which they
 * are, so this one waits for it; `tagged` is that question, the
 * desktop's by default. */
export async function selectPhotosTagged(
  s: State | (() => State),
  dispatch: (c: Command) => void,
  term: string,
  how: SelectHow = "replace",
  tagged?: (term: string) => Promise<string[]>,
): Promise<void> {
  try {
    const ask = tagged ?? (await import("./bridge")).imagesWithKeyword;
    const ids = await ask(term);
    const cur = typeof s === "function" ? s() : s;
    selectPhotosBy(cur, dispatch, { kind: "tag", term, ids }, how);
  } catch {
    dispatch({ type: "set_notice", text: `Could not read photographs tagged "${term}".` });
  }
}
