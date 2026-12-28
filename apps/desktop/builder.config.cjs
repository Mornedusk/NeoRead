module.exports = {
  appId: "io.github.mornedusk.neoread",
  productName: "NeoRead",
  directories: { output: "../../release" },
  files: ["dist/**/*", "package.json"],
  extraResources: [
    { from: "staging", to: ".", filter: ["**/*"] },
    { from: "bin/neoread-job.exe", to: "bin/neoread-job.exe" },
  ],
  asar: true,
  // Electron UI translations only; document languages and fonts are unaffected.
  electronLanguages: ["en", "zh-CN", "zh-TW"],
  npmRebuild: false,
  publish: null,
  protocols: [{ name: "NeoRead", schemes: ["neoread"] }],
  win: {
    target: ["dir"],
    icon: "../../assets/icons/windows/icon.ico",
    // Skip only code signing; resource editing still embeds the icon and version info.
    signExecutable: false,
    artifactName: "NeoRead-${version}-win-${arch}.${ext}",
  },
  nsis: {
    oneClick: false,
    perMachine: false,
    allowToChangeInstallationDirectory: true,
    deleteAppDataOnUninstall: false,
    // build/installer.nsh lists NeoRead under Open With for PDF.
    include: "installer.nsh",
  },
};
