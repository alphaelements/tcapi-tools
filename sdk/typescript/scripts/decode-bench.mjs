#!/usr/bin/env node
/**
 * Decode throughput of the `! TS` event block decoder (HOST-004 AC4).
 * Run after `npm run build`:  node scripts/decode-bench.mjs
 *
 * Same two workloads as the Rust, Python and C# benches: each iteration decodes
 * the base64 text of one `! TS` line (`stream.decodeTsPayload`).
 *   golden: the `line:` vectors of protocol/golden/xfer-events.txt, in turn
 *   dense:  one maximum size block (one-bit changes, dt 1, 187 events)
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { stream } from "../dist/index.js";

const RUN_FOR_MS = 2000;
const DENSE_EVENTS = 187;
const GOLDEN = new URL("../../../protocol/golden/xfer-events.txt", import.meta.url);

function goldenLines() {
  const prefix = "line: ! TS ";
  return readFileSync(GOLDEN, "utf8")
    .split("\n")
    .filter((l) => l.startsWith(prefix))
    .map((l) => l.slice(prefix.length));
}

function denseLine() {
  const bytes = [0x10, 0, 0, DENSE_EVENTS & 0xff, DENSE_EVENTS >> 8, 0, 0, 0, 0];
  for (let i = 0; i < DENSE_EVENTS; i++) bytes.push(1, i % 2 === 0 ? 1 : 0);
  return Buffer.from(bytes).toString("base64");
}

function eventsOf(line) {
  const decoded = stream.decodeTsPayload(line);
  assert.equal(decoded.kind, "events");
  return decoded.block.events.length;
}

function bench(name, lines) {
  const perPass = lines.reduce((n, l) => n + eventsOf(l), 0);
  const bytesPerPass = lines.reduce((n, l) => n + l.length, 0);
  let sink = 0;
  for (const line of lines) sink += stream.decodeTsPayload(line).block.seq; // warm up
  let passes = 0;
  const start = performance.now();
  let elapsed = 0;
  while (elapsed < RUN_FOR_MS) {
    for (const line of lines) sink += stream.decodeTsPayload(line).block.seq;
    passes += 1;
    elapsed = performance.now() - start;
  }
  const secs = elapsed / 1000;
  const f0 = (x) => Math.round(x);
  console.log(
    `BENCH typescript ${name}: ${f0((passes * perPass) / secs)} events/s, ` +
      `${f0((passes * lines.length) / secs)} blocks/s, ` +
      `${((passes * bytesPerPass) / secs / 1e6).toFixed(1)} MB/s of base64 ` +
      `(${lines.length} blocks, ${perPass} events per pass, ${passes} passes in ${secs.toFixed(2)} s)`,
  );
  return sink;
}

const golden = goldenLines();
assert.ok(golden.length >= 10, `golden vectors found: ${golden.length}`);
bench("golden", golden);
const dense = denseLine();
assert.equal(eventsOf(dense), DENSE_EVENTS);
bench("dense", [dense]);
