import fs from "fs";
import { config } from "../src/config";
import { DtekClient } from "../src/dtekClient";
(async () => {
  const c = new DtekClient();
  try {
    const html = await c.fetchRawSchedule(config.address);
    fs.writeFileSync(process.argv[2]!, String(html));
    console.log("saved", String(html).length);
  } finally { await c.close(); }
})();
