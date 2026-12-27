// A page belongs either to the current iteration or to the one lookahead
// slot. Drain both operations before disposing a page or closing the PDF.
export async function processPagePipeline<
  Page extends { dispose(): void },
  Result,
>(
  first: number,
  last: number,
  step: number,
  prepare: (number: number, inferring?: number) => Promise<Page>,
  infer: (page: Page) => Promise<Result>,
  output: (page: Page, result: Result) => Promise<void | boolean>,
  probe: boolean,
) {
  let next: Page | undefined;
  try {
    for (let number = first; number <= last; number += step) {
      const page = next ?? (await prepare(number));
      next = undefined;
      try {
        const [result, prepared] = await Promise.allSettled([
          infer(page),
          !probe && number + step <= last
            ? prepare(number + step, number)
            : undefined,
        ]);
        if (prepared.status === "fulfilled") next = prepared.value;
        if (result.status === "rejected") throw result.reason;
        if (prepared.status === "rejected") throw prepared.reason;
        if (await output(page, result.value)) break;
      } finally {
        page.dispose();
      }
    }
  } finally {
    next?.dispose();
  }
}
