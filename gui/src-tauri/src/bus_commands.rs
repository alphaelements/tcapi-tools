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

/// The body of each command against a connection, so that a test can run it against a fake
/// device and read the wire it sent. The Tauri commands below only take the shared connection.
pub mod run {
    use super::{err, i2c_transfer, I2cOp};
    use tcapi_sdk::{
        Connection, I2cCaps, I2cCfg, I2cConfig, I2cScan, SpiCaps, SpiCfg, SpiConfig, UartCaps,
        UartCfg, UartConfig, XferResult,
    };

    pub fn spi_caps(conn: &mut Connection) -> Result<SpiCaps, String> {
        conn.spi_caps().map_err(err)
    }

    pub fn spi_cfg(conn: &mut Connection, id: &str, cfg: &SpiCfg) -> Result<SpiConfig, String> {
        conn.spi_cfg(id, cfg).map_err(err)
    }

    pub fn spi_xfer(
        conn: &mut Connection,
        id: &str,
        cs: Option<u8>,
        tx: &[u8],
        rx: Option<u32>,
    ) -> Result<XferResult, String> {
        conn.spi_xfer(id, cs, tx, rx).map_err(err)
    }

    pub fn i2c_caps(conn: &mut Connection) -> Result<I2cCaps, String> {
        conn.i2c_caps().map_err(err)
    }

    pub fn i2c_cfg(conn: &mut Connection, id: &str, cfg: &I2cCfg) -> Result<I2cConfig, String> {
        conn.i2c_cfg(id, cfg).map_err(err)
    }

    pub fn i2c_xfer(
        conn: &mut Connection,
        id: &str,
        op: I2cOp,
        addr: u16,
        tx: &[u8],
        rx: Option<u32>,
        unstick: bool,
    ) -> Result<XferResult, String> {
        i2c_transfer(conn, id, op, addr, tx, rx, unstick)
    }

    pub fn i2c_scan(conn: &mut Connection, id: &str, unstick: bool) -> Result<I2cScan, String> {
        conn.i2c_scan(id, unstick).map_err(err)
    }

    pub fn uart_caps(conn: &mut Connection) -> Result<UartCaps, String> {
        conn.uart_caps().map_err(err)
    }

    pub fn uart_cfg(conn: &mut Connection, id: &str, cfg: &UartCfg) -> Result<UartConfig, String> {
        conn.uart_cfg(id, cfg).map_err(err)
    }

    pub fn uart_send(conn: &mut Connection, id: &str, tx: &[u8]) -> Result<u32, String> {
        conn.uart_send(id, tx).map_err(err)
    }

    pub fn uart_rx(conn: &mut Connection, id: &str, on: bool) -> Result<(), String> {
        conn.uart_rx(id, on).map_err(err)
    }
}

#[tauri::command]
pub async fn spi_caps(state: State<'_, SharedState>) -> Result<SpiCaps, String> {
    let shared = state.inner().clone();
    with_state(shared, |inner| run::spi_caps(inner.conn()?)).await
}

/// `spi cfg <id> ...`: replace the configuration of an SPI instance and start it.
#[tauri::command]
pub async fn spi_cfg(
    state: State<'_, SharedState>,
    id: String,
    cfg: SpiCfg,
) -> Result<SpiConfig, String> {
    let shared = state.inner().clone();
    with_state(shared, move |inner| run::spi_cfg(inner.conn()?, &id, &cfg)).await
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
        run::spi_xfer(inner.conn()?, &id, cs, &tx, rx)
    })
    .await
}

#[tauri::command]
pub async fn i2c_caps(state: State<'_, SharedState>) -> Result<I2cCaps, String> {
    let shared = state.inner().clone();
    with_state(shared, |inner| run::i2c_caps(inner.conn()?)).await
}

/// `i2c cfg <id> ...`: replace the configuration of an I2C instance and start it.
#[tauri::command]
pub async fn i2c_cfg(
    state: State<'_, SharedState>,
    id: String,
    cfg: I2cCfg,
) -> Result<I2cConfig, String> {
    let shared = state.inner().clone();
    with_state(shared, move |inner| run::i2c_cfg(inner.conn()?, &id, &cfg)).await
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
        run::i2c_xfer(inner.conn()?, &id, op, addr, &tx, rx, unstick)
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
        run::i2c_scan(inner.conn()?, &id, unstick)
    })
    .await
}

#[tauri::command]
pub async fn uart_caps(state: State<'_, SharedState>) -> Result<UartCaps, String> {
    let shared = state.inner().clone();
    with_state(shared, |inner| run::uart_caps(inner.conn()?)).await
}

/// `uart cfg <id> ...`: replace the configuration of a UART instance and start it.
#[tauri::command]
pub async fn uart_cfg(
    state: State<'_, SharedState>,
    id: String,
    cfg: UartCfg,
) -> Result<UartConfig, String> {
    let shared = state.inner().clone();
    with_state(shared, move |inner| run::uart_cfg(inner.conn()?, &id, &cfg)).await
}

/// `uart send <id> tx=<hex>`: queue bytes; answers how many were queued.
#[tauri::command]
pub async fn uart_send(
    state: State<'_, SharedState>,
    id: String,
    tx: Vec<u8>,
) -> Result<u32, String> {
    let shared = state.inner().clone();
    with_state(shared, move |inner| run::uart_send(inner.conn()?, &id, &tx)).await
}

/// `uart rx <id> on|off`: start or stop the `! UART_RX` push of the received bytes.
#[tauri::command]
pub async fn uart_rx(state: State<'_, SharedState>, id: String, on: bool) -> Result<(), String> {
    let shared = state.inner().clone();
    with_state(shared, move |inner| run::uart_rx(inner.conn()?, &id, on)).await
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

    /// A device that answers each command of `script` (`> request`, `< reply` pairs of the
    /// golden transcripts, the reply lines joined with `\n`) and records what it was sent.
    fn golden_device(
        script: &'static [(&'static str, &'static str)],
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
                match script.iter().find(|(request, _)| *request == cmd) {
                    Some((_, reply)) => reply.split('\n').map(str::to_string).collect(),
                    None => vec![format!("ERR UNKNOWN_CMD unexpected={cmd}")],
                }
            }
        });
        (conn, log, device)
    }

    /// Requests of the commands below and the answers the device gives, copied from
    /// `protocol/golden/spi.txt`, `i2c.txt` and `uart.txt`. A test below holds every row to
    /// those files.
    const GOLDEN: &[(&str, &str)] = &[
        (
            "spi caps",
            "OK freq_hz_min=1000 freq_hz_max=18750000 mode_max=3 bits_min=1 bits_max=32 cs_max=4 cs_delay_max_ns=1000000 xfer_max=256 sample_max=1",
        ),
        (
            "spi cfg s0 mode=0 hz=1000000",
            "OK hz=986842 half_period_ns=507 cs_setup_ns=1520 cs_hold_ns=507",
        ),
        ("spi cfg s0 mode=4", "ERR BAD_PARAM"),
        ("spi xfer s0 cs=0 tx=a55a9f rx=3", "OK len=3 data=a55a9f"),
        (
            "i2c caps",
            "OK freq_hz_min=10000 freq_hz_max=1000000 addr_min=8 addr_max=119 write_max=128 read_max=128 stretch_ms_min=1 stretch_ms_max=100 stretch_ms_default=25 unstick_clocks=9 pullup=1",
        ),
        (
            "i2c cfg i0 hz=400000",
            "OK hz=400000 scl_low_ns=1250 scl_high_ns=1250 setup_ns=625 hold_ns=625 pullup=on stretch_ms=25",
        ),
        (
            "i2c cfg i0 pullup=off stretch_ms=50",
            "OK hz=100000 scl_low_ns=5000 scl_high_ns=5000 setup_ns=2500 hold_ns=2500 pullup=off stretch_ms=50",
        ),
        ("i2c scan i0", "OK count=1 addrs=50"),
        ("i2c scan i0 unstick=1", "ERR BUS_STUCK lines=sda"),
        (
            "uart caps",
            "OK baud_min=300 baud_max=1000000 baud_default=115200 format=8n1 send_max=256 rx_event_max=32 rx_ring=256",
        ),
        (
            "uart cfg u0 baud=115200",
            "OK baud=115199 error_ppm=-8 format=8n1 tx=1 rx=1",
        ),
        ("uart cfg u0 baud=299", "ERR OUT_OF_RANGE"),
        ("uart send u0 tx=48656c6c6f", "OK queued=5"),
        ("uart rx u0 on", "OK rx=on"),
        ("uart rx u0 off", "OK rx=off"),
    ];

    #[test]
    fn the_golden_table_is_what_the_transcripts_say() {
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../protocol/golden");
        for (request, reply) in GOLDEN {
            let bus = request.split(' ').next().unwrap();
            let path = dir.join(format!("{bus}.txt"));
            let text = std::fs::read_to_string(&path)
                .unwrap_or_else(|e| panic!("{}: {e}", path.display()));
            let lines: Vec<&str> = text.lines().collect();
            let exchange = [format!("> {request}"), format!("< {reply}")];
            assert!(
                lines.windows(2).any(|pair| pair == exchange),
                "{exchange:?} is not in {bus}.txt"
            );
        }
    }

    #[test]
    fn spi_commands_send_the_golden_wire_and_read_the_golden_answers() {
        let (mut conn, log, _device) = golden_device(GOLDEN);
        let caps = run::spi_caps(&mut conn).unwrap();
        assert_eq!((caps.cs_max, caps.xfer_max), (4, 256));
        let cfg = SpiCfg {
            mode: Some(0),
            hz: Some(1_000_000),
            ..SpiCfg::default()
        };
        let kept = run::spi_cfg(&mut conn, "s0", &cfg).unwrap();
        assert_eq!(kept.hz, 986_842);
        let got = run::spi_xfer(&mut conn, "s0", Some(0), &[0xa5, 0x5a, 0x9f], Some(3)).unwrap();
        assert_eq!(got.data, vec![0xa5, 0x5a, 0x9f]);
        assert_eq!(
            sent(&log),
            [
                "spi caps",
                "spi cfg s0 mode=0 hz=1000000",
                "spi xfer s0 cs=0 tx=a55a9f rx=3",
            ]
        );
    }

    #[test]
    fn i2c_commands_send_the_golden_wire_and_read_the_golden_answers() {
        let (mut conn, log, _device) = golden_device(GOLDEN);
        let caps = run::i2c_caps(&mut conn).unwrap();
        assert_eq!((caps.addr_min, caps.addr_max), (8, 119));
        let hz = I2cCfg {
            hz: Some(400_000),
            ..I2cCfg::default()
        };
        assert_eq!(run::i2c_cfg(&mut conn, "i0", &hz).unwrap().hz, 400_000);
        let pull = I2cCfg {
            pullup: Some(false),
            stretch_ms: Some(50),
            ..I2cCfg::default()
        };
        let kept = run::i2c_cfg(&mut conn, "i0", &pull).unwrap();
        assert!(!kept.pullup);
        assert_eq!(kept.stretch_ms, 50);
        assert_eq!(run::i2c_scan(&mut conn, "i0", false).unwrap().addrs, [0x50]);
        let stuck = run::i2c_scan(&mut conn, "i0", true).unwrap_err();
        assert!(stuck.contains("BUS_STUCK"), "{stuck}");
        assert_eq!(
            sent(&log),
            [
                "i2c caps",
                "i2c cfg i0 hz=400000",
                "i2c cfg i0 pullup=off stretch_ms=50",
                "i2c scan i0",
                "i2c scan i0 unstick=1",
            ]
        );
    }

    #[test]
    fn uart_commands_send_the_golden_wire_and_read_the_golden_answers() {
        let (mut conn, log, _device) = golden_device(GOLDEN);
        let caps = run::uart_caps(&mut conn).unwrap();
        assert_eq!((caps.baud_min, caps.baud_max), (300, 1_000_000));
        let cfg = UartCfg {
            baud: Some(115_200),
            format: None,
        };
        let kept = run::uart_cfg(&mut conn, "u0", &cfg).unwrap();
        assert_eq!((kept.baud, kept.error_ppm), (115_199, -8));
        assert_eq!(run::uart_send(&mut conn, "u0", b"Hello").unwrap(), 5);
        run::uart_rx(&mut conn, "u0", true).unwrap();
        run::uart_rx(&mut conn, "u0", false).unwrap();
        assert_eq!(
            sent(&log),
            [
                "uart caps",
                "uart cfg u0 baud=115200",
                "uart send u0 tx=48656c6c6f",
                "uart rx u0 on",
                "uart rx u0 off",
            ]
        );
    }

    #[test]
    fn a_refusal_of_a_bus_command_is_text_with_the_code() {
        let (mut conn, _log, _device) = golden_device(GOLDEN);
        let no_such_mode = SpiCfg {
            mode: Some(4),
            ..SpiCfg::default()
        };
        let text = run::spi_cfg(&mut conn, "s0", &no_such_mode).unwrap_err();
        assert!(text.contains("BAD_PARAM"), "{text}");
        let low = UartCfg {
            baud: Some(299),
            format: None,
        };
        let text = run::uart_cfg(&mut conn, "u0", &low).unwrap_err();
        assert!(text.contains("OUT_OF_RANGE"), "{text}");
    }

    #[test]
    fn a_bus_refusal_names_its_code_and_where_it_happened() {
        let (mut conn, _log, _device) = device(vec!["ERR NAK at=data1".to_string()]);
        let text = run::i2c_scan(&mut conn, "i0", false).unwrap_err();
        assert!(text.contains("NAK") && text.contains("data1"), "{text}");
        let (mut conn, _log, _device) = device(vec!["ERR BUS_STUCK lines=sda_scl".to_string()]);
        let text = run::i2c_scan(&mut conn, "i0", false).unwrap_err();
        assert!(text.contains("BUS_STUCK") && text.contains("sda"), "{text}");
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
