import { useEffect, useMemo, useState } from "react";
import {
  defaultTheme,
  type Processing,
  type Document as Paper,
} from "@neoread/core";
import { Button } from "@neoread/ui/components/button";
import { Toaster } from "@neoread/ui/components/sonner";
import { toast } from "sonner";
import {
  appearanceChoices,
  chooseAppearance,
  applyDocumentTheme,
  useResolvedTheme,
} from "./appearance";
import { pipeline } from "./processing-telemetry";
import { ProcessingMonitor } from "./ProcessingStatus";
import { TaskSlot } from "./TaskSlot";
import { TaskManager } from "./TaskManager";
import {
  type ProcessingClient,
  refreshProcessing,
  useProcessing,
} from "./processing-center";

// DEV only. All reads and writes, including engine polling, stay in memory.
const preview = new URLSearchParams(location.search);
const conversionsFailed = preview.has("fallback") ? 10 : 0;
const coverWidth = Number(preview.get("width"));
const documents = [
  "图像与版面分析",
  "城市空间与交通网络",
  "从词向量到语言模型",
  "流域生态修复",
  "材料科学导论",
].map((title, index) => ({ id: String(index), title }) as Paper);
const base: Processing = {
  documentId: "0",
  phase: "learning",
  status: "running",
  pagesDone: 12,
  pagesTotal: 36,
  enabled: true,
  incomplete: false,
  translationsDone: 0,
  translationsTotal: 0,
  detail: "",
  updatedAt: "",
  startedAt: "2026-12-28T00:00:00Z",
};

function metric(done: number, rate: number) {
  const elapsedMs = Math.round((done * 1000) / rate);
  return {
    runId: "preview-" + rate,
    startedAt: base.startedAt!,
    elapsedMs,
    currentRate: rate,
    averageRate: rate,
    peakRate: rate * 1.3,
    totalFinalized: true,
    samples: Array.from({ length: done + 1 }, (_, i) => ({
      done: i,
      elapsedMs: (elapsedMs * i) / done,
      rate: i ? rate * (1 + Math.sin(i) * 0.3) : 0,
    })),
  };
}

function parallel(step = 0): Processing[] {
  const pagesDone = Math.min(36, 12 + step * 3),
    conversionsDone = Math.min(40, 18 + step * 2),
    translationsDone = Math.min(100, 20 + step * 10);
  const layoutDone = pagesDone === 36;
  return [
    {
      ...base,
      pagesDone,
      phase: layoutDone ? "ready" : "learning",
      status: layoutDone ? "complete" : "running",
      telemetry: { layout: metric(pagesDone, 3) },
    },
    {
      ...base,
      documentId: "1",
      phase: translationsDone === 100 ? "ready" : "translating",
      status: translationsDone === 100 ? "complete" : "running",
      converting: {
        status: conversionsDone === 40 ? "complete" : "running",
        detail: "",
      },
      conversionsTotal: 40 + conversionsFailed,
      conversionsDone,
      conversionsFailed,
      translationsDone,
      translationsTotal: 100,
      telemetry: {
        vision: metric(conversionsDone, 2),
        translation: metric(translationsDone, 10),
      },
    },
    {
      ...base,
      documentId: "2",
      pagesDone: layoutDone ? 36 : 0,
      phase: layoutDone ? "ready" : "learning",
      status: layoutDone ? "complete" : "queued",
    },
  ];
}
function mixed(): Processing[] {
  const text: Processing = {
    ...base,
    phase: "translating",
    translationsDone: 8,
    translationsTotal: 22,
  };
  return [
    base,
    { ...text, documentId: "1", status: "failed", detail: "翻译失败" },
    {
      ...text,
      documentId: "2",
      status: "paused",
      paused: { translation: true },
    },
    {
      ...text,
      documentId: "3",
      status: "waiting",
      waitReason: "authentication",
    },
    {
      ...text,
      documentId: "4",
      status: "waiting",
      waitReason: "ocr",
      paused: { vision: true },
      converting: { status: "paused", detail: "识别已暂停" },
      conversionsDone: 6,
      conversionsTotal: 12,
      telemetry: { vision: metric(6, 2) },
    },
  ];
}
function simulation(stopPlayback: () => void) {
  const data = { rows: parallel(), offline: false };
  const controlProcessing: ProcessingClient["controlProcessing"] = async (
    id,
    stage,
    action,
  ) => {
    stopPlayback();
    const index = data.rows.findIndex((j) => j.documentId === id);
    let job = structuredClone(data.rows[index]);
    const flow = pipeline(job);
    for (const { key } of flow.steps) {
      if ((stage !== "all" && key !== stage) || flow.commands[key] !== action)
        continue;
      const pause = action === "pause";
      const status = pause ? "paused" : "running";
      const flags = { ...job.paused };
      if (pause) flags[key] = true;
      else delete flags[key];
      job = { ...job, paused: Object.keys(flags).length ? flags : undefined };
      if (key === "vision")
        job.converting = { status, detail: pause ? "识别已暂停" : "" };
      else if (key === "layout" && job.bookLayout)
        job.bookLayout.status = status;
      else {
        job.status = !pause && job.waitReason === "ocr" ? "waiting" : status;
        if (job.translating) job.translating.status = job.status;
      }
    }
    data.rows[index] = job;
    return job;
  };
  const plan = { device: "gpu", slots: 8 };
  const client: ProcessingClient = {
    processing: async () => {
      if (data.offline) throw new Error("模拟断联");
      return structuredClone(data.rows);
    },
    controlProcessing,
    setAssistance: async (id) => {
      stopPlayback();
      const index = data.rows.findIndex((j) => j.documentId === id);
      data.rows[index] = {
        ...data.rows[index],
        status: "running",
        manualTranslation: false,
      };
      return data.rows[index];
    },
    localEngine: async () => ({
      phase: "ready",
      active: plan,
      requested: plan,
      effective: plan,
      inFlight: 6,
      devices: [
        {
          id: "gpu",
          name: "RTX 4060",
          dedicated: true,
          totalMiB: 8192,
          freeMiB: 4096,
        },
      ],
      cpuName: "CPU",
      preference: plan,
      preferenceState: "ok",
      slotSource: "manual",
      warnings: [],
      probe: "ok",
      detectedAt: null,
      probing: false,
    }),
  };
  return { data, client };
}
export default function CoverProcessingPreview() {
  const [step, setStep] = useState<number>();
  const { data, client } = useMemo(
    () => simulation(() => setStep(undefined)),
    [],
  );
  const { jobs, error } = useProcessing(documents, client);
  const jobsById = new Map(jobs.map((j) => [j.documentId, j]));
  const [reading, setReading] = useState<Paper>();
  const [theme, setTheme] = useState(defaultTheme);
  const resolved = useResolvedTheme(theme);
  useEffect(() => applyDocumentTheme(resolved), [resolved]);
  useEffect(() => {
    if (step === undefined) return;
    data.rows = parallel(step);
    void refreshProcessing();
    if (step === 11) return;
    const timer = setTimeout(() => setStep(step + 1), 1200);
    return () => clearTimeout(timer);
  }, [step, data]);
  const settings = () => toast.info("模拟设置入口");
  return (
    <main className="min-h-screen p-6">
      <header className="flex items-center justify-between gap-3">
        <h1>处理任务预览</h1>
        <TaskSlot placement={reading ? "reader" : "library"} />
      </header>
      <div className="flex flex-wrap gap-1 my-4">
        <Button variant="outline" size="xs" onClick={() => setStep(0)}>
          播放模拟进度
        </Button>
        <Button
          variant="outline"
          size="xs"
          onClick={() => {
            setStep(undefined);
            data.rows = mixed();
            void refreshProcessing();
          }}
        >
          混合异常
        </Button>
        <Button
          variant="outline"
          size="xs"
          onClick={() => {
            data.offline = !error;
            void refreshProcessing();
          }}
        >
          {error ? "恢复" : "断联"}
        </Button>
        {appearanceChoices.map(([choice, label]) => (
          <Button
            key={choice}
            variant="ghost"
            size="xs"
            onClick={() =>
              setTheme({ ...defaultTheme, ...chooseAppearance(choice) })
            }
          >
            {label}
          </Button>
        ))}
      </div>
      {reading ? (
        <>
          <Button variant="outline" onClick={() => setReading(undefined)}>
            返回文献库
          </Button>
          <div className="relative h-24">
            <ProcessingMonitor
              placement="reader"
              job={jobsById.get(reading.id)}
            />
          </div>
          <h2>{reading.title}</h2>
        </>
      ) : (
        <div
          className="grid gap-6"
          style={{
            gridTemplateColumns:
              coverWidth > 0
                ? `repeat(auto-fit, ${coverWidth}px)`
                : "repeat(auto-fit,minmax(220px,260px))",
          }}
        >
          {documents
            .filter((doc) => jobsById.has(doc.id))
            .map((doc) => (
              <div key={doc.id} className="book-cover-frame">
                <div className="book-cover cover-3">
                  <div className="cover-top">PDF</div>
                  <div className="cover-text">
                    <div className="cover-title">{doc.title}</div>
                  </div>
                  <div className="cover-decoration" />
                </div>
                <ProcessingMonitor
                  placement="cover"
                  job={jobsById.get(doc.id)}
                />
              </div>
            ))}
        </div>
      )}
      <TaskManager
        documents={documents}
        jobsById={jobsById}
        tabsShown={false}
        reading={!!reading}
        openDocument={setReading}
        openSettings={settings}
      />
      <Toaster />
    </main>
  );
}
