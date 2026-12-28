import pdfium from "../processor/pdfium.json" with { type: "json" };

/** Names and host integrations shared by Electron and the native build scripts. */
export function nativeTarget(platform = process.platform, arch = process.arch) {
  const windows = platform === "win32";
  const suffix = windows ? ".exe" : "";
  const processor = Object.hasOwn(pdfium.platforms, `${platform}-${arch}`);
  const paddle = windows && arch === "x64";
  return {
    platform,
    arch,
    goos: windows ? "windows" : platform,
    goarch: arch === "x64" ? "amd64" : arch,
    server: "neoread-server" + suffix,
    cli: "neoread" + suffix,
    systemProxy: windows,
    pathInstaller: windows,
    paddle,
    processor,
    package: processor && paddle,
  };
}
