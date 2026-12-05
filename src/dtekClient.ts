import puppeteer, { Browser, Page } from "puppeteer";
import { config } from "./config";
import { AddressQuery } from "./types";
import { logger } from "./logger";
import os from "os";
import path from "path";
import fs from "fs-extra";
import { getSystemSnapshot } from "./diagnostics";

const CITY_SELECTOR = "#city";
const STREET_SELECTOR = "#street";
const HOUSE_SELECTOR = "#house_num";
const TABLE_SELECTOR = "#tableRenderElem table";

export class DtekClient {
  private browser: Browser | null = null;
  private userDataDir: string | null = null;
  // Network activity of the current attempt, reported when the page does not behave
  private network = { requests: 0, failed: 0, httpErrors: 0, samples: [] as string[] };

  private watchNetwork(page: Page): void {
    this.network = { requests: 0, failed: 0, httpErrors: 0, samples: [] };
    const network = this.network;
    const sample = (text: string): void => {
      if (network.samples.length < 10) network.samples.push(text);
    };
    const shortUrl = (url: string): string => url.split("?")[0]?.slice(0, 120) ?? "";

    page.on("request", () => {
      network.requests++;
    });
    page.on("requestfailed", (request) => {
      network.failed++;
      sample(`${request.failure()?.errorText ?? "failed"} ${shortUrl(request.url())}`);
    });
    page.on("response", (response) => {
      if (response.status() >= 400) {
        network.httpErrors++;
        sample(`${response.status()} ${shortUrl(response.url())}`);
      }
    });
  }

  /** Logs what is actually on the page. Never throws, so it cannot hide the original error. */
  private async logPageState(page: Page, reason: string, selector?: string): Promise<void> {
    try {
      const state = await page.evaluate((sel) => {
        const isVisible = (el: Element): boolean => el.getClientRects().length > 0;
        const describe = (el: Element | null): string | null =>
          el ? `${el.tagName}#${el.id}.${String(el.className).slice(0, 60)}` : null;

        let field: Record<string, unknown> | null = null;
        if (sel) {
          const el = document.querySelector(sel) as HTMLInputElement | null;
          const rect = el?.getBoundingClientRect();
          field = {
            exists: !!el,
            disabled: el?.disabled ?? null,
            value: el?.value ?? null,
            // Differs from the field itself when something (e.g. a popup) covers it
            elementOnTop: rect
              ? describe(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2))
              : null,
          };
        }

        return {
          url: window.location.href,
          title: document.title,
          readyState: document.readyState,
          hasForm: !!document.querySelector("#discon_form"),
          hasAnyForm: !!document.querySelector("form"),
          htmlLength: document.documentElement.innerHTML.length,
          iframes: Array.from(document.querySelectorAll("iframe")).map((f) => f.src.slice(0, 100)),
          city: (document.querySelector("#city") as HTMLInputElement | null)?.value ?? null,
          visibleDialogs: Array.from(
            document.querySelectorAll('[class*="modal"],[class*="popup"],[role="dialog"],[aria-modal="true"]')
          )
            .filter(isVisible)
            .slice(0, 5)
            .map(describe),
          field,
          text: (document.body?.innerText ?? "").replace(/\s+/g, " ").slice(0, 300),
        };
      }, selector ?? null);
      logger.warn(`Page state (${reason}): ${JSON.stringify({ ...state, network: this.network })}`);
    } catch (error) {
      logger.warn(`Could not read page state (${reason}): ${(error as Error).message}`);
    }
  }

  private async getBrowser(): Promise<Browser> {
    // Check if browser exists and is connected
    if (this.browser) {
      try {
        if (this.browser.isConnected()) {
          // Verify browser is actually working by checking pages
          const pages = await this.browser.pages();
          return this.browser;
        } else {
          logger.debug("Browser exists but is not connected, closing...");
          try {
            await this.browser.close();
          } catch (_) {
            // Ignore errors when closing disconnected browser
          }
          this.browser = null;
        }
      } catch (error) {
        logger.warn(`Error checking browser connection: ${(error as Error).message}`);
        this.browser = null;
      }
    }

    logger.info("Launching new Puppeteer browser instance");

    // Create temporary user data directory that we can clean up
    const userDataDir = path.join(os.tmpdir(), `puppeteer-${Date.now()}-${Math.random().toString(36).substring(7)}`);
    await fs.ensureDir(userDataDir);
    this.userDataDir = userDataDir;

    const browser = await puppeteer.launch({
      headless: true,
      userDataDir, // Use temporary directory that we can clean up
      args: [
        "--no-sandbox",
        "--disable-setuid-sandbox",
        "--disable-dev-shm-usage",
        "--disable-gpu",
        "--disable-software-rasterizer",
        "--disable-extensions",
        "--disable-background-timer-throttling",
        "--disable-backgrounding-occluded-windows",
        "--disable-renderer-backgrounding",
        // Disable features that create disk cache
        "--disable-background-networking",
        "--disable-sync",
        "--disable-default-apps",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-background-downloads",
        "--disable-add-to-shelf",
        "--disable-breakpad",
        "--disable-component-update",
        "--disable-domain-reliability",
        "--disable-features=TranslateUI",
        "--disable-ipc-flooding-protection",
        "--disable-notifications",
        "--disable-offer-store-unmasked-wallet-cards",
        "--disable-offer-upload-credit-cards",
        "--disable-print-preview",
        "--disable-prompt-on-repost",
        "--disable-speech-api",
        "--hide-scrollbars",
        "--metrics-recording-only",
        "--mute-audio",
        "--no-crash-upload",
        "--no-pings",
        "--no-zygote",
        "--use-fake-ui-for-media-stream",
        "--use-fake-device-for-media-stream",
        // Disable all caching
        "--disable-application-cache",
        "--disable-cache",
        "--disable-offline-load-stale-cache",
        "--disk-cache-size=0",
        "--media-cache-size=0",
        // Memory optimizations
        "--memory-pressure-off",
        "--max_old_space_size=512",
      ],
      //slowMo: 100,
    });

    browser.on("disconnected", async () => {
      logger.warn("Puppeteer browser disconnected, resetting instance");
      const dirToClean = this.userDataDir;
      const proc = browser.process();
      if (proc && proc.exitCode === null && !proc.killed) {
        proc.kill("SIGKILL");
      }
      this.browser = null;
      this.userDataDir = null;
      // Clean up user data directory
      if (dirToClean) {
        await this.cleanupUserDataDir(dirToClean);
      }
    });

    browser.on("targetdestroyed", () => {
      logger.debug("Browser target destroyed");
    });

    // Small delay to ensure browser is fully initialized
    await new Promise((resolve) => setTimeout(resolve, 500));

    this.browser = browser;
    return browser;
  }

  async fetchRawSchedule(
    address: AddressQuery
  ): Promise<string | Record<string, unknown>> {
    logger.info(
      `Opening browser to fetch schedule for ${address.city}${address.street ? `, ${address.street}` : ""}${address.building ? `, ${address.building}` : ""}`
    );

    let lastError: Error | null = null;
    const maxRetries = config.maxRetries;

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        if (attempt > 1) {
          logger.info(`Retry attempt ${attempt}/${maxRetries} after connection error`);
          await new Promise((resolve) => setTimeout(resolve, config.retryDelayMs));
        }

        // Ensure browser is connected
        const browser = await this.getBrowser();
        
        // Verify browser is still connected before creating page
        if (!browser.isConnected()) {
          logger.warn("Browser disconnected, recreating...");
          await this.close();
          continue;
        }

        // Verify browser is still connected after getting it
        if (!browser.isConnected()) {
          logger.warn("Browser disconnected after getBrowser(), recreating...");
          await this.close();
          continue;
        }

        let page: Page;
        try {
          page = await browser.newPage();
        } catch (error) {
          const err = error as Error;
          logger.warn(`Failed to create new page: ${err.message}`);
          if (err.message.includes("Target closed") || err.message.includes("Connection")) {
            await this.close();
            continue;
          }
          throw err;
        }

        // Verify page is not closed
        if (page.isClosed()) {
          logger.warn("Page was closed immediately after creation, retrying...");
          await this.close();
          continue;
        }

        await page.setUserAgent(config.userAgent);
        await page.setViewport({ width: 900, height: 900 });
        this.watchNetwork(page);

        // Small delay to ensure page is ready
        await new Promise((resolve) => setTimeout(resolve, 500));

        try {
          // Verify browser and page are still valid before navigation
          if (!browser.isConnected()) {
            throw new Error("Browser disconnected before navigation");
          }
          if (page.isClosed()) {
            throw new Error("Page closed before navigation");
          }

          logger.debug(`Navigating to ${config.baseUrl}`);
          const navigationStart = Date.now();
          const response = await page.goto(config.baseUrl, {
            waitUntil: "networkidle2",
            timeout: config.requestTimeoutMs,
          });
          logger.info(`Page loaded: status=${response?.status() ?? "none"} in ${Date.now() - navigationStart}ms`);

          // Verify page is still open after navigation
          if (page.isClosed()) {
            throw new Error("Page was closed during navigation");
          }

          await page.waitForSelector("body", { timeout: 5000 });

          // Verify page is still open
          if (page.isClosed()) {
            throw new Error("Page was closed after waiting for body");
          }

          // Wait for JavaScript to load and execute
          logger.debug("Waiting for JavaScript to load...");
          try {
            await page.waitForFunction(
              () => {
                // Check if jQuery is loaded (site uses jQuery)
                return typeof (window as any).jQuery !== "undefined" || 
                       typeof (window as any).$ !== "undefined" ||
                       document.readyState === "complete";
              },
              { timeout: 5000 }
            );
            logger.debug("jQuery/scripts loaded");
          } catch (error) {
            logger.warn("jQuery not detected, but continuing...");
          }

          // Verify page is still open
          if (page.isClosed()) {
            throw new Error("Page was closed after waiting for JavaScript");
          }

          // Wait for popup modal to appear and close it
          logger.debug("Waiting for popup modal...");
          try {
            // Wait up to 10 seconds for the modal to appear
            await page.waitForSelector(
              "button.modal_close.m-attention_close, [data-micromodal-close], .modal_close",
              { timeout: 5000, visible: true }
            );
            
            logger.debug("Popup modal detected, waiting 1 seconds before closing...");
            await new Promise((resolve) => setTimeout(resolve, 1000));
            
            // Try to close the modal
            const closed = await page.evaluate(() => {
              // Try multiple selectors for the close button
              const selectors = [
                "button.modal_close.m-attention_close",
                "[data-micromodal-close]",
                ".modal_close",
                "button[aria-label*='Close']",
              ];
              
              for (const sel of selectors) {
                const button = document.querySelector(sel) as HTMLElement | null;
                if (button && button.offsetParent !== null) {
                  // Button is visible
                  button.click();
                  return true;
                }
              }
              return false;
            });
            
            if (closed) {
              logger.debug("Popup modal closed successfully");
            } else {
              logger.warn("Could not find or click close button, but continuing...");
            }
            
            // Wait a bit for modal to disappear
            await new Promise((resolve) => setTimeout(resolve, 1000));
          } catch (error) {
            logger.debug(`No popup modal appeared or already closed: ${(error as Error).message}`);
          }

          // Verify page is still open before form operations
          if (page.isClosed()) {
            throw new Error("Page was closed before form operations");
          }

          // Wait for form to be ready with retry logic
          logger.debug("Waiting for #discon_form to appear...");
          let formFound = false;
          const formWaitAttempts = 3;
          const formWaitTimeout = 10000; // 10 seconds per attempt
          
          for (let formAttempt = 1; formAttempt <= formWaitAttempts; formAttempt++) {
            try {
              // Check if form already exists
              const formExists = await page.evaluate(() => {
                return !!document.querySelector("#discon_form");
              });
              
              if (formExists) {
                formFound = true;
                logger.debug("Form #discon_form found");
                break;
              }
              
              if (formAttempt < formWaitAttempts) {
                logger.debug(`Form not found, attempt ${formAttempt}/${formWaitAttempts}, waiting...`);
                await new Promise((resolve) => setTimeout(resolve, 2000));
              }
              
              // Try waiting for selector
              await page.waitForSelector("#discon_form", { 
                timeout: formWaitTimeout,
                visible: false // Don't require visibility, just existence
              });
              formFound = true;
              logger.debug("Form #discon_form appeared after waiting");
              break;
            } catch (error) {
              const err = error as Error;
              if (formAttempt === formWaitAttempts) {
                // Last attempt failed
                logger.error(`Failed to find #discon_form after ${formWaitAttempts} attempts: ${err.message}`);
                
                await this.logPageState(page, "form not found");
                
                throw new Error(`Form #discon_form not found after ${formWaitAttempts} attempts: ${err.message}`);
              }
              logger.warn(`Form wait attempt ${formAttempt}/${formWaitAttempts} failed: ${err.message}, retrying...`);
            }
          }
          
          if (!formFound) {
            throw new Error("Form #discon_form not found after all attempts");
          }
          
          // Verify page is still open
          if (page.isClosed()) {
            throw new Error("Page was closed after waiting for form");
          }
          
          // Wait a bit more for autocomplete initialization
          await new Promise((resolve) => setTimeout(resolve, 2000));
          
          // Try to trigger autocomplete initialization manually
          await page.evaluate(() => {
            // Try to find and trigger autocomplete init if it exists
            const cityInput = document.querySelector("#city") as HTMLInputElement | null;
            if (cityInput) {
              // Trigger focus to initialize autocomplete
              cityInput.focus();
              cityInput.blur();
            }
          });

          await this.ensureInputReady(page, CITY_SELECTOR);
          if (address.city) {
            await this.fillAutocompleteInput(page, CITY_SELECTOR, address.city);
            // Wait for city selection to process and enable street field
            logger.debug("Waiting for street field to become enabled after city selection...");
            await new Promise((resolve) => setTimeout(resolve, 1000));
          } else {
            throw new Error("ADDRESS_CITY is required for the search form");
          }

          if (address.street) {
            await this.waitForFieldEnabled(page, STREET_SELECTOR);
            
            // Double-check that field is actually enabled and can receive input
            const isEnabled = await page.evaluate((sel) => {
              const el = document.querySelector(sel) as HTMLInputElement | null;
              return !!el && !el.disabled && !el.hasAttribute("disabled");
            }, STREET_SELECTOR);
            
            if (!isEnabled) {
              logger.warn("Street field is still disabled, trying to enable it manually...");
              await page.evaluate((sel) => {
                const el = document.querySelector(sel) as HTMLInputElement | null;
                if (el) {
                  el.removeAttribute("disabled");
                  el.disabled = false;
                  el.readOnly = false;
                }
              }, STREET_SELECTOR);
              await new Promise((resolve) => setTimeout(resolve, 300));
            }
            
            logger.debug("Filling street field...");
            await this.fillAutocompleteInput(page, STREET_SELECTOR, address.street);
          } else {
            logger.warn("ADDRESS_STREET is not provided; schedule may be incomplete");
          }

          if (address.building) {
            await this.waitForFieldEnabled(page, HOUSE_SELECTOR);
            await this.fillAutocompleteInput(
              page,
              HOUSE_SELECTOR,
              address.building
            );
          } else {
            logger.warn("ADDRESS_BUILDING is not provided; schedule may be inaccurate");
          }

          await this.waitForScheduleUpdate(page);

          // Queues per power line live only in JS state (e.g. ["GPV3.2","GPV1.1"]); expose them to the parser
          await page.evaluate(() => {
            // DisconSchedule is a top-level lexical binding, not a window property
            // @ts-ignore
            const schedule = typeof DisconSchedule !== "undefined" ? DisconSchedule : undefined;
            const disconFact = document.querySelector("#discon-fact");
            if (disconFact && schedule && Array.isArray(schedule.group)) {
              disconFact.setAttribute("data-groups", JSON.stringify(schedule.group));
            }
          });

          // Verify HTML contains the expected elements before returning
          const html = await page.content();
          const hasDisconFact = html.includes('id="discon-fact"');
          const hasFactTable = html.includes('discon-fact-table');
          
          if (!hasDisconFact) {
            logger.warn("Warning: HTML does not contain #discon-fact element");
          }
          if (!hasFactTable) {
            logger.warn("Warning: HTML does not contain .discon-fact-table elements");
          }
          
          logger.info(`Fetched HTML (${html.length} chars) with Puppeteer`);
          logger.debug(`HTML contains #discon-fact: ${hasDisconFact}, contains .discon-fact-table: ${hasFactTable}`);

          return html;
        } finally {
          // Always close the page, even on error
          try {
            if (page && !page.isClosed()) {
              await page.close().catch(() => {
                // Ignore errors when closing page
              });
            }
          } catch (closeError) {
            logger.debug(`Error closing page: ${(closeError as Error).message}`);
          }
        }
      } catch (error) {
        const err = error as Error;
        lastError = err;
        
        // Check if it's a connection error or timeout error that should be retried
        const isConnectionError = 
          err.message.includes("Connection closed") ||
          err.message.includes("ConnectionClosedError") ||
          err.message.includes("Target closed") ||
          err.message.includes("Session closed") ||
          err.message.includes("Protocol error") ||
          err.message.includes("Navigating frame was detached") ||
          err.message.includes("Frame was detached") ||
          err.message.includes("LifecycleWatcher disposed") ||
          err.name === "ConnectionClosedError";
        
        // Check if it's a timeout error (e.g., waiting for selector)
        const isTimeoutError = 
          err.name === "TimeoutError" ||
          err.message.includes("Waiting for selector") ||
          err.message.includes("waiting failed") ||
          err.message.includes("timeout") ||
          err.message.includes("Form #discon_form not found");

        if (isConnectionError || isTimeoutError) {
          const errorType = isConnectionError ? "Connection" : "Timeout";
          logger.warn(`${errorType} error on attempt ${attempt}/${maxRetries}: ${err.message}`);
          logger.warn(`System state (attempt ${attempt} failed): ${JSON.stringify(getSystemSnapshot())}`);
          
          // Close browser to force recreation on next attempt
          // This will also clean up userDataDir
          try {
            await this.close();
          } catch (closeError) {
            logger.debug(`Error closing browser: ${(closeError as Error).message}`);
          }
          
          // If this was the last attempt, throw the error
          if (attempt === maxRetries) {
            throw new Error(`Failed after ${maxRetries} attempts: ${err.message}`);
          }
          
          // Continue to retry
          continue;
        } else {
          // For non-retryable errors, throw immediately
          throw err;
        }
      }
    }

    // Should never reach here, but TypeScript needs it
    throw lastError || new Error("Failed to fetch schedule after all retries");
  }

  async close(): Promise<void> {
    if (this.browser) {
      const browser = this.browser;
      this.browser = null;
      const proc = browser.process();
      try {
        // Don't hang forever on a stuck browser
        await Promise.race([
          browser.close(),
          new Promise((_, reject) => setTimeout(() => reject(new Error("browser.close() timed out")), 10000)),
        ]);
      } catch (error) {
        logger.warn(`Graceful browser close failed: ${(error as Error).message}`);
      } finally {
        // Kill the Chromium process if it is still alive, so orphaned processes don't pile up
        if (proc && proc.exitCode === null && !proc.killed) {
          proc.kill("SIGKILL");
        }
      }
    }

    // Clean up user data directory
    if (this.userDataDir) {
      await this.cleanupUserDataDir(this.userDataDir);
      this.userDataDir = null;
    }
  }

  private async cleanupUserDataDir(userDataDir: string): Promise<void> {
    try {
      if (await fs.pathExists(userDataDir)) {
        await fs.remove(userDataDir);
        logger.debug(`Cleaned up user data directory: ${userDataDir}`);
      }
    } catch (error) {
      logger.warn(`Failed to clean up user data directory ${userDataDir}: ${(error as Error).message}`);
    }
  }

  private async ensureInputReady(page: Page, selector: string): Promise<void> {
    await page.waitForSelector(selector, { visible: true, timeout: 1000 });
  }

  private async waitForFieldEnabled(page: Page, selector: string): Promise<void> {
    logger.debug(`Waiting for ${selector} to become enabled...`);
    try {
      await page.waitForFunction(
        (sel) => {
          const el = document.querySelector(sel) as HTMLInputElement | null;
          return !!el && !el.disabled && !el.hasAttribute("disabled");
        },
        { timeout: config.requestTimeoutMs },
        selector
      );
      logger.debug(`${selector} is now enabled`);
    } catch (error) {
      logger.warn(`Field ${selector} did not become enabled: ${(error as Error).message}`);
      await this.logPageState(page, `field ${selector} not enabled`, selector);
      // Try to enable it manually if possible
      await page.evaluate((sel) => {
        const el = document.querySelector(sel) as HTMLInputElement | null;
        if (el) {
          el.removeAttribute("disabled");
          el.disabled = false;
        }
      }, selector);
    }
  }

  private async fillAutocompleteInput(
    page: Page,
    selector: string,
    value: string
  ): Promise<void> {
    await this.ensureInputReady(page, selector);

    // Check if field is enabled before trying to type
    const isEnabled = await page.evaluate((sel) => {
      const el = document.querySelector(sel) as HTMLInputElement | null;
      return !!el && !el.disabled && !el.hasAttribute("disabled");
    }, selector);
    
    if (!isEnabled) {
      logger.warn(`Field ${selector} is disabled, attempting to enable...`);
      await page.evaluate((sel) => {
        const el = document.querySelector(sel) as HTMLInputElement | null;
        if (el) {
          el.removeAttribute("disabled");
          el.disabled = false;
          el.readOnly = false;
        }
      }, selector);
      await new Promise((resolve) => setTimeout(resolve, 500));
    }

    // Clear and focus
    await page.focus(selector);
    await page.click(selector, { clickCount: 3 }); // Triple click to select all
    await page.keyboard.press("Backspace");
    
    // Verify field is focused and ready
    const isFocused = await page.evaluate((sel) => {
      const el = document.querySelector(sel) as HTMLInputElement | null;
      return document.activeElement === el;
    }, selector);
    
    if (!isFocused) {
      logger.debug(`Field ${selector} not focused, trying again...`);
      await page.focus(selector);
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    
    // Set value directly and trigger events for faster input
    await page.evaluate((sel, val) => {
      const input = document.querySelector(sel) as HTMLInputElement | null;
      if (input) {
        input.value = val;
        // Trigger all necessary events for autocomplete
        input.dispatchEvent(new Event("input", { bubbles: true }));
        input.dispatchEvent(new Event("keyup", { bubbles: true }));
        input.dispatchEvent(new Event("change", { bubbles: true }));
        
        // Try jQuery trigger if available
        const $ = (window as any).jQuery || (window as any).$;
        if ($) {
          try {
            $(input).trigger("input");
            $(input).trigger("keyup");
            $(input).trigger("change");
          } catch (e) {
            // Ignore jQuery errors
          }
        }
      }
    }, selector, value);
    
    // Small delay for autocomplete to process
    await new Promise((resolve) => setTimeout(resolve, 200));
    
    // Additional focus to ensure field is active
    await page.focus(selector);
    
    // Wait for autocomplete to trigger (reduced timeout)
    await new Promise((resolve) => setTimeout(resolve, 500));
    
    // Debug: log current input value
    const currentValue = await page.evaluate((sel) => {
      const input = document.querySelector(sel) as HTMLInputElement | null;
      return input?.value || "";
    }, selector);
    logger.debug(`Input ${selector} value after typing: "${currentValue}"`);
    
    // Try to wait for suggestions
    await this.waitForSuggestionList(page, selector);
    
    // Try clicking first suggestion
    const clicked = await this.clickFirstSuggestion(page, selector);

    if (!clicked) {
      logger.debug(
        `Fallback to keyboard selection for selector ${selector} and value ${value}`
      );
      // Wait a bit more
      await new Promise((resolve) => setTimeout(resolve, 300));
      // Try keyboard navigation
      await page.keyboard.press("ArrowDown");
      await new Promise((resolve) => setTimeout(resolve, 100));
      await page.keyboard.press("Enter");
    }

    // Wait for field to update (reduced timeout)
    await new Promise((resolve) => setTimeout(resolve, 500));
  }

  private getAutocompleteListId(selector: string): string {
    if (selector === CITY_SELECTOR || selector === "#city") {
      return "#cityautocomplete-list";
    } else if (selector === STREET_SELECTOR || selector === "#street") {
      return "#streetautocomplete-list";
    } else if (selector === HOUSE_SELECTOR || selector === "#house_num") {
      return "#house_numautocomplete-list";
    }
    // Fallback: try to construct from selector
    const id = selector.replace("#", "");
    return `#${id}autocomplete-list`;
  }

  private async waitForSuggestionList(page: Page, selector: string): Promise<void> {
    const listId = this.getAutocompleteListId(selector);
    logger.debug(`Waiting for autocomplete list ${listId} for input ${selector}`);
    
    try {
      await page.waitForSelector(listId, { 
        timeout: 8000,
        visible: true 
      });
      
      // Wait for items to appear inside the list
      await page.waitForFunction(
        (listSel) => {
          const list = document.querySelector(listSel) as HTMLElement | null;
          if (!list) {
            return false;
          }
          
          const items = list.querySelectorAll("div");
          if (items.length === 0) {
            return false;
          }
          
          // Check if list is visible
          const style = window.getComputedStyle(list);
          return style.display !== "none" && style.visibility !== "hidden" && items.length > 0;
        },
        { timeout: 1000 },
        listId
      );
      
      logger.debug(`Suggestion list ${listId} appeared`);
    } catch (error) {
      logger.warn(
        `Suggestions list ${listId} did not appear for selector ${selector}, will try keyboard fallback: ${(error as Error).message}`
      );
    }
  }

  private async clickFirstSuggestion(
    page: Page,
    selector: string
  ): Promise<boolean> {
    const listId = this.getAutocompleteListId(selector);
    logger.debug(`Trying to click first suggestion in ${listId}`);
    
    try {
      // Wait for the first item to be available and visible
      const firstItemSelector = `${listId} > div:first-child`;
      
      await page.waitForSelector(firstItemSelector, {
        timeout: 1000,
        visible: true
      });
      
      // Scroll the item into view first
      await page.evaluate((itemSel) => {
        const item = document.querySelector(itemSel) as HTMLElement | null;
        if (item) {
          item.scrollIntoView({ block: "nearest", behavior: "instant" });
        }
      }, firstItemSelector);
      
      await new Promise((resolve) => setTimeout(resolve, 200));
      
      // Use Puppeteer's click method for more reliable clicking
      await page.click(firstItemSelector);
      
      logger.debug(`Clicked first suggestion in ${listId} using Puppeteer click`);
      await new Promise((resolve) => setTimeout(resolve, 500));
      
      return true;
    } catch (error) {
      logger.debug(`Failed to click first suggestion in ${listId}: ${(error as Error).message}`);
      
      // Fallback: try to find and click using evaluate
      try {
        const found = await page.evaluate((listSel) => {
          const list = document.querySelector(listSel) as HTMLElement | null;
          if (!list) {
            return false;
          }

          const firstItem = list.querySelector("div:first-child") as HTMLElement | null;
          if (!firstItem) {
            return false;
          }

          firstItem.scrollIntoView({ block: "nearest", behavior: "instant" });
          firstItem.click();
          return true;
        }, listId);
        
        if (found) {
          logger.debug(`Clicked first suggestion using fallback method`);
          await new Promise((resolve) => setTimeout(resolve, 500));
          return true;
        }
      } catch (fallbackError) {
        logger.debug(`Fallback click also failed: ${(fallbackError as Error).message}`);
      }
      
      return false;
    }
  }

  private async waitForScheduleUpdate(page: Page): Promise<void> {
    logger.debug("Waiting for schedule table to update...");
    
    try {
      // Wait for #discon-fact element to appear (this is what the parser looks for)
      await page.waitForSelector("#discon-fact", { 
        timeout: config.requestTimeoutMs,
        visible: true 
      });
      
      logger.debug("#discon-fact element found");
      
      // Wait for at least one .discon-fact-table to be present
      await page.waitForFunction(
        () => {
          const disconFact = document.querySelector("#discon-fact");
          if (!disconFact) {
            return false;
          }
          
          const factTables = disconFact.querySelectorAll(".discon-fact-table");
          return factTables.length > 0;
        },
        { timeout: config.requestTimeoutMs }
      );
      
      logger.debug(".discon-fact-table found");
      
      // Wait a bit more for any dynamic content to fully load
      await new Promise((resolve) => setTimeout(resolve, 2000));
      
      // Verify that #discon-fact actually contains data
      const hasData = await page.evaluate(() => {
        const disconFact = document.querySelector("#discon-fact");
        if (!disconFact) {
          return false;
        }
        
        // Check if there are tables with content
        const factTables = disconFact.querySelectorAll(".discon-fact-table");
        if (factTables.length === 0) {
          return false;
        }
        
        // Check if at least one table has a tbody with rows
        for (let i = 0; i < factTables.length; i++) {
          const table = factTables[i]?.querySelector("table");
          if (table) {
            const rows = table.querySelectorAll("tbody tr");
            if (rows.length > 0) {
              return true;
            }
          }
        }
        
        return false;
      });
      
      if (!hasData) {
        logger.warn("Warning: #discon-fact found but no table data detected");
      } else {
        logger.debug("Schedule table data verified");
      }
      
      logger.debug("Schedule table updated and verified");
    } catch (error) {
      logger.error(`Failed to wait for schedule update: ${(error as Error).message}`);
      throw new Error(`Schedule table did not load: ${(error as Error).message}`);
    }
  }
}

