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
    
    await storage.save(dataToSave);

    logger.info(`Cycle complete: ${outages.length} outages stored`);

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
    logger.warn(`System state (cycle failed, browser closed): ${JSON.stringify(getSystemSnapshot())}`);
  }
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

