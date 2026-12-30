// The Adjustments panel lists what the photograph's graph holds, in the
// order the graph runs it, and nothing else. Add puts a section in,
// switched on; a section's menu deletes it; a node of any kind on the
// main chain has a section; two of a kind are two sections; a branch
// goes under Other Nodes. What a new photograph starts with is the
// Default Graph, set in Preferences. A Develop layer starts with no
// sections at all.
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { useReducer } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { initialState, NEUTRAL_NODES, NEUTRAL_WIRES } from "../data";
import { NODE_CATALOG, makeNode } from "../nodes";
import {
  DEFAULT_PREFS,
  createsCycle,
  defaultGraphOf,
  defaultGraphRefresh,
  freshGraphFor,
  layerExposureListed,
  layersOf,
  reduce,
  sectionHeld,
  toolNode,
  type Command,
  type NodeCard,
  type State,
  type Wire,
} from "../state";
import { SHIPPED_DEFAULT_SECTIONS } from "../recipes";
import { COMMANDS } from "../hotkeys";
import { runCommand } from "../commands";
import { TOUR_STOPS } from "../tourstops";
import { FindControl } from "../ui/findcontrol";
import { Preferences } from "../ui/preferences";
import { SimplePanel } from "../ui/simple";
import {
  SECTIONS,
  addChoices,
  mainChain,
  navSections,
  panelEntries,
  searchAddChoices,
  sectionDeleteCommand,
  sectionPresent,
  visibleSections,
} from "../ui/simpledata";

const run = (s: State, ...cmds: Command[]): State => cmds.reduce(reduce, s);

/** A photograph nobody has touched: Heeler's own Default Graph. */
const fresh = (): State => ({
  ...initialState(),
  nodes: structuredClone(NEUTRAL_NODES),
  wires: structuredClone(NEUTRAL_WIRES),
  sectionsClosed: [],
});

const titles = (s: State) => panelEntries(s).entries.map((e) => e.title);
const node = (s: State, id: string) => s.nodes.find((n) => n.id === id);
const sec = (title: string) => SECTIONS.find((x) => x.title === title)!;
const listed = () => Array.from(document.querySelectorAll("[data-section]")).map((el) => el.getAttribute("data-section"));

/** The picture's path, source to Output, by id. */
const chain = (s: State) => mainChain(s.nodes, s.wires);

/** The panel on a state that follows its own dispatches. */
function panel(start: State) {
  const box = { s: start };
  const dispatch = (c: Command) => {
    box.s = reduce(box.s, c);
    view.rerender(<SimplePanel state={box.s} dispatch={dispatch as never} />);
  };
  const view = render(<SimplePanel state={box.s} dispatch={dispatch as never} />);
  return box;
}

/** A node of a kind the panel has no section of its own for, seated on
 * the main chain right after `after`. */
function seated(s: State, type: string, id: string, after: string): State {
  const spec = NODE_CATALOG.find((n) => n.type === type)!;
  const out = s.wires.find((w) => w.from === after && w.kind !== "mask")!;
  const added = run(s, { type: "add_node", node: makeNode(spec, id, 0, 0) });
  const wires: Wire[] = [
    ...added.wires.filter((w) => !(w.from === out.from && w.to === out.to && w.toPort === out.toPort)),
    { from: after, to: id, toPort: "in", kind: "image" },
    { ...out, from: id },
  ];
  return { ...added, wires };
}

afterEach(cleanup);

describe("the panel follows the graph", () => {
  it("lists the graph's sections in the order the graph runs them, and nothing else", () => {
    const s = fresh();
    expect(chain(s)).toEqual(["src", "stdcolor", "exposure", "profile", "output"]);
    expect(titles(s)).toEqual(["Source", "Color", "Exposure"]);
    render(<SimplePanel state={s} dispatch={(() => {}) as never} />);
    expect(listed()).toEqual(["Source", "Color", "Exposure"]);
    // No switch for anything the photograph does not hold.
    for (const absent of ["curves", "grain", "fog", "noise-reduction", "geometry"]) {
      expect(screen.queryByTestId(`toggle-${absent}`), absent).toBeNull();
    }
    // And no filter: there is nothing left for one to narrow.
    expect(screen.queryByTestId("section-filter")).toBeNull();
    expect(screen.queryByTestId("section-filter-pinned")).toBeNull();
  });

  it("orders by the chain, not by a fixed list: a section added upstream is listed upstream", () => {
    let s = run(fresh(), { type: "add_section", title: "Curves" }, { type: "add_section", title: "Grain" }, { type: "add_section", title: "Geometry" });
    const at = (id: string) => chain(s).indexOf(id);
    expect(at("crop")).toBeLessThan(at("stdcolor"));
    expect(at("grain")).toBeLessThan(at("curves"));
    expect(titles(s)).toEqual(["Source", "Geometry", "Color", "Exposure", "Grain", "Curves"]);
    // Rewired by hand, the panel follows: Grain moved after Curves.
    const before = s.wires.find((w) => w.to === "grain" && w.kind !== "mask")!.from;
    const afterCurves = s.wires.find((w) => w.from === "curves" && w.kind !== "mask")!.to;
    const moved: Wire[] = [
      ...s.wires.filter((w) => w.to !== "grain" && w.from !== "grain" && !(w.from === "curves" && w.to === afterCurves)),
      { from: before, to: s.wires.find((w) => w.from === "grain" && w.kind !== "mask")!.to, toPort: "in", kind: "image" },
      { from: "curves", to: "grain", toPort: "in", kind: "image" },
      { from: "grain", to: afterCurves, toPort: "in", kind: "image" },
    ];
    s = { ...s, wires: moved };
    expect(chain(s).indexOf("grain")).toBeGreaterThan(chain(s).indexOf("curves"));
    expect(titles(s)).toEqual(["Source", "Geometry", "Color", "Exposure", "Curves", "Grain"]);
  });

  it("switching a section off bypasses its node and leaves the section where it is", () => {
    const s = run(fresh(), { type: "add_section", title: "Grain" });
    const box = panel(s);
    expect(screen.getByTestId("toggle-grain").getAttribute("aria-checked")).toBe("true");
    fireEvent.click(screen.getByTestId("toggle-grain"));
    expect(node(box.s, "grain")!.enabled).toBe(false);
    expect(listed()).toContain("Grain");
    expect(screen.getByTestId("toggle-grain").getAttribute("aria-checked")).toBe("false");
  });

  it("a recipe section switched off keeps its place too: its block is still the photograph's", () => {
    const s = run(fresh(), { type: "add_section", title: "Noise Reduction" }, { type: "set_recipe", recipe: "denoise", on: false });
    expect(s.nodes.some((n) => n.id.startsWith("dn_"))).toBe(true);
    expect(titles(s)).toContain("Noise Reduction");
    // And none of its block leaks into Other Nodes while it sits unwired.
    expect(panelEntries(s).others).toEqual([]);
  });
});

describe("Add", () => {
  it("opens a searchable, grouped list with each section's description", () => {
    const box = panel(fresh());
    expect(screen.queryByTestId("section-add-list")).toBeNull();
    fireEvent.click(screen.getByTestId("section-add"));
    expect(box.s.sectionAdd).toBe(true);
    // A popup like the graph's Find a Node: a dialog over the window,
    // outside the panel, with the search field holding the keyboard.
    const list = screen.getByTestId("section-add-list");
    expect(list.getAttribute("role")).toBe("dialog");
    expect(screen.getByTestId("simple-panel").contains(list)).toBe(false);
    expect(document.activeElement).toBe(screen.getByTestId("section-add-search"));
    // In the middle of the window, top to bottom and side to side.
    const backdrop = screen.getByTestId("section-add-backdrop");
    expect(backdrop.style.alignItems).toBe("center");
    expect(backdrop.style.justifyContent).toBe("center");
    // Every section but Source is on offer, under a group.
    for (const x of SECTIONS.filter((x) => !x.hideToggle)) {
      const row = within(list).getByTestId(`section-add-${x.title.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`);
      expect(row.closest("[role=group]"), x.title).not.toBeNull();
    }
    expect(within(list).queryByTestId("section-add-source")).toBeNull();
    expect(within(list).getByTestId("section-add-group-tone")).toBeInTheDocument();
    expect(within(list).getByTestId("section-add-group-depth-and-optics")).toBeInTheDocument();
    // The one-line description rides each entry.
    expect(within(list).getByTestId("section-add-curves").textContent).toMatch(/curve/i);
    // Search narrows by name...
    fireEvent.change(screen.getByTestId("section-add-search"), { target: { value: "grain" } });
    expect(within(list).getByTestId("section-add-grain")).toBeInTheDocument();
    expect(within(list).queryByTestId("section-add-curves")).toBeNull();
    // ...and says so when nothing matches.
    fireEvent.change(screen.getByTestId("section-add-search"), { target: { value: "zzzz" } });
    expect(within(list).getByTestId("section-add-none")).toBeInTheDocument();
  });

  it("searches names, groups and descriptions, every word", () => {
    const all = addChoices(fresh());
    expect(all.length).toBeGreaterThan(25);
    expect(all.filter((c) => c.blurb.length === 0).map((c) => c.title)).toEqual([]);
    expect(searchAddChoices(all, "")).toBe(all);
    expect(searchAddChoices(all, "equal").map((c) => c.title)).toEqual(["Tone Equalizer"]);
    // Best first, since Enter adds the first: the section named for what
    // was typed, ahead of one whose description mentions it.
    const grain = searchAddChoices(all, "grain").map((c) => c.title);
    expect(grain[0]).toBe("Grain");
    expect(grain).toContain("Detail");
    expect(searchAddChoices(all, "cur")[0].title).toBe("Curves");
    expect(searchAddChoices(all, "wheels")[0].title).toBe("Color Wheels");
    expect(searchAddChoices(all, "depth").map((c) => c.title)).toEqual(expect.arrayContaining(["Depth Map", "Fog", "Depth of Field"]));
    expect(searchAddChoices(all, "geometry warp").map((c) => c.title)).toEqual(expect.arrayContaining(["Grid Warp", "Shape Warp"]));
    expect(searchAddChoices(all, "geometry warp").every((c) => c.group === "Geometry")).toBe(true);
  });

  it("puts the section in switched on, opened, brought into view, at its kind's place: one undo step", () => {
    const start = { ...fresh(), sectionsClosed: ["Tone Equalizer"] };
    const box = panel(start);
    fireEvent.click(screen.getByTestId("section-add"));
    fireEvent.click(screen.getByTestId("section-add-tone-equalizer"));
    const s = box.s;
    // A node in the graph, on, on the picture's path, right after Exposure.
    expect(node(s, "toneeq")!.enabled).toBe(true);
    expect(chain(s)).toEqual(["src", "stdcolor", "exposure", "toneeq", "profile", "output"]);
    // Opened and brought into view: the flash is the scroll.
    expect(s.sectionsClosed).not.toContain("Tone Equalizer");
    expect(s.controlFlash).toEqual({ section: "Tone Equalizer", param: null });
    expect(screen.getByTestId("collapse-tone-equalizer").getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByTestId("toggle-tone-equalizer").getAttribute("aria-checked")).toBe("true");
    expect(listed()).toEqual(["Source", "Color", "Exposure", "Tone Equalizer"]);
    // The list closes on the pick.
    expect(screen.queryByTestId("section-add-list")).toBeNull();
    // An edit: the photograph is marked, and one Undo takes it back.
    expect(s.images.find((i) => i.id === s.activeImage)!.edited).toBe(true);
    expect(s.undoStack.length).toBe(start.undoStack.length + 1);
    const back = reduce(s, { type: "undo" });
    expect(back.nodes.map((n) => n.id)).toEqual(start.nodes.map((n) => n.id));
    expect(back.wires).toEqual(start.wires);
  });

  it("every section can be added, each lands on the chain or with its block, and is then listed", () => {
    for (const x of SECTIONS.filter((x) => !x.hideToggle)) {
      const without = BASE_TITLES.includes(x.title) ? run(fresh(), { type: "delete_section", title: x.title, ids: [x.node(fresh())!.id] }) : fresh();
      expect(sectionPresent(without, x), `${x.title} before`).toBe(false);
      const choice = addChoices(without).find((c) => c.title === x.title)!;
      expect(choice.state, x.title).toBe("add");
      const s = reduce(without, choice.command!);
      expect(sectionPresent(s, x), `${x.title} after`).toBe(true);
      expect(titles(s), x.title).toContain(x.title);
      // The picture still reaches the Output from the source.
      expect(chain(s)[0], x.title).toBe("src");
      expect(s.undoStack.length, x.title).toBe(without.undoStack.length + 1);
    }
  });

  it("opens from its hotkey, the graph's Find a Node key, and closes on a click outside", () => {
    const spec = COMMANDS.find((c) => c.id === "develop.add_section")!;
    expect(spec.scope).toBe("develop");
    expect(spec.binding).toBe(COMMANDS.find((c) => c.id === "node.palette")!.binding);
    // The command brings the Adjustments tab up with the popup.
    let s: State = { ...fresh(), panelTab: "history" as const };
    expect(runCommand("develop.add_section", s, (c) => (s = reduce(s, c)))).toBe(true);
    expect(s.panelTab).toBe("adjust");
    expect(s.sectionAdd).toBe(true);
    const box = panel(s);
    expect(screen.getByTestId("section-add-list")).toBeInTheDocument();
    expect(screen.getByTestId("section-add").getAttribute("data-hint")).toMatch(/Space/);
    fireEvent.mouseDown(screen.getByTestId("section-add-backdrop"));
    expect(box.s.sectionAdd).toBe(false);
    expect(screen.queryByTestId("section-add-list")).toBeNull();
    // Opening and closing it is not an edit.
    expect(box.s.undoStack.length).toBe(s.undoStack.length);
    expect(box.s.nodes).toBe(s.nodes);
  });

  it("under the last section a line says how more are added, naming the button and the key, and its Add opens the popup", () => {
    const box = panel(fresh());
    const hint = screen.getByTestId("section-add-hint");
    expect(hint.textContent).toMatch(/^Click \+ Add at the top or press .*Space to add more\.$/);
    // It comes after every section, in the space below them.
    const last = screen.getAllByTestId(/^toggle-/).pop()!;
    expect(last.compareDocumentPosition(hint) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(screen.getByTestId("section-add-hint-open"));
    expect(box.s.sectionAdd).toBe(true);
    expect(screen.getByTestId("section-add-list")).toBeInTheDocument();
  });

  it("the Enter key adds the first match, and Escape closes the list", () => {
    const box = panel(fresh());
    fireEvent.click(screen.getByTestId("section-add"));
    const search = screen.getByTestId("section-add-search");
    fireEvent.change(search, { target: { value: "grain" } });
    // Searched, the list is one list with each entry's group beside it.
    expect(screen.getByTestId("section-add-matches")).toBeInTheDocument();
    expect(screen.queryByTestId("section-add-group-detail")).toBeNull();
    fireEvent.keyDown(search, { key: "Enter" });
    expect(node(box.s, "grain")!.enabled).toBe(true);
    expect(node(box.s, "detail")).toBeUndefined();
    fireEvent.click(screen.getByTestId("section-add"));
    fireEvent.keyDown(screen.getByTestId("section-add-search"), { key: "Escape" });
    expect(screen.queryByTestId("section-add-list")).toBeNull();
  });
});

const BASE_TITLES = ["Exposure", "Color"];

describe("Delete", () => {
  it("a section's right-click menu deletes it: the node leaves the graph and the chain closes", () => {
    const start = run(fresh(), { type: "add_section", title: "Curves" });
    const box = panel(start);
    fireEvent.contextMenu(screen.getByTestId("section-header-curves"));
    fireEvent.click(screen.getByTestId("section-menu-delete"));
    expect(node(box.s, "curves")).toBeUndefined();
    expect(chain(box.s)).toEqual(["src", "stdcolor", "exposure", "profile", "output"]);
    expect(listed()).toEqual(["Source", "Color", "Exposure"]);
    expect(screen.queryByTestId("section-menu")).toBeNull();
    // Undo brings it back with its place.
    const back = reduce(box.s, { type: "undo" });
    expect(chain(back)).toEqual(chain(start));
  });

  it("deleting the node in the graph takes the section out of Adjustments", () => {
    const s = run(fresh(), { type: "add_section", title: "Grain" }, { type: "delete_nodes", ids: ["grain"], heal: true });
    expect(titles(s)).toEqual(["Source", "Color", "Exposure"]);
    render(<SimplePanel state={s} dispatch={(() => {}) as never} />);
    expect(listed()).not.toContain("Grain");
  });

  it("Source cannot be deleted; Exposure and Color can, and Add brings them back", () => {
    const s0 = fresh();
    const entries = panelEntries(s0).entries;
    expect(sectionDeleteCommand(s0, entries.find((e) => e.title === "Source")!)).toBeNull();
    render(<SimplePanel state={s0} dispatch={(() => {}) as never} />);
    fireEvent.contextMenu(screen.getByTestId("section-header-source"));
    expect(screen.getByTestId("section-menu-delete")).toBeDisabled();
    cleanup();
    const gone = reduce(s0, sectionDeleteCommand(s0, entries.find((e) => e.title === "Exposure")!)!);
    expect(node(gone, "exposure")).toBeUndefined();
    expect(titles(gone)).toEqual(["Source", "Color"]);
    expect(chain(gone)).toEqual(["src", "stdcolor", "profile", "output"]);
    const again = run(gone, { type: "add_section", title: "Exposure" });
    expect(chain(again)).toEqual(chain(s0));
    expect(node(again, "exposure")!.enabled).toBe(true);
  });

  it("a section with several nodes goes whole: a recipe's block, Detail's unsharp, an export tap", () => {
    let s = run(fresh(), { type: "add_section", title: "Noise Reduction" });
    expect(s.nodes.filter((n) => n.id.startsWith("dn_")).length).toBeGreaterThan(1);
    s = reduce(s, sectionDeleteCommand(s, panelEntries(s).entries.find((e) => e.title === "Noise Reduction")!)!);
    expect(s.nodes.some((n) => n.id.startsWith("dn_"))).toBe(false);
    expect(chain(s)).toEqual(["src", "stdcolor", "exposure", "profile", "output"]);
    expect(s.wires.every((w) => node(s, w.from) && node(s, w.to))).toBe(true);

    let d = run(fresh(), { type: "add_section", title: "Detail" }, { type: "set_param", id: "sharpen", param: "amount", value: 40 });
    expect(node(d, "sharpen")).toBeDefined();
    d = reduce(d, sectionDeleteCommand(d, panelEntries(d).entries.find((e) => e.title === "Detail")!)!);
    expect(node(d, "detail")).toBeUndefined();
    expect(node(d, "sharpen")).toBeUndefined();
    expect(titles(d)).toEqual(["Source", "Color", "Exposure"]);
  });
});

describe("a node of any kind has a section", () => {
  it("a node with no section of its own, added in the graph, is listed with its sliders", () => {
    const s = seated(fresh(), "heeler.blur", "blur_1", "exposure");
    expect(chain(s)).toEqual(["src", "stdcolor", "exposure", "blur_1", "profile", "output"]);
    const entries = panelEntries(s).entries;
    expect(entries.map((e) => e.title)).toEqual(["Source", "Color", "Exposure", "Blur"]);
    expect(entries[3].kind).toBe("node");
    const box = panel(s);
    const section = document.querySelector('[data-section="Blur"]') as HTMLElement;
    expect(section).not.toBeNull();
    // The sliders the node already has in the graph's inspector.
    const sliders = within(section).getAllByRole("slider");
    expect(sliders.length).toBeGreaterThan(0);
    const was = { ...node(box.s, "blur_1")!.params };
    fireEvent.keyDown(sliders[0], { key: "ArrowRight" });
    expect(node(box.s, "blur_1")!.params).not.toEqual(was);
    // A section's header: fold, switch, and Delete in its menu.
    fireEvent.click(within(section).getByTestId("toggle-blur"));
    expect(node(box.s, "blur_1")!.enabled).toBe(false);
    expect(listed()).toContain("Blur");
    fireEvent.contextMenu(within(document.querySelector('[data-section="Blur"]') as HTMLElement).getByTestId("section-header-blur"));
    fireEvent.click(screen.getByTestId("section-menu-delete"));
    expect(node(box.s, "blur_1")).toBeUndefined();
    expect(chain(box.s)).toEqual(["src", "stdcolor", "exposure", "profile", "output"]);
  });

  it("a row opens the graph on the node, for what a slider cannot hold", () => {
    const s = seated(fresh(), "heeler.invert", "invert_1", "exposure");
    const seen: Command[] = [];
    render(<SimplePanel state={s} dispatch={((c: Command) => seen.push(c)) as never} />);
    fireEvent.click(screen.getByTestId("open-in-graph-invert"));
    expect(seen).toEqual([
      { type: "set_mode", mode: "advanced" },
      { type: "select_nodes", ids: ["invert_1"] },
    ]);
  });

  it("two nodes of one kind are two sections, and Add allows the second", () => {
    const one = run(fresh(), { type: "add_section", title: "Curves" });
    const choice = addChoices(one).find((c) => c.title === "Curves")!;
    expect(choice.state).toBe("second");
    const two = reduce(one, choice.command!);
    const curves = two.nodes.filter((n) => n.type === "heeler.curves");
    expect(curves.map((n) => n.name)).toEqual(["Curves", "Curves 2"]);
    // Seated right after the first, on the picture's path.
    const second = curves[1];
    expect(chain(two)).toEqual(["src", "stdcolor", "exposure", "profile", "curves", second.id, "output"]);
    expect(titles(two)).toEqual(["Source", "Color", "Exposure", "Curves", "Curves 2"]);
    expect(two.controlFlash).toEqual({ section: "Curves 2", param: null });
    expect(two.undoStack.length).toBe(one.undoStack.length + 1);
    // The first is still the Curves section's own node.
    expect(toolNode(two, "curves")!.id).toBe("curves");
    // A third goes after the second, under its own number.
    const three = reduce(two, addChoices(two).find((c) => c.title === "Curves")!.command!);
    expect(titles(three)).toEqual(["Source", "Color", "Exposure", "Curves", "Curves 2", "Curves 3"]);
    // Both draw their own curve editor, each on its own node.
    render(<SimplePanel state={two} dispatch={(() => {}) as never} />);
    expect(listed()).toEqual(["Source", "Color", "Exposure", "Curves", "Curves 2"]);
    expect((document.querySelector('[data-section="Curves 2"]') as HTMLElement).getAttribute("data-plain-section")).toBe(second.id);
  });

  it("a second node of a kind wired in by hand under the same name is numbered in the panel", () => {
    const one = run(fresh(), { type: "add_section", title: "Grain" });
    const two = seated(one, "heeler.grain", "grain_x", "grain");
    expect(two.nodes.filter((n) => n.name === "Grain").length).toBe(2);
    expect(titles(two)).toEqual(["Source", "Color", "Exposure", "Grain", "Grain 2"]);
  });

  it("one-to-a-photograph sections say so in Add and send nothing", () => {
    const s = run(fresh(), { type: "add_section", title: "Geometry" }, { type: "add_section", title: "Noise Reduction" });
    for (const title of ["Geometry", "Noise Reduction"]) {
      const choice = addChoices(s).find((c) => c.title === title)!;
      expect(choice.state, title).toBe("held");
      expect(choice.command, title).toBeNull();
    }
  });
});

describe("a graph that branches", () => {
  it("lists the main chain, and groups the rest under Other Nodes, which opens the graph", () => {
    const spec = NODE_CATALOG.find((n) => n.type === "heeler.blur")!;
    // A branch: a Blur fed from the chain that feeds nothing on it.
    let s = run(fresh(), { type: "add_node", node: makeNode(spec, "side", 0, 0) });
    s = { ...s, wires: [...s.wires, { from: "exposure", to: "side", toPort: "in", kind: "image" }] };
    const { entries, others } = panelEntries(s);
    expect(entries.map((e) => e.title)).toEqual(["Source", "Color", "Exposure"]);
    expect(others.map((n) => n.id)).toEqual(["side"]);
    const seen: Command[] = [];
    render(<SimplePanel state={s} dispatch={((c: Command) => seen.push(c)) as never} />);
    const group = screen.getByTestId("other-nodes");
    expect(group.textContent).toContain("Other Nodes");
    expect(group.textContent).toContain("1");
    fireEvent.click(screen.getByTestId("collapse-other-nodes"));
    fireEvent.click(screen.getByTestId("other-node-side"));
    expect(seen).toEqual([
      { type: "set_mode", mode: "advanced" },
      { type: "select_nodes", ids: ["side"] },
    ]);
  });

  it("shows no Other Nodes group on a graph that is one chain", () => {
    render(<SimplePanel state={run(fresh(), { type: "add_section", title: "Grain" })} dispatch={(() => {}) as never} />);
    expect(screen.queryByTestId("other-nodes")).toBeNull();
  });

  it("the sample session's graph: every node is in a section, in Other Nodes, or the photograph's frame", () => {
    const s = initialState();
    const { entries, others } = panelEntries(s);
    // A second picture and two masks ride branches of the sample.
    expect(others.map((n) => n.id).sort()).toEqual(["brushmask", "lummask", "portra"]);
    expect(new Set(entries.map((e) => e.title)).size).toBe(entries.length);
  });
});

describe("the Default Graph", () => {
  it("ships as Source, Exposure and Color with the tone profile, and that is the neutral template untouched", () => {
    const s = initialState();
    expect(DEFAULT_PREFS.defaultSections).toEqual([...SHIPPED_DEFAULT_SECTIONS]);
    expect(s.prefs.defaultSections).toEqual(["Exposure", "Color", "Tone Profile"]);
    // Bit for bit the template: a photograph opened before this renders as it did.
    expect(defaultGraphOf(s)).toBe(s.defaultGraph);
    const g = freshGraphFor(s, s.images[1].id);
    expect(g.nodes.map((n) => n.id)).toEqual(s.defaultGraph.nodes.map((n) => n.id));
    expect(g.wires).toEqual(s.defaultGraph.wires);
  });

  it("Preferences sets it: a section on the list is in every new photograph's graph, switched on, at its place", () => {
    let s = run(initialState(), { type: "toggle_default_section", title: "Recolor" }, { type: "toggle_default_section", title: "Tone Equalizer" });
    expect(s.prefs.defaultSections).toEqual(["Exposure", "Color", "Recolor", "Tone Equalizer", "Tone Profile"]);
    const g = freshGraphFor(s, s.images[1].id);
    const at = (id: string) => mainChain(g.nodes, g.wires).indexOf(id);
    for (const id of ["recolor", "toneeq"]) {
      expect(g.nodes.find((n) => n.id === id)!.enabled, id).toBe(true);
      expect(at(id), id).toBeGreaterThan(0);
    }
    // The same graph adding the two by hand makes.
    const byHand = run(fresh(), { type: "add_section", title: "Recolor" }, { type: "add_section", title: "Tone Equalizer" });
    expect([...mainChain(g.nodes, g.wires)].sort()).toEqual([...chain(byHand)].sort());
    // In the order the list gives them, not the order Add seats them in.
    expect(mainChain(g.nodes, g.wires)).toEqual(["src", "exposure", "stdcolor", "recolor", "toneeq", "profile", "output"]);
    expect(g.nodes.find((n) => n.id === "recolor")!.params).toEqual(node(byHand, "recolor")!.params);
    // And the panel of a photograph opened with it lists them.
    const opened = { ...s, nodes: g.nodes, wires: g.wires };
    expect(titles(opened)).toEqual(["Source", "Exposure", "Color", "Recolor", "Tone Equalizer"]);
    // No two cards on one spot.
    const spots = new Set(g.nodes.map((n) => `${n.x},${n.y}`));
    expect(spots.size).toBe(g.nodes.length);
    // Off the list again, a new photograph starts without it.
    s = run(s, { type: "toggle_default_section", title: "Recolor" });
    expect(freshGraphFor(s, s.images[1].id).nodes.some((n) => n.id === "recolor")).toBe(false);
  });

  it("Exposure or Color off the list leaves the chain, and a new photograph's panel does not list it", () => {
    const s = run(initialState(), { type: "toggle_default_section", title: "Exposure" });
    const g = freshGraphFor(s, s.images[1].id);
    expect(g.nodes.some((n) => n.id === "exposure")).toBe(false);
    expect(mainChain(g.nodes, g.wires)).toEqual(["src", "stdcolor", "profile", "output"]);
    expect(titles({ ...s, nodes: g.nodes, wires: g.wires })).toEqual(["Source", "Color"]);
    // The template itself is never written to.
    expect(s.defaultGraph.nodes.some((n) => n.id === "exposure")).toBe(true);
  });

  it("a recipe section and a tool group can be on the list", () => {
    const s = run(initialState(), { type: "toggle_default_section", title: "Noise Reduction" }, { type: "toggle_default_section", title: "Sharpening" });
    const g = freshGraphFor(s, s.images[1].id);
    expect(g.nodes.some((n) => n.id.startsWith("dn_"))).toBe(true);
    expect(g.nodes.find((n) => n.id === "sharpening")!.isGroup).toBe(true);
    expect(titles({ ...s, nodes: g.nodes, wires: g.wires })).toEqual(expect.arrayContaining(["Noise Reduction", "Sharpening"]));
  });

  it("applies to a photograph opened for the first time and never to one that already has edits", () => {
    // The active photograph carries the sample's edits.
    const s0 = initialState();
    const s = run(s0, { type: "toggle_default_section", title: "Grain" }, { type: "toggle_default_section", title: "Exposure" });
    expect(s.nodes).toBe(s0.nodes);
    expect(s.wires).toBe(s0.wires);
    expect(node(s, "exposure")).toBeDefined();
  });

  it("an unedited photograph follows the list: the open one at once, another when it is opened", () => {
    const s0 = initialState();
    const [first, second, third] = s0.images.filter((i) => !i.edited && i.id !== s0.activeImage).map((i) => i.id);
    // Two unedited photographs are visited, and the second stays open.
    let s = run(s0, { type: "select_image", id: first }, { type: "graph_settled", id: first }, { type: "select_image", id: second }, { type: "graph_settled", id: second });
    expect(titles(s)).toEqual(["Source", "Color", "Exposure"]);
    s = run(s, { type: "toggle_default_section", title: "Grain" });
    // The open one lists it at once, with no Reset Edits and no edit made.
    expect(titles(s)).toEqual(["Source", "Exposure", "Color", "Grain"]);
    expect(node(s, "grain")!.enabled).toBe(true);
    expect(s.images.find((i) => i.id === second)!.edited).toBeFalsy();
    expect(s.undoStack.length).toBe(0);
    // The one visited before is not gone through now; it is checked when opened.
    expect(s.graphs[first].nodes.some((n) => n.id === "grain")).toBe(false);
    expect(titles(run(s, { type: "select_image", id: first }))).toEqual(["Source", "Exposure", "Color", "Grain"]);
    if (third) expect(titles(run(s, { type: "select_image", id: third }))).toEqual(["Source", "Exposure", "Color", "Grain"]);
    // The edited sample photograph it walked away from is as it was, and comes back so.
    expect(s.graphs[s0.activeImage].nodes).toBe(s0.nodes);
    expect(run(s, { type: "select_image", id: s0.activeImage }).nodes).toBe(s0.nodes);
    // Off the list, off the photograph; Exposure too; and Reset puts both back.
    s = run(s, { type: "toggle_default_section", title: "Grain" }, { type: "toggle_default_section", title: "Exposure" });
    expect(titles(s)).toEqual(["Source", "Color"]);
    s = run(s, { type: "reset_default_sections" });
    expect(titles(s)).toEqual(["Source", "Color", "Exposure"]);
  });

  it("the check on opening reads the sections, and never replaces a graph that holds work", () => {
    const s0 = initialState();
    const id = s0.images.find((i) => !i.edited && i.id !== s0.activeImage)!.id;
    const open = run(s0, { type: "select_image", id }, { type: "graph_settled", id });
    // A graph whose sections are not the list's, but which holds a setting
    // no default is born with, is someone's work whatever the catalog says.
    const worked = { ...open, prefs: { ...open.prefs, defaultSections: ["Exposure", "Color", "Grain"] } };
    const moved = open.nodes.map((n) => (n.id === "exposure" ? { ...n, params: { ...n.params, exposure: 2 } } : n));
    expect(defaultGraphRefresh(worked, id, moved, open.wires)).toBeNull();
    // Read back from disk with its keys in another order, an untouched one is still known.
    const reordered = JSON.parse(JSON.stringify(open.nodes)).map((n: Record<string, unknown>) => Object.fromEntries(Object.entries(n).reverse()));
    expect(defaultGraphRefresh(worked, id, reordered, open.wires)).not.toBeNull();
    // A graph of every list reads as aligned with its own list.
    for (const list of [["Exposure", "Color"], [], ["Color", "Grain", "Noise Reduction", "Sharpening", "Curves", "Sky Rescue"]]) {
      const then = { ...s0, prefs: { ...s0.prefs, defaultSections: list } };
      expect(defaultGraphRefresh(then, id, freshGraphFor(then, id).nodes, freshGraphFor(then, id).wires), list.join()).toBeNull();
      // And read under another list, it is replaced by that list's graph.
      const other = { ...s0, prefs: { ...s0.prefs, defaultSections: ["Exposure", "Color", "Halation"] } };
      const now = defaultGraphRefresh(other, id, freshGraphFor(then, id).nodes, freshGraphFor(then, id).wires)!;
      expect(mainChain(now.nodes, now.wires), list.join()).toEqual(mainChain(freshGraphFor(other, id).nodes, freshGraphFor(other, id).wires));
    }
    // An edit made, the photograph is the user's.
    const edited = run(open, { type: "add_section", title: "Curves" });
    expect(edited.images.find((i) => i.id === id)!.edited).toBe(true);
    const after = run(edited, { type: "toggle_default_section", title: "Grain" });
    expect(after.nodes).toBe(edited.nodes);
    const away = run(after, { type: "select_image", id: s0.activeImage }, { type: "select_image", id });
    expect(away.nodes).toBe(edited.nodes);
  });

  it("Reset Edits puts a photograph back to the Default Graph", () => {
    let s = run(initialState(), { type: "toggle_default_section", title: "Grain" });
    s = run(s, { type: "reset_image_edits", id: s.activeImage });
    expect(titles(s)).toEqual(["Source", "Exposure", "Color", "Grain"]);
    expect(node(s, "grain")!.enabled).toBe(true);
    expect(s.images.find((i) => i.id === s.activeImage)!.edited).toBe(false);
  });

  it("the list's order is the chain's order and the panel's, once it is not Heeler's own", () => {
    let s = initialState();
    const id = s.images.find((i) => !i.edited && i.id !== s.activeImage)!.id;
    expect(s.prefs.defaultSections).toEqual(["Exposure", "Color", "Tone Profile"]);
    // Heeler's own list reads Exposure, Color, and its graph is the template as it always was.
    let g = freshGraphFor(s, id);
    expect(defaultGraphOf(s)).toBe(s.defaultGraph);
    expect(mainChain(g.nodes, g.wires)).toEqual(["src", "stdcolor", "exposure", "profile", "output"]);
    // The owner's four, in the order they put them.
    s = run(s, { type: "toggle_default_section", title: "Color" }, { type: "toggle_default_section", title: "Curves" });
    s = run(s, { type: "move_default_section", title: "Tone Equalizer", to: 0 }, { type: "move_default_section", title: "Color Tune", to: 1 });
    expect(s.prefs.defaultSections).toEqual(["Tone Equalizer", "Color Tune", "Exposure", "Tone Profile", "Curves"]);
    g = freshGraphFor(s, id);
    // Curves, which reads the finished picture, went in below the tone profile's row.
    expect(mainChain(g.nodes, g.wires)).toEqual(["src", "toneeq", "colorconsole", "exposure", "profile", "curves", "output"]);
    expect(titles({ ...s, nodes: g.nodes, wires: g.wires })).toEqual(["Source", "Tone Equalizer", "Color Tune", "Exposure", "Curves"]);
    // The cards run left to right in that order.
    const x = (nid: string) => g.nodes.find((n) => n.id === nid)!.x;
    expect(x("toneeq")).toBeLessThan(x("colorconsole"));
    expect(x("colorconsole")).toBeLessThan(x("exposure"));
    // A photograph opened with it is unedited and holds exactly that.
    const opened = run(s, { type: "select_image", id }, { type: "graph_settled", id });
    expect(chain(opened)).toEqual(["src", "toneeq", "colorconsole", "exposure", "profile", "curves", "output"]);
  });

  it("the tone profile has a row of its own: it runs where the row is, and the row cannot leave", () => {
    let s = run(initialState(), { type: "move_default_section", title: "Curves", to: 0 });
    const id = s.images[1].id;
    const ran = (st: typeof s) => {
      const g = freshGraphFor(st, id);
      return mainChain(g.nodes, g.wires);
    };
    // The order shown is the order run, the profile included.
    expect(s.prefs.defaultSections).toEqual(["Curves", "Exposure", "Color", "Tone Profile"]);
    expect(ran(s)).toEqual(["src", "curves", "exposure", "stdcolor", "profile", "output"]);
    s = run(s, { type: "move_default_section", title: "Tone Profile", to: 1 });
    expect(s.prefs.defaultSections).toEqual(["Curves", "Tone Profile", "Exposure", "Color"]);
    expect(ran(s)).toEqual(["src", "curves", "profile", "exposure", "stdcolor", "output"]);
    // The row is not a section to take out.
    expect(run(s, { type: "toggle_default_section", title: "Tone Profile" })).toBe(s);
    // A section put in goes to its own side of the profile's row: last above it, or last of all when it reads the finished picture.
    const grown = run(initialState(), { type: "toggle_default_section", title: "Grain" }, { type: "toggle_default_section", title: "Levels" }, { type: "toggle_default_section", title: "Fog" });
    expect(grown.prefs.defaultSections).toEqual(["Exposure", "Color", "Grain", "Fog", "Tone Profile", "Levels"]);
    const mid = run(initialState(), { type: "move_default_section", title: "Tone Profile", to: 0 }, { type: "toggle_default_section", title: "Grain" }, { type: "toggle_default_section", title: "Curves" });
    expect(mid.prefs.defaultSections).toEqual(["Grain", "Tone Profile", "Exposure", "Color", "Curves"]);
    // A list kept before the row existed gets it where the profile ran then.
    const old = (list: string[]) => run(initialState(), { type: "set_prefs", prefs: { defaultSections: list } }).prefs.defaultSections;
    expect(old(["Exposure", "Curves", "Color"])).toEqual(["Exposure", "Tone Profile", "Curves", "Color"]);
    expect(old(["Color", "Grain"])).toEqual(["Color", "Grain", "Tone Profile"]);
    // An unedited open photograph follows the row alone being moved.
    const open0 = initialState();
    const oid = open0.images.find((i) => !i.edited && i.id !== open0.activeImage)!.id;
    const open = run(open0, { type: "select_image", id: oid }, { type: "graph_settled", id: oid }, { type: "move_default_section", title: "Tone Profile", to: 0 });
    expect(chain(open)).toEqual(["src", "profile", "exposure", "stdcolor", "output"]);
    expect(titles(open)).toEqual(["Source", "Exposure", "Color"]);
  });

  it("a recipe's block, a tool group and the Depth Map move whole, and the Depth Map keeps ahead of what reads it", () => {
    let s = initialState();
    const id = s.images[1].id;
    s = run(s, { type: "reset_default_sections" });
    for (const [to, title] of ["Noise Reduction", "Fog", "Depth Map"].entries()) s = run(s, { type: "move_default_section", title, to });
    for (const title of ["Sharpening", "Sky Rescue"]) s = run(s, { type: "toggle_default_section", title });
    s = run(s, { type: "move_default_section", title: "Exposure", to: 99 });
    // The Depth Map put below Fog settles above it.
    expect(s.prefs.defaultSections).toEqual(["Noise Reduction", "Depth Map", "Fog", "Color", "Sharpening", "Tone Profile", "Sky Rescue", "Exposure"]);
    const g = freshGraphFor(s, id);
    expect(mainChain(g.nodes, g.wires)).toEqual(["src", "dn_luma", "dn_luma_nr", "dn_join", "depthmap", "fog", "stdcolor", "sharpening", "profile", "sky_if", "exposure", "output"]);
    // The block's side branch reads the step now ahead of it, and Fog still reads the map's plane.
    expect(g.wires.some((w) => w.from === "src" && w.to === "dn_color")).toBe(true);
    expect(g.wires.some((w) => w.from === "depthmap" && w.fromPort === "depth" && w.to === "fog")).toBe(true);
    // Nothing reads a step that runs after it.
    const seat = new Map(mainChain(g.nodes, g.wires).map((nid, i) => [nid, i]));
    for (const w of g.wires) {
      const from = seat.get(w.from);
      const to = seat.get(w.to);
      if (from !== undefined && to !== undefined) expect(from, `${w.from}->${w.to}`).toBeLessThan(to);
    }
    // Fog on its own brings the Depth Map with it, upstream.
    const fog = run(initialState(), { type: "toggle_default_section", title: "Fog" });
    const f = freshGraphFor(fog, id);
    expect(mainChain(f.nodes, f.wires)).toEqual(["src", "depthmap", "exposure", "stdcolor", "fog", "profile", "output"]);
  });

  it("an unedited open photograph follows a reorder at once; an old settings file's order key is dropped", () => {
    const s0 = initialState();
    const id = s0.images.find((i) => !i.edited && i.id !== s0.activeImage)!.id;
    const open = run(s0, { type: "select_image", id }, { type: "graph_settled", id });
    expect(chain(open)).toEqual(["src", "stdcolor", "exposure", "profile", "output"]);
    const swapped = run(open, { type: "move_default_section", title: "Grain", to: 0 });
    expect(swapped.prefs.defaultSections).toEqual(["Grain", "Exposure", "Color", "Tone Profile"]);
    expect(chain(swapped)).toEqual(["src", "grain", "exposure", "stdcolor", "profile", "output"]);
    expect(titles(swapped)).toEqual(["Source", "Grain", "Exposure", "Color"]);
    expect(swapped.images.find((i) => i.id === id)!.edited).toBeFalsy();
    // A move that changes nothing is nothing.
    expect(run(swapped, { type: "move_default_section", title: "Grain", to: 0 })).toBe(swapped);
    // Reset puts Heeler's own back, and the photograph follows.
    const back = run(swapped, { type: "reset_default_sections" });
    expect(back.prefs.defaultSections).toEqual(["Exposure", "Color", "Tone Profile"]);
    expect(chain(back)).toEqual(["src", "stdcolor", "exposure", "profile", "output"]);
    // Add on a photograph whose chain runs in another order still seats geometry ahead of both.
    const cropped = run(swapped, { type: "add_section", title: "Geometry" });
    expect(chain(cropped).slice(0, 2)).toEqual(["src", "crop"]);
    // Junk in a hand-edited list is dropped, and a key this build does not keep is not carried.
    const loaded = run(s0, { type: "set_prefs", prefs: { defaultSections: ["Color", "Nope", "Exposure", "Color"], defaultSectionOrder: ["Lens"] } as never });
    expect(loaded.prefs.defaultSections).toEqual(["Color", "Exposure", "Tone Profile"]);
    expect("defaultSectionOrder" in loaded.prefs).toBe(false);
  });

  it("Preferences: two columns, the Default Graph on the left in order, every other section by name on the right", () => {
    function Harness() {
      const [state, dispatch] = useReducer(reduce, reduce(initialState(), { type: "open_prefs", landing: "default-graph" }));
      return (
        <>
          <Preferences state={state} dispatch={dispatch} />
          <output data-testid="chosen">{state.prefs.defaultSections.join(",")}</output>
        </>
      );
    }
    render(<Harness />);
    const col = (id: string) => Array.from(screen.getByTestId(id).querySelectorAll("[data-row]")).map((el) => el.getAttribute("data-row")!);
    const slug = (t: string) => t.toLowerCase().replace(/[^a-z]+/g, "-");
    expect(col("prefs-default-in")).toEqual(["Exposure", "Color", "Tone Profile"]);
    expect(screen.getByTestId("prefs-default-in").textContent).toContain("Source");
    // Every other section is on the right, by name, and none is in both.
    const others = SECTIONS.filter((x) => !x.hideToggle && !["Exposure", "Color"].includes(x.title)).map((x) => x.title);
    expect(col("prefs-default-out")).toEqual([...others].sort((x, y) => x.localeCompare(y)));
    // No switches: a section is in one column or the other.
    expect(screen.getByTestId("prefs-default-graph").querySelectorAll('[role="switch"]').length).toBe(0);
    // Rows are tinted alternately and ruled off, in both columns.
    for (const [first, second] of [col("prefs-default-in"), col("prefs-default-out")]) {
      const a = screen.getByTestId(`prefs-default-${slug(first)}`);
      const b = screen.getByTestId(`prefs-default-${slug(second)}`);
      expect(a.style.background).not.toBe(b.style.background);
      expect(a.style.borderBottom).toMatch(/1px solid/);
    }
    expect(screen.getByTestId("prefs-default-graph-reset")).toBeDisabled();
    // Its button brings a section across, to the end of the sections, ahead of the tone profile's row.
    fireEvent.click(screen.getByTestId("prefs-default-add-recolor"));
    expect(col("prefs-default-in")).toEqual(["Exposure", "Color", "Recolor", "Tone Profile"]);
    expect(col("prefs-default-out")).not.toContain("Recolor");
    // The arrows move it; the ends are disabled.
    expect(screen.getByTestId("prefs-default-up-exposure")).toBeDisabled();
    expect(screen.getByTestId("prefs-default-down-tone-profile")).toBeDisabled();
    // The tone profile's row moves like the others and has nothing to take it out or fold it.
    expect(screen.queryByTestId("prefs-default-remove-tone-profile")).toBeNull();
    expect(screen.queryByTestId("prefs-default-fold-tone-profile")).toBeNull();
    expect(screen.getByTestId("prefs-default-tone-profile").textContent).toContain("Always included");
    // Nothing is on the unusual side of it yet, and nothing says so.
    expect(screen.queryByTestId("prefs-default-graph-warning")).toBeNull();
    expect(screen.queryByTestId("prefs-default-off-recolor")).toBeNull();
    // A section made for the scene's light put below it is marked, and named under the columns.
    fireEvent.click(screen.getByTestId("prefs-default-down-recolor"));
    expect(col("prefs-default-in")).toEqual(["Exposure", "Color", "Tone Profile", "Recolor"]);
    expect(screen.getByTestId("prefs-default-off-recolor").textContent).toBe("Usually above Tone Profile");
    expect(screen.getByTestId("prefs-default-graph-warning").textContent).toContain("Recolor is on the unusual side of the Tone Profile");
    // One made for the finished picture is marked above it, and not below it.
    fireEvent.click(screen.getByTestId("prefs-default-add-curves"));
    expect(screen.queryByTestId("prefs-default-off-curves")).toBeNull();
    fireEvent.click(screen.getByTestId("prefs-default-up-tone-profile"));
    fireEvent.click(screen.getByTestId("prefs-default-up-tone-profile"));
    fireEvent.click(screen.getByTestId("prefs-default-up-curves"));
    fireEvent.click(screen.getByTestId("prefs-default-up-curves"));
    fireEvent.click(screen.getByTestId("prefs-default-up-curves"));
    fireEvent.click(screen.getByTestId("prefs-default-up-curves"));
    expect(col("prefs-default-in")).toEqual(["Curves", "Tone Profile", "Exposure", "Color", "Recolor"]);
    expect(screen.getByTestId("prefs-default-off-curves").textContent).toBe("Usually below Tone Profile");
    expect(screen.getByTestId("prefs-default-graph-warning").textContent).toContain("Curves, Exposure, Color and Recolor are on the unusual side");
    // Put back as they were.
    fireEvent.click(screen.getByTestId("prefs-default-remove-curves"));
    fireEvent.click(screen.getByTestId("prefs-default-down-tone-profile"));
    fireEvent.click(screen.getByTestId("prefs-default-down-tone-profile"));
    fireEvent.click(screen.getByTestId("prefs-default-down-tone-profile"));
    expect(col("prefs-default-in")).toEqual(["Exposure", "Color", "Recolor", "Tone Profile"]);
    expect(screen.queryByTestId("prefs-default-graph-warning")).toBeNull();
    fireEvent.click(screen.getByTestId("prefs-default-up-recolor"));
    expect(col("prefs-default-in")).toEqual(["Exposure", "Recolor", "Color", "Tone Profile"]);
    fireEvent.click(screen.getByTestId("prefs-default-down-exposure"));
    expect(col("prefs-default-in")).toEqual(["Recolor", "Exposure", "Color", "Tone Profile"]);
    // The handle drags: within the left column to a place, from the right in, and from the left out.
    const place = () => {
      screen.getByTestId("prefs-default-in").querySelectorAll("[data-row]").forEach((el, i) => ((el as HTMLElement).getBoundingClientRect = () => ({ top: i * 30, height: 30, bottom: i * 30 + 30, left: 0, right: 300, width: 300, x: 0, y: i * 30, toJSON: () => ({}) })));
      screen.getByTestId("prefs-default-out").getBoundingClientRect = () => ({ top: 0, height: 900, bottom: 900, left: 320, right: 620, width: 300, x: 320, y: 0, toJSON: () => ({}) });
    };
    const dragTo = (title: string, clientX: number, clientY: number) => {
      place();
      const h = screen.getByTestId(`prefs-default-handle-${slug(title)}`);
      // jsdom's pointer events carry no coordinates of their own.
      const at = (type: string, x: number, y: number) => fireEvent(h, new MouseEvent(type, { bubbles: true, button: 0, clientX: x, clientY: y }));
      at("pointerdown", 5, 5);
      at("pointermove", clientX, clientY);
      at("pointerup", clientX, clientY);
    };
    dragTo("Color", 10, 2);
    expect(col("prefs-default-in")).toEqual(["Color", "Recolor", "Exposure", "Tone Profile"]);
    dragTo("Grain", 10, 40);
    expect(col("prefs-default-in")).toEqual(["Color", "Grain", "Recolor", "Exposure", "Tone Profile"]);
    dragTo("Recolor", 400, 200);
    expect(col("prefs-default-in")).toEqual(["Color", "Grain", "Exposure", "Tone Profile"]);
    // Dragged across, the tone profile's row stays where it was.
    dragTo("Tone Profile", 400, 200);
    expect(col("prefs-default-in")).toEqual(["Color", "Grain", "Exposure", "Tone Profile"]);
    expect(col("prefs-default-out")).toContain("Recolor");
    // Each row on the left says how it starts, and its button turns that over.
    const fold = screen.getByTestId("prefs-default-fold-grain");
    expect(fold.textContent).toBe("Expanded");
    expect(fold.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(fold);
    expect(screen.getByTestId("prefs-default-fold-grain").textContent).toBe("Collapsed");
    expect(screen.getByTestId("prefs-default-fold-grain").getAttribute("aria-pressed")).toBe("false");
    expect(screen.queryByTestId("prefs-default-fold-recolor")).toBeNull();
    // Its button takes one out, and Reset puts Heeler's own back.
    fireEvent.click(screen.getByTestId("prefs-default-remove-grain"));
    expect(screen.getByTestId("chosen").textContent).toBe("Color,Exposure,Tone Profile");
    fireEvent.click(screen.getByTestId("prefs-default-graph-reset"));
    expect(screen.getByTestId("chosen").textContent).toBe("Exposure,Color,Tone Profile");
    expect(screen.getByTestId("prefs-default-graph-reset")).toBeDisabled();
    // The pinned and hidden toggles are gone with the old list.
    expect(screen.queryByTestId("prefs-sections")).toBeNull();
    expect(screen.queryByTestId("prefs-section-pin-curves")).toBeNull();
  });

  it("an unedited RAW that has been through a save and a load still follows the list, by the open photograph and on opening", () => {
    let s = initialState();
    const id = s.images.find((i) => !i.edited && i.id !== s.activeImage)!.id;
    s = { ...s, images: s.images.map((i) => (i.id === id ? { ...i, name: "P1286322.RW2" } : i)) };
    s = run(s, { type: "select_image", id }, { type: "graph_settled", id });
    // What the desktop wrote for it, read back: the load brings the frame's nodes up to date.
    const saved = JSON.parse(JSON.stringify({ nodes: s.nodes, wires: s.wires }));
    s = run(s, { type: "replace_graph", nodes: saved.nodes, wires: saved.wires } as never);
    expect(JSON.stringify(s.nodes.find((n) => n.id === "profile"))).not.toBe(JSON.stringify(freshGraphFor(s, id).nodes.find((n) => n.id === "profile")));
    // The owner's change with that photograph open: Exposure, Curves, Color.
    const live = run(s, { type: "move_default_section", title: "Curves", to: 1 });
    expect(live.prefs.defaultSections).toEqual(["Exposure", "Curves", "Color", "Tone Profile"]);
    expect(titles(live)).toEqual(["Source", "Exposure", "Curves", "Color"]);
    expect(live.images.find((i) => i.id === id)!.edited).toBeFalsy();
    // The frame it held is kept, not rebuilt.
    expect(live.nodes.find((n) => n.id === "profile")).toMatchObject({ ...s.nodes.find((n) => n.id === "profile")!, x: expect.any(Number), y: expect.any(Number) });
    // And the same file read when the list had already changed.
    const later = { ...s, prefs: live.prefs };
    const now = defaultGraphRefresh(later, id, saved.nodes, saved.wires)!;
    expect(mainChain(now.nodes, now.wires)).toEqual(["src", "exposure", "curves", "stdcolor", "profile", "output"]);
    // A section's own setting moved is work, and stays.
    const worked = saved.nodes.map((n: { id: string; params: Record<string, number> }) => (n.id === "exposure" ? { ...n, params: { ...n.params, exposure: 1 } } : n));
    expect(defaultGraphRefresh(later, id, worked, saved.wires)).toBeNull();
  });

  it("an unedited photograph saved before the Depth preferences changed still follows the list", () => {
    const s0 = run(initialState(), { type: "toggle_default_section", title: "Fog" });
    const id = s0.images.find((i) => !i.edited && i.id !== s0.activeImage)!.id;
    const s = run(s0, { type: "select_image", id }, { type: "graph_settled", id });
    const saved = { nodes: s.nodes, wires: s.wires };
    const old = node(s, "depthmap")!;
    expect(old.textParams?.model).toBe("v2_small");
    // Another model, size, edges and flatten, then the list itself.
    const prefs = { ...s.prefs, depthModel: "da3_mono_large" as const, depthSize: 1036, depthEdges: 10, depthFlatten: 0 };
    const later = run({ ...s, prefs }, { type: "toggle_default_section", title: "Grain" });
    expect(titles(later)).toContain("Grain");
    const now = defaultGraphRefresh(later, id, saved.nodes, saved.wires)!;
    const born = freshGraphFor(later, id).nodes.find((n) => n.id === "depthmap")!;
    const map = now.nodes.find((n) => n.id === "depthmap")!;
    expect(map.textParams?.model).toBe("da3_mono_large");
    expect(map.params).toEqual(born.params);
    expect(map.params).not.toEqual(old.params);
    // A setting that is no preference's, moved, is work, and stays.
    const worked = saved.nodes.map((n) => (n.id === "fog" ? { ...n, params: { ...n.params, density: 77 } } : n));
    expect(defaultGraphRefresh(later, id, worked, saved.wires)).toBeNull();
  });

  it("a section of the Default Graph starts expanded or collapsed as Preferences has it, while the photograph is unedited", () => {
    const s0 = initialState();
    const [id, other] = s0.images.filter((i) => !i.edited && i.id !== s0.activeImage).map((i) => i.id);
    // Curves is one the panel folds by default; in the Default Graph it starts expanded.
    let s = run(s0, { type: "move_default_section", title: "Curves", to: 1 });
    expect(s0.sectionsClosed).toContain("Curves");
    s = run(s, { type: "select_image", id }, { type: "graph_settled", id });
    expect(s.sectionsClosed).not.toContain("Curves");
    expect(s.sectionsClosed).toContain("Source");
    // Set to start collapsed: the open unedited photograph folds it at once, and the next one opens so.
    s = run(s, { type: "toggle_default_section_fold", title: "Curves" });
    expect(s.prefs.defaultSectionsFolded).toEqual(["Curves"]);
    expect(s.sectionsClosed).toContain("Curves");
    expect(s.sectionsClosed).not.toContain("Exposure");
    s = run(s, { type: "toggle_section", title: "Curves" } as never, { type: "select_image", id: other }, { type: "graph_settled", id: other });
    expect(s.sectionsClosed).toContain("Curves");
    // Once the photograph is edited, its folds are the user's: opening it changes none.
    s = run(s, { type: "set_param", id: "exposure", param: "exposure", value: 0.5 });
    expect(s.images.find((i) => i.id === other)!.edited).toBe(true);
    const mine = { ...s, sectionsClosed: ["Exposure"] };
    const away = run(mine, { type: "select_image", id: s0.activeImage }, { type: "select_image", id: other });
    expect(away.sectionsClosed).toEqual(["Exposure"]);
    // Reset Edits folds it the default's way again; Reset in Preferences clears the setting.
    const reset = run(mine, { type: "reset_image_edits", id: other });
    expect(reset.sectionsClosed).toContain("Curves");
    expect(reset.sectionsClosed).not.toContain("Exposure");
    expect(run(s, { type: "reset_default_sections" }).prefs.defaultSectionsFolded).toEqual([]);
  });

  it("Reset in Preferences puts Heeler's own back", () => {
    const s = run(initialState(), { type: "toggle_default_section", title: "Grain" }, { type: "toggle_default_section", title: "Color" }, { type: "reset_default_sections" });
    expect(s.prefs.defaultSections).toEqual(["Exposure", "Color", "Tone Profile"]);
    expect(defaultGraphOf(s)).toBe(s.defaultGraph);
  });
});

describe("pinned and hidden sections are gone", () => {
  it("an old settings file that names them loads cleanly, and they are not written back", () => {
    const old = { pinnedSections: ["Curves", "Relight"], hiddenSections: ["Halation"], expandSectionOnEnable: true } as never;
    const s = run(initialState(), { type: "set_prefs", prefs: old });
    expect(s.prefs.expandSectionOnEnable).toBe(true);
    expect("pinnedSections" in s.prefs).toBe(false);
    expect("hiddenSections" in s.prefs).toBe(false);
    expect(s.prefs.defaultSections).toEqual(["Exposure", "Color", "Tone Profile"]);
    // A section that was hidden is listed when the photograph holds it.
    const withHalation = run({ ...s, nodes: structuredClone(NEUTRAL_NODES), wires: structuredClone(NEUTRAL_WIRES) }, { type: "add_section", title: "Halation" });
    expect(titles(withHalation)).toContain("Halation");
  });

  it("a hand-edited Default Graph is kept to titles, once each", () => {
    const s = run(initialState(), { type: "set_prefs", prefs: { defaultSections: ["Grain", 7, "Grain", "Color"] as never } });
    expect(s.prefs.defaultSections).toEqual(["Grain", "Color", "Tone Profile"]);
    const broken = run(initialState(), { type: "set_prefs", prefs: { defaultSections: "all" as never } });
    expect(broken.prefs.defaultSections).toEqual(["Exposure", "Color", "Tone Profile"]);
  });

  it("a saved layout that carries the old filter restores without it", () => {
    const s = run(initialState(), { type: "restore_layout", layout: { sectionFilter: "pinned", ribbonOpen: false } as never });
    expect(s.ribbonOpen).toBe(false);
    expect("sectionFilter" in s).toBe(false);
  });
});

describe("photographs edited before", () => {
  it("open with every section they use present: on, or edited and switched off", () => {
    // The sample session's photograph, as a graph saved by an older build.
    const s = initialState();
    const shown = new Set(titles(s));
    for (const x of SECTIONS) {
      const own = x.node(s);
      if (own && s.nodes.some((n) => n.id === own.id)) expect(shown.has(x.title), x.title).toBe(true);
    }
    // Switched off with its settings kept: still there.
    const off = run(s, { type: "set_param", id: "grain", param: "intensity", value: 30 }, { type: "set_category", title: "Grain", on: false });
    expect(node(off, "grain")!.enabled).toBe(false);
    expect(titles(off)).toContain("Grain");
    // Listing reads the graph and changes nothing in it: the picture is
    // the one saved.
    const before = JSON.stringify([s.nodes, s.wires]);
    expect(panelEntries(s).entries.length).toBeGreaterThan(10);
    expect(JSON.stringify([s.nodes, s.wires])).toBe(before);
  });
});

describe("what reaches for a section that is not there adds it", () => {
  it("a preset that carries a section's node", () => {
    const made = run(fresh(), { type: "add_section", title: "Grain" }, { type: "set_param", id: "grain", param: "intensity", value: 35 });
    const target = fresh();
    expect(titles(target)).not.toContain("Grain");
    const applied = run(target, { type: "apply_preset", preset: { schema: 1, name: "Grainy", nodes: made.nodes, wires: made.wires } });
    expect(node(applied, "grain")!.params.intensity).toBe(35);
    expect(titles(applied)).toContain("Grain");
  });

  it("a paste of settings", () => {
    const made = run(fresh(), { type: "add_section", title: "Vignette" }, { type: "copy_edits" });
    const pasted = run({ ...made, nodes: structuredClone(NEUTRAL_NODES), wires: structuredClone(NEUTRAL_WIRES) }, { type: "paste_edits" });
    expect(titles(pasted)).toContain("Vignette");
  });

  it("a linked photograph: a section added to one is in the other's graph", () => {
    const s0 = fresh();
    const other = s0.images.find((i) => i.id !== s0.activeImage)!.id;
    const linked = run(
      s0,
      { type: "set_link_group", ids: [s0.activeImage, other], group: "link_t" },
      { type: "stash_graphs", graphs: { [other]: { nodes: structuredClone(NEUTRAL_NODES), wires: structuredClone(NEUTRAL_WIRES) } } },
    );
    const added = run(linked, { type: "add_section", title: "Grain" });
    const theirs = added.graphs[other];
    expect(theirs.nodes.some((n) => n.id === "grain")).toBe(true);
    expect(titles({ ...added, nodes: theirs.nodes, wires: theirs.wires })).toContain("Grain");
  });

  it("a write to a dial of a deleted Exposure or Color builds it back", () => {
    const gone = run(fresh(), { type: "delete_section", title: "Exposure", ids: ["exposure"] });
    // The stand-in a hotkey or a preset's write lands on.
    const seat = toolNode(gone, "adj")!;
    expect(seat.id).toBe("exposure");
    expect(gone.nodes.some((n) => n.id === seat.id)).toBe(false);
    const written = run(gone, { type: "set_param", id: seat.id, param: "exposure", value: 0.5 });
    expect(node(written, "exposure")!.params.exposure).toBe(0.5);
    expect(titles(written)).toEqual(["Source", "Color", "Exposure"]);
    // A write that says nothing conjures nothing.
    expect(run(gone, { type: "set_param", id: seat.id, param: "exposure", value: 0 }).nodes.some((n) => n.id === "exposure")).toBe(false);
  });

  it("Find a Control and the assistant's landing: the section is added on the way", () => {
    const s0 = fresh();
    expect(sectionHeld(s0, "Fog")).toBe(false);
    const landed = run(s0, { type: "flash_control", section: "Fog", param: "density", ensure: true, layerTool: "fog" });
    expect(node(landed, "fog")!.enabled).toBe(true);
    expect(landed.controlFlash).toEqual({ section: "Fog", param: "density" });
    expect(titles(landed)).toContain("Fog");
    // One that is there is only pointed at.
    const again = run(landed, { type: "flash_control", section: "Fog", param: "density", ensure: true, layerTool: "fog" });
    expect(again.nodes).toBe(landed.nodes);
    expect(again.undoStack.length).toBe(landed.undoStack.length);
    // A landing that does not ask (a node already in the graph) adds nothing.
    expect(run(s0, { type: "flash_control", section: "Fog", param: null }).nodes).toBe(s0.nodes);
    // Find a Control asks.
    const got: Command[] = [];
    render(<FindControl state={run(s0, { type: "toggle_find_control" })} dispatch={(c) => got.push(c)} />);
    fireEvent.change(screen.getByTestId("find-control-input"), { target: { value: "blade" } });
    fireEvent.click(screen.getByTestId("find-hit-0"));
    expect(got.find((c) => c.type === "flash_control")).toMatchObject({ section: "Depth of Field", ensure: true });
    expect(got.reduce(reduce, s0).nodes.some((n) => n.id === "dof")).toBe(true);
  });
});

describe("Adjust by Key and the tour", () => {
  it("the keyboard's letters go to the sections the panel lists, in its order", () => {
    const s = fresh();
    expect(navSections(s).map((g) => g.section)).toEqual(["Source", "Color", "Exposure"]);
    expect(navSections(s).some((g) => g.section === "Grain")).toBe(false);
    const added = run(s, { type: "add_section", title: "Grain" });
    const groups = navSections(added).map((g) => g.section);
    expect(groups).toContain("Grain");
    expect(groups).toEqual(visibleSections(added).map((x) => x.title).filter((t) => groups.includes(t)));
    // Deleted, its letter goes with it.
    const gone = run(added, { type: "delete_section", title: "Grain", ids: ["grain"] });
    expect(navSections(gone).some((g) => g.section === "Grain")).toBe(false);
    // An off section that is listed keeps its one target, the switch.
    const off = run(added, { type: "set_category", title: "Grain", on: false });
    expect(navSections(off).find((g) => g.section === "Grain")!.targets.map((t) => t.kind)).toEqual(["switch"]);
  });

  it("a tour stop for a section the photograph does not hold points at Add, and never edits", () => {
    const stop = TOUR_STOPS.find((x) => x.id === "section.grain")!;
    const s = fresh();
    expect(stop.target(s, {} as never)).toEqual(['[data-testid="section-add"]']);
    expect(stop.open!(s)).toEqual([]);
    expect(stop.way!(s)).toMatch(/Add/);
    expect(stop.done.kind === "state" && stop.done.test(s, s, {} as never)).toBe(false);
    // Once it is there, the stop is the section's own header.
    const added = run(s, { type: "add_section", title: "Grain" });
    expect(stop.target(added, {} as never)).toEqual(['[data-testid="collapse-grain"]', '[data-section="Grain"]']);
    expect(stop.open!(added)).toEqual([{ type: "open_section", title: "Grain" }]);
    expect(stop.done.kind === "state" && stop.done.test(added, s, {} as never)).toBe(true);
    // Its controls are stops only while it is there.
    const dial = TOUR_STOPS.find((x) => x.id === "control.grain.intensity")!;
    expect(dial.present!(s)).toBe(false);
    expect(dial.present!(added)).toBe(true);
  });
});

describe("a Develop layer starts with no sections", () => {
  const layered = () => run(fresh(), { type: "add_layer", maskType: "brush" });

  it("a new layer lists none of the layer's sections, and builds no tool node", () => {
    const s = layered();
    const layer = layersOf(s)[0];
    expect(s.activeLayer).toBe(layer.id);
    // The layer is its mask and its own adjustment node, off and neutral.
    expect(s.nodes.filter((n) => n.id.startsWith("layer_1_")).map((n) => n.id).sort()).toEqual(["layer_1_adj", "layer_1_mask"]);
    expect(node(s, layer.id)!.enabled).toBe(false);
    expect(layerExposureListed(node(s, layer.id))).toBe(false);
    // Only what belongs to the whole photograph is listed.
    expect(panelEntries(s).entries.every((e) => e.kind === "section" && !e.sec.layerTool)).toBe(true);
    expect(titles(s)).toEqual(["Source"]);
    render(<SimplePanel state={s} dispatch={(() => {}) as never} />);
    expect(listed()).toEqual(["Source"]);
    expect(screen.getByTestId("layer-sections-empty")).toBeInTheDocument();
    for (const absent of ["exposure", "color", "curves", "detail"]) expect(screen.queryByTestId(`toggle-${absent}`), absent).toBeNull();
  });

  it("Add puts a section on the layer: its own copy, behind the mask, switched on, and Base is untouched", () => {
    const box = panel(layered());
    fireEvent.click(screen.getByTestId("section-add"));
    // A section that belongs to the whole photograph is not offered to a layer.
    expect(screen.getByTestId("section-add-geometry")).toBeDisabled();
    expect(screen.getByTestId("section-add-geometry").getAttribute("data-state")).toBe("base");
    fireEvent.click(screen.getByTestId("section-add-curves"));
    const copy = node(box.s, "layer_1_curves")!;
    expect(copy.enabled).toBe(true);
    expect(box.s.wires.some((w) => w.from === "layer_1_mask" && w.to === copy.id && w.toPort === "mask")).toBe(true);
    expect(chain(box.s)).toContain("layer_1_curves");
    expect(node(box.s, "curves")).toBeUndefined();
    expect(listed()).toEqual(["Source", "Curves"]);
    expect(screen.getByTestId("scope-curves").getAttribute("data-scope")).toBe("layer");
    expect(screen.queryByTestId("layer-sections-empty")).toBeNull();
    // Base still lists what Base holds.
    const base = run(box.s, { type: "set_active_layer", id: null });
    expect(titles(base)).toEqual(["Source", "Color", "Exposure"]);
  });

  it("Exposure on a layer is the layer's own node: added it is listed, off it stays, deleted it is as the layer was born", () => {
    const s0 = layered();
    const id = s0.activeLayer!;
    const added = run(s0, { type: "add_section", title: "Exposure", layerTool: "adj" });
    expect(node(added, id)).toMatchObject({ enabled: true, listed: true });
    expect(titles(added)).toEqual(["Source", "Exposure"]);
    expect(added.undoStack.length).toBe(s0.undoStack.length + 1);
    // Switched off at neutral it is still the layer's section.
    const off = run(added, { type: "set_enabled", id, enabled: false });
    expect(titles(off)).toContain("Exposure");
    // Deleted: the node stays (it is the layer), off, neutral, unlisted.
    const moved = run(added, { type: "set_param", id, param: "exposure", value: 0.7 });
    const cmd = sectionDeleteCommand(moved, panelEntries(moved).entries.find((e) => e.title === "Exposure")!)!;
    const gone = run(moved, cmd);
    expect(node(gone, id)).toBeDefined();
    expect(node(gone, id)!.enabled).toBe(false);
    expect(node(gone, id)!.params.exposure).toBe(0);
    expect(node(gone, id)!.listed).toBeUndefined();
    expect(layersOf(gone)).toHaveLength(1);
    expect(titles(gone)).toEqual(["Source"]);
    expect(run(gone, { type: "undo" }).nodes.find((n) => n.id === id)!.params.exposure).toBe(0.7);
  });

  it("a layer made before this, with its exposure on or moved, lists Exposure", () => {
    const s0 = layered();
    const id = s0.activeLayer!;
    const edit = (patch: Partial<NodeCard>): State => ({ ...s0, nodes: s0.nodes.map((n) => (n.id === id ? { ...n, ...patch } : n)) });
    expect(titles(edit({ enabled: true }))).toContain("Exposure");
    expect(titles(edit({ params: { ...node(s0, id)!.params, shadows: 20 } }))).toContain("Exposure");
    expect(titles(edit({}))).not.toContain("Exposure");
  });

  it("deleting a layer's section takes its copy out and closes the layer's chain", () => {
    const s = run(layered(), { type: "add_section", title: "Curves", layerTool: "curves" }, { type: "add_section", title: "Grain", layerTool: "grain" });
    expect(titles(s)).toEqual(["Source", "Curves", "Grain"]);
    const gone = run(s, sectionDeleteCommand(s, panelEntries(s).entries.find((e) => e.title === "Curves")!)!);
    expect(node(gone, "layer_1_curves")).toBeUndefined();
    expect(node(gone, "layer_1_grain")).toBeDefined();
    expect(chain(gone)).toContain("layer_1_grain");
    expect(chain(gone)[0]).toBe("src");
    expect(gone.wires.every((w) => node(gone, w.from) && node(gone, w.to))).toBe(true);
  });

  it("a layer can be added to a photograph whose Exposure was deleted", () => {
    const s = run(fresh(), { type: "delete_section", title: "Exposure", ids: ["exposure"] }, { type: "add_layer", maskType: "brush" });
    expect(layersOf(s)).toHaveLength(1);
    expect(chain(s)).toEqual(["src", "stdcolor", "layer_1_adj", "profile", "output"]);
  });

  it("a section the layer does not hold can still be reached: a write to its seat builds the copy", () => {
    const s0 = layered();
    const seat = toolNode(s0, "curves")!;
    expect(seat.id).toBe("layer_1_curves");
    expect(sectionPresent(s0, sec("Curves"))).toBe(false);
    const s = run(s0, { type: "set_enabled", id: seat.id, enabled: true });
    expect(sectionPresent(s, sec("Curves"))).toBe(true);
  });

  it("changing the Default Graph never mirrors onto linked photographs", () => {
    const raw = fresh();
    const a = raw.activeImage;
    const b = raw.images.find((i) => i.id !== a)!.id;
    const fg = freshGraphFor(raw, a);
    const base: State = {
      ...raw,
      nodes: fg.nodes,
      wires: fg.wires,
      images: raw.images.map((i) => (i.id === a ? { ...i, edited: false } : i)),
    };
    // Edit photo b and stash it, then link a (unedited) and b (edited).
    // Its read settled, or a mirrored change waits instead of landing.
    const bEdited = run(base, { type: "select_image", id: b }, { type: "graph_settled", id: b }, { type: "set_param", id: "exposure", param: "exposure", value: 1.2 });
    const linked = run(
      bEdited,
      { type: "select_image", id: a },
      { type: "graph_settled", id: a },
      { type: "set_link_group", ids: [a, b], group: "g1" },
    );
    expect(linked.images.find((i) => i.id === a)!.edited).toBe(false);
    expect(linked.images.find((i) => i.id === b)!.edited).toBe(true);
    const bExposureBefore = linked.graphs[b]!.nodes.find((n) => n.id === "exposure")!.params.exposure;

    // Removing Exposure from the Default Graph updates unedited a, never linked b.
    const changed = run(linked, { type: "toggle_default_section", title: "Exposure" });
    expect(changed.nodes.find((n) => n.id === "exposure")).toBeUndefined();
    expect(changed.graphs[b]!.nodes.find((n) => n.id === "exposure")!.params.exposure).toBe(bExposureBefore);
    expect(changed.linkDirty).not.toContain(b);

    // Nor does moving a row, or folding one: the move went on to b as if
    // it were an edit made on a.
    for (const cmd of [
      { type: "move_default_section", title: "Exposure", to: 99 },
      { type: "move_default_section", title: "Grain", to: 0 },
      { type: "toggle_default_section_fold", title: "Color" },
    ] as Command[]) {
      const moved = run(linked, cmd);
      if (cmd.type === "move_default_section") expect(moved.wires, JSON.stringify(cmd)).not.toEqual(linked.wires);
      expect(moved.linkPending, JSON.stringify(cmd)).toEqual(linked.linkPending);
      expect(moved.graphs[b], JSON.stringify(cmd)).toEqual(linked.graphs[b]);
      expect(moved.linkDirty, JSON.stringify(cmd)).not.toContain(b);
    }
  });

  it("a depth mask ahead of a Depth Map the list runs late is wired without a loop", () => {
    const s0 = initialState();
    const id = s0.images.find((i) => !i.edited && i.id !== s0.activeImage)!.id;
    let s = run(s0, { type: "select_image", id }, { type: "graph_settled", id }, { type: "move_default_section", title: "Depth Map", to: 99 });
    const before = chain(s);
    expect(before.indexOf("depthmap")).toBeGreaterThan(before.indexOf("exposure"));
    s = run(s, { type: "add_layer", maskType: "radial" });
    const mask = s.nodes.find((n) => n.type === "heeler.radial_mask")!;
    s = run(s, { type: "set_param", id: mask.id, param: "depth_on", value: 1 });
    expect(s.wires.filter((w) => w.to === mask.id && w.toPort === "depth")).toEqual([{ from: "depthmap", fromPort: "depth", to: mask.id, toPort: "depth", kind: "mask" }]);
    // No wire is part of a loop, and every step is still on the chain.
    for (const w of s.wires) expect(createsCycle(s.wires.filter((x) => x !== w), w.from, w.to), `${w.from}->${w.to}`).toBe(false);
    expect(chain(s)).toContain("depthmap");
    expect(chain(s).filter((x) => x !== "depthmap" && before.includes(x))).toEqual(before.filter((x) => x !== "depthmap"));
  });

  it("a new take of an edited photograph keeps it edited when the edits are undone in it", () => {
    let s = run(fresh(), { type: "reset_image_edits", id: fresh().activeImage });
    s = { ...s, undoStack: [], redoStack: [] };
    s = run(s, { type: "add_section", title: "Curves" }, { type: "new_take" }, { type: "undo" });
    // Take 1 still holds the Curves.
    expect(s.takes[s.activeImage][0].nodes.some((n) => n.type === "heeler.curves")).toBe(true);
    expect(s.images.find((i) => i.id === s.activeImage)!.edited).toBe(true);
  });

  it("a photograph whose Fog brought its own Depth Map is on the Default Graph, not out of date", () => {
    const fog = run(initialState(), { type: "toggle_default_section", title: "Fog" });
    const id = fog.images.find((i) => !i.edited && i.id !== fog.activeImage)!.id;
    const g = freshGraphFor(fog, id);
    expect(g.nodes.some((n) => n.type === "heeler.depth_map")).toBe(true);
    expect(defaultGraphRefresh(fog, id, g.nodes, g.wires)).toBeNull();
  });

  it("applying a preset preserves Develop layers even when Exposure is deleted on target or preset", () => {
    // Target has Exposure deleted and a Develop layer seated after stdcolor.
    const target = run(
      fresh(),
      { type: "delete_section", title: "Exposure", ids: ["exposure"] },
      { type: "add_layer", maskType: "brush" },
    );
    expect(layersOf(target)).toHaveLength(1);
    // Preset also omits Exposure (e.g. saved from a graph without Exposure).
    const presetSource = run(fresh(), { type: "delete_section", title: "Exposure", ids: ["exposure"] }, { type: "set_param", id: "stdcolor", param: "saturation", value: 25 });
    const preset = {
      schema: 1,
      name: "No Exposure Look",
      nodes: structuredClone(presetSource.nodes),
      wires: structuredClone(presetSource.wires),
    };
    const applied = run(target, { type: "apply_preset", preset });
    expect(layersOf(applied)).toHaveLength(1);
    expect(chain(applied)).toContain("layer_1_adj");
    expect(node(applied, "stdcolor")!.params.saturation).toBe(25);
  });

  it("set_prefs with defaultSections refreshes an open unedited photograph and keeps its history", () => {
    const raw = fresh();
    const a = raw.activeImage;
    const fg = freshGraphFor(raw, a);
    const base: State = {
      ...raw,
      nodes: fg.nodes,
      wires: fg.wires,
      images: raw.images.map((i) => (i.id === a ? { ...i, edited: false } : i)),
    };
    // An edit undone: the photograph is unedited again, with the edit to redo.
    const editedThenUndone = run(
      base,
      { type: "set_param", id: "exposure", param: "exposure", value: 1.5 },
      { type: "undo" },
    );
    expect(editedThenUndone.images.find((i) => i.id === a)!.edited).toBe(false);
    expect(editedThenUndone.redoStack.length).toBeGreaterThan(0);

    // The list changed through set_prefs: the unedited photograph takes
    // the new default, and the edit it had undone can still be redone,
    // on the graph it was made on.
    const next = run(editedThenUndone, { type: "set_prefs", prefs: { defaultSections: ["Color", "Exposure", "Vignette"] } });
    expect(next.nodes.some((n) => n.id === "vignette")).toBe(true);
    expect(next.redoStack).toEqual(editedThenUndone.redoStack);
    const redone = run(next, { type: "redo" });
    expect(redone.nodes.find((n) => n.id === "exposure")!.params.exposure).toBe(1.5);
    expect(redone.images.find((i) => i.id === a)!.edited).toBe(true);
  });

  it("Default Graph tracks depth prefs, wires Depth Map for depth consumers, and flash_control wires Depth Map", () => {
    const base = fresh();
    // Depth prefs affect cached defaultGraphOf.
    const withSmall = run(base, { type: "set_prefs", prefs: { defaultSections: ["Color", "Exposure", "Depth Map"], depthModel: "v2_small" } });
    const withLarge = run(withSmall, { type: "set_prefs", prefs: { depthModel: "da3_mono_large" } });
    expect(defaultGraphOf(withSmall).nodes.find((n) => n.type === "heeler.depth_map")!.textParams?.model).toBe("v2_small");
    expect(defaultGraphOf(withLarge).nodes.find((n) => n.type === "heeler.depth_map")!.textParams?.model).toBe("da3_mono_large");

    // Fog in Default Graph creates and wires Depth Map automatically.
    const withFog = run(base, { type: "set_prefs", prefs: { defaultSections: ["Color", "Exposure", "Fog"] } });
    const fogGraph = defaultGraphOf(withFog);
    const dm = fogGraph.nodes.find((n) => n.type === "heeler.depth_map");
    const fog = fogGraph.nodes.find((n) => n.id === "fog");
    expect(dm).toBeDefined();
    expect(fog).toBeDefined();
    expect(fogGraph.wires.some((w) => w.from === dm!.id && w.fromPort === "depth" && w.to === fog!.id && w.toPort === "depth")).toBe(true);

    // Find a Control (flash_control with ensure: true) also wires Depth Map for Fog.
    const flashed = run(base, { type: "flash_control", section: "Fog", param: "amount", ensure: true });
    const flashedDm = flashed.nodes.find((n) => n.type === "heeler.depth_map");
    expect(flashedDm).toBeDefined();
    expect(flashed.wires.some((w) => w.from === flashedDm!.id && w.fromPort === "depth" && w.to === "fog" && w.toPort === "depth")).toBe(true);
  });

  it("Add popup activates Adjustments in a split pane and closes when leaving simple mode or Adjustments tab", () => {
    // Move Adjustments into bottom split pane alongside History, with History active.
    let s = run(fresh(), { type: "move_tab_down", tab: "adjust" }, { type: "move_tab_down", tab: "history" });
    expect(s.panelBottom).toContain("adjust");
    expect(s.panelTabBottom).toBe("history");

    // develop.add_section must switch panelTabBottom to adjust and open sectionAdd.
    runCommand("develop.add_section", s, (c) => {
      s = reduce(s, c);
    });
    expect(s.panelTabBottom).toBe("adjust");
    expect(s.sectionAdd).toBe(true);

    // Switching the bottom pane away from adjust clears sectionAdd.
    const switchedTab = run(s, { type: "set_panel_tab_bottom", tab: "history" });
    expect(switchedTab.sectionAdd).toBe(false);

    // Leaving simple mode also clears sectionAdd.
    const leftMode = run(s, { type: "set_mode", mode: "advanced" });
    expect(leftMode.sectionAdd).toBe(false);
  });

  it("add_section_copy splices into the main chain past side branches and never creates 'Curves 2 2'", () => {
    let s = run(fresh(), { type: "add_section", title: "Curves" });
    // Add an earlier side-branch wire from curves before the main-chain wire.
    const expSpec = NODE_CATALOG.find((c) => c.type === "heeler.exposure")!;
    const branchNode = { ...makeNode(expSpec, "side_branch", 0, 0), name: "Side Branch" };
    s = {
      ...s,
      nodes: [...s.nodes, branchNode],
      wires: [{ from: "curves", to: "side_branch", toPort: "in", kind: "image" }, ...s.wires],
    };
    const copied = run(s, { type: "add_section_copy", of: "curves" });
    const copyNode = copied.nodes.find((n) => n.type === "heeler.curves" && n.id !== "curves")!;
    expect(copyNode).toBeDefined();
    expect(chain(copied)).toContain(copyNode.id);

    // Graph-added duplicate named "Curves" on the main chain + add_section_copy must not collide as "Curves 2 2".
    let dup = run(fresh(), { type: "add_section", title: "Curves" });
    const curvesSpec = NODE_CATALOG.find((c) => c.type === "heeler.curves")!;
    const graphDup = { ...makeNode(curvesSpec, "graph_curves", 0, 0), name: "Curves" };
    const curvesOut = dup.wires.find((w) => w.from === "curves" && w.kind !== "mask")!;
    dup = {
      ...dup,
      nodes: [...dup.nodes, graphDup],
      wires: [
        ...dup.wires.filter((w) => w !== curvesOut),
        { from: "curves", to: "graph_curves", toPort: "in", kind: "image" },
        { ...curvesOut, from: "graph_curves" },
      ],
    };
    const withThird = run(dup, { type: "add_section_copy", of: "curves" });
    const entryTitles = panelEntries(withThird).entries.map((e) => e.title);
    expect(entryTitles).toContain("Curves");
    expect(entryTitles).toContain("Curves 2");
    expect(entryTitles).toContain("Curves 3");
    expect(entryTitles.some((t) => t.includes("2 2"))).toBe(false);
  });

  it("AddSectionList wires aria-activedescendant, handles Escape from dialog body, and PlainSection switch toggles via keyboard", () => {
    const s0 = run(fresh(), { type: "add_section", title: "Curves" }, { type: "add_section_copy", of: "curves" }, { type: "open_section_add" });
    const sent: Command[] = [];
    const { unmount } = render(<SimplePanel state={s0} dispatch={(c) => sent.push(c)} />);

    // Combobox aria-activedescendant points at an existing option element.
    const input = screen.getByTestId("section-add-search");
    const activeId = input.getAttribute("aria-activedescendant");
    expect(activeId).toBeTruthy();
    expect(document.getElementById(activeId!)).not.toBeNull();

    // Pressing Escape on the dialog container (e.g. after clicking a group header) still closes it.
    const dialog = screen.getByTestId("section-add-list");
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(sent.some((c) => c.type === "close_section_add")).toBe(true);

    // PlainSection switch responds to Space and Enter.
    const toggle = screen.getByTestId("toggle-curves-2");
    fireEvent.keyDown(toggle, { key: " " });
    fireEvent.keyDown(toggle, { key: "Enter" });
    expect(sent.filter((c) => c.type === "set_enabled" && c.id === s0.nodes.find((n) => n.name === "Curves 2")!.id)).toHaveLength(2);

    // Alt+Shift-click on an enabled section header filters plain-node sections by node.enabled.
    const curves2Id = s0.nodes.find((n) => n.name === "Curves 2")!.id;
    const sOff = run(s0, { type: "close_section_add" }, { type: "set_enabled", id: curves2Id, enabled: false });
    unmount();
    sent.length = 0;
    render(<SimplePanel state={sOff} dispatch={(c) => sent.push(c)} />);
    const expCollapse = screen.getByTestId("collapse-exposure");
    fireEvent.click(expCollapse, { altKey: true, shiftKey: true });
    const bulk = sent.find((c) => c.type === "close_sections" || c.type === "open_sections");
    expect(bulk && "titles" in bulk ? bulk.titles : []).not.toContain("Curves 2");
  });

  it("delete_section ignores stale non-existent layer-adj IDs without pushing a no-op undo step", () => {
    const base = fresh();
    const next = run(base, { type: "delete_section", title: "Exposure", ids: ["layer_99_adj"] });
    expect(next).toBe(base);
    expect(next.undoStack).toHaveLength(base.undoStack.length);
  });

  it("removing a collapsed Default Graph section prunes defaultSectionsFolded, and load_images applies default folds", () => {
    const s0 = run(
      fresh(),
      { type: "toggle_default_section", title: "Curves" },
      { type: "toggle_default_section_fold", title: "Curves" },
    );
    expect(s0.prefs.defaultSectionsFolded).toContain("Curves");
    const removed = run(s0, { type: "toggle_default_section", title: "Curves" });
    expect(removed.prefs.defaultSectionsFolded).not.toContain("Curves");

    const foldedExposure = run(fresh(), { type: "toggle_default_section_fold", title: "Exposure" });
    const loaded = run(foldedExposure, {
      type: "load_images",
      images: [{ ...fresh().images[0], id: "fresh1", name: "fresh1.raw", edited: false }],
    });
    expect(loaded.sectionsClosed).toContain("Exposure");
  });

  it("adding a second Color section titles it Color 2 rather than Standard Color 2", () => {
    const next = run(fresh(), { type: "add_section_copy", of: "stdcolor" });
    expect(next.nodes.some((n) => n.name === "Color 2")).toBe(true);
    expect(next.nodes.some((n) => n.name === "Standard Color 2")).toBe(false);
  });

  it("Black & White on the photograph is not counted as a Color section", () => {
    const s = fresh();
    const color = s.nodes.find((n) => n.id === "stdcolor")!;
    const bw = { ...color, id: "bw", type: "heeler.black_white", name: "Black & White" };
    const held = { ...s, nodes: [...s.nodes.filter((n) => n.id !== "bw"), bw] };
    const second = run(held, { type: "add_section_copy", of: "stdcolor" });
    expect(second.nodes.some((n) => n.name === "Color 2")).toBe(true);
    const third = run(second, { type: "add_section_copy", of: "stdcolor" });
    expect(third.nodes.some((n) => n.name === "Color 3")).toBe(true);
  });

  it("dropping the Tone Profile on Not included leaves the Default Graph alone", () => {
    const sent: Command[] = [];
    render(<Preferences state={run(initialState(), { type: "open_prefs", landing: "default-graph" })} dispatch={(c) => sent.push(c)} />);
    const grip = screen.getByTestId("prefs-default-handle-tone-profile");
    // Nothing is laid out here, so every place is over the right column.
    const at = (type: string) => new MouseEvent(type, { bubbles: true, cancelable: true, clientX: 900, clientY: -5 });
    sent.length = 0;
    fireEvent(grip, at("pointerdown"));
    fireEvent(grip, at("pointermove"));
    fireEvent(grip, at("pointerup"));
    expect(sent).toEqual([]);
  });

  it("Shift+Space leaves the expanded catalog or Polish, then opens Add", () => {
    for (const cover of [{ type: "toggle_ribbon_expanded" }, { type: "set_polish_open", open: true }] as Command[]) {
      let s = run(fresh(), cover);
      expect(s.ribbonExpanded || s.polishOpen).toBe(true);
      expect(runCommand("develop.add_section", s, (c) => (s = reduce(s, c)))).toBe(true);
      expect(s.ribbonExpanded || s.polishOpen).toBe(false);
      expect(s.sectionAdd).toBe(true);
    }

    const openThenExpand = run(fresh(), { type: "open_section_add" }, { type: "toggle_ribbon_expanded" });
    expect(openThenExpand.sectionAdd).toBe(false);
  });
});
