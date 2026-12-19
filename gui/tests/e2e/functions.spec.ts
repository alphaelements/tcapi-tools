// GUI E2E coverage for map v3 and the pin functions: what the Functions tab
// shows (`caps fn`, `map usage`, `map get fn_count`), applying a map file with
// function instances through map stage / check / commit, the continuation
// lines of a refusal, and set / start / stop / state of an instance.
import { expect, test, type Page } from "@playwright/test";
import { connect, dockTab, injectMapFault, mockSent } from "./helpers";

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
