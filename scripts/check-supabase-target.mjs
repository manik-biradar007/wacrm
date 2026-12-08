// Deploy guard: refuse to ship a build that talks to any Supabase project
// other than the current one. The previous project was retired (storage
// quota restriction) and its keys must never be deployed again.
//
// Runs automatically before `npm run deploy:vinext` (npm "predeploy:vinext").
// Checks the built output in dist/ and the env the build was made from.

import { readdirSync, readFileSync, statSync, existsSync } from "node:fs";
import { join } from "node:path";

const ALLOWED_REF = "lfxdaatwmqyyclrgzcbp";
const HOST_RE = /\b([a-z0-9]{20})\.supabase\.(?:co|com)\b/g;

const problems = [];

function* walk(dir) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const s = statSync(p);
    if (s.isDirectory()) yield* walk(p);
    else if (/\.(js|mjs|cjs|json|html|vars)$/.test(name) || name === ".dev.vars") yield p;
  }
}

if (!existsSync("dist")) {
  problems.push("dist/ not found - run `npm run build:vinext` first.");
} else {
  for (const file of walk("dist")) {
    const text = readFileSync(file, "utf8");
    for (const m of text.matchAll(HOST_RE)) {
      if (m[1] !== ALLOWED_REF) {
        problems.push(`${file}: references Supabase project ${m[1]} (allowed: ${ALLOWED_REF})`);
        break;
      }
    }
  }
}

const envUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
if (envUrl && !envUrl.includes(ALLOWED_REF)) {
  problems.push(`NEXT_PUBLIC_SUPABASE_URL does not point at ${ALLOWED_REF}`);
}

if (problems.length) {
  console.error("\nDeploy blocked - wrong Supabase project:\n");
  for (const p of problems) console.error(`  - ${p}`);
  console.error("\nFix the env / Worker secrets, rebuild, then deploy again.\n");
  process.exit(1);
}
console.log(`Supabase target OK (${ALLOWED_REF}).`);
