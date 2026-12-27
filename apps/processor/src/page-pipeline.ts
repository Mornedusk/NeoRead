// A page belongs either to the current iteration or to the one lookahead
// slot. Drain both operations before disposing a page or closing the PDF.
export async function processPagePipeline<
  Page extends { dispose(): void },
  Result,
>(
  first: number,
  last: number,
  prepare: (number: number, inferring?: number) => Promise<Page>,
  infer: (page: Page) => Promise<Result>,
  output: (page: Page, result: Result) => Promise<void>,
) {
  let next: Page | undefined;
  try {
    for (let number = first; number <= last; number++) {
      const page = next ?? (await prepare(number));
      next = undefined;
      try {
        const [result, prepared] = await Promise.allSettled([
          infer(page),
          number + 1 <= last ? prepare(number + 1, number) : undefined,
        ]);
        if (prepared.status === "fulfilled") next = prepared.value;
        if (result.status === "rejected") throw result.reason;
        if (prepared.status === "rejected") throw prepared.reason;
        await output(page, result.value);
      } finally {
        page.dispose();
      }
    }
  } finally {
    next?.dispose();
  }
}
