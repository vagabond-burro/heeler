// The edited badge follows the history: undoing every edit of a
// photograph that was untouched when opened leaves it untouched, and a
// redo marks it again. A photograph that arrived with edits keeps its
// badge however far back the session's own steps go, and an edit that
// reached it from outside its history (a link catching up, a paste
// written to it) keeps the badge too.

import { expect, it } from "vitest";
import { initialState } from "../data";
import { reduce, type Command, type State } from "../state";

const run = (s: State, ...commands: Command[]) => commands.reduce(reduce, s);
const edited = (s: State, id = s.activeImage) => s.images.find((i) => i.id === id)!.edited;
const withBadge = (s: State, badge: boolean): State => ({
  ...s,
  images: s.images.map((i) => (i.id === s.activeImage ? { ...i, edited: badge } : i)),
});
const nudge = (value: number): Command => ({ type: "set_param", id: "exposure", param: "exposure", value });

it("undoing every edit of an untouched photograph clears its badge, and redo puts it back", () => {
  const start = withBadge(initialState(), false);
  const two = run(start, nudge(0.5), { type: "end_gesture" }, nudge(1), { type: "end_gesture" });
  expect(edited(two)).toBe(true);
  expect(two.undoStack.length).toBeGreaterThanOrEqual(2);

  const oneBack = run(two, { type: "undo" });
  expect(edited(oneBack), "one edit is still there").toBe(true);

  const allBack = run(oneBack, ...Array.from({ length: oneBack.undoStack.length }, () => ({ type: "undo" }) as Command));
  expect(allBack.undoStack).toEqual([]);
  expect(edited(allBack)).toBe(false);

  const again = run(allBack, { type: "redo" });
  expect(edited(again)).toBe(true);
});

it("a photograph that arrived edited keeps its badge when the session's steps are undone", () => {
  const start = withBadge(initialState(), true);
  const s = run(start, nudge(0.5), { type: "end_gesture" }, { type: "undo" });
  expect(s.undoStack).toEqual([]);
  expect(edited(s)).toBe(true);
});

it("an edit from outside the history keeps the badge through an undo", () => {
  const start = withBadge(initialState(), false);
  const own = run(start, nudge(0.5), { type: "end_gesture" });
  // A paste or a quad edit's write marks the open photograph without a
  // step of its own; the step before it now holds that edit too.
  const marked = run(own, { type: "mark_edited", id: own.activeImage });
  const back = run(marked, { type: "undo" });
  expect(edited(back)).toBe(true);
});

it("a stashed photograph's history takes an outside edit too", () => {
  const start = withBadge(initialState(), false);
  const own = run(start, nudge(0.5), { type: "end_gesture" });
  const first = own.activeImage;
  const other = own.images.find((i) => i.id !== first)!.id;
  // Away from it, a link's mirrored write lands and marks it.
  const away = run(own, { type: "select_image", id: other }, { type: "mark_edited", id: first });
  const back = run(away, { type: "select_image", id: first });
  expect(back.undoStack.length).toBeGreaterThan(0);
  expect(edited(run(back, { type: "undo" }), first)).toBe(true);
});
