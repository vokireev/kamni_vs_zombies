// Native overhead and crosshair names share CG_DrawOverheadNames. This edit runs only after its normal team-color
// selection, on the drawing color already allocated in its own stack frame. Its original alpha write follows it.
import { FIFTH_PLAYER_RGB } from "../game/player-colors.js";
import { hex, localsEnd, op } from "./wasm.js";

const f32 = (value) => Array.from(new Uint8Array(new Float32Array([value]).buffer));

/** Pinned CG_DrawOverheadNames body (4416); caller verifies the build hash and function name. */
export function patchNameplateColor(body) {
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

  const code = [...op.get(5), ...op.i32(4), op.i32Eq, ...op.if];
  for (let i = 0; i < 3; i += 1) {
    // Only RGB within color[4] at frame+16. color[3] and the independent glow retain native fade behavior.
    code.push(...op.get(3), 0x43, ...f32(FIFTH_PLAYER_RGB[i]), 0x38, 2, 16 + i * 4);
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
