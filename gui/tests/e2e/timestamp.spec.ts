import { expect, test } from "@playwright/test";
import { advanceMs, connect, dockTab, freezeClock, mockFiles, mockSent, pulse, sendRaw, setForceOverflow, syncTrain } from "./helpers";

// Edges are injected with pulse() (mock loopback: output word → inputs),
// since the Output tab controls are hidden while the Timestamp tab is open.

async function armAndPulse(page: import("@playwright/test").Page) {
  await dockTab(page, "Timestamp");
  await page.getByRole("button", { name: "Arm", exact: true }).click();
  await expect(page.getByText("ARMED", { exact: true })).toBeVisible();
  await pulse(page, 0xfff); // rising on every loopback input
  await page.waitForTimeout(50);
}

test("arm → capture shows rows and statistics", async ({ page }) => {
  await connect(page);
  await armAndPulse(page);
  await pulse(page, 0); // falling — filtered out by the default rising arm
  await page.getByRole("button", { name: "Capture" }).click();
  // The protocol answers at most 63 events per `ts get`; the backend asks
  // for the 512-event capture in protocol-sized chunks.
  await expect(page.getByText("ts get 63", { exact: true }).first()).toBeVisible();
  // Stats grid renders with the captured event.
  await expect(page.getByText("events", { exact: true })).toBeVisible();
  await expect(page.getByText("span", { exact: true })).toBeVisible();
  // The row shows the input word at capture time (12 loopback inputs high:
  // GP12-GP22 and GP26, as a GP-bit word).
  await expect(page.getByText("0x047FF000").first()).toBeVisible();
  await page.getByRole("button", { name: "Disarm" }).click();
  await expect(page.getByText("DISARMED")).toBeVisible();
});

test("edge filter: falling re-arms and captures the falling transition", async ({ page }) => {
  await connect(page);
  await dockTab(page, "Timestamp");
  // Selecting an edge re-arms with that filter.
  await page.getByRole("button", { name: "falling" }).click();
  await expect(page.getByText("ARMED", { exact: true })).toBeVisible();
  // "All inputs" is every non-output DIO pin: GP12-GP22, GP26, GP27.
  await expect(page.getByText(/ts arm 0xc7ff000 falling/).first()).toBeVisible();
  await pulse(page, 0xfff); // rising: filtered out
  await pulse(page, 0); // falling: captured
  await page.getByRole("button", { name: "Capture" }).click();
  await expect(page.getByText("events", { exact: true })).toBeVisible();
});

test("overflow flag raises the red OVERFLOW banner", async ({ page }) => {
  await connect(page);
  await armAndPulse(page);
  await setForceOverflow(page, true);
  await page.getByRole("button", { name: "Capture" }).click();
  await expect(page.getByText(/OVERFLOW — capture buffer full/)).toBeVisible();
  // A clean capture clears the banner again.
  await setForceOverflow(page, false);
  await pulse(page, 0);
  await pulse(page, 0xfff);
  await page.getByRole("button", { name: "Capture" }).click();
  await expect(page.getByText("events", { exact: true })).toBeVisible();
  await expect(page.getByText(/OVERFLOW — capture buffer full/)).toHaveCount(0);
});

test("export JSON and CSV write through the save dialog", async ({ page }) => {
  await connect(page);
  await armAndPulse(page);
  await page.getByRole("button", { name: "Capture" }).click();
  await expect(page.getByText("events", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Export JSON" }).click();
  await expect(page.getByText(/export json: \d+ rows/)).toBeVisible();
  await page.getByRole("button", { name: "Export CSV" }).click();
  await expect(page.getByText(/export csv: \d+ rows/)).toBeVisible();
  const files = await mockFiles(page);
  const json = files["/mock/timestamps.json"];
  const csv = files["/mock/timestamps.csv"];
  expect(json).toBeTruthy();
  expect(JSON.parse(json)).toHaveProperty("overflow");
  expect(JSON.parse(json)).toHaveProperty("events");
  expect(csv).toContain("idx,inputs,time_ticks,time_kind,timestamp_ns");
  const events = JSON.parse(json).events;
  expect(events.length).toBeGreaterThan(0);
  expect(Object.keys(events[0])).toEqual(["idx", "inputs", "time_ticks", "time_kind", "timestamp_ns"]);
  for (const old of ["raw_count", "raw_phase", "sync_active", "reconciled"]) {
    expect(csv).not.toContain(old);
    expect(json).not.toContain(old);
  }
});

test("rows show the time in ticks and the time kind of each event", async ({ page }) => {
  await connect(page);
  await armAndPulse(page);
  await page.getByRole("button", { name: "Capture" }).click();
  const rows = page.getByTestId("ts-row");
  await expect(rows.first()).toBeVisible();
  // No sync lock: the device's own counter, k=0.
  await expect(rows.first()).toHaveAttribute("data-kind", "local");
  await expect(rows.first()).toContainText("local");
  // ts_get is the only capture call (no reconcile path).
  expect((await mockSent(page)).some((c) => c.startsWith("ts get"))).toBe(true);
  await expect(page.getByText("Reconcile")).toHaveCount(0);
});

test("a locked sync servo marks the events global, a held one holdover", async ({ page }) => {
  await connect(page);
  await freezeClock(page, true);
  // This unit is a slave; an external master sends a 1 ms pulse train, and
  // the servo locks after 33 pulses.
  await sendRaw(page, "sync arm");
  await syncTrain(page, 150_000);
  await advanceMs(page, 60);
  await dockTab(page, "Timestamp");
  await page.getByRole("button", { name: "Arm", exact: true }).click();
  await expect(page.getByText("ARMED", { exact: true })).toBeVisible();
  await advanceMs(page, 1);
  await pulse(page, 0xfff);
  await page.getByRole("button", { name: "Capture" }).click();
  await expect(page.getByTestId("ts-row").first()).toHaveAttribute("data-kind", "global");
  // The master goes away: after 4 periods the servo holds over.
  await syncTrain(page, null);
  await advanceMs(page, 10);
  await pulse(page, 0);
  await pulse(page, 0xfff);
  await page.getByRole("button", { name: "Capture" }).click();
  await expect(page.getByTestId("ts-row").first()).toHaveAttribute("data-kind", "holdover");
});

test("arming stops the event stream (it owns the engine) and disarming restores it", async ({ page }) => {
  await connect(page);
  await dockTab(page, "Timestamp");
  await page.getByRole("button", { name: "Arm", exact: true }).click();
  await expect(page.getByText("ARMED", { exact: true })).toBeVisible();
  const sent = await mockSent(page);
  expect(sent.slice(sent.lastIndexOf("subscribe off"))).toEqual(["subscribe off", expect.stringMatching(/^ts arm /)]);
  await page.getByRole("button", { name: "Disarm" }).click();
  await expect(page.getByText("DISARMED")).toBeVisible();
  await expect.poll(async () => (await mockSent(page)).at(-1)).toBe("subscribe on");
});
