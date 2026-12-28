import { defineConfig } from "tsup";

export default defineConfig({
    entry: { index: "src/index.ts", devtools: "src/devtools/index.ts", broadcast: "src/broadcast/index.ts", persist: "src/persist/index.ts" },
    format: ["cjs", "esm"],
    // The entry points must share one copy of the core (listeners, batches,
    // persist/broadcast hooks). tsup only does that by default for ESM.
    splitting: true,
    // Not for size: this makes tsup convert CJS chunks with Rollup instead of
    // Sucrase, whose `?.` / `??` helpers make update() more than twice as slow.
    treeshake: true,
    dts: true,
    sourcemap: true,
    clean: true,
    target: "es2020",
});