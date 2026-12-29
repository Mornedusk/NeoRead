// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { it, vi, expect } from "vitest";
import { useSettingsAnchor } from "./settings-destinations-focus";

it("focuses a delayed model block exactly once, after it mounts", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const scroll = vi.fn();
  const target = { tab: "agent", anchor: "settings-task-models" } as const;
  function Panel({ loaded }: { loaded: boolean }) {
    useSettingsAnchor(true, "agent", target);
    return loaded ? (
      <div
        id="settings-task-models"
        ref={(node) => {
          if (node) node.scrollIntoView = scroll;
        }}
      />
    ) : null;
  }
  const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
  try {
    await act(async () => root.render(<Panel loaded={false} />));
    await frame();
    expect(scroll).not.toHaveBeenCalled();
    await act(async () => root.render(<Panel loaded />));
    await frame();
    expect(document.activeElement?.id).toBe("settings-task-models");
    await act(async () => root.render(<Panel loaded />));
    await frame();
    expect(scroll).toHaveBeenCalledOnce();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
