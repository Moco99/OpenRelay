#!/usr/bin/env bun
import { chmodSync, copyFileSync, rmSync } from "fs"

// Stale outputs would otherwise be published, since "files" includes all of dist
rmSync("./dist", { recursive: true, force: true })

// npm only packs the README and LICENSE that sit next to package.json
for (const file of ["README.md", "LICENSE"]) copyFileSync(`../../${file}`, `./${file}`)

const result = await Bun.build({
  entrypoints: ["./src/index.ts"],
  outdir: "./dist",
  naming: "openrelay",
  target: "bun",
  plugins: [
    {
      name: "stub-react-devtools-core",
      setup(build) {
        build.onResolve({ filter: /^react-devtools-core$/ }, () => ({
          path: "react-devtools-core",
          namespace: "stub",
        }))
        build.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
          contents: "export default null;",
          loader: "js",
        }))
      },
    },
  ],
})

if (!result.success) {
  for (const msg of result.logs) console.error(msg)
  process.exit(1)
}

const out = result.outputs[0]!
chmodSync(out.path, 0o755)
console.log(`Built ${out.path} (${(out.size / 1024).toFixed(0)} KB)`)
