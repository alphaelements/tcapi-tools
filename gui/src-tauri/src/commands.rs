//! Tauri command surface (`docs/gui-feature-spec.md` §9): thin typed
//! wrappers over `tcapi-sdk` calls against the shared connection.

use std::path::Path;
use std::sync::atomic::AtomicBool;
use std::sync::Arc;

use serde::Serialize;
use tauri::{AppHandle, Emitter, State};
use tcapi_sdk::config::MapDocument;
use tcapi_sdk::{
    config, Capabilities, ClkMode, ClkSet, ClkSetResult, ClkStart, Connection, DeviceInfo,
    EdgeMode, ErrorDetail, Feature, FnCaps, FnInstance, FnKind, IoState, KindUsage, MapChange,
    MapView, PatternMode, PatternStatus, PatternStep, PinMap, PwmLevel, PwmSet, PwmSetResult,
    RunState, SafetyConfig, SafetyState, SdkError, ServoSetResult, ServoTarget, ShiftStart,
    ShiftValue, SyncStatus, TimeKind, TimestampResult, VersionInfo, TS_GET_MAX,
};

use crate::events::{self, LogPayload};
use crate::state::{with_state, AppInner, SharedState};

/// The text of a continuation line of a counted `ERR` (`ERR BAD_MAP count=2`
/// and its `pin=7 owner=fn.pwm0` lines): the pairs as the device wrote them,
/// indented under the message.
fn detail_line(detail: &ErrorDetail) -> String {
    let pairs: Vec<String> = detail
        .fields
        .iter()
        .map(|(k, v)| format!("{k}={v}"))
        .collect();
    format!("  {}", pairs.join(" "))
}

/// The message the frontend shows for a failed command. A device refusal that
/// carries continuation lines (`ERR BAD_MAP count=N`, `ERR NO_RESOURCE
/// count=N`) lists every one of them, in the order the device sent them, one
/// per line under the SDK's own message.
pub(crate) fn err<E: std::error::Error + 'static>(e: E) -> String {
    let mut text = e.to_string();
    let any: &(dyn std::error::Error + 'static) = &e;
    let details: &[ErrorDetail] = match any.downcast_ref::<SdkError>() {
        Some(SdkError::BadMap { details, .. } | SdkError::NoResource { details }) => details,
        _ => &[],
    };
    for detail in details {
        text.push('\n');
        text.push_str(&detail_line(detail));
    }
    text
}

// --- discovery and connection ---

#[tauri::command]
pub async fn discover(
    app: AppHandle,
    state: State<'_, SharedState>,
) -> Result<Vec<DeviceInfo>, String> {
    let shared = state.inner().clone();
    with_state(shared, move |_| {
        let found = tcapi_sdk::discover_detailed().map_err(err)?;
        // Matching ports that failed to probe (old firmware, busy port)
        // surface in the command log instead of vanishing silently.
        for failure in &found.failures {
            let _ = app.emit(
                "tcapi://log",
                LogPayload {
                    direction: "error",
                    line: format!("scan {}: {}", failure.port, failure.error),
                },
            );
        }
        Ok(found.devices)
    })
    .await
}

#[tauri::command]
pub async fn connect(
    app: AppHandle,
    state: State<'_, SharedState>,
    port: String,
) -> Result<DeviceInfo, String> {
    let shared = state.inner().clone();
    with_state(shared, move |inner| {
        // Release any previous connection first: the port is opened
        // exclusively, so a stale handle (e.g. after a webview reload)
        // would make reopening fail with EBUSY.
        inner.release_connection();
        let mut conn = Connection::open(&port).map_err(err)?;
        conn.set_traffic_hook(Some(events::traffic_hook(app.clone())));
        let (info, watchdog_capable) = identify(&mut conn)?;
        attach(
            inner,
            conn,
            info.clone(),
            watchdog_capable,
            heartbeat_starter(app),
        )?;
        Ok(info)
    })
    .await
}

/// What connecting reads from a freshly opened connection: the device
/// identification and whether it has a watchdog. The capabilities are read
/// here, so a device of the old wire (`caps` without `tick_hz`, HOST-013)
/// is refused on connect with the SDK's old-wire error.
fn identify(conn: &mut Connection) -> Result<(DeviceInfo, bool), String> {
    let info = conn.info().map_err(err)?;
    let watchdog_capable = conn.caps().map_err(err)?.has(Feature::Wdog);
    Ok((info, watchdog_capable))
}

/// Make `conn` the active connection. The watchdog outlives a host session:
/// one enabled before this connection (a reloaded webview, another tool)
/// trips the device unless this session keeps it fed, so a watchdog-capable
/// device gets its heartbeat aligned right away. When that fails the
/// connection is dropped again (closing changes no output) and the error
/// is returned.
fn attach<S>(
    inner: &mut AppInner,
    conn: Connection,
    info: DeviceInfo,
    watchdog_capable: bool,
    start: S,
) -> Result<(), String>
where
    S: FnOnce(&mut Connection, u32) -> Result<Arc<AtomicBool>, String>,
{
    inner.connection = Some(conn);
    inner.device_info = Some(info);
    if watchdog_capable {
        if let Err(e) = sync_heartbeat(inner, start) {
            inner.release_connection();
            return Err(e);
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn disconnect(state: State<'_, SharedState>) -> Result<(), String> {
    let shared = state.inner().clone();
    with_state(shared, |inner| {
        // Dropping the connection closes the port; stop the forwarder and
        // the heartbeat too. Closing sends nothing and changes no output.
        inner.release_connection();
        Ok(())
    })
    .await
}

// --- device information ---

#[tauri::command]
pub async fn get_version(state: State<'_, SharedState>) -> Result<VersionInfo, String> {
    let shared = state.inner().clone();
    with_state(shared, |inner| inner.conn()?.version().map_err(err)).await
}

#[tauri::command]
pub async fn get_caps(state: State<'_, SharedState>) -> Result<Capabilities, String> {
    let shared = state.inner().clone();
    with_state(shared, |inner| inner.conn()?.caps().map_err(err)).await
}

#[tauri::command]
pub async fn get_info(state: State<'_, SharedState>) -> Result<DeviceInfo, String> {
    let shared = state.inner().clone();
    with_state(shared, |inner| inner.conn()?.info().map_err(err)).await
}

#[tauri::command]
pub async fn set_device_number(state: State<'_, SharedState>, n: u8) -> Result<(), String> {
    let shared = state.inner().clone();
    with_state(shared, move |inner| {
        inner.conn()?.set_device_number(n).map_err(err)
    })
    .await
}

// --- digital I/O ---

#[tauri::command]
pub async fn read_inputs(state: State<'_, SharedState>) -> Result<u32, String> {
    let shared = state.inner().clone();
    with_state(shared, |inner| inner.conn()?.read().map_err(err)).await
}

#[tauri::command]
pub async fn write_outputs(
    state: State<'_, SharedState>,
    values: u32,
    mask: u32,
) -> Result<(), String> {
    let shared = state.inner().clone();
    with_state(shared, move |inner| {
        inner.conn()?.write(values, mask).map_err(err)
    })
    .await
}

#[tauri::command]
pub async fn read_state(state: State<'_, SharedState>) -> Result<IoState, String> {
    let shared = state.inner().clone();
    with_state(shared, |inner| inner.conn()?.state().map_err(err)).await
}

/// Start or stop forwarding push events to the webview. The SDK owns the
/// device `subscribe` state: it follows the forwarder's receiver.
#[tauri::command]
pub async fn subscribe(
    app: AppHandle,
    state: State<'_, SharedState>,
    enable: bool,
) -> Result<(), String> {
    let shared = state.inner().clone();
    with_state(shared, move |inner| {
        if !enable {
            inner.stop_events();
            return Ok(());
        }
        if inner.event_stop.is_some() {
            return Ok(());
        }
        let rx = inner.conn()?.subscribe_events().map_err(err)?;
        let (stop, thread) = events::spawn_forwarder(app, rx);
        inner.event_stop = Some(stop);
        inner.event_thread = Some(thread);
        Ok(())
    })
    .await
}

// --- pin map ---

/// `map get`: the digital I/O map and the number of function instances
/// (`v=3 fn_count=<n>`).
#[tauri::command]
pub async fn map_get(state: State<'_, SharedState>) -> Result<MapView, String> {
    let shared = state.inner().clone();
    with_state(shared, |inner| inner.conn()?.map_get().map_err(err)).await
}

/// A map document that states the digital I/O part only: no function
/// instance, no wiring. Applying it replaces the device's whole map, so the
/// instances the device runs are removed (a running one refuses it with
/// `ERR BUSY fn=<id>` unless forced).
fn pins_only_document(pins: PinMap) -> MapDocument {
    MapDocument {
        pins,
        functions: Vec::new(),
        targets: Vec::new(),
    }
}

/// Apply the edited pin map the way the SDK applies a `map.toml` (R-095):
/// `map stage`, `map check`, then `map commit`; a draft the check refuses is
/// never committed, and the refusal's continuation lines come back in the
/// error text. `force` goes to `map commit` only.
fn apply_pin_map(
    conn: &mut Connection,
    map: PinMap,
    force: bool,
) -> Result<Vec<MapChange>, String> {
    conn.apply_map(&pins_only_document(map), force).map_err(err)
}

/// Replace the whole map with the edited pin map: `map stage`, `map check`,
/// `map commit` of a draft that states the digital I/O pins and no function
/// instance (see [`apply_pin_map`]). The instances the device runs are
/// removed, or a running one refuses the commit unless `force`.
#[tauri::command]
pub async fn map_replace(
    state: State<'_, SharedState>,
    map: PinMap,
    force: bool,
) -> Result<Vec<MapChange>, String> {
    let shared = state.inner().clone();
    with_state(shared, move |inner| {
        apply_pin_map(inner.conn()?, map, force)
    })
    .await
}

/// Read a `map.toml` (schema v3, function instances included) and apply it:
/// `map stage`, `map check`, `map commit`. A `version = 2` file is refused
/// before anything is sent.
#[tauri::command]
pub async fn map_apply_file(
    state: State<'_, SharedState>,
    path: String,
    force: bool,
) -> Result<Vec<MapChange>, String> {
    let shared = state.inner().clone();
    with_state(shared, move |inner| {
        inner.conn()?.map_load(Path::new(&path), force).map_err(err)
    })
    .await
}

/// `map usage`: what is left of each function kind next to the current map.
#[tauri::command]
pub async fn map_usage(state: State<'_, SharedState>) -> Result<Vec<KindUsage>, String> {
    let shared = state.inner().clone();
    with_state(shared, |inner| inner.conn()?.map_usage().map_err(err)).await
}

/// `map fn`: the function instances of the current map (id, kind, the pin of
/// each signal, running), in the order of the map.
#[tauri::command]
pub async fn map_fn(state: State<'_, SharedState>) -> Result<Vec<FnInstance>, String> {
    let shared = state.inner().clone();
    with_state(shared, |inner| inner.conn()?.map_fn().map_err(err)).await
}

/// `caps fn`: the function kinds the device offers and their limits.
#[tauri::command]
pub async fn caps_fn(state: State<'_, SharedState>) -> Result<Vec<FnCaps>, String> {
    let shared = state.inner().clone();
    with_state(shared, |inner| inner.conn()?.caps_fn().map_err(err)).await
}

#[tauri::command]
pub async fn map_save(state: State<'_, SharedState>) -> Result<(), String> {
    let shared = state.inner().clone();
    with_state(shared, |inner| inner.conn()?.map_save().map_err(err)).await
}

#[tauri::command]
pub async fn map_default(state: State<'_, SharedState>) -> Result<(), String> {
    let shared = state.inner().clone();
    with_state(shared, |inner| inner.conn()?.map_default().map_err(err)).await
}

/// Evaluate a `map.toml` (schema v3, `docs/config-files.md`) into a
/// [`PinMap`] without touching the device; the frontend reviews it and
/// applies it via `map_replace`. Errors read `<path>:<line>: <message>`.
///
/// The map editor edits `[pins]` only, so a file with function instances or
/// targets is refused instead of having them dropped without a word.
fn load_map_file(path: &str) -> Result<PinMap, String> {
    let doc = config::load_map(Path::new(path)).map_err(err)?;
    if !doc.functions.is_empty() || !doc.targets.is_empty() {
        return Err(format!(
            "{path}: the file has function instances or targets ([fn.*], [target.*]); \
             the map editor handles [pins] only"
        ));
    }
    Ok(doc.pins)
}

#[tauri::command]
pub async fn map_load_toml(path: String) -> Result<PinMap, String> {
    tauri::async_runtime::spawn_blocking(move || load_map_file(&path))
        .await
        .map_err(|e| format!("blocking task failed: {e}"))?
}

// --- pattern ---

/// Parse a `pattern.toml` into steps with holds already in pattern ticks.
fn load_pattern_file(path: &str) -> Result<Vec<PatternStep>, String> {
    config::load_pattern(Path::new(path)).map_err(err)
}

/// Steps parsed from a pattern TOML file plus the device's accepted count,
/// so the editor can show what was uploaded.
#[derive(Debug, Clone, Serialize)]
pub struct PatternTomlPayload {
    pub steps: Vec<PatternStep>,
    pub accepted: u16,
}

#[tauri::command]
pub async fn pattern_load_toml(
    state: State<'_, SharedState>,
    path: String,
) -> Result<PatternTomlPayload, String> {
    let shared = state.inner().clone();
    with_state(shared, move |inner| {
        let steps = load_pattern_file(&path)?;
        let accepted = inner.conn()?.pattern_load(&steps).map_err(err)?;
        Ok(PatternTomlPayload { steps, accepted })
    })
    .await
}

#[tauri::command]
pub async fn pattern_load(
    state: State<'_, SharedState>,
    steps: Vec<PatternStep>,
) -> Result<u16, String> {
    let shared = state.inner().clone();
    with_state(shared, move |inner| {
        inner.conn()?.pattern_load(&steps).map_err(err)
    })
    .await
}

#[tauri::command]
pub async fn pattern_run(
    state: State<'_, SharedState>,
    mode: PatternMode,
    repeat: u16,
) -> Result<(), String> {
    let shared = state.inner().clone();
    with_state(shared, move |inner| {
        inner.conn()?.pattern_run(mode, repeat).map_err(err)
    })
    .await
}

#[tauri::command]
pub async fn pattern_stop(state: State<'_, SharedState>) -> Result<(), String> {
    let shared = state.inner().clone();
    with_state(shared, |inner| inner.conn()?.pattern_stop().map_err(err)).await
}

#[tauri::command]
pub async fn pattern_status(state: State<'_, SharedState>) -> Result<PatternStatus, String> {
    let shared = state.inner().clone();
    with_state(shared, |inner| inner.conn()?.pattern_status().map_err(err)).await
}

/// `pattern reset` — pattern engine soft reset (FW v0.1.3+, `FEAT_RESET`).
/// Lighter than `system_reset`: USB stays up, so the GUI keeps its open
/// connection.
#[tauri::command]
pub async fn pattern_reset(state: State<'_, SharedState>) -> Result<(), String> {
    let shared = state.inner().clone();
    with_state(shared, |inner| inner.conn()?.pattern_reset().map_err(err)).await
}

/// `reset` — full chip soft reset (FW v0.1.3+, `FEAT_RESET`). USB
/// re-enumerates, so the connection is closed afterwards; the frontend
/// must rediscover and reconnect.
#[tauri::command]
pub async fn system_reset(state: State<'_, SharedState>) -> Result<(), String> {
    let shared = state.inner().clone();
    with_state(shared, |inner| {
        inner.stop_heartbeat();
        let conn = inner
            .connection
            .take()
            .ok_or_else(|| "no device connected".to_string())?;
        inner.device_info = None;
        conn.system_reset().map_err(err)
    })
    .await
}

/// `bootsel` — reboot into BOOTSEL mass-storage mode for UF2 reflash
/// (FW v0.1.3+, `FEAT_RESET`). USB re-enumerates as a mass-storage device,
/// so the connection is closed and the frontend must not try to reopen.
#[tauri::command]
pub async fn bootsel_reset(state: State<'_, SharedState>) -> Result<(), String> {
    let shared = state.inner().clone();
    with_state(shared, |inner| {
        inner.stop_heartbeat();
        let conn = inner
            .connection
            .take()
            .ok_or_else(|| "no device connected".to_string())?;
        inner.device_info = None;
        conn.bootsel_reset().map_err(err)
    })
    .await
}

// --- safety ---

/// Starts the heartbeat for a watchdog timeout the device has and returns
/// the stop flag of the thread that owns it. The seam between the safety
/// logic and the Tauri app handle (tests pass a recording starter).
fn heartbeat_starter(
    app: AppHandle,
) -> impl FnOnce(&mut Connection, u32) -> Result<Arc<AtomicBool>, String> {
    move |conn, wdog_ms| {
        let heartbeat = conn.start_heartbeat(wdog_ms).map_err(err)?;
        Ok(events::spawn_heartbeat_monitor(app, heartbeat))
    }
}

/// Restart the watchdog heartbeat for a watchdog timeout the device now
/// has: any running heartbeat is stopped first, and none is started for `0`
/// (disabled). The heartbeat only ever pings; ending it changes no output.
fn restart_heartbeat<S>(inner: &mut AppInner, wdog_ms: u32, start: S) -> Result<(), String>
where
    S: FnOnce(&mut Connection, u32) -> Result<Arc<AtomicBool>, String>,
{
    inner.stop_heartbeat();
    if wdog_ms == 0 {
        return Ok(());
    }
    let stop = start(inner.conn()?, wdog_ms)?;
    inner.heartbeat_stop = Some(stop);
    Ok(())
}

/// Read the device's real watchdog timeout (`safety`) and align the
/// heartbeat with it. Used where the device state is not known from a
/// command's success: on connect and after a failed `apply_safety`.
fn sync_heartbeat<S>(inner: &mut AppInner, start: S) -> Result<(), String>
where
    S: FnOnce(&mut Connection, u32) -> Result<Arc<AtomicBool>, String>,
{
    let state = inner.conn()?.safety().map_err(err)?;
    restart_heartbeat(inner, state.wdog_ms, start)
}

/// `wdog <ms>` and the heartbeat that goes with it. A watchdog the host
/// cannot feed would trip the device, so when the heartbeat fails to start
/// the watchdog is disabled again and the failure (and a failed disable) is
/// reported.
fn set_watchdog<S>(inner: &mut AppInner, ms: u32, start: S) -> Result<(), String>
where
    S: FnOnce(&mut Connection, u32) -> Result<Arc<AtomicBool>, String>,
{
    inner.conn()?.wdog(ms).map_err(err)?;
    let Err(started) = restart_heartbeat(inner, ms, start) else {
        return Ok(());
    };
    match inner.conn()?.wdog(0) {
        Ok(()) => Err(started),
        Err(revert) => Err(format!(
            "{started}; the watchdog could not be disabled again: {revert}"
        )),
    }
}

/// `wdog <ms>` — enable (`100..=10000`) or disable (`0`) the watchdog. An
/// enabled watchdog starts the heartbeat that keeps it fed while this
/// connection lives; disabling stops it.
#[tauri::command]
pub async fn wdog(app: AppHandle, state: State<'_, SharedState>, ms: u32) -> Result<(), String> {
    let shared = state.inner().clone();
    with_state(shared, move |inner| {
        set_watchdog(inner, ms, heartbeat_starter(app))
    })
    .await
}

/// `safety` — the safety state; the source of truth for `tcapi://failsafe`.
#[tauri::command]
pub async fn get_safety(state: State<'_, SharedState>) -> Result<SafetyState, String> {
    let shared = state.inner().clone();
    with_state(shared, |inner| inner.conn()?.safety().map_err(err)).await
}

/// `failsafe clear` — release the failsafe latch; outputs stay as they are.
#[tauri::command]
pub async fn failsafe_clear(state: State<'_, SharedState>) -> Result<(), String> {
    let shared = state.inner().clone();
    with_state(shared, |inner| inner.conn()?.failsafe_clear().map_err(err)).await
}

/// `outputs reset` — every output to its `def` (the safe state); stops a
/// running pattern.
#[tauri::command]
pub async fn outputs_reset(state: State<'_, SharedState>) -> Result<(), String> {
    let shared = state.inner().clone();
    with_state(shared, |inner| inner.conn()?.outputs_reset().map_err(err)).await
}

/// `excl set <mask>...` — replace all exclusive groups atomically.
#[tauri::command]
pub async fn excl_set(state: State<'_, SharedState>, masks: Vec<u32>) -> Result<(), String> {
    let shared = state.inner().clone();
    with_state(shared, move |inner| {
        inner.conn()?.excl_set(&masks).map_err(err)
    })
    .await
}

/// `excl clear` — remove all exclusive groups.
#[tauri::command]
pub async fn excl_clear(state: State<'_, SharedState>) -> Result<(), String> {
    let shared = state.inner().clone();
    with_state(shared, |inner| inner.conn()?.excl_clear().map_err(err)).await
}

/// `excl get` — the masks of the exclusive groups in the order they were set.
#[tauri::command]
pub async fn excl_get(state: State<'_, SharedState>) -> Result<Vec<u32>, String> {
    let shared = state.inner().clone();
    with_state(shared, |inner| inner.conn()?.excl_get().map_err(err)).await
}

/// `usbsafe on|off` — failsafe when the USB link is lost.
#[tauri::command]
pub async fn usbsafe(state: State<'_, SharedState>, on: bool) -> Result<(), String> {
    let shared = state.inner().clone();
    with_state(shared, move |inner| inner.conn()?.usbsafe(on).map_err(err)).await
}

/// Evaluate a `safety.toml` (schema v2, `docs/config-files.md` section 7)
/// into a [`SafetyConfig`] without touching the device; the frontend reviews
/// it and applies it via `apply_safety`. Errors read `<path>:<line>: <message>`.
fn load_safety_file(path: &str) -> Result<SafetyConfig, String> {
    config::load_safety(Path::new(path)).map_err(err)
}

#[tauri::command]
pub async fn safety_load_toml(path: String) -> Result<SafetyConfig, String> {
    tauri::async_runtime::spawn_blocking(move || load_safety_file(&path))
        .await
        .map_err(|e| format!("blocking task failed: {e}"))?
}

/// `apply_safety` plus the heartbeat that follows the watchdog the device
/// ends up with: after a failure part of the commands may be in effect, so
/// the real `safety` state decides.
fn apply_and_follow<S>(
    inner: &mut AppInner,
    config: &SafetyConfig,
    start: S,
) -> Result<SafetyState, String>
where
    S: FnOnce(&mut Connection, u32) -> Result<Arc<AtomicBool>, String>,
{
    match inner.conn()?.apply_safety(config) {
        Ok(applied) => {
            restart_heartbeat(inner, applied.wdog_ms, start)?;
            Ok(applied)
        }
        Err(e) => {
            let message = err(e);
            match sync_heartbeat(inner, start) {
                Ok(()) => Err(message),
                Err(sync) => Err(format!("{message}; heartbeat not aligned: {sync}")),
            }
        }
    }
}

/// Make the device equal to `config` and verify it (`apply_safety`), then
/// keep the heartbeat in step with its watchdog.
#[tauri::command]
pub async fn apply_safety(
    app: AppHandle,
    state: State<'_, SharedState>,
    config: SafetyConfig,
) -> Result<SafetyState, String> {
    let shared = state.inner().clone();
    with_state(shared, move |inner| {
        apply_and_follow(inner, &config, heartbeat_starter(app))
    })
    .await
}

// --- timestamp ---

#[tauri::command]
pub async fn ts_arm(
    state: State<'_, SharedState>,
    mask: u32,
    mode: EdgeMode,
) -> Result<(), String> {
    let shared = state.inner().clone();
    with_state(shared, move |inner| {
        inner.conn()?.ts_arm(mask, mode).map_err(err)
    })
    .await
}

/// One timestamp row for the viewer: the device's ticks and time base as
/// they are, and the same time in nanoseconds on that time base.
#[derive(Debug, Clone, Serialize)]
pub struct TsRow {
    pub inputs: u32,
    pub ticks: u64,
    pub time_kind: TimeKind,
    pub timestamp_ns: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct TsResultPayload {
    pub events: Vec<TsRow>,
    /// Device-side capture buffer overflowed; events were dropped.
    pub overflow: bool,
}

/// Nanoseconds of `ticks` at `tick_hz`; an error when the time does not fit
/// the viewer's `i64` (it would be wrong, not just large).
fn ticks_to_ns(ticks: u64, tick_hz: u32) -> Result<i64, String> {
    if tick_hz == 0 {
        return Err("the device reports tick_hz=0".to_string());
    }
    let ns = u128::from(ticks) * 1_000_000_000 / u128::from(tick_hz);
    i64::try_from(ns).map_err(|_| format!("timestamp of {ticks} ticks does not fit in nanoseconds"))
}

fn rows(result: &TimestampResult, tick_hz: u32) -> Result<Vec<TsRow>, String> {
    result
        .events
        .iter()
        .map(|e| {
            Ok(TsRow {
                inputs: e.inputs,
                ticks: e.ticks,
                time_kind: e.kind,
                timestamp_ns: ticks_to_ns(e.ticks, tick_hz)?,
            })
        })
        .collect()
}

/// Collect up to `max_events` events through `fetch` (one `ts get` per
/// call). The protocol caps a single response at [`TS_GET_MAX`] events, so a
/// larger request is split; a short answer means the device ring is empty.
/// The overflow flag of any call is kept.
fn drain_ts<F>(max_events: u16, mut fetch: F) -> Result<TimestampResult, String>
where
    F: FnMut(u16) -> Result<TimestampResult, String>,
{
    if max_events == 0 {
        return Err("max_events must be at least 1".to_string());
    }
    let mut events = Vec::new();
    let mut overflow = false;
    let mut remaining = max_events;
    while remaining > 0 {
        let chunk = remaining.min(TS_GET_MAX);
        let batch = fetch(chunk)?;
        overflow |= batch.overflow;
        let got = batch.events.len();
        events.extend(batch.events);
        if got < usize::from(chunk) {
            break;
        }
        remaining -= chunk;
    }
    Ok(TimestampResult { events, overflow })
}

/// `ts get` for up to `max_events` events, drained across protocol-sized
/// calls, plus the device's `tick_hz`.
fn capture_ts(conn: &mut Connection, max_events: u16) -> Result<(TimestampResult, u32), String> {
    let tick_hz = conn.caps().map_err(err)?.tick_hz;
    let result = drain_ts(max_events, |n| conn.ts_get(n).map_err(err))?;
    Ok((result, tick_hz))
}

#[tauri::command]
pub async fn ts_get(
    state: State<'_, SharedState>,
    max_events: u16,
) -> Result<TsResultPayload, String> {
    let shared = state.inner().clone();
    with_state(shared, move |inner| {
        let (result, tick_hz) = capture_ts(inner.conn()?, max_events)?;
        Ok(TsResultPayload {
            events: rows(&result, tick_hz)?,
            overflow: result.overflow,
        })
    })
    .await
}

#[tauri::command]
pub async fn ts_disarm(state: State<'_, SharedState>) -> Result<(), String> {
    let shared = state.inner().clone();
    with_state(shared, |inner| inner.conn()?.ts_disarm().map_err(err)).await
}

// --- sync ---

#[tauri::command]
pub async fn sync_arm(state: State<'_, SharedState>) -> Result<(), String> {
    let shared = state.inner().clone();
    with_state(shared, |inner| inner.conn()?.sync_arm().map_err(err)).await
}

/// `sync master [period_tick]`; without a period the device's default is used.
#[tauri::command]
pub async fn sync_master(
    state: State<'_, SharedState>,
    period_tick: Option<u32>,
) -> Result<(), String> {
    let shared = state.inner().clone();
    with_state(shared, move |inner| {
        inner.conn()?.sync_master(period_tick).map_err(err)
    })
    .await
}

#[tauri::command]
pub async fn sync_start(state: State<'_, SharedState>) -> Result<(), String> {
    let shared = state.inner().clone();
    with_state(shared, |inner| inner.conn()?.sync_start().map_err(err)).await
}

#[tauri::command]
pub async fn sync_stop(state: State<'_, SharedState>) -> Result<(), String> {
    let shared = state.inner().clone();
    with_state(shared, |inner| inner.conn()?.sync_stop().map_err(err)).await
}

#[tauri::command]
pub async fn sync_status(state: State<'_, SharedState>) -> Result<SyncStatus, String> {
    let shared = state.inner().clone();
    with_state(shared, |inner| inner.conn()?.sync_status().map_err(err)).await
}

/// `sync period` reads the pulse period the device expects, in ticks;
/// with `period_tick` it sets it (only while unsynced).
#[tauri::command]
pub async fn sync_period(
    state: State<'_, SharedState>,
    period_tick: Option<u32>,
) -> Result<u32, String> {
    let shared = state.inner().clone();
    with_state(shared, move |inner| {
        let conn = inner.conn()?;
        match period_tick {
            Some(p) => conn.sync_set_period(p),
            None => conn.sync_period(),
        }
        .map_err(err)
    })
    .await
}

#[tauri::command]
pub async fn sync_disarm(state: State<'_, SharedState>) -> Result<(), String> {
    let shared = state.inner().clone();
    with_state(shared, |inner| inner.conn()?.sync_disarm().map_err(err)).await
}

// --- function instances ---

/// The function kinds the GUI starts, stops and reads: the ones with a
/// `<kind> start|stop|state` command set (`clk_count` is driven by `clk`; the
/// three shift register kinds by `shift`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ControlKind {
    Pwm,
    Servo,
    Clk,
    Shift,
}

fn parse_control_kind(kind: &str) -> Result<ControlKind, String> {
    match kind {
        "pwm" => Ok(ControlKind::Pwm),
        "servo" => Ok(ControlKind::Servo),
        "clk" | "clk_count" => Ok(ControlKind::Clk),
        "shift" | "shift_in" | "shift_in_per" | "shift_out" => Ok(ControlKind::Shift),
        other => Err(format!(
            "the GUI drives pwm, servo, clk and shift instances; kind {other} has no controls"
        )),
    }
}

/// Start the instances `ids` of `kind`. The shift registers have no group start: they start one
/// after the other, and the first refusal ends the run.
fn control_start(conn: &mut Connection, kind: ControlKind, ids: &[&str]) -> tcapi_sdk::Result<()> {
    match kind {
        ControlKind::Pwm => conn.pwm_start(ids),
        ControlKind::Servo => conn.servo_start(ids),
        ControlKind::Clk => conn.clk_start(ids, &ClkStart::default()),
        ControlKind::Shift => ids
            .iter()
            .try_for_each(|id| conn.shift_start(id, &ShiftStart::default())),
    }
}

/// Stop the instances `ids` of `kind`.
fn control_stop(conn: &mut Connection, kind: ControlKind, ids: &[&str]) -> tcapi_sdk::Result<()> {
    match kind {
        ControlKind::Pwm => conn.pwm_stop(ids),
        ControlKind::Servo => conn.servo_stop(ids),
        ControlKind::Clk => conn.clk_stop(ids),
        ControlKind::Shift => ids.iter().try_for_each(|id| conn.shift_stop(id)),
    }
}

/// The bytes (big endian) of a shift register value given as `0x` and hex digits.
fn shift_value_bytes(text: &str) -> Result<Vec<u8>, String> {
    let bad = || format!("the value {text:?} is not 0x and hex digits");
    let digits = text
        .strip_prefix("0x")
        .or_else(|| text.strip_prefix("0X"))
        .filter(|d| !d.is_empty() && d.bytes().all(|b| b.is_ascii_hexdigit()))
        .ok_or_else(bad)?;
    let padded = if digits.len() % 2 == 0 {
        digits.to_string()
    } else {
        format!("0{digits}")
    };
    (0..padded.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&padded[i..i + 2], 16).map_err(|_| bad()))
        .collect()
}

/// A shift register value as the device writes it: `0x` and as many upper-case hex digits as
/// `bits` needs (the bytes are whole, so a width that is not a multiple of 8 has a leading digit
/// to drop).
fn shift_value_text(bits: u16, bytes: &[u8]) -> String {
    let digits: String = bytes.iter().map(|b| format!("{b:02X}")).collect();
    let want = usize::from(bits).div_ceil(4);
    let skip = digits.len().saturating_sub(want);
    format!("0x{}", &digits[skip..])
}

/// What the GUI shows of a shift register instance.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ShiftStateView {
    pub running: bool,
    /// Width of the value; `None` with no value.
    pub bits: Option<u16>,
    /// The value as `0x<hex>`: the content an output holds (`shadow`), or what an input shows now.
    /// `None` while a periodic capture runs: it owns the machine, and its samples come with
    /// `shift read` and the event stream, not with `shift get`.
    pub value: Option<String>,
    /// The value is the shadow an output holds, not a read back from the part.
    pub shadow: bool,
}

/// The state of the shift register `instance`; `get` reads its value (`shift get`).
fn shift_state_of(
    instance: &FnInstance,
    get: impl FnOnce() -> Result<ShiftValue, String>,
) -> Result<ShiftStateView, String> {
    match instance.kind {
        FnKind::ShiftInPer if instance.running => Ok(ShiftStateView {
            running: true,
            bits: None,
            value: None,
            shadow: false,
        }),
        FnKind::ShiftIn | FnKind::ShiftInPer | FnKind::ShiftOut => {
            let got = get()?;
            Ok(ShiftStateView {
                running: instance.running,
                bits: Some(got.bits),
                value: Some(shift_value_text(got.bits, &got.value)),
                shadow: got.shadow,
            })
        }
        _ => Err(format!(
            "{} is a {} instance, not a shift register",
            instance.id,
            instance.kind.as_str()
        )),
    }
}

/// `pwm set` arguments: a frequency and/or one level; `duty_pct` and
/// `pulse_us` are exclusive.
fn pwm_args(
    freq_hz: Option<u32>,
    duty_pct: Option<f64>,
    pulse_us: Option<f64>,
) -> Result<PwmSet, String> {
    let level = match (duty_pct, pulse_us) {
        (Some(_), Some(_)) => {
            return Err("duty_pct and pulse_us are exclusive: give one".to_string())
        }
        (Some(d), None) => Some(PwmLevel::DutyPct(d)),
        (None, Some(p)) => Some(PwmLevel::PulseUs(p)),
        (None, None) => None,
    };
    if freq_hz.is_none() && level.is_none() {
        return Err("pwm set needs at least one of freq_hz, duty_pct and pulse_us".to_string());
    }
    Ok(PwmSet { freq_hz, level })
}

/// `servo set` target: a pulse width or an angle, not both.
fn servo_target(pulse_us: Option<f64>, angle_deg: Option<f64>) -> Result<ServoTarget, String> {
    match (pulse_us, angle_deg) {
        (Some(p), None) => Ok(ServoTarget::PulseUs(p)),
        (None, Some(a)) => Ok(ServoTarget::AngleDeg(a)),
        (Some(_), Some(_)) => Err("pulse_us and angle_deg are exclusive: give one".to_string()),
        (None, None) => Err("servo set needs pulse_us or angle_deg".to_string()),
    }
}

#[tauri::command]
pub async fn pwm_set(
    state: State<'_, SharedState>,
    id: String,
    freq_hz: Option<u32>,
    duty_pct: Option<f64>,
    pulse_us: Option<f64>,
) -> Result<PwmSetResult, String> {
    let set = pwm_args(freq_hz, duty_pct, pulse_us)?;
    let shared = state.inner().clone();
    with_state(shared, move |inner| {
        inner.conn()?.pwm_set(&id, &set).map_err(err)
    })
    .await
}

#[tauri::command]
pub async fn servo_set(
    state: State<'_, SharedState>,
    id: String,
    pulse_us: Option<f64>,
    angle_deg: Option<f64>,
) -> Result<ServoSetResult, String> {
    let target = servo_target(pulse_us, angle_deg)?;
    let shared = state.inner().clone();
    with_state(shared, move |inner| {
        inner.conn()?.servo_set(&id, target).map_err(err)
    })
    .await
}

#[tauri::command]
pub async fn clk_set(
    state: State<'_, SharedState>,
    id: String,
    freq_hz: Option<f64>,
    duty_pct: Option<f64>,
    mode: Option<ClkMode>,
) -> Result<ClkSetResult, String> {
    let shared = state.inner().clone();
    with_state(shared, move |inner| {
        inner
            .conn()?
            .clk_set(
                &id,
                &ClkSet {
                    freq_hz,
                    duty_pct,
                    mode,
                },
            )
            .map_err(err)
    })
    .await
}

/// Start the instances `ids` of `kind` together (`pwm start`, `servo start`,
/// `clk start`).
#[tauri::command]
pub async fn fn_start(
    state: State<'_, SharedState>,
    kind: String,
    ids: Vec<String>,
) -> Result<(), String> {
    let kind = parse_control_kind(&kind)?;
    let shared = state.inner().clone();
    with_state(shared, move |inner| {
        let ids: Vec<&str> = ids.iter().map(String::as_str).collect();
        control_start(inner.conn()?, kind, &ids).map_err(err)
    })
    .await
}

/// Stop the instances `ids` of `kind` (`pwm stop`, `servo stop`, `clk stop`).
#[tauri::command]
pub async fn fn_stop(
    state: State<'_, SharedState>,
    kind: String,
    ids: Vec<String>,
) -> Result<(), String> {
    let kind = parse_control_kind(&kind)?;
    let shared = state.inner().clone();
    with_state(shared, move |inner| {
        let ids: Vec<&str> = ids.iter().map(String::as_str).collect();
        control_stop(inner.conn()?, kind, &ids).map_err(err)
    })
    .await
}

/// `<kind> state <id>`: running or not, and the value in effect.
#[tauri::command]
pub async fn fn_state(
    state: State<'_, SharedState>,
    kind: String,
    id: String,
) -> Result<RunState, String> {
    let kind = parse_control_kind(&kind)?;
    let shared = state.inner().clone();
    with_state(shared, move |inner| {
        let conn = inner.conn()?;
        match kind {
            ControlKind::Pwm => conn.pwm_state(&id),
            ControlKind::Servo => conn.servo_state(&id),
            ControlKind::Clk => conn.clk_state(&id),
            ControlKind::Shift => {
                return Err(
                    "a shift register has no single value to read: use shift_state".to_string(),
                )
            }
        }
        .map_err(err)
    })
    .await
}

/// `shift set <id> [bits=<n>] value=0x<hex>`: shift a value out of an output register and latch
/// it. `value` is `0x` and hex digits; `bits` is the configured width when left out.
#[tauri::command]
pub async fn shift_set(
    state: State<'_, SharedState>,
    id: String,
    bits: Option<u16>,
    value: String,
) -> Result<(), String> {
    let bytes = shift_value_bytes(&value)?;
    let shared = state.inner().clone();
    with_state(shared, move |inner| {
        let conn = inner.conn()?;
        let bits = shift_set_width(bits, || {
            conn.shift_get(&id).map(|got| got.bits).map_err(err)
        })?;
        conn.shift_set(&id, Some(bits), &bytes).map_err(err)
    })
    .await
}

/// The width a `shift set` is sent with: the one the request names, else the configured one
/// (`configured` reads it). The device takes at most ceil(bits / 4) digits and the value is whole
/// bytes, so the SDK can only drop the padding digits of a width it knows.
fn shift_set_width(
    bits: Option<u16>,
    configured: impl FnOnce() -> Result<u16, String>,
) -> Result<u16, String> {
    match bits {
        Some(bits) => Ok(bits),
        None => configured(),
    }
}

/// Whether the shift register `id` runs and the value it holds or shows.
#[tauri::command]
pub async fn shift_state(
    state: State<'_, SharedState>,
    id: String,
) -> Result<ShiftStateView, String> {
    let shared = state.inner().clone();
    with_state(shared, move |inner| read_shift_state(inner.conn()?, &id)).await
}

/// The state of the shift register `id` of the map the device runs (`map fn`, then `shift get`
/// unless a periodic capture owns the machine).
fn read_shift_state(conn: &mut Connection, id: &str) -> Result<ShiftStateView, String> {
    let instances = conn.map_fn().map_err(err)?;
    let instance = instances
        .iter()
        .find(|f| f.id == id)
        .ok_or_else(|| format!("no function instance {id} in the map"))?;
    shift_state_of(instance, || conn.shift_get(id).map_err(err))
}

// --- utility ---

#[tauri::command]
pub async fn raw_command(state: State<'_, SharedState>, text: String) -> Result<String, String> {
    let shared = state.inner().clone();
    with_state(shared, move |inner| {
        let lines = inner.conn()?.raw(&text).map_err(err)?;
        Ok(lines.join("\n"))
    })
    .await
}

/// Write export payloads (CSV/JSON built by the frontend) to a path chosen
/// via the save dialog.
#[tauri::command]
pub async fn write_text_file(path: String, contents: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || std::fs::write(&path, contents).map_err(err))
        .await
        .map_err(|e| format!("blocking task failed: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use tcapi_sdk::TimestampEvent;

    /// `Capabilities::tick_hz` of the firmware.
    const TICK_HZ: u32 = 150_000_000;

    // --- TOML loading through the SDK config parsers ---

    fn fixture(name: &str) -> String {
        format!("{}/../../docs/fixtures/{name}", env!("CARGO_MANIFEST_DIR"))
    }

    #[test]
    fn load_map_file_evaluates_the_sdk_schema() {
        let map = load_map_file(&fixture("map-mixed-io.toml")).unwrap();
        assert_eq!(map.direction, 0x0000_0003);
        assert_eq!(map.pull_up, 0x0400_0004);
        assert_eq!(map.edge, 0x0c7f_fff4);
        assert_eq!(map.flags, 0);
    }

    #[test]
    fn load_map_file_reports_file_and_line_of_a_syntax_error() {
        let path = fixture("map-toml-syntax.toml");
        let e = load_map_file(&path).unwrap_err();
        // The fixture's syntax error is on line 6 (`# expected_line: 6`).
        assert!(e.contains(&format!("{path}:6: toml syntax")), "{e}");
    }

    #[test]
    fn load_map_file_refuses_function_instances_instead_of_dropping_them() {
        let path = fixture("map-fn-pwm.toml");
        let e = load_map_file(&path).unwrap_err();
        assert!(e.starts_with(&path), "{e}");
        assert!(e.contains("[fn.*]"), "{e}");
    }

    #[test]
    fn load_map_file_refuses_a_v2_file() {
        let path = fixture("map-version-2.toml");
        let e = load_map_file(&path).unwrap_err();
        assert!(
            e.contains(&format!("{path}:4: unsupported version: expected 3, got 2")),
            "{e}"
        );
    }

    #[test]
    fn load_map_file_rejects_a_missing_file() {
        let e = load_map_file(&fixture("does-not-exist.toml")).unwrap_err();
        assert!(!e.is_empty());
    }

    #[test]
    fn load_pattern_file_converts_holds_to_ticks() {
        let steps = load_pattern_file(&fixture("pattern-basic.toml")).unwrap();
        assert_eq!(
            steps,
            vec![
                PatternStep {
                    out_bits: 0x5,
                    hold_ticks: 5
                },
                PatternStep {
                    out_bits: 0x0,
                    hold_ticks: 10
                },
                PatternStep {
                    out_bits: 0x0400_0000,
                    hold_ticks: 1
                },
            ]
        );
    }

    #[test]
    fn load_pattern_file_rejects_a_v1_style_file_naming_the_version() {
        let e = load_pattern_file(&fixture("map-invalid-version.toml")).unwrap_err();
        assert!(e.contains("version"), "{e}");
    }

    // --- safety.toml loading ---

    #[test]
    fn load_safety_file_evaluates_the_sdk_schema() {
        let config = load_safety_file(&fixture("safety-full.toml")).unwrap();
        assert_eq!(
            config,
            SafetyConfig {
                watchdog_ms: 800,
                usbsafe: true,
                groups: vec![0x0c, 0x18],
            }
        );
    }

    #[test]
    fn load_safety_file_reports_file_and_line_of_a_syntax_error() {
        let path = fixture("safety-toml-syntax.toml");
        let e = load_safety_file(&path).unwrap_err();
        assert!(e.contains(&format!("{path}:")), "{e}");
        assert!(e.contains("toml syntax"), "{e}");
    }

    #[test]
    fn load_safety_file_rejects_an_out_of_range_watchdog() {
        let e = load_safety_file(&fixture("safety-watchdog-too-large.toml")).unwrap_err();
        assert!(e.contains("timeout_ms"), "{e}");
    }

    #[test]
    fn load_safety_file_rejects_a_missing_file() {
        let e = load_safety_file(&fixture("does-not-exist.toml")).unwrap_err();
        assert!(!e.is_empty());
    }

    // --- drain_ts ---

    fn ev(ticks: u64, kind: TimeKind) -> TimestampEvent {
        TimestampEvent {
            inputs: 0x100,
            ticks,
            kind,
        }
    }

    fn batch(count: usize, overflow: bool) -> TimestampResult {
        TimestampResult {
            events: (0..count).map(|i| ev(i as u64, TimeKind::Local)).collect(),
            overflow,
        }
    }

    #[test]
    fn drain_ts_splits_a_large_request_into_protocol_sized_calls() {
        let mut asked = Vec::new();
        let mut pending = 200usize;
        let result = drain_ts(512, |n| {
            asked.push(n);
            let take = pending.min(usize::from(n));
            pending -= take;
            Ok(batch(take, false))
        })
        .unwrap();
        assert_eq!(result.events.len(), 200);
        // Four calls of 63 bring 63 + 63 + 63 + 11 events: the fourth comes back
        // short, which ends the drain before the remaining 512 - 252 are asked.
        assert_eq!(asked, vec![63, 63, 63, 63]);
    }

    #[test]
    fn drain_ts_stops_at_the_requested_maximum() {
        let mut asked = Vec::new();
        let result = drain_ts(100, |n| {
            asked.push(n);
            Ok(batch(usize::from(n), false))
        })
        .unwrap();
        assert_eq!(result.events.len(), 100);
        assert_eq!(asked, vec![63, 37]);
    }

    #[test]
    fn drain_ts_keeps_the_overflow_flag_of_any_call() {
        let mut call = 0;
        let result = drain_ts(126, |n| {
            call += 1;
            Ok(batch(usize::from(n), call == 1))
        })
        .unwrap();
        assert!(result.overflow);
    }

    #[test]
    fn drain_ts_with_nothing_pending_is_empty() {
        let result = drain_ts(10, |_| Ok(batch(0, false))).unwrap();
        assert!(result.events.is_empty());
        assert!(!result.overflow);
    }

    #[test]
    fn drain_ts_propagates_a_device_error() {
        let e = drain_ts(10, |_| Err("ts get: device error: NOT_ARMED".to_string())).unwrap_err();
        assert!(e.contains("NOT_ARMED"));
    }

    #[test]
    fn drain_ts_rejects_zero() {
        assert!(drain_ts(0, |_| Ok(batch(0, false))).is_err());
    }

    // --- rows ---

    #[test]
    fn rows_carry_ticks_kind_and_nanoseconds() {
        let result = TimestampResult {
            events: vec![
                ev(150, TimeKind::Local),
                ev(9_000_000, TimeKind::Global),
                ev(1, TimeKind::Holdover),
            ],
            overflow: false,
        };
        let rows = rows(&result, TICK_HZ).unwrap();
        assert_eq!(
            rows.iter().map(|r| r.ticks).collect::<Vec<_>>(),
            [150, 9_000_000, 1]
        );
        // 150 ticks at 150 MHz are 1 us; 9,000,000 ticks are 60 ms.
        assert_eq!(rows[0].timestamp_ns, 1_000);
        assert_eq!(rows[1].timestamp_ns, 60_000_000);
        // Below one ns-tick the value is truncated, never rounded up.
        assert_eq!(rows[2].timestamp_ns, 6);
        assert_eq!(rows[2].time_kind, TimeKind::Holdover);
        let json = serde_json::to_value(&rows[1]).unwrap();
        assert_eq!(json["time_kind"], "global");
    }

    #[test]
    fn rows_keep_the_device_order() {
        let result = TimestampResult {
            events: vec![ev(5000, TimeKind::Local), ev(1000, TimeKind::Local)],
            overflow: false,
        };
        let rows = rows(&result, TICK_HZ).unwrap();
        assert_eq!((rows[0].ticks, rows[1].ticks), (5000, 1000));
    }

    #[test]
    fn rows_refuse_a_time_that_does_not_fit_and_a_zero_clock() {
        let huge = TimestampResult {
            events: vec![ev(u64::MAX, TimeKind::Local)],
            overflow: false,
        };
        assert!(rows(&huge, TICK_HZ).is_err());
        let one = TimestampResult {
            events: vec![ev(1, TimeKind::Local)],
            overflow: false,
        };
        assert!(rows(&one, 0).is_err());
        // An empty capture needs no clock.
        let none = TimestampResult {
            events: vec![],
            overflow: true,
        };
        assert!(rows(&none, TICK_HZ).unwrap().is_empty());
    }

    // --- the JSON the frontend reads ---

    #[test]
    fn a_timestamp_row_serializes_ticks_kind_and_nanoseconds_only() {
        let row = TsRow {
            inputs: 1,
            ticks: 9_000_000,
            time_kind: TimeKind::Global,
            timestamp_ns: 60_000_000,
        };
        let v = serde_json::to_value(row).unwrap();
        let mut keys: Vec<&str> = v.as_object().unwrap().keys().map(String::as_str).collect();
        keys.sort_unstable();
        assert_eq!(keys, ["inputs", "ticks", "time_kind", "timestamp_ns"]);
        assert_eq!(v["time_kind"], "global");
    }

    #[test]
    fn sync_status_serializes_every_item_the_panel_shows() {
        use tcapi_sdk::{StartDropReason, SyncServo, SyncStart};
        let status = SyncStatus {
            state: SyncServo::Locked,
            generation: 2,
            freq_ppm: 1.2,
            residual_tick: -3,
            holdover_ms: 0,
            period_tick: 150_000,
            seen_tick: 150_001,
            start: SyncStart::Started,
        };
        let v = serde_json::to_value(status).unwrap();
        assert_eq!(v["state"], "locked");
        assert_eq!(v["generation"], 2);
        assert_eq!(v["residual_tick"], -3);
        assert_eq!(v["period_tick"], 150_000);
        assert_eq!(v["seen_tick"], 150_001);
        assert_eq!(v["start"]["state"], "started");
        assert!(v["start"].get("reason").is_none(), "{v}");
        let dropped = SyncStatus {
            start: SyncStart::Dropped(StartDropReason::NotLocked),
            ..status
        };
        let v = serde_json::to_value(dropped).unwrap();
        assert_eq!(v["start"]["state"], "dropped");
        assert_eq!(v["start"]["reason"], "not_locked");
    }

    #[test]
    fn capabilities_and_map_view_serialize_the_new_names() {
        let caps = Capabilities {
            dio: 25,
            out: 12,
            r#in: 13,
            tick_hz: 150_000_000,
            pattern_tick_hz: 5_000_000,
            pattern_max: 256,
            ring: 16384,
            sync_period_min: 1000,
            sync_period_max: 1_500_000_000,
            features: 0x1ff,
            evbuf: 16384,
            warp_max: 1_500_000_000,
        };
        let v = serde_json::to_value(caps).unwrap();
        assert_eq!(v["tick_hz"], 150_000_000);
        assert_eq!(v["pattern_tick_hz"], 5_000_000);
        assert!(
            v.get("ts_res_ns").is_none() && v.get("tick_ns").is_none(),
            "{v}"
        );
        let view = MapView {
            pins: PinMap::default(),
            fn_count: 2,
        };
        let v = serde_json::to_value(view).unwrap();
        assert_eq!(v["fn_count"], 2);
        assert_eq!(v["pins"]["direction"], 0);
    }

    // --- device errors with continuation lines ---

    fn detail(line: &str) -> ErrorDetail {
        ErrorDetail::parse(line).unwrap()
    }

    #[test]
    fn err_lists_the_continuation_lines_of_a_bad_map_in_order() {
        let e = SdkError::BadMap {
            word: None,
            details: vec![detail("pin=7 owner=fn.pwm0"), detail("pin=8 owner=fn.pwm1")],
        };
        assert_eq!(
            err(e),
            "device error: BAD_MAP (map validation failed)\n  pin=7 owner=fn.pwm0\n  pin=8 owner=fn.pwm1"
        );
    }

    #[test]
    fn err_lists_every_continuation_line_of_no_resource() {
        let e = SdkError::NoResource {
            details: vec![
                detail("fn=uart1 resource=engine need=4 have=1 reason=no_engine"),
                detail("fn=spi0 resource=dma need=2 have=0 reason=no_dma"),
            ],
        };
        let text = err(e);
        assert!(text.starts_with("device error: NO_RESOURCE"), "{text}");
        assert_eq!(text.lines().count(), 3, "{text}");
        assert!(text.contains("\n  fn=uart1 resource=engine need=4 have=1 reason=no_engine"));
        assert!(text.contains("\n  fn=spi0 resource=dma need=2 have=0 reason=no_dma"));
    }

    #[test]
    fn err_keeps_the_reason_word_of_a_bad_map_and_other_errors_plain() {
        let word = SdkError::BadMap {
            word: Some("version".to_string()),
            details: vec![],
        };
        assert_eq!(
            err(word),
            "device error: BAD_MAP (map validation failed): version"
        );
        assert_eq!(
            err(SdkError::NotArmed),
            "device error: NOT_ARMED (timestamp not armed)"
        );
    }

    // --- applying a pin map ---

    #[test]
    fn a_pin_map_applies_as_a_document_without_instances() {
        let pins = PinMap {
            direction: 0x3,
            ..PinMap::default()
        };
        let doc = pins_only_document(pins);
        assert_eq!(doc.pins, pins);
        assert!(doc.functions.is_empty());
        assert!(doc.targets.is_empty());
    }

    // --- function instance arguments ---

    #[test]
    fn pwm_arguments_take_a_duty_or_a_pulse_but_not_both() {
        assert_eq!(
            pwm_args(Some(1000), Some(25.5), None).unwrap(),
            PwmSet {
                freq_hz: Some(1000),
                level: Some(PwmLevel::DutyPct(25.5))
            }
        );
        assert_eq!(
            pwm_args(None, None, Some(1500.0)).unwrap().level,
            Some(PwmLevel::PulseUs(1500.0))
        );
        let e = pwm_args(Some(1000), Some(50.0), Some(1500.0)).unwrap_err();
        assert!(e.contains("exclusive"), "{e}");
        let e = pwm_args(None, None, None).unwrap_err();
        assert!(e.contains("at least one"), "{e}");
    }

    #[test]
    fn servo_target_takes_a_pulse_or_an_angle_but_not_both() {
        assert_eq!(
            servo_target(Some(1500.0), None).unwrap(),
            ServoTarget::PulseUs(1500.0)
        );
        assert_eq!(
            servo_target(None, Some(90.0)).unwrap(),
            ServoTarget::AngleDeg(90.0)
        );
        assert!(servo_target(Some(1500.0), Some(90.0)).is_err());
        assert!(servo_target(None, None).is_err());
    }

    #[test]
    fn control_kind_knows_the_driven_kinds_and_refuses_the_rest() {
        assert_eq!(parse_control_kind("pwm").unwrap(), ControlKind::Pwm);
        assert_eq!(parse_control_kind("servo").unwrap(), ControlKind::Servo);
        assert_eq!(parse_control_kind("clk").unwrap(), ControlKind::Clk);
        assert_eq!(parse_control_kind("clk_count").unwrap(), ControlKind::Clk);
        let e = parse_control_kind("spi").unwrap_err();
        assert!(e.contains("spi"), "{e}");
    }

    #[test]
    fn the_shift_kinds_are_one_control_kind() {
        for kind in ["shift", "shift_in", "shift_in_per", "shift_out"] {
            assert_eq!(
                parse_control_kind(kind).unwrap(),
                ControlKind::Shift,
                "{kind}"
            );
        }
        let e = parse_control_kind("uart").unwrap_err();
        assert!(e.contains("uart") && e.contains("shift"), "{e}");
    }

    #[test]
    fn a_shift_value_is_hex_digits_that_become_big_endian_bytes() {
        assert_eq!(shift_value_bytes("0xABCD").unwrap(), [0xab, 0xcd]);
        assert_eq!(shift_value_bytes("0X0a").unwrap(), [0x0a]);
        // An odd count of digits is padded with a leading zero.
        assert_eq!(shift_value_bytes("0x1ABCD").unwrap(), [0x01, 0xab, 0xcd]);
        for bad in ["", "ABCD", "0x", "0xZZ", "0x-1", "0x 1", "0x12G"] {
            let e = shift_value_bytes(bad).unwrap_err();
            assert!(e.contains("hex"), "{bad}: {e}");
        }
    }

    #[test]
    fn a_shift_set_without_a_width_takes_the_configured_one() {
        // The value is whole bytes, so the SDK can only drop the padding digits of a width it
        // knows: the configured width is looked up when the request names none.
        assert_eq!(shift_set_width(Some(12), || panic!("no lookup")), Ok(12));
        assert_eq!(shift_set_width(None, || Ok(12)), Ok(12));
        assert_eq!(
            shift_set_width(None, || Err("ERR BAD_PARAM".to_string())),
            Err("ERR BAD_PARAM".to_string())
        );
    }

    #[test]
    fn a_shift_value_prints_as_many_digits_as_its_width_needs() {
        assert_eq!(shift_value_text(16, &[0xab, 0xcd]), "0xABCD");
        assert_eq!(shift_value_text(8, &[0x05]), "0x05");
        // The bytes of a width of 12 bits are padded to whole bytes: the leading zero digit goes.
        assert_eq!(shift_value_text(12, &[0x0a, 0xbc]), "0xABC");
        assert_eq!(shift_value_text(1, &[0x01]), "0x1");
        assert_eq!(
            shift_value_text(33, &[0x01, 0xab, 0xcd, 0x00, 0x01]),
            "0x1ABCD0001"
        );
    }

    fn instance(kind: &str, running: bool) -> FnInstance {
        FnInstance {
            id: "x0".to_string(),
            kind: FnKind::from_name(kind),
            signals: Vec::new(),
            running,
            autostart: None,
            period_ns: None,
            buf: None,
        }
    }

    fn value(bits: u16, bytes: &[u8], shadow: bool) -> ShiftValue {
        ShiftValue {
            bits,
            value: bytes.to_vec(),
            shadow,
        }
    }

    #[test]
    fn the_state_of_a_shift_output_is_its_shadow_and_whether_it_runs() {
        let state = shift_state_of(&instance("shift_out", true), || {
            Ok(value(16, &[0xab, 0xcd], true))
        })
        .unwrap();
        assert_eq!(
            state,
            ShiftStateView {
                running: true,
                bits: Some(16),
                value: Some("0xABCD".to_string()),
                shadow: true,
            }
        );
        let stopped = shift_state_of(&instance("shift_out", false), || {
            Ok(value(8, &[0x05], true))
        })
        .unwrap();
        assert!(!stopped.running);
    }

    #[test]
    fn the_state_of_a_one_shot_input_is_a_capture() {
        let state = shift_state_of(&instance("shift_in", false), || {
            Ok(value(8, &[0xa5], false))
        })
        .unwrap();
        assert_eq!(state.value.as_deref(), Some("0xA5"));
        assert!(!state.shadow);
    }

    #[test]
    fn a_running_periodic_capture_owns_the_machine_so_its_state_has_no_value() {
        let state = shift_state_of(&instance("shift_in_per", true), || {
            panic!("shift get would be refused with BUSY while the capture runs")
        })
        .unwrap();
        assert_eq!(
            state,
            ShiftStateView {
                running: true,
                bits: None,
                value: None,
                shadow: false,
            }
        );
        // Stopped, it captures once like a one-shot input.
        let stopped = shift_state_of(&instance("shift_in_per", false), || {
            Ok(value(16, &[0x12, 0x34], false))
        })
        .unwrap();
        assert_eq!(stopped.value.as_deref(), Some("0x1234"));
    }

    #[test]
    fn the_state_of_another_kind_is_refused_and_a_read_failure_is_passed_on() {
        let e = shift_state_of(&instance("pwm", false), || Ok(value(8, &[0], false))).unwrap_err();
        assert!(e.contains("pwm") && e.contains("shift"), "{e}");
        let e = shift_state_of(&instance("shift_in", false), || {
            Err("device error: BUSY".into())
        })
        .unwrap_err();
        assert_eq!(e, "device error: BUSY");
    }
}

/// The safety command bodies against a fake device on a PTY: what the
/// device is sent and how the heartbeat follows the watchdog it ends up
/// with. The heartbeat itself is replaced by a recording starter (its
/// behaviour is covered by the SDK); what is tested is when it is started,
/// restarted and stopped.
#[cfg(all(test, unix))]
mod safety_flow_tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex};
    use std::thread::JoinHandle;
    use std::time::Duration;

    /// What the fake firmware keeps: the safety settings, every command it
    /// was sent (handshake and pings excluded) and the commands it refuses.
    #[derive(Default)]
    struct DeviceModel {
        wdog_ms: u32,
        usbsafe: bool,
        excl: Vec<u32>,
        log: Vec<String>,
        refuse: Vec<&'static str>,
        /// Answered `ping`s: what the real heartbeat sends, kept out of
        /// `log` so command assertions stay about commands.
        pings: u32,
    }

    fn hex_masks<'a>(words: impl Iterator<Item = &'a str>) -> Vec<u32> {
        words
            .map(|w| u32::from_str_radix(w.trim_start_matches("0x"), 16).expect("hex mask"))
            .collect()
    }

    fn answer(model: &mut DeviceModel, cmd: &str) -> Vec<String> {
        if cmd == "version" {
            return vec!["OK fw=0.1.3 proto=2".to_string()];
        }
        if let Some(n) = cmd.strip_prefix("ping ") {
            model.pings += 1;
            return vec![format!("OK pong={n}")];
        }
        model.log.push(cmd.to_string());
        if model.refuse.iter().any(|p| cmd.starts_with(p)) {
            return vec!["ERR BAD_PARAM".to_string()];
        }
        let mut words = cmd.split_whitespace();
        match (words.next(), words.next()) {
            (Some("wdog"), Some(ms)) => {
                model.wdog_ms = ms.parse().expect("wdog ms");
                vec!["OK".to_string()]
            }
            (Some("usbsafe"), Some(on)) => {
                model.usbsafe = on == "on";
                vec!["OK".to_string()]
            }
            (Some("excl"), Some("clear")) => {
                model.excl.clear();
                vec!["OK".to_string()]
            }
            (Some("excl"), Some("set")) => {
                model.excl = hex_masks(words);
                vec!["OK".to_string()]
            }
            (Some("excl"), Some("get")) => {
                let mut lines = vec![format!("OK count={}", model.excl.len())];
                lines.extend(model.excl.iter().map(|m| format!("  mask={m:#010x}")));
                lines
            }
            (Some("safety"), None) => vec![format!(
                "OK wdog_ms={} remaining_ms={} failsafe=0 cause=none usbsafe={} excl={}",
                model.wdog_ms,
                model.wdog_ms,
                u8::from(model.usbsafe),
                model.excl.len()
            )],
            _ => vec!["ERR UNKNOWN_CMD".to_string()],
        }
    }

    struct FakeFirmware {
        model: Arc<Mutex<DeviceModel>>,
        _device: crate::fake_device::FakeDevice,
    }

    impl FakeFirmware {
        fn commands(&self) -> Vec<String> {
            self.model.lock().unwrap().log.clone()
        }

        fn pings(&self) -> u32 {
            self.model.lock().unwrap().pings
        }
    }

    /// A connection to a fake device holding `model`.
    fn open(model: DeviceModel) -> (Connection, FakeFirmware) {
        let model = Arc::new(Mutex::new(model));
        let (conn, device) = crate::fake_device::open({
            let model = Arc::clone(&model);
            move |cmd| answer(&mut model.lock().unwrap(), cmd)
        });
        (
            conn,
            FakeFirmware {
                model,
                _device: device,
            },
        )
    }

    fn inner_with(conn: Connection) -> AppInner {
        AppInner {
            connection: Some(conn),
            ..AppInner::default()
        }
    }

    /// Heartbeat starter that records the timeouts it was asked for.
    #[derive(Default, Clone)]
    struct Starts(Arc<Mutex<Vec<u32>>>);

    impl Starts {
        fn starter(&self) -> impl FnOnce(&mut Connection, u32) -> Result<Arc<AtomicBool>, String> {
            let log = Arc::clone(&self.0);
            move |_, ms| {
                log.lock().unwrap().push(ms);
                Ok(Arc::new(AtomicBool::new(false)))
            }
        }

        fn timeouts(&self) -> Vec<u32> {
            self.0.lock().unwrap().clone()
        }
    }

    fn running_heartbeat(inner: &mut AppInner) -> Arc<AtomicBool> {
        let flag = Arc::new(AtomicBool::new(false));
        inner.heartbeat_stop = Some(Arc::clone(&flag));
        flag
    }

    /// Handle on the monitor thread of a real heartbeat.
    type Monitor = Arc<Mutex<Option<JoinHandle<()>>>>;

    /// Heartbeat starter that runs the SDK's real heartbeat (pinging the fake
    /// firmware) under the same `watch_heartbeat` loop the app uses, only
    /// without a Tauri `AppHandle` to emit failures to. The monitor thread is
    /// kept in `monitor` so a test can wait for it to finish.
    fn real_starter(
        monitor: &Monitor,
    ) -> impl FnOnce(&mut Connection, u32) -> Result<Arc<AtomicBool>, String> {
        let monitor = Arc::clone(monitor);
        move |conn, ms| {
            let heartbeat = conn.start_heartbeat(ms).map_err(err)?;
            let stop = Arc::new(AtomicBool::new(false));
            let thread = std::thread::spawn({
                let stop = Arc::clone(&stop);
                move || {
                    events::watch_heartbeat(
                        &stop,
                        || match heartbeat.wait_failure(Duration::from_millis(20)) {
                            Some(e) => events::HeartbeatPoll::Failed(e.to_string()),
                            None if heartbeat.is_running() => events::HeartbeatPoll::Running,
                            None => events::HeartbeatPoll::Ended,
                        },
                        drop,
                    );
                    heartbeat.stop();
                }
            });
            *monitor.lock().unwrap() = Some(thread);
            Ok(stop)
        }
    }

    /// Block until `cond` holds (up to 5 s).
    fn wait_until(what: &str, mut cond: impl FnMut() -> bool) {
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while !cond() {
            assert!(std::time::Instant::now() < deadline, "timed out: {what}");
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    fn failing_starter(_: &mut Connection, _: u32) -> Result<Arc<AtomicBool>, String> {
        Err("heartbeat thread failed".to_string())
    }

    // --- wdog ---

    #[test]
    fn wdog_enable_sends_the_command_and_starts_the_heartbeat() {
        let (conn, fw) = open(DeviceModel::default());
        let mut inner = inner_with(conn);
        let starts = Starts::default();
        set_watchdog(&mut inner, 500, starts.starter()).unwrap();
        assert_eq!(fw.commands(), ["wdog 500"]);
        assert_eq!(starts.timeouts(), [500]);
        assert!(inner.heartbeat_stop.is_some());
    }

    #[test]
    fn wdog_enable_replaces_a_running_heartbeat() {
        let (conn, _fw) = open(DeviceModel::default());
        let mut inner = inner_with(conn);
        let old = running_heartbeat(&mut inner);
        let starts = Starts::default();
        set_watchdog(&mut inner, 200, starts.starter()).unwrap();
        assert!(old.load(Ordering::Relaxed), "the old heartbeat is stopped");
        assert_eq!(starts.timeouts(), [200]);
    }

    #[test]
    fn wdog_disable_stops_the_heartbeat_and_starts_none() {
        let (conn, fw) = open(DeviceModel {
            wdog_ms: 500,
            ..DeviceModel::default()
        });
        let mut inner = inner_with(conn);
        let old = running_heartbeat(&mut inner);
        let starts = Starts::default();
        set_watchdog(&mut inner, 0, starts.starter()).unwrap();
        assert_eq!(fw.commands(), ["wdog 0"]);
        assert!(old.load(Ordering::Relaxed));
        assert!(starts.timeouts().is_empty());
        assert!(inner.heartbeat_stop.is_none());
    }

    #[test]
    fn wdog_refused_by_the_device_leaves_the_heartbeat_alone() {
        let (conn, _fw) = open(DeviceModel {
            refuse: vec!["wdog"],
            ..DeviceModel::default()
        });
        let mut inner = inner_with(conn);
        let old = running_heartbeat(&mut inner);
        let starts = Starts::default();
        let error = set_watchdog(&mut inner, 500, starts.starter()).unwrap_err();
        assert!(error.contains("BAD_PARAM"), "{error}");
        assert!(!old.load(Ordering::Relaxed), "the old watchdog still runs");
        assert!(starts.timeouts().is_empty());
    }

    #[test]
    fn wdog_whose_heartbeat_cannot_start_is_switched_off_again() {
        let (conn, fw) = open(DeviceModel::default());
        let mut inner = inner_with(conn);
        let error = set_watchdog(&mut inner, 500, failing_starter).unwrap_err();
        assert!(error.contains("heartbeat thread failed"), "{error}");
        // A watchdog nobody feeds would trip the device; it is disabled.
        assert_eq!(fw.commands(), ["wdog 500", "wdog 0"]);
        assert!(inner.heartbeat_stop.is_none());
    }

    #[test]
    fn wdog_whose_heartbeat_cannot_start_reports_a_failed_revert_too() {
        let (conn, fw) = open(DeviceModel::default());
        let mut inner = inner_with(conn);
        // The revert is the second `wdog`; make the device refuse it by
        // refusing "wdog 0" only.
        fw.model.lock().unwrap().refuse = vec!["wdog 0"];
        let error = set_watchdog(&mut inner, 500, failing_starter).unwrap_err();
        assert!(error.contains("heartbeat thread failed"), "{error}");
        assert!(error.contains("could not be disabled"), "{error}");
    }

    // --- apply_safety ---

    fn config(watchdog_ms: u32) -> SafetyConfig {
        SafetyConfig {
            watchdog_ms,
            usbsafe: true,
            groups: vec![0x3, 0xc],
        }
    }

    #[test]
    fn apply_safety_starts_the_heartbeat_for_the_applied_watchdog() {
        let (conn, fw) = open(DeviceModel::default());
        let mut inner = inner_with(conn);
        let starts = Starts::default();
        let applied = apply_and_follow(&mut inner, &config(300), starts.starter()).unwrap();
        assert_eq!(applied.wdog_ms, 300);
        assert_eq!(starts.timeouts(), [300]);
        assert_eq!(
            fw.commands()[..3],
            ["excl set 0x3 0xc", "usbsafe on", "wdog 300"]
        );
    }

    #[test]
    fn apply_safety_without_a_watchdog_stops_the_running_heartbeat() {
        let (conn, _fw) = open(DeviceModel {
            wdog_ms: 500,
            ..DeviceModel::default()
        });
        let mut inner = inner_with(conn);
        let old = running_heartbeat(&mut inner);
        let starts = Starts::default();
        apply_and_follow(&mut inner, &config(0), starts.starter()).unwrap();
        assert!(old.load(Ordering::Relaxed));
        assert!(starts.timeouts().is_empty());
        assert!(inner.heartbeat_stop.is_none());
    }

    #[test]
    fn failed_apply_aligns_the_heartbeat_with_the_real_watchdog() {
        // `usbsafe` is refused after `excl set` went through; the device
        // still has the watchdog it had before (250 ms).
        let (conn, fw) = open(DeviceModel {
            wdog_ms: 250,
            refuse: vec!["usbsafe"],
            ..DeviceModel::default()
        });
        let mut inner = inner_with(conn);
        let old = running_heartbeat(&mut inner);
        let starts = Starts::default();
        let error = apply_and_follow(&mut inner, &config(300), starts.starter()).unwrap_err();
        assert!(error.contains("BAD_PARAM"), "{error}");
        assert!(!error.contains("heartbeat not aligned"), "{error}");
        assert!(old.load(Ordering::Relaxed), "the old heartbeat is replaced");
        assert_eq!(starts.timeouts(), [250]);
        assert_eq!(fw.commands().last().map(String::as_str), Some("safety"));
    }

    #[test]
    fn failed_apply_that_cannot_read_safety_reports_both() {
        let (conn, _fw) = open(DeviceModel {
            refuse: vec!["usbsafe", "safety"],
            ..DeviceModel::default()
        });
        let mut inner = inner_with(conn);
        let starts = Starts::default();
        let error = apply_and_follow(&mut inner, &config(300), starts.starter()).unwrap_err();
        assert!(error.contains("BAD_PARAM"), "{error}");
        assert!(error.contains("heartbeat not aligned"), "{error}");
        assert!(starts.timeouts().is_empty());
    }

    // --- heartbeat end ---

    /// Run a real 100 ms watchdog heartbeat (a ping every 25 ms) against the
    /// fake firmware and wait until it has been fed.
    fn running_real_heartbeat(
        fw: &FakeFirmware,
        inner: &mut AppInner,
        monitor: &Monitor,
    ) -> Arc<AtomicBool> {
        set_watchdog(inner, 100, real_starter(monitor)).unwrap();
        wait_until("the heartbeat feeds the device", || fw.pings() >= 3);
        Arc::clone(inner.heartbeat_stop.as_ref().expect("heartbeat running"))
    }

    /// Nothing but the `wdog` command was ever sent: no `outputs reset`, no
    /// `write`, nothing that changes an output.
    fn assert_no_output_change(fw: &FakeFirmware) {
        assert_eq!(fw.commands(), ["wdog 100"]);
    }

    /// After `stopped`, the heartbeat must stay silent for several periods.
    fn assert_silent(fw: &FakeFirmware) {
        let settled = fw.pings();
        std::thread::sleep(Duration::from_millis(200)); // 8 periods
        assert_eq!(fw.pings(), settled, "no ping after the heartbeat ended");
    }

    #[test]
    fn heartbeat_stops_without_output_change() {
        let (conn, fw) = open(DeviceModel::default());
        let mut inner = inner_with(conn);
        let monitor = Monitor::default();
        let flag = running_real_heartbeat(&fw, &mut inner, &monitor);

        // Disconnect: the heartbeat ends and the device is told nothing.
        inner.release_connection();
        assert!(
            flag.load(Ordering::Relaxed),
            "the heartbeat is told to stop"
        );
        assert!(inner.heartbeat_stop.is_none() && inner.connection.is_none());
        monitor.lock().unwrap().take().unwrap().join().unwrap();

        assert_silent(&fw);
        assert_no_output_change(&fw);
    }

    #[test]
    fn heartbeat_ends_when_the_connection_is_dropped_without_output_change() {
        let (conn, fw) = open(DeviceModel::default());
        let mut inner = inner_with(conn);
        let monitor = Monitor::default();
        let flag = running_real_heartbeat(&fw, &mut inner, &monitor);

        // The connection goes away (a reset or an unplug) without anyone
        // stopping the heartbeat: it notices by itself and ends.
        inner.connection = None;
        wait_until("the monitor sees the heartbeat end", || {
            flag.load(Ordering::Relaxed)
        });
        monitor.lock().unwrap().take().unwrap().join().unwrap();

        assert_silent(&fw);
        assert_no_output_change(&fw);
    }

    // --- connect ---

    #[test]
    fn attach_keeps_an_already_enabled_watchdog_fed() {
        let (conn, _fw) = open(DeviceModel {
            wdog_ms: 250,
            ..DeviceModel::default()
        });
        let mut inner = AppInner::default();
        let starts = Starts::default();
        attach(&mut inner, conn, device_info(), true, starts.starter()).unwrap();
        assert_eq!(starts.timeouts(), [250]);
        assert!(inner.connection.is_some() && inner.device_info.is_some());
        assert!(inner.heartbeat_stop.is_some());
    }

    #[test]
    fn attach_to_a_device_without_watchdog_sends_nothing() {
        let (conn, fw) = open(DeviceModel::default());
        let mut inner = AppInner::default();
        let starts = Starts::default();
        attach(&mut inner, conn, device_info(), false, starts.starter()).unwrap();
        assert!(fw.commands().is_empty());
        assert!(starts.timeouts().is_empty());
        assert!(inner.connection.is_some());
    }

    #[test]
    fn attach_with_a_disabled_watchdog_starts_no_heartbeat() {
        let (conn, fw) = open(DeviceModel::default());
        let mut inner = AppInner::default();
        let starts = Starts::default();
        attach(&mut inner, conn, device_info(), true, starts.starter()).unwrap();
        assert_eq!(fw.commands(), ["safety"]);
        assert!(starts.timeouts().is_empty());
        assert!(inner.heartbeat_stop.is_none());
    }

    #[test]
    fn attach_that_cannot_align_the_heartbeat_drops_the_connection() {
        let (conn, _fw) = open(DeviceModel {
            wdog_ms: 250,
            ..DeviceModel::default()
        });
        let mut inner = AppInner::default();
        let error = attach(&mut inner, conn, device_info(), true, failing_starter).unwrap_err();
        assert!(error.contains("heartbeat thread failed"), "{error}");
        assert!(inner.connection.is_none() && inner.device_info.is_none());
        assert!(inner.heartbeat_stop.is_none());
    }

    fn device_info() -> DeviceInfo {
        DeviceInfo {
            uid: "0123456789ABCDEF".to_string(),
            device_number: None,
            port: "fake".to_string(),
            version: Some("0.1.3".to_string()),
        }
    }
}

/// Applying a map against a scripted device on a PTY: which commands the
/// device is sent (R-095: `map stage`, `map check`, `map commit`, never the
/// removed single-line replacement), what happens when the check or the commit is refused, and what
/// the error text carries.
#[cfg(all(test, unix))]
mod map_flow_tests {
    use super::*;
    use std::io::{Read, Write};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex};
    use std::thread::JoinHandle;
    use std::time::Duration;

    use serialport::{SerialPort, TTYPort};

    /// The device's answer to a command line (without CR/LF): its lines.
    type Answer = Box<dyn FnMut(&str) -> Vec<String> + Send>;

    struct ScriptedDevice {
        log: Arc<Mutex<Vec<String>>>,
        stop: Arc<AtomicBool>,
        thread: Option<JoinHandle<()>>,
    }

    impl ScriptedDevice {
        /// Every command the connection sent after the handshake.
        fn commands(&self) -> Vec<String> {
            self.log.lock().unwrap().clone()
        }
    }

    impl Drop for ScriptedDevice {
        fn drop(&mut self) {
            self.stop.store(true, Ordering::Relaxed);
            if let Some(t) = self.thread.take() {
                drop(t.join());
            }
        }
    }

    fn open(mut answer: Answer) -> (Connection, ScriptedDevice) {
        // `TTYPort::pair` goes through the thread-unsafe `ptsname`.
        static PAIR_LOCK: Mutex<()> = Mutex::new(());
        let (mut master, slave) = {
            let _guard = PAIR_LOCK.lock().unwrap_or_else(|e| e.into_inner());
            TTYPort::pair().expect("PTY pair")
        };
        let log = Arc::new(Mutex::new(Vec::new()));
        let stop = Arc::new(AtomicBool::new(false));
        let thread = std::thread::spawn({
            let log = Arc::clone(&log);
            let stop = Arc::clone(&stop);
            move || {
                master
                    .set_timeout(Duration::from_millis(20))
                    .expect("set_timeout");
                let mut acc: Vec<u8> = Vec::new();
                let mut chunk = [0u8; 256];
                while !stop.load(Ordering::Relaxed) {
                    match master.read(&mut chunk) {
                        Ok(0) => break,
                        Ok(n) => {
                            acc.extend_from_slice(&chunk[..n]);
                            while let Some(pos) = acc.iter().position(|&b| b == b'\n') {
                                let line: Vec<u8> = acc.drain(..=pos).collect();
                                let cmd = String::from_utf8_lossy(&line)
                                    .trim_end_matches(['\r', '\n'])
                                    .to_string();
                                if cmd.is_empty() {
                                    continue;
                                }
                                let lines = if cmd == "version" {
                                    vec!["OK fw=0.1.3 proto=2".to_string()]
                                } else {
                                    log.lock().unwrap().push(cmd.clone());
                                    answer(&cmd)
                                };
                                let wire: String =
                                    lines.iter().map(|l| format!("{l}\r\n")).collect();
                                master.write_all(wire.as_bytes()).expect("device write");
                            }
                        }
                        Err(ref e) if e.kind() == std::io::ErrorKind::TimedOut => {}
                        Err(_) => break,
                    }
                }
            }
        });
        let mut conn = Connection::from_port(Box::new(slave)).expect("connect");
        conn.set_timeout(Duration::from_millis(500));
        (
            conn,
            ScriptedDevice {
                log,
                stop,
                thread: Some(thread),
            },
        )
    }

    fn ok(_: &str) -> Vec<String> {
        vec!["OK".to_string()]
    }

    fn apply(conn: &mut Connection, map: &PinMap, force: bool) -> Result<Vec<MapChange>, String> {
        apply_pin_map(conn, *map, force)
    }

    fn two_outputs() -> PinMap {
        PinMap {
            direction: 0x3,
            pull_down: 0x0c7f_fffc,
            edge: 0x0c7f_fffc,
            ..PinMap::default()
        }
    }

    #[test]
    fn a_pin_map_goes_out_as_stage_check_commit_and_never_as_the_removed_map_set() {
        let (mut conn, device) = open(Box::new(|cmd| {
            if cmd == "map check" || cmd == "map commit" {
                vec!["OK count=0".to_string()]
            } else {
                ok(cmd)
            }
        }));
        let changes = apply(&mut conn, &two_outputs(), false).unwrap();
        assert!(changes.is_empty());
        let commands = device.commands();
        assert!(commands[0].starts_with("map stage count="), "{commands:?}");
        let n_rows = commands
            .iter()
            .filter(|c| c.starts_with("map stage row="))
            .count();
        let count: usize = commands[0]
            .trim_start_matches("map stage count=")
            .parse()
            .unwrap();
        assert_eq!(n_rows, count);
        assert_eq!(
            &commands[commands.len() - 2..],
            ["map check".to_string(), "map commit".to_string()]
        );
        assert!(commands.iter().all(|c| !c.starts_with("map set")));
        // The `map stage` rows state every DIO pin, as the golden does.
        assert!(commands.iter().any(|c| c.contains("GP0=dir=out")));
    }

    #[test]
    fn a_refused_check_is_not_committed_and_lists_its_lines_in_order() {
        let (mut conn, device) = open(Box::new(|cmd| {
            if cmd == "map check" {
                vec![
                    "ERR BAD_MAP count=2".to_string(),
                    "  pin=7 owner=fn.pwm0".to_string(),
                    "  pin=8 owner=fn.pwm1".to_string(),
                ]
            } else {
                ok(cmd)
            }
        }));
        let text = apply(&mut conn, &two_outputs(), false).unwrap_err();
        assert!(text.contains("BAD_MAP"), "{text}");
        let pin7 = text.find("pin=7 owner=fn.pwm0").expect("first line");
        let pin8 = text.find("pin=8 owner=fn.pwm1").expect("second line");
        assert!(pin7 < pin8, "{text}");
        let commands = device.commands();
        assert_eq!(commands.last().map(String::as_str), Some("map check"));
        assert!(!commands.iter().any(|c| c.starts_with("map commit")));
    }

    #[test]
    fn a_commit_that_runs_out_of_resources_lists_every_line() {
        let (mut conn, _device) = open(Box::new(|cmd| {
            if cmd == "map check" {
                vec!["OK count=0".to_string()]
            } else if cmd == "map commit" {
                vec![
                    "ERR NO_RESOURCE count=2".to_string(),
                    "  fn=uart1 resource=engine need=4 have=1 reason=no_engine".to_string(),
                    "  fn=spi0 resource=dma need=2 have=0 reason=no_dma".to_string(),
                ]
            } else {
                ok(cmd)
            }
        }));
        let text = apply(&mut conn, &two_outputs(), false).unwrap_err();
        assert!(text.contains("NO_RESOURCE"), "{text}");
        assert!(text.contains("fn=uart1 resource=engine need=4 have=1 reason=no_engine"));
        assert!(text.contains("fn=spi0 resource=dma need=2 have=0 reason=no_dma"));
    }

    #[test]
    fn force_reaches_map_commit_only_when_asked_for() {
        let (mut conn, device) = open(Box::new(|cmd| {
            if cmd == "map check" || cmd.starts_with("map commit") {
                vec!["OK count=0".to_string()]
            } else {
                ok(cmd)
            }
        }));
        apply(&mut conn, &two_outputs(), false).unwrap();
        apply(&mut conn, &two_outputs(), true).unwrap();
        let commits: Vec<String> = device
            .commands()
            .into_iter()
            .filter(|c| c.starts_with("map commit"))
            .collect();
        assert_eq!(commits, ["map commit", "map commit force"]);
    }

    #[test]
    fn a_function_instance_is_started_stopped_and_read_through_the_sdk() {
        let (mut conn, device) = open(Box::new(|cmd| {
            if cmd.starts_with("pwm state") {
                vec!["OK running=1 actual=25.0".to_string()]
            } else {
                ok(cmd)
            }
        }));
        conn.pwm_start(&["pwm0"]).unwrap();
        let state = conn.pwm_state("pwm0").unwrap();
        assert!(state.running);
        conn.pwm_stop(&["pwm0"]).unwrap();
        assert_eq!(
            device.commands(),
            ["pwm start pwm0", "pwm state pwm0", "pwm stop pwm0"]
        );
    }

    /// HOST-013: a device of the old wire still opens on `proto=2`; the
    /// connect step that reads its capabilities fails with the SDK's
    /// old-wire message, which the frontend shows as it is.
    #[test]
    fn connecting_to_an_old_wire_device_fails_with_an_explicit_error() {
        let (mut conn, device) = open(Box::new(|cmd| {
            match cmd {
            "info" => vec!["OK uid=0123456789ABCDEF devnum=255".to_string()],
            "caps" => vec![
                "OK dio=25 out=2 in=23 ts_res_ns=40 tick_ns=200 pattern=256 ring=256 feat=0x00000003"
                    .to_string(),
            ],
            _ => vec!["ERR UNKNOWN_CMD".to_string()],
        }
        }));
        let message = identify(&mut conn).unwrap_err();
        assert!(message.starts_with("old wire firmware: "), "{message}");
        assert!(message.contains("tick_hz"), "{message}");
        assert_eq!(device.commands(), ["info", "caps"]);
    }

    #[test]
    fn a_map_get_of_v2_is_an_old_wire_error_for_the_frontend() {
        let (mut conn, _device) = open(Box::new(|_| {
            vec![
                "OK v=2 flags=0x00 dir=0x0000000f pu=0x000000f0 pd=0x0c7fff00 def=0x00000005 \
                 opol=0x00000008 ipol=0x00000100 edge=0x0c7ffff0"
                    .to_string(),
            ]
        }));
        let message = conn.map_get().map_err(err).unwrap_err();
        assert!(message.starts_with("old wire firmware: "), "{message}");
        assert!(message.contains("v=2"), "{message}");
    }
}

/// The run controls and the instance list against a fake device on a PTY: the commands a kind is
/// sent and what the state of a shift register is made of.
#[cfg(all(test, unix))]
mod fn_flow_tests {
    use super::*;
    use std::sync::{Arc, Mutex};

    /// A device with one shift output (`leds0`, running, holding 0xABCD), one periodic input
    /// (`keyp`) and a one-shot input (`keys0`); records every command after the handshake.
    fn device(
        keyp_running: bool,
    ) -> (
        Connection,
        Arc<Mutex<Vec<String>>>,
        crate::fake_device::FakeDevice,
    ) {
        let log = Arc::new(Mutex::new(Vec::new()));
        let (conn, device) = crate::fake_device::open({
            let log = Arc::clone(&log);
            move |cmd| {
                if cmd == "version" {
                    return vec!["OK fw=0.1.3 proto=2".to_string()];
                }
                log.lock().unwrap().push(cmd.to_string());
                match cmd {
                    "map fn" => vec![
                        "OK count=3".to_string(),
                        "  fn=keys0 kind=shift_in clk=GP10 data=GP11 load=GP12 running=0"
                            .to_string(),
                        format!(
                            "  fn=keyp kind=shift_in_per clk=GP14 data=GP15 load=GP16 running={}",
                            u8::from(keyp_running)
                        ),
                        "  fn=leds0 kind=shift_out clk=GP17 data=GP18 latch=GP19 running=1"
                            .to_string(),
                    ],
                    "shift get leds0" => vec!["OK bits=16 value=0xABCD source=shadow".to_string()],
                    "shift get keys0" => vec!["OK bits=8 value=0xA5".to_string()],
                    "shift get keyp" => vec!["OK bits=8 value=0x5A".to_string()],
                    "shift start ghost" => vec!["ERR BAD_PARAM fn=ghost".to_string()],
                    c if c.starts_with("shift start ") || c.starts_with("shift stop ") => {
                        vec!["OK".to_string()]
                    }
                    _ => vec!["ERR UNKNOWN_CMD".to_string()],
                }
            }
        });
        (conn, log, device)
    }

    fn sent(log: &Arc<Mutex<Vec<String>>>) -> Vec<String> {
        log.lock().unwrap().clone()
    }

    #[test]
    fn a_shift_register_starts_and_stops_one_instance_after_the_other() {
        let (mut conn, log, _device) = device(false);
        control_start(&mut conn, ControlKind::Shift, &["leds0", "keyp"]).unwrap();
        control_stop(&mut conn, ControlKind::Shift, &["leds0", "keyp"]).unwrap();
        assert_eq!(
            sent(&log),
            [
                "shift start leds0",
                "shift start keyp",
                "shift stop leds0",
                "shift stop keyp"
            ]
        );
    }

    #[test]
    fn the_first_refused_start_ends_the_run_and_says_why() {
        let (mut conn, log, _device) = device(false);
        let e = control_start(&mut conn, ControlKind::Shift, &["ghost", "leds0"]).unwrap_err();
        assert!(err(e).contains("BAD_PARAM"), "the refusal is named");
        assert_eq!(
            sent(&log),
            ["shift start ghost"],
            "nothing is started after it"
        );
    }

    #[test]
    fn the_state_of_an_output_reads_its_shadow_and_follows_the_map_for_running() {
        let (mut conn, log, _device) = device(false);
        let state = read_shift_state(&mut conn, "leds0").unwrap();
        assert_eq!(
            state,
            ShiftStateView {
                running: true,
                bits: Some(16),
                value: Some("0xABCD".to_string()),
                shadow: true,
            }
        );
        assert_eq!(sent(&log), ["map fn", "shift get leds0"]);
    }

    #[test]
    fn the_state_of_a_running_capture_does_not_ask_the_device_for_a_value() {
        let (mut conn, log, _device) = device(true);
        let state = read_shift_state(&mut conn, "keyp").unwrap();
        assert!(state.running && state.value.is_none());
        assert_eq!(sent(&log), ["map fn"], "shift get would be BUSY");
    }

    #[test]
    fn the_state_of_an_instance_that_is_not_in_the_map_says_so() {
        let (mut conn, _log, _device) = device(false);
        let e = read_shift_state(&mut conn, "ghost").unwrap_err();
        assert!(e.contains("ghost"), "{e}");
        let e = read_shift_state(&mut conn, "nothing").unwrap_err();
        assert!(e.contains("no function instance"), "{e}");
    }
}
