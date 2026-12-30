import os from "os";
import path from "path";
import fs from "fs-extra";
import { DataReader } from "./dataReader";
import { extractGroups, fetchFallbackSchedule } from "./fallbackSource";

/**
 * Fetches the alternative source for a group and prints the merged outage periods.
 * Usage: npm run test:fallback -- 1.1
 */
const DEFAULT_URL =
  "https://raw.githubusercontent.com/uapowerguardkit/outage-data-ua/main/data/kyiv-region.json";

async function main(): Promise<void> {
  const groups = extractGroups(process.argv.slice(2).join(" ") || "1.1");
  const url = process.env.FALLBACK_URL?.trim() || DEFAULT_URL;
  const timezone = process.env.TZ?.trim() || "Europe/Kyiv";

  const fallback = await fetchFallbackSchedule(url, groups, timezone, 20000);
  if (!fallback) {
    console.log("Alternative source returned nothing usable");
    process.exitCode = 1;
    return;
  }

  // Run the result through the same merge the app uses
  const tmpPath = path.join(os.tmpdir(), `dtek-fallback-test-${process.pid}.json`);
  await fs.writeJSON(tmpPath, {
    address: { city: "", street: "", building: "", queue: fallback.queue },
    outages: fallback.outages,
  });
  const reader = new DataReader(tmpPath);
  await reader.load();
  const processed = reader.getProcessedSchedule();
  await fs.remove(tmpPath);

  console.log(`Queue:   ${fallback.queue}`);
  console.log(`Updated: ${fallback.updateDate ?? "-"}`);
  console.log(`Notice:  ${fallback.notice ?? "-"}`);
  for (const period of processed?.periods ?? []) {
    console.log(`${period.date} ${period.line ?? ""} ${period.startTime} - ${period.endTime}`);
  }
}

void main();
