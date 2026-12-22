// The camera scanner runs in the browser, so jsQR has to be a public file.
import { copyFileSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";

mkdirSync("public/vendor", { recursive: true });
copyFileSync(createRequire(import.meta.url).resolve("jsqr"), "public/vendor/jsqr.js");
