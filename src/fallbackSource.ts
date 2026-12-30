import { NormalizedOutage } from "./types";
import { logger } from "./logger";

/**
 * Alternative schedule source: the community-maintained outage-data-ua JSON
 * (per-group hourly schedule), used when the official DTEK page has no schedule.
 */

export interface FallbackSchedule {
  outages: NormalizedOutage[];
  queue: string;
  updateDate?: string;
  notice?: string;
}

interface FallbackPayload {
  lastUpdated?: string;
  lastUpdateStatus?: { ok?: boolean };
  attention?: { text?: string } | null;
  fact?: {
    data?: Record<string, Record<string, Record<string, string>>>;
  };
}

// Hour states that mean a definite outage; "maybe"/"mfirst"/"msecond" are only possible ones
const STATE_TO_CLASS: Record<string, string> = {
  no: "cell-scheduled",
  first: "cell-first-half",
  second: "cell-second-half",
};

const pad = (n: number): string => n.toString().padStart(2, "0");

function kyivParts(date: Date, timezone: string): Record<string, string> {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  return Object.fromEntries(parts.map((p) => [p.type, p.value]));
}

/** "30.12.26" — the same format the official page parser produces */
function shortDate(date: Date, timezone: string): string {
  const p = kyivParts(date, timezone);
  return `${p.day}.${p.month}.${(p.year ?? "").slice(-2)}`;
}

/** Sortable "20261230" */
function dayKey(date: Date, timezone: string): string {
  const p = kyivParts(date, timezone);
  return `${p.year}${p.month}${p.day}`;
}

/** Extracts group numbers ("3.2") from "Черга 3.2", "Черги 3.2, 1.1", "GPV1.1", "1.1" */
export function extractGroups(queue: string | undefined): string[] {
  return queue?.match(/\d+\.\d+/g) ?? [];
}

/**
 * Converts the fallback JSON into the same outage records the official parser yields.
 * Returns null when the JSON has nothing usable for today or later.
 */
export function convertFallback(
  payload: FallbackPayload,
  groups: string[],
  timezone: string,
  now: Date = new Date()
): FallbackSchedule | null {
  if (payload.lastUpdateStatus?.ok === false) {
    logger.warn("Fallback source reports a failed last update, ignoring it");
    return null;
  }

  const days = payload.fact?.data ?? {};
  const today = dayKey(now, timezone);
  const multiLine = groups.length > 1;
  const outages: NormalizedOutage[] = [];
  let hasToday = false;
  let groupFound = false;

  for (const [timestamp, byGroup] of Object.entries(days)) {
    const day = new Date(Number(timestamp) * 1000);
    if (Number.isNaN(day.getTime()) || dayKey(day, timezone) < today) {
      continue;
    }
    if (dayKey(day, timezone) === today) {
      hasToday = true;
    }

    for (const group of groups) {
      const hours = byGroup[`GPV${group}`];
      if (!hours) {
        continue;
      }
      groupFound = true;

      for (let hour = 1; hour <= 24; hour++) {
        const className = STATE_TO_CLASS[hours[String(hour)] ?? ""];
        if (!className) {
          continue;
        }
        const outage: NormalizedOutage = {
          className,
          timeSlot: `${pad(hour - 1)}-${pad(hour)}`,
          date: shortDate(day, timezone),
        };
        if (multiLine) {
          outage.line = `Черга ${group}`;
        }
        outages.push(outage);
      }
    }
  }

  // A file without today's day is stale; without our group it is useless
  if (!hasToday || !groupFound) {
    logger.warn(
      `Fallback source has no usable data (today present: ${hasToday}, group present: ${groupFound})`
    );
    return null;
  }

  const result: FallbackSchedule = {
    outages,
    queue: multiLine ? `Черги ${groups.join(", ")}` : `Черга ${groups[0]}`,
  };

  const updated = payload.lastUpdated ? new Date(payload.lastUpdated) : null;
  if (updated && !Number.isNaN(updated.getTime())) {
    const p = kyivParts(updated, timezone);
    result.updateDate = `${p.day}.${p.month}.${p.year} ${p.hour}:${p.minute}`;
  }

  const notice = payload.attention?.text?.trim();
  if (notice) {
    result.notice = notice;
  }

  return result;
}

/**
 * Downloads and converts the fallback schedule. Never throws: returns null on any problem.
 */
export async function fetchFallbackSchedule(
  url: string,
  groups: string[],
  timezone: string,
  timeoutMs: number
): Promise<FallbackSchedule | null> {
  if (!url || groups.length === 0) {
    logger.warn("Fallback source skipped: no URL or no known group (set FALLBACK_GROUP)");
    return null;
  }

  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) {
      logger.warn(`Fallback source responded with HTTP ${response.status}`);
      return null;
    }
    const payload = (await response.json()) as FallbackPayload;
    return convertFallback(payload, groups, timezone);
  } catch (error) {
    logger.warn(`Fallback source request failed: ${(error as Error).message}`);
    return null;
  }
}
