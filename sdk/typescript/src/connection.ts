/**
 * High-level typed connection to one Tcapi-DIO device (protocol v2).
 * Mirrors `sdk/rust/src/connection.rs`.
 *
 * Push events are delivered through `on("events" | "loss" | "pattern-done" |
 * "pattern-timeout" | "failsafe")` or `subscribeEvents()`. The SDK owns the device
 * `subscribe` command (R-H4): the subscriber count of the connection going
 * 0 -> 1 sends `subscribe on`, 1 -> 0 sends `subscribe off`, and there is one
 * device subscription per connection fanned out to all subscribers. There is no
 * public `subscribe(bool)`, and `raw()` rejects `subscribe`.
 */

import { EventEmitter } from "node:events";
import {
  discover,
  findByDeviceNumber,
  findByUid,
  selectSoleDevice,
} from "./discovery.js";
import { ErrorCode, SdkError } from "./errors.js";
import { Fields, requireCount, U32_MAX as FIELD_U32_MAX } from "./fields.js";
import {
  bytesToHex,
  checkFnId,
  clkSetCommand,
  clkStartCommand,
  fnIdList,
  mapStageLines,
  parseClkSet,
  parseFnCapsPage,
  parseMapCommit,
  parseFnInstancePage,
  parseMapUsage,
  parsePwmSet,
  parseRunState,
  parseServoSet,
  parseShiftConfig,
  parseShiftRead,
  parseShiftValue,
  pwmSetCommand,
  servoMoveCommand,
  servoSetCommand,
  shiftCfgCommand,
  shiftSetCommand,
  shiftStartCommand,
  type ClkSet,
  type ClkSetResult,
  type ClkStart,
  type FnCaps,
  type FnCapsPage,
  type FnInstance,
  type FnInstancePage,
  type KindUsage,
  type MapChange,
  type PwmSet,
  type PwmSetResult,
  type RunState,
  type ServoSetResult,
  type ServoSpeed,
  type ServoTarget,
  type ShiftCfg,
  type ShiftChange,
  type ShiftConfig,
  type ShiftRead,
  type ShiftStart,
  type ShiftValue,
  type ShiftBlock,
} from "./instance.js";
import {
  burstCommand,
  busXferCommand,
  i2cCfgCommand,
  i2cCommand,
  parseBurstBytes,
  parseBurstCaps,
  parseBurstFree,
  parseBurstRxStarted,
  parseBurstStat,
  parseBurstTxStarted,
  parseI2cCaps,
  parseI2cConfig,
  parseI2cScan,
  parseSeqAborted,
  parseSeqCaps,
  parseSeqStarted,
  parseSeqStatus,
  parseSpiCaps,
  parseSpiConfig,
  parseUartCaps,
  parseUartConfig,
  parseUartQueued,
  parseXferResult,
  seqCommand,
  spiCfgCommand,
  spiXferCommand,
  uartCfgCommand,
  uartSendCommand,
  type BurstBlock,
  type BurstCaps,
  type BurstDone,
  type BurstRxStarted,
  type BurstStat,
  type BurstTxStarted,
  type BusTarget,
  type I2cCaps,
  type I2cCfg,
  type I2cConfig,
  type I2cScan,
  type SeqCaps,
  type SeqDone,
  type SeqOp,
  type SeqStarted,
  type SeqStatus,
  type SpiCaps,
  type SpiCfg,
  type SpiConfig,
  type UartCaps,
  type UartCfg,
  type UartConfig,
  type UartRx,
  type XferResult,
} from "./bus.js";

import { Heartbeat } from "./heartbeat.js";
import * as protocol from "./protocol.js";
import { parseXferDiag, type XferDiag } from "./stream.js";
import { Transport, type PortLike } from "./transport.js";
import {
  type Capabilities,
  type DeviceInfo,
  type EdgeMode,
  type EventBlock,
  type IoState,
  type MapView,
  type Pads,
  type PatternMode,
  type PatternStatus,
  type PatternStep,
  type PushEvent,
  type ResetInfo,
  type SafetyConfig,
  type SafetyState,
  type StreamLoss,
  type SyncStatus,
  type TimestampResult,
  type TsStatus,
  type VersionInfo,
  hex8,
} from "./types.js";

export interface ConnectionEvents {
  /**
   * One decoded `! TS` block of input changes (`subscribe on`). Adding the
   * first listener turns the device subscription on, removing the last one
   * turns it off.
   */
  events: [EventBlock];
  /**
   * The host found events missing from the stream (a gap in the block numbers,
   * an undecodable `! TS` line). Delivered in order, ahead of the block that
   * revealed it.
   */
  loss: [StreamLoss];
  "pattern-done": [{ loops: number }];
  "pattern-timeout": [{ loops: number }];
  /**
   * `! FAILSAFE cause=<wdog|usb>`: the failsafe latch was set (a device with
   * `FEAT_WDOG`). The event can be missed; `safety()` is the source of truth.
   */
  failsafe: [{ cause: "wdog" | "usb" }];
  /** `! TS` shift block (version 2): periodic samples of a `shift_in_per` instance. */
  "shift-samples": [ShiftBlock];
  /** `! SHIFT_CHANGE`: a periodic shift register input changed. */
  "shift-change": [ShiftChange];
  /** `! CLK_DONE fn=<id>`: a counted clock output sent its last pulse. */
  "clk-done": [{ function: string }];
  /** `! SERVO_DONE fn=<id>`: a speed-limited servo move reached its target. */
  "servo-done": [{ function: string }];
  /** `! SEQ_DONE`: an on-board bus sequence ended. */
  "seq-done": [SeqDone];
  /** `! UART_RX`: bytes (or a framing error) received by a UART instance. */
  "uart-rx": [UartRx];
  /** `! UART_TX_DONE fn=<id>`: the last stop bit of a `uartSend` is out. */
  "uart-tx-done": [{ function: string }];
  /** `! BD`: one data block of a receive burst (judge it with a `BurstReceiver`). */
  "burst-data": [BurstBlock];
  /** `! BURST_DONE`: a burst ended. */
  "burst-done": [BurstDone];
  /**
   * A subscription change started by `on` / `off` of "events" failed.
   * With no listener Node throws, so the failure is never silent; use
   * `subscribeEvents()` to get the error from a promise instead.
   */
  error: [SdkError];
}

/** Stops one `subscribeEvents()` subscription; calling it again does nothing. */
export type Unsubscribe = () => Promise<void>;

const U32_MAX = 0xffffffff;

/** Device errors that answer `subscribe on` / `off` definitively (the device did not switch). */
const DEFINITE_ANSWERS: ReadonlySet<ErrorCode> = new Set([
  ErrorCode.Busy,
  ErrorCode.BadCommand,
  ErrorCode.BadParam,
]);

/** A u32 argument of a command line. */
function checkU32(what: string, value: number): number {
  if (!Number.isInteger(value) || value < 0 || value > FIELD_U32_MAX) {
    throw SdkError.invalidArgument(`${what} ${value} is not an unsigned 32-bit integer`);
  }
  return value;
}

/** `0x` + 8 lower-case hex digits, the form of the device's masks. */
function hex32(value: number): string {
  return `0x${hex8(value)}`;
}

export class Connection {
  private readonly transport: Transport;
  private readonly portPath: string;
  /** Untyped on purpose: the typed surface is `on` / `off` / `dispatch`, keyed by `ConnectionEvents`. */
  private readonly emitter = new EventEmitter();
  private readonly subscribers = new Set<(event: PushEvent) => void>();
  /** Subscriber count of the connection: listeners of "events" + `subscribeEvents()` callers. */
  private subscriberCount = 0;
  /** Tail of the queue that orders `subscribe on` / `subscribe off` commands. */
  private subscriptionQueue: Promise<void> = Promise.resolve();
  /**
   * A `subscribe on` / `off` went unanswered: the device may be in either
   * state, so the next `subscribe on` takes the first block as it comes.
   */
  private subscribeUnconfirmed = false;
  private firmware = "";
  /** Heartbeats started on this connection; `close()` ends them. */
  private readonly heartbeats = new Set<Heartbeat>();

  private constructor(transport: Transport, portPath: string) {
    this.transport = transport;
    this.portPath = portPath;
    transport.on("push-event", (event) => this.dispatch(event));
  }

  /** Open a connection to the device at the given serial port path. */
  static async open(port: string): Promise<Connection> {
    return Connection.handshake(await Transport.open(port), port);
  }

  /** Discover devices and connect to the one with the given UID. */
  static async openByUid(uid: string): Promise<Connection> {
    const device = findByUid(await discover(), uid);
    return Connection.open(device.port);
  }

  /** Discover devices and connect to the one with the given device number. */
  static async openByDeviceNumber(n: number): Promise<Connection> {
    const device = findByDeviceNumber(await discover(), n);
    return Connection.open(device.port);
  }

  /** Discover devices and connect to the sole connected device. */
  static async openSoleDevice(): Promise<Connection> {
    const device = selectSoleDevice(await discover());
    return Connection.open(device.port);
  }

  /** Wrap an already-open port (mock tests, custom transports): asserts DTR and checks `version`. */
  static async fromPort(port: PortLike): Promise<Connection> {
    return Connection.handshake(await Transport.attach(port), "");
  }

  /** Issue `version`; anything but `proto=2` is UnsupportedFirmware and closes the port. */
  private static async handshake(transport: Transport, portPath: string): Promise<Connection> {
    const connection = new Connection(transport, portPath);
    try {
      protocol.assertSupportedProtocol(await connection.version());
    } catch (err) {
      await transport.close();
      throw err;
    }
    return connection;
  }

  /** Set the command response timeout in milliseconds (default 2000). */
  setTimeout(timeoutMs: number): void {
    this.transport.timeoutMs = timeoutMs;
  }

  /** Replace the sink for protocol errors without a caller (unknown events); default `console.error`. */
  set logError(sink: (message: string) => void) {
    this.transport.logError = sink;
  }

  // --- device information ---

  /** `version` — firmware and protocol version. */
  async version(): Promise<VersionInfo> {
    const v = protocol.parseVersion(await this.transport.command("version"));
    this.firmware = `${v.major}.${v.minor}.${v.patch}`;
    return v;
  }

  /** `caps` — device capabilities. */
  async caps(): Promise<Capabilities> {
    return protocol.parseCaps(await this.transport.command("caps"));
  }

  /** `info` — device identification (UID, device number); `version` is the `fw=` value seen at open. */
  async info(): Promise<DeviceInfo> {
    const { uid, deviceNumber } = protocol.parseInfo(await this.transport.command("info"));
    return { uid, deviceNumber, port: this.portPath, version: this.firmware };
  }

  /** `devnum <n>` — set the device number (0-254; 255 unassigns). */
  async setDeviceNumber(n: number): Promise<void> {
    if (!Number.isInteger(n) || n < 0 || n > 255) {
      throw SdkError.invalidArgument(`device number ${n} is outside 0-255`);
    }
    await this.transport.command(`devnum ${n}`);
  }

  /** `ping <value>` — returns the echoed value; a different `pong` is a parse error. */
  async ping(value: number): Promise<number> {
    if (!Number.isInteger(value) || value < 0 || value > U32_MAX) {
      throw SdkError.invalidArgument(`ping value ${value} is not an unsigned 32-bit integer`);
    }
    const pong = protocol.parsePong(await this.transport.command(`ping ${value}`));
    if (pong !== value) throw SdkError.parse(`ping ${value} was answered with pong=${pong}`);
    return pong;
  }

  // --- digital I/O ---

  /** `read` — current input levels (physical GP bits). */
  async read(): Promise<number> {
    return protocol.parseRead(await this.transport.command("read"));
  }

  /** `write <values> <mask>` — set outputs (only masked bits change). */
  async write(values: number, mask: number): Promise<void> {
    await this.transport.command(protocol.writeCommand(values, mask));
  }

  /** `state` — input and output levels. */
  async state(): Promise<IoState> {
    return protocol.parseState(await this.transport.command("state"));
  }

  // --- pin map ---

  /**
   * `map get` — the digital I/O part of the current map (validated) and the
   * number of function instances.
   */
  async mapGet(): Promise<MapView> {
    return protocol.parseMap(await this.transport.command("map get"));
  }

  /** `map save` — persist the current map to flash. */
  async mapSave(): Promise<void> {
    await this.transport.command("map save");
  }

  /** `map default` — reset to the default map (Busy while a pattern runs). */
  async mapDefault(): Promise<void> {
    await this.transport.command("map default");
  }

  // --- pattern ---

  /**
   * One `pattern add` line (atomic on the device); returns the new total.
   * The steps must fit one 256-byte line — use `patternLoad` for more.
   */
  async patternAdd(steps: readonly PatternStep[]): Promise<number> {
    const lines = protocol.patternAddCommands(steps);
    if (lines.length > 1) {
      throw SdkError.invalidArgument(
        `${steps.length} steps do not fit one ${protocol.MAX_LINE_BYTES}-byte pattern add line; use patternLoad`,
      );
    }
    return protocol.parsePatternTotal(await this.transport.command(lines[0]));
  }

  /**
   * `pattern reset`, then `pattern add` in as many chunks as needed (each at
   * most 256 bytes). Every step is validated before anything is sent. Returns
   * the final total.
   */
  async patternLoad(steps: readonly PatternStep[]): Promise<number> {
    const lines = protocol.patternAddCommands(steps);
    await this.patternReset();
    let total = 0;
    for (const line of lines) {
      total = protocol.parsePatternTotal(await this.transport.command(line));
    }
    return total;
  }

  /**
   * `pattern run` — `once` plays one pass (the repeat is ignored); `loop`
   * needs a repeat of 1-65535. Completion arrives as a `pattern-done` event.
   */
  async patternRun(mode: PatternMode, repeat = 1): Promise<void> {
    await this.transport.command(protocol.patternRunCommand(mode, repeat));
  }

  /** `pattern stop` — NotRunning when nothing runs; loaded steps stay. */
  async patternStop(): Promise<void> {
    await this.transport.command("pattern stop");
  }

  /** `pattern status`. */
  async patternStatus(): Promise<PatternStatus> {
    return protocol.parsePatternStatus(await this.transport.command("pattern status"));
  }

  /** `pattern reset` — abort any run, clear the buffer, return to idle. USB stays up. */
  async patternReset(): Promise<void> {
    await this.transport.command("pattern reset");
  }

  // --- reset ---

  /**
   * `reset` — reboot the device. The USB port re-enumerates, so this
   * connection must be closed and the device opened again.
   */
  async reset(): Promise<void> {
    await this.transport.command("reset");
  }

  /**
   * `bootsel` — reboot into BOOTSEL mass-storage mode for UF2 reflash. Like
   * `reset`, the connection must be closed afterwards.
   */
  async bootsel(): Promise<void> {
    await this.transport.command("bootsel");
  }

  // --- timestamp ---

  /** `ts arm <mask> <mode>` — a non-zero mask within the input pins. */
  async tsArm(mask: number, mode: EdgeMode): Promise<void> {
    await this.transport.command(protocol.tsArmCommand(mask, mode));
  }

  /**
   * `ts get <max>` — `maxEvents` is 1-63; anything else is refused before
   * sending. Reads the counted response. Times are device ticks
   * (`Capabilities.tickHz` per second) on the time base each event's `kind`
   * names; nothing is corrected on the host. `overflow` is true if the ring
   * overwrote events since the last `ts get`. While `subscribe on` is in effect
   * the device answers `Busy`.
   */
  async tsGet(maxEvents: number): Promise<TimestampResult> {
    const [data, lines] = await this.transport.commandCounted(
      protocol.tsGetCommand(maxEvents),
      maxEvents,
    );
    const { count, overflow } = protocol.parseTsGetHeader(data);
    if (lines.length !== count) {
      throw SdkError.parse(`ts get header says count=${count} but ${lines.length} lines followed`);
    }
    return { events: lines.map((line) => protocol.parseTsEventLine(line)), overflow };
  }

  /** `ts status`. */
  async tsStatus(): Promise<TsStatus> {
    return protocol.parseTsStatus(await this.transport.command("ts status"));
  }

  /** `ts disarm` — disarm capture and discard buffered events. */
  async tsDisarm(): Promise<void> {
    await this.transport.command("ts disarm");
  }

  // --- events ---

  /**
   * Receive every push event. The first subscriber of the connection turns the
   * device subscription on; the returned function removes this subscriber and,
   * for the last one, turns it off. Rejects (and counts nothing) if the device
   * refuses `subscribe on`.
   */
  async subscribeEvents(listener: (event: PushEvent) => void): Promise<Unsubscribe> {
    // Registered before `subscribe on` is acknowledged: the device may push an
    // event right behind the OK.
    this.subscribers.add(listener);
    try {
      await this.acquire();
    } catch (err) {
      this.subscribers.delete(listener);
      throw err;
    }
    let active = true;
    return async () => {
      if (!active) return;
      active = false;
      this.subscribers.delete(listener);
      await this.release();
    };
  }

  /**
   * Listen to an event. Adding the first "events" listener turns the
   * device subscription on, removing the last one turns it off; a failure of
   * that background command is emitted as "error". Use `subscriptionSettled()`
   * to wait for it.
   */
  on<K extends keyof ConnectionEvents>(
    event: K,
    listener: (...args: ConnectionEvents[K]) => void,
  ): this {
    this.emitter.on(event, listener);
    if (event === "events") {
      // A listener whose `subscribe on` failed is dropped again, so its later
      // removal does not release a subscription it never held.
      this.runSubscriptionChange(
        () => this.acquire(),
        () => this.emitter.off(event, listener),
      );
    }
    return this;
  }

  /** Remove a listener added with `on` (see there for "events"). */
  off<K extends keyof ConnectionEvents>(
    event: K,
    listener: (...args: ConnectionEvents[K]) => void,
  ): this {
    const before = this.emitter.listenerCount(event);
    this.emitter.off(event, listener);
    if (event === "events" && this.emitter.listenerCount(event) < before) {
      this.runSubscriptionChange(() => this.release());
    }
    return this;
  }

  /** Resolves when every pending `subscribe on` / `subscribe off` has finished. */
  async subscriptionSettled(): Promise<void> {
    await this.subscriptionQueue;
  }

  // --- sync ---

  /** `sync arm` — prepare as slave. */
  async syncArm(): Promise<void> {
    await this.transport.command("sync arm");
  }

  /**
   * `sync master [<periodTick>]` — prepare as master. Without a period the
   * device's default is used; the accepted range is `caps`
   * `syncPeriodMin..=syncPeriodMax` (the device answers `BadParam` outside it).
   */
  async syncMaster(periodTick?: number): Promise<void> {
    await this.transport.command(protocol.syncMasterCommand(periodTick));
  }

  /** `sync start` — start the sync pulses (master only). */
  async syncStart(): Promise<void> {
    await this.transport.command("sync start");
  }

  /** `sync stop` — stop the sync pulses (master only). */
  async syncStop(): Promise<void> {
    await this.transport.command("sync stop");
  }

  /**
   * `sync status` — servo state, frequency estimate, periods and the fate of
   * the last `sync start_at`.
   */
  async syncStatus(): Promise<SyncStatus> {
    return protocol.parseSyncStatus(await this.transport.command("sync status"));
  }

  /** `sync period` — the pulse period the device expects, in ticks. */
  async syncPeriod(): Promise<number> {
    return protocol.parseSyncPeriod(await this.transport.command(protocol.syncPeriodCommand()));
  }

  /**
   * `sync period <ticks>` — set the expected pulse period (only while
   * unsynced, else `SyncState`). Returns the period now in effect.
   */
  async syncSetPeriod(periodTick: number): Promise<number> {
    return protocol.parseSyncPeriod(
      await this.transport.command(protocol.syncPeriodCommand(periodTick)),
    );
  }

  /**
   * `sync start_at <time> [loop <repeat>]` — run the loaded pattern when the
   * global time reaches `time` (ticks). Needs `Feature.StartAt` and a locked
   * servo; a time that has passed is `SyncStartPast`. A dropped start shows in
   * `syncStatus()`.
   */
  async syncStartAt(time: number | bigint, mode: PatternMode = "once", repeat = 0): Promise<void> {
    await this.transport.command(protocol.syncStartAtCommand(time, mode, repeat));
  }

  /** `sync disarm` — release the sync state (OK in any state). */
  async syncDisarm(): Promise<void> {
    await this.transport.command("sync disarm");
  }

  // --- safety functions ---

  /**
   * `wdog <ms>` — enable (100-10000) or disable (0) the watchdog. CDC only.
   * The watchdog is off after every restart; whoever enables it must keep a
   * heartbeat going (`startHeartbeat`).
   */
  async wdog(ms: number): Promise<void> {
    await this.transport.command(protocol.wdogCommand(ms));
  }

  /**
   * `safety` — the safety state (watchdog, failsafe latch, `usbsafe`, number
   * of exclusive groups). The source of truth for `! FAILSAFE`.
   */
  async safety(): Promise<SafetyState> {
    return protocol.parseSafety(await this.transport.command("safety"));
  }

  /**
   * `failsafe clear` — release the failsafe latch (CDC only). The outputs stay
   * where they are and the watchdog timer restarts.
   */
  async failsafeClear(): Promise<void> {
    await this.transport.command("failsafe clear");
  }

  /**
   * `outputs reset` — put every output at its `def` (the safe state) and stop
   * a running pattern. Always succeeds on the device, also with the latch set.
   */
  async outputsReset(): Promise<void> {
    await this.transport.command("outputs reset");
  }

  /**
   * `excl set <mask>...` — replace all exclusive groups atomically (1-16 masks
   * of at least 2 output pins; CDC only). A violated state is `Exclusive`; a
   * mask with a non-output pin is `BadParam` (the device knows the map).
   */
  async exclSet(masks: readonly number[]): Promise<void> {
    await this.transport.command(protocol.exclSetCommand(masks));
  }

  /** `excl clear` — remove all exclusive groups (CDC only). */
  async exclClear(): Promise<void> {
    await this.transport.command("excl clear");
  }

  /** `excl get` — the masks of the exclusive groups in the order they were set (counted response). */
  async exclGet(): Promise<number[]> {
    const [header, lines] = await this.transport.commandCounted("excl get");
    return protocol.parseExclGet(header, lines);
  }

  /** `usbsafe on|off` — failsafe when the USB link is lost (CDC only). */
  async usbsafe(on: boolean): Promise<void> {
    await this.transport.command(protocol.usbsafeCommand(on));
  }

  /** `rstinfo` — cause and time of the last restart. */
  async rstinfo(): Promise<ResetInfo> {
    return protocol.parseRstinfo(await this.transport.command("rstinfo"));
  }

  /** `pads` — the recorded outputs and the level read back from the pads. */
  async pads(): Promise<Pads> {
    return protocol.parsePads(await this.transport.command("pads"));
  }

  /**
   * Make the device equal to a `safety.toml` (config-files.md section 7, DD-16)
   * and check the result.
   *
   * The commands go out in this order and nothing else: `excl set <masks>` when
   * the configuration has groups, `excl clear` only when it has none,
   * `usbsafe on|off`, `wdog <ms>` (last, so the watchdog cannot trip while the
   * rest is being sent). `excl clear` is never sent before `excl set`: `excl
   * set` replaces atomically, and a failed `excl set` after a clear would leave
   * the device with less protection than before.
   *
   * A value the device would refuse is `InvalidArgument` and nothing is sent.
   * The first error answered by the device stops the apply: later commands are
   * not sent, no read-back is attempted, and the error keeps its code
   * (`BadParam`, `Busy`, ...). Accepted commands stay in effect (no rollback);
   * call `safety()` and `exclGet()` to see what is set. Applying needs the pins
   * of the groups to be outputs already: apply `map.toml` first.
   *
   * After the last command, `safety` and `excl get` are read back and must equal
   * the configuration (`wdog_ms`, `usbsafe`, number and masks of the groups); a
   * difference is `SafetyMismatch`. Returns the `safety` state that was read,
   * which also shows a failsafe latch that was set before (the latch is not part
   * of the file).
   *
   * With a watchdog configured, start the heartbeat afterwards.
   */
  async applySafety(config: SafetyConfig): Promise<SafetyState> {
    for (const command of protocol.safetyConfigCommands(config)) {
      await this.transport.command(command);
    }
    const state = await this.safety();
    const groups = await this.exclGet();
    const diffs: string[] = [];
    if (state.wdogMs !== config.watchdogMs) {
      diffs.push(`wdog_ms is ${state.wdogMs}, expected ${config.watchdogMs}`);
    }
    if (state.usbsafe !== config.usbsafe) {
      diffs.push(`usbsafe is ${state.usbsafe ? 1 : 0}, expected ${config.usbsafe ? 1 : 0}`);
    }
    if (state.excl !== config.groups.length) {
      diffs.push(`excl is ${state.excl}, expected ${config.groups.length}`);
    }
    if (groups.length !== config.groups.length) {
      diffs.push(`excl get returned ${groups.length} groups, expected ${config.groups.length}`);
    }
    groups.forEach((got, i) => {
      const want = config.groups[i];
      if (want !== undefined && got !== want) {
        diffs.push(`group ${i} is ${hex32(got)}, expected ${hex32(want)}`);
      }
    });
    if (diffs.length > 0) throw SdkError.safetyMismatch(diffs.join("; "));
    return state;
  }

  /**
   * Start the watchdog heartbeat: `ping` every `timeoutMs / 4` (at most 1 s) so
   * the device keeps seeing `OK` answers. `timeoutMs` is the value given to
   * `wdog()` (100-10000). See `Heartbeat` for the rules (serialised with every
   * other command, one failure is reported and not retried, closing the
   * connection or the heartbeat changes no output).
   */
  startHeartbeat(timeoutMs: number): Heartbeat {
    const heartbeat = new Heartbeat(timeoutMs, (value) => this.ping(value));
    this.heartbeats.add(heartbeat);
    heartbeat.once("end", () => this.heartbeats.delete(heartbeat));
    return heartbeat;
  }

  // --- help and diagnostics ---

  /**
   * `help` — the device's command list, one entry per line (counted response);
   * the two-space indent of the wire form is removed.
   */
  async help(): Promise<string[]> {
    const [data, lines] = await this.transport.commandCounted("help");
    const count = requireCount(data);
    if (count !== lines.length) {
      throw SdkError.parse(`help header announced ${count} lines but ${lines.length} were read`);
    }
    return lines.map((line) => {
      const text = line.trimEnd();
      return text.startsWith("  ") ? text.slice(2) : text;
    });
  }

  /**
   * `xfer diag` — the counters of the event stream: the longest superloop pass,
   * the fullest the event buffer got, the events lost, the stalls and the
   * blocks sent.
   */
  async xferDiag(): Promise<XferDiag> {
    return parseXferDiag(await this.transport.command("xfer diag"));
  }

  // --- capabilities and map (function instances) ---

  /**
   * `caps fn [<from>]` — one page of the per-kind capabilities. `from` is the
   * `next` of the page before; omitted it asks for the first page. A page past
   * the last kind is `ERR BAD_PARAM`.
   */
  async capsFnPage(from?: number): Promise<FnCapsPage> {
    const cmd = from === undefined ? "caps fn" : `caps fn ${from}`;
    const [header, lines] = await this.transport.commandCounted(cmd);
    const page = parseFnCapsPage(header, lines);
    // A page that does not move forward would loop a caller forever.
    if (page.next !== null && page.next <= (from ?? 0)) {
      throw SdkError.parse(`caps fn page asked for next=${page.next} from ${from ?? 0}: ${header}`);
    }
    return page;
  }

  /**
   * `caps fn` — the capabilities of every kind the device announces, following
   * the `next=` of each page until a page has none. A kind this SDK does not
   * know is returned as `{ unknown }`.
   */
  async capsFn(): Promise<FnCaps[]> {
    // The device has far fewer than this many kinds; the bound keeps a device
    // that never stops paging from holding the caller.
    const MAX_PAGES = 64;
    const rows: FnCaps[] = [];
    let from: number | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const answer = await this.capsFnPage(from);
      rows.push(...answer.rows);
      if (answer.next === null) return rows;
      from = answer.next;
    }
    throw SdkError.parse(`caps fn did not end after ${MAX_PAGES} pages`);
  }

  /**
   * `map fn [<from>]` — one page of the function instances of the map the
   * device runs. `from` is the `next` of the page before; omitted it asks for
   * the first page, which is an empty list for a map without instances. A
   * start at or past the last instance is `ERR BAD_PARAM`.
   */
  async mapFnPage(from?: number): Promise<FnInstancePage> {
    const cmd = from === undefined ? "map fn" : `map fn ${checkU32("from", from)}`;
    const [header, lines] = await this.transport.commandCounted(cmd);
    const page = parseFnInstancePage(header, lines);
    // A page that does not move forward would loop a caller forever.
    if (page.next !== null && page.next <= (from ?? 0)) {
      throw SdkError.parse(`map fn page asked for next=${page.next} from ${from ?? 0}: ${header}`);
    }
    return page;
  }

  /**
   * `map fn` — every function instance of the map the device runs, in the
   * order of the map, following the `next=` of each page until a page has
   * none. The rows add up to the `fn_count` of `mapGet`.
   */
  async mapFn(): Promise<FnInstance[]> {
    // The device holds far fewer instances than this many pages; the bound
    // keeps a device that never stops paging from holding the caller.
    const MAX_PAGES = 64;
    const rows: FnInstance[] = [];
    let from: number | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const answer = await this.mapFnPage(from);
      rows.push(...answer.rows);
      if (answer.next === null) return rows;
      from = answer.next;
    }
    throw SdkError.parse(`map fn did not end after ${MAX_PAGES} pages`);
  }

  /** `map usage` — what is left of each kind next to the current map. */
  async mapUsage(): Promise<KindUsage[]> {
    const [header, lines] = await this.transport.commandCounted("map usage");
    return parseMapUsage(header, lines);
  }

  /** `map stage count=<n>` — announce a draft of `count` rows. Staging changes nothing on the device until `mapCommit`. */
  async mapStageBegin(count: number): Promise<void> {
    await this.transport.command(`map stage count=${checkU32("count", count)}`);
  }

  /** `map stage row=<index> of=<count> data=<data>` — one row of the draft (at most 256 bytes with the prefix). */
  async mapStageRow(index: number, count: number, data: string): Promise<void> {
    await this.transport.command(
      `map stage row=${checkU32("row", index)} of=${checkU32("count", count)} data=${data}`,
    );
  }

  /**
   * Stage a whole draft: `map stage count=<n>`, then the rows
   * (`mapStageLines`). The draft is the text of a v3 map file
   * (`version=3;[pins];...;[fn.<id>];kind=...`). It replaces the draft the
   * device holds; nothing is applied until `mapCommit`. Not atomic on the wire:
   * when a row is refused the error is thrown at once and the rows already sent
   * stay staged.
   */
  async mapStage(draft: string): Promise<void> {
    for (const line of mapStageLines(draft)) {
      await this.transport.command(line);
    }
  }

  /**
   * `map check` — check the staged draft without applying it. Resolves when the
   * draft is acceptable; a refusal is a `BadMapError` or `NoResourceError` with
   * the continuation lines, and a `BadParamError` when the rows are missing.
   */
  async mapCheck(): Promise<void> {
    const [header] = await this.transport.commandCounted("map check");
    const issues = requireCount(header);
    if (issues !== 0) throw SdkError.parse(`map check answered OK with ${issues} issues: ${header}`);
  }

  /**
   * `map commit [force]` — apply the staged draft and report what happened to
   * each function instance. Without `force` a running instance that the draft
   * changes is refused (`ERR BUSY fn=<id>`). A successful commit also resets
   * the pattern engine and disarms the timestamp engine.
   */
  async mapCommit(force = false): Promise<MapChange[]> {
    const [header, lines] = await this.transport.commandCounted(
      force ? "map commit force" : "map commit",
    );
    return parseMapCommit(header, lines);
  }

  // --- pwm ---

  /** `pwm set <id> ...` — set frequency and duty (or pulse width) of a PWM instance; takes effect at the next period boundary while it runs. */
  async pwmSet(id: string, set: PwmSet): Promise<PwmSetResult> {
    return parsePwmSet(await this.transport.command(pwmSetCommand(id, set)));
  }

  /** `pwm start <id>[,<id>...]` — start the counters together. */
  async pwmStart(ids: readonly string[]): Promise<void> {
    await this.transport.command(`pwm start ${fnIdList(ids)}`);
  }

  /** `pwm stop <id>[,<id>...]` — stop at once; the pads fall Low. */
  async pwmStop(ids: readonly string[]): Promise<void> {
    await this.transport.command(`pwm stop ${fnIdList(ids)}`);
  }

  /** `pwm state <id>` — running or not, and the duty in percent. */
  async pwmState(id: string): Promise<RunState> {
    return parseRunState("pwm state", await this.transport.command(`pwm state ${checkFnId(id)}`));
  }

  // --- servo ---

  /** `servo set <id> pulse_us=<d>|angle_deg=<d>` — set the position and start the servo. */
  async servoSet(id: string, target: ServoTarget): Promise<ServoSetResult> {
    return parseServoSet(await this.transport.command(servoSetCommand(id, target)));
  }

  /** `servo move <id> <target> <speed>` — move at a limited speed; the end is `! SERVO_DONE`. */
  async servoMove(id: string, target: ServoTarget, speed: ServoSpeed): Promise<void> {
    await this.transport.command(servoMoveCommand(id, target, speed));
  }

  /** `servo release <id>` — stop the pulses and leave the servo free. */
  async servoRelease(id: string): Promise<void> {
    await this.transport.command(`servo release ${checkFnId(id)}`);
  }

  /** `servo start <id>[,<id>...]` — start the pulses together. */
  async servoStart(ids: readonly string[]): Promise<void> {
    await this.transport.command(`servo start ${fnIdList(ids)}`);
  }

  /** `servo stop <id>[,<id>...]` — stop the pulses. */
  async servoStop(ids: readonly string[]): Promise<void> {
    await this.transport.command(`servo stop ${fnIdList(ids)}`);
  }

  /** `servo state <id>` — running or not, and the pulse width in microseconds. */
  async servoState(id: string): Promise<RunState> {
    return parseRunState("servo state", await this.transport.command(`servo state ${checkFnId(id)}`));
  }

  // --- clock output ---

  /** `clk set <id> ...` — set the frequency and duty of a clock output. */
  async clkSet(id: string, set: ClkSet): Promise<ClkSetResult> {
    return parseClkSet(await this.transport.command(clkSetCommand(id, set)));
  }

  /** `clk start <id>[,<id>...] [pulses=<n>] [phase_deg=...]` — start the outputs together; a counted run ends with `! CLK_DONE`. */
  async clkStart(ids: readonly string[], start: ClkStart = {}): Promise<void> {
    await this.transport.command(clkStartCommand(ids, start));
  }

  /** `clk stop <id>[,<id>...]` — stop; the pulse in progress finishes. */
  async clkStop(ids: readonly string[]): Promise<void> {
    await this.transport.command(`clk stop ${fnIdList(ids)}`);
  }

  /** `clk state <id>` — running or not, and the frequency in Hz. */
  async clkState(id: string): Promise<RunState> {
    return parseRunState("clk state", await this.transport.command(`clk state ${checkFnId(id)}`));
  }

  // --- shift registers ---

  /** `shift cfg <id> [key=value...]` — configure a shift register instance and answer the values in effect. With no key set it only asks. */
  async shiftCfg(id: string, cfg: ShiftCfg = {}): Promise<ShiftConfig> {
    return parseShiftConfig(await this.transport.command(shiftCfgCommand(id, cfg)));
  }

  /** `shift get <id>` — read an input register once, or the shadow of an output register. */
  async shiftGet(id: string): Promise<ShiftValue> {
    return parseShiftValue(await this.transport.command(`shift get ${checkFnId(id)}`));
  }

  /** `shift set <id> [bits=<n>] value=0x<hex>` — shift a value out of an output register and latch it. `value` is big endian. */
  async shiftSet(id: string, bits: number | undefined, value: Uint8Array): Promise<void> {
    await this.transport.command(shiftSetCommand(id, bits, value));
  }

  /** `shift update <id> bit=<n> value=<0|1>` — change one bit of an output register and shift the whole value out again. */
  async shiftUpdate(id: string, bit: number, level: boolean): Promise<void> {
    await this.transport.command(
      `shift update ${checkFnId(id)} bit=${checkU32("bit", bit)} value=${level ? 1 : 0}`,
    );
  }

  /** `shift start <id> [...]` — start a periodic capture, or enable the outputs of an output register. */
  async shiftStart(id: string, start: ShiftStart = {}): Promise<void> {
    await this.transport.command(shiftStartCommand(id, start));
  }

  /** `shift stop <id>` — stop a periodic capture or disable the outputs. */
  async shiftStop(id: string): Promise<void> {
    await this.transport.command(`shift stop ${checkFnId(id)}`);
  }

  /** `shift read <id> [max=<n>]` — take the samples of a periodic capture (`ERR BUSY` while `subscribe on` delivers them). */
  async shiftRead(id: string, max?: number): Promise<ShiftRead> {
    let cmd = `shift read ${checkFnId(id)}`;
    if (max !== undefined) cmd += ` max=${checkU32("max", max)}`;
    const [header, lines] = await this.transport.commandCounted(cmd);
    return parseShiftRead(header, lines);
  }

  // --- one-shot bus transaction ---

  /**
   * `bus xfer <id> [addr=<a>|cs=<n>] [tx=<hex>] [rx=<n>] [unstick=1]` — one
   * transfer on an SPI or I2C instance, whichever kind the id names. The answer
   * has the form of the kind (`wrote` is set for I2C only).
   */
  async busXfer(
    id: string,
    target: BusTarget = "none",
    tx?: Uint8Array,
    rx?: number,
    unstick = false,
  ): Promise<XferResult> {
    return parseXferResult(await this.transport.command(busXferCommand(id, target, tx, rx, unstick)));
  }

  // --- spi ---

  /** `spi caps` — the limits of the SPI controller. */
  async spiCaps(): Promise<SpiCaps> {
    return parseSpiCaps(await this.transport.command("spi caps"));
  }

  /** `spi cfg <id> ...` — replace the configuration of an SPI instance and start it; answers the values the controller keeps. */
  async spiCfg(id: string, cfg: SpiCfg = {}): Promise<SpiConfig> {
    return parseSpiConfig(await this.transport.command(spiCfgCommand(id, cfg)));
  }

  /** `spi xfer <id> [cs=<n>] [tx=<hex>] [rx=<n>]` — one CS frame of `max(tx, rx)` words. A word of n bits is `ceil(n / 8)` bytes, big endian. */
  async spiXfer(id: string, cs?: number, tx?: Uint8Array, rx?: number): Promise<XferResult> {
    return parseXferResult(await this.transport.command(spiXferCommand(id, cs, tx, rx)));
  }

  // --- i2c ---

  /** `i2c caps` — the limits of the I2C controller. */
  async i2cCaps(): Promise<I2cCaps> {
    return parseI2cCaps(await this.transport.command("i2c caps"));
  }

  /** `i2c cfg <id> ...` — replace the configuration of an I2C instance and start it; answers the values the controller keeps. */
  async i2cCfg(id: string, cfg: I2cCfg = {}): Promise<I2cConfig> {
    return parseI2cConfig(await this.transport.command(i2cCfgCommand(id, cfg)));
  }

  /** `i2c read <id> addr=<a> rx=<n> [unstick=1]` — read `rx` bytes. */
  async i2cRead(id: string, addr: number, rx: number, unstick = false): Promise<XferResult> {
    const cmd = i2cCommand("read", id, addr, undefined, rx, unstick);
    return parseXferResult(await this.transport.command(cmd));
  }

  /** `i2c write <id> addr=<a> tx=<hex> [unstick=1]` — write `tx`. */
  async i2cWrite(id: string, addr: number, tx: Uint8Array, unstick = false): Promise<XferResult> {
    const cmd = i2cCommand("write", id, addr, tx, undefined, unstick);
    return parseXferResult(await this.transport.command(cmd));
  }

  /** `i2c write_read <id> addr=<a> tx=<hex> rx=<n> [unstick=1]` — write, then read after a repeated START, in one transaction. */
  async i2cWriteRead(
    id: string,
    addr: number,
    tx: Uint8Array,
    rx: number,
    unstick = false,
  ): Promise<XferResult> {
    const cmd = i2cCommand("write_read", id, addr, tx, rx, unstick);
    return parseXferResult(await this.transport.command(cmd));
  }

  /** `i2c scan <id> [unstick=1]` — ask 0x08 to 0x77 with an address-only write and list the ones that acknowledged. */
  async i2cScan(id: string, unstick = false): Promise<I2cScan> {
    const cmd = `i2c scan ${checkFnId(id)}${unstick ? " unstick=1" : ""}`;
    return parseI2cScan(await this.transport.command(cmd));
  }

  // --- uart ---

  /** `uart caps` — the limits of the UART controller. */
  async uartCaps(): Promise<UartCaps> {
    return parseUartCaps(await this.transport.command("uart caps"));
  }

  /** `uart cfg <id> ...` — replace the configuration of a UART instance and start it; answers the baud rate the divider really gives. */
  async uartCfg(id: string, cfg: UartCfg = {}): Promise<UartConfig> {
    return parseUartConfig(await this.transport.command(uartCfgCommand(id, cfg)));
  }

  /** `uart send <id> tx=<hex>` — queue bytes for sending; returns the number queued. The end of the frame is `! UART_TX_DONE`. */
  async uartSend(id: string, tx: Uint8Array): Promise<number> {
    return parseUartQueued(await this.transport.command(uartSendCommand(id, tx)));
  }

  /** `uart rx <id> on|off` — start or stop the receive push (`! UART_RX`). */
  async uartRx(id: string, on: boolean): Promise<void> {
    const data = await this.transport.command(`uart rx ${checkFnId(id)} ${on ? "on" : "off"}`);
    const f = new Fields("uart rx", data, ["rx"]);
    if (f.raw("rx") !== (on ? "on" : "off")) throw f.invalid("rx");
  }

  // --- sequences ---

  /** `bus seq caps` — the limits of the on-board sequence. */
  async busSeqCaps(): Promise<SeqCaps> {
    return parseSeqCaps(await this.transport.command("bus seq caps"));
  }

  /** `bus seq begin <id>` — start collecting a sequence that does not fit one line. */
  async busSeqBegin(id: string): Promise<void> {
    await this.transport.command(`bus seq begin ${checkFnId(id)}`);
  }

  /** `bus seq add <id> <ops...>` — add operations to the collected sequence (at most 256 operations and 4096 bytes in all; the count so far is in the `building` answer of `busSeqResult`). */
  async busSeqAdd(id: string, ops: readonly SeqOp[]): Promise<void> {
    await this.transport.command(seqCommand("add", id, ops));
  }

  /**
   * `bus seq run <id> <ops...>` — check the operations and start them as a new
   * sequence. At least one operation is required; to run the ones collected
   * with `busSeqBegin` and `busSeqAdd`, use `busSeqRunStaged`. The end is
   * `! SEQ_DONE`.
   */
  async busSeqRun(id: string, ops: readonly SeqOp[]): Promise<SeqStarted> {
    if (ops.length === 0) {
      throw SdkError.invalidArgument(
        "busSeqRun needs at least one operation (busSeqRunStaged runs the collected ones)",
      );
    }
    return parseSeqStarted(await this.transport.command(seqCommand("run", id, ops)));
  }

  /** `bus seq run <id>` — check and start the operations collected with `busSeqBegin` and `busSeqAdd` (SPEC-P4-INST-004). The end is `! SEQ_DONE`. */
  async busSeqRunStaged(id: string): Promise<SeqStarted> {
    return parseSeqStarted(await this.transport.command(seqCommand("run", id, [])));
  }

  /** `bus seq abort <id>` — stop the running sequence; returns the step it was at. */
  async busSeqAbort(id: string): Promise<number> {
    return parseSeqAborted(await this.transport.command(`bus seq abort ${checkFnId(id)}`));
  }

  /**
   * `bus seq result <id> [offset=<n>] [len=<n>]` — state, position, error,
   * times and the bytes read (at most `resultChunk` a call); while a sequence
   * is being collected, the operations collected so far.
   */
  async busSeqResult(id: string, offset?: number, len?: number): Promise<SeqStatus> {
    let cmd = `bus seq result ${checkFnId(id)}`;
    if (offset !== undefined) cmd += ` offset=${checkU32("offset", offset)}`;
    if (len !== undefined) cmd += ` len=${checkU32("len", len)}`;
    return parseSeqStatus(await this.transport.command(cmd));
  }

  // --- bursts ---

  /** `bus burst caps` — the limits of bulk transfers. */
  async busBurstCaps(): Promise<BurstCaps> {
    return parseBurstCaps(await this.transport.command("bus burst caps"));
  }

  /** `bus burst rx <id> ... len=<n> [tx=<hex>] [unstick=1]` — open a receive burst. The data arrives as `! BD` blocks and the end as `! BURST_DONE`. */
  async busBurstRx(
    id: string,
    target: BusTarget,
    len: number,
    tx?: Uint8Array,
    unstick = false,
  ): Promise<BurstRxStarted> {
    const cmd = burstCommand("rx", id, target, len, tx, unstick);
    return parseBurstRxStarted(await this.transport.command(cmd));
  }

  /** `bus burst tx <id> ... len=<n> [unstick=1]` — open a transmit burst; give the data with `busBurstData`. */
  async busBurstTx(
    id: string,
    target: BusTarget,
    len: number,
    unstick = false,
  ): Promise<BurstTxStarted> {
    const cmd = burstCommand("tx", id, target, len, undefined, unstick);
    return parseBurstTxStarted(await this.transport.command(cmd));
  }

  /**
   * `bus burst data <id> <hex>` — hand bytes to the transmit burst; returns the
   * free room of the buffer. A refusal because the data does not fit is a
   * `BusyError` with `free` set: nothing was taken, send the same bytes again
   * later.
   */
  async busBurstData(id: string, data: Uint8Array): Promise<number> {
    if (data.length === 0) throw SdkError.invalidArgument("burst data needs at least one byte");
    const cmd = `bus burst data ${checkFnId(id)} ${bytesToHex(data)}`;
    return parseBurstFree(await this.transport.command(cmd));
  }

  /** `bus burst abort <id>` — stop the burst and close the frame; returns the bytes moved on the bus. */
  async busBurstAbort(id: string): Promise<number> {
    return parseBurstBytes(await this.transport.command(`bus burst abort ${checkFnId(id)}`));
  }

  /** `bus burst stat <id>` — where the burst stands. */
  async busBurstStat(id: string): Promise<BurstStat> {
    return parseBurstStat(await this.transport.command(`bus burst stat ${checkFnId(id)}`));
  }

  // --- escape hatch ---

  /**
   * Send arbitrary protocol text and return **every** line of the response
   * (the header and, for a counted response, all continuation lines; an `ERR`
   * is returned as a line). A line over 256 bytes is rejected locally, and so
   * is `subscribe`: the SDK owns the subscription.
   */
  async raw(command: string): Promise<string[]> {
    if (/[\r\n]/.test(command)) {
      throw SdkError.invalidArgument("a command must be a single line");
    }
    if (Buffer.byteLength(command, "utf8") > protocol.MAX_LINE_BYTES) {
      throw SdkError.invalidArgument(`command line exceeds ${protocol.MAX_LINE_BYTES} bytes`);
    }
    if (command.trim().split(/\s+/)[0].toLowerCase() === "subscribe") {
      throw SdkError.invalidArgument("subscribe is owned by the SDK; use subscribeEvents()");
    }
    return this.transport.raw(command);
  }

  /**
   * Close the connection. Heartbeats started on it end silently first; closing
   * sends no command and changes no output.
   */
  async close(): Promise<void> {
    // `stop()` ends each heartbeat at once; the transport then closes under any
    // ping still in flight, whose failure is no longer reported.
    const stopped = [...this.heartbeats].map((heartbeat) => heartbeat.stop());
    await this.transport.close();
    await Promise.all(stopped);
  }

  // --- subscription refcount ---

  /** Count one more subscriber; the 0 -> 1 transition sends `subscribe on`. */
  private acquire(): Promise<void> {
    return this.serialiseSubscription(async () => {
      if (this.subscriberCount === 0) {
        if (this.subscribeUnconfirmed) {
          // The device may still be on and then keeps its numbering.
          this.transport.resyncStream();
        } else {
          // A new device subscription numbers its blocks from 0.
          this.transport.restartStream();
        }
        await this.switchSubscription("subscribe on");
      }
      this.subscriberCount++;
    });
  }

  /** Drop one subscriber; the 1 -> 0 transition sends `subscribe off`. */
  private release(): Promise<void> {
    return this.serialiseSubscription(async () => {
      this.subscriberCount--;
      if (this.subscriberCount === 0) await this.switchSubscription("subscribe off");
    });
  }

  /**
   * Send `subscribe on` / `off`. A device error is a definite answer; silence
   * (a timeout, a lost link) is not, and leaves the device state unknown.
   */
  private async switchSubscription(command: "subscribe on" | "subscribe off"): Promise<void> {
    try {
      await this.transport.command(command);
    } catch (err) {
      this.subscribeUnconfirmed = !(err instanceof SdkError && DEFINITE_ANSWERS.has(err.code));
      throw err;
    }
    this.subscribeUnconfirmed = false;
  }

  private serialiseSubscription(fn: () => Promise<void>): Promise<void> {
    const run = this.subscriptionQueue.then(fn);
    // The queue only orders the commands; the caller gets the error through `run`.
    this.subscriptionQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** Run a subscription change started by a synchronous `on` / `off`; failures become "error" events. */
  private runSubscriptionChange(change: () => Promise<void>, undo?: () => void): void {
    change().catch((err: unknown) => {
      undo?.();
      this.emitter.emit(
        "error",
        err instanceof SdkError ? err : SdkError.disconnected(String(err)),
      );
    });
  }

  private dispatch(event: PushEvent): void {
    switch (event.type) {
      case "events": {
        const { type: _type, ...block } = event;
        this.emitter.emit("events", block);
        break;
      }
      case "loss": {
        const { type: _type, ...loss } = event;
        this.emitter.emit("loss", loss);
        break;
      }
      case "pattern_done":
        this.emitter.emit("pattern-done", { loops: event.loops });
        break;
      case "pattern_timeout":
        this.emitter.emit("pattern-timeout", { loops: event.loops });
        break;
      case "failsafe":
        this.emitter.emit("failsafe", { cause: event.cause });
        break;
      case "shift_samples": {
        const { type: _type, ...block } = event;
        this.emitter.emit("shift-samples", block);
        break;
      }
      case "shift_change": {
        const { type: _type, ...change } = event;
        this.emitter.emit("shift-change", change);
        break;
      }
      case "clk_done":
        this.emitter.emit("clk-done", { function: event.function });
        break;
      case "servo_done":
        this.emitter.emit("servo-done", { function: event.function });
        break;
      case "seq_done": {
        const { type: _type, ...done } = event;
        this.emitter.emit("seq-done", done);
        break;
      }
      case "uart_rx": {
        const { type: _type, ...rx } = event;
        this.emitter.emit("uart-rx", rx);
        break;
      }
      case "uart_tx_done":
        this.emitter.emit("uart-tx-done", { function: event.function });
        break;
      case "burst_data": {
        const { type: _type, ...block } = event;
        this.emitter.emit("burst-data", block);
        break;
      }
      case "burst_done": {
        const { type: _type, ...done } = event;
        this.emitter.emit("burst-done", done);
        break;
      }
    }
    for (const subscriber of [...this.subscribers]) subscriber(event);
  }
}
