// Connects to the provider's browser over CDP. Deti runs this code from source through tsx, whose esbuild keeps function names by
// wrapping them in a `__name(...)` helper; functions handed to page.evaluate / locator.evaluateAll are serialised with that call
// inside, and the page has no such helper ("ReferenceError: __name is not defined"). Every page of the connected browser — those
// open now and those opened later — gets a no-op `__name` first.
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";

const SHIM = "globalThis.__name = globalThis.__name || function (fn) { return fn; };";

async function shimPage(page: Page): Promise<void> {
  await page.evaluate(SHIM).catch(() => undefined);
}

async function shimContext(context: BrowserContext): Promise<void> {
  await context.addInitScript({ content: SHIM }).catch(() => undefined);
  for (const page of context.pages()) await shimPage(page);
  context.on("page", (page) => void shimPage(page));
}

/** chromium.connectOverCDP, with the `__name` helper present in every page. */
export async function connectCdp(endpoint: string): Promise<Browser> {
  const browser = await chromium.connectOverCDP(endpoint);
  for (const context of browser.contexts()) await shimContext(context);
  return browser;
}
