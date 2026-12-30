import { modLabel } from "../platform";
import { NAVIGATOR_SIZE_RANGE, clampNavigatorSize } from "./viewaidsparts";
import { useDialogFocus } from "./dialogfocus";
import { InstallIcon, RemoveIcon } from "./panelicons";
import { SECTIONS } from "./simpledata";
import { SHIPPED_DEFAULT_SECTIONS, TONE_PROFILE_ROW } from "../recipes";
import React, { useEffect, useMemo, useRef, useState } from "react";
import type { Command, State } from "../state";
import { PREVIEW_SPACES, VIEW_SPACE_LABEL, viewSpace, finishedSections, orderedDefaultSections } from "../state";
import { BACKUP_CADENCES, RAW_SHARPENING, tetherShown, DEFAULT_PREFS, MASK_OVERLAY_COLORS, clampMaskOverlayOpacity, SHAPE_LINE_WIDTH_RANGE, clampAutosaveDelay, clampGesturePreviewEdge, clampGrainStep, clampPreviewEdge, clampShapeLineWidth, clampTetherPoll, clampThumbnailEdge, clampViewerRotationStep, clampViewerZoomRate, ribbonBounds, clampDepthSetting, DEPTH_SIZES, DA3_DEPTH_SIZES, DEPTH_MODELS, depthSizesFor, isDepthModelId, snapDepthSize } from "../state";
import {
  catalogUpgradeAlwaysBackup,
  setCatalogUpgradeAlwaysBackup,
  clearProxies,
  clearSmartRasters,
  clearThumbnails,
  modelsLocation,
  modelsMove,
  modelUpdateApply,
  modelUpdatesCheck,
  pickExportFolder,
  revealCatalog,
  revealModels,
  revealProxies,
  revealSmartRasters,
  smartModelDownload,
  smartModelRemove,
  smartModelStatus,
  storageInfo,
  tetherStop,
  usbCameraDisconnect,
  type ModelsLocation,
  type ModelUpdatesCheck,
  type SmartModels,
  type SmartModelStatus,
  type StorageInfo,
} from "../bridge";
import {
  COMMANDS,
  GROUP_ORDER,
  bindingFor,
  bindingOf,
  conflicts,
  exportHotkeys,
  formatBinding,
  importHotkeys,
  isModifierOnly,
  searchCommands,
  type CommandSpec,
} from "../hotkeys";
import { polishEnabled, previewBuild } from "../features";
import {
  CHROME_ZOOM_DEFAULT,
  CHROME_ZOOM_STEPS,
  applyChromeZoom,
  setUiPref,
  uiPref,
} from "../uiprefs";
import { RECENTS_MAX, RECENTS_MIN, clampRecents } from "./nodepaletteparts";
import { TrackSlider, ValueField } from "./track";
import { logMsg } from "../log";
import { BAKED_BACKUP_HINTS } from "../bakedbackups";
import { watchOp } from "./opprogressparts";
import { ModelConsentCard } from "./modelconsent";
import { AssistantSettings } from "./assistantprefs";
import { MenuField } from "./menufield";
import { ColorField } from "./colorfield";
import { PROFILE_CHOICES, SHARPENING_CHOICES, fitOf } from "./sourcemenusparts";
import { CATEGORIES, MODEL_USES, type Category, SETTINGS, modelBytes } from "./preferencesparts";

/** The two RAW defaults share one width, the longest choice in either. */
const RAW_DEFAULTS_FIT = fitOf(PROFILE_CHOICES, SHARPENING_CHOICES);

/** Scripting > Media server share link: `serveSimpleLink` false or true. */
const SHARE_LINK_CHOICES = [
  { id: "token", label: "With token", hint: "Protects the next media share with an access token" },
  { id: "simple", label: "Just IP and port", hint: "Uses only the IP address and port on a trusted network" },
];

/** The formats a new export batch can start in, in the menu's order. */
const EXPORT_FORMATS = ["jpeg", "webp", "png", "png16", "tiff", "tiff32", "dng", "exr"] as const;

type D = React.Dispatch<Command>;

type Setting = (typeof SETTINGS)[number];
type SettingId = Setting["id"];

function setting(id: SettingId): Setting {
  return SETTINGS.find((item) => item.id === id)!;
}

function categoryLabel(category: Category): string {
  return CATEGORIES.find((item) => item.id === category)!.label;
}

/** Preferences > Interface > Default Graph: the sections a
 * photograph opened for the first time starts with, and the order its
 * chain runs them in. Two columns: on the left the sections in the
 * Default Graph, top to bottom in the order a new photograph's graph
 * runs them and Adjustments lists them; on the right every other
 * section, by name. A section crosses by its button or by being
 * dragged across; one on the left moves by its arrows or its handle.
 * Source is not offered: a photograph is its source, and it is first.
 * The tone profile has a row on the left that moves like the others
 * and cannot leave: where it sits is where the profile runs. A section
 * on the side of it Heeler would not put it (Exposure below it, Curves
 * above it) says so on its row, and a line under the columns names
 * them: the order is the user's to set, and they are told what it does.
 * Reset puts Heeler's own back: Exposure, Color, Tone Profile. */
function DefaultGraphControl({ state, dispatch }: { state: State; dispatch: D }) {
  const listed = SECTIONS.filter((sec) => !sec.hideToggle).map((sec) => sec.title);
  const chosen = state.prefs.defaultSections.filter((t) => t === TONE_PROFILE_ROW || listed.includes(t));
  const rest = listed.filter((t) => !chosen.includes(t)).sort((x, y) => x.localeCompare(y));
  const shipped = chosen.length === SHIPPED_DEFAULT_SECTIONS.length && SHIPPED_DEFAULT_SECTIONS.every((t, i) => chosen[i] === t) && (state.prefs.defaultSectionsFolded ?? []).length === 0;
  const slug = (title: string) => title.toLowerCase().replace(/[^a-z]+/g, "-");
  // Which side of the Tone Profile a section is made for: the four that
  // work on the finished picture go below it, every other above.
  const finished = finishedSections();
  const profileAt = chosen.indexOf(TONE_PROFILE_ROW);
  const offSide = (title: string): "above" | "below" | null => {
    const i = chosen.indexOf(title);
    if (title === TONE_PROFILE_ROW || i < 0 || profileAt < 0) return null;
    if (finished.has(title)) return i < profileAt ? "below" : null;
    return i > profileAt ? "above" : null;
  };
  const off = chosen.filter((t) => offSide(t) !== null);
  const names = (list: string[]) => (list.length < 2 ? list.join("") : `${list.slice(0, -1).join(", ")} and ${list[list.length - 1]}`);
  const inBox = useRef<HTMLDivElement>(null);
  const outBox = useRef<HTMLDivElement>(null);
  // The section being dragged, and where it would land: a place in the
  // left column, or the right column (out of the Default Graph).
  const [drag, setDrag] = useState<{ title: string; to: number | "out" } | null>(null);
  // Place `to` of the left column counted without the section, said to
  // the reducer in its own list's count.
  const put = (title: string, to: number) => {
    const others = chosen.filter((t) => t !== title);
    const before = others[to];
    const list = state.prefs.defaultSections.filter((t) => t !== title);
    dispatch({ type: "move_default_section", title, to: before === undefined ? list.length : list.indexOf(before) });
  };
  // Where the pointer is: over the right column, or the place among the
  // left column's other rows (how many have their middle above it).
  const landing = (title: string, x: number, y: number): number | "out" => {
    const out = outBox.current?.getBoundingClientRect();
    if (out && x >= out.left) return "out";
    let n = 0;
    for (const el of Array.from(inBox.current?.querySelectorAll<HTMLElement>("[data-row]") ?? [])) {
      if (el.dataset.row === title) continue;
      const r = el.getBoundingClientRect();
      if (y > r.top + r.height / 2) n++;
    }
    return n;
  };
  const drop = (title: string, to: number | "out") => {
    const has = chosen.includes(title);
    if (to === "out") {
      if (has && title !== TONE_PROFILE_ROW) dispatch({ type: "toggle_default_section", title });
    } else if (!has || chosen.indexOf(title) !== to) put(title, to);
  };
  const handle = (title: string) => {
    const dragging = drag?.title === title;
    return (
      <span
        data-testid={`prefs-default-handle-${slug(title)}`}
        data-hint={title === TONE_PROFILE_ROW ? "Drag the Tone Profile to another place: it runs there in a new photograph's graph" : chosen.includes(title) ? `Drag ${title} to another place, or across to take it out of the Default Graph` : `Drag ${title} across to put it in the Default Graph`}
        aria-hidden
        style={{ width: 16, height: 20, flex: "none", display: "grid", placeItems: "center", cursor: dragging ? "grabbing" : "grab", color: "var(--text-faint)", touchAction: "none" }}
        onPointerDown={(e) => {
          if (e.button > 0) return;
          e.preventDefault();
          e.currentTarget.setPointerCapture?.(e.pointerId);
          setDrag({ title, to: chosen.includes(title) ? chosen.indexOf(title) : "out" });
        }}
        onPointerMove={(e) => {
          if (!dragging) return;
          const to = landing(title, e.clientX, e.clientY);
          if (to !== drag!.to) setDrag({ title, to });
        }}
        onPointerUp={(e) => {
          if (!dragging) return;
          e.currentTarget.releasePointerCapture?.(e.pointerId);
          const to = landing(title, e.clientX, e.clientY);
          setDrag(null);
          drop(title, to);
        }}
        onPointerCancel={() => setDrag(null)}
      >
        <svg width="8" height="14" viewBox="0 0 8 14" fill="currentColor">
          {[2, 7, 12].map((y) => [1.5, 6.5].map((x) => <circle key={`${x}-${y}`} cx={x} cy={y} r="1.2" />))}
        </svg>
      </span>
    );
  };
  const icon: React.CSSProperties = { width: 20, height: 20, flex: "none", padding: 0, display: "grid", placeItems: "center", background: "none", border: "none", color: "var(--text-dim)", cursor: "pointer", borderRadius: 3 };
  const stroke = { fill: "none", stroke: "currentColor", strokeWidth: 1.6, strokeLinecap: "round" as const, strokeLinejoin: "round" as const };
  const rowStyle = (i: number, title: string): React.CSSProperties => ({
    display: "flex",
    alignItems: "center",
    gap: 6,
    minHeight: 30,
    padding: "4px 6px 4px 4px",
    fontSize: 12,
    boxSizing: "border-box",
    background: drag?.title === title ? "color-mix(in srgb, var(--accent) 18%, transparent)" : i % 2 === 0 ? "rgba(255, 255, 255, 0.035)" : "transparent",
    borderBottom: "1px solid var(--line-1)",
    opacity: drag?.title === title ? 0.75 : 1,
  });
  const head: React.CSSProperties = { fontSize: 11, letterSpacing: "0.06em", textTransform: "uppercase", color: "var(--text-faint)", padding: "0 6px 6px" };
  // The place a dragged section would land in the left column, as a
  // line on the row it would sit above (or under the last row).
  const others = drag ? chosen.filter((t) => t !== drag.title) : chosen;
  const lineOn = (title: string): "above" | "below" | null => {
    if (!drag || typeof drag.to !== "number" || drag.title === title) return null;
    if (chosen.indexOf(drag.title) === drag.to) return null;
    const at = others.indexOf(title);
    if (at === drag.to) return "above";
    return at === others.length - 1 && drag.to >= others.length ? "below" : null;
  };
  return (
    <div data-testid="prefs-default-graph" style={{ display: "flex", flexDirection: "column" }}>
      <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr) minmax(0, 1fr)", gap: 20, alignItems: "start" }}>
        <div ref={inBox} data-testid="prefs-default-in" style={{ display: "flex", flexDirection: "column" }}>
          <div style={head}>In the Default Graph</div>
          <div style={{ ...rowStyle(1, ""), paddingLeft: 26, color: "var(--text-faint)", borderTop: "1px solid var(--line-1)" }}>
            <span style={{ flex: 1 }}>Source</span>
            <span style={{ fontSize: 11 }}>Always first</span>
          </div>
          {chosen.map((title, i) => {
            const mark = lineOn(title);
            const moveAllowed = (to: number) => {
              if (to < 0 || to >= chosen.length) return false;
              const restList = chosen.filter((t) => t !== title);
              const next = orderedDefaultSections([...restList.slice(0, to), title, ...restList.slice(to)]);
              return next.some((t, idx) => t !== chosen[idx]);
            };
            const canUp = moveAllowed(i - 1);
            const canDown = moveAllowed(i + 1);
            const upHint = i === 0
              ? `${title} is first`
              : !canUp
                ? `${title} reads Depth Map and must stay below it`
                : `Move ${title} up: it runs earlier in a new photograph's graph`;
            const downHint = i === chosen.length - 1
              ? `${title} is last`
              : !canDown
                ? `${title} must stay above the depth sections that read it`
                : `Move ${title} down: it runs later in a new photograph's graph`;
            return (
              <div
                key={title}
                data-row={title}
                data-testid={`prefs-default-${slug(title)}`}
                style={{ ...rowStyle(i, title), color: "var(--text-body)", ...(title === TONE_PROFILE_ROW ? { borderLeft: "2px solid var(--accent)", paddingLeft: 2 } : {}), boxShadow: mark === "above" ? "inset 0 2px 0 var(--accent)" : mark === "below" ? "inset 0 -2px 0 var(--accent)" : undefined }}
              >
                {handle(title)}
                {/* The hint rides the wrapper: a disabled button takes no hover. */}
                <span style={{ display: "grid" }} data-hint={upHint}>
                  <button type="button" data-testid={`prefs-default-up-${slug(title)}`} aria-label={`Move ${title} up`} disabled={!canUp} style={{ ...icon, opacity: !canUp ? 0.25 : 1 }} onClick={() => put(title, i - 1)}>
                    <svg width="10" height="10" viewBox="0 0 10 10" {...stroke}><path d="M2 6.5l3-3 3 3" /></svg>
                  </button>
                </span>
                <span style={{ display: "grid" }} data-hint={downHint}>
                  <button type="button" data-testid={`prefs-default-down-${slug(title)}`} aria-label={`Move ${title} down`} disabled={!canDown} style={{ ...icon, opacity: !canDown ? 0.25 : 1 }} onClick={() => put(title, i + 1)}>
                    <svg width="10" height="10" viewBox="0 0 10 10" {...stroke}><path d="M2 3.5l3 3 3-3" /></svg>
                  </button>
                </span>
                <span style={{ flex: 1, marginLeft: 2, minWidth: 0, display: "flex", flexDirection: "column" }}>
                  <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{title}</span>
                {offSide(title) && (
                  <span
                    data-testid={`prefs-default-off-${slug(title)}`}
                    data-hint={offSide(title) === "above" ? `${title} is below the Tone Profile, so it works on the finished picture, where its controls respond differently and highlights clip sooner. Heeler runs it above the Tone Profile` : `${title} is above the Tone Profile, so it works on the scene's light before toning. It is made for the finished picture: Heeler runs it below the Tone Profile`}
                    style={{ fontSize: 11, lineHeight: 1.25, color: "var(--warn)" }}
                  >
                    {offSide(title) === "above" ? "Usually above Tone Profile" : "Usually below Tone Profile"}
                  </span>
                )}
                </span>
                {title === TONE_PROFILE_ROW && <span data-hint="Every graph has the tone profile. Sections above it work on the scene's light; sections below it work on the finished picture" style={{ fontSize: 11, color: "var(--text-faint)", padding: "0 6px" }}>Always included</span>}
                {title !== TONE_PROFILE_ROW && (() => {
                  const folded = (state.prefs.defaultSectionsFolded ?? []).includes(title);
                  return (
                    <button
                      type="button"
                      data-testid={`prefs-default-fold-${slug(title)}`}
                      aria-label={`${title} starts expanded`}
                      aria-pressed={!folded}
                      data-hint={folded ? `${title} starts collapsed in an unedited photograph. Click to have it start expanded` : `${title} starts expanded in an unedited photograph. Click to have it start collapsed`}
                      style={{ ...icon, width: "auto", padding: "0 6px", gap: 4, display: "flex", alignItems: "center", fontSize: 11, color: folded ? "var(--text-faint)" : "var(--text-dim)" }}
                      onClick={() => dispatch({ type: "toggle_default_section_fold", title })}
                    >
                      <svg width="10" height="10" viewBox="0 0 10 10" {...stroke}><path d={folded ? "M3.5 2l3 3-3 3" : "M2 3.5l3 3 3-3"} /></svg>
                      {folded ? "Collapsed" : "Expanded"}
                    </button>
                  );
                })()}
                {title !== TONE_PROFILE_ROW && <button
                  type="button"
                  data-testid={`prefs-default-remove-${slug(title)}`}
                  aria-label={`Take ${title} out of the Default Graph`}
                  data-hint={`Take ${title} out: a new photograph starts without it, and Add still puts it in`}
                  style={icon}
                  onClick={() => dispatch({ type: "toggle_default_section", title })}
                >
                  <svg width="10" height="10" viewBox="0 0 10 10" {...stroke}><path d="M1.5 5h7M6 2.5L8.5 5 6 7.5" /></svg>
                </button>}
              </div>
            );
          })}
          {chosen.every((t) => t === TONE_PROFILE_ROW) && (
            <div data-testid="prefs-default-in-empty" style={{ padding: "10px 6px", fontSize: 11, lineHeight: 1.5, color: "var(--text-faint)" }}>
              Nothing but the source and its tone profile. A new photograph starts with no sections; bring one across from the right.
            </div>
          )}
        </div>
        <div
          ref={outBox}
          data-testid="prefs-default-out"
          style={{ display: "flex", flexDirection: "column", outline: drag && drag.to === "out" && drag.title !== TONE_PROFILE_ROW && chosen.includes(drag.title) ? "1px solid var(--accent)" : undefined, outlineOffset: 2 }}
        >
          <div style={head}>Not included</div>
          {rest.map((title, i) => (
            <div
              key={title}
              data-row={title}
              data-testid={`prefs-default-${slug(title)}`}
              style={{ ...rowStyle(i, title), color: "var(--text-dim)", borderTop: i === 0 ? "1px solid var(--line-1)" : undefined }}
            >
              <button
                type="button"
                data-testid={`prefs-default-add-${slug(title)}`}
                aria-label={`Put ${title} in the Default Graph`}
                data-hint={finished.has(title) ? `Put ${title} in: every new photograph starts with it. It goes last, below the Tone Profile, where it works on the finished picture` : `Put ${title} in: every new photograph starts with it. It goes just above the Tone Profile, after the sections already there`}
                style={icon}
                onClick={() => dispatch({ type: "toggle_default_section", title })}
              >
                <svg width="10" height="10" viewBox="0 0 10 10" {...stroke}><path d="M8.5 5h-7M4 2.5L1.5 5 4 7.5" /></svg>
              </button>
              <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{title}</span>
              {handle(title)}
            </div>
          ))}
        </div>
      </div>
      {off.length > 0 && (
        <div data-testid="prefs-default-graph-warning" role="status" style={{ fontSize: 11, lineHeight: 1.5, color: "var(--warn)", marginTop: 10 }}>
          {names(off)} {off.length === 1 ? "is" : "are"} on the unusual side of the Tone Profile. That is allowed, and a new photograph will be built this way, but {off.length === 1 ? "it" : "they"} will respond differently than in Heeler's own order.
        </div>
      )}
      <div data-testid="prefs-default-graph-note" style={{ fontSize: 11, lineHeight: 1.5, color: "var(--text-faint)", marginTop: 10 }}>
        The left column, top to bottom, is the order a new photograph's graph runs its sections in and the order Adjustments lists them. The Tone Profile row is where the tone profile turns the scene's light into the finished picture. Keep Levels, Curves, Print and Sky Rescue below it and every other section above it, unless you mean otherwise; a row on the unusual side is marked. Depth Map stays above the sections that read it. Heeler's own default, Exposure, Color, Tone Profile, keeps the graph it has always had. Expanded or Collapsed is how a section starts in an unedited photograph's panel; once you edit a photograph, its folds are yours.
      </div>
      {/* The hint rides the wrapper: a disabled button takes no hover,
          and Reset is disabled while the list is Heeler's own. */}
      <div
        style={{ display: "flex", justifyContent: "flex-end", marginTop: 6 }}
        data-hint={shipped ? "This is Heeler's own Default Graph; Reset has nothing to do" : "Reset puts Heeler's own Default Graph back: Source, Exposure, Color, Tone Profile"}
      >
        <button
          className="chip"
          data-testid="prefs-default-graph-reset"
          disabled={shipped}
          style={{ fontSize: 11, padding: "1px 8px" }}
          onClick={() => dispatch({ type: "reset_default_sections" })}
        >
          Reset
        </button>
      </div>
    </div>
  );
}

function SettingBlock({
  id,
  landing,
  control,
  wide = false,
}: {
  id: SettingId;
  landing: SettingId | null;
  control: React.ReactNode;
  /** the label becomes a header above a full-width control, for
   * settings whose control IS the content (the models table) */
  wide?: boolean;
}) {
  const item = setting(id);
  if (React.isValidElement<React.HTMLAttributes<HTMLElement>>(control) && control.props.role === "switch") {
    control = React.cloneElement(control, {
      "aria-label": item.label, tabIndex: 0,
      onKeyDown: event => {
        if (event.key === " " || event.key === "Enter") { event.preventDefault(); event.currentTarget.click(); }
      },
    });
  }
  const active = landing === id;
  return (
    <div
      data-pref-row={id}
      data-testid={`prefs-row-${id}`}
      style={{
        padding: "14px",
        margin: "0 -14px",
        borderTop: "1px solid var(--line-1)",
        background: active ? "color-mix(in srgb, var(--accent) 13%, transparent)" : "transparent",
        boxShadow: active ? "inset 3px 0 var(--accent)" : "none",
        transition: "background 180ms ease, box-shadow 180ms ease",
      }}
    >
      {wide ? (
        <>
          <div style={{ fontSize: 14, color: "var(--text-body)", paddingBottom: 9 }}>{item.label}</div>
          {control}
        </>
      ) : (
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "minmax(135px, 175px) minmax(0, 1fr)",
            alignItems: "center",
            gap: 18,
          }}
        >
          <div style={{ fontSize: 14, color: "var(--text-body)" }}>{item.label}</div>
          {control}
        </div>
      )}
      <div
        style={{
          fontSize: 13.5,
          color: "var(--text-ghost)",
          lineHeight: 1.55,
          marginTop: 7,
          maxWidth: 680,
        }}
      >
        {item.description}
      </div>
    </div>
  );
}

function CategoryHeading({ category }: { category: Category }) {
  return (
    <div className="kicker" style={{ fontSize: 10, letterSpacing: ".14em", paddingBottom: 12 }}>
      {categoryLabel(category)}
    </div>
  );
}

function NumericSetting({
  id,
  landing,
  label,
  testid,
  value,
  lo,
  hi,
  suffix = "",
  step,
  onChange,
}: {
  id: SettingId;
  landing: SettingId | null;
  label: string;
  testid: string;
  value: number;
  lo: number;
  hi: number;
  suffix?: string;
  /** the slider's step; a short whole-number range wants 1, or the
   * arrow keys round back to where they started */
  step?: number;
  onChange: (value: number) => void;
}) {
  const hint = `${setting(id).description} Current value ${value}${suffix}`;
  return (
    <div className="pnum">
      <div className="tnum" style={{ fontSize: 12.5, color: "var(--text-body)" }}>{label}</div>
      <TrackSlider
        label={label}
        testid={testid}
        hint={hint}
        value={value}
        lo={lo}
        hi={hi}
        step={step}
        onChange={(next) => onChange(Math.min(hi, Math.max(lo, Math.round(next))))}
      />
      <ValueField
        param={testid}
        testid={`${testid}-value`}
        hint={`Types the ${label.toLowerCase()} value from ${lo} to ${hi}`}
        value={value}
        lo={lo}
        hi={hi}
        display={(next) => `${Math.round(next)}${suffix}`}
        onCommit={(next) => onChange(Math.round(next))}
      />
    </div>
  );
}

function BindingChip({ binding, clash }: { binding: string; clash: boolean }) {
  return (
    <span
      className="tnum"
      style={{
        fontSize: 11,
        fontFamily: "ui-monospace, monospace",
        padding: "1px 6px",
        border: "1px solid",
        borderColor: clash ? "var(--reject)" : binding ? "var(--line-4)" : "transparent",
        borderRadius: 2,
        color: clash ? "var(--reject)" : binding ? "var(--text-body)" : "var(--text-ghost)",
      }}
    >
      {formatBinding(binding) || "unbound"}
    </span>
  );
}

function HotkeyRow({
  spec,
  binding,
  clash,
  capturing,
  onCapture,
  onClear,
  onReset,
}: {
  spec: CommandSpec;
  binding: string;
  clash: boolean;
  capturing: boolean;
  onCapture: () => void;
  onClear: () => void;
  onReset: () => void;
}) {
  const changed = binding !== spec.binding;
  return (
    <div
      data-testid={`hotkey-row-${spec.id}`}
      style={{
        display: "grid",
        gridTemplateColumns: "minmax(180px, 1fr) auto auto auto",
        alignItems: "center",
        gap: 6,
        padding: "4px 12px",
      }}
    >
      <div style={{ minWidth: 0 }}>
        <div style={{ fontSize: 14, color: "var(--text-body)", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
          {spec.label}
        </div>
        {spec.blurb && <div style={{ fontSize: 13.5, color: "var(--text-ghost)" }}>{spec.blurb}</div>}
      </div>
      <button
        className="chip"
        aria-label={`Shortcut for ${spec.label}`} data-testid={`hotkey-bind-${spec.id}`}
        data-capturing={capturing || undefined}
        data-hint={capturing ? "Captures the next shortcut you press" : "Starts capturing a new shortcut"}
        onClick={onCapture}
        style={{
          padding: "1px 4px",
          borderColor: capturing ? "var(--accent)" : "transparent",
          background: capturing ? "#202326" : "transparent",
        }}
      >
        {capturing ? <span style={{ fontSize: 11, color: "var(--accent)" }}>press keys...</span> : <BindingChip binding={binding} clash={clash} />}
      </button>
      <span data-hint="Leaves this command without a shortcut; available when a shortcut is assigned"><button
        className="chip" disabled={!binding} aria-label={`Clear shortcut for ${spec.label}`}
        data-testid={`hotkey-clear-${spec.id}`}
        data-hint="Leaves this command without a shortcut"
        style={{ fontSize: 11, padding: "1px 5px" }}
        onClick={onClear}
      >
        ✕
      </button></span>
      <span data-hint="Restores the default shortcut; available after this shortcut is customized"><button
        className="chip" disabled={!changed} aria-label={`Reset shortcut for ${spec.label}`}
        data-testid={`hotkey-reset-${spec.id}`}
        data-hint="Restores the default shortcut for this command"
        style={{ fontSize: 11, padding: "1px 5px" }}
        onClick={onReset}
      >
        ↺
      </button></span>
    </div>
  );
}

function bytesLabel(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}

/** "I just don't like the idea of temporary, and
 * re-creatable, data just filling disk space without giving the user
 * a way to manage their storage." One row per cache: what it holds, a
 * Clear, and a door to where it lives. Thumbnails are rows inside the
 * catalog file, so their door is the catalog's folder; proxies and
 * smart rasters are folders of their own. No confirmation, since
 * nothing is lost: each cache rebuilds as the user works, and the
 * hint says at what cost.*/
function StorageControl() {
  const [info, setInfo] = useState<StorageInfo | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let live = true;
    void storageInfo().then((next) => {
      if (live) setInfo(next);
    });
    return () => {
      live = false;
    };
  }, [tick]);
  const clear = (id: string, act: () => Promise<number>) => {
    setBusy(id);
    // The row id and the operation's name are the same string: the
    // sweep's reports raise a row while the promise runs and it goes
    // when the promise settles, either way.
    void watchOp(id, act).finally(() => {
      setBusy(null);
      setTick((t) => t + 1);
    });
  };
  const rows: {
    id: string;
    label: string;
    holds: string;
    rebuilds: string;
    count: number;
    bytes: number;
    clear: () => Promise<number>;
    reveal: () => Promise<void>;
    revealHint: string;
  }[] = [
    {
      id: "thumbnails",
      label: "Thumbnails",
      holds: "One small preview per photograph, kept inside the catalog file",
      rebuilds: "Rebuilds as photographs are viewed, from the originals",
      count: info?.thumbnails ?? 0,
      bytes: info?.thumbnail_bytes ?? 0,
      clear: clearThumbnails,
      reveal: revealCatalog,
      revealHint: "Opens the folder holding the catalog file",
    },
    {
      id: "proxies",
      label: "Stack and panorama proxies",
      holds: "Rendered stacks and panoramas, so reopening one is instant",
      rebuilds: "Rebuilds on the next open of each stack or panorama, at the cost of that render",
      count: info?.proxies ?? 0,
      bytes: info?.proxy_bytes ?? 0,
      clear: clearProxies,
      reveal: revealProxies,
      revealHint: "Opens the proxies folder",
    },
    {
      id: "rasters",
      label: "Depth and matte rasters",
      holds: "The depth planes and refined mattes the smart tools computed; baked selections and chosen inpaint fills live apart and are never cleared",
      rebuilds: "Rebuilds the next time a tool asks, at the cost of that model run",
      count: info?.rasters ?? 0,
      bytes: info?.raster_bytes ?? 0,
      clear: clearSmartRasters,
      reveal: revealSmartRasters,
      revealHint: "Opens the rasters folder",
    },
  ];
  return (
    <div className="pstack" data-testid="prefs-storage" style={{ gap: 12 }}>
      {rows.map((row) => (
        <div key={row.id} data-testid={`prefs-storage-${row.id}`} style={{ display: "flex", alignItems: "flex-start", gap: 12 }}>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontSize: 12, color: "var(--text-body)" }}>{row.label}</div>
            <div style={{ fontSize: 11, color: "var(--text-faint)", lineHeight: 1.5 }}>
              {row.holds}. {row.rebuilds}.
            </div>
          </div>
          <span
            className="tnum"
            data-testid={`prefs-storage-size-${row.id}`}
            style={{ fontSize: 11, color: "var(--text-ghost)", alignSelf: "center", whiteSpace: "nowrap" }}
          >
            {info ? `${row.count.toLocaleString()} · ${bytesLabel(row.bytes)}` : ""}
          </span>
          <button
            className="chip"
            data-testid={`prefs-storage-clear-${row.id}`}
            data-hint={`${row.rebuilds}; nothing you made is lost`}
            disabled={busy !== null || (info !== null && row.count === 0)}
            style={{ fontSize: 11, padding: "1px 8px", flex: "none", alignSelf: "center" }}
            onClick={() => clear(row.id, row.clear)}
          >
            CLEAR
          </button>
          {busy === row.id && (
            <span
              className="op-pending"
              data-testid={`prefs-storage-busy-${row.id}`}
              style={{ fontSize: 11, color: "var(--text-faint)", alignSelf: "center", whiteSpace: "nowrap" }}
            >
              Clearing...
            </span>
          )}
          <button
            className="chip"
            data-testid={`prefs-storage-reveal-${row.id}`}
            data-hint={row.revealHint}
            style={{ fontSize: 11, padding: "1px 8px", flex: "none", alignSelf: "center" }}
            onClick={() => void row.reveal()}
          >
            SHOW ON DISK
          </button>
        </div>
      ))}
    </div>
  );
}

function ModelsControl({ state, dispatch }: { state: State; dispatch: D }) {
  const [models, setModels] = useState<SmartModels | null>(null);
  const [location, setLocation] = useState<ModelsLocation | null>(null);
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [pendingMove, setPendingMove] = useState<{ target: string; pref: string } | null>(null);
  const [moveError, setMoveError] = useState<string | null>(null);
  // The model list's answer: the installed models it has newer weights for,
  // or the words for why it could not say.
  const [updates, setUpdates] = useState<ModelUpdatesCheck | null>(null);
  const [updatesError, setUpdatesError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [applying, setApplying] = useState<string | null>(null);
  // INSTALL from the table (2026-09-09: "proactively install it from
  // Preferences"): the same consent card every tool shows, over the
  // dialog, naming the model, its size, its license and its source
  // before a byte is fetched; the download runs on the card's button.
  const [consent, setConsent] = useState<string | null>(null);
  const [installing, setInstalling] = useState<string | null>(null);
  const working = busy || installing !== null || applying !== null;
  useEffect(() => {
    let live = true;
    void smartModelStatus().then((next) => {
      if (live) setModels(next);
    });
    void modelsLocation().then((next) => {
      if (live) setLocation(next);
    });
    return () => {
      live = false;
    };
  }, [busy, refresh, state.prefs.modelStoreDir]);

  const known = [
    { id: "sam2_1_hiera_tiny", label: "Segment Anything 2.1 (Tiny)" },
    { id: "mobile_sam", label: "Segment Anything (MobileSAM)" },
    { id: "birefnet_dynamic", label: "BiRefNet dynamic (subject matte)" },
    { id: "lama", label: "LaMa (inpainting)" },
    { id: "vitmatte", label: "ViTMatte (edge refinement)" },
    { id: "depth_anything_v2_small", label: "Depth Anything V2 Small (scene depth)" },
    { id: "depth_anything_3_mono_large", label: "Depth Anything 3 Mono Large (scene depth, detail)" },
    { id: "moge_2_vits_normal", label: "MoGe-2 ViT-S (surface normals)" },
    { id: "scunet_color_real_psnr", label: "SCUNet (noise reduction)" },
    { id: "florence_2_base", label: "Florence-2 base (what is in the picture)" },
  ];
  // The table renders at once, before the disk answers: the registry is
  // static, so the rows are, and only the status cell waits for the
  // check, blank rather than guessing (a flashed "not installed" on an
  // installed model is a small lie with a visible correction).
  // A desktop older than Florence-2 (or a test's partial answer) has
  // no florence entry; the row is simply not there then. BiRefNet Lite,
  // the earlier subject matte, is listed only while it is on disk, so it
  // can be removed but is never offered.
  const listed = (m: SmartModels) =>
    [m.sam, m.samLegacy, m.matte, m.lite?.installed ? m.lite : undefined, m.fill, m.refine, m.depth, m.depthDa3, m.normals, m.denoise, m.florence].filter(
      (x): x is SmartModelStatus => !!x,
    );
  const rows = models
    ? listed(models)
    : known.map((item) => ({ ...item, installed: false, license: "", url: "", bytes: 0, version: "", pending: true }));

  const setPref = (prefs: Partial<State["prefs"]>) => dispatch({ type: "set_prefs", prefs });
  const anyInstalled = models ? listed(models).some((model) => model.installed) : false;
  const prefDir = state.prefs.modelStoreDir ?? "";
  const applyLocation = (base: string) => {
    setMoveError(null);
    setPendingMove(null);
    setPref({ modelStoreDir: base === location?.defaultBase ? "" : base });
  };
  const pickLocation = () =>
    void pickExportFolder().then((folder) => {
      if (!folder) return;
      if (anyInstalled) setPendingMove({ target: folder, pref: folder === location?.defaultBase ? "" : folder });
      else applyLocation(folder);
    });
  const moveThenApply = (move: { target: string; pref: string }) => {
    setBusy(true);
    setMoveError(null);
    modelsMove(move.target)
      .then(() => applyLocation(move.pref))
      .catch((error) => setMoveError(String(error)))
      .finally(() => setBusy(false));
  };

  return (
    <div>
      <div role="table" aria-label="Downloaded models" style={{ display: "grid", gridTemplateColumns: "minmax(160px, 1fr) 150px 34px", columnGap: 10 }}>
        <div role="row" className="kicker" style={{ display: "contents", fontSize: 10 }}>
          <span role="columnheader">Model</span>
          <span role="columnheader">Status / size on disk</span>
          <span role="columnheader" aria-label="Actions" />
        </div>
        {rows.map((model) => (
          <div key={model.id} role="row" data-testid={`prefs-model-${model.id}`} style={{ display: "contents" }}>
            <span role="cell" style={{ fontSize: 14, color: "var(--text-body)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", padding: "4px 0", borderBottom: "1px solid var(--line-1)" }}>
              {model.label}
            </span>
            <span role="cell" data-testid={`prefs-model-status-${model.id}`} style={{ fontSize: 11, color: "var(--text-ghost)", alignSelf: "center", padding: "4px 0", borderBottom: "1px solid var(--line-1)" }}>
              {"pending" in model ? "\u00a0" : model.installed ? `installed \u00b7 ${modelBytes(model.bytes)} \u00b7 ${model.version}` : installing === model.id ? "installing\u2026" : "not installed"}
            </span>
            <span role="cell" style={{ alignSelf: "center", padding: "4px 0", borderBottom: "1px solid var(--line-1)" }}>
              {!("pending" in model) && !model.installed && (
                <button
                  className="chip"
                  data-testid={`prefs-model-install-${model.id}`}
                  disabled={working}
                  data-active={consent === model.id || undefined}
                  aria-label={`Install ${model.label}`}
                  aria-busy={installing === model.id || undefined}
                  data-hint={
                    installing === model.id
                      ? `Installing ${model.label}`
                      : "Install: download this model now, before its tool asks for it; the card below names the size, license and source first"
                  }
                  style={{ padding: "2px 6px", display: "inline-flex", alignItems: "center" }}
                  onClick={() => setConsent((cur) => (cur === model.id ? null : model.id))}
                >
                  <InstallIcon />
                </button>
              )}
              {model.installed && (
                <button
                  className="chip"
                  data-testid={`prefs-model-remove-${model.id}`}
                  disabled={working}
                  aria-label={`Remove ${model.label}`}
                  data-hint={`Remove: frees this model's disk space; ${(MODEL_USES[model.id] ?? "its tools").replace(/\.$/, "")} will ask to download it again`}
                  style={{ padding: "2px 6px", display: "inline-flex", alignItems: "center" }}
                  onClick={() => {
                    setBusy(true);
                    void smartModelRemove(model.id)
                      .catch((error) => logMsg("error", String(error)))
                      .finally(() => setBusy(false));
                  }}
                >
                  <RemoveIcon />
                </button>
              )}
            </span>
          </div>
        ))}
      </div>
      {models && (() => {
        const installed = listed(models).filter((m) => m.installed);
        const bytes = installed.reduce((sum, m) => sum + m.bytes, 0);
        return (
          <div data-testid="prefs-models-total" className="tnum" style={{ fontSize: 12, color: "var(--text-ghost)", marginTop: 6 }}>
            {installed.length === 0
              ? "No models installed"
              : `${installed.length} of ${listed(models).length} installed \u00b7 ${modelBytes(bytes)} on disk`}
          </div>
        );
      })()}
      {consent && models && (() => {
        const model = rows.find((m) => m.id === consent);
        if (!model || "pending" in model || model.installed) return null;
        return (
          <ModelConsentCard
            title={`INSTALL ${model.label.toUpperCase()}`}
            model={model}
            testid={`prefs-install-${model.id}`}
            downloading={installing === model.id}
            onDownload={() => {
              setInstalling(model.id);
              void smartModelDownload(model.id)
                .then(() => {
                  logMsg("info", `${model.label} installed`);
                  setConsent(null);
                  setRefresh((n) => n + 1);
                })
                .catch((error) => logMsg("error", String(error)))
                .finally(() => setInstalling(null));
            }}
            secondary={{ label: "NOT NOW", testid: `prefs-install-${model.id}-later`, onClick: () => setConsent(null) }}
          />
        );
      })()}
      {/* What each model is for, under the table, so a model can be
          removed knowing which features wait for it again. */}
      <div data-testid="prefs-model-uses" style={{ marginTop: 14 }}>
        <div className="kicker" style={{ fontSize: 10, paddingBottom: 6 }}>What each model is for</div>
        <dl style={{ display: "grid", gridTemplateColumns: "minmax(140px, 220px) 1fr", columnGap: 12, rowGap: 5, margin: 0 }}>
          {rows
            .filter((m) => MODEL_USES[m.id])
            .map((m) => (
              <React.Fragment key={m.id}>
                <dt style={{ fontSize: 12.5, color: "var(--text-body)" }}>{m.label.replace(/ \([a-z][^)]*\)$/, "")}</dt>
                <dd data-testid={`prefs-model-use-${m.id}`} style={{ fontSize: 12.5, color: "var(--text-ghost)", margin: 0, lineHeight: 1.45 }}>
                  {MODEL_USES[m.id]}
                </dd>
              </React.Fragment>
            ))}
        </dl>
        <div style={{ fontSize: 12.5, color: "var(--text-ghost)", marginTop: 6, lineHeight: 1.45 }}>
          A removed model's features ask to download it again the next time they need it; your edits keep their settings.
        </div>
      </div>
      <div style={{ display: "flex", alignItems: "center", gap: 9, marginTop: 8, flexWrap: "wrap" }}>
        <button
          className="chip"
          data-testid="prefs-models-check-updates"
          disabled={checking || busy}
          data-hint="Ask the model list whether newer weights exist for the models installed here; the list is vetted by Vagabond Burro, never upstream's latest"
          style={{ fontSize: 11, padding: "1px 8px" }}
          onClick={() => {
            setChecking(true);
            setUpdatesError(null);
            void modelUpdatesCheck()
              .then(setUpdates)
              .catch((error) => {
                setUpdates(null);
                setUpdatesError(String(error instanceof Error ? error.message : error));
              })
              .finally(() => setChecking(false));
          }}
        >
          {checking ? "CHECKING\u2026" : "CHECK FOR MODEL UPDATES"}
        </button>
        {updatesError && (
          <span data-testid="prefs-models-updates-error" style={{ fontSize: 11, color: "var(--text-dim)" }}>{updatesError}</span>
        )}
        {updates && updates.updates.length === 0 && (
          <span data-testid="prefs-models-updates" style={{ fontSize: 11, color: "var(--text-dim)" }}>
            {updates.checked === 0 ? "No models installed to check." : `The ${updates.checked} installed ${updates.checked === 1 ? "model is" : "models are"} current.`}
          </span>
        )}
      </div>
      {updates && updates.updates.length > 0 && (
        <div data-testid="prefs-models-updates" style={{ display: "grid", rowGap: 4, marginTop: 6 }}>
          {updates.updates.map((u) => (
            <div key={u.id} data-testid={`prefs-model-update-${u.id}`} style={{ display: "flex", alignItems: "center", gap: 9 }}>
              <span style={{ fontSize: 12, color: "var(--text-body)", flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                {u.label}: {u.installed} {"\u2192"} {u.latest} {"\u00b7"} {Math.round(u.bytes / 1e6)} MB{u.notes ? ` \u00b7 ${u.notes}` : ""}
              </span>
              <button
                className="chip"
                data-testid={`prefs-model-update-apply-${u.id}`}
                disabled={working}
                data-hint="Download the newer weights over the ones in place; the tool that uses them picks them up on its next run"
                style={{ fontSize: 11, padding: "1px 8px" }}
                onClick={() => {
                  setApplying(u.id);
                  void modelUpdateApply(u.id)
                    .then(() => {
                      logMsg("info", `${u.label} updated to ${u.latest}`);
                      setUpdates((cur) => (cur ? { ...cur, updates: cur.updates.filter((x) => x.id !== u.id) } : cur));
                      setRefresh((n) => n + 1);
                    })
                    .catch((error) => logMsg("error", String(error)))
                    .finally(() => setApplying(null));
                }}
              >
                {applying === u.id ? "UPDATING\u2026" : "UPDATE"}
              </button>
            </div>
          ))}
        </div>
      )}
      <div style={{ display: "flex", alignItems: "center", gap: 9, marginTop: 10 }}>
        <button
          className="chip"
          data-testid="prefs-models-choose"
          data-hint="Points the model store at another folder or drive"
          style={{ fontSize: 11, padding: "2px 9px", flex: "none" }}
          onClick={pickLocation}
        >
          CHOOSE FOLDER
        </button>
        <span className="tnum" data-testid="prefs-models-location" style={{ fontSize: 11, color: "var(--text-faint)", minWidth: 0, wordBreak: "break-all" }}>
          {location?.current ?? (prefDir || "the app data folder")}
        </span>
        <button
          className="chip"
          data-testid="prefs-models-reveal"
          data-hint="Opens the folder containing downloaded model files"
          style={{ fontSize: 11, padding: "1px 8px", flex: "none" }}
          onClick={() => void revealModels()}
        >
          SHOW ON DISK
        </button>
        {(location?.custom || (!location && prefDir)) && (
          <button
            className="chip"
            data-testid="prefs-models-default"
            data-hint="Points the model store back at the built-in location"
            style={{ fontSize: 11, padding: "2px 9px", flex: "none" }}
            onClick={() => {
              if (anyInstalled && location) setPendingMove({ target: location.defaultBase, pref: "" });
              else setPref({ modelStoreDir: "" });
            }}
          >
            USE DEFAULT
          </button>
        )}
      </div>
      {pendingMove && (
        <div data-testid="prefs-models-move-offer" style={{ marginTop: 9, fontSize: 13.5, color: "var(--text-body)", lineHeight: 1.55 }}>
          Move the installed models to {pendingMove.target}? They copy over first; the old copies are
          removed only after every file verifies. Switching without moving leaves the old copies where
          they are, and each tool offers its download again at the new location.
          <div style={{ display: "flex", gap: 8, marginTop: 7 }}>
            <button
              className="chip"
              data-testid="prefs-models-move"
              disabled={working}
              data-hint="Copies the models to the new location, then removes the old copies"
              style={{ fontSize: 11, padding: "2px 9px" }}
              onClick={() => moveThenApply(pendingMove)}
            >
              MOVE MODELS
            </button>
            <button
              className="chip"
              data-testid="prefs-models-switch"
              disabled={working}
              data-hint="Uses the new location and leaves the old copies behind"
              style={{ fontSize: 11, padding: "2px 9px" }}
              onClick={() => applyLocation(pendingMove.pref === "" ? location?.defaultBase ?? pendingMove.target : pendingMove.pref)}
            >
              SWITCH ONLY
            </button>
            <button
              className="chip"
              data-testid="prefs-models-move-cancel"
              data-hint="Keeps the current model location"
              style={{ fontSize: 11, padding: "2px 9px" }}
              onClick={() => setPendingMove(null)}
            >
              CANCEL
            </button>
          </div>
        </div>
      )}
      {moveError && (
        <div data-testid="prefs-models-move-error" style={{ marginTop: 7, fontSize: 13.5, color: "var(--reject)", lineHeight: 1.5 }}>
          {moveError}
        </div>
      )}
    </div>
  );
}

function AppZoomControl() {
  const [zoom, setZoom] = useState<number>(() => uiPref("chromeZoom", CHROME_ZOOM_DEFAULT));
  return (
    <div className="zoom-seg" role="group" aria-label="App zoom" style={{ border: "1px solid var(--line-4)", width: "fit-content" }}>
      {CHROME_ZOOM_STEPS.map((next) => (
        <button
          key={next}
          data-active={zoom === next} aria-pressed={!!(zoom === next)}
          data-testid={`prefs-app-zoom-${Math.round(next * 100)}`}
          data-hint={`Scales app controls to ${Math.round(next * 100)} percent`}
          style={{ fontSize: 11, padding: "1px 9px" }}
          onClick={() => {
            setZoom(next);
            setUiPref("chromeZoom", next);
            applyChromeZoom(next);
          }}
        >
          {Math.round(next * 100)}%
        </button>
      ))}
    </div>
  );
}

function HotkeysPanel({
  state,
  capturing,
  setCapturing,
  query,
  setQuery,
  setHotkeys,
}: {
  state: State;
  capturing: string | null;
  setCapturing: (id: string | null) => void;
  query: string;
  setQuery: (value: string) => void;
  setHotkeys: (next: Record<string, string>) => void;
}) {
  const overrides = state.prefs.hotkeys;
  const clashes = conflicts(overrides);
  const clashing = new Set([...clashes.values()].flat());
  const rows = searchCommands(query, overrides).filter((command) => command.id !== "select.polish" || polishEnabled());
  const grouped = GROUP_ORDER.map((group) => ({
    group,
    items: rows.filter((command) => command.group === group),
  })).filter((group) => group.items.length > 0);

  const doExport = () => {
    const url = URL.createObjectURL(new Blob([exportHotkeys(overrides)], { type: "application/json" }));
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = "heeler-hotkeys.json";
    anchor.click();
    URL.revokeObjectURL(url);
    logMsg("info", "Exported hotkeys");
  };
  const doImport = (file: File) => {
    void file.text().then((text) => {
      try {
        const { hotkeys, dropped } = importHotkeys(text);
        setHotkeys(hotkeys);
        logMsg(
          dropped.length ? "warn" : "info",
          dropped.length
            ? `Imported hotkeys; ignored ${dropped.length} unknown command${dropped.length === 1 ? "" : "s"}: ${dropped.join(", ")}`
            : "Imported hotkeys",
        );
      } catch (error) {
        logMsg("error", `That is not a hotkey map: ${String(error)}`);
      }
    });
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", minHeight: 0, height: "100%" }} data-pref-row="keyboard-shortcuts">
      <div style={{ display: "flex", alignItems: "center", gap: 6, padding: "10px 12px", borderBottom: "1px solid var(--line-1)" }}>
        <input
          aria-label="Filter keyboard shortcuts" data-testid="hotkey-search"
          data-hint="Filters commands by name, group, description, or current shortcut"
          placeholder="Filter shortcuts..."
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          style={{ flex: 1, background: "var(--bg-app)", border: "1px solid var(--line-4)", color: "var(--text-body)", fontSize: 13.5, padding: "5px 7px", outline: "none" }}
        />
        <button className="chip" data-testid="hotkey-export" data-hint="Saves this shortcut map to a JSON file" style={{ fontSize: 11, padding: "2px 8px" }} onClick={doExport}>
          EXPORT
        </button>
        <label className="chip" data-hint="Loads a shortcut map from a JSON file" style={{ fontSize: 11, padding: "2px 8px", cursor: "pointer" }}>
          IMPORT
          <input
            type="file"
            accept="application/json,.json"
            aria-label="Import keyboard shortcuts" data-testid="hotkey-import"
            data-hint="Loads a shortcut map from the selected JSON file"
            style={{ display: "none" }}
            onChange={(event) => {
              const file = event.target.files?.[0];
              if (file) doImport(file);
              event.target.value = "";
            }}
          />
        </label>
        <span data-hint="Restores every default shortcut; available after a shortcut is customized"><button
          className="chip"
          data-testid="hotkey-reset-all"
          data-hint="Restores every default shortcut"
          disabled={Object.keys(overrides).length === 0}
          style={{ fontSize: 11, padding: "2px 8px" }}
          onClick={() => setHotkeys({})}
        >
          RESET ALL
        </button></span>
      </div>
      {clashes.size > 0 && (
        <div data-testid="hotkey-conflicts" style={{ fontSize: 13.5, color: "var(--reject)", padding: "6px 12px", lineHeight: 1.5 }}>
          {clashes.size} key{clashes.size === 1 ? "" : "s"} bound to more than one command that can fire at the same time: {[...clashes.keys()].join(", ")}
        </div>
      )}
      <div style={{ flex: 1, overflowY: "auto", padding: "4px 0 10px" }} data-testid="hotkey-list">
        {grouped.length === 0 && <div style={{ fontSize: 13.5, color: "var(--text-ghost)", padding: "10px 12px" }}>Nothing matches "{query}". Try a command, group, or key.</div>}
        {grouped.map((group) => (
          <div key={group.group}>
            <div className="kicker" style={{ fontSize: 10, padding: "9px 12px 3px", position: "sticky", top: 0, background: "var(--bg-panel)" }}>
              {group.group}
            </div>
            {group.items.map((spec) => {
              const binding = bindingFor(spec.id, overrides);
              return (
                <HotkeyRow
                  key={spec.id}
                  spec={spec}
                  binding={binding}
                  clash={clashing.has(spec.id)}
                  capturing={capturing === spec.id}
                  onCapture={() => setCapturing(capturing === spec.id ? null : spec.id)}
                  onClear={() => setHotkeys({ ...overrides, [spec.id]: "" })}
                  onReset={() => {
                    const next = { ...overrides };
                    delete next[spec.id];
                    setHotkeys(next);
                  }}
                />
              );
            })}
          </div>
        ))}
      </div>
      <div style={{ fontSize: 11, color: "var(--text-ghost)", borderTop: "1px solid var(--line-1)", padding: "6px 12px" }}>
        {COMMANDS.length} commands · click a key to rebind, esc to cancel
      </div>
    </div>
  );
}

function SettingsCategory({
  category,
  state,
  dispatch,
  landing,
}: {
  category: Exclude<Category, "hotkeys">;
  state: State;
  dispatch: D;
  landing: SettingId | null;
}) {
  const setPref = (prefs: Partial<State["prefs"]>) => dispatch({ type: "set_prefs", prefs });
  const defaultDepthModel = isDepthModelId(state.prefs.depthModel) ? state.prefs.depthModel : "v2_small";
  const recents = clampRecents(state.prefs.paletteRecents);
  const customBands = Math.min(8, Math.max(1, state.prefs.consoleCustomMax));
  const [ribbonMin, ribbonMax] = ribbonBounds(state.prefs);
  const previewEdge = clampPreviewEdge(state.prefs.previewEdge);
  const gestureEdge = clampGesturePreviewEdge(state.prefs.gesturePreviewEdge, previewEdge);
  // The update-backup policy lives outside the catalog (26.3), so it is
  // not one of state.prefs: read from its own file on mount, written
  // back on each flip. null while the read is in flight.
  const [upgradeBackup, setUpgradeBackup] = useState<boolean | null>(null);
  useEffect(() => {
    let cancelled = false;
    void catalogUpgradeAlwaysBackup().then((on) => { if (!cancelled) setUpgradeBackup(on); });
    return () => { cancelled = true; };
  }, []);
  const flipUpgradeBackup = () => {
    const next = !(upgradeBackup === true);
    setUpgradeBackup(next);
    void setCatalogUpgradeAlwaysBackup(next);
  };

  return (
    <div style={{ height: "100%", overflowY: "auto", padding: "16px 20px 28px" }} data-testid={`prefs-panel-${category}`}>
      <CategoryHeading category={category} />
      {category === "general" && (
        <>
          <SettingBlock
            id="delete-heals"
            landing={landing}
            control={
              <div
                className="toggle"
                data-on={state.deleteHeals}
                role="switch"
                aria-checked={state.deleteHeals}
                data-testid="prefs-delete-heals"
                data-hint={state.deleteHeals ? "Keeps graph neighbors connected after deletion" : "Leaves graph neighbors disconnected after deletion"}
                onClick={() => dispatch({ type: "set_ui_setting", key: "deleteHeals", value: !state.deleteHeals })}
              >
                <div className="dot" />
              </div>
            }
          />
          <SettingBlock
            id="confirm-delete-take"
            landing={landing}
            control={
              <div
                className="toggle"
                data-on={state.prefs.confirmDeleteTake}
                role="switch"
                aria-checked={state.prefs.confirmDeleteTake}
                data-testid="prefs-confirm-delete-take"
                data-hint={state.prefs.confirmDeleteTake ? "Deleting a take asks first" : "Deleting a take happens immediately, no dialog"}
                onClick={() =>
                  dispatch({ type: "set_prefs", prefs: { confirmDeleteTake: !state.prefs.confirmDeleteTake } })
                }
              >
                <div className="dot" />
              </div>
            }
          />
          <SettingBlock
            id="autosave-delay"
            landing={landing}
            control={
              <NumericSetting
                id="autosave-delay"
                landing={landing}
                label="Delay"
                testid="prefs-autosave-delay"
                value={clampAutosaveDelay(state.prefs.autosaveDelayMs)}
                lo={100}
                hi={3000}
                suffix=" ms"
                onChange={(value) => setPref({ autosaveDelayMs: clampAutosaveDelay(value) })}
              />
            }
          />
          <SettingBlock
            id="check-updates"
            landing={landing}
            control={
              <div
                className="toggle"
                data-on={state.prefs.checkUpdatesOnLaunch}
                role="switch"
                aria-checked={state.prefs.checkUpdatesOnLaunch}
                data-testid="prefs-check-updates"
                data-hint={state.prefs.checkUpdatesOnLaunch ? "Stops asking the release list at launch; Help > Check for Updates still works" : "Asks the release list at launch and says when a newer Heeler exists"}
                onClick={() => setPref({ checkUpdatesOnLaunch: !state.prefs.checkUpdatesOnLaunch })}
              >
                <div className="dot" />
              </div>
            }
          />
          {/* Development builds only. A shipped build cannot promise
              the previews behind this toggle (tethering answers one
              Panasonic body and no other has been tried), so it does
              not offer the toggle either: no grayed row, no tooltip
              about a build the user does not have. */}
          {previewBuild() && (
            <SettingBlock
              id="experimental-features"
              landing={landing}
              control={
                <div
                  className="toggle"
                  data-on={state.prefs.experimentalFeatures}
                  role="switch"
                  aria-checked={state.prefs.experimentalFeatures}
                  data-testid="prefs-experimental"
                  data-hint={state.prefs.experimentalFeatures ? "Hides in-development previews like the Tether tab" : "Shows in-development previews like the Tether tab"}
                  onClick={() => {
                    const next = !state.prefs.experimentalFeatures;
                    setPref({ experimentalFeatures: next });
                    if (!next) {
                      // A running tether session and any connected camera
                      // are the hidden tab's live halves: stopping them
                      // here keeps the backend from holding a folder or a
                      // USB interface the user can no longer see.
                      void tetherStop().catch(() => undefined);
                      void usbCameraDisconnect().catch(() => undefined);
                      logMsg("info", "Experimental features off: tether session stopped, camera disconnected");
                    }
                  }}
                >
                  <div className="dot" />
                </div>
              }
            />
          )}
        </>
      )}
      {category === "interface" && (
        <>
          <SettingBlock id="app-zoom" landing={landing} control={<AppZoomControl />} />
          <SettingBlock
            id="expand-on-enable"
            landing={landing}
            control={
              <div
                className="toggle"
                data-on={state.prefs.expandSectionOnEnable}
                role="switch"
                aria-checked={state.prefs.expandSectionOnEnable}
                data-testid="prefs-expand-on-enable"
                data-hint={state.prefs.expandSectionOnEnable ? "A section unfolds when its switch turns on" : "A section stays folded when its switch turns on"}
                onClick={() =>
                  dispatch({ type: "set_prefs", prefs: { expandSectionOnEnable: !state.prefs.expandSectionOnEnable } })
                }
              >
                <div className="dot" />
              </div>
            }
          />
          <SettingBlock
            id="palette-recents"
            landing={landing}
            control={
              <NumericSetting
                id="palette-recents"
                landing={landing}
                label="Nodes"
                testid="prefs-palette-recents"
                value={recents}
                lo={RECENTS_MIN}
                hi={RECENTS_MAX}
                onChange={(value) => setPref({ paletteRecents: clampRecents(value) })}
              />
            }
          />
          <SettingBlock
            id="console-customs"
            landing={landing}
            control={
              <NumericSetting
                id="console-customs"
                landing={landing}
                label="Bands"
                testid="prefs-console-customs"
                value={customBands}
                lo={1}
                hi={8}
                onChange={(value) => setPref({ consoleCustomMax: Math.min(8, Math.max(1, value)) })}
              />
            }
          />
          <SettingBlock
            id="curve-mode"
            landing={landing}
            control={
              <div className="zoom-seg" role="group" aria-label="Curves channels" style={{ border: "1px solid var(--line-4)", width: "fit-content" }}>
                {(
                  [
                    ["rgb", "RGB", "Curves opens on the RGB channels"],
                    ["cmy", "CMY", "Curves opens on the same curves seen as ink: C, M and Y"],
                  ] as const
                ).map(([id, label, hint]) => (
                  <button
                    key={id}
                    data-active={(state.prefs.curveMode ?? "rgb") === id}
                    aria-pressed={(state.prefs.curveMode ?? "rgb") === id}
                    data-testid={`prefs-curve-mode-${id}`}
                    data-hint={hint}
                    style={{ fontSize: 11, padding: "1px 9px" }}
                    onClick={() => setPref({ curveMode: id })}
                  >
                    {label}
                  </button>
                ))}
              </div>
            }
          />
          <SettingBlock
            id="shape-line-width"
            landing={landing}
            control={
              <NumericSetting
                id="shape-line-width"
                landing={landing}
                label="Thickness"
                testid="prefs-shape-line-width"
                value={state.prefs.shapeLineWidth}
                lo={SHAPE_LINE_WIDTH_RANGE[0]}
                hi={SHAPE_LINE_WIDTH_RANGE[1]}
                suffix=" px"
                step={1}
                onChange={(value) => setPref({ shapeLineWidth: clampShapeLineWidth(value) })}
              />
            }
          />
          <SettingBlock
            id="line-color"
            landing={landing}
            control={
              <div>
                <ColorField
                  value={state.prefs.lineColor ?? DEFAULT_PREFS.lineColor}
                  onChange={(color) => setPref({ lineColor: color })}
                  label="Line color"
                  testid="prefs-line-color"
                  hint="The color the lines over the photograph start in"
                />
              </div>
            }
          />
          <SettingBlock
            id="line-color-auto"
            landing={landing}
            control={
              <div
                className="toggle"
                data-on={state.prefs.lineColorAuto ?? false}
                role="switch"
                aria-checked={state.prefs.lineColorAuto ?? false}
                data-testid="prefs-line-color-auto"
                data-hint={state.prefs.lineColorAuto ? "Lines take the opposite of the photograph's average" : "Lines take the line color"}
                onClick={() => setPref({ lineColorAuto: !(state.prefs.lineColorAuto ?? false) })}
              >
                <div className="dot" />
              </div>
            }
          />
          <SettingBlock
            id="viewer-zoom-speed"
            landing={landing}
            control={
              <NumericSetting
                id="viewer-zoom-speed"
                landing={landing}
                label="Sensitivity"
                testid="prefs-viewer-zoom-speed"
                value={Math.round((clampViewerZoomRate(state.prefs.viewerZoomRate) / DEFAULT_PREFS.viewerZoomRate) * 100)}
                lo={33}
                hi={267}
                suffix="%"
                onChange={(value) => setPref({ viewerZoomRate: clampViewerZoomRate(DEFAULT_PREFS.viewerZoomRate * value / 100) })}
              />
            }
          />
          <SettingBlock
            id="viewer-rotation-step"
            landing={landing}
            control={
              <NumericSetting
                id="viewer-rotation-step"
                landing={landing}
                label="Degrees"
                testid="prefs-viewer-rotation-step"
                value={clampViewerRotationStep(state.prefs.viewerRotationStep)}
                lo={1}
                hi={15}
                suffix="°"
                onChange={(value) => setPref({ viewerRotationStep: clampViewerRotationStep(value) })}
              />
            }
          />
          <SettingBlock
            id="navigator-size"
            landing={landing}
            control={
              <NumericSetting
                id="navigator-size"
                landing={landing}
                label="Size"
                testid="prefs-navigator-size"
                value={clampNavigatorSize(state.prefs.navigatorSize)}
                lo={NAVIGATOR_SIZE_RANGE[0]}
                hi={NAVIGATOR_SIZE_RANGE[1]}
                suffix="%"
                step={1}
                onChange={(value) => setPref({ navigatorSize: clampNavigatorSize(value) })}
              />
            }
          />
          <SettingBlock
            id="wheel-zoom-direction"
            landing={landing}
            control={
              <div
                className="toggle"
                data-on={state.prefs.wheelZoomInverted ?? false}
                role="switch"
                aria-checked={state.prefs.wheelZoomInverted ?? false}
                data-testid="prefs-wheel-zoom-invert"
                data-hint={state.prefs.wheelZoomInverted ? "Scrolling up zooms out" : "Scrolling up zooms in"}
                onClick={() => setPref({ wheelZoomInverted: !(state.prefs.wheelZoomInverted ?? false) })}
              >
                <div className="dot" />
              </div>
            }
          />
          <SettingBlock
            id="gpu-previews"
            landing={landing}
            control={
              <div
                className="toggle"
                data-on={state.prefs.gpuPreviews ?? true}
                role="switch"
                aria-checked={state.prefs.gpuPreviews ?? true}
                data-testid="prefs-gpu-previews"
                data-hint={state.prefs.gpuPreviews ?? true ? "Previews render on the graphics card" : "Previews render on the CPU"}
                onClick={() => setPref({ gpuPreviews: !(state.prefs.gpuPreviews ?? true) })}
              >
                <div className="dot" />
              </div>
            }
          />
          <SettingBlock
            id="preview-settle"
            landing={landing}
            control={
              <div className="zoom-seg" role="group" aria-label="Settled preview" style={{ border: "1px solid var(--line-4)", width: "fit-content" }}>
                {(
                  [
                    ["screen", "Screen", "The reduced tier at the settled edge: quick, and what the preview has always shown"],
                    ["full", "Full", "The whole photograph at its own pixels once your hand is off: the picture the export makes, seconds per edit on a large photograph"],
                  ] as const
                ).map(([id, label, hint]) => (
                  <button
                    key={id}
                    data-active={(state.prefs.settledPreview ?? "screen") === id}
                    aria-pressed={(state.prefs.settledPreview ?? "screen") === id}
                    data-testid={`prefs-settled-preview-${id}`}
                    data-hint={hint}
                    style={{ fontSize: 11, padding: "1px 9px" }}
                    onClick={() => setPref({ settledPreview: id })}
                  >
                    {label}
                  </button>
                ))}
              </div>
            }
          />
          <SettingBlock
            id="preview-settle-quality"
            landing={landing}
            control={
              <div className="zoom-seg" role="group" aria-label="Settled frame quality" style={{ border: "1px solid var(--line-4)", width: "fit-content" }}>
                {(
                  [
                    ["smaller", "Smaller", "JPEG quality 75: the lightest frame, for a slow machine or a small display"],
                    ["balanced", "Balanced", "JPEG quality 85: 42% fewer bytes than Sharper for a difference that does not read at Fit"],
                    ["sharper", "Sharper", "JPEG quality 94, the reduced frames' own: for a large display where the settle shows near its own pixels"],
                  ] as const
                ).map(([id, label, hint]) => (
                  <button
                    key={id}
                    data-active={(state.prefs.settleQuality ?? "balanced") === id}
                    aria-pressed={(state.prefs.settleQuality ?? "balanced") === id}
                    data-testid={`prefs-settle-quality-${id}`}
                    data-hint={hint}
                    style={{ fontSize: 11, padding: "1px 9px" }}
                    onClick={() => setPref({ settleQuality: id })}
                  >
                    {label}
                  </button>
                ))}
              </div>
            }
          />
          <SettingBlock
            id="preview-color"
            landing={landing}
            control={
              <div className="pstack">
                <div className="zoom-seg" role="group" aria-label="Preview color" style={{ border: "1px solid var(--line-4)", width: "fit-content" }}>
                  {PREVIEW_SPACES.map(({ id, label, hint }) => (
                    <button
                      key={id}
                      data-active={(state.prefs.previewSpace ?? "auto") === id}
                      aria-pressed={(state.prefs.previewSpace ?? "auto") === id}
                      data-testid={`prefs-preview-space-${id}`}
                      data-hint={hint}
                      style={{ fontSize: 11, padding: "1px 9px" }}
                      onClick={() => setPref({ previewSpace: id })}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                <span data-testid="prefs-preview-space-now" style={{ fontSize: 11, opacity: 0.7 }}>
                  Showing {VIEW_SPACE_LABEL[viewSpace(state)]} now{state.softProof ? ", held by View > Soft Proof in sRGB" : ""}
                </span>
              </div>
            }
          />
          <SettingBlock
            id="preview-quality"
            landing={landing}
            control={
              <div className="pstack">
                <NumericSetting
                  id="preview-quality"
                  landing={landing}
                  label="Settled edge, at least"
                  testid="prefs-preview-edge"
                  value={previewEdge}
                  lo={1024}
                  hi={4096}
                  suffix=" px"
                  onChange={(value) => {
                    const next = clampPreviewEdge(value);
                    setPref({
                      previewEdge: next,
                      gesturePreviewEdge: clampGesturePreviewEdge(gestureEdge, next),
                    });
                  }}
                />
                <NumericSetting
                  id="preview-quality"
                  landing={landing}
                  label="Live edge"
                  testid="prefs-gesture-preview-edge"
                  value={gestureEdge}
                  lo={512}
                  hi={Math.min(2048, previewEdge)}
                  suffix=" px"
                  onChange={(value) => setPref({ gesturePreviewEdge: clampGesturePreviewEdge(value, previewEdge) })}
                />
              </div>
            }
          />
          <SettingBlock
            id="ribbon-sizing"
            landing={landing}
            control={
              <div className="pstack">
                <NumericSetting
                  id="ribbon-sizing"
                  landing={landing}
                  label="Minimum"
                  testid="prefs-ribbon-min"
                  value={ribbonMin}
                  lo={100}
                  hi={Math.min(260, ribbonMax)}
                  suffix=" px"
                  onChange={(value) => setPref({ ribbonMinWidth: Math.min(value, ribbonMax) })}
                />
                <NumericSetting
                  id="ribbon-sizing"
                  landing={landing}
                  label="Maximum"
                  testid="prefs-ribbon-max"
                  value={ribbonMax}
                  lo={ribbonMin}
                  hi={640}
                  suffix=" px"
                  onChange={(value) => setPref({ ribbonMaxWidth: Math.max(value, ribbonMin) })}
                />
              </div>
            }
          />
          <SettingBlock
            id="thumbnail-quality"
            landing={landing}
            control={
              <NumericSetting
                id="thumbnail-quality"
                landing={landing}
                label="Longest edge"
                testid="prefs-thumbnail-edge"
                value={clampThumbnailEdge(state.prefs.thumbnailEdge)}
                lo={240}
                hi={1200}
                suffix=" px"
                onChange={(value) => setPref({ thumbnailEdge: clampThumbnailEdge(value) })}
              />
            }
          />
        </>
      )}
      {category === "brush" && (
        <>
          <SettingBlock
            id="grain-steps"
            landing={landing}
            control={
              <div className="pstack">
                <NumericSetting
                  id="grain-steps"
                  landing={landing}
                  label={`${modLabel("alt")} + [ and ]`}
                  testid="prefs-grain-step"
                  value={clampGrainStep(state.prefs.brushGrainStep ?? DEFAULT_PREFS.brushGrainStep)}
                  lo={1}
                  hi={90}
                  suffix="°"
                  onChange={(value) => setPref({ brushGrainStep: clampGrainStep(value) })}
                />
                <NumericSetting
                  id="grain-steps"
                  landing={landing}
                  label={`${modLabel("shift")} + ${modLabel("alt")} + [ and ]`}
                  testid="prefs-grain-fine-step"
                  value={clampGrainStep(state.prefs.brushGrainFineStep ?? DEFAULT_PREFS.brushGrainFineStep)}
                  lo={1}
                  hi={90}
                  suffix="°"
                  onChange={(value) => setPref({ brushGrainFineStep: clampGrainStep(value) })}
                />
              </div>
            }
          />
          <SettingBlock
            id="mask-overlay-color"
            landing={landing}
            control={
              /* A dropdown whose field and rows keep each color's dot beside its
name (2026-09-30: "make the 4 color options a dropdown option menu
but keep the color dots with labels").*/
              <MenuField
                testid="prefs-mask-color"
                label="Mask overlay color"
                size="regular"
                fitLabels={MASK_OVERLAY_COLORS.map((c) => c.label)}
                value={state.prefs.maskOverlayColor ?? "red"}
                options={MASK_OVERLAY_COLORS.map((c) => ({
                  id: c.id,
                  label: c.label,
                  swatch: `rgb(${c.rgb})`,
                  hint: `Uses ${c.label.toLowerCase()} for mask overlays and brush washes`,
                }))}
                onChange={(id) => setPref({ maskOverlayColor: id as State["prefs"]["maskOverlayColor"] })}
              />
            }
          />
          <SettingBlock
            id="mask-overlay-opacity"
            landing={landing}
            control={
              <NumericSetting
                id="mask-overlay-opacity"
                landing={landing}
                label="Where white"
                testid="prefs-mask-overlay-opacity"
                value={clampMaskOverlayOpacity(state.prefs.maskOverlayOpacity)}
                lo={0}
                hi={100}
                step={1}
                suffix="%"
                onChange={(value) => setPref({ maskOverlayOpacity: clampMaskOverlayOpacity(value) })}
              />
            }
          />
        </>
      )}
      {category === "import" && (
        <>
          <SettingBlock
            id="raw-profile"
            landing={landing}
            control={
              /* The Source section's own dropdowns, sized together to the longest
choice in the two (2026-09-29: "update Preferences > File & Import to
also be a dropdown option menu as well").*/
              <MenuField
                testid="prefs-raw-profile"
                label="RAW default profile"
                size="regular"
                fitLabels={RAW_DEFAULTS_FIT}
                value={state.rawProfile}
                options={PROFILE_CHOICES.map((o) => ({
                  ...o,
                  hint: `Starts newly imported RAW files with the ${o.label.toLowerCase()} profile`,
                }))}
                onChange={(value) => dispatch({ type: "set_ui_setting", key: "rawProfile", value })}
              />
            }
          />
          <SettingBlock
            id="raw-sharpening"
            landing={landing}
            control={
              <MenuField
                testid="prefs-raw-sharpening"
                label="RAW default sharpening"
                size="regular"
                fitLabels={RAW_DEFAULTS_FIT}
                value={state.rawSharpening}
                options={SHARPENING_CHOICES.filter((o) => (RAW_SHARPENING as readonly string[]).includes(o.id)).map((o) => ({
                  ...o,
                  hint:
                    o.id === "off"
                      ? "Starts newly imported RAW files with no capture sharpening"
                      : `Starts newly imported RAW files with ${o.label.toLowerCase()} capture sharpening`,
                }))}
                onChange={(value) => dispatch({ type: "set_ui_setting", key: "rawSharpening", value })}
              />
            }
          />
          {/* Tethering's defaults open and close with the Tether tab
(2026-09-29: "Tether is hidden right now, so should this").*/}
          {tetherShown(state.prefs) && (
          <SettingBlock
            id="tether-defaults"
            landing={landing}
            control={
              <div className="pstack">
                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <button
                    className="chip"
                    data-testid="prefs-tether-destination"
                    data-hint="Chooses where new tether sessions move arriving files"
                    style={{ fontSize: 11, padding: "2px 9px", flex: "none" }}
                    onClick={() => void pickExportFolder().then((folder) => folder && setPref({ tetherDestination: folder }))}
                  >
                    DESTINATION
                  </button>
                  <span className="tnum" data-testid="prefs-tether-destination-path" style={{ fontSize: 11, color: "var(--text-faint)", minWidth: 0, wordBreak: "break-all" }}>
                    {state.prefs.tetherDestination || "leave files in the hot folder"}
                  </span>
                  {state.prefs.tetherDestination && (
                    <button className="chip" data-testid="prefs-tether-destination-clear" data-hint="Leaves tethered files in the hot folder" style={{ fontSize: 11, padding: "1px 6px" }} onClick={() => setPref({ tetherDestination: "" })}>
                      ✕
                    </button>
                  )}
                </div>
                <input
                  data-testid="prefs-tether-pattern"
                  data-hint="Sets the naming pattern for new tether sessions"
                  aria-label="Tether naming pattern"
                  value={state.prefs.tetherNamingPattern ?? ""}
                  placeholder="{date}-{seq}-{name}"
                  spellCheck={false}
                  onChange={(event) => setPref({ tetherNamingPattern: event.target.value })}
                  style={{ background: "var(--bg-app)", border: "1px solid var(--line-4)", color: "var(--text-body)", fontSize: 13.5, padding: "5px 7px", outline: "none" }}
                />
                <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                  <span style={{ fontSize: 13.5, color: "var(--text-faint)" }}>Auto-advance</span>
                  <div
                    className="toggle"
                    data-on={state.prefs.tetherAutoAdvance ?? true}
                    role="switch" aria-label="Show new tethered arrivals" tabIndex={0} onKeyDown={e=>{if(e.key === " " || e.key === "Enter"){e.preventDefault();e.currentTarget.click();}}}
                    aria-checked={state.prefs.tetherAutoAdvance ?? true}
                    data-testid="prefs-tether-auto-advance"
                    data-hint="Makes each tethered arrival the active photograph"
                    onClick={() => setPref({ tetherAutoAdvance: !(state.prefs.tetherAutoAdvance ?? true) })}
                  >
                    <div className="dot" />
                  </div>
                </div>
                <NumericSetting
                  id="tether-defaults"
                  landing={landing}
                  label="Poll interval"
                  testid="prefs-tether-poll"
                  value={clampTetherPoll(state.prefs.tetherPollMs)}
                  lo={500}
                  hi={10000}
                  suffix=" ms"
                  onChange={(value) => setPref({ tetherPollMs: clampTetherPoll(value) })}
                />
              </div>
            }
          />
          )}
        </>
      )}
      {category === "export" && (
        <>
          <SettingBlock
            id="export-defaults"
            landing={landing}
            control={
              <div className="pstack">
                {/* Eight formats of unequal width wrapped onto two lines: the sloppiness
the owner named in the Source section (2026-09-29), so the same
dropdown.*/}
                <MenuField
                  testid="prefs-export-format"
                  label="Default export format"
                  size="regular"
                  fitLabels={EXPORT_FORMATS.map((f) => f.toUpperCase())}
                  value={state.prefs.exportDefaultFormat ?? "jpeg"}
                  options={EXPORT_FORMATS.map((f) => ({
                    id: f,
                    label: f.toUpperCase(),
                    hint: `Starts new export batches in ${f.toUpperCase()} format`,
                  }))}
                  onChange={(format) => setPref({ exportDefaultFormat: format as (typeof EXPORT_FORMATS)[number] })}
                />
                <input
                  data-testid="prefs-export-template"
                  data-hint="Sets the filename template inherited by new export batches"
                  aria-label="Default export filename template"
                  value={state.prefs.exportTemplate ?? DEFAULT_PREFS.exportTemplate}
                  onChange={(event) => setPref({ exportTemplate: event.target.value })}
                  spellCheck={false}
                  style={{ background: "var(--bg-app)", border: "1px solid var(--line-4)", color: "var(--text-body)", fontSize: 13.5, padding: "5px 7px", outline: "none" }}
                />
                <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                  <span style={{ fontSize: 13.5, color: "var(--text-faint)" }}>Keep metadata</span>
                  <div
                    className="toggle"
                    data-on={state.prefs.exportKeepMetadata ?? true}
                    role="switch"
                    aria-checked={state.prefs.exportKeepMetadata ?? true}
                    aria-label="Keep export metadata" tabIndex={0} onKeyDown={e=>{if(e.key === " " || e.key === "Enter"){e.preventDefault();e.currentTarget.click();}}}
                    data-testid="prefs-export-metadata"
                    data-hint="Keeps camera metadata in Quick Export and new export batches"
                    onClick={() => setPref({ exportKeepMetadata: !(state.prefs.exportKeepMetadata ?? true) })}
                  >
                    <div className="dot" />
                  </div>
                </div>
              </div>
            }
          />
          <SettingBlock
            id="export-overwrite"
            landing={landing}
            control={
              /* The switch alone in its cell, as every other switch row is; what it
does and the half of the rule that is not a preference are one
description below (2026-09-30: "the checkbox and help text are pushed
up against each other").*/
              <div
                className="toggle"
                data-on={state.prefs.exportNeverOverwrite ?? true}
                role="switch"
                aria-checked={state.prefs.exportNeverOverwrite ?? true}
                data-testid="prefs-export-overwrite"
                data-hint="Writes to the next free name instead of over a file that is already there"
                onClick={() =>
                  setPref({ exportNeverOverwrite: !(state.prefs.exportNeverOverwrite ?? true) })
                }
              >
                <div className="dot" />
              </div>
            }
          />
          <SettingBlock
            id="quick-export"
            landing={landing}
            control={
              <div style={{ fontSize: 13.5, color: "var(--text-faint)", lineHeight: 1.5 }}>
                Right-click the title-bar Export button to set shared quality and output size. New batches inherit those values.
              </div>
            }
          />
        </>
      )}
      {category === "scripting" && (
        <>
          <SettingBlock
            id="python-api"
            landing={landing}
            control={
              <div
                className="toggle"
                data-on={state.apiEnabled}
                role="switch"
                aria-checked={state.apiEnabled}
                data-testid="prefs-api-toggle"
                data-hint={state.apiEnabled ? "Allows local token-protected Python control" : "Prevents external Python control"}
                onClick={() => dispatch({ type: "set_ui_setting", key: "apiEnabled", value: !state.apiEnabled })}
              >
                <div className="dot" />
              </div>
            }
          />
          <SettingBlock
            id="share-link"
            landing={landing}
            control={
              /* 2026-09-30: "the two options for 'With token' and 'Just IP and port'
should be a dropdown option menu".*/
              <MenuField
                testid="prefs-serve-link"
                label="Media server share link"
                size="regular"
                fitLabels={SHARE_LINK_CHOICES.map((c) => c.label)}
                value={state.prefs.serveSimpleLink ? "simple" : "token"}
                options={SHARE_LINK_CHOICES}
                onChange={(id) => setPref({ serveSimpleLink: id === "simple" })}
              />
            }
          />
        </>
      )}
      {category === "assistant" && (
        <AssistantSettings
          state={state}
          dispatch={dispatch}
          block={(id, control) => <SettingBlock key={id} id={id} landing={landing} control={control} />}
        />
      )}
      {category === "models" && (
        <>
          <SettingBlock
            id="depth-edges"
            landing={landing}
            control={
              <NumericSetting
                id="depth-edges"
                landing={landing}
                label="Edges"
                testid="prefs-depth-edges"
                value={clampDepthSetting(state.prefs.depthEdges, DEFAULT_PREFS.depthEdges)}
                lo={0}
                hi={100}
                onChange={(value) => setPref({ depthEdges: clampDepthSetting(value, DEFAULT_PREFS.depthEdges) })}
              />
            }
          />
          <SettingBlock
            id="depth-flatten"
            landing={landing}
            control={
              <NumericSetting
                id="depth-flatten"
                landing={landing}
                label="Flatten"
                testid="prefs-depth-flatten"
                value={clampDepthSetting(state.prefs.depthFlatten, DEFAULT_PREFS.depthFlatten)}
                lo={0}
                hi={100}
                onChange={(value) => setPref({ depthFlatten: clampDepthSetting(value, DEFAULT_PREFS.depthFlatten) })}
              />
            }
          />
          <SettingBlock
            id="depth-model"
            landing={landing}
            control={
              <MenuField
                testid="prefs-depth-model"
                label="Default depth model"
                size="regular"
                fitLabels={DEPTH_MODELS.map((m) => m.short)}
                value={defaultDepthModel}
                options={DEPTH_MODELS.map((m) => ({
                  id: m.id,
                  label: m.short,
                  hint:
                    m.id === "v2_small"
                      ? "New photographs read depth with Depth Anything V2 Small: small and fast"
                      : "New photographs read depth with Depth Anything 3 Mono Large: relief inside a subject, about four times the time",
                }))}
                onChange={(id) => {
                  if (!isDepthModelId(id)) return;
                  // Detail follows to the new model's own sizes.
                  setPref({ depthModel: id, depthSize: snapDepthSize(state.prefs.depthSize, id) });
                }}
              />
            }
          />
          <SettingBlock
            id="depth-size"
            landing={landing}
            control={
              /* 2026-09-30: "the 3 options for 518, 700, and 1036 should
be a dropdown option menu".*/
              <MenuField
                testid="prefs-depth-size"
                label="Depth map detail"
                size="regular"
                fitLabels={[...DEPTH_SIZES, ...DA3_DEPTH_SIZES].map(String)}
                value={String(snapDepthSize(state.prefs.depthSize, defaultDepthModel))}
                options={depthSizesFor(defaultDepthModel).map((size) => ({
                  id: String(size),
                  label: String(size),
                  hint:
                    size === 518
                      ? "New photographs read the scene at the model's own 518 px: fastest"
                      : size === 700
                        ? "New photographs read the scene at 700 px: finer edges, about twice the time"
                        : size === 1036
                          ? "New photographs read the scene at 1036 px: the finest edges, about four times the time and memory"
                          : size === 504
                            ? "New photographs read the scene at the model's own 504 px"
                            : "New photographs read the scene at 1008 px: the finest relief, about four times the time and several GB of memory",
                }))}
                onChange={(id) => setPref({ depthSize: snapDepthSize(Number(id), defaultDepthModel) })}
              />
            }
          />
          <SettingBlock id="model-inventory" landing={landing} wide control={<ModelsControl state={state} dispatch={dispatch} />} />
        </>
      )}
      {category === "default-graph" && <SettingBlock id="default-graph" landing={landing} wide control={<DefaultGraphControl state={state} dispatch={dispatch} />} />}
      {category === "storage" && <SettingBlock id="storage-caches" landing={landing} wide control={<StorageControl />} />}
      {category === "backup" && (
        <>
        <SettingBlock
          id="catalog-backup"
          landing={landing}
          control={
            <div className="pstack">
              {/* Five choices from "Daily" to "Every two weeks" made a row of very
unequal buttons, the look the owner called sloppy in the Source section
(2026-09-29); the same dropdown.*/}
              <MenuField
                testid="prefs-backup"
                label="Backup cadence"
                size="regular"
                fitLabels={BACKUP_CADENCES.map((c) => c.label)}
                value={String(state.prefs.backupEveryDays)}
                options={BACKUP_CADENCES.map((c) => ({ id: String(c.days), label: c.label, hint: c.hint }))}
                onChange={(days) => setPref({ backupEveryDays: Number(days) })}
              />
              <div style={{ display: "flex", alignItems: "center", gap: 9 }}>
                <button
                  className="chip"
                  data-testid="prefs-backup-folder"
                  data-hint="Chooses the folder that receives catalog backups"
                  style={{ fontSize: 11, padding: "2px 9px", flex: "none" }}
                  onClick={() => void pickExportFolder().then((folder) => folder && setPref({ backupFolder: folder }))}
                >
                  CHOOSE FOLDER
                </button>
                <span className="tnum" data-testid="prefs-backup-path" style={{ fontSize: 11, color: "var(--text-faint)", minWidth: 0, wordBreak: "break-all" }}>
                  {state.prefs.backupFolder || "no folder chosen"}
                </span>
              </div>
            </div>
          }
        />
        <SettingBlock
          id="baked-backups"
          landing={landing}
          control={
            <div
              className="toggle"
              data-on={state.prefs.keepBakedInBackups}
              role="switch"
              aria-checked={state.prefs.keepBakedInBackups}
              data-testid="prefs-baked-backups"
              data-hint={BAKED_BACKUP_HINTS[state.prefs.keepBakedInBackups ? "on" : "off"]}
              onClick={() => setPref({ keepBakedInBackups: !state.prefs.keepBakedInBackups })}
            >
              <div className="dot" />
            </div>
          }
        />
        <SettingBlock
          id="catalog-upgrade-backup"
          landing={landing}
          control={
            <div
              className="toggle"
              data-on={upgradeBackup === true}
              role="switch"
              aria-checked={upgradeBackup === true}
              data-testid="prefs-upgrade-backup"
              data-hint={upgradeBackup === true ? "An older catalog is copied beside itself before a newer Heeler updates it, without asking" : "The update prompt asks each time whether to copy the catalog first"}
              onClick={flipUpgradeBackup}
            >
              <div className="dot" />
            </div>
          }
        />
        </>
      )}
    </div>
  );
}

export function Preferences({ state, dispatch }: { state: State; dispatch: D }) {
  const focus = useDialogFocus(state.prefsOpen);
  const [category, setCategory] = useState<Category>("general");
  const [settingsQuery, setSettingsQuery] = useState("");
  const [hotkeyQuery, setHotkeyQuery] = useState("");
  const [capturing, setCapturing] = useState<string | null>(null);
  const [landing, setLanding] = useState<SettingId | null>(null);
  // Something outside asked for a setting (the Adjustments panel's
  // hidden-sections chip): open its category and land there, once.
  useEffect(() => {
    if (!state.prefsOpen || !state.prefsLanding) return;
    const item = SETTINGS.find((s) => s.id === state.prefsLanding);
    if (item) {
      setCategory(item.category);
      setSettingsQuery("");
      setLanding(item.id);
    }
    dispatch({ type: "open_prefs" });
  }, [state.prefsOpen, state.prefsLanding, dispatch]);

  const matches = useMemo(() => {
    const query = settingsQuery.trim().toLocaleLowerCase();
    if (!query) return [];
    // A shipped build has no experimental row to land on, so the
    // search must not offer one: a result that scrolls to nothing is
    // worse than no result.
    // Nor the tether defaults while the Tether tab is hidden: the row
    // is not drawn, so the search holds the same gate.
    const tether = tetherShown(state.prefs);
    return SETTINGS.filter(
      (item) =>
        (previewBuild() || item.id !== "experimental-features") &&
        (tether || item.id !== "tether-defaults") &&
        `${item.label} ${item.description} ${categoryLabel(item.category)}`.toLocaleLowerCase().includes(query),
    );
  }, [settingsQuery, state.prefs]);

  useEffect(() => {
    if (!landing) return;
    const scrollTimer = window.setTimeout(() => {
      document.querySelector<HTMLElement>(`[data-pref-row="${landing}"]`)?.scrollIntoView({ block: "center", behavior: "smooth" });
    }, 40);
    const clearTimer = window.setTimeout(() => setLanding(null), 2200);
    return () => {
      window.clearTimeout(scrollTimer);
      window.clearTimeout(clearTimer);
    };
  }, [landing, category]);

  if (!state.prefsOpen) return null;

  const overrides = state.prefs.hotkeys;
  const setHotkeys = (next: Record<string, string>) => dispatch({ type: "set_prefs", prefs: { hotkeys: next } });
  const capture = (event: React.KeyboardEvent) => {
    if (!capturing) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.key === "Escape") {
      setCapturing(null);
      return;
    }
    if (isModifierOnly(event.key)) return;
    setHotkeys({ ...overrides, [capturing]: bindingOf(event) });
    setCapturing(null);
  };
  const pickResult = (item: Setting) => {
    setCategory(item.category);
    setSettingsQuery("");
    setLanding(item.id);
  };
  const visibleCategories = settingsQuery.trim()
    ? CATEGORIES.filter((item) => matches.some((match) => match.category === item.id))
    : CATEGORIES;

  return (
    <div
      data-testid="preferences"
      onKeyDown={capture}
      style={{ position: "fixed", inset: 0, zIndex: 80, background: "rgba(12,11,10,.62)", display: "flex", alignItems: "center", justifyContent: "center" }}
      onMouseDown={() => dispatch({ type: "close_prefs" })}
    >
      <div
        // Zoom belongs on the inner box, never the fixed wrapper: CSS
        // zoom repositions fixed descendants, which is the context-menu
        // bug this placement avoids.
        ref={focus} role="dialog" aria-modal="true" aria-label="Preferences" tabIndex={-1}
        className="ui-zoom"
        onMouseDown={(event) => event.stopPropagation()}
        style={{
          width: "min(1040px, calc(92vw / var(--chrome-zoom)))",
          height: "min(760px, calc(86vh / var(--chrome-zoom)))",
          minWidth: "min(720px, calc(96vw / var(--chrome-zoom)))",
          minHeight: "min(480px, calc(92vh / var(--chrome-zoom)))",
          maxWidth: "calc(96vw / var(--chrome-zoom))",
          maxHeight: "calc(92vh / var(--chrome-zoom))",
          resize: "both",
          overflow: "hidden",
          display: "flex",
          flexDirection: "column",
          background: "var(--bg-panel)",
          border: "1px solid var(--line-4)",
          boxShadow: "0 18px 44px rgba(0,0,0,.55)",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "11px 14px 10px", borderBottom: "1px solid var(--line-1)" }}>
          <div className="kicker" style={{ fontSize: 10, letterSpacing: ".16em" }}>Preferences</div>
          <button className="chip" data-testid="prefs-close" data-hint="Closes Preferences" style={{ fontSize: 11, padding: "2px 9px" }} onClick={() => dispatch({ type: "close_prefs" })}>
            CLOSE
          </button>
        </div>
        <div style={{ display: "grid", gridTemplateColumns: "238px minmax(0, 1fr)", flex: 1, minHeight: 0 }}>
          <aside style={{ borderRight: "1px solid var(--line-1)", padding: "12px 10px", minHeight: 0, overflowY: "auto" }}>
            <input
              data-initial-focus
              data-testid="prefs-search"
              data-hint="Finds preferences by label, category, or outcome"
              aria-label="Search preferences"
              placeholder="Search preferences..."
              value={settingsQuery}
              onChange={(event) => setSettingsQuery(event.target.value)}
              style={{ boxSizing: "border-box", width: "100%", background: "var(--bg-app)", border: "1px solid var(--line-4)", color: "var(--text-body)", fontSize: 13.5, padding: "6px 8px", outline: "none", marginBottom: 11 }}
            />
            <nav aria-label="Preference categories" style={{ display: "grid", gap: 3 }}>
              {visibleCategories.map((item) => (
                <button
                  key={item.id}
                  className="chip"
                  data-testid={`prefs-tab-${item.id}`}
                  data-active={category === item.id && !settingsQuery.trim()} aria-pressed={!!(category === item.id && !settingsQuery.trim())}
                  data-hint={`Opens ${item.label} preferences`}
                  data-parent={"parent" in item ? item.parent : undefined}
                  onClick={() => {
                    setCategory(item.id);
                    setSettingsQuery("");
                    setLanding(null);
                  }}
                  style={{ textAlign: "left", fontSize: "parent" in item ? 13 : 14, padding: "parent" in item ? "5px 9px 5px 22px" : "7px 9px", color: category === item.id && !settingsQuery.trim() ? "var(--accent)" : "var(--text-body)", borderColor: "transparent" }}
                >
                  {item.label}
                  {settingsQuery.trim() && <span className="tnum" style={{ float: "right", fontSize: 11, color: "var(--text-ghost)" }}>{matches.filter((match) => match.category === item.id).length}</span>}
                </button>
              ))}
            </nav>
            {settingsQuery.trim() && matches.length === 0 && (
              <div data-testid="prefs-search-empty" style={{ fontSize: 13.5, color: "var(--text-ghost)", lineHeight: 1.5, padding: "8px 5px" }}>
                No preferences match. Try a category, feature name, or the result you want.
              </div>
            )}
          </aside>
          <main style={{ minWidth: 0, minHeight: 0, overflow: "hidden" }}>
            {settingsQuery.trim() ? (
              <div data-testid="prefs-search-results" style={{ height: "100%", overflowY: "auto", padding: "16px 20px 28px" }}>
                <div className="kicker" style={{ fontSize: 10, letterSpacing: ".14em", paddingBottom: 10 }}>Search results</div>
                {matches.length === 0 ? (
                  <div style={{ fontSize: 14, color: "var(--text-ghost)", lineHeight: 1.6, maxWidth: 500 }}>
                    Nothing matched "{settingsQuery}". Search covers setting labels, descriptions, and category names.
                  </div>
                ) : (
                  CATEGORIES.map((group) => {
                    const items = matches.filter((item) => item.category === group.id);
                    if (items.length === 0) return null;
                    return (
                      <section key={group.id} style={{ marginBottom: 14 }}>
                        <div className="kicker" style={{ fontSize: 10, padding: "5px 0" }}>{group.label}</div>
                        {items.map((item) => (
                          <button
                            key={item.id}
                            className="chip"
                            data-testid={`prefs-search-result-${item.id}`}
                            data-hint={`Opens ${item.label} and highlights it`}
                            onClick={() => pickResult(item)}
                            style={{ display: "block", width: "100%", textAlign: "left", padding: "8px 10px", marginBottom: 5, borderColor: "var(--line-2)" }}
                          >
                            <span style={{ display: "block", fontSize: 14, color: "var(--text-body)" }}>{item.label}</span>
                            <span style={{ display: "block", fontSize: 13.5, color: "var(--text-ghost)", marginTop: 2 }}>{item.description}</span>
                          </button>
                        ))}
                      </section>
                    );
                  })
                )}
              </div>
            ) : category === "hotkeys" ? (
              <HotkeysPanel
                state={state}
                capturing={capturing}
                setCapturing={setCapturing}
                query={hotkeyQuery}
                setQuery={setHotkeyQuery}
                setHotkeys={setHotkeys}
              />
            ) : (
              <SettingsCategory category={category} state={state} dispatch={dispatch} landing={landing} />
            )}
          </main>
        </div>
      </div>
    </div>
  );
}
