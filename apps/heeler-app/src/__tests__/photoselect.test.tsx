// Selecting photographs in the thumbnails by rating, pick, reject or
// tag, from Photo > Select Photos and from a thumbnail's own menu. The
// panel could filter by all of these and select by none: taking every
// pick meant filtering down to them, selecting all and clearing the
// filter again.
//
// The sample catalog: picks 4866 4870 4874 4878, rejects 4869 4876,
// two stars 4866 4870 4872 4877, unrated 4869 4874 4878, and 4871 (four
// stars, no flag) open with nothing else selected.

import { beforeEach, describe, expect, it } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { App } from "../app";
import { runCommand } from "../commands";
import { setImageKeywords } from "../bridge";
import { initialState } from "../data";
import { COMMANDS } from "../hotkeys";
import { matchingPhotos, selectByOutcome, selectPhotosBy, selectPhotosTagged, type PhotoMatch } from "../photoselect";
import { PHOTO_SELECT_COMMANDS } from "../photoselectlist";
import { reduce, type Command, type State } from "../state";

const PICKS: PhotoMatch = { kind: "flag", flag: "pick" };
const REJECTS: PhotoMatch = { kind: "flag", flag: "reject" };
const stars = (n: number): PhotoMatch => ({ kind: "stars", stars: n });

/** A select-by run against the reducer: the state after, and what the
 * status line was told. */
function run(s: State, match: PhotoMatch, how: "replace" | "add" | "remove" = "replace") {
  const sent: Command[] = [];
  selectPhotosBy(s, (c) => sent.push(c), match, how);
  const note = (sent.find((c) => c.type === "set_notice") as { text: string } | undefined)?.text ?? "";
  return { s: sent.reduce(reduce, s), note, sent };
}

describe("what matches", () => {
  it("picks, rejects, an exact rating and unrated, in the order shown", () => {
    const s = initialState();
    expect(matchingPhotos(s, PICKS)).toEqual(["4866", "4870", "4874", "4878"]);
    expect(matchingPhotos(s, REJECTS)).toEqual(["4869", "4876"]);
    expect(matchingPhotos(s, stars(2))).toEqual(["4866", "4870", "4872", "4877"]);
    expect(matchingPhotos(s, stars(0))).toEqual(["4869", "4874", "4878"]);
    expect(matchingPhotos(s, stars(5))).toEqual([]);
  });

  it("is made among the photographs shown: a filter narrows it", () => {
    const s = reduce(initialState(), { type: "set_filter_stars", stars: 2 });
    // 4874 and 4878 are picks with no stars, so the filter hides them.
    expect(matchingPhotos(s, PICKS)).toEqual(["4866", "4870"]);
    const { s: after, note } = run(s, PICKS);
    expect(after.imageSelection).toEqual(["4866", "4870"]);
    expect(note).toBe("Selected 2 picks.");
    // What is shown did not change.
    expect(after.filterStars).toBe(2);
  });

  it("a tag matches the photographs the catalog holds under it that are shown", () => {
    const s = initialState();
    expect(matchingPhotos(s, { kind: "tag", term: "owl", ids: ["4867", "4875", "not-here"] })).toEqual(["4867", "4875"]);
  });
});

describe("what the selection becomes", () => {
  it("a plain select replaces it, and opens the first match when the open photograph is not one", () => {
    const { s, note } = run(initialState(), PICKS);
    expect(s.imageSelection).toEqual(["4866", "4870", "4874", "4878"]);
    expect(s.activeImage).toBe("4866");
    expect(note).toBe("Selected 4 picks.");
  });

  it("the open photograph stays open where it is one of the matches", () => {
    const { s } = run(initialState(), stars(4));
    expect(s.activeImage).toBe("4871");
    expect(s.imageSelection).toEqual(["4871"]);
    const at4870 = reduce(initialState(), { type: "select_image", id: "4870" });
    const picked = run(at4870, PICKS).s;
    expect(picked.activeImage).toBe("4870");
    expect(picked.imageSelection).toEqual(["4866", "4870", "4874", "4878"]);
  });

  it("a match of nothing leaves the selection alone and says so", () => {
    const before = run(initialState(), REJECTS).s;
    const { s, note, sent } = run(before, stars(5));
    expect(sent.some((c) => c.type === "select_images")).toBe(false);
    expect(s.imageSelection).toEqual(before.imageSelection);
    expect(s.activeImage).toBe(before.activeImage);
    expect(note).toBe("No 5-star photographs; the selection is as it was.");
    // With a filter on, the note says where it looked.
    const filtered = reduce(initialState(), { type: "set_filter_stars", stars: 3 });
    expect(run(filtered, PICKS).note).toBe("No picks among the photographs shown; the selection is as it was.");
  });

  it("add joins the matches to the selection, the open photograph included", () => {
    const { s, note } = run(initialState(), REJECTS, "add");
    expect(s.imageSelection).toEqual(["4871", "4869", "4876"]);
    expect(s.activeImage).toBe("4871");
    expect(note).toBe("Added 2 rejected photographs to the selection.");
    const again = run(s, REJECTS, "add");
    expect(again.s.imageSelection).toEqual(s.imageSelection);
    expect(again.note).toMatch(/already selected/);
  });

  it("remove takes the matches out, and never leaves nothing selected", () => {
    const all = run(run(initialState(), PICKS).s, REJECTS, "add").s;
    expect(all.imageSelection).toHaveLength(6);
    const { s, note } = run(all, REJECTS, "remove");
    expect(s.imageSelection).toEqual(["4866", "4870", "4874", "4878"]);
    expect(note).toBe("Took 2 rejected photographs out of the selection.");
    const none = run(s, stars(1), "remove");
    expect(none.s.imageSelection).toEqual(s.imageSelection);
    expect(none.note).toBe("None of the selected photographs are 1-star photographs.");
    const empty = selectByOutcome(s, PICKS, "remove");
    expect(empty.ids).toBeUndefined();
    expect(empty.note).toMatch(/would leave nothing selected/);
  });

  it("the result is an ordinary selection: a rating lands on all of it", () => {
    const { s } = run(initialState(), REJECTS);
    const rated = reduce(s, { type: "set_rating", ids: s.imageSelection, stars: 5 });
    expect(rated.images.filter((i) => i.stars === 5).map((i) => i.id)).toEqual(["4869", "4876"]);
  });

  it("a tag waits for the catalog, then selects like the rest", async () => {
    const sent: Command[] = [];
    await selectPhotosTagged(initialState(), (c) => sent.push(c), "owl", "replace", async () => ["4868", "4873"]);
    const s = sent.reduce(reduce, initialState());
    expect(s.imageSelection).toEqual(["4868", "4873"]);
    expect((sent.find((c) => c.type === "set_notice") as { text: string }).text).toBe('Selected 2 photographs tagged "owl".');
  });

  it("tag selection catches IPC errors and reads live state after await", async () => {
    const errSent: Command[] = [];
    await selectPhotosTagged(initialState(), (c) => errSent.push(c), "owl", "replace", async () => {
      throw new Error("catalog busy");
    });
    expect(errSent.some((c) => c.type === "set_notice" && (c.text?.includes("owl") ?? false))).toBe(true);

    let live = initialState();
    const sent: Command[] = [];
    await selectPhotosTagged(
      () => live,
      (c) => sent.push(c),
      "owl",
      "add",
      async () => {
        // Selection changed while IPC was in flight.
        live = { ...live, imageSelection: ["4869"] };
        return ["4868"];
      },
    );
    const picked = sent.find((c) => c.type === "select_images") as { ids: string[] } | undefined;
    expect(picked?.ids).toEqual(expect.arrayContaining(["4869", "4868"]));
  });
});

describe("the commands", () => {
  it("each has a place in the command list and runs its own match", () => {
    for (const spec of PHOTO_SELECT_COMMANDS) {
      const listed = COMMANDS.find((c) => c.id === spec.id);
      expect(listed, spec.id).toBeDefined();
      expect(listed!.binding).toBe("");
      const sent: Command[] = [];
      expect(runCommand(spec.id, initialState(), (c) => sent.push(c))).toBe(true);
      const want = matchingPhotos(initialState(), spec.match);
      const picked = sent.find((c) => c.type === "select_images") as { ids: string[] } | undefined;
      if (want.length) expect(picked?.ids).toEqual(want);
      else expect(picked).toBeUndefined();
    }
    expect(PHOTO_SELECT_COMMANDS.map((c) => c.id)).toEqual([
      "photos.select.picks", "photos.select.rejected",
      "photos.select.stars.5", "photos.select.stars.4", "photos.select.stars.3", "photos.select.stars.2", "photos.select.stars.1",
      "photos.select.unrated",
    ]);
  });
});

describe("in the app", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  const selected = () =>
    screen.getAllByTestId(/^thumb-\d+$/).filter((t) => t.getAttribute("data-selected") === "true").map((t) => t.getAttribute("data-testid")!.slice(6));

  const openPhotoSelect = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.click(screen.getByTestId("menu-photo"));
    fireEvent.mouseEnter(screen.getByTestId("menu-photo-select").parentElement!);
  };

  it("Photo > Select Photos > Picks selects them and leaves the strip as it was", async () => {
    const user = userEvent.setup();
    render(<App />);
    const shown = screen.getAllByTestId(/^thumb-\d+$/).length;
    await openPhotoSelect(user);
    await user.click(screen.getByTestId("menu-photo-select-picks"));
    expect(selected()).toEqual(["4866", "4870", "4874", "4878"]);
    expect(screen.getAllByTestId(/^thumb-\d+$/)).toHaveLength(shown);
    expect(screen.queryByTestId("menu-photo-select-picks")).not.toBeInTheDocument();
  });

  it("Shift-click adds and Option-click takes out", async () => {
    const user = userEvent.setup();
    render(<App />);
    await openPhotoSelect(user);
    await user.click(screen.getByTestId("menu-photo-select-picks"));
    await openPhotoSelect(user);
    fireEvent.click(screen.getByTestId("menu-photo-select-rejected"), { shiftKey: true });
    expect(selected()).toEqual(["4866", "4869", "4870", "4874", "4876", "4878"]);
    await openPhotoSelect(user);
    fireEvent.click(screen.getByTestId("menu-photo-select-stars-2"), { altKey: true });
    expect(selected()).toEqual(["4869", "4874", "4876", "4878"]);
  });

  it("a thumbnail's own menu has the same rows", async () => {
    const user = userEvent.setup();
    render(<App />);
    const thumbs = screen.getAllByTestId(/^thumb-\d+$/);
    await user.click(thumbs[0]);
    fireEvent.contextMenu(thumbs[0]);
    const menu = screen.getByTestId("thumb-menu");
    fireEvent.mouseEnter(within(menu).getByTestId("thumb-menu-select").parentElement!);
    for (const id of ["picks", "rejected", "stars-5", "stars-1", "unrated", "tagged"]) {
      expect(within(menu).getByTestId(`thumb-menu-select-${id}`)).toBeInTheDocument();
    }
    await user.click(within(menu).getByTestId("thumb-menu-select-rejected"));
    expect(selected()).toEqual(["4869", "4876"]);
    expect(screen.queryByTestId("thumb-menu")).not.toBeInTheDocument();
  });

  it("Tagged lists the tags in use and selects the photographs carrying one", async () => {
    await setImageKeywords("4867", ["owl"]);
    await setImageKeywords("4873", ["owl", "dusk"]);
    const user = userEvent.setup();
    render(<App />);
    await openPhotoSelect(user);
    await waitFor(() => expect(screen.getByTestId("menu-photo-select-tagged")).not.toBeDisabled());
    fireEvent.mouseEnter(screen.getByTestId("menu-photo-select-tagged").parentElement!);
    expect(screen.getByTestId("menu-photo-select-tag-dusk")).toBeInTheDocument();
    await act(async () => {
      fireEvent.click(screen.getByTestId("menu-photo-select-tag-owl"));
    });
    await waitFor(() => expect(selected()).toEqual(["4867", "4873"]));
    await setImageKeywords("4867", []);
    await setImageKeywords("4873", []);
  });

  it("Tagged is off, and says why, while no photograph has a tag", async () => {
    const user = userEvent.setup();
    render(<App />);
    await openPhotoSelect(user);
    const tagged = screen.getByTestId("menu-photo-select-tagged");
    expect(tagged).toBeDisabled();
    await waitFor(() =>
      expect(tagged.closest("[data-hint]")!.getAttribute("data-hint")).toMatch(/No photograph in the catalog has a tag yet/),
    );
  });
});
