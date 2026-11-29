// The lobby every player sees: five rows, host first. The host builds it from what it knows about each guest and
// broadcasts it; guests show the host's copy, with their own row filled in from their own state.
import { guestCapacity } from "../../relay/src/protocol.js";
import { SLOT } from "../engine/builds.js";
import { currentHorde, currentZone, MAP_SLUGS, screen as pageScreen } from "../game/page.js";
import { send } from "../net/pump.js";
import { cleanName } from "../util/settings.js";
import { CONNECTING } from "./host.js";
import { validSeat } from "./session.js";

const roundPing = (rtt) => (Number.isFinite(rtt) ? Math.round(rtt) : null);
const LEFT_VISIBLE_MS = 60000;

/**
 * Host: lobby rows for players 1..5. slot is the engine client number, independent of seat and join order.
 * status: picking | loading | lobby | ingame | ready | opening | turn | joining | reconnecting | left | disconnected | free
 * tone: ok | wait | bad | "" (the colour of the status dot)
 */
export function hostRoster(session) {
  const screen = pageScreen();
  const playing = session.dedicated ? Boolean(session.dedicatedStarted) : screen === "playing";
  const [hostStatus, hostTone] = playing ? ["ingame", "ok"] : screen === "ready" ? ["lobby", "ok"] : session.engine || screen === "loading" || screen === "download" ? ["loading", "wait"] : ["picking", "wait"];
  const players = session.dedicated ? [] : [{ n: 1, slot: session.hostSlot ?? null, name: session.name, host: true, status: hostStatus, tone: hostTone, ping: null }];
  const rtts = session.stats?.rtts ?? {};
  for (let seat = 1; seat <= guestCapacity(session.room); seat += 1) {
    const g = session.guests.get(seat);
    const [status, tone] = guestStatus(session, g, seat, playing);
    const slot = g?.present && g.slot?.state >= SLOT.connected ? g.slot.slot : null;
    players.push({ n: session.dedicated ? seat : seat + 1, slot, name: status === "free" ? "" : cleanName(g?.state?.name), status, tone, ping: g?.present ? roundPing(rtts[seat]) : null });
  }
  return { t: "lobby", players, slug: MAP_SLUGS[session.zone ?? currentZone()] ?? null, horde: currentHorde(), playing };
}

function guestStatus(session, g, seat, playing) {
  const phase = g?.state?.phase;
  if (!g || (!g.present && !g.slot && (!g.leftAt || Date.now() - g.leftAt > LEFT_VISIBLE_MS))) return ["free", ""];
  if (!g.present) return g.slot ? ["reconnecting", "wait"] : ["left", "bad"];
  if (["ended", "failed"].includes(phase)) return ["disconnected", "bad"];
  if (g.slot?.state === SLOT.active) return playing ? ["ingame", "ok"] : ["ready", "ok"];
  if (session.joinTurn === seat || g.slot || CONNECTING.includes(phase)) return ["joining", "wait"];
  if (phase === "waiting-host" && session.engine) return ["turn", "wait"];
  if (phase === "joining-room" && !session.engine) return ["opening", "wait"];
  return ["loading", "wait"];
}

/** Host: sends the lobby to every guest when it changes, and every 5 s regardless. */
export function broadcastLobby(session) {
  const lobby = hostRoster(session);
  syncPlayerHud(session, lobby.players);
  if (!session.peer) {
    session.sentLobby = null;
    return;
  }
  const key = JSON.stringify(lobby);
  if (key === session.sentLobby && Date.now() - (session.sentLobbyAt ?? 0) <= 5000) return;
  session.sentLobby = key;
  session.sentLobbyAt = Date.now();
  send(session, lobby);
}

/** Publish the viewer slot and mirror the lobby names to this browser's HUD. */
export function syncPlayerHud(session, players) {
  if (!session.engine || !session.build?.functions.drawOverheadNames) return;
  const names = Array(5).fill("");
  const seats = Array(5).fill(0);
  const viewerRow = session.mode === "host" ? (session.dedicated ? null : 1) : validSeat(session.seat, session.room) ? (session.dedicated ? session.seat : session.seat + 1) : null;
  let viewer = 0;
  let colors = 0;
  for (const player of (players ?? []).slice(0, names.length)) {
    if (!Number.isInteger(player?.slot) || player.slot < 0 || player.slot >= names.length) continue;
    if (!Number.isInteger(player.n) || player.n < 1 || player.n > names.length) continue;
    if (player.n === viewerRow) viewer = player.slot + 1;
    names[player.slot] = cleanName(player.name) || `Player ${player.n}`;
    seats[player.slot] = player.n;
    colors |= player.n << (player.slot * 3);
  }
  const viewerAddress = session.build.mailbox.scoreViewer;
  if (viewerAddress) session.engine.setInt(viewerAddress, viewer);
  if (session.build.mailbox.nameplateColors) session.engine.setInt(session.build.mailbox.nameplateColors, colors);
  const previous = session.nameplateNames ?? [];
  const commands = [];
  for (const [slot, name] of names.entries()) {
    if (name !== (previous[slot] ?? "")) commands.push(`set knm${slot} "${name}"`);
  }
  // The server-side revive HUD cannot read the renderer mailbox; mirror the
  // same seat mapping into dvars on the host for the level script.
  if (session.mode === "host") {
    for (const [slot, seat] of seats.entries()) {
      if (seat !== (session.nameplateSeats?.[slot] ?? 0)) commands.push(`set kcl${slot} ${seat}`);
    }
  }
  if (commands.length && session.engine.command(commands.join("\n"))) {
    session.nameplateNames = names;
    if (session.mode === "host") session.nameplateSeats = seats;
  }
}

/** Guest: the host's lobby (or an empty one until it arrives), with our own row from our own state. */
export function guestRoster(session) {
  let players = Array.isArray(session.lobby?.players) ? session.lobby.players.slice(0, guestCapacity(session.room) + (session.dedicated ? 0 : 1)) : [];
  if (!players.length) {
    if (!session.dedicated) players = [{ n: 1, name: "", host: true, status: session.peer ? "loading" : "away", tone: session.peer ? "wait" : "" }];
    for (let seat = 1; seat <= guestCapacity(session.room); seat += 1) players.push({ n: session.dedicated ? seat : seat + 1, name: "", status: "free", tone: "" });
  }
  if (!validSeat(session.seat, session.room)) return players;
  const [status, tone] = ownStatus(session);
  const ownRow = session.dedicated ? session.seat : session.seat + 1;
  return players.map((p) => (p.n === ownRow ? { ...p, name: session.name, ping: roundPing(session.stats?.rtt), status, tone } : p));
}

function ownStatus(session) {
  const phase = session.phase;
  if (phase === "connected") return session.lobby?.playing || session.hostState?.screen === "playing" ? ["ingame", "ok"] : ["ready", "ok"];
  if (["ended", "failed"].includes(phase)) return ["disconnected", "bad"];
  if (CONNECTING.includes(phase)) return ["joining", "wait"];
  if (phase === "waiting-host" && session.hostState?.ready && !session.hostState.turn) return ["turn", "wait"];
  return ["loading", "wait"];
}
