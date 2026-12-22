// GUI E2E coverage for map v3 and the pin functions: what the Functions tab
// shows (`caps fn`, `map usage`, `map get fn_count`), applying a map file with
// function instances through map stage / check / commit, the continuation
// lines of a refusal, and set / start / stop / state of an instance.
import { expect, test, type Page } from "@playwright/test";
import { connect, dockTab, driveShiftInput, injectMapFault, mockSent, sendRaw, setMapFileDraft } from "./helpers";

async function applySampleFile(page: Page) {
  await dockTab(page, "Functions");
  await page.getByTestId("map-apply-file").click();
  await expect(page.getByTestId("map-change-pwm0")).toBeVisible();
}

test("the Functions tab lists the kinds with what is left of each", async ({ page }) => {
  await connect(page);
  await dockTab(page, "Functions");
  await expect(page.getByTestId("fn-count")).toHaveText("0");
  for (const kind of ["spi", "i2c", "pwm", "servo", "clk", "clk_count", "shift_in", "shift_out", "uart"]) {
    await expect(page.getByTestId(`fn-kind-${kind}`)).toBeVisible();
  }
  await expect(page.getByTestId("fn-kind-pwm")).toContainText("8");
});

test("a map file with instances applies as stage, check, commit and reports each instance", async ({ page }) => {
  await connect(page);
  await applySampleFile(page);
  await expect(page.getByTestId("map-change-pwm0")).toHaveText("fn=pwm0 state=added");
  await expect(page.getByTestId("map-change-servo0")).toHaveText("fn=servo0 state=added");
  await expect(page.getByTestId("fn-count")).toHaveText("2");
  const sent = await mockSent(page);
  expect(sent[sent.lastIndexOf("map commit") - 1]).toBe("map check");
  expect(sent.some((c) => c.startsWith("map set"))).toBe(false);
  // Applying the same file again changes nothing.
  await page.getByTestId("map-apply-file").click();
  await expect(page.getByTestId("map-change-pwm0")).toHaveText("fn=pwm0 state=unchanged");
});

test("the Pin Map tab shows fn_count and warns that Apply removes the instances", async ({ page }) => {
  await connect(page);
  await applySampleFile(page);
  await dockTab(page, "Pin Map");
  await expect(page.getByTestId("map-fn-count")).toHaveText("fn_count 2");
  await expect(page.getByTestId("map-fn-warning")).toContainText("2 function instances");
  await page.getByTestId("map-apply").click();
  await expect(page.getByTestId("map-change-pwm0")).toHaveText("fn=pwm0 state=removed");
  await expect(page.getByTestId("map-fn-count")).toHaveText("fn_count 0");
});

test("a refused check lists every continuation line and sends no commit", async ({ page }) => {
  await connect(page);
  await applySampleFile(page);
  await injectMapFault(page, "map_bad_map");
  const before = (await mockSent(page)).filter((c) => c === "map commit").length;
  await page.getByTestId("map-apply-file").click();
  await expect(page.getByTestId("map-error")).toContainText("BAD_MAP");
  await expect(page.getByTestId("map-error")).toContainText("pin=20 owner=fn.pwm0");
  expect((await mockSent(page)).filter((c) => c === "map commit").length).toBe(before);
  // The command log carries the same lines.
  await expect(page.getByText("pin=20 owner=fn.pwm0").first()).toBeVisible();
});

test("a refused commit lists the NO_RESOURCE lines", async ({ page }) => {
  await connect(page);
  await applySampleFile(page);
  await injectMapFault(page, "map_no_resource");
  await page.getByTestId("map-apply-file").click();
  await expect(page.getByTestId("map-error")).toContainText("NO_RESOURCE");
  await expect(page.getByTestId("map-error")).toContainText(
    "fn=pwm0 resource=engine need=1 have=0 reason=no_engine",
  );
});

test("a running instance refuses a commit unless forced", async ({ page }) => {
  await connect(page);
  await applySampleFile(page);
  await page.getByTestId("fn-start").click();
  await expect(page.getByTestId("fn-running")).toContainText("running");
  await injectMapFault(page, "map_busy");
  await page.getByTestId("map-apply-file").click();
  await expect(page.getByTestId("map-error")).toContainText("BUSY");
  await expect(page.getByTestId("map-error")).toContainText("fn=pwm0");
  // `force` goes to map commit only when it is checked.
  await page.getByTestId("map-force").check();
  await page.getByTestId("map-apply-file").click();
  await expect(page.getByTestId("map-change-pwm0")).toBeVisible();
  expect(await mockSent(page)).toContain("map commit force");
});

test("set, start, state and stop of a pwm instance", async ({ page }) => {
  await connect(page);
  await applySampleFile(page);
  await page.getByTestId("fn-freq").fill("1000");
  await page.getByTestId("fn-duty").fill("25");
  await page.getByTestId("fn-set").click();
  await expect(page.getByTestId("fn-last-set")).toContainText("pwm0: requested=25 actual=25");
  await page.getByTestId("fn-start").click();
  await expect(page.getByTestId("fn-running")).toHaveText("pwm0: running · 25");
  await page.getByTestId("fn-stop").click();
  await expect(page.getByTestId("fn-running")).toHaveText("pwm0: stopped · 25");
  const sent = await mockSent(page);
  expect(sent).toContain("pwm set pwm0 freq_hz=1000 duty_pct=25");
  expect(sent).toContain("pwm start pwm0");
  expect(sent).toContain("pwm stop pwm0");
});

test("an instance that is not in the map is refused with its code and data", async ({ page }) => {
  await connect(page);
  await dockTab(page, "Functions");
  await page.getByTestId("fn-start").click();
  await expect(page.getByTestId("fn-error")).toContainText("BAD_PARAM");
});

test("a pin an instance owns cannot be written", async ({ page }) => {
  await connect(page);
  await applySampleFile(page);
  await page.getByPlaceholder(/type a command/).fill("write 0x00100000 0x00100000");
  await page.getByPlaceholder(/type a command/).press("Enter");
  await expect(page.getByText("ERR OWNED_BY_FN owner=fn.pwm0", { exact: true }).last()).toBeVisible();
});

test("a version 2 map file is refused as it is, and nothing is applied", async ({ page }) => {
  await connect(page);
  await dockTab(page, "Functions");
  await page.evaluate(() => {
    (window as unknown as { __TCAPI_MOCK__: { mapFileError: string } }).__TCAPI_MOCK__.mapFileError =
      "/mock/old.toml:4: unsupported version: expected 3, got 2";
  });
  await page.getByTestId("map-apply-file").click();
  await expect(page.getByTestId("map-error")).toHaveText(
    "/mock/old.toml:4: unsupported version: expected 3, got 2",
  );
  expect((await mockSent(page)).some((c) => c.startsWith("map stage"))).toBe(false);
});

/** A map with a shift output, a one-shot input and a uart (its controls are in the Buses tab). */
const SHIFT_DRAFT = [
  "version=3",
  "[fn.leds0]",
  "kind=shift_out",
  "clk=GP12",
  "data=GP13",
  "latch=GP14",
  "",
  "[fn.keys0]",
  "kind=shift_in",
  "clk=GP15",
  "data=GP16",
  "load=GP17",
  "",
  "[fn.uart0]",
  "kind=uart",
  "tx=GP18",
  "rx=GP19",
];

async function applyShiftFile(page: Page) {
  await dockTab(page, "Functions");
  await setMapFileDraft(page, SHIFT_DRAFT);
  await page.getByTestId("map-apply-file").click();
  await expect(page.getByTestId("map-change-leds0")).toBeVisible();
}

test("the instance table lists the instances of the map with ID, KIND, SIGNALS and RUNNING", async ({ page }) => {
  await connect(page);
  await dockTab(page, "Functions");
  await expect(page.getByTestId("fn-instances-empty")).toHaveText("No function instances.");
  await applySampleFile(page);
  const table = page.getByTestId("fn-instances");
  for (const header of ["ID", "KIND", "SIGNALS", "RUNNING"]) {
    await expect(table.getByText(header, { exact: true })).toBeVisible();
  }
  await expect(page.getByTestId("fn-row-pwm0")).toHaveText("pwm0pwmout=GP20no");
  await expect(page.getByTestId("fn-row-servo0")).toHaveText("servo0servoout=GP21no");
  await expect(page.getByTestId("fn-instances-empty")).toHaveCount(0);
});

test("Reload reads the list again and shows what changed behind the GUI", async ({ page }) => {
  await connect(page);
  await applySampleFile(page);
  await expect(page.getByTestId("fn-row-running-pwm0")).toHaveText("no");
  await sendRaw(page, "pwm start pwm0");
  // The table is as it was read until it is reloaded.
  await expect(page.getByTestId("fn-row-running-pwm0")).toHaveText("no");
  await page.getByTestId("fn-list-reload").click();
  await expect(page.getByTestId("fn-row-running-pwm0")).toHaveText("yes");
  expect((await mockSent(page)).filter((c) => c === "map fn").length).toBeGreaterThanOrEqual(2);
});

test("a row selects the instance in the controls of its kind", async ({ page }) => {
  await connect(page);
  await applySampleFile(page);
  await page.getByTestId("fn-row-servo0").click();
  await expect(page.getByTestId("fn-kind")).toHaveValue("servo");
  await expect(page.getByTestId("fn-id")).toHaveValue("servo0");
  await expect(page.getByTestId("fn-angle")).toBeVisible();
  await expect(page.getByTestId("fn-row-servo0")).toHaveAttribute("data-selected", "true");
  await page.getByTestId("fn-row-pwm0").click();
  await expect(page.getByTestId("fn-kind")).toHaveValue("pwm");
  await expect(page.getByTestId("fn-id")).toHaveValue("pwm0");
  await expect(page.getByTestId("fn-freq")).toBeVisible();
  // The controls drive what the row selected.
  await page.getByTestId("fn-start").click();
  await expect(page.getByTestId("fn-running")).toContainText("pwm0: running");
  await expect(page.getByTestId("fn-row-running-pwm0")).toHaveText("yes");
});

test("a row of a bus opens its card in the Buses tab, again after each click", async ({ page }) => {
  await connect(page);
  await applyShiftFile(page);
  const uart = page.getByTestId("fn-row-uart0");
  await expect(uart).toContainText("tx=GP18 rx=GP19");
  await expect(uart).toHaveAttribute("title", "Open the controls of uart0 in the Buses tab");
  await page.getByTestId("fn-row-leds0").click();
  await uart.click();
  await expect(page.getByTestId("bus-uart0")).toBeVisible();
  await expect(page.getByTestId("bus-uart0")).toHaveAttribute("data-focused", "true");
  // Back in the Functions tab, clicking the row brings the Buses tab back.
  await dockTab(page, "Functions");
  await uart.click();
  await expect(page.getByTestId("bus-uart0")).toBeVisible();
});

test("set, start, state and stop of a shift output chosen from the table", async ({ page }) => {
  await connect(page);
  await applyShiftFile(page);
  await page.getByTestId("fn-row-leds0").click();
  await expect(page.getByTestId("fn-kind")).toHaveValue("shift");
  await expect(page.getByTestId("fn-shift-value")).toBeVisible();
  await page.getByTestId("fn-shift-bits").fill("16");
  await page.getByTestId("fn-shift-value").fill("0xABCD");
  await page.getByTestId("fn-set").click();
  await expect(page.getByTestId("fn-last-set")).toContainText("leds0: value=0xABCD bits=16");
  // `shift set` enables the outputs: the instance runs.
  await expect(page.getByTestId("fn-row-running-leds0")).toHaveText("yes");
  await page.getByTestId("fn-state").click();
  await expect(page.getByTestId("fn-running")).toHaveText("leds0: running · 0xABCD (16 bit, shadow)");
  await page.getByTestId("fn-stop").click();
  await expect(page.getByTestId("fn-running")).toHaveText("leds0: stopped · 0xABCD (16 bit, shadow)");
  await expect(page.getByTestId("fn-row-running-leds0")).toHaveText("no");
  await page.getByTestId("fn-start").click();
  await expect(page.getByTestId("fn-row-running-leds0")).toHaveText("yes");
  const sent = await mockSent(page);
  expect(sent).toContain("shift set leds0 bits=16 value=0xABCD");
  expect(sent).toContain("shift stop leds0");
  expect(sent).toContain("shift start leds0");
});

test("the state of a shift input is what its inputs hold now", async ({ page }) => {
  await connect(page);
  await applyShiftFile(page);
  await page.getByTestId("fn-row-keys0").click();
  await page.getByTestId("fn-state").click();
  await expect(page.getByTestId("fn-running")).toHaveText("keys0: stopped · 0x00 (8 bit)");
  await driveShiftInput(page, "keys0", "0xA5");
  await page.getByTestId("fn-state").click();
  await expect(page.getByTestId("fn-running")).toHaveText("keys0: stopped · 0xA5 (8 bit)");
});

test("a shift set without a value is refused before it reaches the device", async ({ page }) => {
  await connect(page);
  await applyShiftFile(page);
  await page.getByTestId("fn-row-leds0").click();
  await page.getByTestId("fn-set").click();
  await expect(page.getByTestId("fn-error")).toContainText("shift set needs a value");
  expect((await mockSent(page)).some((c) => c.startsWith("shift set"))).toBe(false);
});
