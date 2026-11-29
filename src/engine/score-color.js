// Override score HUD and scoreboard colors using the same lobby-seat palette as nameplates.
import { PLAYER_COLORS } from "../game/player-colors.js";
import { localsEnd, op } from "./wasm.js";

export function patchScoreColor(body, colorMailbox) {
  const { at } = localsEnd(body, 3);
  const code = [...op.get(1), ...op.i32(5), 0x49, ...op.if]; // valid slot, unsigned
  for (const [seat, color] of PLAYER_COLORS.entries()) {
    const rgba = new Float32Array([1, 3, 5].map((start) => parseInt(color.slice(start, start + 2), 16) / 255).concat(1));
    code.push(...op.i32(colorMailbox), ...op.atomicLoad,
      ...op.get(1), ...op.i32(3), 0x6c, 0x76, // slot -> packed seat
      ...op.i32(7), 0x71, ...op.i32(seat + 1), op.i32Eq, ...op.if,
      ...op.get(2), 0xfd, 0x0c, ...new Uint8Array(rgba.buffer),
      0xfd, 0x0b, 2, 0, op.return, op.end);
  }
  code.push(op.end);
  // Unknown slots retain the native engine behavior.
  return Uint8Array.from([...body.subarray(0, at), ...code, ...body.subarray(at)]);
}
