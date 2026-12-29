import type { DeviceInfo, EngineStatus } from "@neoread/api";
export const phases = {
  stopped: "待启动",
  starting: "正在启动",
  ready: "就绪",
  draining: "正在切换",
  stopping: "正在停止",
};
export function engineInterval(status: EngineStatus) {
  return status.probing || !["ready", "stopped"].includes(status.phase)
    ? 1000
    : 10000;
}
export function deviceLabels(devices: DeviceInfo[], cpuName: string) {
  const labels = new Map([
    ["auto", "自动"],
    ["cpu", cpuName ? `CPU · ${cpuName}` : "CPU"],
  ]);
  const counts = new Map<string, number>();
  for (const { name } of devices) counts.set(name, (counts.get(name) ?? 0) + 1);
  const seen = new Map<string, number>();
  for (const { id, name } of devices) {
    const index = (seen.get(name) ?? 0) + 1;
    seen.set(name, index);
    labels.set(id, counts.get(name)! > 1 ? `${name} · 设备 ${index}` : name);
  }
  return labels;
}
