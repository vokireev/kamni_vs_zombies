// Native overhead and crosshair names share CG_DrawOverheadNames. This edit runs only after its normal team-color
// selection, on the drawing color already allocated in its own stack frame. Its original alpha write follows it.
import { PLAYER_COLORS } from "../game/player-colors.js";
import { hex, localsEnd, op } from "./wasm.js";

const f32 = (value) => Array.from(new Uint8Array(new Float32Array([value]).buffer));

/** Pinned CG_DrawOverheadNames body (4416); caller verifies the build hash and function name. */
export function patchNameplateColor(body, colorMailbox) {
  // LTO removes localClientNum: parameters are cent*, alpha, mode. local3 owns the 128-byte stack frame;
  // local5 holds the resolved player number, including the original vehicle-driver resolution.
  if (localsEnd(body, 3, 3).type !== 0x7f || localsEnd(body, 3, 5).type !== 0x7f) {
    throw new Error("nameplate color: unexpected stack/player locals");
  }
  const anchor = hex("20 04 20 0c 36 02 0c 20 02 41 10 6a 24 00 0c 01 0b 00 0b 20 03 20 01 38 02 1c");
  const matches = [];
  for (let i = 0; i + anchor.length <= body.length; i += 1) {
    if (anchor.every((byte, k) => body[i + k] === byte)) matches.push(i);
  }
  if (matches.length !== 1) throw new Error(`nameplate color: anchor found ${matches.length} times`);

  // Each three-bit field maps an engine slot to a lobby seat (1..5), or zero
  // when unknown. This preserves seat colors even after out-of-order joins.
  const code = [...op.get(5), ...op.i32(5), 0x49, ...op.if]; // slot < 5, unsigned
  for (const [seat, color] of PLAYER_COLORS.entries()) {
    code.push(...op.i32(colorMailbox), ...op.atomicLoad,
      ...op.get(5), ...op.i32(3), 0x6c, 0x76, // packed >> (slot * 3)
      ...op.i32(7), 0x71, ...op.i32(seat + 1), op.i32Eq, ...op.if);
    for (let i = 0; i < 3; i += 1) {
      const component = parseInt(color.slice(1 + i * 2, 3 + i * 2), 16) / 255;
      // The original alpha write below remains unchanged.
      code.push(...op.get(3), 0x43, ...f32(component), 0x38, 2, 16 + i * 4);
    }
    code.push(op.end);
  }
  code.push(op.end);
  // Anchor's final seven bytes are the original color[3] = alpha statement.
  const at = matches[0] + anchor.length - 7;
  const out = new Uint8Array(body.length + code.length);
  out.set(body.subarray(0, at));
  out.set(code, at);
  out.set(body.subarray(at), at + code.length);
  return out;
}

// In the pinned renderer local 0 is the selected name and local 5 is its engine slot.
// Replace the string before it is measured. The same pointer is then passed to the text draw call.
export function patchNameplateText(body, getString) {
  const anchor = hex("20 08 10 e7 05 21 04 20 03 fd 0c"); // R_TextHeight(font), overwriting local 4
  const matches = [];
  for (let i = 0; i <= body.length - anchor.length; i += 1) {
    if (anchor.every((byte, k) => body[i + k] === byte)) matches.push(i);
  }
  if (matches.length !== 1) throw new Error(`nameplate text: anchor found ${matches.length} times`);
  const code = [
    // Reserve an aligned temporary frame for the five-byte C string "knm0" through "knm4".
    ...op.get(3), ...op.i32(16), op.i32Sub, ...op.tee(4), op.globalSet, 0,
    ...op.get(4), ...op.i32(0x306d6e6b), ...op.get(5), ...op.i32(24), 0x74, op.i32Add, 0x36, 2, 0,
    ...op.get(4), ...op.i32(0), 0x3a, 0, 4,
    ...op.get(4), ...op.call(getString), ...op.set(4),
    ...op.get(3), op.globalSet, 0,
    // Until the host has identified this slot, keep the engine's own label.
    ...op.get(4), 0x2d, 0, 0, ...op.if, ...op.get(4), ...op.set(0), op.end,
  ];
  const at = matches[0];
  return Uint8Array.from([...body.subarray(0, at), ...code, ...body.subarray(at)]);
}
