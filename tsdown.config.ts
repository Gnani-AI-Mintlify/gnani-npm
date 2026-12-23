import { defineConfig } from "tsdown";

export default defineConfig({
  entry: ["src/index.ts", "src/stt/index.ts", "src/tts/index.ts", "src/llm/index.ts"],
  format: ["esm", "cjs"],
  platform: "node",
  target: "node22",
  dts: true,
  sourcemap: false,
  fixedExtension: false,
});
