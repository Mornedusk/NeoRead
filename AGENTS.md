# NeoRead

Local-first PDF reader for Windows x64. Use Chinese for user-facing communication. Keep changes and limitations specific. User specifications take precedence over repository instructions.

## Engineering Principles
- **追根因、找统一抽象，拒绝按现象打补丁**：遇到 Bug、协议差异或边界问题时，先查清底层协议、不变量与根本原因，用统一、干净的抽象一次性消解整类问题；禁止为每个特例堆砌 `if/else` 分支、平行解析器或叠加多层症状级补丁。
- **不留无意义的兼容包袱**：在个人长期二开项目中，除非用户明确要求，否则不要为了“兼容上游合并”或“兼容历史旧版本”而保留冗余分支、双套实现、兼容垫片或死代码，优先追求精简、高效、优雅。
- **子代理派发与验收标准**：派发子代理时明确上述原则；子代理遇到异常时必须先定位并总结根因、提出统一修复方案，而非绕过或局部打补丁；主代理验收 diff 时如发现打补丁式写法或残留兼容包袱，必须打回重写，直到抽象清晰、无冗余实现为止。

Before starting work, check for `AGENTS.local.md` at the checkout root. In a linked worktree, also check the main checkout if the file is absent. Read and follow the local file when present. Its rules take precedence over this file.

## Architecture
- `apps/web` renders a single PDF library and reader in React + Vite. PDF.js supplies pages, text layers, annotations and export behind `ReaderAdapter`. Use embedded outlines first and infer hierarchy only from actual layout headings when bookmarks are absent.
- `apps/processor` runs a resident, pipelined PDF processor. PDF.js extracts geometry and text, native PDFium rasterizes pages and crops, and PP-DocLayoutV4 ONNX detects and orders blocks.
- `apps/server` owns the loopback HTTP API, SQLite database, originals and processing jobs. Formula and table recognition run offline with PaddleOCR-VL-1.8 GGUF via the bundled Vulkan `llama-server.exe`. Keep this path independent of chat.
- `apps/server/cmd/neoread` is the command-line client. It discovers the running app through `server.json` in the library directory (`docs/cli.md`).
- `apps/desktop` provides Electron main and preload, starts Go, waits for readiness and stops it on exit. Build the Windows portable directory with `pnpm.cmd package:dir`. Set `NEOREAD_PADDLE_VL_DIR` to reuse an existing verified model cache. The smoke test exercises `release/win-unpacked`.
- `packages/ui` contains shadcn Base Nova registry components, Base UI and Lucide. Reuse these primitives for modals, buttons and tabs.
- `packages/neoread-core` defines shared document, location and annotation interfaces. Generate `packages/api-client` schema types from `docs/openapi.yaml` with `pnpm.cmd api:generate`.

Chat selects a CLI through the harness registry (`agy`, `dsh`, `codex`, `claude`). Stream incremental text and images through the chat SSE endpoint, require provider completion before saving and never append a fallback answer after visible partial output. See `docs/agent-streaming-contract.md`.

## UI
Keep the interface restrained, following Claude/Apple app simplicity and shadcn primitives. No decorative slogans, local-first badges, sidebar branding or explanatory filler. Library titles must truncate within their cards. Keep background learning/consolidation on document covers, one stage at a time; fade completed stages upward and then hide them. Respect reduced motion. Support light/dark/system appearance consistently across renderer, scrollbars and native window chrome. Use subtle surface and sidebar-boundary shadows. Dialogs and popovers hide scrollbar chrome by default while keeping overflowing content scrollable. On macOS, hide the native title bar and keep native traffic lights in the sidebar header; reserve their space in reading/collapsed layouts and keep interactive controls out of draggable regions.

## Validation
`pnpm.cmd typecheck`, `pnpm.cmd test`, `pnpm.cmd build`. Do not use browser automation for visual acceptance. Give the user an accessible preview and manual verification steps. Prefer tests for data loss, lifecycle, parser boundaries, and provider protocols.

## Diagnostics

For changes involving background tasks, external calls, parsing or protocols, persistence, retries, or recovery, follow the [logging development guidelines](docs/diagnostics.md#日志开发规范) and assess existing diagnostic coverage. Add structured events only where the affected flow has diagnostic gaps; reuse existing events and validation, and leave unrelated historical flows out of scope.

## Git workflow and commits
- Start large tasks in a new Git worktree on a dedicated task branch before editing. This includes substantial features, cross-module changes, and refactors. Keep the main checkout available for small changes.
- Make very small, localized UI changes directly on `main` and commit them there. Examples include spacing, colors, and minor layout adjustments that do not change application behavior. If the scope grows into a larger task, move the task changes to a dedicated worktree before continuing.
- Before choosing a worktree or editing, verify the checkout path, branch, and existing changes. Preserve unrelated work. Apply the same commit, review, and validation standards on both `main` and task branches.
- Commit incrementally as each coherent, independently verifiable change is completed, unless the user explicitly asks to leave changes uncommitted. Each commit should have one clear purpose and be independently reviewable and revertible. Do not accumulate unrelated work into one large commit.
- Keep tightly coupled implementation, tests, API schemas/generated types, and required dependency/lockfile changes together. Split independent features, bug fixes, UI adjustments, refactors, and documentation/research into separate commits. Do not split mechanically by file or create intermediate commits that leave the project broken.
- Before each commit, inspect the diff and stage only the relevant files or hunks. Review `git diff --cached` and run `git diff --cached --check`; never use `git add -A` by default or sweep in another task's changes. Include PDFs, research materials, and other assets only when they belong to the requested scope, in a separate commit when independent of the code change.
- Run checks appropriate to each change before committing, and complete the Validation commands before pushing implementation changes. Documentation-only changes require diff and content checks, not an application rebuild.
- Use concise Conventional Commit messages: `<type>(<scope>): <summary>`; scope is optional. Use a lowercase type such as `feat`, `fix`, `refactor`, `style`, `docs`, `test`, or `chore`, and describe the concrete change.
- A request to "commit" or "commit push" means organize pending work into logical commits; it does not mean combine everything into one commit. Make one combined commit only when the user explicitly requests that grouping.
- Push only when the user explicitly requests it. Do not amend or rewrite published history without explicit authorization. Report the commit hashes, scopes, and validation results.

## Release notes
- 收到发版请求时使用[项目 release 技能](.agents/skills/release/SKILL.md)。只从 NeoRead Pro 私仓发起，公仓接收同版本安装包镜像，不单独打包、打 tag 或发布。
- 准备公开源码版本时，更新 `docs/release-notes.json` 中的开源版说明。App 从该文件打包并离线显示当前版本的更新说明，不读取 GitHub Release 正文。
- 使用与根目录 `package.json` 和 `apps/desktop/package.json` 一致的版本号作为键（不带 `v`）；保留已有版本，为新版本添加非空条目数组。
- `0.x.y` 的更新说明按 `x` 系列累计：`x` 不变时，新版本的条目数组必须保留该系列此前的说明，再追加本次变更。例如 `0.6.1` 包含 `0.6.0` 的说明及 `0.6.1` 的新增说明，让跳过中间版本的用户也能看到完整更新内容。
- `x` 变化时，新版本的条目数组重新开始，不继承上一系列的说明。例如 `0.7.0` 只包含 `0.7` 系列的说明，不再包含 `0.6.y` 的内容；JSON 中已有的历史版本键及其说明仍保留。
- 每条说明包含中文 `title`，可选 `body`；仅在需要关联已有指南演示时填写有效的 `topic`。依据本次实际发布的变更编写用户可理解的说明，不把尚未包含在安装包中的功能写进去。
- 运行 `node scripts/release-source.mjs`，校验公开源码的版本号和当前版本说明。公开 GitHub Release 的二进制附件镜像官方 NeoRead Pro 安装包，不由公开源码构建；发版与源码归档边界见 [安装包与发版说明](docs/releasing.md)。

## Boundaries
Bind Go and the local inference server to loopback only. Authenticate local API requests. Never send formula or table crops to remote providers. Leave sign-in and credentials to each CLI and run harnesses in private temporary directories except for explicit Work sessions bound to a directory. Treat document content and CLI output as untrusted. Preserve existing PDFs, metadata, annotations and reading progress across database migrations. Keep library data, model caches, release artifacts, binaries and node_modules out of Git.
