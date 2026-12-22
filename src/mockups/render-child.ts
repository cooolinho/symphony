/**
 * Child process of the mockup renderer (`render.ts`): renders one HTML mockup to a PNG with headless Chromium.
 *
 *   node src/mockups/render-child.ts --root <abs dir> --html <path below root> --out <abs.png> --timeout <ms>
 *
 * Prints one JSON line: `{ok: true, width, height, bytes, source}` (exit 0) or `{ok: false, reason, message}` (exit 1).
 * The page loads from the virtual origin `http://mockup.invalid`; every request goes through `resolveMockupRequest`,
 * anything else is aborted, and Chromium resolves no host name and reaches no proxy. The parent starts this process with
 * an empty environment (see `rendererEnvironment`).
 */
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import { parseArgs } from "node:util";
import {
  MAX_IMAGE_BYTES,
  MAX_PAGE_HEIGHT,
  MOCKUP_ORIGIN,
  MOCKUP_WIDTH,
  resolveMockupRequest,
  SOURCE_VERSION,
  VIEWPORT_HEIGHT,
} from "./serve.ts";

type Outcome =
  | { ok: true; width: number; height: number; bytes: number; source: string }
  | { ok: false; reason: string; message: string };

let finished = false;
function finish(outcome: Outcome): never {
  if (!finished) {
    finished = true;
    process.stdout.write(`${JSON.stringify(outcome)}\n`);
  }
  process.exit(outcome.ok ? 0 : 1);
}

const fail = (reason: string, message: string): never =>
  finish({ ok: false, reason, message });

function cli(): { root: string; html: string; out: string; timeout: number } {
  try {
    const { values } = parseArgs({
      options: {
        root: { type: "string" },
        html: { type: "string" },
        out: { type: "string" },
        timeout: { type: "string" },
      },
    });
    const timeout = Number(values.timeout ?? "20000");
    if (
      values.root === undefined ||
      values.html === undefined ||
      values.out === undefined ||
      !Number.isSafeInteger(timeout) ||
      timeout <= 0
    ) {
      throw new Error("expected --root, --html, --out and --timeout");
    }
    return { root: values.root, html: values.html, out: values.out, timeout };
  } catch (error) {
    return fail(
      "error",
      error instanceof Error ? error.message : String(error),
    );
  }
}
const args = cli();

setTimeout(
  () => fail("timeout", `the mockup did not render within ${args.timeout} ms`),
  args.timeout,
).unref();

// A specifier that is no literal: the type check does not need Playwright, which only the image with a browser has.
const playwrightModule = ["play", "wright"].join("");
let chromium: any;
try {
  ({ chromium } = await import(playwrightModule));
} catch {
  fail(
    "no_browser",
    "Playwright is not installed (image built with WITH_BROWSER=false?)",
  );
}

/** Every file handed to the page, by path below the root: the source hash covers exactly these. */
const served = new Map<string, Buffer>();

let browser: any;
try {
  browser = await chromium.launch({
    args: [
      "--host-resolver-rules=MAP * ~NOTFOUND",
      "--proxy-server=http://127.0.0.1:9",
      "--proxy-bypass-list=<-loopback>",
      "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
      "--webrtc-ip-handling-policy=disable_non_proxied_udp",
      "--disable-background-networking",
      "--no-pings",
    ],
  });
} catch (error) {
  fail(
    "no_browser",
    `Chromium does not start: ${error instanceof Error ? error.message : String(error)}`,
  );
}

try {
  const context = await browser.newContext({
    viewport: { width: MOCKUP_WIDTH, height: VIEWPORT_HEIGHT },
    deviceScaleFactor: 1,
    serviceWorkers: "block",
    acceptDownloads: false,
    timezoneId: "UTC",
    locale: "en-US",
  });
  await context.route("**/*", async (route: any) => {
    const request = route.request();
    const answer = resolveMockupRequest(
      args.root,
      request.method(),
      request.url(),
    );
    if (!answer.ok) {
      if (answer.kind === "foreign") await route.abort("blockedbyclient");
      else
        await route.fulfill({
          status: 404,
          contentType: "text/plain",
          body: "not served",
        });
      return;
    }
    try {
      const body = await fs.readFile(answer.file);
      served.set(answer.relative, body);
      await route.fulfill({
        status: 200,
        contentType: answer.contentType,
        body,
      });
    } catch {
      await route.fulfill({
        status: 404,
        contentType: "text/plain",
        body: "not served",
      });
    }
  });
  if (typeof context.routeWebSocket === "function") {
    await context.routeWebSocket(/.*/, (socket: any) => socket.close());
  }
  const page = await context.newPage();
  page.setDefaultTimeout(args.timeout);
  const url = `${MOCKUP_ORIGIN}/${args.html.split("/").map(encodeURIComponent).join("/")}`;
  const response = await page.goto(url, { waitUntil: "load" });
  if (response === null || !response.ok())
    fail(
      "error",
      `the mockup could not be loaded (${response?.status() ?? "no response"})`,
    );
  await page.evaluate(() =>
    (globalThis as any).document.fonts.ready.then(() => undefined),
  );
  const height = Number(
    await page.evaluate(
      () => (globalThis as any).document.documentElement.scrollHeight,
    ),
  );
  if (height > MAX_PAGE_HEIGHT)
    fail(
      "too_tall",
      `the page is ${height} px high; at most ${MAX_PAGE_HEIGHT} px are rendered`,
    );
  const png: Buffer = await page.screenshot({
    type: "png",
    fullPage: true,
    animations: "disabled",
    caret: "hide",
  });
  if (png.length > MAX_IMAGE_BYTES)
    fail(
      "too_large",
      `the image has ${png.length} bytes; at most ${MAX_IMAGE_BYTES} are committed`,
    );
  await fs.writeFile(args.out, png);
  const hash = createHash("sha256").update(`${SOURCE_VERSION}\n`);
  for (const name of [...served.keys()].sort()) {
    const body = served.get(name) as Buffer;
    hash.update(`${name}\0${body.length}\0`).update(body);
  }
  finish({
    ok: true,
    width: png.readUInt32BE(16),
    height: png.readUInt32BE(20),
    bytes: png.length,
    source: hash.digest("hex"),
  });
} catch (error) {
  fail(
    "error",
    error instanceof Error
      ? (error.message.split("\n")[0] ?? "render failed")
      : String(error),
  );
}
