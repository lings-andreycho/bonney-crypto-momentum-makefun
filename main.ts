// main.ts - sandbox entrypoint for make.fun
// Copies PREDICTED.json from the bot directory to the output directory.

import { promises as fs } from "fs";
import { join } from "path";

async function copyPredicted() {
  const botDir = process.env.MAKEFUN_BOT_DIR || "/bot";
  const outDir = process.env.MAKEFUN_OUTPUT_DIR || "/output";
  const src = join(botDir, "PREDICTED.json");
  const destDir = outDir;
  const dest = join(destDir, "PREDICTED.json");
  try {
    await fs.mkdir(destDir, { recursive: true });
    await fs.copyFile(src, dest);
    console.log(`Copied ${src} to ${dest}`);
  } catch (err) {
    console.error("Error copying PREDICTED.json:", err);
    process.exit(1);
  }
}

copyPredicted();
