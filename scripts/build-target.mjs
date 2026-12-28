import { nativeTarget } from "../apps/desktop/native-target.ts";

// The processor, Go sidecars and Electron must agree on the native ABI.
export function buildTarget(kind, { platform, arch, env } = process) {
  const target = nativeTarget(platform, arch);
  const key = `${platform}-${arch}`;
  if (!(kind === "processor" || kind === "package") || !target[kind])
    throw new Error(`Unsupported ${kind} target: ${key}`);
  for (const [name, expected] of [
    ["GOOS", target.goos],
    ["GOARCH", target.goarch],
  ]) {
    if (env[name] && env[name] !== expected)
      throw new Error(
        `${name}=${env[name]} conflicts with ${key} (expected ${expected})`,
      );
  }
  return target;
}

if (import.meta.main) buildTarget(process.argv[2]);
