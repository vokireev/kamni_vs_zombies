// Patches the real engine for every role and checks the result is valid wasm with the expected content.
//   node test/patch.test.mjs   (downloads the engine once to the OS temp folder)
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkDedicated } from "./dedicated.mjs";
import { DEDICATED_HASH } from "../src/engine/dedicated.js";
import { BUILDS } from "../src/engine/builds.js";
import { patchEngine } from "../src/engine/patch.js";
import { syncPlayerHud } from "../src/session/lobby.js";
import { patchScoreboardName } from "../src/engine/scoreboard-name.js";
import { patchScoreColor } from "../src/engine/score-color.js";
import { PLAYER_COLORS } from "../src/game/player-colors.js";
import { readModule, rewriteFunctions } from "../src/engine/wasm.js";

const URL = "https://vel.gg/bsz/artifacts/KisakBlack-web.wasm";
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

const file = join(tmpdir(), "bo1-zombies-engine.wasm");
if (!existsSync(file)) writeFileSync(file, new Uint8Array(await (await fetch(URL)).arrayBuffer()));
const engine = new Uint8Array(readFileSync(file));
const hash = sha256(engine);
const build = BUILDS[hash];
if (!build) {
  console.log(`vel.gg serves an engine this extension does not know (${hash}). Add it to src/engine/builds.js.`);
  process.exit(1);
}

// SHA-256 of the patched engine per role, for reproducible static builds. In-game acceptance is separate.
const EXPECTED = {
  "42be1c35025afa61ed1f0fc4558ca15c45c49b37dfdc458d3ebbe30f8c958036": {
    solo: "dbfc8c74e5527236cc2f2250ebfd569aaf526923bf0bb8c5db8ca70cf2bad915",
    host: "dbfc8c74e5527236cc2f2250ebfd569aaf526923bf0bb8c5db8ca70cf2bad915",
    guest: "eb6f78a42bc16062b3628f7aaad1b66cdcc48fcc0516544be1ef292f9cb714b0",
  },
  "c025d5383791b8a3b4244713e6f3e75d958d550d3f6c83a49ac3928be2ccdb5c": {
    solo: "fa85057806c5c715251de4dd88c8986bda60280ecf888ca3ea36fa5fcc532e77",
    host: "fa85057806c5c715251de4dd88c8986bda60280ecf888ca3ea36fa5fcc532e77",
    guest: "dc432ec068cfdf6d8eb1513acbb5bea4d920a9204c7b90168d414c5e5db4d39c",
  },
  "61192df377020627f52fa7e9fd28047bd53662aa46e5e3cd6e7fad0c5c35cc98": {
    solo: "886c6e9001bd4e27df75f45bb852511aba0714993cb48d12f0e9f2d189d700b6",
    host: "445fcce377c587f70f88ab17a4bfda33f4cd50503462d2ebd514f2958a3c8147",
    guest: "cff4c10594c215bb254a5d09c0bd71fcbcb0ef97a866d5dfbd6fd5d2da8f7555",
  },
};

for (const role of ["solo", "host", "guest"]) {
  const patched = patchEngine(engine, build, role === "solo" ? null : role);
  assert.ok(WebAssembly.validate(patched), `${role}: patched engine is not valid wasm`);
  const digest = sha256(patched);
  const expected = EXPECTED[hash]?.[role];
  if (expected) assert.equal(digest, expected, `${role}: patched engine changed`);
  console.log(`ok  ${role.padEnd(5)} ${digest}`);
}

if (hash === DEDICATED_HASH) {
  const dedicated = patchEngine(engine, build, "dedicated");
  assert.ok(WebAssembly.validate(dedicated));
  await checkDedicated(dedicated, build);
}

// Seats can join out of order or reconnect into another server slot.
if (build.mailbox.scoreViewer) {
  const roster = [0, 4, 1, 3, 2].map((slot, seat) => ({ n: seat + 1, slot }));
  const words = new Map();
  const engine = { setInt: (address, value) => words.set(address, value), command: () => false };
  for (const player of roster) {
    const seat = player.n - 1;
    const session = { mode: seat === 0 ? "host" : "guest", seat, engine, build };
    const viewer = () => words.get(build.mailbox.scoreViewer) - 1;
    syncPlayerHud(session, roster);
    assert.equal(viewer(), player.slot);
    for (const row of roster) assert.equal((words.get(build.mailbox.nameplateColors) >>> (row.slot * 3)) & 7, row.n);
    syncPlayerHud(session, []);
    assert.equal(viewer(), -1);
    assert.equal(words.get(build.mailbox.nameplateColors), 0);
    syncPlayerHud(session, [{ n: player.n, slot: (player.slot + 1) % roster.length }]);
    assert.equal(viewer(), (player.slot + 1) % roster.length);
  }
  console.log("ok  money HUD follows all five server slots and reassignment");
}

// A small executable stand-in for the scoreboard's name column. Its row table,
// stack frame, locals and native name call match the real function's patch point.
const fixture = Uint8Array.from(Buffer.from("AGFzbQEAAAABFQNgAX8Bf2ACf38Bf2AFf31/fX8BfwIMAQNlbnYEZHZhcgAAAwMCAQIFBAEAyAEGCAF/AUGAwAALBxECBm1lbW9yeQIABGRyYXcAAgo4AgUAQYAQCzABD38jAEGQAWsiBSQAIAIhD0Ggud4FIAJBA3RqIAA2AgAgEUEDEAEjAEGQAWokAAs=", "base64"));
const fixtureModule = readModule(fixture);
const fixturePatched = rewriteFunctions(fixture, fixtureModule, new Map([[1, (body) => patchScoreboardName(body, 1, 0)]]));
let fixtureMemory;
const decoder = new TextDecoder();
const namePointers = { knm1: 4096, knm4: 4128 };
const { instance } = await WebAssembly.instantiate(fixturePatched, { env: { dvar(pointer) {
  const bytes = new Uint8Array(fixtureMemory.buffer);
  let end = pointer;
  while (bytes[end]) end += 1;
  return namePointers[decoder.decode(bytes.subarray(pointer, end))] ?? 3072;
} } });
fixtureMemory = instance.exports.memory;
const fixtureBytes = new Uint8Array(fixtureMemory.buffer);
fixtureBytes.set(new TextEncoder().encode("Lime\0"), 4096);
fixtureBytes.set(new TextEncoder().encode("Кедр\0"), 4128);
for (const [slot, expected] of [[0, 2048], [1, 4096], [4, 4128], [5, 2048], [-1, 2048]]) {
  assert.equal(instance.exports.draw(slot, 0, 3, 0, 0), expected, `scoreboard name for slot ${slot}`);
}
console.log("ok  scoreboard uses the sorted row's client slot and falls back for missing names");

// Execute the actual color patch against a small shared-memory Wasm fixture.
const colorFixture = Uint8Array.from(Buffer.from("AGFzbQEAAAABBwFgA39/fwADAgEABQQBAwEBBxICBm1lbW9yeQIABWNvbG9yAAAKLAEqACACQwAAgD44AgAgAkMAAAA/OAIEIAJDAABAPzgCCCACQwAAgD84AgwL", "base64"));
const colorPatched = rewriteFunctions(colorFixture, readModule(colorFixture), new Map([[0, (body) => patchScoreColor(body, 1012)]]));
const { instance: colorInstance } = await WebAssembly.instantiate(colorPatched);
const colorWords = new Int32Array(colorInstance.exports.memory.buffer);
const colorFloats = new Float32Array(colorInstance.exports.memory.buffer);
const shuffledSeats = [3, 5, 1, 4, 2];
colorWords[1012 / 4] = shuffledSeats.reduce((value, seat, slot) => value | (seat << (slot * 3)), 0);
for (const [slot, seat] of shuffledSeats.entries()) {
  colorInstance.exports.color(0, slot, 2048);
  const color = PLAYER_COLORS[seat - 1];
  for (let i = 0; i < 3; i += 1) assert.equal(colorFloats[512 + i], Math.fround(parseInt(color.slice(1 + i * 2, 3 + i * 2), 16) / 255));
  assert.equal(colorFloats[515], 1);
}
for (const slot of [5, -1]) {
  colorInstance.exports.color(0, slot, 2048);
  assert.deepEqual(Array.from(colorFloats.slice(512, 516)), [0.25, 0.5, 0.75, 1]);
}
colorWords[1012 / 4] = 0;
colorInstance.exports.color(0, 4, 2048);
assert.deepEqual(Array.from(colorFloats.slice(512, 516)), [0.25, 0.5, 0.75, 1]);
console.log("ok  scoreboard colors match shuffled lobby seats and fall back when unknown");

// Server revive dvars must follow the same slots, including a seat reassignment.
if (build.mailbox.nameplateColors) {
  const commands = [];
  const session = { mode: "host", build, engine: { setInt() {}, command: (text) => { commands.push(text); return true; } } };
  syncPlayerHud(session, [{ n: 1, slot: 0, name: "Host" }, { n: 5, slot: 2, name: "Guest" }]);
  assert.match(commands[0], /set kcl0 1/);
  assert.match(commands[0], /set kcl2 5/);
  syncPlayerHud(session, [{ n: 1, slot: 0, name: "Host" }, { n: 5, slot: 4, name: "Guest" }]);
  assert.match(commands[1], /set kcl2 0/);
  assert.match(commands[1], /set kcl4 5/);
  console.log("ok  revive color mapping follows reconnects");
}
