// GUI E2E coverage for editing the function instances of the map: add, edit and
// remove an instance in the Functions tab and apply them through map stage /
// check / commit, the checks made while typing (a pin two instances claim,
// a kind with no room left), and the device's diagnostics when the check or
// the commit refuses.
import { expect, test, type Page } from "@playwright/test";
import { connect, dockTab, injectMapFault, mockSent, setMapFileDraft } from "./helpers";

async function openEditor(page: Page) {
  await connect(page);
  await dockTab(page, "Functions");
  await expect(page.getByTestId("fn-edit-kind")).toBeVisible();
}

/// The last draft the device was sent over `map stage`: its rows joined back with `;`.
async function stagedDraft(page: Page): Promise<string> {
  const sent = await mockSent(page);
  const start = sent.map((c) => c.startsWith("map stage count=")).lastIndexOf(true);
  return sent
    .slice(start + 1)
    .filter((c) => c.startsWith("map stage row="))
    .map((c) => c.slice(c.indexOf(" data=") + " data=".length))
    .join(";");
}

async function addInstance(page: Page, kind: string) {
  await page.getByTestId("fn-edit-kind").selectOption(kind);
  await page.getByTestId("fn-edit-add").click();
}

test("an instance is added, given its pins and applied as stage, check, commit", async ({ page }) => {
  await openEditor(page);
  await addInstance(page, "pwm");
  await expect(page.getByTestId("fn-edit-id-0")).toHaveValue("pwm0");
  await page.getByTestId("fn-edit-pin-0-out").fill("GP20");
  await expect(page.getByTestId("fn-edit-pins-0")).toHaveText("GP20");
  await expect(page.getByTestId("fn-edit-issues")).toHaveCount(0);
  await page.getByTestId("fn-edit-apply").click();
  await expect(page.getByTestId("map-change-pwm0")).toHaveText("fn=pwm0 state=added");
  await expect(page.getByTestId("fn-count")).toHaveText("1");
  await expect(page.getByTestId("fn-row-pwm0")).toContainText("out=GP20");
  const sent = await mockSent(page);
  expect(await stagedDraft(page)).toContain("[fn.pwm0];kind=pwm;pin=GP20");
  expect(sent[sent.lastIndexOf("map commit") - 1]).toBe("map check");
  expect(sent.some((c) => c.startsWith("map set"))).toBe(false);
  // What was applied is what the editor shows afterwards, no longer edited.
  await expect(page.getByTestId("fn-edit-dirty")).toHaveCount(0);
  await expect(page.getByTestId("fn-edit-pin-0-out")).toHaveValue("GP20");
});

test("a bus instance takes several chip selects and every signal's pin", async ({ page }) => {
  await openEditor(page);
  await addInstance(page, "spi");
  await page.getByTestId("fn-edit-pin-0-sck").fill("GP14");
  await page.getByTestId("fn-edit-pin-0-mosi").fill("15");
  await page.getByTestId("fn-edit-pin-0-miso").fill("GP16");
  await page.getByTestId("fn-edit-pin-0-cs").fill("GP17, GP18");
  await page.getByTestId("fn-edit-apply").click();
  await expect(page.getByTestId("map-change-spi0")).toHaveText("fn=spi0 state=added");
  expect(await stagedDraft(page)).toContain("[fn.spi0];kind=spi;sck=GP14;mosi=GP15;miso=GP16;cs=GP17,GP18");
  await expect(page.getByTestId("fn-row-spi0")).toContainText("sck=GP14");
});

test("an instance of the device is edited in place, and an unchanged one stays unchanged", async ({ page }) => {
  await openEditor(page);
  await page.getByTestId("map-apply-file").click();
  await expect(page.getByTestId("map-change-servo0")).toBeVisible();
  // The editor shows what the device runs.
  await expect(page.getByTestId("fn-edit-id-0")).toHaveValue("pwm0");
  await expect(page.getByTestId("fn-edit-pin-0-out")).toHaveValue("GP20");
  await expect(page.getByTestId("fn-edit-id-1")).toHaveValue("servo0");
  await page.getByTestId("fn-edit-pin-1-out").fill("GP22");
  await expect(page.getByTestId("fn-edit-dirty")).toBeVisible();
  await page.getByTestId("fn-edit-apply").click();
  await expect(page.getByTestId("map-change-pwm0")).toHaveText("fn=pwm0 state=unchanged");
  await expect(page.getByTestId("map-change-servo0")).toHaveText("fn=servo0 state=changed");
  await expect(page.getByTestId("fn-row-servo0")).toContainText("out=GP22");
});

test("an instance is removed by leaving it out of the applied list", async ({ page }) => {
  await openEditor(page);
  await page.getByTestId("map-apply-file").click();
  await expect(page.getByTestId("map-change-servo0")).toBeVisible();
  await page.getByTestId("fn-edit-remove-0").click();
  await page.getByTestId("fn-edit-apply").click();
  await expect(page.getByTestId("map-change-pwm0")).toHaveText("fn=pwm0 state=removed");
  await expect(page.getByTestId("map-change-servo0")).toHaveText("fn=servo0 state=unchanged");
  await expect(page.getByTestId("fn-count")).toHaveText("1");
  await expect(page.getByTestId("fn-row-pwm0")).toHaveCount(0);
});

test("a pin two instances claim is shown while typing, Apply is off and nothing is sent", async ({ page }) => {
  await openEditor(page);
  await addInstance(page, "pwm");
  await addInstance(page, "pwm");
  await page.getByTestId("fn-edit-pin-0-out").fill("GP20");
  await page.getByTestId("fn-edit-pin-1-out").fill("GP20");
  await expect(page.getByTestId("fn-edit-issues")).toContainText("pwm1: GP20 is already used by pwm0.out.");
  const before = (await mockSent(page)).length;
  await expect(page.getByTestId("fn-edit-apply")).toBeDisabled();
  await page.getByTestId("fn-edit-apply").click({ force: true });
  await expect(page.getByTestId("map-error")).toHaveCount(0);
  expect((await mockSent(page)).length).toBe(before);
  // Mending the pin gives the button back.
  await page.getByTestId("fn-edit-pin-1-out").fill("GP21");
  await expect(page.getByTestId("fn-edit-issues")).toHaveCount(0);
  await expect(page.getByTestId("fn-edit-apply")).toBeEnabled();
});

test("text that is not a pin, a pin the kind cannot use and a missing pin are told", async ({ page }) => {
  await openEditor(page);
  await addInstance(page, "pwm");
  await expect(page.getByTestId("fn-edit-issues")).toContainText("pwm0 needs at least one pin.");
  await page.getByTestId("fn-edit-pin-0-out").fill("GPx");
  await expect(page.getByTestId("fn-edit-issues")).toContainText("GPx is not a pin.");
  await page.getByTestId("fn-edit-pin-0-out").fill("GP26");
  await expect(page.getByTestId("fn-edit-issues")).toContainText("pwm cannot use GP26.");
  await page.getByTestId("fn-edit-pin-0-out").fill("GP24");
  await expect(page.getByTestId("fn-edit-issues")).toContainText("GP24 is not a digital I/O pin.");
});

test("a kind with no room left is told, the device's room counted from map usage", async ({ page }) => {
  await openEditor(page);
  // The mock device has room for one i2c bus.
  await addInstance(page, "i2c");
  await addInstance(page, "i2c");
  await page.getByTestId("fn-edit-pin-0-sda").fill("GP2");
  await page.getByTestId("fn-edit-pin-0-scl").fill("GP3");
  await page.getByTestId("fn-edit-pin-1-sda").fill("GP4");
  await page.getByTestId("fn-edit-pin-1-scl").fill("GP5");
  await expect(page.getByTestId("fn-edit-issues")).toContainText("i2c1: The device has room for 1 i2c instance.");
});

test("an invalid id and a duplicate id are told", async ({ page }) => {
  await openEditor(page);
  await addInstance(page, "pwm");
  await addInstance(page, "pwm");
  await page.getByTestId("fn-edit-pin-0-out").fill("GP20");
  await page.getByTestId("fn-edit-pin-1-out").fill("GP21");
  await page.getByTestId("fn-edit-id-0").fill("Bad-Id");
  await expect(page.getByTestId("fn-edit-issues")).toContainText("The id must be 1 to 12 characters of a-z, 0-9 and _.");
  await page.getByTestId("fn-edit-id-0").fill("pwm1");
  await expect(page.getByTestId("fn-edit-issues")).toContainText("The id pwm1 is used by another instance.");
});

test("a refused check shows the device's diagnostics, sends no commit and keeps the edits", async ({ page }) => {
  await openEditor(page);
  await addInstance(page, "pwm");
  await page.getByTestId("fn-edit-pin-0-out").fill("GP20");
  await injectMapFault(page, "map_bad_map");
  await page.getByTestId("fn-edit-apply").click();
  await expect(page.getByTestId("map-error")).toContainText("BAD_MAP");
  await expect(page.getByTestId("map-error")).toContainText("pin=20 owner=fn.pwm0");
  // The diagnostic names pwm0: its row in the editor is marked.
  await expect(page.getByTestId("fn-edit-0")).toHaveAttribute("data-device-flagged", "true");
  expect((await mockSent(page)).filter((c) => c === "map commit")).toHaveLength(0);
  await expect(page.getByTestId("fn-edit-dirty")).toBeVisible();
  await expect(page.getByTestId("fn-edit-pin-0-out")).toHaveValue("GP20");
  await expect(page.getByTestId("fn-count")).toHaveText("0");
  // The same edits apply once the fault is gone.
  await page.getByTestId("fn-edit-apply").click();
  await expect(page.getByTestId("map-change-pwm0")).toHaveText("fn=pwm0 state=added");
  await expect(page.getByTestId("fn-edit-0")).toHaveAttribute("data-device-flagged", "false");
});

test("a refused commit lists the NO_RESOURCE lines", async ({ page }) => {
  await openEditor(page);
  await addInstance(page, "uart");
  await page.getByTestId("fn-edit-pin-0-tx").fill("GP9");
  await injectMapFault(page, "map_no_resource");
  await page.getByTestId("fn-edit-apply").click();
  await expect(page.getByTestId("map-error")).toContainText("NO_RESOURCE");
  await expect(page.getByTestId("map-error")).toContainText("fn=uart0 resource=engine need=1 have=0 reason=no_engine");
  await expect(page.getByTestId("fn-edit-0")).toHaveAttribute("data-device-flagged", "true");
  // Discard throws the edits and the marks away.
  await page.getByTestId("fn-edit-reload").click();
  await expect(page.getByTestId("map-result")).toHaveCount(0);
});

test("a running instance refuses a change unless force is checked", async ({ page }) => {
  await openEditor(page);
  await page.getByTestId("map-apply-file").click();
  await expect(page.getByTestId("map-change-pwm0")).toBeVisible();
  await page.getByTestId("fn-start").click();
  await expect(page.getByTestId("fn-running")).toContainText("running");
  await page.getByTestId("fn-edit-pin-0-out").fill("GP22");
  await page.getByTestId("fn-edit-apply").click();
  await expect(page.getByTestId("map-error")).toContainText("BUSY");
  await expect(page.getByTestId("map-error")).toContainText("fn=pwm0");
  await expect(page.getByTestId("fn-edit-0")).toHaveAttribute("data-device-flagged", "true");
  await page.getByTestId("fn-edit-force").check();
  await page.getByTestId("fn-edit-apply").click();
  await expect(page.getByTestId("map-change-pwm0")).toHaveText("fn=pwm0 state=changed");
  expect(await mockSent(page)).toContain("map commit force");
});

test("a pin the Output tab made an output is taken by an instance", async ({ page }) => {
  await openEditor(page);
  // The rig map of the mock device has GP5 as an output.
  await addInstance(page, "pwm");
  await page.getByTestId("fn-edit-pin-0-out").fill("GP5");
  await page.getByTestId("fn-edit-apply").click();
  await expect(page.getByTestId("map-change-pwm0")).toHaveText("fn=pwm0 state=added");
  await expect(page.getByTestId("map-error")).toHaveCount(0);
});

test("autostart, period and buffer reach the draft and a kind without them hides them", async ({ page }) => {
  await openEditor(page);
  await addInstance(page, "servo");
  await page.getByTestId("fn-edit-pin-0-out").fill("GP21");
  await page.getByTestId("fn-edit-autostart-0").check();
  await page.getByTestId("fn-edit-period-0").fill("20000000");
  await page.getByTestId("fn-edit-apply").click();
  await expect(page.getByTestId("map-change-servo0")).toHaveText("fn=servo0 state=added");
  expect(await stagedDraft(page)).toContain("[fn.servo0];kind=servo;autostart=true;period_ns=20000000;pin=GP21");
  await expect(page.getByTestId("fn-row-running-servo0")).toHaveText("yes");
  await addInstance(page, "uart");
  await expect(page.getByTestId("fn-edit-autostart-1")).toHaveCount(0);
  await expect(page.getByTestId("fn-edit-period-1")).toHaveCount(0);
  await addInstance(page, "spi");
  await expect(page.getByTestId("fn-edit-buf-2")).toBeVisible();
  await page.getByTestId("fn-edit-pin-2-sck").fill("GP14");
  await page.getByTestId("fn-edit-buf-2").fill("999");
  await expect(page.getByTestId("fn-edit-issues")).toContainText("The buffer must be a whole number of KB, 1 to 192.");
});

test("Discard throws the edits away and reads the device again", async ({ page }) => {
  await openEditor(page);
  await page.getByTestId("map-apply-file").click();
  await expect(page.getByTestId("map-change-servo0")).toBeVisible();
  await page.getByTestId("fn-edit-pin-0-out").fill("GP1");
  await addInstance(page, "pwm");
  await expect(page.getByTestId("fn-edit-dirty")).toBeVisible();
  await page.getByTestId("fn-edit-reload").click();
  await expect(page.getByTestId("fn-edit-dirty")).toHaveCount(0);
  await expect(page.getByTestId("fn-edit-pin-0-out")).toHaveValue("GP20");
  await expect(page.getByTestId("fn-edit-2")).toHaveCount(0);
});

test("the editor opens with the settings the device reads back and applies them as unchanged", async ({ page }) => {
  await openEditor(page);
  await setMapFileDraft(page, [
    "version=3",
    "[fn.servo0]", "kind=servo", "pin=GP8", "autostart=true", "period_ns=15000000", "",
    "[fn.spi0]", "kind=spi", "sck=GP2", "mosi=GP3", "buf=4", "",
    "[fn.pwm1]", "kind=pwm", "pin=GP10",
  ]);
  await page.getByTestId("map-apply-file").click();
  await expect(page.getByTestId("map-change-servo0")).toBeVisible();
  await page.getByTestId("fn-edit-reload").click();
  // The stored values are the draft's: autostart on and the period of servo0, the buffer of spi0.
  await expect(page.getByTestId("fn-edit-autostart-0")).toBeChecked();
  await expect(page.getByTestId("fn-edit-period-0")).toHaveValue("15000000");
  await expect(page.getByTestId("fn-edit-buf-1")).toHaveValue("4");
  // A stored 0 is an empty field, not an issue.
  await expect(page.getByTestId("fn-edit-autostart-2")).not.toBeChecked();
  await expect(page.getByTestId("fn-edit-issues")).toHaveCount(0);
  // No note that Apply would put the device defaults in place of what the device holds.
  await expect(page.getByTestId("fn-edit-unreported-note")).toHaveCount(0);
  // servo0 runs (autostart), and applying what was read changes nothing, so no force is needed.
  await expect(page.getByTestId("fn-row-running-servo0")).toHaveText("yes");
  await page.getByTestId("fn-edit-apply").click();
  for (const id of ["servo0", "spi0", "pwm1"]) {
    await expect(page.getByTestId(`map-change-${id}`)).toHaveText(`fn=${id} state=unchanged`);
  }
  await expect(page.getByTestId("map-error")).toHaveCount(0);
  expect(await mockSent(page)).not.toContain("map commit force");
});
