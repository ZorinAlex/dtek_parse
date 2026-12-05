import os from "os";
import path from "path";
import fs from "fs-extra";

/** Extracts the process name and state from the text of /proc/<pid>/stat. */
export function parseProcStat(stat: string): { name: string; state: string } | null {
  // The name is wrapped in parentheses and may itself contain spaces or parentheses
  const open = stat.indexOf("(");
  const close = stat.lastIndexOf(")");
  const state = stat.slice(close + 1).trim().charAt(0);
  if (open === -1 || close === -1 || !state) {
    return null;
  }
  return { name: stat.slice(open + 1, close), state };
}

function readCgroupNumber(file: string): number | null {
  try {
    const value = Number(fs.readFileSync(`/sys/fs/cgroup/${file}`, "utf8").trim());
    return Number.isFinite(value) ? value : null; // "max" means no limit
  } catch {
    return null;
  }
}

function toMb(bytes: number | null): number | null {
  return bytes === null ? null : Math.round(bytes / 1024 / 1024);
}

function countProcesses(): { total: number; zombies: number; chrome: number } | null {
  try {
    const counts = { total: 0, zombies: 0, chrome: 0 };
    for (const pid of fs.readdirSync("/proc").filter((entry) => /^\d+$/.test(entry))) {
      try {
        const parsed = parseProcStat(fs.readFileSync(`/proc/${pid}/stat`, "utf8"));
        if (!parsed) continue;
        counts.total++;
        if (parsed.state === "Z") counts.zombies++;
        if (parsed.name.toLowerCase().includes("chrom")) counts.chrome++;
      } catch {
        // The process exited while we were scanning
      }
    }
    return counts;
  } catch {
    return null; // No /proc outside Linux
  }
}

function tempProfiles(): { count: number; oldestMinutes: number | null } | null {
  try {
    const dir = os.tmpdir();
    const ages = fs
      .readdirSync(dir)
      .filter((entry) => entry.startsWith("puppeteer-"))
      .map((entry) => Date.now() - fs.statSync(path.join(dir, entry)).mtimeMs);
    return {
      count: ages.length,
      oldestMinutes: ages.length ? Math.round(Math.max(...ages) / 60000) : null,
    };
  } catch {
    return null;
  }
}

/** Point-in-time view of the container for the logs. Never throws. */
export function getSystemSnapshot(): Record<string, unknown> {
  try {
    const memory = process.memoryUsage();
    return {
      uptimeMin: Math.round(process.uptime() / 60),
      load1m: Number((os.loadavg()[0] ?? 0).toFixed(2)),
      cpus: os.cpus().length,
      hostFreeMb: toMb(os.freemem()),
      hostTotalMb: toMb(os.totalmem()),
      containerMemMb: toMb(readCgroupNumber("memory.current")),
      containerMemMaxMb: toMb(readCgroupNumber("memory.max")),
      nodeRssMb: toMb(memory.rss),
      pids: readCgroupNumber("pids.current"),
      pidsMax: readCgroupNumber("pids.max"),
      processes: countProcesses(),
      tempProfiles: tempProfiles(),
    };
  } catch (error) {
    return { error: (error as Error).message };
  }
}
