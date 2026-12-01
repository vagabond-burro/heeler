// Presets and recipes carry the working space they were made in (the
// Source's working_space; absent is Rec. 709). The photograph's space
// wins: applying one made in the other space changes nothing about the
// photograph's own, and says so.
import { describe, expect, it } from "vitest";
import { initialState } from "../data";
import { makeNode, specFor } from "../nodes";
import { BUILTIN_RECIPES } from "../noderecipes";
import { docFromRecipe, groupFromDoc } from "../recipefiles";
import { capturePreset, reduce, spaceMismatchNotice, workingSpaceOf, type Command, type NodeCard, type State } from "../state";

const run = (s: State, ...cmds: Command[]) => cmds.reduce(reduce, s);
const card = (type: string, id: string, x = 0, y = 0): NodeCard => makeNode(specFor(type)!, id, x, y);

/** The photograph, a blur and the output, in the given space. */
function bench(space?: string): State {
  const src = card("heeler.image_source", "src");
  return {
    ...initialState(),
    activeImage: "tags",
    mode: "advanced",
    nodes: [
      space ? { ...src, textParams: { ...src.textParams, working_space: space } } : src,
      { ...card("heeler.blur", "soft", 200, 0), params: { radius: 3, angle: 0 } },
      card("heeler.output", "output", 400, 0),
    ],
    wires: [
      { from: "src", to: "soft", toPort: "in", kind: "image" },
      { from: "soft", to: "output", toPort: "in", kind: "image" },
    ],
    openedGroup: null,
  };
}

function mixedBench(order: string[]): State {
  const s = bench();
  const sources = order.map((space, i) => {
    const src = card("heeler.image_source", i === 0 ? "src" : `src${i}`, 0, i * 150);
    return { ...src, textParams: { ...src.textParams, working_space: space } };
  });
  return { ...s, nodes: [...sources, ...s.nodes.filter((n) => n.type !== "heeler.image_source")] };
}

describe("the working space a look was made in", () => {
  it("reads every Source, Rec. 709 when none names Rec. 2020", () => {
    expect(workingSpaceOf(bench().nodes)).toBe("rec709");
    expect(workingSpaceOf(bench("rec709").nodes)).toBe("rec709");
    expect(workingSpaceOf(bench("rec2020").nodes)).toBe("rec2020");
    expect(workingSpaceOf(mixedBench(["rec709", "rec2020"]).nodes)).toBe("rec2020");
    expect(workingSpaceOf(mixedBench(["rec2020", "rec709"]).nodes)).toBe("rec2020");
    expect(workingSpaceOf(mixedBench(["rec709", "rec709"]).nodes)).toBe("rec709");
  });

  it("says so only when the spaces differ", () => {
    expect(spaceMismatchNotice('"Look"', undefined, "rec709")).toBeNull();
    expect(spaceMismatchNotice('"Look"', "rec2020", "rec2020")).toBeNull();
    expect(spaceMismatchNotice('"Look"', "rec2020", "rec709")).toBe(
      "\"Look\" was made in Rec. 2020 and applied in this photograph's Rec. 709; its colors may render a little differently",
    );
    expect(spaceMismatchNotice('"Look"', undefined, "rec2020")).toMatch(/made in Rec\. 709 and applied in this photograph's Rec\. 2020/);
  });
});

describe("a preset's tag", () => {
  it("is written for Rec. 2020 and left out for Rec. 709, as on the Source", () => {
    expect(capturePreset(bench("rec2020"), "Wide").space).toBe("rec2020");
    expect("space" in capturePreset(bench(), "Narrow")).toBe(false);
    expect(capturePreset(mixedBench(["rec709", "rec2020"]), "Wide").space).toBe("rec2020");
    expect(capturePreset(mixedBench(["rec2020", "rec709"]), "Wide").space).toBe("rec2020");
  });

  it("never changes the photograph's space when applied", () => {
    const wide = capturePreset(bench("rec2020"), "Wide");
    const applied = run(bench(), { type: "apply_preset", preset: wide });
    expect(workingSpaceOf(applied.nodes)).toBe("rec709");
    const back = run(bench("rec2020"), { type: "apply_preset", preset: capturePreset(bench(), "Narrow") });
    expect(workingSpaceOf(back.nodes)).toBe("rec2020");
  });

  it("keeps a mixed-Source photograph wide through an apply in either order", () => {
    const narrow = capturePreset(bench(), "Narrow");
    for (const order of [["rec709", "rec2020"], ["rec2020", "rec709"]]) {
      const applied = run(mixedBench(order), { type: "apply_preset", preset: narrow });
      expect(workingSpaceOf(applied.nodes)).toBe("rec2020");
    }
  });
});

describe("a recipe's tag", () => {
  const arithmetic = BUILTIN_RECIPES.find((r) => r.id === "image_arithmetic")!;
  const savedFrom = (photograph: State) =>
    run(photograph, { type: "add_recipe", recipe: arithmetic, x: 600, y: 0, id: "ia" }, { type: "save_recipe", id: "ia", name: "Mine", recipeId: "user_t" })
      .userRecipes[0];
  const saved = (space?: string) => savedFrom(bench(space));

  it("is taken from the photograph it was saved from, and rides the file both ways", () => {
    expect(saved("rec2020").space).toBe("rec2020");
    expect(saved().space).toBeUndefined();
    const made = docFromRecipe(saved("rec2020"));
    if (!("doc" in made)) throw new Error(made.error);
    expect(made.doc.space).toBe("rec2020");
    const back = groupFromDoc({ doc: made.doc, lines: {} }, { id: "user:Personal/Mine" });
    if (!("recipe" in back)) throw new Error(back.error);
    expect(back.recipe.space).toBe("rec2020");
    const narrow = docFromRecipe(saved());
    if (!("doc" in narrow)) throw new Error(narrow.error);
    expect("space" in narrow.doc).toBe(false);
  });

  it("reads a wide Source after a narrow one in either Source order", () => {
    expect(savedFrom(mixedBench(["rec709", "rec2020"])).space).toBe("rec2020");
    expect(savedFrom(mixedBench(["rec2020", "rec709"])).space).toBe("rec2020");
  });

  it("dropped into a photograph in the other space, keeps that space and says so", () => {
    const wide = saved("rec2020");
    const s = run(bench(), { type: "add_recipe", recipe: wide, x: 0, y: 300, id: "drop" });
    expect(s.nodes.some((n) => n.id === "drop")).toBe(true);
    expect(workingSpaceOf(s.nodes)).toBe("rec709");
    expect(s.notice?.text).toMatch(/^"Mine" was made in Rec\. 2020 and applied in this photograph's Rec\. 709/);
    expect(run(bench("rec2020"), { type: "add_recipe", recipe: wide, x: 0, y: 300, id: "drop" }).notice).toBeNull();
    // A built-in was made in Rec. 709.
    expect(run(bench("rec2020"), { type: "add_recipe", recipe: arithmetic, x: 0, y: 300, id: "drop" }).notice?.text).toMatch(/made in Rec\. 709/);
  });
});
