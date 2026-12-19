// GUI E2E coverage for the event stream (`subscribe on`, `! TS` blocks): the
// waveform follows the decoded events, and a loss is told to the user.
import { expect, test } from "@playwright/test";
import { connect, mockSent, pinCell, pinTip, pulse } from "./helpers";

test("the GUI subscribes with subscribe on and the blocks reach the pins", async ({ page }) => {
  await connect(page);
  expect(await mockSent(page)).toContain("subscribe on");
  // Loopback: output GP0 drives input GP12; the block carries the edge.
  await pulse(page, 0x1);
  await expect(pinCell(page, 12)).toHaveAttribute("title", pinTip(12, "INPUT · HIGH"), { timeout: 4000 });
  await pulse(page, 0x0);
  await expect(pinCell(page, 12)).toHaveAttribute("title", pinTip(12, "INPUT · LOW"), { timeout: 4000 });
});

test("a lost block is told to the user until dismissed", async ({ page }) => {
  await connect(page);
  await expect(page.getByTestId("stream-loss")).toHaveCount(0);
  await page.evaluate(() =>
    (
      window as unknown as { __TCAPI_MOCK__: { emitStreamLoss: (l: object) => void } }
    ).__TCAPI_MOCK__.emitStreamLoss({
      kind: "seq_gap",
      stream: "inputs",
      expected: 1,
      got: 3,
      missing: 2,
    }),
  );
  await expect(page.getByTestId("stream-loss")).toContainText("Input events were lost");
  await expect(page.getByTestId("stream-loss")).toContainText("2 blocks");
  await page.getByTestId("stream-loss-dismiss").click();
  await expect(page.getByTestId("stream-loss")).toHaveCount(0);
});

test("an overflow of the host's queue reports the events dropped", async ({ page }) => {
  await connect(page);
  await page.evaluate(() =>
    (
      window as unknown as { __TCAPI_MOCK__: { emitStreamLoss: (l: object) => void } }
    ).__TCAPI_MOCK__.emitStreamLoss({ kind: "overflow", pushes: 5, events: 640 }),
  );
  await expect(page.getByTestId("stream-loss-events")).toHaveText(" (640 events)");
});
