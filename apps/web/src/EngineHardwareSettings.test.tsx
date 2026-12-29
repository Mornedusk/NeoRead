// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api, type EngineStatus } from "@neoread/api";
import { EngineHardwareSettings } from "./EngineHardwareSettings";

vi.mock("@neoread/api", () => ({
  api: {
    localEngine: vi.fn(),
    configureLocalEngine: vi.fn(),
    reprobeLocalEngine: vi.fn(),
  },
}));

const auto = { device: "auto", slots: 0 };
const cpu = { device: "cpu", slots: 1 };
const card = {
  id: "gpu-0123456789abcdef",
  name: "GPU A",
  dedicated: true,
  totalMiB: 4096,
  freeMiB: 1234,
};
const gpu = { device: card.id, slots: 8 };
const status: EngineStatus = {
  preference: auto,
  preferenceState: "ok",
  cpuName: "",
  devices: [card],
  probe: "ok",
  detectedAt: "2026-01-01T12:00:00Z",
  probing: false,
  requested: gpu,
  effective: gpu,
  slotSource: "auto",
  phase: "ready",
  active: gpu,
  inFlight: 0,
  warnings: [],
};
let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.resetAllMocks();
  vi.mocked(api.localEngine).mockResolvedValue(status);
  vi.mocked(api.configureLocalEngine).mockImplementation(
    async (preference) => ({ ...status, preference }),
  );
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
const render = async (active = true, open = true) =>
  act(async () =>
    root.render(<EngineHardwareSettings open={open} active={active} />),
  );
const button = (label: string) =>
  [...host.querySelectorAll("button")].find((el) => el.textContent === label)!;
const click = async (label: string) => act(async () => button(label).click());
const trigger = (id: string) =>
  host.querySelector<HTMLButtonElement>("#engine-" + id)!;
const value = (id: string) =>
  trigger(id).querySelector("[data-slot=select-value]")?.textContent;
async function choose(id: string, label: string) {
  await act(async () => {
    trigger(id).dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
    );
  });
  const options = [
    ...document
      .getElementById(trigger(id).getAttribute("aria-controls")!)!
      .querySelectorAll<HTMLElement>('[role="option"]'),
  ];
  const option = options.find((item) => item.textContent === label)!;
  await act(async () => {
    option.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
    option.click();
  });
  return options;
}
const advance = async (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
function deferred() {
  let resolve!: (snapshot: EngineStatus) => void;
  const promise = new Promise<EngineStatus>((done) => {
    resolve = done;
  });
  return { resolve, promise };
}

it("loads only when visible, polls serially, and discards stale reads across tab, window and dialog changes", async () => {
  vi.useFakeTimers();
  const read = vi.mocked(api.localEngine);
  const late = deferred();
  read
    .mockResolvedValueOnce({ ...status, phase: "starting", active: null })
    .mockReturnValueOnce(late.promise);
  await render(false);
  expect(read).not.toHaveBeenCalled();
  await render();
  await advance(999);
  expect(read).toHaveBeenCalledOnce();
  await advance(20000);
  expect(read).toHaveBeenCalledTimes(2);
  await render(false);
  expect(read.mock.calls[1][0]?.aborted).toBe(true);
  await advance(20000);
  expect(read).toHaveBeenCalledTimes(2);
  await render();
  await act(async () => late.resolve({ ...status, phase: "stopped" }));
  expect(host.textContent).toContain("就绪 · GPU A · 8 槽");
  await advance(9999);
  expect(read).toHaveBeenCalledTimes(3);
  await advance(1);
  expect(read).toHaveBeenCalledTimes(4);
  await act(async () => {
    window.dispatchEvent(new Event("blur"));
  });
  await advance(20000);
  expect(read).toHaveBeenCalledTimes(4);
  await act(async () => {
    window.dispatchEvent(new Event("focus"));
  });
  expect(read).toHaveBeenCalledTimes(5);
  await render(false, false);
  await advance(20000);
  expect(read).toHaveBeenCalledTimes(5);
});

it("keeps both draft fields across tabs, applies one whole preference, resets only on apply or close", async () => {
  const read = vi.mocked(api.localEngine);
  await render();
  expect(button("应用")).toBeUndefined();
  await choose("device", "CPU");
  const slots = await choose("slots", "12");
  expect(slots).toHaveLength(13);
  await render(false);
  await render();
  expect(value("device")).toBe("CPU");
  expect(value("slots")).toBe("12");
  expect(api.configureLocalEngine).not.toHaveBeenCalled();
  await click("应用");
  expect(api.configureLocalEngine).toHaveBeenCalledExactlyOnceWith({
    device: "cpu",
    slots: 12,
  });
  expect(button("应用").disabled).toBe(true);
  await click("恢复自动");
  expect(api.configureLocalEngine).toHaveBeenCalledOnce();
  await click("应用");
  expect(api.configureLocalEngine).toHaveBeenLastCalledWith(auto);
  await choose("device", "CPU");
  await render(false, false);
  await render();
  expect(read).toHaveBeenCalledTimes(3);
  expect(value("device")).toBe("自动");
});

it.each([
  ["", "CPU"],
  [
    "Intel(R) Xeon(R) Platinum 8480+ CPU @ 2.00GHz",
    "CPU · Intel(R) Xeon(R) Platinum 8480+ CPU @ 2.00GHz",
  ],
])(
  "shows the snapshot CPU label %s and saves only the device ID",
  async (cpuName, label) => {
    vi.mocked(api.localEngine).mockResolvedValue({
      ...status,
      cpuName,
      preference: { device: card.id, slots: 0 },
    });
    vi.mocked(api.configureLocalEngine).mockResolvedValue({
      ...status,
      cpuName,
      preference: { device: "cpu", slots: 0 },
      requested: cpu,
      effective: cpu,
      active: cpu,
    });
    await render();
    const options = await choose("device", label);
    const option = options.find((item) => item.textContent === label);
    expect(option?.querySelector<HTMLElement>(".truncate")?.title).toBe(label);
    expect(value("device")).toBe(label);
    expect(trigger("device").title).toBe(label);
    await click("应用");
    expect(api.configureLocalEngine).toHaveBeenCalledExactlyOnceWith({
      device: "cpu",
      slots: 0,
    });
    const summary = host.querySelector<HTMLParagraphElement>("p.truncate");
    expect(summary?.textContent).toBe(`就绪 · ${label} · 1 槽`);
    expect(summary?.title).toBe(summary?.textContent);
  },
);

it("serializes actions, aborts a previous GET and distinguishes probe failure from HTTP success", async () => {
  const pending = deferred(),
    probe = deferred();
  await render();
  await choose("slots", "3");
  await render(false);
  vi.mocked(api.localEngine).mockReturnValueOnce(pending.promise);
  await render();
  vi.mocked(api.reprobeLocalEngine)
    .mockReturnValueOnce(probe.promise)
    .mockResolvedValueOnce(status);
  await click("重新检测");
  expect(vi.mocked(api.localEngine).mock.calls[1][0]?.aborted).toBe(true);
  expect(button("应用").disabled).toBe(true);
  expect(button("重新检测").disabled).toBe(true);
  await act(async () => probe.resolve({ ...status, probe: "timeout" }));
  await act(async () => pending.resolve(status));
  expect(host.textContent).toContain("设备检测超时，沿用上次结果");
  expect(host.textContent).not.toContain("检测完成");
  await click("重新检测");
  expect(host.textContent).toContain("检测完成");
  expect(value("slots")).toBe("3");
  expect(api.configureLocalEngine).not.toHaveBeenCalled();
});

it("reports the server's active, requested and effective plans and preserves missing preferences under an environment override", async () => {
  const preference = { device: "gpu-aaaaaaaaaaaaaaaa", slots: 3 };
  vi.mocked(api.localEngine).mockResolvedValue({
    ...status,
    preference,
    cpuName: "Apple M4",
    slotSource: "environment",
    phase: "draining",
    inFlight: 2,
    requested: { ...gpu, slots: 4 },
    effective: cpu,
    devices: [card, { ...card, id: "gpu-abcdef0123456789", dedicated: false }],
    warnings: ["device_missing", "launch_downgrade"],
  });
  await render();
  for (const text of [
    "正在完成 2 个任务，随后切换到 CPU · Apple M4 · 1 槽",
    "正在退出 · GPU A · 设备 1 · 8 槽",
    "GPU A · 设备 2",
    "1234 / 4096 MiB",
    "设备报告内存 · 4096 MiB",
    "GPU A · 设备 1 · 4 槽 启动失败，已降级至 CPU · Apple M4 · 1 槽",
    "环境指定 4 槽，当前 1 槽",
    "原设备暂不可用，暂用 CPU · Apple M4 · 1 槽。请重新检测",
  ])
    expect(host.textContent).toContain(text);
  expect(value("device")).toBe("原设备暂不可用");
  expect(trigger("slots").matches(":disabled,[data-disabled]")).toBe(true);
  const options = await choose("device", "GPU A · 设备 2");
  expect(
    options
      .find((item) => item.textContent === "原设备暂不可用")
      ?.hasAttribute("data-disabled"),
  ).toBe(true);
  await click("应用");
  expect(api.configureLocalEngine).toHaveBeenCalledExactlyOnceWith({
    device: "gpu-abcdef0123456789",
    slots: 3,
  });
});

it("repairs invalid settings even if already automatic, confirming a lost response without replaying PUT", async () => {
  vi.mocked(api.localEngine).mockResolvedValueOnce({
    ...status,
    preferenceState: "invalid",
    probe: "unconfigured",
    detectedAt: null,
    devices: [],
    warnings: ["invalid_env_slots"],
  });
  vi.mocked(api.configureLocalEngine).mockRejectedValueOnce(
    new Error("offline"),
  );
  await render();
  expect(host.textContent).toContain("未配置本地识别引擎");
  expect(host.textContent).toContain("槽数无效");
  expect(host.textContent).toContain("设置已损坏");
  await click("应用");
  expect(api.configureLocalEngine).toHaveBeenCalledExactlyOnceWith(auto);
  expect(api.localEngine).toHaveBeenCalledTimes(2);
  expect(host.textContent).toContain("已应用");
  expect(button("应用")).toBeUndefined();
});

it("stops polling after an error, retries explicitly and disables unavailable preferences", async () => {
  vi.useFakeTimers();
  vi.mocked(api.localEngine)
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValue({
      ...status,
      preferenceState: "unavailable",
      phase: "stopped",
      active: null,
      effective: cpu,
    });
  await render();
  await advance(30000);
  expect(api.localEngine).toHaveBeenCalledOnce();
  expect(host.querySelector("[role=alert]")?.textContent).toContain("offline");
  await click("重试");
  expect(host.textContent).toContain("待启动 · CPU · 1 槽");
  expect(host.textContent).toContain("暂时无法保存");
  expect(trigger("device").matches(":disabled,[data-disabled]")).toBe(true);
});

it("keeps a failed draft and requires a successful verification read before retrying a save", async () => {
  await render();
  await choose("device", "CPU");
  vi.mocked(api.configureLocalEngine).mockRejectedValueOnce(
    new Error("lost response"),
  );
  vi.mocked(api.localEngine).mockRejectedValueOnce(new Error("offline"));
  await click("应用");
  expect(button("应用").disabled).toBe(true);
  expect(value("device")).toBe("CPU");
  await click("重试");
  expect(host.textContent).toContain("设置未保存");
  expect(api.configureLocalEngine).toHaveBeenCalledOnce();
  expect(value("device")).toBe("CPU");
  await click("应用");
  expect(api.configureLocalEngine).toHaveBeenCalledTimes(2);
  expect(host.textContent).toContain("已应用");
});

it("does not let a late save replace the reopened dialog's snapshot", async () => {
  const save = deferred();
  vi.mocked(api.configureLocalEngine).mockReturnValueOnce(save.promise);
  await render();
  await choose("slots", "3");
  await click("应用");
  await render(false, false);
  await render();
  await act(async () =>
    save.resolve({ ...status, preference: { device: "auto", slots: 3 } }),
  );
  expect(value("slots")).toBe("自动");
  expect(host.textContent).not.toContain("已应用");
});
