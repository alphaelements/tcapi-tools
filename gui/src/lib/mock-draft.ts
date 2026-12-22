// ============================================================
// mock-draft.ts — the `map stage` draft of an edited map, for the mock device
//
// The Rust backend hands the editor's pins and instances to the SDK, whose
// `MapDocument::to_draft` renders the text `map stage` carries
// (`docs/20-pin-map.md` section 8.2). The browser-only mock device stands in
// for that backend, so this is a twin of that rendering: `version=3`,
// `[pins]` with one item for every pin that differs from an unlisted pin (an
// input with pull-down and edge events), then each `[fn.<id>]` after an empty
// item with `kind`, `autostart`, `period_ns`, `buf` and the pin lists.
// ============================================================
import type { WireFnEdit } from "./fn-edit";
import type { WirePinMap } from "./pinmap";
import { VALID_DIO_MASK } from "./pins";

/// The items of the draft (`stageLines` packs them into rows).
export function editDraftItems(map: WirePinMap, functions: readonly WireFnEdit[]): string[] {
  const items = ["version=3", "[pins]"];
  for (let gp = 0; gp < 32; gp++) {
    const bit = (1 << gp) >>> 0;
    if ((VALID_DIO_MASK & bit) === 0) continue;
    const on = (mask: number) => (mask & bit) !== 0;
    if (on(map.direction)) {
      const attrs = ["dir=out"];
      if (on(map.out_default)) attrs.push("def=true");
      if (on(map.out_polarity)) attrs.push("invert=true");
      items.push(`GP${gp}=${attrs.join(",")}`);
      continue;
    }
    const pull = on(map.pull_up) ? "up" : on(map.pull_down) ? "down" : "none";
    const unlisted = pull === "down" && on(map.edge) && !on(map.in_polarity);
    if (unlisted) continue;
    const attrs = ["dir=in", `pull=${pull}`, `edge=${on(map.edge)}`];
    if (on(map.in_polarity)) attrs.push("invert=true");
    items.push(`GP${gp}=${attrs.join(",")}`);
  }
  for (const fn of functions) {
    items.push("", `[fn.${fn.id}]`, `kind=${fn.kind}`);
    if (fn.autostart !== null) items.push(`autostart=${fn.autostart}`);
    if (fn.period_ns !== null) items.push(`period_ns=${fn.period_ns}`);
    if (fn.buf_kb !== null) items.push(`buf=${fn.buf_kb}`);
    for (const { signal, pins } of fn.signals) {
      if (pins.length > 0) items.push(`${signal}=${pins.map((p) => `GP${p}`).join(",")}`);
    }
  }
  return items;
}
