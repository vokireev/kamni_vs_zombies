// Offline regression checks. Run via test/patch.test.mjs against the pinned engine.
import assert from "node:assert/strict";
import { decodeSeatPackets, encodeSeatPackets, guestCapacity } from "../relay/src/protocol.js";
import { DEDICATED_LAYOUT } from "../src/engine/dedicated.js";
import { SLOT } from "../src/engine/builds.js";
import { readModule, readU32, encodeU32, op } from "../src/engine/wasm.js";
import { QueueReader } from "../src/net/queues.js";
import { updateDedicatedMatch } from "../src/session/host.js";
import { hostRoster, syncPlayerHud } from "../src/session/lobby.js";

const ROOM = "ded1-1234-5678-9abc";

export async function checkDedicated(patched, build) {
  assert.equal(guestCapacity(ROOM), 5);
  assert.equal(guestCapacity("abcd-1234-5678-9abc"), 4);
  const seats = Array.from({ length: 5 }, (_, i) => i + 1);
  const items = seats.map(seat => ({ seat, packet: Uint8Array.of(seat) }));
  assert.deepEqual(decodeSeatPackets(encodeSeatPackets(items)), items);
  await checkServerSend(patched, build.loopback, seats);

  globalThis.window ??= {};
  globalThis.document ??= { documentElement: { dataset: {} } };
  globalThis.location ??= new URL("http://localhost/bo1z/kino");
  let phase = 1;
  const commands = [];
  const words = new Map();
  const engine = {
    int: address => address === DEDICATED_LAYOUT.phase ? phase : 0,
    dvar: key => ["svMaxClients", "comMaxClients"].includes(key) ? 5 : 1,
    command: command => { commands.push(command); return true; },
    setInt: (address, value) => words.set(address, value),
  };
  const guests = seats.map((seat, i) => ({
    seat, present: true, slot: { state: SLOT.active, connectState: 10, slot: 4 - i, port: seat + 1, loopback: true },
    state: { phase: "connected", name: `Seat ${seat}` },
  }));
  const session = { mode: "host", room: ROOM, dedicated: true, zone: "zombie_theater", engine, build,
    dedicatedTarget: 5, socket: "open", dedicatedPackResumed: true, dedicatedRosterKnown: true,
    guests: new Map(guests.map(g => [g.seat, g])) };
  const observe = (present, now) => updateDedicatedMatch(session, present.map(g => g.slot), present, now);
  observe([], 1000);
  assert.equal(session.dedicatedReady, true);
  for (let count = 1; count < 5; count++) observe(guests.slice(0, count), 2000);
  assert.deepEqual(commands, []);
  // During map restart an old active slot may not have acknowledged the new map yet.
  observe([...guests.slice(0, 4), { ...guests[4], slot: { ...guests[4].slot, connectState: 0 } }], 2500);
  assert.deepEqual(commands, []);
  observe(guests, 3000);
  assert.deepEqual(commands, ["set kino_lobby_wait 0"]);
  assert.equal(session.dedicatedStarted, false);
  phase = 3; // reported by Kino's first round
  observe(guests, 4000);
  assert.equal(session.dedicatedActive, 5);
  assert.equal(session.dedicatedRound, 1);
  const rows = hostRoster(session).players;
  assert.equal(rows.length, 5);
  assert.ok(rows.every(p => !p.host));
  for (const g of guests) {
    syncPlayerHud({ ...session, mode: "guest", seat: g.seat }, rows);
    assert.equal(words.get(build.mailbox.scoreViewer), g.slot.slot + 1);
  }
  observe(guests.slice(1), 5000);
  assert.equal(session.dedicatedStarted, true);
  assert.equal(session.dedicatedActive, 4);
  assert.equal(session.dedicatedReset, false);
  observe([], 6000);
  observe([], 37000);
  assert.equal(session.dedicatedReset, true);
  updateDedicatedMatch(session, [{ state: SLOT.active, loopback: true, port: 0 }], [], 38000);
  assert.equal(session.dedicatedReady, false);
  assert.match(session.error, /listen server/);
  console.log("ok  dedicated Kino: five remote HUD slots, game-side readiness, departures and empty-room reset");
}

// Exercise the dedicated queue writer from the real patched Netchan_Transmit body in isolation.
// Its eight locals are supplied as parameters. No game, browser, or socket is started.
async function checkServerSend(bytes, lb, seats) {
  const m = readModule(bytes);
  let [, p] = readU32(bytes, m.code.body);
  let body;
  for (let index = m.importedFunctions; index <= 5811; index++) {
    const [size, start] = readU32(bytes, p);
    body = Buffer.from(bytes.subarray(start, start + size));
    p = start + size;
  }
  const begin = body.indexOf(Buffer.from([...op.tee(3), ...op.i32(0), ...op.get(3), ...op.i32(6), 0x4d, 0x1b]));
  const endBytes = Buffer.from([...op.get(3), ...op.i32(1), 0xfe, 0x1e, 2, ...encodeU32(lb.offSend), op.drop]);
  const end = body.indexOf(endBytes, begin);
  assert.ok(begin >= 0 && end > begin);
  const writer = [0, ...op.get(0), ...body.subarray(begin, end + endBytes.length), op.end];
  const section = (id, data) => [id, ...encodeU32(data.length), ...data];
  const wasm = Uint8Array.from([0, 97, 115, 109, 1, 0, 0, 0,
    ...section(1, [1, 0x60, 8, ...Array(8).fill(0x7f), 0]),
    ...section(3, [1, 0]), ...section(5, [1, 3, 4, 4]),
    ...section(7, [2, 1, 109, 2, 0, 1, 119, 0, 0]),
    ...section(10, [1, ...encodeU32(writer.length), ...writer])]);
  const { instance } = await WebAssembly.instantiate(wasm);
  const { m: memory, w: write } = instance.exports;
  const table = 4096, source = 256;
  const data = new Uint8Array(memory.buffer);
  new Int32Array(memory.buffer)[DEDICATED_LAYOUT.table >> 2] = table;
  for (const seat of seats) {
    const port = seat + 1;
    const reader = new QueueReader(memory.buffer, lb, table + port * lb.stride);
    data.set([seat, 42], source);
    write(port, 0, 0, 0, 0, 2, 0, source);
    assert.deepEqual(reader.poll(), [Uint8Array.of(seat, 42)]);
  }
  console.log("ok  dedicated transport: real WASM sent a distinct game packet to each of five queues");
}
