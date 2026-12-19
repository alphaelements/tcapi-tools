//! The SDK's `config` parsers against every shared fixture in
//! `docs/fixtures/` (R-TOML1/R-TOML2): the evaluated masks / steps, the exact
//! error message and the reported line must equal the fixture's `# expected*`
//! comments.

use std::fs;
use std::path::PathBuf;

use tcapi_sdk::config::{
    load_map, load_pattern, load_safety, parse_map, parse_pattern, parse_safety, save_map,
    write_map, ConfigError, FnSafetySetting, MapDocument, MapFn, MapTarget, MapValue,
};
use tcapi_sdk::{
    map_stage_lines, FnKind, PatternStep, PinMap, SafetyConfig, SdkError, VALID_DIO_MASK,
};

fn fixtures_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../docs/fixtures")
}

fn fixture_names() -> Vec<String> {
    let mut names: Vec<_> = fs::read_dir(fixtures_dir())
        .expect("docs/fixtures must exist")
        .map(|e| e.unwrap().file_name().into_string().unwrap())
        .filter(|n| n.ends_with(".toml"))
        .collect();
    names.sort();
    assert!(names.len() >= 50, "fixture set looks truncated");
    names
}

fn annotations(src: &str, key: &str) -> Vec<String> {
    let prefix = format!("# {key}:");
    src.lines()
        .filter_map(|l| l.strip_prefix(&prefix))
        .map(|v| v.trim().to_string())
        .collect()
}

/// `dir=0x... pull_up=0x... ...` in the fixture's `# expected:` order.
fn map_summary(m: &PinMap) -> String {
    format!(
        "dir=0x{:08x} pull_up=0x{:08x} pull_down=0x{:08x} out_default=0x{:08x} \
         out_polarity=0x{:08x} in_polarity=0x{:08x} edge=0x{:08x}",
        m.direction, m.pull_up, m.pull_down, m.out_default, m.out_polarity, m.in_polarity, m.edge
    )
}

/// One `# expected_fn:` line: `<name> kind=<kind> [autostart=..] [safety=..] <key>=<value>...`.
fn fn_summary(f: &MapFn) -> String {
    let mut out = format!("{} kind={}", f.name, f.kind.as_str());
    if let Some(a) = f.autostart {
        out.push_str(&format!(" autostart={a}"));
    }
    if let Some(w) = f.safety {
        out.push_str(&format!(" safety={}", w.as_str()));
    }
    for (k, v) in &f.params {
        out.push_str(&format!(" {k}={v}"));
    }
    out
}

/// One `# expected_target:` line: `<name> profile=<..> fn=<..> <key>=<value>...`.
fn target_summary(t: &MapTarget) -> String {
    let mut out = format!(
        "{} profile={} fn={}",
        t.name,
        MapValue::String(t.profile.clone()),
        MapValue::String(t.function.clone())
    );
    for (k, v) in &t.params {
        out.push_str(&format!(" {k}={v}"));
    }
    out
}

/// `watchdog_ms=800 usbsafe=1 groups=0x0000000c,0x00000018` in the fixture's
/// `# expected:` form.
fn safety_summary(c: &SafetyConfig) -> String {
    let groups = if c.groups.is_empty() {
        "none".to_string()
    } else {
        let masks: Vec<_> = c.groups.iter().map(|m| format!("0x{m:08x}")).collect();
        masks.join(",")
    };
    format!(
        "watchdog_ms={} usbsafe={} groups={groups}",
        c.watchdog_ms,
        u8::from(c.usbsafe)
    )
}

fn step_summary(s: &PatternStep) -> String {
    format!("out_bits=0x{:08x} hold_ticks={}", s.out_bits, s.hold_ticks)
}

fn expect_error(name: &str, src: &str, err: &ConfigError) {
    let exact = annotations(src, "expected_error");
    let prefix = annotations(src, "expected_error_prefix");
    assert_eq!(
        exact.len() + prefix.len(),
        1,
        "{name}: one error annotation only"
    );
    match (exact.first(), prefix.first()) {
        (Some(e), _) => assert_eq!(&err.message, e, "{name}"),
        (_, Some(p)) => assert!(
            err.message.starts_with(p.as_str()),
            "{name}: {}",
            err.message
        ),
        _ => unreachable!(),
    }
    let want: usize = annotations(src, "expected_line")[0].parse().unwrap();
    assert_eq!(err.line, want, "{name}: line");
    assert_eq!(err.file, name);
    assert_eq!(
        err.to_string(),
        format!("{name}:{}: {}", err.line, err.message)
    );
}

#[test]
fn every_fixture_gives_the_documented_result() {
    let mut valid = 0;
    let mut invalid = 0;
    for name in &fixture_names() {
        let src = fs::read_to_string(fixtures_dir().join(name)).unwrap();
        let has_error = !annotations(&src, "expected_error").is_empty()
            || !annotations(&src, "expected_error_prefix").is_empty();
        if name.starts_with("map-") {
            match parse_map(&src, name) {
                Ok(doc) => {
                    assert!(!has_error, "{name}: expected an error, parsing succeeded");
                    let expected = annotations(&src, "expected");
                    assert_eq!(expected, [map_summary(&doc.pins)], "{name}");
                    let fns: Vec<_> = doc.functions.iter().map(fn_summary).collect();
                    assert_eq!(fns, annotations(&src, "expected_fn"), "{name}: fns");
                    let targets: Vec<_> = doc.targets.iter().map(target_summary).collect();
                    assert_eq!(
                        targets,
                        annotations(&src, "expected_target"),
                        "{name}: targets"
                    );
                    // Every accepted file is a map the device accepts.
                    doc.pins
                        .validate()
                        .unwrap_or_else(|e| panic!("{name}: {e}"));
                    assert_eq!(doc.pins.flags, 0, "{name}");
                    // Written and read back, the document is the same (HOST-015 AC1),
                    // and the writer is stable.
                    let text = write_map(&doc).unwrap_or_else(|e| panic!("{name}: {e}"));
                    assert!(text.starts_with("version = 3\n"), "{name}: {text}");
                    let back = parse_map(&text, name).unwrap_or_else(|e| panic!("{name}: {e}"));
                    assert_eq!(back, doc, "{name}: round trip\n{text}");
                    assert_eq!(write_map(&back).unwrap(), text, "{name}: stable");
                    // And the draft for the device can be made of it.
                    let draft = doc.to_draft().unwrap_or_else(|e| panic!("{name}: {e}"));
                    assert!(map_stage_lines(&draft).unwrap().len() >= 2, "{name}");
                    valid += 1;
                }
                Err(err) => {
                    assert!(has_error, "{name}: unexpected error {err}");
                    expect_error(name, &src, &err);
                    invalid += 1;
                }
            }
        } else if name.starts_with("safety-") {
            match parse_safety(&src, name) {
                Ok(cfg) => {
                    assert!(!has_error, "{name}: expected an error, parsing succeeded");
                    assert_eq!(
                        annotations(&src, "expected"),
                        [safety_summary(&cfg)],
                        "{name}"
                    );
                    // DD-16: the apply order of the evaluated file.
                    assert_eq!(
                        cfg.commands().unwrap(),
                        annotations(&src, "expected_command"),
                        "{name}: apply commands"
                    );
                    valid += 1;
                }
                Err(err) => {
                    assert!(has_error, "{name}: unexpected error {err}");
                    expect_error(name, &src, &err);
                    invalid += 1;
                }
            }
        } else {
            assert!(name.starts_with("pattern-"), "{name}: unexpected fixture");
            match parse_pattern(&src, name) {
                Ok(steps) => {
                    assert!(!has_error, "{name}: expected an error, parsing succeeded");
                    let got: Vec<String> = steps.iter().map(step_summary).collect();
                    assert_eq!(got, annotations(&src, "expected_step"), "{name}");
                    for step in &steps {
                        step.validate().unwrap_or_else(|e| panic!("{name}: {e}"));
                    }
                    valid += 1;
                }
                Err(err) => {
                    assert!(has_error, "{name}: unexpected error {err}");
                    expect_error(name, &src, &err);
                    invalid += 1;
                }
            }
        }
    }
    assert!(
        valid >= 22 && invalid >= 90,
        "valid={valid} invalid={invalid}"
    );
}

#[test]
fn an_empty_map_file_with_only_the_version_is_the_default_map() {
    let doc = parse_map("version = 3\n", "m.toml").unwrap();
    assert_eq!(doc, MapDocument::default());
    assert_eq!(doc.pins, PinMap::default());
    assert_eq!(doc.pins.pull_down, VALID_DIO_MASK);
    // An empty `[pins]` is the same (SPEC-P4-MAPTOML-001 AC1).
    assert_eq!(parse_map("version = 3\n\n[pins]\n", "m.toml").unwrap(), doc);
}

#[test]
fn a_map_pin_listed_with_no_keys_equals_an_unlisted_pin() {
    let doc = parse_map("version = 3\n[pins]\nGP3 = {}\n", "m.toml").unwrap();
    assert_eq!(doc.pins, PinMap::default());
}

#[test]
fn map_parser_rejects_pattern_keys_and_vice_versa() {
    let err = parse_map("version = 3\n[[step]]\nout = []\nhold = 1\n", "m.toml").unwrap_err();
    assert_eq!(err.message, "unknown key \"step\"");
    assert_eq!(err.line, 2);
    let err = parse_pattern("version = 2\n[pins]\n", "p.toml").unwrap_err();
    assert_eq!(err.message, "unknown key \"pins\"");
}

#[test]
fn utf8_garbage_and_empty_input_are_errors_not_defaults() {
    let err = parse_map("", "m.toml").unwrap_err();
    assert_eq!(
        (err.message.as_str(), err.line),
        ("missing key \"version\"", 1)
    );
    let err = parse_pattern("", "p.toml").unwrap_err();
    assert_eq!(err.message, "missing key \"version\"");
    let err = parse_pattern("version = 2\nunit = \n", "p.toml").unwrap_err();
    assert!(err.message.starts_with("toml syntax: "));
    assert_eq!(err.line, 2);
}

#[test]
fn config_errors_convert_to_a_parse_sdk_error_with_the_position() {
    let err = parse_map("version = 1\n", "m.toml").unwrap_err();
    match SdkError::from(err) {
        SdkError::Parse(m) => assert_eq!(m, "m.toml:1: unsupported version: expected 3, got 1"),
        other => panic!("{other:?}"),
    }
}

#[test]
fn load_reads_files_and_names_them_in_errors() {
    let dir = fixtures_dir();
    let doc = load_map(&dir.join("map-mixed-io.toml")).unwrap();
    assert_ne!(doc.pins, PinMap::default());
    let steps = load_pattern(&dir.join("pattern-basic.toml")).unwrap();
    assert!(!steps.is_empty());

    match load_map(&dir.join("map-bad-dir.toml")).unwrap_err() {
        SdkError::Parse(m) => assert!(m.contains("map-bad-dir.toml:"), "{m}"),
        other => panic!("{other:?}"),
    }
    assert!(matches!(
        load_map(&dir.join("no-such-file.toml")).unwrap_err(),
        SdkError::Io(_)
    ));
}

#[test]
fn safety_parser_defaults_are_all_off() {
    let cfg = parse_safety("version = 2\n", "s.toml").unwrap();
    assert_eq!(cfg, SafetyConfig::default());
    assert_eq!(cfg.watchdog_ms, 0);
    assert!(!cfg.usbsafe);
    assert!(cfg.groups.is_empty());
}

#[test]
fn safety_parser_rejects_map_keys_and_the_map_parser_rejects_safety_keys() {
    let err = parse_safety("version = 2\n[pins]\n", "s.toml").unwrap_err();
    assert_eq!(err.message, "unknown key \"pins\"");
    let err = parse_map("version = 3\n[watchdog]\ntimeout_ms = 500\n", "m.toml").unwrap_err();
    assert_eq!(err.message, "unknown key \"watchdog\"");
    assert_eq!(err.line, 2);
}

#[test]
fn safety_parser_empty_input_and_garbage_are_errors_not_defaults() {
    let err = parse_safety("", "s.toml").unwrap_err();
    assert_eq!(
        (err.message.as_str(), err.line),
        ("missing key \"version\"", 1)
    );
    let err = parse_safety("version = 2\nwatchdog = \n", "s.toml").unwrap_err();
    assert!(err.message.starts_with("toml syntax: "));
    assert_eq!(err.line, 2);
}

#[test]
fn safety_group_masks_follow_the_pin_names() {
    let cfg = parse_safety(
        "version = 2\n[[exclusive]]\npins = [\"GP26\", \"GP0\", \"GP27\"]\n",
        "s.toml",
    )
    .unwrap();
    assert_eq!(cfg.groups, [1 | (1 << 26) | (1 << 27)]);
}

#[test]
fn load_safety_reads_files_and_names_them_in_errors() {
    let dir = fixtures_dir();
    let cfg = load_safety(&dir.join("safety-full.toml")).unwrap();
    assert_eq!(cfg.watchdog_ms, 800);
    match load_safety(&dir.join("safety-pin-duplicate.toml")).unwrap_err() {
        SdkError::Parse(m) => assert!(m.contains("safety-pin-duplicate.toml:"), "{m}"),
        other => panic!("{other:?}"),
    }
    assert!(matches!(
        load_safety(&dir.join("no-such-file.toml")).unwrap_err(),
        SdkError::Io(_)
    ));
}

// ------------------------------------------------------- map.toml v3 (HOST-015)

fn doc(src: &str) -> MapDocument {
    parse_map(src, "m.toml").unwrap_or_else(|e| panic!("{e}\n{src}"))
}

fn fail(src: &str) -> ConfigError {
    parse_map(src, "m.toml").expect_err(src)
}

/// SPEC-P4-MAPTOML-006: a v2 file is refused whole, with the version read, the
/// version accepted, the line of the key and the file name.
#[test]
fn a_v2_map_is_refused_not_converted() {
    let err = fail("version = 2\n\n[pins]\nGP0 = { dir = \"out\" }\n");
    assert_eq!(err.message, "unsupported version: expected 3, got 2");
    assert_eq!((err.file.as_str(), err.line), ("m.toml", 1));
    assert_eq!(
        err.to_string(),
        "m.toml:1: unsupported version: expected 3, got 2"
    );
    // The version comes before an unknown key that is also there (DS-002 AC1).
    let err = fail("# c\nversion = 2\nlegacy = 1\n");
    assert_eq!(err.message, "unsupported version: expected 3, got 2");
    assert_eq!(err.line, 2);
}

#[test]
fn every_other_map_version_is_refused_too() {
    for (src, message) in [
        ("version = 1\n", "unsupported version: expected 3, got 1"),
        ("version = 4\n", "unsupported version: expected 3, got 4"),
        ("version = \"3\"\n", "version must be an integer"),
        ("version = 3.0\n", "version must be an integer"),
        ("pins = {}\n", "missing key \"version\""),
    ] {
        assert_eq!(fail(src).message, message, "{src}");
    }
    // A syntax error is reported before the version (DS-002 AC5).
    let err = fail("version = 2\nfn = \n");
    assert!(err.message.starts_with("toml syntax: "), "{}", err.message);
    assert_eq!(err.line, 2);
}

/// `pattern.toml` and `safety.toml` stay on schema v2.
#[test]
fn pattern_and_safety_still_take_version_2() {
    parse_pattern("version = 2\n[[step]]\nout = []\nhold = 1\n", "p.toml").unwrap();
    parse_safety("version = 2\n", "s.toml").unwrap();
    assert_eq!(
        parse_pattern("version = 3\n", "p.toml")
            .unwrap_err()
            .message,
        "unsupported version: expected 2, got 3"
    );
    assert_eq!(
        parse_safety("version = 3\n", "s.toml").unwrap_err().message,
        "unsupported version: expected 2, got 3"
    );
}

#[test]
fn functions_are_read_in_file_order_with_their_keys() {
    let d =
        doc("version = 3\n\n[fn.pwm0]\nkind = \"pwm\"\npin = \"GP7\"\n\n[fn.a]\nkind = \"clk\"\n");
    assert_eq!(d.pins, PinMap::default());
    assert_eq!(d.functions.len(), 2);
    let pwm = &d.functions[0];
    assert_eq!((pwm.name.as_str(), &pwm.kind), ("pwm0", &FnKind::Pwm));
    assert_eq!(
        pwm.params,
        [("pin".to_string(), MapValue::String("GP7".into()))]
    );
    assert_eq!((pwm.autostart, pwm.safety), (None, None));
    assert_eq!(d.functions[1].name, "a");
    // Reverse the sections: the order follows the file, not the names.
    let d = doc("version = 3\n[fn.z]\nkind = \"clk\"\n[fn.b]\nkind = \"clk\"\n");
    let names: Vec<_> = d.functions.iter().map(|f| f.name.as_str()).collect();
    assert_eq!(names, ["z", "b"]);
}

#[test]
fn parameter_values_keep_their_toml_type() {
    let d = doc(concat!(
        "version = 3\n",
        "[fn.a]\nkind = \"clk\"\nfreq_hz = 1\n",
        "[fn.b]\nkind = \"clk\"\nfreq_hz = 1.0\n",
        "[fn.c]\nkind = \"spi\"\ncs = [\"GP5\", \"GP6\"]\nflag = true\n",
        "[target.t]\nprofile = \"tmp117\"\nfn = \"i2c0\"\naddress = 0x48\npin.reset = \"GP8\"\n",
    ));
    assert_eq!(d.functions[0].params[0].1, MapValue::Integer(1));
    assert_eq!(d.functions[1].params[0].1, MapValue::Float(1.0));
    assert_eq!(
        d.functions[2].params[0].1,
        MapValue::Array(vec![
            MapValue::String("GP5".into()),
            MapValue::String("GP6".into())
        ])
    );
    assert_eq!(d.functions[2].params[1].1, MapValue::Bool(true));
    let t = &d.targets[0];
    assert_eq!(
        (t.profile.as_str(), t.function.as_str()),
        ("tmp117", "i2c0")
    );
    assert_eq!(t.params[0], ("address".to_string(), MapValue::Integer(72)));
    assert_eq!(
        t.params[1],
        (
            "pin".to_string(),
            MapValue::Table(vec![("reset".to_string(), MapValue::String("GP8".into()))])
        )
    );
}

#[test]
fn the_common_keys_are_typed_and_only_continuous_kinds_have_them() {
    let d = doc("version = 3\n[fn.p]\nkind = \"pwm\"\nautostart = true\nsafety = \"hold\"\n");
    assert_eq!(d.functions[0].autostart, Some(true));
    assert_eq!(d.functions[0].safety, Some(FnSafetySetting::Hold));
    for kind in ["clk", "clk_count", "pwm", "servo"] {
        let src = format!(
            "version = 3\n[fn.p]\nkind = \"{kind}\"\nautostart = false\nsafety = \"stop_low\"\n"
        );
        let d = doc(&src);
        assert_eq!(
            d.functions[0].safety,
            Some(FnSafetySetting::StopLow),
            "{kind}"
        );
    }
    for kind in [
        "spi",
        "i2c",
        "shift_in",
        "shift_in_per",
        "shift_out",
        "uart",
    ] {
        for key in ["autostart = true", "safety = \"stop_low\""] {
            let e = fail(&format!("version = 3\n[fn.p]\nkind = \"{kind}\"\n{key}\n"));
            let name = key.split(' ').next().unwrap();
            assert_eq!(
                e.message,
                format!("unknown key \"{name}\" for kind \"{kind}\" in fn.p"),
                "{kind}"
            );
            assert_eq!(e.line, 4);
        }
    }
}

#[test]
fn only_the_ten_known_kinds_are_accepted() {
    for kind in [
        "spi",
        "i2c",
        "pwm",
        "servo",
        "clk",
        "clk_count",
        "shift_in",
        "shift_in_per",
        "shift_out",
        "uart",
    ] {
        let d = doc(&format!("version = 3\n[fn.x]\nkind = \"{kind}\"\n"));
        assert_eq!(d.functions[0].kind.as_str(), kind);
    }
    for kind in [
        "x_unknown",
        "pwm_pio",
        "clk_gpout",
        "shift_out_per",
        "PWM",
        "",
    ] {
        let e = fail(&format!("version = 3\n[fn.x]\nkind = \"{kind}\"\n"));
        assert_eq!(e.message, format!("fn.x: unknown kind \"{kind}\""));
        assert_eq!(e.line, 3);
    }
}

#[test]
fn the_check_order_is_pins_then_functions_then_targets() {
    // pins before fn
    let e = fail("version = 3\n[fn.x]\npin = \"GP7\"\n[pins]\nGP23 = {}\n");
    assert_eq!(
        e.message,
        "invalid pin GP23: valid pins are GP0-GP22, GP26, GP27"
    );
    // fn before target
    let e = fail("version = 3\n[target.t]\nfn = \"f\"\n[fn.x]\npin = \"GP7\"\n");
    assert_eq!(e.message, "fn.x: missing key \"kind\"");
    assert_eq!(e.line, 4);
    // the unknown key comes before the pins
    let e = fail("version = 3\nfnx = 1\n[pins]\nGP23 = {}\n");
    assert_eq!(e.message, "unknown key \"fnx\"");
    assert_eq!(e.line, 2);
    // and the first faulty instance wins, in file order
    let e = fail("version = 3\n[fn.a]\nkind = \"pwm\"\n[fn.b]\nkind = 1\n[fn.c]\n");
    assert_eq!(e.message, "fn.b: kind must be a string");
    assert_eq!(e.line, 5);
}

#[test]
fn a_pin_owned_by_a_function_is_not_judged_by_the_host() {
    let d = doc(
        "version = 3\n[pins]\nGP7 = { dir = \"out\" }\n[fn.pwm0]\nkind = \"pwm\"\npin = \"GP7\"\n",
    );
    assert_eq!(d.pins.direction, 1 << 7);
    assert_eq!(d.functions.len(), 1);
}

#[test]
fn a_target_may_name_a_function_that_does_not_exist() {
    let d = doc("version = 3\n[target.t]\nprofile = \"p\"\nfn = \"nowhere\"\n");
    assert_eq!(d.targets[0].function, "nowhere");
    assert!(d.functions.is_empty());
}

// ---- writing

#[test]
fn a_document_is_written_in_one_canonical_form_that_reads_back_equal() {
    let src = concat!(
        "version = 3\n",
        "[pins]\n",
        "GP0 = { dir = \"out\", default = 1, invert = true }\n",
        "GP2 = { dir = \"in\", pull = \"up\", invert = true }\n",
        "GP3 = { dir = \"in\", pull = \"none\", edge = false }\n",
        "GP26 = { dir = \"in\", pull = \"up\" }\n",
        "[fn.clk0]\nkind = \"clk\"\nfreq_hz = 0.5\nautostart = true\nsafety = \"hold\"\n",
        "[fn.spi0]\nkind = \"spi\"\ncs = [\"GP5\", \"GP6\"]\nmode = 3\n",
        "[target.sensor0]\nprofile = \"tmp117\"\nfn = \"i2c0\"\naddress = 0x48\npin.reset = \"GP8\"\n",
    );
    let d = doc(src);
    let text = write_map(&d).unwrap();
    assert!(text.starts_with("version = 3\n"), "{text}");
    assert!(text.contains("freq_hz = 0.5\n"), "{text}");
    assert!(text.contains("cs = [\"GP5\", \"GP6\"]\n"), "{text}");
    assert!(text.contains("address = 72\n"), "{text}");
    assert!(text.contains("pin = { reset = \"GP8\" }\n"), "{text}");
    assert_eq!(doc(&text), d, "{text}");
    assert_eq!(write_map(&doc(&text)).unwrap(), text);
}

#[test]
fn different_spellings_of_the_same_content_are_written_the_same() {
    let a = doc("version = 3\n# a comment\n[pins]\nGP1 = { dir = \"out\" }\n[fn.p]\nkind = \"pwm\"\nfreq_hz = 0x10\n");
    let b = doc("version=3\n[pins.GP1]\ndir=\"out\"\n\n\n[fn.p]\n  kind  = \"pwm\"   # note\nfreq_hz = 16\n");
    assert_eq!(write_map(&a).unwrap(), write_map(&b).unwrap());
}

#[test]
fn pins_equal_to_an_unlisted_pin_are_not_written() {
    let d = doc(
        "version = 3\n[pins]\nGP3 = {}\nGP4 = { dir = \"in\", pull = \"down\", edge = true }\n",
    );
    let text = write_map(&d).unwrap();
    assert_eq!(text, "version = 3\n\n[pins]\n");
    assert_eq!(doc(&text).pins, PinMap::default());
    // A document with no function instance round trips its masks.
    let d = doc("version = 3\n[pins]\nGP0 = { dir = \"out\" }\nGP1 = { pull = \"up\" }\n");
    assert_eq!(doc(&write_map(&d).unwrap()).pins, d.pins);
}

#[test]
fn awkward_names_keys_and_strings_survive_a_round_trip() {
    let d = MapDocument {
        functions: vec![MapFn {
            name: "a b".into(),
            kind: FnKind::Uart,
            autostart: None,
            safety: None,
            params: vec![
                (
                    "with.dot".into(),
                    MapValue::String("quote\" back\\ nl\n tab\t ctl\u{1}".into()),
                ),
                ("empty".into(), MapValue::Table(vec![])),
                ("neg".into(), MapValue::Float(-1.5e-7)),
                ("big".into(), MapValue::Float(1e300)),
                ("i".into(), MapValue::Integer(i64::MIN)),
            ],
        }],
        targets: vec![MapTarget {
            name: "t".into(),
            profile: "p".into(),
            function: "a b".into(),
            params: vec![(
                "nest".into(),
                MapValue::Table(vec![(
                    "list".into(),
                    MapValue::Array(vec![MapValue::Integer(1), MapValue::String("x".into())]),
                )]),
            )],
        }],
        ..MapDocument::default()
    };
    let text = write_map(&d).unwrap();
    assert_eq!(doc(&text), d, "{text}");
}

#[test]
fn a_document_the_file_cannot_express_is_not_written() {
    let f = |kind: FnKind, params: Vec<(String, MapValue)>| MapFn {
        name: "x".into(),
        kind,
        autostart: None,
        safety: None,
        params,
    };
    let with = |function: MapFn| MapDocument {
        functions: vec![function],
        ..MapDocument::default()
    };
    let bad: Vec<(&str, MapDocument)> = vec![
        (
            "unknown kind",
            with(f(FnKind::Unknown("zzz".into()), vec![])),
        ),
        (
            "nan",
            with(f(
                FnKind::Clk,
                vec![("freq_hz".into(), MapValue::Float(f64::NAN))],
            )),
        ),
        (
            "inf in a table",
            with(f(
                FnKind::Clk,
                vec![(
                    "t".into(),
                    MapValue::Table(vec![("x".into(), MapValue::Float(f64::INFINITY))]),
                )],
            )),
        ),
        (
            "duplicate key",
            with(f(
                FnKind::Pwm,
                vec![
                    ("pin".into(), MapValue::Integer(1)),
                    ("pin".into(), MapValue::Integer(2)),
                ],
            )),
        ),
        (
            "reserved key",
            with(f(FnKind::Pwm, vec![("kind".into(), MapValue::Integer(1))])),
        ),
        (
            "empty key",
            with(f(FnKind::Pwm, vec![("".into(), MapValue::Integer(1))])),
        ),
        (
            "autostart on a kind without it",
            with(MapFn {
                autostart: Some(true),
                ..f(FnKind::ShiftIn, vec![])
            }),
        ),
        (
            "empty name",
            with(MapFn {
                name: String::new(),
                ..f(FnKind::Pwm, vec![])
            }),
        ),
        (
            "duplicate name",
            MapDocument {
                functions: vec![f(FnKind::Pwm, vec![]), f(FnKind::Clk, vec![])],
                ..MapDocument::default()
            },
        ),
        (
            "duplicate target",
            MapDocument {
                targets: vec![
                    MapTarget {
                        name: "t".into(),
                        profile: "p".into(),
                        function: "f".into(),
                        params: vec![],
                    },
                    MapTarget {
                        name: "t".into(),
                        profile: "p".into(),
                        function: "f".into(),
                        params: vec![],
                    },
                ],
                ..MapDocument::default()
            },
        ),
        (
            "target key of the table",
            MapDocument {
                targets: vec![MapTarget {
                    name: "t".into(),
                    profile: "p".into(),
                    function: "f".into(),
                    params: vec![("fn".into(), MapValue::Integer(1))],
                }],
                ..MapDocument::default()
            },
        ),
        (
            "flags set",
            MapDocument {
                pins: PinMap {
                    flags: 1,
                    ..PinMap::default()
                },
                ..MapDocument::default()
            },
        ),
        (
            "mask outside VALID_DIO_MASK",
            MapDocument {
                pins: PinMap {
                    direction: 1 << 23,
                    ..PinMap::default()
                },
                ..MapDocument::default()
            },
        ),
        (
            "pull-up and pull-down",
            MapDocument {
                pins: PinMap {
                    pull_up: 1,
                    ..PinMap::default()
                },
                ..MapDocument::default()
            },
        ),
        (
            "output with a pull",
            MapDocument {
                pins: PinMap {
                    direction: 1,
                    ..PinMap::default()
                },
                ..MapDocument::default()
            },
        ),
    ];
    for (why, d) in bad {
        assert!(
            matches!(write_map(&d), Err(SdkError::InvalidArgument(_))),
            "{why}: {:?}",
            write_map(&d)
        );
        assert!(
            matches!(d.to_draft(), Err(SdkError::InvalidArgument(_))),
            "{why} (draft)"
        );
    }
}

#[test]
fn save_and_load_round_trip_through_a_file() {
    let d = doc(
        "version = 3\n[pins]\nGP0 = { dir = \"out\" }\n[fn.p]\nkind = \"pwm\"\npin = \"GP7\"\n",
    );
    let dir = std::env::temp_dir().join(format!("tcapi-config-test-{}", std::process::id()));
    fs::create_dir_all(&dir).unwrap();
    let path = dir.join("map.toml");
    save_map(&path, &d).unwrap();
    assert_eq!(load_map(&path).unwrap(), d);
    fs::remove_dir_all(&dir).unwrap();
    assert!(matches!(save_map(&path, &d), Err(SdkError::Io(_))));
}

// ---- the draft for `map stage`

fn draft(src: &str) -> String {
    doc(src).to_draft().unwrap_or_else(|e| panic!("{e}\n{src}"))
}

#[test]
fn the_draft_is_the_golden_one_for_the_golden_map() {
    let d = draft("version = 3\n[pins]\n[fn.pwm0]\nkind = \"pwm\"\npin = \"GP7\"\n");
    assert_eq!(d, "version=3;[pins];;[fn.pwm0];kind=pwm;pin=GP7");
    // The same text is a request of the golden transcript.
    let golden = fs::read_to_string(
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../protocol/golden/map-v3.txt"),
    )
    .unwrap();
    let lines = map_stage_lines(&d).unwrap();
    assert_eq!(lines[0], "map stage count=1");
    for line in &lines {
        assert!(golden.contains(&format!("> {line}\n")), "{line}");
    }
}

#[test]
fn the_draft_of_a_document_the_firmware_accepts_matches_its_stage_grammar() {
    // The shape `tcapi-dio/src/vmap/stage.rs` reads: kind, autostart,
    // period_ns, buf and signals whose value is a comma-separated pin list.
    let d = draft(concat!(
        "version = 3\n[pins]\nGP0 = { dir = \"out\", default = 1 }\n",
        "[fn.spi0]\nkind = \"spi\"\nsck = \"GP2\"\nmosi = \"GP3\"\nmiso = \"GP4\"\n",
        "cs = [\"GP5\", \"GP6\"]\n",
        "[fn.servo0]\nkind = \"servo\"\npin = \"GP7\"\nperiod_ns = 20000000\n",
        "autostart = true\n",
    ));
    assert_eq!(
        d,
        concat!(
            "version=3;[pins];GP0=dir=out,def=true;",
            ";[fn.spi0];kind=spi;sck=GP2;mosi=GP3;miso=GP4;cs=GP5,GP6",
            ";;[fn.servo0];kind=servo;autostart=true;pin=GP7;period_ns=20000000"
        )
    );
}

#[test]
fn pins_are_listed_as_attributes_and_an_empty_map_is_still_a_draft() {
    assert_eq!(draft("version = 3\n"), "version=3;[pins]");
    assert_eq!(map_stage_lines(&draft("version = 3\n")).unwrap().len(), 2);
    assert_eq!(
        draft(concat!(
            "version = 3\n[pins]\n",
            "GP0 = { dir = \"out\", default = 1 }\n",
            "GP1 = { dir = \"out\", invert = true }\n",
            "GP2 = { dir = \"in\", pull = \"up\", invert = true }\n",
            "GP3 = { pull = \"none\", edge = false }\n",
            "[fn.pwm0]\nkind = \"pwm\"\npin = \"GP7\"\n",
        )),
        concat!(
            "version=3;[pins];GP0=dir=out,def=true;GP1=dir=out,invert=true;",
            "GP2=dir=in,pull=up,edge=true,invert=true;GP3=dir=in,pull=none,edge=false;",
            ";[fn.pwm0];kind=pwm;pin=GP7"
        )
    );
}

#[test]
fn function_items_follow_kind_autostart_safety_and_the_parameters() {
    assert_eq!(
        draft(concat!(
            "version = 3\n",
            "[fn.clk0]\nfreq_hz = 0.5\nsafety = \"hold\"\nkind = \"clk\"\nautostart = true\n",
            "[fn.spi0]\nkind = \"spi\"\ncs = [\"GP5\", \"GP6\"]\nmode = 3\nbig = 1.0\n",
            "[target.lcd0]\nprofile = \"st7735\"\nfn = \"spi0\"\nname = \"a b\"\npin.reset = \"GP8\"\n",
        )),
        concat!(
            "version=3;[pins];",
            ";[fn.clk0];kind=clk;autostart=true;safety=hold;freq_hz=0.5",
            ";;[fn.spi0];kind=spi;cs=GP5,GP6;mode=3;big=1.0",
            ";;[target.lcd0];profile=st7735;fn=spi0;name=a b;pin.reset=GP8"
        )
    );
}

#[test]
fn what_cannot_be_one_draft_item_fails_before_anything_is_sent() {
    let one = |param: &str| -> MapDocument {
        doc(&format!("version = 3\n[fn.p]\nkind = \"pwm\"\n{param}\n"))
    };
    for bad in [
        "label = \"a;b\"",
        "label = \"a,b\"",
        "label = \"line\\nbreak\"",
        "label = \" edge\"",
        "label = \"edge \"",
        "label = \"tab\\t\"",
        "list = []",
        "list = [[1]]",
        "list = [{ a = 1 }]",
        "nest = {}",
        "nest = { a = [] }",
        "\"has space\" = 1",
        "\"a.b\" = 1",
        "\"\u{e9}\" = 1",
    ] {
        assert!(
            matches!(one(bad).to_draft(), Err(SdkError::InvalidArgument(_))),
            "{bad}"
        );
    }
    // Names the device does not take as an instance id.
    for name in ["thirteen_char", "a-b", "a b"] {
        let src = format!("version = 3\n[fn.\"{name}\"]\nkind = \"pwm\"\n");
        assert!(
            matches!(doc(&src).to_draft(), Err(SdkError::InvalidArgument(_))),
            "{name}"
        );
    }
    let src = "version = 3\n[target.\"a;b\"]\nprofile = \"p\"\nfn = \"f\"\n";
    assert!(matches!(
        doc(src).to_draft(),
        Err(SdkError::InvalidArgument(_))
    ));
    // Bool, integer and a negative number are plain items.
    assert_eq!(
        one("flag = false\nn = -3\nx = -0.25").to_draft().unwrap(),
        "version=3;[pins];;[fn.p];kind=pwm;flag=false;n=-3;x=-0.25"
    );
}

#[test]
fn a_draft_that_needs_several_rows_is_packed_on_item_boundaries() {
    let mut src = String::from("version = 3\n");
    for i in 0..12 {
        src.push_str(&format!(
            "[fn.f{i}]\nkind = \"pwm\"\npin = \"GP{i}\"\nlabel = \"{}\"\n",
            "x".repeat(30)
        ));
    }
    let d = doc(&src).to_draft().unwrap();
    let lines = map_stage_lines(&d).unwrap();
    let rows = lines.len() - 1;
    assert!(rows > 1, "{rows}");
    assert_eq!(lines[0], format!("map stage count={rows}"));
    let items = |text: &str| -> Vec<String> { text.split(';').map(str::to_string).collect() };
    let sent: Vec<String> = lines[1..]
        .iter()
        .flat_map(|l| items(l.split_once(" data=").unwrap().1))
        .collect();
    assert_eq!(sent, items(&d));
}
