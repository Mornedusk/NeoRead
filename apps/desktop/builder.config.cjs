module.exports = {
  appId: "io.github.cynicalight.neoread",
  productName: "NeoRead",
  directories: { output: "../../release" },
  files: ["dist/**/*", "package.json"],
  extraResources: [{ from: "staging", to: ".", filter: ["**/*"] }],
  asar: true,
  // Electron UI translations only; document languages and fonts are unaffected.
  electronLanguages: ["en", "zh-CN", "zh-TW"],
  // Keep maximum compression for Windows NSIS.
  compression: "maximum",
  npmRebuild: false,
  publish: null,
  protocols: [{ name: "NeoRead", schemes: ["neoread"] }],
  win: {
    target: ["nsis"],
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
    // build/installer.nsh lists NeoRead under Open With for PDF and EPUB.
    include: "installer.nsh",
  },
};
