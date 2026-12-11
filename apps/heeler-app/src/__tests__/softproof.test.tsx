// The soft proof: a command that holds the canvas in sRGB over the
// Preview color preference, so an sRGB export can be seen on a wide
// screen without a trip to Preferences. A viewing mode for the session:
// in the View menu, under a key once one is assigned, and named by a
// badge on the canvas while it is on.

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../app";
import { Viewer } from "../ui/viewer";
import { initialState } from "../data";
import { COMMANDS } from "../hotkeys";
import { runCommand } from "../commands";
import { frameLook, reduce, viewSpace, type Command, type State } from "../state";
import { settleSignature } from "../appparts";
import { gamutReport, renderPreview, saveUiSettings } from "../bridge";

const invoked = vi.hoisted(() => [] as [string, Record<string, unknown>][]);
vi.mock("@tauri-apps/api/core", () => ({
  invoke: async (cmd: string, args: Record<string, unknown>) => {
    invoked.push([cmd, args]);
    throw new Error("no engine in this test");
  },
}));

afterEach(async () => {
  cleanup();
  delete (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
  invoked.length = 0;
  await saveUiSettings("{}");
});

const wide = () => reduce(initialState(), { type: "set_screen_wide", wide: true });
const proofed = (s: State) => reduce(s, { type: "toggle_soft_proof" });

describe("the proof", () => {
  it("is off to begin with and holds the canvas in sRGB while it is on", () => {
    const s = wide();
    expect(s.softProof).toBe(false);
    expect(viewSpace(s)).toBe("p3");
    expect(viewSpace(proofed(s))).toBe("srgb");
    expect(viewSpace(proofed(proofed(s)))).toBe("p3");
  });

  it("is over the preference, which it leaves as it was", () => {
    const held = reduce(initialState(), { type: "set_prefs", prefs: { previewSpace: "p3" } });
    const on = proofed(held);
    expect(viewSpace(on)).toBe("srgb");
    expect(on.prefs.previewSpace).toBe("p3");
    expect(viewSpace(proofed(on))).toBe("p3");
  });

  it("makes the proofed frame the sRGB frame", () => {
    const s = wide();
    expect(frameLook(proofed(s))).not.toBe(frameLook(s));
    expect(settleSignature(proofed(s))).not.toBe(settleSignature(s));
    expect(frameLook(proofed(s))).toBe(frameLook(initialState()));
  });

  it("asks the engine for sRGB frames and an sRGB gamut report", async () => {
    (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {};
    const on = proofed(wide());
    await renderPreview(on).catch(() => undefined);
    await gamutReport(on);
    const sent = invoked.filter(([cmd]) => cmd === "render_preview" || cmd === "gamut_report").map(([cmd, a]) => [cmd, a.space]);
    expect(sent).toEqual([
      ["render_preview", "srgb"],
      ["gamut_report", "srgb"],
    ]);
  });
});

describe("the command", () => {
  it("is in the View group with no key of its own", () => {
    const spec = COMMANDS.find((c) => c.id === "view.soft_proof")!;
    expect(spec.group).toBe("View");
    expect(spec.scope).toBe("global");
    expect(spec.binding).toBe("");
  });

  it("turns the proof on and off", () => {
    const sent: Command[] = [];
    expect(runCommand("view.soft_proof", wide(), (c) => sent.push(c))).toBe(true);
    expect(sent).toEqual([{ type: "toggle_soft_proof" }]);
  });
});

describe("in the app", () => {
  const row = () => {
    fireEvent.click(screen.getByTestId("menu-view"));
    return screen.getByTestId("menu-view-soft-proof");
  };

  it("is a switch in the View menu, and the canvas says while it is on", () => {
    render(<App />);
    expect(row()).toHaveAttribute("aria-checked", "false");
    expect(screen.queryByTestId("soft-proof-badge")).toBeNull();
    fireEvent.click(screen.getByTestId("menu-view-soft-proof"));
    expect(screen.getByTestId("soft-proof-badge")).toHaveTextContent("PROOF · sRGB");
    const on = row();
    expect(on).toHaveAttribute("aria-checked", "true");
    expect(on.parentElement!.getAttribute("data-hint")!.length).toBeLessThanOrEqual(165);
  });

  it("is put down by a click on its badge", () => {
    render(<App />);
    fireEvent.click(row());
    fireEvent.click(screen.getByTestId("soft-proof-badge"));
    expect(screen.queryByTestId("soft-proof-badge")).toBeNull();
    expect(row()).toHaveAttribute("aria-checked", "false");
  });

  it("refreshes the gamut badge report when Soft Proof toggles without bumping renderVersion", async () => {
    (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = { invoke: async () => null };
    const base: State = { ...wide(), gamutView: true };
    const noop = () => {};
    const { rerender, unmount } = render(<Viewer state={base} dispatch={noop} />);
    await waitFor(() => {
      expect(invoked.filter(([cmd]) => cmd === "gamut_report").map(([, a]) => a.space)).toEqual(["p3"]);
    });
    const proof = proofed(base);
    expect(proof.renderVersion).toBe(base.renderVersion);
    rerender(<Viewer state={proof} dispatch={noop} />);
    await waitFor(() => {
      expect(invoked.filter(([cmd]) => cmd === "gamut_report").map(([, a]) => a.space)).toEqual(["p3", "srgb"]);
    });
    unmount();
  });
});
