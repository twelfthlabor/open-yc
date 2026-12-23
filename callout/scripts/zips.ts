/** Makes web/public/zips.txt. Usage: node scripts/zips.ts <2025_Gaz_zcta_national.txt from census.gov> */
import { readFileSync, writeFileSync } from "node:fs";

const [head, ...rows] = readFileSync(process.argv[2], "utf8").trim().split(/\r?\n/).map((l) => l.split("|").map((c) => c.trim()));
const [zip, lat, lng] = ["GEOID", "INTPTLAT", "INTPTLONG"].map((n) => head.indexOf(n));
if (Math.min(zip, lat, lng) < 0) throw new Error("This isn't the Census ZCTA gazetteer file.");
writeFileSync(new URL("../web/public/zips.txt", import.meta.url), rows.map((r) => `${r[zip]} ${(+r[lat]).toFixed(3)} ${(+r[lng]).toFixed(3)}`).join("\n") + "\n");
console.log(`${rows.length} ZIP codes`);
