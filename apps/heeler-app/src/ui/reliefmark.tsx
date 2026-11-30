// The Relief scope's marks on the photograph: the pixel clicked on the
// relief wears a ring here, and while the scope is the one shown the
// pixel under the pointer here is told to it, so each marks its place in
// the other.

import React, { useEffect, useRef } from "react";
import type { Command, State } from "../state";
import { normFree, type ViewTransform } from "./overlaysparts";

type D = React.Dispatch<Command>;

export function ReliefMarkLayer({ state, dispatch, view }: { state: State; dispatch: D; view: ViewTransform }) {
  const root = useRef<HTMLDivElement>(null);
  const live = useRef({ view, dispatch });
  live.current = { view, dispatch };
  const on = state.relief.on;
  useEffect(() => {
    const stage = root.current?.parentElement;
    if (!on || !stage) return;
    let queued = 0;
    let at: [number, number] | null = null;
    const send = () => {
      queued = 0;
      live.current.dispatch({ type: "set_relief", patch: { probe: at } });
    };
    // Once a frame at most: every move is a write to the app's state.
    const tell = (next: [number, number] | null) => {
      at = next;
      if (!queued) queued = requestAnimationFrame(send);
    };
    const move = (e: MouseEvent) => {
      const [x, y] = normFree(e, stage, live.current.view, 0.5);
      // Off the photograph there is no pixel to tell of.
      tell(x >= 0 && x <= 1 && y >= 0 && y <= 1 ? [Math.round(x * 1000) / 1000, Math.round(y * 1000) / 1000] : null);
    };
    const leave = () => tell(null);
    stage.addEventListener("mousemove", move);
    stage.addEventListener("mouseleave", leave);
    return () => {
      stage.removeEventListener("mousemove", move);
      stage.removeEventListener("mouseleave", leave);
      if (queued) cancelAnimationFrame(queued);
      live.current.dispatch({ type: "set_relief", patch: { probe: null } });
    };
  }, [on]);
  const mark = state.relief.on ? state.relief.mark : null;
  return (
    <div ref={root} style={{ position: "absolute", inset: 0, pointerEvents: "none" }}>
      {mark && (
        <div
          data-testid="relief-mark"
          data-x={mark[0]}
          data-y={mark[1]}
          style={{
            position: "absolute",
            left: `${mark[0] * 100}%`,
            top: `${mark[1] * 100}%`,
            width: 16,
            height: 16,
            marginLeft: -8,
            marginTop: -8,
            borderRadius: "50%",
            border: "2px solid #fff",
            boxShadow: "0 0 0 1px rgba(0,0,0,.7), inset 0 0 0 1px rgba(0,0,0,.7)",
            transform: "scale(calc(1 / var(--ants-zoom, 1)))",
            pointerEvents: "none",
          }}
        />
      )}
    </div>
  );
}
