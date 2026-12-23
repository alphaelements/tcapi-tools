# tcapi-sdk

Rust SDK for **Tcapi-DIO**, an RP2350-based high-speed digital I/O unit
connected over USB.

It covers digital I/O, output patterns, timestamps and the event stream,
multi-device sync, the safety functions, the pin map with its function
instances (PWM, servo, clock output, shift registers), and the virtual SPI,
I2C and UART buses.

```rust,no_run
use tcapi_sdk::{discover, Connection};

fn main() -> Result<(), tcapi_sdk::SdkError> {
    let devices = discover()?;
    let mut conn = Connection::open(&devices[0].port)?;
    conn.write(0x05, 0x0F)?;
    println!("inputs: {:#010x}", conn.read()?);
    Ok(())
}
```

## Requirements

- Rust 1.88 or later.
- Firmware that speaks protocol 2 (`proto=2`); anything else is refused with
  an error.
- Linux: `libudev` (Debian/Ubuntu: `libudev-dev` to build, `libudev1` to run)
  and access to the serial port (the `dialout` group or a udev rule).

## Events

| Method | Sends `subscribe` | Delivers |
|---|---|---|
| `Connection::listen_events` | no | what the device announces on its own: completions, the failsafe, UART and burst data, shift register changes |
| `Connection::subscribe_events` | yes | the above plus input changes and shift register samples |
| `Connection::unsubscribe_events` | `subscribe off`, at once | nothing: releases the device subscription now when the last receiver has been dropped (otherwise it is released before the next command) |

While a subscription is active the device refuses `ts arm`, `ts get`,
`ts disarm` and `shift read` (of an input started without `notify_on_change`)
with `ERR BUSY`.

## Other transports

`Connection::from_io` connects over a pair of blocking byte streams, for example the
standard input and output of a child process that speaks the device's text
protocol.

## Versioning

The crate follows semantic versioning. While the version is `0.x`, a change of
the minor version may break the API; a change of the patch version does not.

## License

Apache-2.0. The `serialport` dependency is licensed under MPL-2.0.
