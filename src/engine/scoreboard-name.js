// Kino's end-of-game scoreboard draws each row in CG_SP_DrawTeamOfClientScore.
// Its sorted row index is not necessarily the engine client slot: the latter is
// stored in the table at 12033184, with eight bytes per entry.
import { encodeU32, hex, localsEnd, op } from "./wasm.js";

export function patchScoreboardName(body, displayName, getString) {
  for (const local of [5, 9, 15, 19]) {
    if (localsEnd(body, 5, local).type !== 0x7f) throw new Error("scoreboard name: unexpected locals");
  }
  const anchor = Uint8Array.from([...hex("20 11 41 03"), ...op.call(displayName)]);
  const matches = [];
  for (let i = 0; i <= body.length - anchor.length; i += 1) {
    if (anchor.every((byte, k) => body[i + k] === byte)) matches.push(i);
  }
  if (matches.length !== 1) throw new Error(`scoreboard name: anchor found ${matches.length} times`);

  const code = [
    ...op.set(19), // original BG_DisplayName result, for fallback
    ...op.get(15), ...op.i32(3), 0x74, // sorted row * 8
    0x28, 2, ...encodeU32(12033184), ...op.tee(9),
    ...op.i32(4), 0x4d, ...op.if, // only player slots 0..4 (unsigned)
    ...op.get(5), ...op.i32(16), op.i32Sub, op.globalSet, 0,
    ...op.get(5), ...op.i32(16), op.i32Sub,
    ...op.i32(0x306d6e6b), ...op.get(9), ...op.i32(24), 0x74, op.i32Add, 0x36, 2, 0,
    ...op.get(5), ...op.i32(16), op.i32Sub, ...op.i32(0), 0x3a, 0, 4,
    ...op.get(5), ...op.i32(16), op.i32Sub, ...op.call(getString), ...op.set(9),
    ...op.get(5), op.globalSet, 0,
    ...op.get(9), 0x2d, 0, 0, ...op.if, ...op.get(9), ...op.set(19), op.end,
    op.end, ...op.get(19),
  ];
  const at = matches[0] + anchor.length;
  return Uint8Array.from([...body.subarray(0, at), ...code, ...body.subarray(at)]);
}
