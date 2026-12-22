//! The virtual buses of the function instances (`spi`, `i2c`, `uart`): the limits, the
//! configuration and the transfers of one instance. Thin typed wrappers over the SDK calls
//! against the shared connection; the bytes of a transfer travel as numbers, not as hex text.

use serde::Deserialize;
use tauri::State;
use tcapi_sdk::{
    Connection, I2cCaps, I2cCfg, I2cConfig, I2cScan, SpiCaps, SpiCfg, SpiConfig, UartCaps, UartCfg,
    UartConfig, XferResult,
};

use crate::commands::err;
use crate::state::{with_state, SharedState};

/// The three I2C transactions of `i2c read|write|write_read`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum I2cOp {
    Read,
    Write,
    WriteRead,
}

/// What the transaction `op` needs: `read` and `write_read` count the bytes to read, `write`
/// and `write_read` carry the bytes to write. A missing part is told before anything is sent.
pub fn i2c_transfer(
    conn: &mut Connection,
    id: &str,
    op: I2cOp,
    addr: u16,
    tx: &[u8],
    rx: Option<u32>,
    unstick: bool,
) -> Result<XferResult, String> {
    let need_rx = || rx.ok_or_else(|| "i2c read needs rx, the number of bytes to read".to_string());
    match op {
        I2cOp::Read => conn.i2c_read(id, addr, need_rx()?, unstick),
        I2cOp::Write => conn.i2c_write(id, addr, tx, unstick),
        I2cOp::WriteRead => conn.i2c_write_read(id, addr, tx, need_rx()?, unstick),
    }
    .map_err(err)
}

#[tauri::command]
pub async fn spi_caps(state: State<'_, SharedState>) -> Result<SpiCaps, String> {
    let shared = state.inner().clone();
    with_state(shared, |inner| inner.conn()?.spi_caps().map_err(err)).await
}

/// `spi cfg <id> ...`: replace the configuration of an SPI instance and start it.
#[tauri::command]
pub async fn spi_cfg(
    state: State<'_, SharedState>,
    id: String,
    cfg: SpiCfg,
) -> Result<SpiConfig, String> {
    let shared = state.inner().clone();
    with_state(shared, move |inner| {
        inner.conn()?.spi_cfg(&id, &cfg).map_err(err)
    })
    .await
}

/// `spi xfer <id> [cs=<n>] [tx=<hex>] [rx=<n>]`: one chip-select frame.
#[tauri::command]
pub async fn spi_xfer(
    state: State<'_, SharedState>,
    id: String,
    cs: Option<u8>,
    tx: Vec<u8>,
    rx: Option<u32>,
) -> Result<XferResult, String> {
    let shared = state.inner().clone();
    with_state(shared, move |inner| {
        inner.conn()?.spi_xfer(&id, cs, &tx, rx).map_err(err)
    })
    .await
}

#[tauri::command]
pub async fn i2c_caps(state: State<'_, SharedState>) -> Result<I2cCaps, String> {
    let shared = state.inner().clone();
    with_state(shared, |inner| inner.conn()?.i2c_caps().map_err(err)).await
}

/// `i2c cfg <id> ...`: replace the configuration of an I2C instance and start it.
#[tauri::command]
pub async fn i2c_cfg(
    state: State<'_, SharedState>,
    id: String,
    cfg: I2cCfg,
) -> Result<I2cConfig, String> {
    let shared = state.inner().clone();
    with_state(shared, move |inner| {
        inner.conn()?.i2c_cfg(&id, &cfg).map_err(err)
    })
    .await
}

/// `i2c read|write|write_read <id> addr=<a> ...`: one transaction.
#[tauri::command]
pub async fn i2c_xfer(
    state: State<'_, SharedState>,
    id: String,
    op: I2cOp,
    addr: u16,
    tx: Vec<u8>,
    rx: Option<u32>,
    unstick: bool,
) -> Result<XferResult, String> {
    let shared = state.inner().clone();
    with_state(shared, move |inner| {
        i2c_transfer(inner.conn()?, &id, op, addr, &tx, rx, unstick)
    })
    .await
}

/// `i2c scan <id> [unstick=1]`: the addresses that acknowledged.
#[tauri::command]
pub async fn i2c_scan(
    state: State<'_, SharedState>,
    id: String,
    unstick: bool,
) -> Result<I2cScan, String> {
    let shared = state.inner().clone();
    with_state(shared, move |inner| {
        inner.conn()?.i2c_scan(&id, unstick).map_err(err)
    })
    .await
}

#[tauri::command]
pub async fn uart_caps(state: State<'_, SharedState>) -> Result<UartCaps, String> {
    let shared = state.inner().clone();
    with_state(shared, |inner| inner.conn()?.uart_caps().map_err(err)).await
}

/// `uart cfg <id> ...`: replace the configuration of a UART instance and start it.
#[tauri::command]
pub async fn uart_cfg(
    state: State<'_, SharedState>,
    id: String,
    cfg: UartCfg,
) -> Result<UartConfig, String> {
    let shared = state.inner().clone();
    with_state(shared, move |inner| {
        inner.conn()?.uart_cfg(&id, &cfg).map_err(err)
    })
    .await
}

/// `uart send <id> tx=<hex>`: queue bytes; answers how many were queued.
#[tauri::command]
pub async fn uart_send(
    state: State<'_, SharedState>,
    id: String,
    tx: Vec<u8>,
) -> Result<u32, String> {
    let shared = state.inner().clone();
    with_state(shared, move |inner| {
        inner.conn()?.uart_send(&id, &tx).map_err(err)
    })
    .await
}

/// `uart rx <id> on|off`: start or stop the `! UART_RX` push of the received bytes.
#[tauri::command]
pub async fn uart_rx(state: State<'_, SharedState>, id: String, on: bool) -> Result<(), String> {
    let shared = state.inner().clone();
    with_state(shared, move |inner| {
        inner.conn()?.uart_rx(&id, on).map_err(err)
    })
    .await
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};

    /// A device that answers `reply` to every command after the handshake and records them.
    fn device(
        reply: Vec<String>,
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
                reply.clone()
            }
        });
        (conn, log, device)
    }

    fn sent(log: &Arc<Mutex<Vec<String>>>) -> Vec<String> {
        log.lock().unwrap().clone()
    }

    #[test]
    fn i2c_read_counts_the_bytes_and_write_carries_them() {
        let (mut conn, log, _device) = device(vec!["OK wrote=0 len=2 data=a1b2".to_string()]);
        let read = i2c_transfer(&mut conn, "i0", I2cOp::Read, 0x48, &[], Some(2), false).unwrap();
        assert_eq!(read.data, vec![0xa1, 0xb2]);
        i2c_transfer(
            &mut conn,
            "i0",
            I2cOp::Write,
            0x48,
            &[0x10, 0x20],
            None,
            true,
        )
        .unwrap();
        i2c_transfer(
            &mut conn,
            "i0",
            I2cOp::WriteRead,
            0x48,
            &[0x10],
            Some(2),
            false,
        )
        .unwrap();
        assert_eq!(
            sent(&log),
            [
                "i2c read i0 addr=0x48 rx=2",
                "i2c write i0 addr=0x48 tx=1020 unstick=1",
                "i2c write_read i0 addr=0x48 tx=10 rx=2",
            ]
        );
    }

    #[test]
    fn an_i2c_read_without_a_byte_count_is_refused_before_anything_is_sent() {
        let (mut conn, log, _device) = device(vec!["OK".to_string()]);
        let text = i2c_transfer(&mut conn, "i0", I2cOp::Read, 0x48, &[], None, false).unwrap_err();
        assert!(text.contains("needs rx"), "{text}");
        let text =
            i2c_transfer(&mut conn, "i0", I2cOp::WriteRead, 0x48, &[1], None, false).unwrap_err();
        assert!(text.contains("needs rx"), "{text}");
        assert!(sent(&log).is_empty());
    }

    #[test]
    fn a_nak_is_the_error_text_of_the_transfer() {
        let (mut conn, _log, _device) = device(vec!["ERR NAK at=addr".to_string()]);
        let text =
            i2c_transfer(&mut conn, "i0", I2cOp::Write, 0x48, &[1], None, false).unwrap_err();
        assert!(text.contains("NAK"), "{text}");
    }

    #[test]
    fn the_spi_and_uart_commands_are_the_sdk_ones() {
        let (mut conn, log, _device) = device(vec!["OK len=1 data=5a".to_string()]);
        let got = conn
            .spi_xfer("s0", Some(1), &[0x5a], Some(1))
            .map_err(err)
            .unwrap();
        assert_eq!(got.data, vec![0x5a]);
        assert_eq!(sent(&log), ["spi xfer s0 cs=1 tx=5a rx=1"]);
    }

    #[test]
    fn the_command_arguments_come_from_the_editor_json() {
        let cfg: SpiCfg = serde_json::from_str(
            r#"{"mode":1,"hz":1000000,"bits":null,"order":"msb","cs_pol":"low"}"#,
        )
        .unwrap_or_else(|e| panic!("{e}"));
        assert_eq!(cfg.mode, Some(1));
        assert_eq!(cfg.bits, None);
        let op: I2cOp = serde_json::from_str("\"write_read\"").unwrap();
        assert_eq!(op, I2cOp::WriteRead);
    }
}
