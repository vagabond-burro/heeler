// What a save tells the desktop about the edited mark. Only a save that
// says the photograph went back to unedited may take the catalog's mark
// away; a bookkeeping write (edited false, nothing undone) leaves it.
import { afterEach, expect, it, vi } from "vitest";
import { saveGraph } from "../bridge";
import { initialState } from "../data";
const native = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => native);
afterEach(() => {
  delete (window as any).__TAURI_INTERNALS__;
  native.invoke.mockReset();
});

const sent = () => native.invoke.mock.calls.filter((c) => c[0] === "save_ui_graph").map((c) => c[1].unedited);

it("asks for the mark to go only when the photograph went back to unedited", async () => {
  (window as any).__TAURI_INTERNALS__ = { invoke: native.invoke };
  native.invoke.mockImplementation(async (name: string, args: { unedited?: boolean }) => name === "save_ui_graph" ? args.unedited === true : undefined);
  const { nodes, wires } = initialState();
  expect(await saveGraph("u1", { nodes, wires }, false, 1)).toBe(false);
  expect(await saveGraph("u2", { nodes, wires }, true, 1, false, undefined, true)).toBe(false);
  expect(await saveGraph("u3", { nodes, wires }, false, 1, false, undefined, true)).toBe(true);
  expect(sent()).toEqual([false, false, true]);
});
