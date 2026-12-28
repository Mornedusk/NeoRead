// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { MessageMarkdown } from "./MessageMarkdown";
import { ChatCitationNavigation } from "./citations";

vi.mock("./MathFormula", () => ({
  default: ({ value, display }: { value: string; display: boolean }) => (
    <span data-math={display ? "display" : "inline"}>{value}</span>
  ),
}));
vi.mock("./CodeBlock", () => ({
  default: ({ content }: { content: string }) => <pre>{content}</pre>,
}));
let host: HTMLDivElement, root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({
    matches: true,
    addEventListener() {},
    removeEventListener() {},
  }));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});
const render = (content: string, generating = false) =>
  act(async () =>
    root.render(
      <MessageMarkdown
        content={content}
        generating={generating}
        animated={false}
      />,
    ),
  );

it("recognizes Codex math without interpreting code, literal brackets or escaped delimiters", async () => {
  await render(
    String.raw`行内 \(T_i\)，独立 \[\operatorname{VG}(a)>\operatorname{VG}(c_{\mathrm{canonical}})\]，美元 $x$。

\[
\begin{matrix}a & b \\ c & d\end{matrix}
\]

普通 [a+b]，转义 \\(not math\\)。` +
      "\n`\\(code\\)`\n\n```text\n\\[code\\]\n```",
  );
  expect(
    [...host.querySelectorAll("[data-math]")].map((e) => [
      e.getAttribute("data-math"),
      e.textContent,
    ]),
  ).toEqual([
    ["inline", "T_i"],
    [
      "display",
      String.raw`\operatorname{VG}(a)>\operatorname{VG}(c_{\mathrm{canonical}})`,
    ],
    ["inline", "x"],
    ["display", String.raw`\begin{matrix}a & b \\ c & d\end{matrix}`],
  ]);
  expect(host.textContent).toContain("普通 [a+b]");
  expect(host.querySelector("code")?.textContent).toBe(String.raw`\(code\)`);
  expect(host.querySelector("pre")?.textContent).toContain(
    String.raw`\[code\]`,
  );
});

it.each([false, true])(
  "keeps the FIG. 10 caption out of emphasis (animated=%s)",
  async (generating) => {
    vi.stubGlobal("matchMedia", () => ({
      matches: false,
      addEventListener() {},
      removeEventListener() {},
    }));
    const content =
      "FIG. 10. Two-dimensional profiles of b ˜_{⊥} components of RMF with (a) f_{RMF} = 0.7 MHz ( I_{RMF} = 55 A_{pp} )";
    await act(async () =>
      root.render(
        <MessageMarkdown content={content} generating={generating} />,
      ),
    );
    expect(host.querySelector(`[data-animated="${generating}"]`)).toBeTruthy();
    expect(host.querySelector("em")).toBeNull();
    expect(host.textContent).toBe(
      "FIG. 10. Two-dimensional profiles of b ˜⊥ components of RMF with (a) fRMF = 0.7 MHz ( IRMF = 55 App )",
    );
    expect(
      Array.from(host.querySelectorAll("sub"), (n) => [
        n.textContent,
        n.getAttribute("data-script"),
      ]),
    ).toEqual([
      ["⊥", "_{⊥}"],
      ["RMF", "_{RMF}"],
      ["RMF", "_{RMF}"],
      ["pp", "_{pp}"],
    ]);
  },
);

it.each([
  ["~_{⊥} ... f_{RMF}", ["⊥", "RMF"], []],
  ["_{a} ... _{b}", ["a", "b"], []],
  ["a_{1} and b_{2}, x_{a} + y_{b}", ["1", "2", "a", "b"], []],
  ["_italic_ and f_{RMF} and _more_", ["RMF"], ["italic", "more"]],
  ["f_{RMF} and _italic_", ["RMF"], ["italic"]],
])("distinguishes scripts from emphasis in %s", async (content, subs, em) => {
  await render(content);
  expect(
    Array.from(host.querySelectorAll("sub"), (n) => n.textContent),
  ).toEqual(subs);
  expect(Array.from(host.querySelectorAll("em"), (n) => n.textContent)).toEqual(
    em,
  );
});

it("leaves script-like text in math, code, link labels and destinations alone", async () => {
  const formula = String.raw`W_i^Q \in \mathbb{R}^{d_{\text{model}} \times d_k}`;
  await render(
    `$${formula}$ $a_1 + b_2$ \\(x_{a}\\) \`f_{RMF}\` [a_{b}](https://example.com/p_{q})\n\n$$\ny^{2}\n$$`,
  );
  expect(
    Array.from(host.querySelectorAll("[data-math]"), (n) => n.textContent),
  ).toEqual([formula, "a_1 + b_2", "x_{a}", "y^{2}"]);
  expect(host.querySelector("code")?.textContent).toBe("f_{RMF}");
  expect(host.querySelector("a")?.textContent).toBe("a_{b}");
  expect(decodeURI(host.querySelector("a")!.href)).toBe(
    "https://example.com/p_{q}",
  );
  expect(host.querySelector("sub, sup")).toBeNull();
});

it("only consumes complete single-line scripts up to 128 characters", async () => {
  const limit = "z".repeat(128);
  await render(
    `a_b_c ^{} _{x{y}} ^{a\nb} _{${limit}z} \\_{escaped} ^{${limit}} _{abc`,
  );
  expect(
    Array.from(host.querySelectorAll("[data-script]"), (n) => n.textContent),
  ).toEqual([limit]);
  expect(host.textContent).toContain("a_b_c ^{} _{x{y}} ^{a\nb}");
  expect(host.textContent).toContain("_{abc");
});

it.each([true, false])(
  "typesets only complete scripts in prose (streaming=%s)",
  async (generating) => {
    await render(
      "f_{RMF} analysis.^{13} `a_{b}` [raw^{2}](https://example.com) ^{partial\n\n```text\n^{1} _{x}\n```",
      generating,
    );
    expect(host.querySelector("sub")?.textContent).toBe("RMF");
    expect(host.querySelector("sup")?.textContent).toBe("13");
    expect(host.querySelector("sup a")).toBeNull();
    expect(host.querySelector("code")?.textContent).toBe("a_{b}");
    expect(host.querySelector("pre")?.textContent).toContain("^{1} _{x}");
    expect(host.querySelector("a")?.textContent).toBe("raw^{2}");
    expect(host.textContent).toContain("^{partial");
  },
);

it("renders completed delimiters after arbitrary streaming cuts, including long answers", async () => {
  const text = String.raw`公式 \[a_1 + \frac{b}{c}\] 和 \(x\)`;
  for (let i = 1; i <= text.length; i++) await render(text.slice(0, i), true);
  expect(host.querySelectorAll("[data-math]")).toHaveLength(2);
  await render("前文。".repeat(12000) + "\n\n" + text);
  expect(host.querySelectorAll("[data-math]")).toHaveLength(2);
});

it("uses the same formula and citation rules in the animated streaming renderer", async () => {
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  await act(async () =>
    root.render(
      <MessageMarkdown
        content={String.raw`\(x_{1}\) f_{RMF} A^{2} citeS64`}
        generating
      />,
    ),
  );
  expect(host.querySelector('[data-animated="true"]')).not.toBeNull();
  expect(host.querySelector('[data-math="inline"]')?.textContent).toBe("x_{1}");
  expect(host.querySelector("sub")?.textContent).toBe("RMF");
  expect(host.querySelector("sup")?.textContent).toBe("2");
  expect(host.textContent).toContain("[S64]");
});

it.each(["x\n- y", "x\n> y", "x\n\n+ y", "x\n# y"])(
  "protects display math from Markdown block syntax: %s",
  async (value) => {
    await render("\\[\n" + value + "\n\\]\n\n正常段落");
    expect(host.querySelector('[data-math="display"]')?.textContent).toBe(
      value,
    );
    expect(host.querySelector("ul,blockquote,h1")).toBeNull();
    expect(host.textContent).toContain("正常段落");
  },
);

it.each(["", "ci", "cite", "filecite", "cite", "citeS999citeS64"])(
  "does not expose damaged citation markers: %s",
  async (marker) => {
    await render("结论 " + marker, true);
    expect(host.textContent).not.toContain("");
    expect(host.querySelector("button.chat-source-jump")).toBeNull();
  },
);

it("shows readable citation labels in a stream and only links saved known sources", async () => {
  const content = "结论 citeS64S65，另见 [S64]。`citeS64`";
  for (const part of ["结论 citeS", "结论 citeS64", content])
    await render(part, true);
  expect(host.querySelectorAll("button.chat-source-jump")).toHaveLength(0);
  expect(host.textContent).toContain("结论 [S64][S65]");
  const navigate = vi.fn();
  await act(async () =>
    root.render(
      <ChatCitationNavigation.Provider value={{ sourceIds: ["S64"], navigate }}>
        <MessageMarkdown
          content={content + " [伪造](#neoread-evidence?source=S999)"}
        />
      </ChatCitationNavigation.Provider>,
    ),
  );
  const links = host.querySelectorAll<HTMLButtonElement>(
    "button.chat-source-jump",
  );
  expect(links).toHaveLength(2);
  expect(links[0].textContent).toBe("");
  expect(links[0].getAttribute("aria-label")).toBe("跳转到原文段落 S64");
  expect(links[0].querySelector("svg")).not.toBeNull();
  links[0].click();
  expect(navigate).toHaveBeenCalledExactlyOnceWith("S64");
  expect(host.querySelector("code")?.textContent).toBe("citeS64");
});

it.each(["【S64】", "［S64］", "（S64、S65）", "(S64, S65)", "[S64; S65]"])(
  "links only validated IDs in multilingual source labels: %s",
  async (label) => {
    const navigate = vi.fn();
    await act(async () =>
      root.render(
        <ChatCitationNavigation.Provider
          value={{ sourceIds: ["S64"], navigate }}
        >
          <MessageMarkdown
            content={`依据原文 ${label}，代码保留原样：\`${label}\`，角标 f_{${label}}`}
          />
        </ChatCitationNavigation.Provider>,
      ),
    );
    const links = host.querySelectorAll<HTMLButtonElement>(
      "button.chat-source-jump",
    );
    expect(links).toHaveLength(1);
    links[0].click();
    expect(navigate).toHaveBeenCalledExactlyOnceWith("S64");
    expect(host.querySelector("code")?.textContent).toBe(label);
    expect(host.querySelector("sub")?.textContent).toBe(label);
  },
);

it.each([
  "[S84][S109]",
  "[S84] [S109]",
  "[S84, S109]",
  "【S84、S109】",
  "citeS84S109",
  "[S84][S109][S84]",
])("groups adjacent references into one icon: %s", async (references) => {
  await act(async () =>
    root.render(
      <ChatCitationNavigation.Provider
        value={{ sourceIds: ["S84", "S109"], navigate: vi.fn() }}
      >
        <MessageMarkdown content={`依据原文${references}。`} />
      </ChatCitationNavigation.Provider>,
    ),
  );
  const buttons = host.querySelectorAll<HTMLButtonElement>(
    "button.chat-source-jump",
  );
  expect(buttons).toHaveLength(1);
  expect(host.textContent).toBe("依据原文。");
  expect(buttons[0].getAttribute("aria-label")).toBe("查看 2 处原文引用");
});

it.each(["[S84]另一句话[S109]", "[S84]\n\n[S109]", "[S84][S999][S109]"])(
  "keeps references separated by text, paragraphs or unknown sources distinct: %s",
  async (content) => {
    await act(async () =>
      root.render(
        <ChatCitationNavigation.Provider
          value={{ sourceIds: ["S84", "S109"], navigate: vi.fn() }}
        >
          <MessageMarkdown content={content} />
        </ChatCitationNavigation.Provider>,
      ),
    );
    expect(host.querySelectorAll("button.chat-source-jump")).toHaveLength(2);
    if (content.includes("S999")) expect(host.textContent).toContain("[S999]");
  },
);

it("links direct blockId citations only once their search evidence is saved", async () => {
  const content =
    "结论 citec41151675761-182 和 [0a1b2c3d4e5f-7]，未知 citec41151675761-999 与 [c41151675761-998]，散文 (well-known) [2020-2021]。";
  await render(content, true);
  expect(host.querySelectorAll("button.chat-source-jump")).toHaveLength(0);
  expect(host.textContent).toContain(
    "结论 [c41151675761-182] 和 [0a1b2c3d4e5f-7]",
  );
  const navigate = vi.fn();
  await act(async () =>
    root.render(
      <ChatCitationNavigation.Provider
        value={{
          sourceIds: ["c41151675761-182", "0a1b2c3d4e5f-7"],
          navigate,
        }}
      >
        <MessageMarkdown content={content} />
      </ChatCitationNavigation.Provider>,
    ),
  );
  const links = host.querySelectorAll<HTMLButtonElement>(
    "button.chat-source-jump",
  );
  expect([...links].map((link) => link.getAttribute("aria-label"))).toEqual([
    "跳转到原文段落 c41151675761-182",
    "跳转到原文段落 0a1b2c3d4e5f-7",
  ]);
  links[1].click();
  expect(navigate).toHaveBeenCalledExactlyOnceWith("0a1b2c3d4e5f-7");
  expect(host.textContent).toContain(
    "未知 [c41151675761-999] 与 [c41151675761-998]，散文 (well-known) [2020-2021]。",
  );
});

it.each([
  "[S10 对应的摘要原文，blockId 5085806ae514-10]",
  "[摘要原文，blockId: 5085806ae514-10]",
  "[blockId=5085806ae514-10]",
])(
  "renders an explanatory blockId citation as one validated arrow: %s",
  async (marker) => {
    const block = "5085806ae514-10";
    const navigate = vi.fn();
    await act(async () =>
      root.render(
        <ChatCitationNavigation.Provider
          value={{ sourceIds: [block], navigate }}
        >
          <MessageMarkdown
            content={`方法学问题 ${marker}。代码：\`${marker}\``}
          />
        </ChatCitationNavigation.Provider>,
      ),
    );
    const links = host.querySelectorAll<HTMLButtonElement>(
      "button.chat-source-jump",
    );
    expect(links).toHaveLength(1);
    expect(host.textContent).toBe(`方法学问题 。代码：${marker}`);
    links[0].click();
    expect(navigate).toHaveBeenCalledExactlyOnceWith(block);
    expect(host.querySelector("code")?.textContent).toBe(marker);
  },
);

it.each([
  "[S10 对应的摘要原文，blockId 5085806ae514-999]",
  "[S10 blockId 5085806ae514-10，blockId 5085806ae514-11]",
  "[S10 对应的摘要原文]",
  "[S10 blockId 5085806ae514-10",
])(
  "preserves an unresolved or ambiguous explanatory citation: %s",
  async (marker) => {
    await act(async () =>
      root.render(
        <ChatCitationNavigation.Provider
          value={{
            sourceIds: ["S10", "5085806ae514-10", "5085806ae514-11"],
            navigate: vi.fn(),
          }}
        >
          <MessageMarkdown content={marker} />
        </ChatCitationNavigation.Provider>,
      ),
    );
    expect(host.querySelectorAll("button.chat-source-jump")).toHaveLength(0);
    expect(host.textContent).toBe(marker);
  },
);
