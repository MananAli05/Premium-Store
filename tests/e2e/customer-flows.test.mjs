// Customer flows that broke before. Needs the app running (npm run dev) and Microsoft Edge.
// Run: npm run test:e2e   (BASE_URL=https://... to test a deployed site)
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { chromium } from "playwright";

const BASE_URL = process.env.BASE_URL ?? "http://localhost:3000";
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const tinyPng = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");

let browser;

before(async () => {
  browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL ?? "msedge" });
});

after(async () => {
  await browser?.close();
});

async function newCustomer(options = {}) {
  const page = await (await browser.newContext({ viewport: { width: 420, height: 860 }, ...options })).newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(BASE_URL, { timeout: 60000 });
  await page.evaluate(() => [1, 2, 3, 4, 5].forEach(() => window.history.pushState(null, "")));
  await page.waitForSelector("text=Continue", { timeout: 60000 });
  await page.fill('input[placeholder="you@example.com"]', `test.e2e${Date.now() % 1000000}@gmail.com`);
  await page.click("form button:not([type=button])");
  await page.waitForSelector("text=Create your PIN", { timeout: 15000 });
  const pins = page.locator("input[inputmode=numeric]");
  await pins.nth(0).fill("123456");
  await pins.nth(1).fill("123456");
  await page.fill("input[placeholder='03001234567']", `03${String(Date.now()).slice(-9)}`);
  await page.click("form button:has-text('Create account')");
  await page.waitForSelector("button:has-text('Buy a Subscription')", { timeout: 30000 });
  await wait(1500);
  return { page, errors };
}

async function click(page, label) {
  await page.click(`button:has-text('${label}') >> nth=-1`);
  await wait(1200);
}

// Closed menu buttons still answer a tap with a pop-up, so they are tapped even though they look disabled.
async function tapClosed(page, label) {
  await page.click(`button:has-text('${label}') >> nth=-1`, { force: true });
  await wait(800);
}

async function plansShown(page) {
  return page.waitForSelector("button:has-text('1 Month')", { timeout: 8000 }).then(() => true, () => false);
}

async function createOrder(page) {
  await click(page, "Buy a Subscription");
  if (!(await plansShown(page))) return false; // Store is closed for new orders.
  await click(page, "1 Month");
  await click(page, "JazzCash");
  await page.click("button:has-text('I agree, create order'), button:has-text('Create order')");
  await page.waitForSelector("button:has-text('Upload payment screenshot')", { timeout: 15000 });
  return true;
}

test("the chat shows the privacy note and the day", async () => {
  const { page, errors } = await newCustomer();
  assert.ok(await page.isVisible("text=Private chat. Messages are deleted after 15 days."));
  assert.ok(await page.isVisible("text=Today"), "the day divider is shown");
  assert.deepEqual(errors, []);
});

test("a payment problem shows the steps and app issues stay open", async (t) => {
  const { page, errors } = await newCustomer();
  if (!(await createOrder(page))) return t.skip("the store is not taking orders right now");
  await click(page, "Problem?");
  assert.ok(await page.isVisible("text=Go to Customer Support and select Other issues."), "the steps are shown");
  assert.equal(await page.locator("textarea").count(), 0, "no report form");
  await click(page, "Got it");
  await click(page, "Cancel");
  await click(page, "Yes, cancel");
  if (await page.isVisible("button:has-text('Main menu')")) await click(page, "Main menu");
  await click(page, "Customer Support");
  await click(page, "Other issues");
  if (await page.isVisible("text=can't take new requests")) return t.skip("the store is not taking requests right now");
  assert.ok(await page.isVisible("textarea"), "an app issue can still be sent");
  assert.deepEqual(errors, []);
});

test("while an app issue is open both menu buttons are closed and explain why", async (t) => {
  const { page, errors } = await newCustomer();
  await click(page, "Customer Support");
  if (await page.isVisible("text=Admin not available")) return t.skip("the store is closed right now");
  await click(page, "Other issues");
  if (!(await page.isVisible("textarea"))) return t.skip("the store is not taking requests right now");
  await page.fill("textarea", "First app issue in the end-to-end test.");
  await (await page.$("input[type=file]")).setInputFiles({ name: "issue.png", mimeType: "image/png", buffer: tinyPng });
  await click(page, "Send to our team");
  await wait(2500);

  await click(page, "Main menu");
  assert.ok(await page.isVisible("text=Your request is with our team. The menu opens again once it is resolved."), "the menu says why it is closed");
  await tapClosed(page, "Customer Support");
  assert.ok(await page.isVisible("text=Request open"), "a tap explains in a pop-up");
  assert.equal(await page.locator("text=How can we help?").count(), 1, "support did not open again");
  await click(page, "Got it");
  await tapClosed(page, "Buy a Subscription");
  assert.ok(await page.isVisible("text=Request open"), "buying is closed too");
  await click(page, "Got it");
  assert.equal(await page.locator("button:has-text('Go to my request')").count(), 0, "no way around the closed menu");
  assert.ok(!(await page.isVisible("textarea")), "no message box while a request is open");
  assert.deepEqual(errors, []);
});

test("after a payment proof both menu buttons are closed until the admin decides", async (t) => {
  const { page, errors } = await newCustomer();
  if (!(await createOrder(page))) return t.skip("the store is not taking orders right now");
  await click(page, "Upload payment screenshot");
  await (await page.$("input[type=file]")).setInputFiles({ name: "receipt.png", mimeType: "image/png", buffer: tinyPng });
  await page.fill("input[placeholder='e.g. Usman']", "Ali Raza");
  await click(page, "Submit for verification");
  await wait(3000);

  assert.ok(await page.isVisible("text=Your payment is being verified. The menu opens again once we approve it."), "the menu says why it is closed");
  await tapClosed(page, "Buy a Subscription");
  assert.ok(await page.isVisible("text=Payment being verified"), "a tap explains in a pop-up");
  await click(page, "Got it");
  await tapClosed(page, "Customer Support");
  assert.ok(await page.isVisible("text=Payment being verified"), "support is closed too");
  assert.equal(await page.locator("text=How can we help?").count(), 0, "support did not open");
  assert.ok(!(await page.isVisible("textarea")), "no message box");
  assert.deepEqual(errors, []);
});

test("a browser inside another app is told to open Chrome", async (t) => {
  const userAgent = "Mozilla/5.0 (Linux; Android 13; SM-A135F; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/120.0 Mobile Safari/537.36 FB_IAB/FB4A";
  const { page, errors } = await newCustomer({ userAgent });
  if (!(await createOrder(page))) return t.skip("the store is not taking orders right now");
  await click(page, "Upload payment screenshot");
  const link = page.locator("a:has-text('Open in Chrome')");
  assert.equal(await link.count(), 1);
  assert.match(await link.getAttribute("href"), /^intent:\/\/.*package=com\.android\.chrome/);
  assert.deepEqual(errors, []);
});

test("the proof sheet comes back when the page reloads while the picker is open", async (t) => {
  const { page, errors } = await newCustomer();
  if (!(await createOrder(page))) return t.skip("the store is not taking orders right now");
  await click(page, "Upload payment screenshot");
  const chooser = page.waitForEvent("filechooser");
  await page.click("button:has-text('Choose screenshot')");
  await chooser;
  await page.reload();
  await page.waitForSelector("text=Your phone ran low on memory", { timeout: 30000 });
  assert.ok(await page.isVisible("text=Upload payment screenshot"), "the sheet is open again");
  assert.equal(await page.locator("a:has-text('Open in Chrome')").count(), 0, "Chrome is not suggested to a Chrome user");
  assert.deepEqual(errors, []);
});

test("a browser without file.arrayBuffer can still add a picture", async (t) => {
  const { page, errors } = await newCustomer();
  if (!(await createOrder(page))) return t.skip("the store is not taking orders right now");
  await page.evaluate(() => {
    delete Blob.prototype.arrayBuffer;
  });
  await click(page, "Upload payment screenshot");
  await (await page.$("input[type=file]")).setInputFiles({ name: "receipt.png", mimeType: "image/png", buffer: tinyPng });
  await page.waitForSelector("img[alt='Selected screenshot']", { timeout: 15000 });
  assert.equal(await page.locator("text=This picture couldn't be opened").count(), 0);
  assert.deepEqual(errors, []);
});

test("a very large picture is refused before it is read", async (t) => {
  const { page, errors } = await newCustomer();
  if (!(await createOrder(page))) return t.skip("the store is not taking orders right now");
  await click(page, "Upload payment screenshot");
  await (await page.$("input[type=file]")).setInputFiles({ name: "photo.png", mimeType: "image/png", buffer: Buffer.alloc(21 * 1024 * 1024) });
  await page.waitForSelector("text=This picture is too large", { timeout: 15000 });
  assert.deepEqual(errors, []);
});

test("a failed upload is tried again without the customer noticing", async (t) => {
  const { page, errors } = await newCustomer();
  if (!(await createOrder(page))) return t.skip("the store is not taking orders right now");
  let failures = 0;
  await page.route("**/api/screenshots/send", (route) => (failures++ < 1 ? route.abort() : route.continue()));
  await click(page, "Upload payment screenshot");
  await (await page.$("input[type=file]")).setInputFiles({ name: "receipt.png", mimeType: "image/png", buffer: tinyPng });
  await page.fill("input[placeholder='e.g. Usman']", "Ali Raza");
  await click(page, "Submit for verification");
  await page.waitForSelector("text=Payment proof submitted", { timeout: 15000 });
  assert.equal(failures >= 2, true);
  assert.equal(await page.locator("text=Could not upload").count(), 0);
  assert.deepEqual(errors, []);
});

test("a picture still goes through when our upload route is blocked", async (t) => {
  const { page, errors } = await newCustomer();
  if (!(await createOrder(page))) return t.skip("the store is not taking orders right now");
  await page.route("**/api/screenshots/send", (route) => route.abort());
  await click(page, "Upload payment screenshot");
  await (await page.$("input[type=file]")).setInputFiles({ name: "receipt.png", mimeType: "image/png", buffer: tinyPng });
  await page.fill("input[placeholder='e.g. Usman']", "Ali Raza");
  await click(page, "Submit for verification");
  await page.waitForSelector("text=Payment proof submitted", { timeout: 20000 });
  assert.equal(await page.locator("text=Could not upload").count(), 0);
  assert.deepEqual(errors, []);
});

test("a proof the server refuses stays in the sheet with a clear reason", async (t) => {
  const { page, errors } = await newCustomer();
  if (!(await createOrder(page))) return t.skip("the store is not taking orders right now");
  await page.route("**/rest/v1/rpc/save_changes", (route) =>
    route.request().postData()?.includes("pending_review")
      ? route.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ code: "P0001", message: "This order has expired" }) })
      : route.continue()
  );
  await click(page, "Upload payment screenshot");
  await (await page.$("input[type=file]")).setInputFiles({ name: "receipt.png", mimeType: "image/png", buffer: tinyPng });
  await page.fill("input[placeholder='e.g. Usman']", "Ali Raza");
  await click(page, "Submit for verification");
  await page.waitForSelector("text=Your payment time ended", { timeout: 15000 });
  assert.equal(await page.locator("text=Payment proof submitted").count(), 0, "the chat does not claim it was sent");
  assert.deepEqual(errors, []);
});

test("an order is made even when the customer leaves for the payment app straight away", async (t) => {
  const { page, errors } = await newCustomer();
  await click(page, "Buy a Subscription");
  if (!(await plansShown(page))) return t.skip("the store is not taking orders right now");
  await click(page, "1 Month");
  await click(page, "JazzCash");
  await page.click("button:has-text('I agree, create order'), button:has-text('Create order')");
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await page.waitForSelector("text=/^Order PS-/i", { timeout: 15000 });
  assert.equal(await page.locator("text=/^Order PS-/i").count(), 1, "the order is made while the page is away");
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await page.waitForSelector("button:has-text('Upload payment screenshot')", { timeout: 15000 });
  assert.deepEqual(errors, []);
});

test("cancel asks first, and keeping the order leaves it open", async (t) => {
  const { page, errors } = await newCustomer();
  if (!(await createOrder(page))) return t.skip("the store is not taking orders right now");
  await click(page, "Cancel");
  assert.ok(await page.isVisible("text=Cancel this order?"), "a confirm pop-up opens");
  const viewport = page.viewportSize();
  const dialog = await page.locator("[role=dialog] >> text=Cancel this order?").boundingBox();
  const confirm = await page.locator("button:has-text('Yes, cancel')").boundingBox();
  assert.ok(dialog.y > viewport.height * 0.25 && dialog.y < viewport.height * 0.6, "the pop-up sits in the middle of the screen");
  assert.ok(confirm.y + confirm.height < viewport.height, "the buttons are fully on screen");
  await page.screenshot({ path: process.env.POPUP_SHOT ?? "popup.png" });
  await click(page, "No, keep it");
  assert.ok(await page.isVisible("button:has-text('Upload payment screenshot')"), "the order is still open");
  assert.equal(await page.locator("text=I don't want to continue this order").count(), 0, "nothing was cancelled");
  assert.deepEqual(errors, []);
});

test("a support screenshot that cannot be sent is not dropped silently", async (t) => {
  const { page, errors } = await newCustomer();
  await click(page, "Customer Support");
  if (await page.isVisible("text=Admin not available")) return t.skip("the store is closed right now");
  await click(page, "Other issues");
  if (!(await page.isVisible("textarea"))) return t.skip("the store is not taking requests right now");
  await page.route("**/api/screenshots/send", (route) => route.abort());
  await page.route("**/storage/v1/object/screenshots/**", (route) => (route.request().method() === "POST" ? route.abort() : route.continue()));
  await page.fill("textarea", "Screenshot that cannot be sent in the end-to-end test.");
  await (await page.$("input[type=file]")).setInputFiles({ name: "issue.png", mimeType: "image/png", buffer: tinyPng });
  await click(page, "Send to our team");
  await page.waitForSelector("text=Your screenshot could not be sent", { timeout: 20000 });
  assert.ok(await page.isVisible("textarea"), "the request form stays open");
  assert.deepEqual(errors, []);
});

test("tapping create order twice makes only one order", async (t) => {
  const { page, errors } = await newCustomer();
  await click(page, "Buy a Subscription");
  if (!(await plansShown(page))) return t.skip("the store is not taking orders right now");
  await click(page, "1 Month");
  await click(page, "JazzCash");
  await page.dblclick("button:has-text('I agree, create order')");
  await wait(3000);
  assert.equal(await page.locator("text=/^Order PS-/i").count(), 1, "one payment card");
  assert.equal(await page.locator("text=Create order").count(), 1, "one Create order message");
  assert.deepEqual(errors, []);
});

test("a picked screenshot opens full size and closes again", async (t) => {
  const { page, errors } = await newCustomer();
  await click(page, "Customer Support");
  if (await page.isVisible("text=Admin not available")) return t.skip("the store is closed right now");
  await click(page, "Other issues");
  if (!(await page.isVisible("textarea"))) return t.skip("the store is not taking requests right now");
  await page.fill("textarea", "Screenshot viewer in the end-to-end test.");
  await (await page.$("input[type=file]")).setInputFiles({ name: "issue.png", mimeType: "image/png", buffer: tinyPng });
  await click(page, "Send to our team");
  await wait(3000);
  await page.click("button[aria-label='Open Attached screenshot']");
  assert.ok(await page.isVisible("[role=dialog][aria-label='Attached screenshot']"));
  await page.keyboard.press("Escape");
  assert.ok(!(await page.isVisible("[role=dialog][aria-label='Attached screenshot']")));
  assert.deepEqual(errors, []);
});

test("a picture an old browser cannot shrink is still sent, and an unreadable one explains why", async (t) => {
  const { page, errors } = await newCustomer();
  await click(page, "Customer Support");
  if (await page.isVisible("text=Admin not available")) return t.skip("the store is closed right now");
  await click(page, "Other issues");
  if (!(await page.isVisible("textarea"))) return t.skip("the store is not taking requests right now");

  await page.evaluate(() => {
    // Like an old browser that cannot draw the picture on a canvas.
    HTMLCanvasElement.prototype.toDataURL = () => "data:,";
  });
  await (await page.$("input[type=file]")).setInputFiles({ name: "receipt.png", mimeType: "image/png", buffer: tinyPng });
  await page.waitForSelector("img[alt='Selected screenshot']", { timeout: 5000 });
  assert.ok((await page.getAttribute("img[alt='Selected screenshot']", "src")).startsWith("data:image/png"), "the original PNG is used");
  assert.ok(await page.isVisible("text=Your browser is out of date. Please update it for a smoother experience."), "asks to update the browser");

  await page.click("text=Remove screenshot");
  await (await page.$("input[type=file]")).setInputFiles({ name: "photo.heic", mimeType: "", buffer: Buffer.from("not really a picture") });
  await page.waitForSelector("text=This picture couldn't be opened.", { timeout: 5000 });
  assert.ok(!(await page.isVisible("img[alt='Selected screenshot']")));
  assert.deepEqual(errors, []);
});

test("creating an account needs a valid 11-digit WhatsApp number", async () => {
  const page = await (await browser.newContext({ viewport: { width: 420, height: 860 } })).newPage();
  await page.goto(BASE_URL, { timeout: 60000 });
  await page.waitForSelector("text=Continue", { timeout: 60000 });
  await page.fill('input[placeholder="you@example.com"]', `test.e2e${Date.now() % 1000000}@gmail.com`);
  await page.click("form button:not([type=button])");
  await page.waitForSelector("text=Create your PIN", { timeout: 15000 });
  const pins = page.locator("input[inputmode=numeric]");
  await pins.nth(0).fill("123456");
  await pins.nth(1).fill("123456");
  await page.fill("input[placeholder='03001234567']", "03abc12-345");
  assert.equal(await page.inputValue("input[placeholder='03001234567']"), "0312345", "letters and signs are dropped");
  await page.click("form button:has-text('Create account')");
  assert.ok(await page.isVisible("text=Please enter your 11-digit WhatsApp number, like 03001234567."));
});

test("a phone that draws the picture blank sends the original instead of a black image", async (t) => {
  const { page, errors } = await newCustomer();
  await click(page, "Customer Support");
  if (await page.isVisible("text=Admin not available")) return t.skip("the store is closed right now");
  await click(page, "Other issues");
  if (!(await page.isVisible("textarea"))) return t.skip("the store is not taking requests right now");

  const receipt = Buffer.from(
    await page.evaluate(() => {
      const canvas = document.createElement("canvas");
      canvas.width = 40;
      canvas.height = 40;
      const context = canvas.getContext("2d");
      context.fillStyle = "#0a0";
      context.fillRect(0, 0, 40, 40);
      context.fillStyle = "#fff";
      context.fillRect(0, 0, 20, 40);
      return canvas.toDataURL("image/png").split(",")[1];
    }),
    "base64"
  );
  const fileInput = await page.$("input[type=file]");
  const preview = "img[alt='Selected screenshot']";

  await fileInput.setInputFiles({ name: "receipt.png", mimeType: "image/png", buffer: receipt });
  await page.waitForSelector(preview, { timeout: 5000 });
  assert.ok((await page.getAttribute(preview, "src")).startsWith("data:image/jpeg"), "a normal phone sends a smaller JPEG");

  await page.click("text=Remove screenshot");
  await page.evaluate(() => {
    // Like a phone whose browser silently fails to draw: the canvas stays one plain colour.
    CanvasRenderingContext2D.prototype.drawImage = () => {};
  });
  await fileInput.setInputFiles({ name: "receipt.png", mimeType: "image/png", buffer: receipt });
  await page.waitForSelector(preview, { timeout: 5000 });
  assert.ok((await page.getAttribute(preview, "src")).startsWith("data:image/png"), "the original PNG is used, not a blank JPEG");
  assert.deepEqual(errors, []);
});

test("after several cancelled orders, other issues wait for the timer but common questions stay open", async (t) => {
  const { page, errors } = await newCustomer();
  for (let round = 0; round < 2; round++) {
    if (!(await createOrder(page))) return t.skip("the store is not taking orders right now");
    await click(page, "Cancel");
    await click(page, "Yes, cancel");
    await wait(1500);
  }
  if (await page.isVisible("text=Continue")) return t.skip("these settings block the account after two cancels");
  if (!(await page.isVisible("text=New orders are paused"))) return t.skip("orders are not paused after two cancels with these settings");

  await click(page, "Customer Support");
  if (await page.isVisible("text=Admin not available")) return t.skip("the store is closed right now");
  assert.ok(await page.isVisible("text=Common questions"), "common questions stay open");
  await tapClosed(page, "Other issues");
  assert.ok(await page.isVisible("text=Requests paused"), "other issues explain the pause");
  assert.ok(!(await page.isVisible("textarea")), "no request form");
  assert.deepEqual(errors, []);
});

test("a blocked customer is signed out and sees the reason at the email step", async (t) => {
  const { page } = await newCustomer();
  for (let round = 0; round < 2; round++) {
    if (!(await createOrder(page))) return t.skip("the store is not taking orders right now");
    await click(page, "Cancel");
    await click(page, "Yes, cancel");
    await wait(1500);
  }
  if (!(await page.isVisible("text=Continue"))) return t.skip("these settings do not block after two cancels");

  await page.route("**/rest/v1/rpc/blocked_email_reason", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify("Too many cancelled orders") }));
  await page.fill('input[placeholder="you@example.com"]', "blocked.customer@gmail.com");
  await page.click("form button:not([type=button])");
  await page.waitForSelector("text=This email is blocked. Reason: Too many cancelled orders", { timeout: 15000 });
  assert.equal(await page.locator("text=Welcome back").count(), 0, "the PIN step does not open");
});

test("an email that is not blocked goes on as usual", async () => {
  const page = await (await browser.newContext({ viewport: { width: 420, height: 860 } })).newPage();
  await page.route("**/rest/v1/rpc/blocked_email_reason", (route) => route.fulfill({ status: 200, contentType: "application/json", body: "null" }));
  await page.goto(BASE_URL, { timeout: 60000 });
  await page.waitForSelector("text=Continue", { timeout: 60000 });
  await page.fill('input[placeholder="you@example.com"]', `test.e2e${Date.now() % 1000000}@gmail.com`);
  await page.click("form button:not([type=button])");
  await page.waitForSelector("text=Create your PIN", { timeout: 15000 });
});

async function openWithChrome(version) {
  const userAgent = `Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${version}.0.0.0 Mobile Safari/537.36`;
  const page = await (await browser.newContext({ userAgent, viewport: { width: 420, height: 860 } })).newPage();
  await page.goto(BASE_URL, { timeout: 60000 });
  return page;
}

test("a current Chrome sees no update notice", async () => {
  const page = await openWithChrome(120);
  assert.equal(await page.isVisible("#old-browser-notice"), false);
});

test("an old Chrome is told to update and can close the notice", async () => {
  const page = await openWithChrome(101);
  assert.equal(await page.isVisible("#old-browser-notice"), true);
  assert.match(await page.getAttribute("#old-browser-link", "href"), /play\.google\.com/);
  await page.click("#old-browser-close");
  assert.equal(await page.isVisible("#old-browser-notice"), false);
});

test("a very old Chrome gets the update screen with no way to close it", async () => {
  const page = await openWithChrome(70);
  assert.equal(await page.isVisible("#old-browser-notice"), true);
  assert.equal(await page.isVisible("#old-browser-close"), false);
  const box = await page.locator("#old-browser-notice").boundingBox();
  assert.equal(box.height, 860);
});

const welcomes = (page) => page.locator("text=Hi there.").count();

test("a new customer is welcomed once, even after reloads", async () => {
  const { page, errors } = await newCustomer();
  assert.equal(await welcomes(page), 1);
  for (let reload = 0; reload < 3; reload++) {
    await page.reload();
    await page.waitForSelector("button:has-text('Buy a Subscription')", { timeout: 30000 });
    await wait(4000);
  }
  assert.equal(await welcomes(page), 1, "no second welcome after a reload");
  assert.deepEqual(errors, []);
});

test("a reload while the history check fails does not welcome again", async () => {
  const { page, errors } = await newCustomer();
  await page.route("**/rest/v1/messages?select=id*", (route) => route.abort());
  await page.reload();
  await page.waitForSelector("button:has-text('Buy a Subscription')", { timeout: 30000 });
  await wait(8000);
  assert.equal(await welcomes(page), 1);
  assert.deepEqual(errors, []);
});

test("a customer with an order who opens a fresh browser is not welcomed again", async (t) => {
  const { page, errors } = await newCustomer();
  if (!(await createOrder(page))) return t.skip("the store is not taking orders right now");
  const fresh = await page.context().newPage();
  await page.close();
  await fresh.goto(BASE_URL, { timeout: 60000 });
  await fresh.waitForSelector("button:has-text('Upload payment screenshot')", { timeout: 30000 });
  await wait(5000);
  assert.equal(await welcomes(fresh), 1);
  assert.deepEqual(errors, []);
});

test("an order the server refuses shows no order and no payment details", async (t) => {
  const { page, errors } = await newCustomer();
  await click(page, "Buy a Subscription");
  if (!(await plansShown(page))) return t.skip("the store is not taking orders right now");
  await click(page, "1 Month");
  await click(page, "JazzCash");
  await page.route("**/rest/v1/rpc/save_changes", (route) =>
    route.request().postData()?.includes('"table":"orders"')
      ? route.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ code: "P0001", message: "Orders are closed right now" }) })
      : route.continue()
  );
  await page.click("button:has-text('I agree, create order'), button:has-text('Create order')");
  await wait(6000);
  assert.equal(await page.locator("text=/^Order PS-/i").count(), 0, "no order card");
  assert.equal(await page.locator("text=/^Order PS-/i").count(), 0, "no order card");
  assert.ok(await page.isVisible("button:has-text('Buy a Subscription')"), "back at the main menu");
  assert.deepEqual(errors, []);
});

test("an order that cannot reach the server asks to tap again", async (t) => {
  const { page, errors } = await newCustomer();
  await click(page, "Buy a Subscription");
  if (!(await plansShown(page))) return t.skip("the store is not taking orders right now");
  await click(page, "1 Month");
  await click(page, "JazzCash");
  await page.route("**/rest/v1/rpc/save_changes", (route) => (route.request().postData()?.includes('"table":"orders"') ? route.abort() : route.continue()));
  await page.click("button:has-text('I agree, create order'), button:has-text('Create order')");
  await page.waitForSelector("text=We couldn't create your order", { timeout: 20000 });
  assert.equal(await page.locator("text=/^Order PS-/i").count(), 0);
  assert.deepEqual(errors, []);
});

test("tapping create order three times makes one order", async (t) => {
  const { page, errors } = await newCustomer();
  await click(page, "Buy a Subscription");
  if (!(await plansShown(page))) return t.skip("the store is not taking orders right now");
  await click(page, "1 Month");
  await click(page, "JazzCash");
  const button = page.locator("button:has-text('I agree, create order'), button:has-text('Create order')").last();
  await Promise.all([1, 2, 3].map(() => button.click({ force: true, timeout: 3000 }).catch(() => {})));
  await wait(8000);
  assert.equal(await page.locator("text=/^Order PS-/i").count(), 1);
  assert.equal(await page.locator("text=Create order").count(), 1);
  assert.deepEqual(errors, []);
});

test("main menu in the middle closes the old choices", async (t) => {
  const { page, errors } = await newCustomer();
  await click(page, "Buy a Subscription");
  if (!(await plansShown(page))) return t.skip("the store is not taking orders right now");
  await click(page, "1 Month");
  await click(page, "Main menu");
  assert.equal(await page.locator("button:has-text('JazzCash')").count(), 0, "payment methods are gone");
  assert.ok(await page.isVisible("button:has-text('Buy a Subscription')"));
  assert.deepEqual(errors, []);
});

test("coming back within six hours sends no welcome back", async () => {
  const { page, errors } = await newCustomer();
  for (const state of ["hidden", "visible", "hidden", "visible"]) {
    await page.evaluate((value) => {
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => value });
      document.dispatchEvent(new Event("visibilitychange"));
    }, state);
    await wait(500);
  }
  await page.reload();
  await page.waitForSelector("button:has-text('Buy a Subscription')", { timeout: 30000 });
  await wait(4000);
  assert.equal(await page.locator("text=Welcome back").count(), 0);
  assert.deepEqual(errors, []);
});

test("a second tab cannot make an order while one is open", async (t) => {
  const { page, errors } = await newCustomer();
  await click(page, "Buy a Subscription");
  if (!(await plansShown(page))) return t.skip("the store is not taking orders right now");
  await click(page, "1 Month");
  await click(page, "JazzCash");
  const other = await page.context().newPage();
  await other.goto(BASE_URL, { timeout: 60000 });
  await other.click("button:has-text('I agree, create order'), button:has-text('Create order')", { timeout: 30000 });
  await other.waitForSelector("button:has-text('Upload payment screenshot')", { timeout: 15000 });
  await page.locator("button:has-text('I agree, create order'), button:has-text('Create order')").last().click({ timeout: 3000 }).catch(() => {});
  await wait(5000);
  const refused = await page.isVisible("text=You already have an open order");
  const showsOrder = await page.isVisible("button:has-text('Upload payment screenshot')");
  assert.ok(refused || showsOrder);
  assert.equal(await page.locator("text=/^Order PS-/i").count(), 1);
  assert.deepEqual(errors, []);
});

async function toTerms(page) {
  await click(page, "Buy a Subscription");
  if (!(await plansShown(page))) return false;
  await click(page, "1 Month");
  await click(page, "JazzCash");
  return true;
}

const orderSave = (route) => route.request().postData()?.includes('"table":"orders"');
const createButton = "button:has-text('I agree, create order'), button:has-text('Create order')";

test("while an order is being made no other button can be tapped", async (t) => {
  const { page, errors } = await newCustomer();
  if (!(await toTerms(page))) return t.skip("the store is not taking orders right now");
  await page.route("**/rest/v1/rpc/save_changes", async (route) => {
    if (orderSave(route)) await wait(6000);
    await route.continue();
  });
  await page.click(createButton);
  await wait(1500);
  assert.ok(await page.isVisible("text=Creating your order"), "creating notice");
  assert.equal(await page.locator("button:has-text('Back'), button:has-text('Main menu')").count(), 0, "no way out while creating");
  await page.waitForSelector("button:has-text('Upload payment screenshot')", { timeout: 20000 });
  assert.equal(await page.locator("text=/^Order PS-/i").count(), 1);
  assert.deepEqual(errors, []);
});

test("an order whose answer is lost still opens the payment screen", async (t) => {
  const { page, errors } = await newCustomer();
  if (!(await toTerms(page))) return t.skip("the store is not taking orders right now");
  let lost = false;
  await page.route("**/rest/v1/rpc/save_changes", async (route) => {
    if (!lost && orderSave(route)) {
      lost = true;
      await route.fetch();
      return route.abort();
    }
    await route.continue();
  });
  await page.click(createButton);
  await page.waitForSelector("button:has-text('Upload payment screenshot')", { timeout: 30000 });
  assert.equal(await page.locator("text=/^Order PS-/i").count(), 1);
  assert.equal(await page.locator("text=We couldn't create your order").count(), 0);
  assert.equal(await page.locator("text=You already have an open order").count(), 0);
  assert.deepEqual(errors, []);
});

test("an order made just before the page closed shows its payment details on return", async (t) => {
  const { page } = await newCustomer();
  if (!(await toTerms(page))) return t.skip("the store is not taking orders right now");
  let sent;
  const reached = new Promise((resolve) => (sent = resolve));
  await page.route("**/rest/v1/rpc/save_changes", async (route) => {
    if (!orderSave(route)) return route.continue();
    await route.fetch();
    sent();
  });
  await page.click(createButton);
  await reached;
  const context = page.context();
  await page.close();
  const back = await context.newPage();
  await back.goto(BASE_URL, { timeout: 60000 });
  await back.waitForSelector("button:has-text('Upload payment screenshot')", { timeout: 30000 });
  assert.equal(await back.locator("text=/^Order PS-/i").count(), 1);
});

test("an order tapped with no internet is not made and asks to tap again", async (t) => {
  const { page, errors } = await newCustomer();
  if (!(await toTerms(page))) return t.skip("the store is not taking orders right now");
  await page.context().setOffline(true);
  await page.click(createButton);
  await wait(8000);
  assert.equal(await page.locator("button:has-text('Back'), button:has-text('Main menu')").count(), 0, "no way out while unsure");
  await page.context().setOffline(false);
  await page.waitForSelector("text=We couldn't create your order", { timeout: 30000 });
  assert.equal(await page.locator("text=/^Order PS-/i").count(), 0);
  assert.deepEqual(errors, []);
});

async function freezeUpdates(context) {
  await context.routeWebSocket(/realtime/, (ws) => {
    const server = ws.connectToServer();
    server.onMessage((message) => {
      if (!String(message).includes("postgres_changes")) ws.send(message);
    });
    ws.onMessage((message) => server.send(message));
  });
  await context.route(/\/rest\/v1\/.*updated_at=gte/, (route) => route.fulfill({ status: 200, contentType: "application/json", body: "[]" }));
}

test("cancel on a screen that missed the order closing tells the real state", async (t) => {
  const { page, errors } = await newCustomer();
  if (!(await toTerms(page))) return t.skip("the store is not taking orders right now");
  const context = page.context();
  await freezeUpdates(context);
  await page.reload();
  await page.waitForSelector("text=Continue", { state: "detached", timeout: 30000 }).catch(() => {});
  await page.click(createButton, { timeout: 30000 });
  await page.waitForSelector("button:has-text('Upload payment screenshot')", { timeout: 30000 });

  const other = await context.newPage();
  await other.goto(BASE_URL, { timeout: 60000 });
  await other.waitForSelector("button:has-text('Upload payment screenshot')", { timeout: 30000 });
  await click(other, "Cancel");
  await click(other, "Yes, cancel");
  await other.waitForSelector("button:has-text('Buy a Subscription')", { timeout: 15000 });
  await other.close();

  assert.ok(await page.isVisible("button:has-text('Upload payment screenshot')"), "the first screen is still stale");
  await click(page, "Cancel");
  await click(page, "Yes, cancel");
  await page.waitForSelector("button:has-text('Buy a Subscription')", { timeout: 20000 });
  assert.equal(await page.locator("text=We couldn't cancel your order").count(), 0);
  assert.deepEqual(errors, []);
});

test("an open order keeps only the payment screen through reloads", async (t) => {
  const { page, errors } = await newCustomer();
  if (!(await createOrder(page))) return t.skip("the store is not taking orders right now");
  for (let i = 0; i < 3; i++) {
    await page.reload();
    await page.waitForSelector("button:has-text('Upload payment screenshot')", { timeout: 30000 });
    assert.equal(await page.locator("button:has-text('Buy a Subscription')").count(), 0, "no menu while the order is open");
  }
  assert.deepEqual(errors, []);
});

test("an open order never shows the menu, even with a wrong phone clock and a chat that says menu", async (t) => {
  const { page, errors } = await newCustomer();
  if (!(await createOrder(page))) return t.skip("the store is not taking orders right now");
  await page.evaluate(() => localStorage.setItem("premium-store-clock-offset", String(25 * 60_000)));
  await page.route(/\/api\/time/, (route) => route.abort());
  await page.route(/\/rest\/v1\/conversations/, async (route) => {
    const response = await route.fetch();
    const rows = await response.json().catch(() => null);
    if (!Array.isArray(rows)) return route.fulfill({ response });
    await route.fulfill({ response, json: rows.map((row) => ({ ...row, stage: "menu", active_order_id: null })) });
  });
  await page.reload();
  await page.waitForSelector("text=/Upload payment screenshot|Payment time is over/", { timeout: 30000 });
  await wait(5000);
  assert.equal(await page.locator("button:has-text('Buy a Subscription')").count(), 0, "no menu while the order is open");
  assert.deepEqual(errors, []);
});

test("buy does not start when the orders cannot be checked", async () => {
  const { page, errors } = await newCustomer();
  await page.route(/\/rest\/v1\/orders/, (route) => route.abort());
  await click(page, "Buy a Subscription");
  await page.waitForSelector("text=We couldn't check your orders", { timeout: 30000 });
  assert.equal(await page.locator("button:has-text('1 Month')").count(), 0, "no plans without the check");
  assert.deepEqual(errors, []);
});

test("the cancel reply is saved with the cancel even if the page closes at once", async (t) => {
  const { page } = await newCustomer();
  if (!(await createOrder(page))) return t.skip("the store is not taking orders right now");
  let saved;
  const cancelSaved = new Promise((resolve) => (saved = resolve));
  await page.route("**/rest/v1/rpc/save_changes", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response });
    if ((route.request().postData() ?? "").includes('"cancelled"')) saved();
  });
  await click(page, "Cancel");
  await page.click("button:has-text('Yes, cancel')");
  await cancelSaved;
  const context = page.context();
  await page.close();
  const back = await context.newPage();
  await back.goto(BASE_URL, { timeout: 60000 });
  await back.waitForSelector("text=/Anything else we can help with|new orders are paused/i", { timeout: 30000 });
  await back.waitForSelector("button:has-text('Buy a Subscription')", { timeout: 30000 });
});

test("a copied screenshot can be pasted without opening the gallery", async (t) => {
  const { page, errors } = await newCustomer();
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: new URL(BASE_URL).origin });
  if (!(await createOrder(page))) return t.skip("the store is not taking orders right now");
  const uploads = [];
  await page.route(/cloudinary|\/api\/upload/, (route) => {
    uploads.push(route.request().url());
    return route.abort();
  });
  await click(page, "Upload payment screenshot");
  await page.evaluate(async () => {
    const canvas = Object.assign(document.createElement("canvas"), { width: 40, height: 40 });
    canvas.getContext("2d").fillRect(0, 0, 40, 40);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
    await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
  });
  await click(page, "Paste screenshot");
  await page.waitForSelector("img[alt='Selected screenshot']", { timeout: 15000 });
  assert.deepEqual(uploads, [], "nothing is uploaded until the customer submits");
  assert.deepEqual(errors, []);
});
