import { buildTarget } from "./build-target.mjs";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { randomBytes } from "node:crypto";
const target = buildTarget("processor");
const temporary = await mkdtemp(join(tmpdir(), "neoread-smoke-"));
const data = join(temporary, "library");
const token = randomBytes(32).toString("hex");
const child = spawn(
  `./apps/desktop/bin/${target.server}`,
  ["--port", "0", "--data", data, "--web", "apps/web/dist"],
  {
    env: {
      ...process.env,
      NEOREAD_TOKEN: token,
      NEOREAD_HARNESS_DIR: join(temporary, "harness-bindings"),
    },
    stdio: ["ignore", "pipe", "inherit"],
  },
);
try {
  const lines = createInterface({ input: child.stdout });
  const [line] = await once(lines, "line");
  lines.close();
  const { url } = JSON.parse(line);
  const api = async (path, init = {}) => {
    const res = await fetch(url + path, {
      ...init,
      headers: { Authorization: `Bearer ${token}`, ...init.headers },
    });
    if (!res.ok) throw new Error(`${path}: ${res.status} ${await res.text()}`);
    return res;
  };
  const name = "reading-notes.pdf";
  const form = new FormData();
  form.append(
    "file",
    new Blob([await readFile("apps/web/public/samples/" + name)]),
    name,
  );
  const doc = await (
    await api("/api/documents", { method: "POST", body: form })
  ).json();
  console.log(`Imported ${doc.type}: ${doc.title}`);
  const docs = await (await api("/api/documents")).json();
  if (
    !docs.every((item) => item.type === "pdf") ||
    docs.filter((item) => item.id === doc.id).length !== 1
  ) {
    throw new Error("Expected one copy of the imported PDF in the library");
  }
  const providers = await (await api("/api/providers")).json();
  console.log(
    "Model connections:",
    providers.map(({ id, kind, available }) => ({ id, kind, available })),
  );
  const root = await fetch(url);
  if (!root.ok || !(await root.text()).includes("root"))
    throw new Error("web entrypoint unavailable");
  console.log("HTTP smoke passed.");
} finally {
  const exited = once(child, "exit");
  child.kill("SIGTERM");
  await exited;
  await rm(temporary, { recursive: true, force: true });
  console.log("Sidecar stopped and temporary library removed.");
}
