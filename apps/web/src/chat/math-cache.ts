import { compileMath, type Expression } from "./compile-math";
import { reportDiagnostic } from "../diagnostics";
type Result = string | null;
type Listener = (html: Result) => void;
type Job = { expression: Expression; listeners: Map<Listener, HTMLElement> };
const jobs = new Map<string, Job>();
const cache = new Map<string, Result>();
let size = 0;
let worker: Worker | undefined;
let disabled = false;
let running: Job | undefined;
export const mathKey = ({ value, display }: Expression) =>
  (display ? "D" : "I") + value;
export const cachedMath = (key: string) => cache.get(key);
function pump() {
  if (running || !jobs.size) return;
  // Only one request crosses the worker boundary. Unmounted rows leave the queue immediately.
  let next = jobs.entries().next().value!;
  for (const entry of jobs) {
    if (
      [...entry[1].listeners.values()].some(
        (node) => !node.closest("[data-overscan]"),
      )
    ) {
      next = entry;
      break;
    }
  }
  const [key, job] = next;
  running = job;
  const finish = (html: Result) => {
    running = undefined;
    jobs.delete(key);
    cache.set(key, html);
    size += key.length + (html?.length ?? 0);
    while (size > 4_000_000 || cache.size > 512) {
      const oldest = cache.keys().next().value!;
      size -= oldest.length + (cache.get(oldest)?.length ?? 0);
      cache.delete(oldest);
    }
    for (const notify of job.listeners.keys()) notify(html);
    queueMicrotask(pump);
  };
  const local = () => finish(compileMath(job.expression));
  if (disabled || typeof Worker === "undefined") return local();
  const fail = () => {
    worker?.terminate();
    worker = undefined;
    disabled = true;
    reportDiagnostic({ event: "math.worker.failed", level: "warn" });
    local();
  };
  try {
    worker ??= new Worker(new URL("./math.worker.ts", import.meta.url), {
      type: "module",
    });
    worker.onmessage = ({ data }: MessageEvent<Result>) => finish(data);
    worker.onerror = fail;
    worker.onmessageerror = fail;
    worker.postMessage(job.expression);
  } catch {
    fail();
  }
}
export function requestMath(
  expression: Expression,
  node: HTMLElement,
  notify: Listener,
) {
  const key = mathKey(expression);
  const hit = cache.get(key);
  if (hit !== undefined) {
    cache.delete(key);
    cache.set(key, hit);
    notify(hit);
    return;
  }
  let job = jobs.get(key);
  if (!job) {
    job = { expression, listeners: new Map() };
    jobs.set(key, job);
  }
  job.listeners.set(notify, node);
  queueMicrotask(pump);
  return () => {
    job.listeners.delete(notify);
    if (job !== running && !job.listeners.size) jobs.delete(key);
  };
}
