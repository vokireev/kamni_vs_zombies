// The room, score HUD and scoreboard share the fifth player's display color.
export const FIFTH_PLAYER_COLOR = "#bd88ed";
// WebAssembly colors are float32 values in the 0..1 range.
export const FIFTH_PLAYER_RGB = [1, 3, 5].map((start) =>
  parseInt(FIFTH_PLAYER_COLOR.slice(start, start + 2), 16) / 255,
);
export const PLAYER_COLORS = ["#f2efe9", "#5aa8ff", "#f4c542", "#63d471", FIFTH_PLAYER_COLOR];
