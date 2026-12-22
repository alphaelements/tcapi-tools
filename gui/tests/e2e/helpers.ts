import { expect, type Page } from "@playwright/test";
import { gpToCh } from "../../src/lib/pins";

// The mock device exposes its state for assertions (see mock-device.ts).
export interface MockState {
  connected: boolean;
  subscribed: boolean;
  outputs: number;
  inputs: number;
  tsArmed: boolean;
  deviceNumber: number;
}

export async function gotoMock(page: Page): Promise<void> {
  await page.goto("/?mock=1");
  // Auto-scan on launch lists all three mock devices.
  await expect(page.getByText("Tcapi-DIO #42")).toBeVisible();
}

export async function connect(page: Page): Promise<void> {
  await gotoMock(page);
  await page.getByText("Tcapi-DIO #42").dblclick();
  await expect(page.getByText("Connected", { exact: true })).toBeVisible();
}

/** Double-click the device card whose label is `text` (e.g. "Tcapi-DIO #43"). */
export async function connectTo(page: Page, text: string): Promise<void> {
  await page.getByText(text, { exact: true }).dblclick();
  await expect(page.getByText("Connected", { exact: true })).toBeVisible();
}

/** Type a line into the command-log console and press Enter. */
export async function sendRaw(page: Page, command: string): Promise<void> {
  const input = page.getByPlaceholder(/type a command/);
  await input.fill(command);
  await input.press("Enter");
}

/**
 * An external master starts (period in ticks) or stops (`null`) sending sync
 * pulses on the bus of the connected mock device (see mock-device.ts).
 */
export async function syncTrain(page: Page, periodTick: number | null): Promise<void> {
  await page.evaluate(
    (p) =>
      (window as unknown as { __TCAPI_MOCK__: { syncTrain: (p: number | null) => void } })
        .__TCAPI_MOCK__.syncTrain(p),
    periodTick,
  );
}

/**
 * Freeze the mock device's virtual clock (`true`) and move it by hand with
 * `advanceMs`, or let it follow the wall clock again (`false`).
 */
export async function freezeClock(page: Page, frozen: boolean): Promise<void> {
  await page.evaluate(
    (f) =>
      (window as unknown as { __TCAPI_MOCK__: { freezeClock: (f: boolean) => void } })
        .__TCAPI_MOCK__.freezeClock(f),
    frozen,
  );
}

/** Move the frozen virtual clock of the mock device forward. */
export async function advanceMs(page: Page, ms: number): Promise<void> {
  await page.evaluate(
    (n) =>
      (window as unknown as { __TCAPI_MOCK__: { advanceMs: (n: number) => void } })
        .__TCAPI_MOCK__.advanceMs(n),
    ms,
  );
}

/** The commands the mock device was sent so far (wire lines, oldest first). */
export async function mockSent(page: Page): Promise<string[]> {
  return page.evaluate(
    () =>
      (window as unknown as { __TCAPI_MOCK__: { sent: string[] } }).__TCAPI_MOCK__.sent.slice(),
  );
}

/** Make the next `map check` / `map commit` fail once with an injected error. */
export async function injectMapFault(
  page: Page,
  fault: "map_no_resource" | "map_bad_map" | "map_busy",
): Promise<void> {
  await page.evaluate(
    (f) =>
      (window as unknown as { __TCAPI_MOCK__: { injectMapFault: (f: string) => void } })
        .__TCAPI_MOCK__.injectMapFault(f),
    fault,
  );
}

/**
 * The map file the next Apply map.toml reads instead of the canned sample: one
 * item per entry (`version=3`, `[fn.<id>]`, `kind=...`, `""` between sections).
 */
export async function setMapFileDraft(page: Page, draft: string[]): Promise<void> {
  await page.evaluate(
    (d) =>
      ((window as unknown as { __TCAPI_MOCK__: { mapFileDraft: string[] } }).__TCAPI_MOCK__.mapFileDraft = d),
    draft,
  );
}

/** What the parallel inputs of a shift register instance hold (`0x<hex>`). */
export async function driveShiftInput(page: Page, id: string, value: string): Promise<void> {
  await page.evaluate(
    ([i, v]) =>
      (window as unknown as { __TCAPI_MOCK__: { driveShiftInput: (i: string, v: string) => void } })
        .__TCAPI_MOCK__.driveShiftInput(i, v),
    [id, value],
  );
}

/** GPIO Monitor cell for one pin; its title carries the full pin state. */
export function pinCell(page: Page, gp: number) {
  return page.locator(`[title^="GP${gp} (ch${gpToCh(gp)}) ·"]`).first();
}

/** Tooltip of a GPIO Monitor cell: `GPn (chm) · <state>` (the SDK pin_label). */
export function pinTip(gp: number, state: string): RegExp {
  return new RegExp(`^GP${gp} \\(ch${gpToCh(gp)}\\) · ${state}`);
}

/**
 * Toggle switch for output pin `gp` in the right-dock Output tab.
 * `.switch` DOM order while that tab is visible: [0] = GPIO Monitor
 * "Live" (subscribe), [1..12] = output rows GP00..GP11.
 */
export function outputSwitch(page: Page, gp: number) {
  return page.locator(".switch").nth(1 + gp);
}

/** Drive the mock device's output word directly (loopback → inputs). */
export async function pulse(page: Page, values: number): Promise<void> {
  await page.evaluate(
    (v) =>
      (window as unknown as { __TCAPI_MOCK__: { pulse: (n: number) => void } })
        .__TCAPI_MOCK__.pulse(v),
    values,
  );
}

export async function mockState(page: Page): Promise<MockState> {
  return page.evaluate(
    () =>
      (window as unknown as { __TCAPI_MOCK__: { state: MockState } })
        .__TCAPI_MOCK__.state,
  );
}

export async function mockFiles(page: Page): Promise<Record<string, string>> {
  return page.evaluate(
    () =>
      (window as unknown as { __TCAPI_MOCK__: { files: Record<string, string> } })
        .__TCAPI_MOCK__.files,
  );
}

export async function setForceOverflow(page: Page, on: boolean): Promise<void> {
  await page.evaluate(
    (v) =>
      ((window as unknown as { __TCAPI_MOCK__: { forceOverflow: boolean } })
        .__TCAPI_MOCK__.forceOverflow = v),
    on,
  );
}

/** Switch the right dock to a tab: Output / Pin Map / Pattern / Timestamp / Sync / Functions. */
export async function dockTab(page: Page, name: string): Promise<void> {
  await page.getByRole("button", { name, exact: true }).click();
}

/** The command-log line entries (text of each line, oldest first). */
export function logLine(page: Page, text: string | RegExp) {
  return page.locator("div").filter({ hasText: text }).last();
}

/** Hang an I2C register device on the bus of the mock device (none by default: every address NAKs). */
export async function i2cTarget(page: Page, addr: number, regs: number[] = []): Promise<void> {
  await page.evaluate(
    ([a, r]) =>
      (window as unknown as { __TCAPI_MOCK__: { i2cTarget: (a: number, r: number[]) => void } })
        .__TCAPI_MOCK__.i2cTarget(a as number, r as number[]),
    [addr, regs] as const,
  );
}

/** A peer sends `data` (and `bad` frames with a low stop bit) to the RX pin of a UART instance. */
export async function uartPeer(page: Page, id: string, data: number[], bad = 0): Promise<void> {
  await page.evaluate(
    ([i, d, b]) =>
      (window as unknown as { __TCAPI_MOCK__: { uartPeer: (i: string, d: number[], b: number) => void } })
        .__TCAPI_MOCK__.uartPeer(i as string, d as number[], b as number),
    [id, data, bad] as const,
  );
}
