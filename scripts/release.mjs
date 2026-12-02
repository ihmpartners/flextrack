// Bumps the app version in public/sw.js so every phone with the app open
// sees "Update available" after the next deploy.
//
//   npm run release                      -> 1.0.3 -> 1.0.4
//   npm run release -- "GPS trip import" -> also shows this note in the banner
//   npm run release -- --minor "…"       -> 1.0.4 -> 1.1.0
//   npm run deploy -- "note"             -> bump, then wrangler deploy
import { readFileSync, writeFileSync } from "node:fs";
import { execSync } from "node:child_process";

const file = new URL("../public/sw.js", import.meta.url);
let src = readFileSync(file, "utf8");

const args = process.argv.slice(2);
const minor = args.includes("--minor");
const major = args.includes("--major");
const note = args.filter((a) => !a.startsWith("--")).join(" ").trim();

const m = src.match(/const VERSION = "(\d+)\.(\d+)\.(\d+)";/);
if (!m) throw new Error("VERSION line not found in public/sw.js");
let [maj, min, pat] = m.slice(1).map(Number);
if (major) { maj++; min = 0; pat = 0; } else if (minor) { min++; pat = 0; } else { pat++; }
const next = `${maj}.${min}.${pat}`;

src = src.replace(m[0], `const VERSION = "${next}";`);
src = src.replace(/const NOTES = ".*";/, `const NOTES = ${JSON.stringify(note)};`);
writeFileSync(file, src);
console.log(`Flex Log version ${m[1]}.${m[2]}.${m[3]} -> ${next}${note ? ` ("${note}")` : ""}`);

if (args.includes("--deploy")) execSync("npx wrangler deploy", { stdio: "inherit" });
