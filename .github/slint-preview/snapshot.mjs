// Opens the built preview page in headless Chromium and saves a PNG of every rendered component,
// and the compiler's errors for those that don't, for the published page.
//
//   node snapshot.mjs <page.html> <snapshots.json>
import { createServer } from "node:http";
import { readFileSync, writeFileSync } from "node:fs";
import { chromium } from "playwright";

const [page, out] = process.argv.slice(2);
const html = readFileSync(page);
const server = createServer((_, res) => res.writeHead(200, { "content-type": "text/html" }).end(html));
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

const browser = await chromium.launch();
const tab = await browser.newPage({ viewport: { width: 1280, height: 900 } });
tab.on("console", (m) => console.log(`[page] ${m.text()}`));
tab.on("pageerror", (e) => console.log(`[page error] ${e}`));
await tab.goto(`http://127.0.0.1:${server.address().port}/`);
await tab.waitForFunction(() => window.__slintPreview?.done, null, { timeout: 120_000 });
await tab.waitForTimeout(1000);

const snapshots = {};
for (const canvas of await tab.locator("canvas[data-key]").all()) {
    const key = await canvas.getAttribute("data-key");
    snapshots[key] = `data:image/png;base64,${(await canvas.screenshot()).toString("base64")}`;
}
const errors = {};
for (const pre of await tab.locator("pre.error[data-key]").all()) {
    errors[await pre.getAttribute("data-key")] = await pre.textContent();
}
console.log(`${Object.keys(snapshots).length} snapshot(s); page status: ${await tab.locator("#status").textContent()}`);
writeFileSync(out, JSON.stringify({ snapshots, errors }));
await browser.close();
server.close();
