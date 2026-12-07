// The parts of the Adjustments panel that go with its listing what the
// photograph's graph holds and nothing else: Add's list of the sections that can go in, the plain section a
// node wears when the panel has no face of its own for it (or for the
// second of a kind), and the Other Nodes group for what is off the main
// chain. The data behind all three is in simpledata.ts (panelEntries,
// addChoices).
import { useEffect, useMemo, useRef, useState } from "react";
import type { Command, NodeCard, State } from "../state";
import { NodeParams } from "./graph";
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

/** Add's list: every section that can go into the
 * photograph, searched by name, group or description, grouped, each
 * with its one-line description. A click adds the section and closes
 * the list; the reducer opens it and brings it into view. In the
 * panel's own flow rather than floating over it, so it scrolls with the
 * panel and cannot be cut off by the window's edge. */
export function AddSectionList({
  choices,
  onLayer,
  dispatch,
  onClose,
}: {
  choices: AddChoice[];
  /** a Develop layer is selected: the sections go to it */
  onLayer: boolean;
  dispatch: D;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const [sel, setSel] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    inputRef.current?.focus();
  }, []);
  const hits = useMemo(() => searchAddChoices(choices, query), [choices, query]);
  // The keyboard walks the entries that can be added, in the order shown.
  const live = hits.filter((c) => c.command);
  const pick = (choice: AddChoice) => {
    if (!choice.command) return;
    dispatch(choice.command);
    onClose();
  };
  return (
    <div
      data-testid="section-add-list"
      role="dialog"
      aria-label={onLayer ? "Add a section to the layer" : "Add a section"}
      style={{ margin: "2px 12px 8px", border: "1px solid var(--line-4)", background: "var(--bg-app)" }}
    >
      <input
        ref={inputRef}
        data-testid="section-add-search"
        value={query}
        placeholder="Search sections: curves, grain, sky…"
        aria-label="Search sections"
        onChange={(e) => {
          setQuery(e.target.value);
          setSel(0);
        }}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.stopPropagation();
            onClose();
          }
          if (e.key === "ArrowDown") {
            e.preventDefault();
            setSel((at) => Math.min(live.length - 1, at + 1));
          }
          if (e.key === "ArrowUp") {
            e.preventDefault();
            setSel((at) => Math.max(0, at - 1));
          }
          if (e.key === "Enter" && live[sel]) pick(live[sel]);
        }}
        style={{
          width: "100%",
          boxSizing: "border-box",
          padding: "7px 9px",
          fontSize: 12,
          background: "var(--bg-app)",
          border: "none",
          borderBottom: "1px solid var(--line-3)",
          color: "var(--text-hi)",
          outline: "none",
        }}
      />
      <div style={{ maxHeight: 320, overflowY: "auto" }}>
        {ADD_GROUPS.map((group) => {
          const rows = hits.filter((c) => c.group === group);
          if (rows.length === 0) return null;
          return (
            <div key={group} role="group" aria-label={group} data-testid={`section-add-group-${slugOf(group)}`}>
              <div className="kicker" style={{ fontSize: 11, padding: "7px 9px 2px", color: "var(--text-ghost)" }}>
                {group}
              </div>
              {rows.map((choice) => {
                const note = CHOICE_NOTE[choice.state];
                const active = !!choice.command && live[sel] === choice;
                return (
                  // The hint rides the wrapper: a disabled button takes no
                  // hover, and an entry that cannot be added still has to
                  // say why.
                  <div key={choice.title} data-hint={note.hint(choice.title, onLayer)}>
                    <button
                      data-testid={`section-add-${slugOf(choice.title)}`}
                      data-state={choice.state}
                      data-active={active || undefined}
                      disabled={!choice.command}
                      onMouseEnter={() => {
                        const at = live.indexOf(choice);
                        if (at >= 0) setSel(at);
                      }}
                      onClick={() => pick(choice)}
                      style={{
                        all: "unset",
                        cursor: choice.command ? "pointer" : "default",
                        display: "block",
                        width: "100%",
                        boxSizing: "border-box",
                        padding: "5px 9px",
                        background: active ? "var(--bg-seg-active)" : "transparent",
                        opacity: choice.command ? 1 : 0.55,
                      }}
                    >
                      <div style={{ display: "flex", gap: 8, alignItems: "baseline" }}>
                        <span style={{ fontSize: 12, color: "var(--text-hi)" }}>{choice.title}</span>
                        {note.tag && <span style={{ fontSize: 11, color: "var(--text-ghost)" }}>{note.tag}</span>}
                      </div>
                      {choice.blurb && (
                        <div style={{ fontSize: 11, color: "var(--text-faint)", marginTop: 1, lineHeight: 1.35 }}>{choice.blurb}</div>
                      )}
                    </button>
                  </div>
                );
              })}
            </div>
          );
        })}
        {hits.length === 0 && (
          <div data-testid="section-add-none" style={{ padding: "9px", fontSize: 11, color: "var(--text-faint)" }}>
            No section by that name. Try what it does: "blur", "warm", "sky".
          </div>
        )}
      </div>
    </div>
  );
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
          onClick={() => dispatch({ type: "toggle_section", title })}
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
        {!node.isGroup && (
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
          panelWidth={width}
          appState={state}
          frame={frame}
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
