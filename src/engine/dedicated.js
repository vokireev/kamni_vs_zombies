// The dedicated process has no local client. Its input goes to the engine's normal server queue.
// Each remote client gets one output queue in a separately allocated table. Index zero is a sink.
import { encodeU32, op } from "./wasm.js";

export const DEDICATED_HASH = "61192df377020627f52fa7e9fd28047bd53662aa46e5e3cd6e7fad0c5c35cc98";
export const DEDICATED_LAYOUT = { table: 980, phase: 984, phaseName: 944 };
const LAST_PORT = 6;
const SUFFIX = " +set dedicated 0 +set net_ip 127.0.0.1 +set logfile 2";

export function prepareDedicatedQueues(engine) {
  const lb = engine.build.loopback;
  const bytes = (LAST_PORT + 1) * lb.stride;
  const table = engine.Module._malloc(bytes);
  if (!table) throw new Error("Cannot allocate dedicated transport queues");
  engine.u8.fill(0, table, table + bytes);
  engine.u8.set(new TextEncoder().encode("kino_dedicated_phase\0"), DEDICATED_LAYOUT.phaseName);
  engine.setInt(DEDICATED_LAYOUT.table, table);
  const seats = {};
  for (let port = 2; port <= LAST_PORT; port++) seats[port - 1] = { port, base: table + port * lb.stride };
  return { seats, inbound: { port: 1, base: engine.queueAt(1) } };
}

// Replace the web port's enforced boot suffix in its data section. The public client uses the original suffix.
export function dedicatedBoot(bytes, module) {
  const { body, end } = module.sections.find(section => section.id === 11);
  const pattern = new TextEncoder().encode(SUFFIX + "\0");
  let found = -1;
  for (let i = body; i <= end - pattern.length; i++) {
    if (bytes[i] !== pattern[0] || !pattern.every((byte, j) => bytes[i + j] === byte)) continue;
    if (found >= 0) throw new Error("Ambiguous dedicated startup suffix");
    found = i;
  }
  if (found < 0) throw new Error("Missing dedicated startup suffix");
  const out = Uint8Array.from(bytes);
  out[found + SUFFIX.indexOf("0")] = "1".charCodeAt(0);
  return out;
}

export const dedicatedPhaseHook = (getInt) => [
  ...op.i32(DEDICATED_LAYOUT.phase), ...op.i32(DEDICATED_LAYOUT.phaseName), ...op.call(getInt),
  0xfe, 0x17, 2, 0, // i32.atomic.store
];

// The optimizer inlined the engine's send operation into six named routines in this build.
export const dedicatedSendSites = [
  [825, "NET_OutOfBandPrint(netsrc_t, netadr_t, char const*)", 5, 4],
  [2257, "NET_OutOfBandData(netsrc_t, netadr_t, unsigned char const*, int)", 3, 2],
  [4025, "Netchan_TransmitNextFragment(netchan_t*)", 10, 5],
  [5811, "Netchan_Transmit(netchan_t*, int, char*, bool)", 3, 5],
  [5813, "Netchan_Process(netchan_t*, msg_t*)", 1, 5],
  [8448, "SV_SendClientVoiceData(client_t*)", 4, 5],
];

function substitute(body, before, after) {
  const matches = [];
  for (let i = 0; i <= body.length - before.length; i++) {
    if (before.every((b, j) => b === body[i + j])) matches.push(i);
  }
  if (matches.length !== 1) throw new Error("Dedicated send routine layout changed");
  const [i] = matches;
  return Uint8Array.from([...body.subarray(0, i), ...after, ...body.subarray(i + before.length)]);
}

export function dedicatedSend(body, lb, queue, length) {
  const oldSend = encodeU32(lb.base + lb.offSend);
  const send = encodeU32(lb.offSend);
  // The stack carries the destination port. Select the sink for any out-of-range port.
  // A zero-length write is discarded by QueueReader; never copy an oversized packet into a slot.
  const replacement = [
    ...op.tee(queue), ...op.i32(0), ...op.get(queue), ...op.i32(LAST_PORT), 0x4d, 0x1b,
    ...op.i32(lb.stride), 0x6c, ...op.i32(DEDICATED_LAYOUT.table), ...op.atomicLoad,
    op.i32Add, ...op.tee(queue),
    ...op.get(length), ...op.i32(0), ...op.get(length), ...op.i32(lb.dataMax), 0x4d, 0x1b, ...op.set(length),
    ...op.get(queue), 0x28, 2, ...send,
  ];
  body = substitute(body, [
    ...op.i32(lb.stride), 0x6c, ...op.tee(queue), ...op.i32(lb.base), op.i32Add,
    ...op.get(queue), 0x28, 2, ...oldSend,
  ], replacement);
  return substitute(body, [...op.get(queue), ...op.i32(1), 0xfe, 0x1e, 2, ...oldSend],
    [...op.get(queue), ...op.i32(1), 0xfe, 0x1e, 2, ...send]);
}
