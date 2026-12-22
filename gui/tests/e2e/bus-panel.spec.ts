// GUI E2E coverage for the Buses tab: configure and drive the SPI, I2C and UART
// instances of the map against the mock device (a looped-back SPI target, I2C
// register devices and UART peers the test hangs on the wires).
import { expect, test, type Page } from "@playwright/test";
import { connect, dockTab, i2cTarget, mockSent, setMapFileDraft, uartPeer } from "./helpers";

const PINS = ["version=3", "[pins]", ""];

/// Apply a map file with these `[fn.*]` sections and open the Buses tab.
async function withInstances(page: Page, sections: string[][]) {
  await connect(page);
  await dockTab(page, "Functions");
  await setMapFileDraft(page, [...PINS, ...sections.flatMap((s, i) => (i === 0 ? s : ["", ...s]))]);
  await page.getByTestId("map-apply-file").click();
  await expect(page.getByTestId("map-error")).toHaveCount(0);
  await dockTab(page, "Buses");
}

const SPI = ["[fn.s0]", "kind=spi", "sck=GP2", "mosi=GP3", "miso=GP4", "cs=GP5,GP6"];
const I2C = ["[fn.i0]", "kind=i2c", "sda=GP11", "scl=GP12"];
const UART = ["[fn.u0]", "kind=uart", "tx=GP9", "rx=GP10"];

const logRows = (page: Page) => page.getByTestId("bus-log-row");

test("the Buses tab says so when the map has no bus instance", async ({ page }) => {
  await connect(page);
  await dockTab(page, "Buses");
  await expect(page.getByTestId("bus-count")).toHaveText("0");
  await expect(page.getByTestId("bus-none")).toContainText("Add one in the Functions tab");
});

test("an spi instance is configured, then a frame goes out and comes back", async ({ page }) => {
  await withInstances(page, [SPI]);
  await expect(page.getByTestId("bus-count")).toHaveText("1");
  await expect(page.getByTestId("bus-s0")).toContainText("sck=GP2");
  // Nothing is configured yet: the device says so.
  await page.getByTestId("spi-tx-s0").fill("a5 5a");
  await page.getByTestId("spi-rx-s0").fill("2");
  await page.getByTestId("spi-xfer-s0").click();
  await expect(logRows(page).last()).toContainText("NOT_RUNNING");
  await expect(logRows(page).last()).toHaveAttribute("data-dir", "error");

  await page.getByTestId("spi-mode-s0").fill("0");
  await page.getByTestId("spi-hz-s0").fill("1000000");
  await page.getByTestId("spi-cfg-s0").click();
  await expect(logRows(page).last()).toHaveText(/spi cfg: hz=986842 half_period_ns=507 cs_setup_ns=1520 cs_hold_ns=507/);
  await page.getByTestId("spi-cs-s0").fill("1");
  await page.getByTestId("spi-xfer-s0").click();
  await expect(logRows(page).last()).toContainText("a5 5a");
  await expect(logRows(page).last()).toHaveAttribute("data-dir", "rx");
  const sent = await mockSent(page);
  expect(sent).toContain("spi cfg s0 mode=0 hz=1000000");
  expect(sent).toContain("spi xfer s0 cs=1 tx=a55a rx=2");
});

test("a field that is not a number is told before anything is sent, a refusal is shown as the device says it", async ({ page }) => {
  await withInstances(page, [SPI]);
  const before = (await mockSent(page)).length;
  await page.getByTestId("spi-hz-s0").fill("fast");
  await page.getByTestId("spi-cfg-s0").click();
  await expect(logRows(page).last()).toContainText("hz must be a whole number");
  expect((await mockSent(page)).length).toBe(before);
  await page.getByTestId("spi-hz-s0").fill("999");
  await page.getByTestId("spi-cfg-s0").click();
  await expect(logRows(page).last()).toContainText("device error: BAD_PARAM");
  await page.getByTestId("spi-hz-s0").fill("");
  await page.getByTestId("spi-tx-s0").fill("");
  await page.getByTestId("spi-xfer-s0").click();
  await expect(logRows(page).last()).toContainText("give bytes to send (tx), bytes to read (rx), or both");
});

test("an i2c register device is written, read back through a repeated start and found by a scan", async ({ page }) => {
  await withInstances(page, [I2C]);
  await i2cTarget(page, 0x50);
  await page.getByTestId("i2c-cfg-i0").click();
  await expect(logRows(page).last()).toContainText("hz=100000 scl_low_ns=5000 scl_high_ns=5000");

  await page.getByTestId("i2c-op-i0").selectOption("write");
  await page.getByTestId("i2c-addr-i0").fill("0x50");
  await page.getByTestId("i2c-tx-i0").fill("10 aa bb cc");
  await page.getByTestId("i2c-run-i0").click();
  await expect(logRows(page).last()).toContainText("wrote=4 len=0");

  await page.getByTestId("i2c-op-i0").selectOption("write_read");
  await page.getByTestId("i2c-tx-i0").fill("10");
  await page.getByTestId("i2c-rx-i0").fill("3");
  await page.getByTestId("i2c-run-i0").click();
  await expect(logRows(page).last()).toContainText("aa bb cc");
  await expect(logRows(page).last()).toHaveAttribute("data-dir", "rx");

  await page.getByTestId("i2c-scan-i0").click();
  await expect(page.getByTestId("i2c-found-i0")).toHaveText("0x50");
  const sent = await mockSent(page);
  expect(sent).toContain("i2c write i0 addr=0x50 tx=10aabbcc");
  expect(sent).toContain("i2c write_read i0 addr=0x50 tx=10 rx=3");
});

test("an i2c address nobody answers is a NAK that says where, and a scan finds nothing", async ({ page }) => {
  await withInstances(page, [I2C]);
  await page.getByTestId("i2c-cfg-i0").click();
  await page.getByTestId("i2c-op-i0").selectOption("read");
  await page.getByTestId("i2c-addr-i0").fill("0x51");
  await page.getByTestId("i2c-rx-i0").fill("1");
  await page.getByTestId("i2c-run-i0").click();
  await expect(logRows(page).last()).toContainText("NAK (no acknowledge at addr_r)");
  await page.getByTestId("i2c-scan-i0").click();
  await expect(page.getByTestId("i2c-found-i0")).toHaveText("no device answered");
  // Each transaction asks for what it needs.
  await page.getByTestId("i2c-op-i0").selectOption("write");
  await page.getByTestId("i2c-tx-i0").fill("");
  await page.getByTestId("i2c-run-i0").click();
  await expect(logRows(page).last()).toContainText("give bytes to write (tx)");
});

test("a uart is configured, sends text and tells when the last stop bit is out", async ({ page }) => {
  await withInstances(page, [UART]);
  await page.getByTestId("uart-baud-u0").fill("115200");
  await page.getByTestId("uart-cfg-u0").click();
  await expect(logRows(page).last()).toContainText("baud=115199 error_ppm=-8 format=8n1 tx=true rx=true");
  await page.getByTestId("uart-data-u0").fill("Hi");
  await page.getByTestId("uart-send-u0").click();
  await expect(page.getByTestId("bus-log")).toContainText("2 bytes queued");
  await expect(page.getByTestId("bus-log")).toContainText("uart send: the last stop bit is out");
  expect(await mockSent(page)).toContain("uart send u0 tx=4869");
});

test("a uart receives what the peer sends once its receive is on, and shows a framing error", async ({ page }) => {
  await withInstances(page, [UART]);
  await page.getByTestId("uart-baud-u0").fill("1000000");
  await page.getByTestId("uart-cfg-u0").click();
  // Nothing arrives while the receive is off.
  await uartPeer(page, "u0", [0x41]);
  await page.getByTestId("uart-rx-u0").check();
  await expect(page.getByTestId("uart-rx-u0")).toBeChecked();
  await uartPeer(page, "u0", [0x48, 0x69]);
  await expect(page.getByTestId("bus-log")).toContainText("48 69  Hi");
  await expect(page.getByTestId("bus-log")).not.toContainText("41  A");
  await uartPeer(page, "u0", [0x42], 2);
  await expect(page.getByTestId("bus-log")).toContainText("uart rx: 2 frames with a framing error");
  expect(await mockSent(page)).toContain("uart rx u0 on");
  await page.getByTestId("uart-rx-u0").uncheck();
  await expect(page.getByTestId("uart-rx-u0")).not.toBeChecked();
  expect(await mockSent(page)).toContain("uart rx u0 off");
});

test("the log can be cleared", async ({ page }) => {
  await withInstances(page, [SPI]);
  await page.getByTestId("spi-cfg-s0").click();
  await expect(logRows(page)).toHaveCount(1);
  await page.getByTestId("bus-log-clear").click();
  await expect(logRows(page)).toHaveCount(0);
});

test("an instance added in the Functions tab shows up in the Buses tab with its card", async ({ page }) => {
  await connect(page);
  await dockTab(page, "Functions");
  await page.getByTestId("fn-edit-kind").selectOption("uart");
  await page.getByTestId("fn-edit-add").click();
  await page.getByTestId("fn-edit-pin-0-tx").fill("GP9");
  await page.getByTestId("fn-edit-pin-0-rx").fill("GP10");
  await page.getByTestId("fn-edit-apply").click();
  await expect(page.getByTestId("map-change-uart0")).toBeVisible();
  await dockTab(page, "Buses");
  await expect(page.getByTestId("bus-uart0")).toContainText("tx=GP9 rx=GP10");
});

test("each card states the limits the controller answered", async ({ page }) => {
  await withInstances(page, [SPI, I2C, UART]);
  await expect(page.getByTestId("bus-limits-s0")).toContainText("clock 1000 to 18750000 Hz, mode 0 to 3, word 1 to 32 bits, up to 4 chip selects");
  await expect(page.getByTestId("bus-limits-s0")).toContainText("frame up to 256 bytes");
  await expect(page.getByTestId("bus-limits-i0")).toContainText("address 0x08 to 0x77");
  await expect(page.getByTestId("bus-limits-u0")).toContainText("baud 300 to 1000000 (default 115200), format 8n1");
});

test("an i2c address outside 0x08 to 0x77 is told and never sent", async ({ page }) => {
  await withInstances(page, [I2C]);
  await page.getByTestId("i2c-cfg-i0").click();
  const before = (await mockSent(page)).length;
  await page.getByTestId("i2c-op-i0").selectOption("read");
  await page.getByTestId("i2c-rx-i0").fill("1");
  for (const addr of ["0x78", "0x100", "0x07"]) {
    await page.getByTestId("i2c-addr-i0").fill(addr);
    await page.getByTestId("i2c-run-i0").click();
    await expect(logRows(page).last()).toContainText("is outside 0x08 to 0x77");
  }
  expect((await mockSent(page)).length).toBe(before);
  await page.getByTestId("i2c-addr-i0").fill("0x77");
  await page.getByTestId("i2c-run-i0").click();
  await expect(logRows(page).last()).toContainText("NAK");
});

test("a uart card totals what was lost and the framing errors, per instance", async ({ page }) => {
  await withInstances(page, [UART]);
  await page.getByTestId("uart-baud-u0").fill("1000000");
  await page.getByTestId("uart-cfg-u0").click();
  await page.getByTestId("uart-rx-u0").check();
  await expect(page.getByTestId("uart-loss-u0")).toHaveText(/lost 0 bytes, 0 framing errors/);
  await uartPeer(page, "u0", [0x42], 2);
  await uartPeer(page, "u0", [0x43], 1);
  await expect(page.getByTestId("uart-loss-u0")).toHaveText(/lost 0 bytes, 3 framing errors/);
  await expect(page.getByTestId("uart-loss-u0")).toHaveAttribute("data-lossy", "true");
});
