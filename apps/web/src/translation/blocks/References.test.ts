import { expect, it } from "vitest";
import manifest from "../../../../server/internal/neoread/example-paper/analysis/manifest.json";
import { referenceEntries } from "../../readers/reference-entries";

it("reflows the bundled merged bibliography without reparsing the paper", () => {
  const entries = manifest.blocks
    .filter((block) => block.label === "reference")
    .flatMap((block) => referenceEntries(block.text));
  expect(entries.map((entry) => entry.marker)).toEqual(
    Array.from({ length: 40 }, (_, i) => "[" + (i + 1) + "]"),
  );
  const text = entries.map((entry) => entry.text).join("\n");
  for (const word of [
    "Convolutional",
    "image",
    "Koray",
    "memory-networks",
    "CoRR,",
  ])
    expect(text).toContain(word);
  expect(text).not.toMatch(/Convolu- tional|im- age|Ko- ray|CoRR ,/);
});

it.each([
  ["[1] One, 2016.[2] Two, 2017.", ["[1]", "[2]"]],
  [
    "^{15} R. D. Milroy, Phys. Plasmas 6 , 2771 (1999). ^{16} J. Smith.",
    ["15", "16"],
  ],
  ["15 R. D. Milroy, Vol. 16 New Series, 2016. 16 J. Smith.", ["15", "16"]],
  ["15 R. D. Milroy, 16 AIP (1999). 18 Unrelated.", ["15"]],
  ["15 R. D. Milroy\n16 J. Smith.", ["15", "16"]],
  ["2015 Annual Review.", [""]],
  ["15 years of results.", [""]],
  ["[1] A response to [2]. [2] Another.", ["[1]", "[2]"]],
  ["[BS+09] John. [ACM20] Another.", ["[BS+09]", "[ACM20]"]],
  ["(1) John, 5(2):10–20, 2016. (2) Another.", ["(1)", "(2)"]],
  ["1. John, vol. 15, p. 123. 2016. 2. Another, pp. 3. 2017.", ["1.", "2."]],
  ["[5] A self-attention model. 2016. Vol. 2. 12–15.", ["[5]"]],
  ["A work published in 2016. See [1].", [""]],
  ["", []],
] as const)("detects only the entry markers in %s", (raw, markers) => {
  expect(referenceEntries(raw).map((e) => e.marker)).toEqual(markers);
});

it("joins broken words while preserving unbroken hyphenated words", () => {
  expect(
    referenceEntries(
      "[1] Ko- ray. Convolu-\ntional im- age , end-to-end memory-networks self-attention .",
    )[0].text,
  ).toBe(
    "Koray. Convolutional image, end-to-end memory-networks self-attention.",
  );
});
