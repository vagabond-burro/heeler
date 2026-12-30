// The parts of the Adjustments panel that go with its listing what the
// photograph's graph holds and nothing else: Add's popup of the sections that can go in, the plain section a
// node wears when the panel has no face of its own for it (or for the
// second of a kind), and the Other Nodes group for what is off the main
// chain. The data behind all three is in simpledata.ts (panelEntries,
// addChoices).
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { Command, NodeCard, State } from "../state";
import { NodeParams } from "./graph";
import { useDialogFocus } from "./dialogfocus";
import { scrollItemIntoList } from "./hooks";
import { ResetIcon } from "./panelicons";
import { ADD_GROUPS, nodeResetValues, searchAddChoices, type AddChoice } from "./simpledata";

type D = (c: Command) => void;

const slugOf = (title: string) => title.toLowerCase().replace(/[^a-z0-9]+/g, "-");

/** What an entry of Add's list says beside its name, and on the status
 * line, for each thing choosing it can mean. */
const CHOICE_NOTE: Record<AddChoice["state"], { tag: string; hint: (title: string, onLayer: boolean) => string }> = {
  add: {
    tag: "",
    hint: (title, onLayer) => (onLayer ? `Adds ${title} to the selected layer, behind its mask, switched on` : `Adds ${title} to this photograph, switched on`),
  },
  second: {
    tag: "Add another",
    hint: (title) => `This photograph has ${title}; this adds another, a section of its own, after it in the chain`,
  },
  held: {
    tag: "In the photograph",
    hint: (title, onLayer) => (onLayer ? `${title} is already here` : `${title} is already in this photograph, and there is one to a photograph`),
  },
  base: {
    tag: "Whole photograph",
    hint: (title) => `${title} applies to the whole photograph, never to one layer: select Base in Layers to add it`,
  },
};

/** Add's popup: every section that can go into the photograph, searched
 * by name, group or description, grouped, each with its one-line
 * description. The graph's Find a Node, for sections: the same box over
 * a dimmed window, here in the middle of it top to bottom as well as
 * side to side, the same type sizes, the same keys (type to
 * search, the arrows, Enter, Escape) and the same hotkey in its own
 * workspace. A pick adds the section and closes the popup; the reducer
 * opens the section and brings it into view. Drawn through a portal,
 * outside the zoomed panel: a fixed backdrop inside a CSS zoom is sized
 * by the zoom, and the box carries the zoom itself. */
export function AddSectionList({
  choices,
  onLayer,
  layerName,
  dispatch,
  onClose,
}: {
  choices: AddChoice[];
  /** a Develop layer is selected: the sections go to it */
  onLayer: boolean;
  /** name of the active Develop layer, when onLayer is true */
  layerName?: string;
  dispatch: D;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const [sel, setSel] = useState(0);
  const focus = useDialogFocus(true);
  const listId = useId();
  const listRef = useRef<HTMLDivElement>(null);
  const hits = useMemo(() => searchAddChoices(choices, query), [choices, query]);
  const searching = query.trim() !== "";
  // The keyboard walks the entries that can be added, in the order shown.
  const live = hits.filter((c) => c.command);
  const at = live.length === 0 ? 0 : Math.max(0, Math.min(sel, live.length - 1));
  const activeChoice = live[at];
  const optionId = (title: string) => `${listId}-opt-${slugOf(title)}`;
  useEffect(() => {
    // By offsets, never scrollIntoView: the box wears .ui-zoom, and
    // inside a CSS zoom WebKit scrolls to the wrong place.
    const list = listRef.current;
    const row = list?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (list && row) scrollItemIntoList(list, row);
  }, [at, hits]);
  const pick = (choice: AddChoice | undefined) => {
    if (!choice?.command) return;
    dispatch(choice.command);
    onClose();
  };
  const label = onLayer ? (layerName ? `Add a section to ${layerName}` : "Add a section to the layer") : "Add a section";
  const box = (
    <div
      data-testid="section-add-backdrop"
      style={{ position: "fixed", inset: 0, zIndex: 70, background: "rgba(12,11,10,.45)", display: "flex", justifyContent: "center", alignItems: "center", padding: 12, boxSizing: "border-box" }}
      onMouseDown={onClose}
    >
      <div
        data-testid="section-add-list"
        ref={focus}
        role="dialog"
        aria-modal="true"
        aria-label={label}
        tabIndex={-1}
        className="ui-zoom"
        onMouseDown={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === "Escape") {
            e.preventDefault();
            onClose();
          } else if (e.key === "ArrowDown") {
            e.preventDefault();
            if (live.length > 0) setSel(Math.min(live.length - 1, at + 1));
          } else if (e.key === "ArrowUp") {
            e.preventDefault();
            if (live.length > 0) setSel(Math.max(0, at - 1));
          } else if (e.key === "Enter" && (e.target === e.currentTarget || e.target instanceof HTMLInputElement)) {
            // From the search field or the box itself; a button that has
            // the keyboard takes its own Enter.
            e.preventDefault();
            pick(live[at]);
          }
        }}
        style={{
          width: "min(480px, calc((100vw - 24px) / var(--chrome-zoom)))",
          maxHeight: "calc((100vh - 24px) / var(--chrome-zoom))",
          display: "flex",
          flexDirection: "column",
          boxSizing: "border-box",
          background: "#191817",
          border: "1px solid var(--line-4)",
          boxShadow: "0 18px 44px rgba(0,0,0,.55)",
          outline: "none",
        }}
      >
        <input
          data-testid="section-add-search"
          data-initial-focus
          role="combobox"
          aria-label={label}
          aria-expanded="true"
          aria-autocomplete="list"
          aria-controls={listId}
          aria-activedescendant={activeChoice ? optionId(activeChoice.title) : undefined}
          placeholder={`${label}…`}
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setSel(0);
          }}
          style={{
            width: "100%",
            boxSizing: "border-box",
            background: "var(--bg-app)",
            border: "none",
            borderBottom: "1px solid var(--line-2)",
            color: "var(--text-hi)",
            fontSize: 13.5,
            padding: "9px 12px",
            outline: "none",
            flex: "none",
          }}
        />
        <div id={listId} ref={listRef} role="listbox" aria-label="Sections" style={{ position: "relative", minHeight: 0, maxHeight: 440, overflowY: "auto", padding: "2px 0 6px" }}>
          {/* Browsing, the list is grouped; searched, it is one list,
              best match first, each entry naming its group. */}
          {(searching ? (["Matches"] as const) : ADD_GROUPS).map((group) => {
            const rows = searching ? hits : hits.filter((c) => c.group === group);
            if (rows.length === 0) return null;
            return (
              <div key={group} role="group" aria-label={group} data-testid={searching ? "section-add-matches" : `section-add-group-${slugOf(group)}`}>
                {!searching && (
                  <div className="kicker" style={{ fontSize: 11, letterSpacing: ".14em", padding: "8px 12px 3px" }}>
                    {group}
                  </div>
                )}
                {rows.map((choice) => {
                  const note = CHOICE_NOTE[choice.state];
                  const active = !!choice.command && live[at] === choice;
                  return (
                    // The hint rides the wrapper: a disabled button takes no
                    // hover, and an entry that cannot be added still has to
                    // say why.
                    <div key={choice.title} data-hint={note.hint(choice.title, onLayer)}>
                      <button
                        id={optionId(choice.title)}
                        role="option"
                        aria-selected={active}
                        tabIndex={-1}
                        data-testid={`section-add-${slugOf(choice.title)}`}
                        data-state={choice.state}
                        data-active={active || undefined}
                        disabled={!choice.command}
                        onMouseEnter={() => {
                          const i = live.indexOf(choice);
                          if (i >= 0) setSel(i);
                        }}
                        onClick={() => pick(choice)}
                        style={{
                          all: "unset",
                          boxSizing: "border-box",
                          display: "block",
                          width: "100%",
                          cursor: choice.command ? "pointer" : "default",
                          padding: "6px 12px",
                          background: active ? "#202326" : "transparent",
                          opacity: choice.command ? 1 : 0.55,
                        }}
                      >
                        <div style={{ display: "flex", gap: 8, alignItems: "baseline" }}>
                          <span style={{ fontSize: 14, color: active ? "var(--text-hi)" : "var(--text-body)" }}>{choice.title}</span>
                          {searching && <span style={{ fontSize: 12, color: "var(--text-ghost)" }}>{choice.group}</span>}
                          {note.tag && <span style={{ fontSize: 12, color: "var(--text-ghost)" }}>{note.tag}</span>}
                        </div>
                        {choice.blurb && <div style={{ fontSize: 13.5, color: "var(--text-ghost)", marginTop: 1 }}>{choice.blurb}</div>}
                      </button>
                    </div>
                  );
                })}
              </div>
            );
          })}
          {hits.length === 0 && (
            <div data-testid="section-add-none" style={{ fontSize: 13.5, color: "var(--text-ghost)", padding: "10px 12px" }}>
              Nothing matches “{query}”
            </div>
          )}
        </div>
        <div
          style={{
            padding: "5px 12px",
            borderTop: "1px solid var(--line-1)",
            fontSize: 11,
            color: "var(--text-faint)",
            display: "flex",
            justifyContent: "space-between",
            gap: 8,
            flex: "none",
          }}
        >
          <span>↑↓ move · Enter add · Esc close</span>
          {onLayer && <span>Whole-photo sections stay dimmed on a layer</span>}
        </div>
      </div>
    </div>
  );
  return typeof document !== "undefined" && document.body ? createPortal(box, document.body) : box;
}

/** A node the panel has no section of its own for, as a section: a kind that only the graph could show before, or the second of
 * a kind. The header is a section's (fold, reset, switch); the body is
 * the controls the node already has in the graph's inspector
 * (NodeParams), which draws a section's own face for the kinds that
 * have one and a row that sends a wiring-only node to the graph. */
export function PlainSection({
  title,
  node,
  state,
  dispatch,
  width,
  frame,
  onMenu,
  onToggleAll,
}: {
  /** the name the panel lists it under: the node's own, numbered when
   * another section already has it */
  title: string;
  node: NodeCard;
  state: State;
  dispatch: D;
  width?: number;
  frame?: string | null;
  /** the header was right-clicked: the panel opens the section menu */
  onMenu: (at: { x: number; y: number }) => void;
  /** Alt-click / Alt+Shift-click collapses or expands all sections */
  onToggleAll?: (shiftKey: boolean) => void;
}) {
  const slug = slugOf(title);
  const closed = state.sectionsClosed.includes(title);
  return (
    <div
      data-section={title}
      data-plain-section={node.id}
      className={state.controlFlash?.section === title && !state.controlFlash.param ? "section-control-flash" : undefined}
      style={{ borderBottom: "1px solid var(--line-1)" }}
    >
      <div
        data-testid={`section-header-${slug}`}
        onContextMenu={(e) => {
          e.preventDefault();
          onMenu({ x: e.clientX, y: e.clientY });
        }}
        style={{ display: "flex", alignItems: "center", gap: 10, height: 30, padding: "0 12px" }}
      >
        <button
          data-testid={`collapse-${slug}`}
          data-open={!closed}
          aria-expanded={!closed}
          aria-label={`${title} section`}
          data-hint={`${node.note || `The ${title} node, with the controls it has in the graph`}${closed ? " · click to open" : " · click to collapse"}`}
          onClick={(e) => {
            if (e.altKey && onToggleAll) onToggleAll(e.shiftKey);
            else dispatch({ type: "toggle_section", title });
          }}
          style={{ all: "unset", cursor: "pointer", display: "flex", alignItems: "center", gap: 8, flex: 1, minWidth: 0, alignSelf: "stretch" }}
        >
          <svg
            width="9"
            height="9"
            viewBox="0 0 24 24"
            fill="none"
            stroke="var(--text-faint)"
            strokeWidth="2.6"
            style={{ transform: closed ? "rotate(-90deg)" : "none", transition: "transform .12s", flex: "none" }}
          >
            <path d="M6 9l6 6 6-6" />
          </svg>
          <div style={{ fontSize: 11, fontWeight: 600, letterSpacing: ".10em", textTransform: "uppercase", color: "#c7ccd0", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {title}
          </div>
        </button>
        {(!node.isGroup || !!node.published?.length) && (
          <button
            className="chip bare"
            data-testid={`reset-${slug}`}
            aria-label={`Reset ${title}`}
            data-hint={`Reset ${title} to its defaults`}
            style={{ padding: "3px 5px", color: "var(--text-ghost)", display: "flex", alignItems: "center" }}
            onClick={() => dispatch({ type: "reset_node", id: node.id, ...nodeResetValues(node) })}
          >
            <ResetIcon />
          </button>
        )}
        <div
          className="toggle"
          data-on={node.enabled}
          data-testid={`toggle-${slug}`}
          role="switch"
          aria-checked={node.enabled}
          aria-label={`${title} on/off`}
          data-hint={`${title} on/off`}
          tabIndex={0}
          onClick={() => dispatch({ type: "set_enabled", id: node.id, enabled: !node.enabled })}
          onKeyDown={(e) => {
            if (e.key === " " || e.key === "Enter") {
              e.preventDefault();
              dispatch({ type: "set_enabled", id: node.id, enabled: !node.enabled });
            }
          }}
        >
          <div className="dot" />
        </div>
      </div>
      <div style={{ padding: "0 12px 9px", display: closed ? "none" : undefined }}>
        <NodeParams
          node={node}
          dispatch={dispatch}
          allNodes={state.nodes}
          wires={state.wires}
          gestureActive={state.gesture !== null}
          panelWidth={width}
          appState={state}
          frame={frame}
          session={{ ...state, treeRoot: state.folderTree?.path ?? null }}
        />
        <button
          className="chip"
          data-testid={`open-in-graph-${slug}`}
          data-hint="Opens the graph with this node selected, for its wiring and anything a slider cannot hold"
          style={{ fontSize: 11, padding: "1px 8px", marginTop: 6 }}
          onClick={() => {
            dispatch({ type: "set_mode", mode: "advanced" });
            dispatch({ type: "select_nodes", ids: [node.id] });
          }}
        >
          Open in Graph
        </button>
      </div>
    </div>
  );
}

/** Other Nodes: what the graph holds off the main chain. A
 * graph that branches cannot be a flat list, so the panel lists the
 * chain and names the rest here; each name opens the graph with that
 * node selected. Absent when the graph has no such node. */
export function OtherNodes({ nodes, dispatch }: { nodes: NodeCard[]; dispatch: D }) {
  const [open, setOpen] = useState(false);
  if (nodes.length === 0) return null;
  const show = (ids: string[]) => {
    dispatch({ type: "set_mode", mode: "advanced" });
    dispatch({ type: "select_nodes", ids });
  };
  return (
    <div data-testid="other-nodes" data-section="Other Nodes" style={{ borderBottom: "1px solid var(--line-1)" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 10, height: 30, padding: "0 12px" }}>
        <button
          data-testid="collapse-other-nodes"
          data-open={open}
          aria-expanded={open}
          aria-label="Other Nodes"
          data-hint="Nodes in this photograph's graph that are off its main chain: a branch, a mask, a second picture. The graph is where they are edited"
          onClick={() => setOpen((was) => !was)}
          style={{ all: "unset", cursor: "pointer", display: "flex", alignItems: "center", gap: 8, flex: 1, minWidth: 0, alignSelf: "stretch" }}
        >
          <svg
            width="9"
            height="9"
            viewBox="0 0 24 24"
            fill="none"
            stroke="var(--text-faint)"
            strokeWidth="2.6"
            style={{ transform: open ? "none" : "rotate(-90deg)", transition: "transform .12s", flex: "none" }}
          >
            <path d="M6 9l6 6 6-6" />
          </svg>
          <div style={{ fontSize: 11, fontWeight: 600, letterSpacing: ".10em", textTransform: "uppercase", color: "#c7ccd0" }}>Other Nodes</div>
          <span className="tnum" style={{ fontSize: 11, color: "var(--text-ghost)" }}>{nodes.length}</span>
        </button>
        <button
          className="chip"
          data-testid="other-nodes-open"
          data-hint="Opens the graph with these nodes selected"
          style={{ fontSize: 11, padding: "1px 8px", flex: "none" }}
          onClick={() => show(nodes.map((n) => n.id))}
        >
          Open Graph
        </button>
      </div>
      {open && (
        <div style={{ padding: "0 12px 9px", display: "flex", flexDirection: "column", gap: 2 }}>
          {nodes.map((n) => (
            <button
              key={n.id}
              data-testid={`other-node-${n.id}`}
              data-hint={`Opens the graph with ${n.name || n.type} selected`}
              onClick={() => show([n.id])}
              style={{ all: "unset", cursor: "pointer", fontSize: 11.5, color: n.enabled ? "var(--text-body)" : "var(--text-faint)", padding: "2px 0" }}
            >
              {n.name || n.type.replace("heeler.", "")}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
