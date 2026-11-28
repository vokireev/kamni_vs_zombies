// Patches the real engine for every role and checks the result is valid wasm with the expected content.
//   node test/patch.test.mjs   (downloads the engine once to the OS temp folder)
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BUILDS } from "../src/engine/builds.js";
import { patchEngine } from "../src/engine/patch.js";
import { syncPlayerHud } from "../src/session/lobby.js";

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
    host: "c0da62cd485a47e16f899113cf9f52bc1661a878625fce4d5acf9b66ef3781d0",
    guest: "a8460f1b6d9dbfc8aae9aeb81ffd5fb3e65fdcd116a1cd7e9e0a153bccb1aeef",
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
    syncPlayerHud(session, []);
    assert.equal(viewer(), -1);
    syncPlayerHud(session, [{ n: player.n, slot: (player.slot + 1) % roster.length }]);
    assert.equal(viewer(), (player.slot + 1) % roster.length);
  }
  console.log("ok  money HUD follows all five server slots and reassignment");
}
