import cron from "node-cron";
import path from "path";
import { config } from "./config";
import { DtekClient } from "./dtekClient";
import { ScheduleParser } from "./scheduleParser";
import { StorageService } from "./storageService";
import { DataReader } from "./dataReader";
import { TelegramService } from "./telegramService";
import { logger } from "./logger";
import { getSystemSnapshot } from "./diagnostics";
import { PersistedSchedules, ProcessedSchedule } from "./types";
import { extractGroups, fetchFallbackSchedule } from "./fallbackSource";
import fs from "fs-extra";
import packageJson from "../package.json";

const client = new DtekClient();
const parser = new ScheduleParser();
const storage = new StorageService(config.storagePath);
const dataReader = new DataReader(config.storagePath);

// Path for readed.json (last sent data)
const readedPath = path.resolve(path.dirname(config.storagePath), "readed.json");

let telegramService: TelegramService | null = null;
if (config.telegram) {
  try {
    telegramService = new TelegramService(
      config.telegram.botToken,
      config.telegram.chatId
    );
    logger.info("Telegram service enabled");
  } catch (error) {
    logger.warn(`Failed to initialize Telegram service: ${(error as Error).message}`);
  }
}

async function fetchParseSave(): Promise<void> {
  logger.info("Starting fetch → parse → save cycle");
  logger.info(`System state (cycle start): ${JSON.stringify(getSystemSnapshot())}`);

  try {
    const dataToSave = await withFallback(await fetchOfficial());
    if (!dataToSave) {
      logger.warn("No schedule from the official site or the alternative source, keeping previous data");
      return;
    }

    await storage.save(dataToSave);

    logger.info(`Cycle complete: ${dataToSave.outages.length} outages stored`);

    // Process and compare with last sent data
    await dataReader.load();
    const processed = dataReader.getProcessedSchedule();
    
    if (!processed) {
      logger.warn("No processed schedule available, skipping comparison");
      return;
    }

    // Load last sent data from readed.json
    const lastProcessed = await loadProcessedFromReaded();

    // Compare data
    const isDifferent = !lastProcessed || !areSchedulesEqual(processed, lastProcessed);

    if (isDifferent) {
      logger.info("Schedule data has changed, sending to Telegram");
      
      // Send to Telegram if configured
      if (telegramService) {
        try {
          await telegramService.sendSchedule(processed);
        } catch (error) {
          logger.error(
            `Failed to send schedule to Telegram: ${(error as Error).message}`,
            error
          );
        }
      } else {
        logger.warn("Telegram service not configured, skipping notification");
      }

      // Save as last sent data
      await saveProcessedToReaded(processed);
      logger.info("Saved processed schedule to readed.json");
    } else {
      logger.info("Schedule data unchanged, skipping Telegram notification");
    }
  } catch (error) {
    logger.error(
      `Failed to complete cycle for ${config.address.city}: ${
        (error as Error).message
      }`,
      error
    );
  }
}

/**
 * Fetches and parses the official DTEK page. Returns null when it fails.
 */
async function fetchOfficial(): Promise<PersistedSchedules | null> {
  try {
    // Close the browser after every fetch: keeping Chromium alive between cron runs
    // leaks processes on the weak server until fork() fails
    const rawPayload = await client.fetchRawSchedule(config.address).finally(() =>
      client.close().catch((e) => logger.warn(`Failed to close browser: ${(e as Error).message}`))
    );
    const parsed = parser.parse(rawPayload, config.address);

    // Validate parsed data
    const outages = parsed.outages;
    if (!outages || !Array.isArray(outages)) {
      logger.error("Parsed outages is not an array or is undefined");
      logger.debug(`Parsed result: ${JSON.stringify({ 
        hasUpdateDate: !!parsed.updateDate,
        hasQueue: !!parsed.queue
      })}`);
      throw new Error("Failed to parse outages from HTML - no valid data found");
    }

    if (outages.length === 0) {
      logger.warn("No outages found in parsed data - this might be normal if there are no scheduled outages");
    }

    const dataToSave: PersistedSchedules = {
      address: {
        city: config.address.city,
        street: config.address.street || "",
        building: config.address.building || "",
      },
      outages: outages,
    };
    
    if (parsed.updateDate) {
      dataToSave.updateDate = parsed.updateDate;
    }
    
    if (parsed.queue) {
      dataToSave.address.queue = parsed.queue;
    }

    if (parsed.currentOutage) {
      dataToSave.currentOutage = parsed.currentOutage;
    }

    return dataToSave;
  } catch (error) {
    logger.error(
      `Failed to get the schedule from the official site for ${config.address.city}: ${
        (error as Error).message
      }`,
      error
    );
    logger.warn(`System state (official fetch failed, browser closed): ${JSON.stringify(getSystemSnapshot())}`);
    return null;
  }
}

/**
 * When the official site failed or shows no outages, takes the schedule from the alternative source.
 * Falls back to the official result (possibly null) when the alternative source has nothing usable.
 */
async function withFallback(official: PersistedSchedules | null): Promise<PersistedSchedules | null> {
  if (official && official.outages.length > 0) {
    return official;
  }
  if (!config.fallbackUrl) {
    return official;
  }

  // The group is known only from the official page, so reuse the last one it gave us
  const queue =
    config.fallbackGroup ?? official?.address.queue ?? (await storage.load())?.address.queue;
  logger.info(`Official site has no schedule, trying the alternative source for "${queue ?? "unknown group"}"`);

  const fallback = await fetchFallbackSchedule(
    config.fallbackUrl,
    extractGroups(queue),
    config.timezone,
    config.requestTimeoutMs
  );
  if (!fallback || fallback.outages.length === 0) {
    return official;
  }

  logger.info(`Alternative source returned ${fallback.outages.length} outages`);

  const result: PersistedSchedules = {
    address: {
      city: config.address.city,
      street: config.address.street || "",
      building: config.address.building || "",
      queue: fallback.queue,
    },
    outages: fallback.outages,
    source: "fallback",
  };
  if (fallback.updateDate) {
    result.updateDate = fallback.updateDate;
  }
  if (fallback.notice) {
    result.notice = fallback.notice;
  }
  if (official?.currentOutage) {
    result.currentOutage = official.currentOutage;
  }
  return result;
}

// The startup run and cron ticks share one browser: an overlapping cycle would close it mid-fetch
let cycleRunning = false;

async function runCycle(): Promise<void> {
  if (cycleRunning) {
    logger.warn("Previous cycle still running, skipping this tick");
    return;
  }
  cycleRunning = true;
  try {
    await fetchParseSave();
  } finally {
    cycleRunning = false;
  }
}

/**
 * Load ProcessedSchedule from readed.json
 */
async function loadProcessedFromReaded(): Promise<ProcessedSchedule | null> {
  try {
    if (!(await fs.pathExists(readedPath))) {
      return null;
    }
    return await fs.readJSON(readedPath);
  } catch (error) {
    logger.warn(
      `Failed to read readed.json: ${(error as Error).message}`
    );
    return null;
  }
}

/**
 * Save ProcessedSchedule to readed.json
 */
async function saveProcessedToReaded(processed: ProcessedSchedule): Promise<void> {
  // Clear and save
  await fs.ensureDir(path.dirname(readedPath));
  await fs.writeJSON(readedPath, processed, { spaces: 2 });
}

/**
 * Compare two ProcessedSchedule objects for equality
 */
function areSchedulesEqual(a: ProcessedSchedule, b: ProcessedSchedule): boolean {
  // Compare updateDate
  // if (a.updateDate !== b.updateDate) {
  //   return false;
  // }

  // Compare address
  if (
    a.address.city !== b.address.city ||
    a.address.street !== b.address.street ||
    a.address.building !== b.address.building ||
    a.address.queue !== b.address.queue
  ) {
    return false;
  }

  // An emergency outage starting, ending or getting a new restoration time is worth a notification
  const outageA = a.currentOutage;
  const outageB = b.currentOutage;
  if (
    !!outageA !== !!outageB ||
    outageA?.text !== outageB?.text
  ) {
    return false;
  }

  // The alternative source raising or dropping its warning changes how far the schedule can be trusted
  if (a.notice !== b.notice) {
    return false;
  }

  // Compare periods
  if (a.periods.length !== b.periods.length) {
    return false;
  }

  for (let i = 0; i < a.periods.length; i++) {
    const periodA = a.periods[i];
    const periodB = b.periods[i];
    
    if (!periodA || !periodB) {
      return false;
    }

    if (
      periodA.startTime !== periodB.startTime ||
      periodA.endTime !== periodB.endTime ||
      periodA.date !== periodB.date ||
      periodA.line !== periodB.line
    ) {
      return false;
    }
  }

  return true;
}

function bootstrap(): void {
  logger.info(`Starting DTEK Scraper v${packageJson.version}`);
  
  const schedule = cron.schedule(
    config.cronPattern,
    () => void runCycle(),
    {
      timezone: config.timezone,
    }
  );

  logger.info(`Scheduler ready with pattern "${config.cronPattern}"`);
  logger.info(`Results will be stored at ${config.storagePath}`);

  void runCycle();

  process.on("SIGINT", async () => {
    logger.info("Received SIGINT. Shutting down scheduler...");
    schedule.stop();
    await client.close();
    process.exit(0);
  });

  process.on("SIGTERM", async () => {
    logger.info("Received SIGTERM. Shutting down scheduler...");
    schedule.stop();
    await client.close();
    process.exit(0);
  });
}

bootstrap();

