// The color space an export is written in: sRGB unless set, in the
// export panel, its presets, the quick export menu and the quick export
// from a selection, and on the wire to both export commands. The
// scene-linear formats take none, and the row says so.

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useReducer } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initialState } from "../data";
import { DEFAULT_EXPORT_SETTINGS, EXPORT_SPACES, exportSettingsFromPrefs, exportSpace, exportSpaceApplies, reduce, type State } from "../state";
import { App } from "../app";
import { ExportPanel } from "../ui/exportpanel";
import { exportImage, exportTo, mockExportedLog, mockResetExports, mockSetExportFolder } from "../bridge";
import { quickExport } from "../export";
import { chooseWith, menuRows } from "./menuhelp";

const invoked = vi.hoisted(() => [] as [string, Record<string, unknown>][]);
vi.mock("@tauri-apps/api/core", () => ({
  invoke: async (cmd: string, args: Record<string, unknown>) => {
    invoked.push([cmd, args]);
    return "written";
  },
}));

beforeEach(() => mockResetExports());
afterEach(() => {
  delete (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
  invoked.length = 0;
});

describe("the space value", () => {
  it("is one of the three, sRGB when unset or not known", () => {
    expect(EXPORT_SPACES.map((s) => s.id)).toEqual(["srgb", "p3", "rec2020"]);
    for (const s of EXPORT_SPACES) expect(exportSpace(s.id)).toBe(s.id);
    expect(exportSpace(undefined)).toBe("srgb");
    expect(exportSpace(null)).toBe("srgb");
    expect(exportSpace("prophoto")).toBe("srgb");
    expect(exportSpace(2020)).toBe("srgb");
  });

  it("defaults to sRGB and follows the quick export's preference", () => {
    expect(exportSpace(DEFAULT_EXPORT_SETTINGS.space)).toBe("srgb");
    expect(initialState().prefs.quickSpace).toBe("srgb");
    expect(exportSettingsFromPrefs({}).space).toBe("srgb");
    expect(exportSettingsFromPrefs({ quickSpace: "p3" }).space).toBe("p3");
  });

  it("applies to the display-referred formats and not the scene-linear ones", () => {
    for (const f of ["jpeg", "webp", "png", "png16", "tiff"]) expect(exportSpaceApplies(f)).toBe(true);
    for (const f of ["dng", "tiff32", "exr"]) expect(exportSpaceApplies(f)).toBe(false);
  });
});

describe("the quick export", () => {
  it("offers the color space in its menu and exports with it", async () => {
    const user = userEvent.setup();
    render(<App />);
    fireEvent.contextMenu(screen.getByTestId("btn-export"));
    const select = screen.getByTestId("quick-space");
    expect(menuRows(select).map(([, label]) => label)).toEqual(["sRGB", "Display P3", "Rec. 2020"]);
    await chooseWith(user, select, "rec2020");
    await user.click(screen.getByTestId("quick-export-jpg"));
    await waitFor(() => expect(mockExportedLog()).toHaveLength(1));
    expect(mockExportedLog()[0].space).toBe("rec2020");
  });

  it("exports sRGB when nothing was set", async () => {
    render(<App />);
    fireEvent.click(screen.getByTestId("btn-export"));
    await waitFor(() => expect(mockExportedLog()).toHaveLength(1));
    expect(mockExportedLog()[0].space).toBe("srgb");
  });

  it("from a selection, takes the export panel's space with its other settings", async () => {
    mockSetExportFolder("D:/quick");
    let s = { ...initialState(), imageSelection: ["4866"] };
    s = reduce(s, { type: "export_group_settings", settings: { space: "p3" } });
    await quickExport(s as State);
    expect(mockExportedLog().map((e) => e.space)).toEqual(["p3"]);
  });
});

describe("the export panel", () => {
  function Harness({ seeded }: { seeded: State }) {
    const [s, d] = useReducer(reduce, seeded);
    return <ExportPanel state={s} dispatch={d} />;
  }

  it("sets the batch's space, and a preset keeps it", async () => {
    mockSetExportFolder("D:/out");
    const user = userEvent.setup();
    let s = { ...initialState(), exportOpen: true };
    s = reduce(s, { type: "export_queue_add", ids: ["4866"] });
    render(<Harness seeded={s} />);
    const field = () => screen.getByTestId("export-space");
    await chooseWith(user, field(), "p3");

    await user.click(screen.getByTestId("export-save-preset"));
    await user.type(screen.getByTestId("export-preset-name"), "Wide{Enter}");
    await chooseWith(user, field(), "rec2020");
    const select = screen.getByTestId("export-preset");
    await chooseWith(user, select, menuRows(select).find(([, label]) => label === "Wide")![0]);

    await user.click(screen.getByTestId("export-run"));
    await waitFor(() => expect(mockExportedLog()).toHaveLength(1));
    expect(mockExportedLog()[0].space).toBe("p3");
  });

  it("loads a preset saved before the setting as sRGB", async () => {
    mockSetExportFolder("D:/out");
    const user = userEvent.setup();
    let s = { ...initialState(), exportOpen: true };
    s = reduce(s, { type: "export_queue_add", ids: ["4866"] });
    render(<Harness seeded={s} />);
    await chooseWith(user, screen.getByTestId("export-space"), "rec2020");
    // The starter presets predate the setting and carry no space.
    const select = screen.getByTestId("export-preset");
    await chooseWith(user, select, menuRows(select).find(([, label]) => label === "Web JPEG 2048")![0]);
    await user.click(screen.getByTestId("export-run"));
    await waitFor(() => expect(mockExportedLog()).toHaveLength(1));
    expect(mockExportedLog()[0].space).toBe("srgb");
  });

  it("grays the row for a scene-linear format and says why", async () => {
    const user = userEvent.setup();
    render(<Harness seeded={{ ...initialState(), exportOpen: true }} />);
    const field = () => screen.getByTestId("export-space") as HTMLButtonElement;
    expect(field().disabled).toBe(false);
    await chooseWith(user, screen.getByTestId("export-format"), "dng");
    expect(field().disabled).toBe(true);
    await chooseWith(user, screen.getByTestId("export-format"), "tiff");
    expect(field().disabled).toBe(false);
  });
});

describe("the wire", () => {
  it("sends the space to both export commands, sRGB when unset or unknown", async () => {
    (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {};
    await exportTo({}, "img", "D:/out/a.jpg", { format: "jpeg", quality: 90, maxEdge: null, space: "rec2020" });
    await exportTo({}, "img", "D:/out/b.jpg", { format: "jpeg", quality: 90, maxEdge: null });
    await exportImage(initialState(), { format: "jpeg", quality: 90, maxEdge: null, keepMetadata: true, space: "p3" });
    await exportImage(initialState(), { format: "png", quality: 90, maxEdge: null, keepMetadata: false, space: "nonsense" });
    const spaces = invoked.filter(([cmd]) => cmd === "export_to" || cmd === "export_image").map(([cmd, a]) => [cmd, a.space]);
    expect(spaces).toEqual([
      ["export_to", "rec2020"],
      ["export_to", "srgb"],
      ["export_image", "p3"],
      ["export_image", "srgb"],
    ]);
  });
});
