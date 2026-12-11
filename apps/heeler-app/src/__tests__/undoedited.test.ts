// The edited badge follows the history: undoing every edit of a
// photograph that was untouched when opened leaves it untouched, and a
// redo marks it again. A photograph that arrived with edits keeps its
// badge however far back the session's own steps go, and an edit that
// reached it from outside its history (a link catching up, a paste
// written to it) keeps the badge too.

import { expect, it } from "vitest";
import { initialState, NEUTRAL_NODES, NEUTRAL_WIRES } from "../data";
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

it("undoing once after materializing a main tool keeps the photo edited while the added node stays", () => {
  const start: State = withBadge(
    { ...initialState(), nodes: structuredClone(NEUTRAL_NODES), wires: structuredClone(NEUTRAL_WIRES) },
    false,
  );
  expect(start.nodes.some((n) => n.id === "bw")).toBe(false);
  // Writing a non-neutral param to an unmaterialized main tool (bw) pushes
  // both an Add step and the param write step.
  const toned = run(start, { type: "set_param", id: "bw", param: "red", value: 20 });
  expect(edited(toned)).toBe(true);
  expect(toned.nodes.some((n) => n.id === "bw")).toBe(true);
  expect(toned.undoStack.length).toBe(2);

  const afterOneUndo = run(toned, { type: "undo" });
  expect(afterOneUndo.nodes.some((n) => n.id === "bw")).toBe(true);
  expect(edited(afterOneUndo), "bw node is still in the graph").toBe(true);

  const allBack = run(afterOneUndo, { type: "undo" });
  expect(allBack.nodes.some((n) => n.id === "bw")).toBe(false);
  expect(edited(allBack)).toBe(false);
});
