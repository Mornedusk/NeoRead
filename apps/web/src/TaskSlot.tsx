import { useCallback } from "react";
import { create } from "zustand";

type Placement = "tabs" | "library" | "reader" | "immersive";
export const useTaskSlots = create<Partial<Record<Placement, HTMLDivElement>>>(
  () => ({}),
);

// React detaches callback refs when an Activity hides its content. A cleanup
// from the outgoing reader must not remove the incoming reader's host.
export function TaskSlot({ placement }: { placement: Placement }) {
  const register = useCallback(
    (element: HTMLDivElement | null) => {
      if (!element) return;
      useTaskSlots.setState({ [placement]: element });
      return () => {
        if (useTaskSlots.getState()[placement] === element)
          useTaskSlots.setState({ [placement]: undefined });
      };
    },
    [placement],
  );
  return (
    <div className="task-slot" data-placement={placement} ref={register} />
  );
}
