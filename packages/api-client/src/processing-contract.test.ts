import { expect, expectTypeOf, test, vi } from "vitest";
import { api } from "./index";
import type {
  AssistanceAction,
  Processing,
  ProcessingControlAction,
  ProcessingControlStage,
  ProcessingPause,
} from "@neoread/core/processing";
import type { components } from "./schema";

test("processing responses always carry both policy and completeness flags", () => {
  type Response = components["schemas"]["Processing"];
  expectTypeOf<Processing>().toEqualTypeOf<Response>();
  expectTypeOf<Pick<Response, "enabled" | "incomplete">>().toEqualTypeOf<{
    enabled: boolean;
    incomplete: boolean;
  }>();
});

test("keeps stage controls separate from translation starts", async () => {
  expectTypeOf<AssistanceAction>().toEqualTypeOf<"start" | "retranslate">();
  expectTypeOf<ProcessingControlStage>().toEqualTypeOf<
    "layout" | "vision" | "translation" | "all"
  >();
  expectTypeOf<ProcessingControlAction>().toEqualTypeOf<
    "pause" | "resume" | "retry"
  >();
  const paused: ProcessingPause = {
    layout: true,
    vision: true,
    translation: true,
  };
  const fetch = vi.fn(async (_url: string, _init: RequestInit) =>
    Response.json({ paused }),
  );
  vi.stubGlobal("fetch", fetch);
  try {
    const result = await api.controlProcessing("doc/1", "all", "pause");
    expect(result.paused).toEqual(paused);
    await api.setAssistance("doc/1", "start");
    expect(
      fetch.mock.calls.map(([url, init]) => [
        url,
        init.method,
        JSON.parse(String(init.body)),
      ]),
    ).toEqual([
      [
        "/api/documents/doc%2F1/processing/control",
        "POST",
        { stage: "all", action: "pause" },
      ],
      ["/api/documents/doc%2F1/assistance", "POST", { action: "start" }],
    ]);
  } finally {
    vi.unstubAllGlobals();
  }
});
