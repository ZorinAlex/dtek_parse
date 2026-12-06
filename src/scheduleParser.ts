import * as cheerio from "cheerio";
import { createHash } from "crypto";
import { NormalizedOutage, RawSchedulePayload, AddressQuery, CurrentOutage } from "./types";
import { logger } from "./logger";
import { config } from "./config";

interface ParseResult {
  outages: NormalizedOutage[];
  updateDate?: string;
  queue?: string;
  currentOutage?: CurrentOutage;
  raw: RawSchedulePayload;
}

export class ScheduleParser {
  parse(
    payload: string | Record<string, unknown>,
    address: AddressQuery
  ): ParseResult {
    const fetchedAt = new Date().toISOString();
    const stringBody =
      typeof payload === "string" ? payload : JSON.stringify(payload);
    const outages =
      typeof payload === "string"
        ? this.fromHtml(payload, address)
        : this.fromJson(payload, address);

    if (outages.length === 0 && typeof payload === "string") {
      // Attempt a fallback by forcing html parsing even for JSON-like strings and vice versa
      try {
        const jsonCandidate = JSON.parse(payload);
        outages.push(...this.fromJson(jsonCandidate, address));
      } catch (error) {
        logger.debug(`Fallback JSON parse failed: ${(error as Error).message}`);
      }
    }

    // Extract update date and queue from HTML if available
    let updateDate: string | undefined;
    let queue: string | undefined;
    let currentOutage: CurrentOutage | undefined;
    if (typeof payload === "string") {
      updateDate = this.extractUpdateDate(payload);
      queue = this.extractQueue(payload);
      currentOutage = this.extractCurrentOutage(payload);
    }

    const result: ParseResult = {
      outages,
      raw: {
        source: config.baseUrl,
        fetchedAt,
        body: stringBody,
      },
    };
    
    if (updateDate) {
      result.updateDate = updateDate;
    }
    
    if (queue) {
      result.queue = queue;
    }

    if (currentOutage) {
      result.currentOutage = currentOutage;
    }
    
    return result;
  }

  private fromHtml(html: string, address: AddressQuery): NormalizedOutage[] {
    const $ = cheerio.load(html);
    const outages: NormalizedOutage[] = [];

    // Only parse tables from #discon-fact element
    const disconFact = $("#discon-fact");
    if (disconFact.length === 0) {
      logger.warn("No #discon-fact element found in HTML");
      logger.debug(`HTML length: ${html.length}, contains 'discon-fact': ${html.includes('discon-fact')}`);
      return outages;
    }

    // Get all fact tables
    const factTables = disconFact.find(".discon-fact-table");
    
    if (factTables.length === 0) {
      logger.warn("No .discon-fact-table found in #discon-fact");
      logger.debug(`#discon-fact HTML snippet: ${disconFact.html()?.substring(0, 200)}...`);
      return outages;
    }

    logger.info(`Found ${factTables.length} fact table(s) in #discon-fact`);
    
    // Queues per power line, injected by DtekClient from DisconSchedule.group (e.g. ["GPV3.2","GPV1.1"])
    let lineQueues: string[] = [];
    try {
      lineQueues = JSON.parse(disconFact.attr("data-groups") || "[]");
    } catch {
      lineQueues = [];
    }

    factTables.each((_, factTable) => {
      const $factTable = $(factTable);
      const relTimestamp = $factTable.attr("rel");
      
      // Extract date from .date[rel="..."] span[rel="date"]
      let tableDate: string | undefined;
      if (relTimestamp) {
        const dateElement = disconFact.find(`.date[rel="${relTimestamp}"] span[rel="date"]`);
        if (dateElement.length > 0) {
          tableDate = dateElement.text().trim();
          logger.debug(`Found date for table ${relTimestamp}: ${tableDate}`);
        }
      }

      // Houses connected to several power lines have one .grouptab per line
      const groupTabs = $factTable.find(".grouptab");
      if (groupTabs.length === 0) {
        outages.push(...this.parseFactTable($, $factTable, tableDate));
        return;
      }

      const multiLine = groupTabs.length > 1;
      groupTabs.each((tabIdx, groupTab) => {
        const $groupTab = $(groupTab);
        let line: string | undefined;
        if (multiLine) {
          const rel = $groupTab.attr("rel") ?? String(tabIdx);
          const label =
            $factTable.find(`.sgroup[rel="${rel}"]`).text().trim() || `Лінія ${tabIdx + 1}`;
          const queue = this.formatQueue(lineQueues[parseInt(rel, 10)]);
          line = queue ? `${label} (${queue})` : label;
        }
        outages.push(...this.parseFactTable($, $groupTab, tableDate, line));
      });
    });
    
    return outages;
  }

  private extractUpdateDate(html: string): string | undefined {
    const $ = cheerio.load(html);
    // Look for update date only in #discon-fact
    const disconFact = $("#discon-fact");
    if (disconFact.length === 0) {
      logger.debug("No #discon-fact element found for update date extraction");
      return undefined;
    }
    
    // Try multiple selectors to find the update date
    let updateSpan = disconFact.find("span.update");
    if (updateSpan.length === 0) {
      updateSpan = disconFact.find(".discon-fact-info-text span.update");
    }
    if (updateSpan.length === 0) {
      updateSpan = disconFact.find(".discon-fact-info .update");
    }
    
    if (updateSpan.length > 0) {
      // Multi-line houses repeat the update date in every line tab
      const dateText = updateSpan.first().text().trim();
      logger.debug(`Found update date: ${dateText}`);
      return dateText;
    }
    
    logger.debug("Update date span not found in #discon-fact");
    return undefined;
  }

  /**
   * Outage happening right now at the address (emergency or planned works).
   * The site shows it in #showCurOutage, marked "active", e.g.:
   * "За вашою адресою в даний момент відсутня електроенергія / Причина: <strong>Аварійні ремонтні роботи</strong> /
   *  Час початку – <strong>15:00 05.12.2026</strong> / Орієнтовний час відновлення електроенергії – <strong>до 23:00 05.12.2026</strong>"
   */
  extractCurrentOutage(html: string): CurrentOutage | undefined {
    const $ = cheerio.load(html);
    const block = $("#showCurOutage");
    if (block.length === 0 || !block.hasClass("active")) {
      return undefined;
    }

    // Lines are separated only by <br>, which .text() would glue together
    block.find("br").replaceWith(" ");
    const text = block
      .text()
      // The update stamp changes on every refresh; drop it so it does not trigger new notifications
      .replace(/Дата оновлення інформації.*$/s, "")
      .replace(/\s+/g, " ")
      .trim();
    if (!text) {
      return undefined;
    }

    // Without a confirmed outage the same block shows a generic hint
    // ("Якщо в даний момент у вас відсутнє світло, імовірно виникла аварійна ситуація...")
    if (!/відсутня електроенергія|Причина:/i.test(text)) {
      logger.debug(`#showCurOutage has no confirmed outage: ${text.slice(0, 100)}`);
      return undefined;
    }

    const pick = (pattern: RegExp): string | undefined =>
      text.match(pattern)?.[1]?.trim() || undefined;

    const outage: CurrentOutage = { text };
    const reason = pick(/Причина:\s*(.+?)(?=\s*Час початку|\s*Орієнтовний|$)/);
    const start = pick(/Час початку\s*[–-]\s*(.+?)(?=\s*Орієнтовний|$)/);
    const end = pick(/відновлення електроенергії\s*[–-]\s*(.+?)$/);
    // Only emergencies add information: stabilization outages are already in the schedule we send
    if (!/аварійн|екстрен/i.test(reason ?? text)) {
      logger.info(`Current outage is not an emergency, skipping: ${reason ?? text.slice(0, 100)}`);
      return undefined;
    }

    if (reason) outage.reason = reason;
    if (start) outage.start = start;
    if (end) outage.end = end;

    logger.info(`Current outage at address: ${JSON.stringify(outage)}`);
    return outage;
  }

  private extractQueue(html: string): string | undefined {
    const $ = cheerio.load(html);

    // Multi-line houses: list every line's queue (e.g. "Черги 3.2, 1.1")
    try {
      const groups: string[] = JSON.parse($("#discon-fact").attr("data-groups") || "[]");
      const queues = groups
        .map((group) => this.formatQueue(group)?.replace("Черга ", ""))
        .filter((queue): queue is string => !!queue);
      if (queues.length > 1) {
        return `Черги ${queues.join(", ")}`;
      }
    } catch {
      // Fall back to #group-name below
    }

    // Look for queue in #group-name
    const groupName = $("#group-name");
    if (groupName.length > 0) {
      const queueText = groupName.text().trim();
      if (queueText) {
        logger.debug(`Found queue: ${queueText}`);
        return queueText;
      }
    }
    
    logger.debug("Queue (#group-name) not found");
    return undefined;
  }

  private formatQueue(group?: string): string | undefined {
    const match = group?.match(/(\d+(?:\.\d+)?)/);
    return match ? `Черга ${match[1]}` : undefined;
  }

  /**
   * Parses schedule cells inside a container. Two layouts are served:
   * - desktop: time slots in <thead th>, one row of cells after a <td colspan="2">;
   * - mobile: vertical rows <td colspan="2">HH-HH</td><td class="cell-..."> split into two tables.
   */
  private parseFactTable(
    $: cheerio.CheerioAPI,
    container: cheerio.Cheerio<any>,
    tableDate?: string,
    line?: string
  ): NormalizedOutage[] {
    const slots: Array<{ timeSlot: string; cell: cheerio.Cheerio<any> }> = [];
    const toSlot = (text: string): string | undefined => {
      const match = text.trim().match(/(\d{2})\s*-\s*(\d{2})/);
      return match ? `${match[1]}-${match[2]}` : undefined;
    };

    container.find("table").each((_, table) => {
      const $table = $(table);
      const headers = $table
        .find("thead th")
        .map((__, th) => toSlot($(th).text()))
        .get()
        .filter(Boolean) as string[];

      $table.find("tbody tr").each((__, row) => {
        const tds = $(row).find("td");
        if (headers.length > 0) {
          // Desktop: skip the leading label cell(s), then cells map to headers
          const skipCount = parseInt(tds.first().attr("colspan") || "1", 10) > 1 ? 1 : 2;
          tds.slice(skipCount).each((colIdx, cell) => {
            const timeSlot = headers[colIdx];
            if (timeSlot) {
              slots.push({ timeSlot, cell: $(cell) });
            }
          });
        } else if (tds.length >= 2) {
          // Mobile: first cell holds the time slot, last cell holds the status
          const timeSlot = toSlot(tds.first().text());
          if (timeSlot) {
            slots.push({ timeSlot, cell: tds.last() });
          }
        }
      });
    });

    const outages: NormalizedOutage[] = [];
    for (const { timeSlot, cell } of slots) {
      const cellClasses = cell.attr("class") || "";
      const className = cellClasses.split(/\s+/).find((cls) => cls.startsWith("cell-")) || "";
      if (!className || className === "cell-non-scheduled") {
        continue;
      }

      const outage: NormalizedOutage = { className, timeSlot };
      if (tableDate) {
        outage.date = tableDate;
      }
      if (line) {
        outage.line = line;
      }
      outages.push(outage);
    }

    return outages;
  }

  private parseGenericTable(html: string, address: AddressQuery): NormalizedOutage[] {
    const $ = cheerio.load(html);
    const rows = $("table tr");
    const outages: NormalizedOutage[] = [];

    rows.each((_, row) => {
      const cells = $(row)
        .find("td")
        .map((__, td) => $(td).text().trim().replace(/\s+/g, " "))
        .get()
        .filter(Boolean);

      if (cells.length < 3) {
        return;
      }

      const [cityCell = "", streetOrDate = "", maybeBuilding = "", maybeTime = ""] =
        cells;
      const timeCandidate = maybeTime || streetOrDate || "";
      const { startTime, endTime } = this.extractTimes(timeCandidate);
      const streetValue = maybeBuilding
        ? streetOrDate
        : (address.street ?? "");
      const buildingValue = maybeBuilding || address.building || "";

      // This is a fallback method - return empty array since we only parse from #discon-fact
      // If needed, could extract className and timeSlot from cells, but not used currently
      // outages.push({
      //   className: "",
      //   timeSlot: "",
      // });
    });

    return outages;
  }

  private fromJson(
    json: Record<string, unknown>,
    address: AddressQuery
  ): NormalizedOutage[] {
    const outages: NormalizedOutage[] = [];

    const records = this.findArray(json);

    records.forEach((record) => {
      const city = this.pick(record, ["city", "City"]) ?? address.city;
      const street =
        this.pick(record, ["street", "Street", "address"]) ??
        address.street ??
        "";
      const building =
        this.pick(record, ["building", "Building", "house"]) ??
        address.building ??
        "";
      const startRaw =
        this.pick(record, ["start", "startTime", "from"]) ?? "Unknown";
      const endRaw =
        this.pick(record, ["end", "endTime", "to"]) ?? "Unknown";

      // This is a fallback method - return empty array since we only parse from #discon-fact
      // If needed, could extract className and timeSlot from record, but not used currently
      // outages.push({
      //   className: "",
      //   timeSlot: "",
      // });
    });

    return outages;
  }

  private extractTimes(raw: string): {
    startTime: string;
    endTime: string;
  } {
    const delimiters = ["-", "–", "—", "до"];
    const delimiter = delimiters.find((delim) => raw.includes(delim));

    if (!delimiter) {
      const normalized = this.normalizeDate(raw);
      return { startTime: normalized, endTime: normalized };
    }

    const [startRaw = raw, endRaw = raw] = raw
      .split(delimiter)
      .map((chunk) => chunk.trim());
    return {
      startTime: this.normalizeDate(startRaw),
      endTime: this.normalizeDate(endRaw),
    };
  }

  private normalizeDate(value: string): string {
    const date = new Date(value);
    if (Number.isNaN(date.valueOf())) {
      return value;
    }

    return date.toISOString();
  }

  private createId(seed: string): string {
    return createHash("sha1").update(seed).digest("hex");
  }

  private findArray(json: Record<string, unknown>): Record<string, unknown>[] {
    if (Array.isArray(json)) {
      return json as Record<string, unknown>[];
    }

    for (const value of Object.values(json)) {
      if (Array.isArray(value)) {
        return value as Record<string, unknown>[];
      }

      if (value && typeof value === "object") {
        const nested = this.findArray(value as Record<string, unknown>);
        if (nested.length > 0) {
          return nested;
        }
      }
    }

    return [];
  }

  private pick(
    record: Record<string, unknown>,
    keys: string[]
  ): string | undefined {
    for (const key of keys) {
      const value = record[key];
      if (typeof value === "string" && value.trim().length > 0) {
        return value.trim();
      }
    }
    return undefined;
  }
}

