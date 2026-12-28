import { nativeTarget } from "../native-target";
import { app, dialog } from "electron";
import { bootstrapDesktop } from "./bootstrap";

// Kept external by esbuild: loading the business bundle happens after the first frame.
if (nativeTarget().processor)
  void bootstrapDesktop(() => require("./main.cjs"));
else {
  dialog.showErrorBox(
    "NeoRead 无法启动",
    `当前桌面构建不支持 ${process.platform}-${process.arch}。`,
  );
  app.quit();
}
