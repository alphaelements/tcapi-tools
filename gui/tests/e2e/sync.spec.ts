// GUI E2E coverage for `sync *` (multi-device time sync,
// protocol/golden/sync.txt): the Sync tab shows every item of `sync status`,
// the raw command console reaches the same commands, and two units connected
// in turn keep independent state. The mock device models one unit's servo
// against an ideal clock; an external master is `syncTrain`.
import { expect, test } from "@playwright/test";
import { advanceMs, connect, connectTo, dockTab, freezeClock, gotoMock, sendRaw, syncTrain } from "./helpers";

const ITEMS = [
  "state", "gen", "freq_ppm", "residual_tick", "holdover_ms", "period_tick", "seen_tick", "start",
];

test("the Sync tab shows every item of sync status", async ({ page }) => {
  await connect(page);
  await dockTab(page, "Sync");
  for (const item of ITEMS) await expect(page.getByTestId(`sync-item-${item}`)).toBeVisible();
  await expect(page.getByTestId("sync-state")).toHaveText("unsynced");
  await expect(page.getByTestId("sync-item-period_tick")).toHaveText("150000");
  await expect(page.getByTestId("sync-item-start")).toHaveText("idle");
  // start_reason is only there when a start was dropped.
  await expect(page.getByTestId("sync-item-start_reason")).toHaveCount(0);
});

test("master: prepare, start and the servo locks on its own pulses", async ({ page }) => {
  await connect(page);
  await freezeClock(page, true);
  await dockTab(page, "Sync");
  await page.getByTestId("sync-master").click();
  await expect(page.getByTestId("sync-state")).toHaveText("unsynced");
  await page.getByRole("button", { name: "Start", exact: true }).click();
  await expect(page.getByTestId("sync-state")).toHaveText("acquiring");
  await expect(page.getByTestId("sync-item-gen")).toHaveText("1");
  // 33 pulses of 1 ms.
  await advanceMs(page, 20);
  await page.getByRole("button", { name: "Refresh" }).click();
  await expect(page.getByTestId("sync-state")).toHaveText("acquiring");
  await expect(page.getByTestId("sync-item-seen_tick")).toHaveText("150000");
  await advanceMs(page, 30);
  await page.getByRole("button", { name: "Refresh" }).click();
  await expect(page.getByTestId("sync-state")).toHaveText("locked");
  await page.getByTestId("sync-stop").click();
  await page.getByTestId("sync-disarm").click();
  await expect(page.getByTestId("sync-state")).toHaveText("unsynced");
});

test("slave: an external master's train locks it, then holds over, then lets go", async ({ page }) => {
  await connect(page);
  await freezeClock(page, true);
  await dockTab(page, "Sync");
  await page.getByTestId("sync-arm").click();
  await expect(page.getByTestId("sync-state")).toHaveText("acquiring");
  await syncTrain(page, 150_000);
  await advanceMs(page, 50);
  await page.getByRole("button", { name: "Refresh" }).click();
  await expect(page.getByTestId("sync-state")).toHaveText("locked");
  await syncTrain(page, null);
  await advanceMs(page, 10);
  await page.getByRole("button", { name: "Refresh" }).click();
  await expect(page.getByTestId("sync-state")).toHaveText("holdover");
  await expect(page.getByTestId("sync-item-holdover_ms")).toHaveText("11");
  // Past the 222 ms guarantee the servo is unsynced again.
  await advanceMs(page, 300);
  await page.getByRole("button", { name: "Refresh" }).click();
  await expect(page.getByTestId("sync-state")).toHaveText("unsynced");
});

test("a refused sync command shows the device's error and keeps the status", async ({ page }) => {
  await connect(page);
  await dockTab(page, "Sync");
  // `sync start` needs `sync master` first (protocol/golden/sync.txt).
  await page.getByRole("button", { name: "Start", exact: true }).click();
  await expect(page.getByTestId("sync-error")).toContainText("SYNC_STATE");
  await expect(page.getByTestId("sync-state")).toHaveText("unsynced");
});

test("the period is checked against the device's range before it is sent", async ({ page }) => {
  await connect(page);
  await dockTab(page, "Sync");
  await page.getByTestId("sync-period-input").fill("999");
  await expect(page.getByTestId("sync-set-period")).toBeDisabled();
  await expect(page.getByTestId("sync-master")).toBeDisabled();
  await page.getByTestId("sync-period-input").fill("15000");
  await page.getByTestId("sync-set-period").click();
  await expect(page.getByTestId("sync-item-period_tick")).toHaveText("15000");
});

test("sync status over the console is the removed sync count's replacement", async ({ page }) => {
  await connect(page);
  await sendRaw(page, "sync count");
  await expect(page.getByText("ERR UNKNOWN_CMD", { exact: true }).last()).toBeVisible();
  await sendRaw(page, "sync status");
  await expect(page.getByText(/^OK state=unsynced gen=0 freq_ppm=\+0\.0000 /).last()).toBeVisible();
});

test("two devices connected in turn each keep their own, independent sync state", async ({
  page,
}) => {
  await connect(page); // Tcapi-DIO #42, master role
  await sendRaw(page, "sync master");
  await sendRaw(page, "sync start");
  await sendRaw(page, "sync status");
  await expect(page.getByText(/^OK state=(acquiring|locked) gen=1 /).last()).toBeVisible();

  await page.getByRole("button", { name: "Disconnect" }).click();
  await expect(page.getByText("Disconnected", { exact: true })).toBeVisible();

  // Second unit: never touched by #42's session, starts fully unsynced -- a
  // master-only transition left over from #42 would otherwise still answer.
  await connectTo(page, "Tcapi-DIO #43");
  await sendRaw(page, "sync start");
  await expect(page.getByText("ERR SYNC_STATE", { exact: true }).last()).toBeVisible();
  await sendRaw(page, "sync status");
  await expect(page.getByText(/^OK state=unsynced gen=0 /).last()).toBeVisible();
});

test("auto-scan lists a second healthy unit for multi-device scenarios", async ({ page }) => {
  await gotoMock(page);
  await expect(page.getByText("Tcapi-DIO #43")).toBeVisible();
});
