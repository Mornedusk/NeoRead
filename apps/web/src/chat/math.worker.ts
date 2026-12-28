import { compileMath, type Expression } from "./compile-math";
self.onmessage = ({ data }: MessageEvent<Expression>) =>
  self.postMessage(compileMath(data));
