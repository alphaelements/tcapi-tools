//! Editing the function instances of the map (`docs/gui-feature-spec.md`): the editor states
//! the whole map it wants (the pin map and every instance), and the SDK applies it the way it
//! applies a `map.toml`: `map stage`, `map check`, `map commit`.

use serde::Deserialize;
use tauri::State;
use tcapi_sdk::config::{MapDocument, MapFn, MapValue};
use tcapi_sdk::{Connection, FnKind, MapChange, PinMap};

use crate::commands::err;
use crate::state::{with_state, SharedState};

/// The pins of one signal of an instance, as the draft names it (`sck`, `cs`, or `pin` for the
/// kinds with a single signal).
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct SignalPins {
    pub signal: String,
    /// Physical GP numbers, in the order they are listed (the chip selects of an SPI bus).
    pub pins: Vec<u8>,
}

/// One function instance as the editor states it. Only what the device reads from a draft: the
/// kind, the pins of each signal, and the optional `autostart`, `period_ns` and `buf` keys.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct FnEdit {
    pub id: String,
    pub kind: String,
    pub signals: Vec<SignalPins>,
    pub autostart: Option<bool>,
    pub period_ns: Option<u32>,
    pub buf_kb: Option<u32>,
}

fn pin_value(pins: &[u8]) -> MapValue {
    MapValue::Array(
        pins.iter()
            .map(|p| MapValue::String(format!("GP{p}")))
            .collect(),
    )
}

impl FnEdit {
    /// The `[fn.<id>]` section of a map document. A kind the SDK has no name for is refused: it
    /// cannot be written into a draft.
    fn into_map_fn(self) -> Result<MapFn, String> {
        let kind = match FnKind::from_name(&self.kind) {
            FnKind::Unknown(name) => {
                return Err(format!("fn.{}: unknown kind \"{name}\"", self.id));
            }
            known => known,
        };
        let mut params: Vec<(String, MapValue)> = Vec::new();
        if let Some(period) = self.period_ns {
            params.push((
                "period_ns".to_string(),
                MapValue::Integer(i64::from(period)),
            ));
        }
        if let Some(buf) = self.buf_kb {
            params.push(("buf".to_string(), MapValue::Integer(i64::from(buf))));
        }
        for signal in &self.signals {
            if !signal.pins.is_empty() {
                params.push((signal.signal.clone(), pin_value(&signal.pins)));
            }
        }
        Ok(MapFn {
            name: self.id,
            kind,
            autostart: self.autostart,
            safety: None,
            params,
        })
    }
}

/// The map document the editor describes: the pin map and the instances, in the editor's order.
pub fn document_of(map: PinMap, functions: Vec<FnEdit>) -> Result<MapDocument, String> {
    Ok(MapDocument {
        pins: map,
        functions: functions
            .into_iter()
            .map(FnEdit::into_map_fn)
            .collect::<Result<_, _>>()?,
        targets: Vec::new(),
    })
}

/// Apply the editor's map: `map stage`, `map check`, then `map commit`. A draft the check
/// refuses is never committed and its diagnostics come back in the error text; `force` goes to
/// `map commit` only.
pub fn apply_instances(
    conn: &mut Connection,
    map: PinMap,
    functions: Vec<FnEdit>,
    force: bool,
) -> Result<Vec<MapChange>, String> {
    let doc = document_of(map, functions)?;
    conn.apply_map(&doc, force).map_err(err)
}

/// Replace the whole map with the edited pins and function instances (`map stage`, `map check`,
/// `map commit`). The instances the draft leaves out are removed; a running one that the draft
/// changes or removes refuses the commit unless `force`.
#[tauri::command]
pub async fn map_apply_instances(
    state: State<'_, SharedState>,
    map: PinMap,
    functions: Vec<FnEdit>,
    force: bool,
) -> Result<Vec<MapChange>, String> {
    let shared = state.inner().clone();
    with_state(shared, move |inner| {
        apply_instances(inner.conn()?, map, functions, force)
    })
    .await
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};

    fn spi() -> FnEdit {
        FnEdit {
            id: "s0".to_string(),
            kind: "spi".to_string(),
            signals: vec![
                SignalPins {
                    signal: "sck".to_string(),
                    pins: vec![2],
                },
                SignalPins {
                    signal: "mosi".to_string(),
                    pins: vec![3],
                },
                SignalPins {
                    signal: "miso".to_string(),
                    pins: vec![4],
                },
                SignalPins {
                    signal: "cs".to_string(),
                    pins: vec![5, 6],
                },
            ],
            autostart: None,
            period_ns: None,
            buf_kb: None,
        }
    }

    fn servo() -> FnEdit {
        FnEdit {
            id: "sv0".to_string(),
            kind: "servo".to_string(),
            signals: vec![SignalPins {
                signal: "pin".to_string(),
                pins: vec![9],
            }],
            autostart: Some(true),
            period_ns: Some(20_000_000),
            buf_kb: Some(4),
        }
    }

    /// The draft rows a device was sent over `map stage`, joined back into the draft text.
    fn staged_draft(commands: &[String]) -> String {
        commands
            .iter()
            .filter_map(|c| c.split_once(" data="))
            .map(|(_, data)| data)
            .collect()
    }

    fn device(
        check: Vec<String>,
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
                    "map check" => check.clone(),
                    "map commit" | "map commit force" => vec![
                        "OK count=2".to_string(),
                        "  fn=s0 state=added".to_string(),
                        "  fn=sv0 state=changed".to_string(),
                    ],
                    _ => vec!["OK".to_string()],
                }
            }
        });
        (conn, log, device)
    }

    #[test]
    fn an_instance_becomes_a_fn_section_with_its_pins_and_keys() {
        let doc = document_of(PinMap::default(), vec![spi(), servo()]).unwrap();
        let draft = doc.to_draft().unwrap();
        assert!(
            draft.contains(";[fn.s0];kind=spi;sck=GP2;mosi=GP3;miso=GP4;cs=GP5,GP6"),
            "{draft}"
        );
        assert!(
            draft.contains(";[fn.sv0];kind=servo;autostart=true;period_ns=20000000;buf=4;pin=GP9"),
            "{draft}"
        );
    }

    #[test]
    fn a_signal_without_pins_is_left_out_of_the_draft() {
        let mut edit = spi();
        edit.signals[2].pins.clear();
        let draft = document_of(PinMap::default(), vec![edit])
            .unwrap()
            .to_draft()
            .unwrap();
        assert!(draft.contains("sck=GP2;mosi=GP3;cs=GP5,GP6"), "{draft}");
        assert!(!draft.contains("miso"), "{draft}");
    }

    #[test]
    fn a_kind_the_sdk_does_not_know_is_refused_before_anything_is_sent() {
        let mut edit = spi();
        edit.kind = "x_unknown".to_string();
        let text = document_of(PinMap::default(), vec![edit]).unwrap_err();
        assert!(text.contains("unknown kind \"x_unknown\""), "{text}");
    }

    #[test]
    fn the_editor_map_goes_out_as_stage_check_commit() {
        let (mut conn, log, _device) = device(vec!["OK count=0".to_string()]);
        let changes =
            apply_instances(&mut conn, PinMap::default(), vec![spi(), servo()], false).unwrap();
        assert_eq!(changes.len(), 2);
        let commands = log.lock().unwrap().clone();
        assert!(commands[0].starts_with("map stage count="), "{commands:?}");
        assert_eq!(
            &commands[commands.len() - 2..],
            ["map check".to_string(), "map commit".to_string()]
        );
        assert!(staged_draft(&commands).contains("[fn.s0];kind=spi;sck=GP2"));
    }

    #[test]
    fn a_refused_check_lists_its_diagnostics_in_order_and_is_not_committed() {
        let (mut conn, log, _device) = device(vec![
            "ERR BAD_MAP count=2".to_string(),
            "  pin=5 owner=fn.s0".to_string(),
            "  pin=9 owner=fn.sv0".to_string(),
        ]);
        let text = apply_instances(&mut conn, PinMap::default(), vec![spi()], false).unwrap_err();
        let first = text.find("pin=5 owner=fn.s0").expect("first line");
        let second = text.find("pin=9 owner=fn.sv0").expect("second line");
        assert!(first < second, "{text}");
        assert!(!log
            .lock()
            .unwrap()
            .iter()
            .any(|c| c.starts_with("map commit")));
    }

    #[test]
    fn force_reaches_map_commit_only_when_asked_for() {
        let (mut conn, log, _device) = device(vec!["OK count=0".to_string()]);
        apply_instances(&mut conn, PinMap::default(), vec![spi()], false).unwrap();
        apply_instances(&mut conn, PinMap::default(), vec![spi()], true).unwrap();
        let commits: Vec<String> = log
            .lock()
            .unwrap()
            .iter()
            .filter(|c| c.starts_with("map commit"))
            .cloned()
            .collect();
        assert_eq!(commits, ["map commit", "map commit force"]);
    }

    #[test]
    fn the_command_takes_the_editor_json() {
        let edit: FnEdit = serde_json::from_str(
            r#"{"id":"c0","kind":"clk","signals":[{"signal":"pin","pins":[7]}],
                "autostart":false,"period_ns":null,"buf_kb":null}"#,
        )
        .unwrap();
        assert_eq!(edit.autostart, Some(false));
        assert_eq!(edit.period_ns, None);
        assert_eq!(edit.signals[0].pins, vec![7]);
    }
}
