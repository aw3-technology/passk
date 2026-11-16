#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import { main } from "./cli.js";

main(process.argv.slice(2), {
  env: process.env,
  stdout: (s) => process.stdout.write(s),
  stderr: (s) => process.stderr.write(s),
  readFile: (p) => readFileSync(p, "utf8"),
  writeFile: (p, d) => writeFileSync(p, d),
  fetch,
}).then((code) => process.exit(code));
