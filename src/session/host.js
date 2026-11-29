// The host: runs the real game server. Guests' clients reach it through extra loopback queues that the pump worker
// fills from the relay; the host also decides who may connect when, keeps everyone's pause in sync and tells guests
// what the lobby looks like.
import { guestCapacity } from "../../relay/src/protocol.js";
import { DEDICATED_HASH, DEDICATED_LAYOUT, prepareDedicatedQueues } from "../engine/dedicated.js";
import { CONNECTION, SLOT } from "../engine/builds.js";
import { EngineMemory, NORMAL_SPEED } from "../engine/memory.js";
import { devmapZone, gameSettings, insertBeforeDevmap, latestView, screen as pageScreen } from "../game/page.js";
import { send } from "../net/pump.js";
import { broadcastLobby } from "./lobby.js";
import { guest, sendGameInfo } from "./messages.js";

// The server tells loopback clients apart by qport alone (every loopback address looks the same to it) and refuses
// a connect that reuses an active client's qport. The host's own client takes a fixed low value; guests pick from
// their own seat's range (see guestQport).
const HOST_QPORT = 7;

/** Guest phases between "my turn to connect" and "connected". */
export const CONNECTING = ["freezing", "connect", "challenging", "joining"];
const JOIN_TURN_MS = 60000;
const STATE_REPEAT_MS = 2000;
const KICK_AFTER_LEFT_MS = 15000;
const KICK_SPACING_MS = 15000;
const MAX_KICKS = 4;
// pm_flags bit set while the player's view is a fixed camera (the level intro, the end-of-game scoreboard). Guests
// must not be sent there: it hangs above the map, and a guest teleported to it falls to its death.
const FIXED_CAMERA = 0x400;

/** Called right before the engine starts: sets up the guest queues and the command line. */
export function prepareHost(session, Module, args) {
  const engine = new EngineMemory(Module, session.build);
  if (!engine.mailboxesIdle()) throw new Error("unexpectedMemory");
  if (session.dedicated && (session.hash !== DEDICATED_HASH || devmapZone(args) !== "zombie_theater")) {
    throw new Error("Dedicated mode requires the pinned Kino engine");
  }
  const queues = session.dedicated ? prepareDedicatedQueues(engine) : engine.createGuestQueues(guestCapacity(session.room));
  if (!session.dedicated) engine.useInboundQueue(queues.inbound.port);
  session.engine = engine;
  session.queues = queues;

  if (session.dedicated) {
    const target = Number(new URLSearchParams(location.search).get("kinoPlayers") ?? 5);
    if (!Number.isInteger(target) || target < 1 || target > 5) throw new Error("kinoPlayers must be 1..5");
    session.dedicatedTarget = target;
    insertBeforeDevmap(args, ["+set", "dedicated", "1", "+set", "kino_dedicated", "1", "+set", "kino_dedicated_target", String(target), "+set", "sv_maxclients", "5", "+set", "onlinegame", "0", "+set", "systemlink", "0"]);
  } else insertBeforeDevmap(args, ["+setqport", String(HOST_QPORT)]);
  // vel.gg's own co-op rules, as its multiplayer page starts the host. Without them the level script decides this is
  // a solo game whenever the host is alone when it checks (going down then ends the game and restarts the map, Quick
  // Revive works as in solo) and starts the round before the guests are in. kisak_coop_players 1 is vel.gg's fallback
  // count; the start itself waits on KB_CoopWait (see coopWait), bit 0 standing for the host's start click.
  insertBeforeDevmap(args, ["+set", "kisak_web_coop", "1", "+set", "kisak_coop_players", "1"]);
  session.zone = devmapZone(args);
  const localCoopMap = ["zombie_theater", "zombie_temple"].includes(session.zone);
  session.localKinoWait = (session.dedicated || !Module._KB_CoopWait) && localCoopMap;
  if (localCoopMap) {
    insertBeforeDevmap(args, ["+set", "kino_local_coop", "1", "+set", "kino_lobby_wait", session.localKinoWait ? "1" : "0"]);
  }
  if (!session.dedicated) coopWait(session, 1);
  session.gameSettings = gameSettings(args);

  const ports = Object.fromEntries(Object.entries(queues.seats).map(([seat, q]) => [seat, q.port]));
  session.pump.postMessage({
    type: "attach",
    buffer: engine.buffer,
    loopback: session.build.loopback,
    reads: Object.entries(queues.seats).map(([seat, q]) => ({ seat: Number(seat), base: q.base })),
    writeBase: queues.inbound.base,
    ports,
    reading: true,
    injecting: true,
    dropCommands: ["rcon"], // nobody but the host gets to run server commands
  });
  session.note(`guest queues: ${Object.values(ports).join(", ")}, inbound ${queues.inbound.port}`);
  if (session.peer) sendGameInfo(session);
}

export function hostTick(session) {
  let screen = pageScreen();
  const engine = session.engine;
  const now = Date.now();

  // Match server slots to seats by the loopback port each seat sends from.
  const slots = engine && session.queues ? engine.serverSlots() : [];
  session.hostSlot = slots.find((s) => s.loopback && s.port === 0 && s.state >= SLOT.connected)?.slot ?? null;
  for (let seat = 1; seat <= guestCapacity(session.room); seat += 1) {
    const port = session.queues?.seats[seat]?.port;
    const slot = port ? slots.find((s) => s.loopback && s.port === port) ?? null : null;
    if (slot || session.guests.has(seat)) guest(session, seat).slot = slot;
  }
  const all = [...session.guests.values()];
  const present = all.filter((g) => g.present);
  const active = (g) => g.slot?.state === SLOT.active;
  const phase = (g) => g.state?.phase;

  if (session.dedicated) {
    updateDedicatedMatch(session, slots, present, now);
    screen = session.dedicatedStarted ? "playing" : session.dedicatedReady ? "ready" : "loading";
  }
  const ready = Boolean(engine) && (screen === "ready" || screen === "playing");
  updateJoinTurn(session, present, ready, now);
  for (const g of present) {
    // normalSpeed: the host's game is out of slow motion (see restoreSpeed in guest.js).
    const normalSpeed = !engine || engine.codeTimeScale() >= NORMAL_SPEED;
    const state = { t: "state", to: g.seat, ready, slot: g.slot?.state ?? 0, screen, turn: session.joinTurn === g.seat, normalSpeed };
    sendWhenChanged(session, g, "state", state, now);
  }

  if (session.dedicated) {
    broadcastLobby(session);
    for (const g of all) kickIfStale(session, g, phase(g), now);
    return;
  }

  // Hold the host's start while players are on their way, so everyone spawns together.
  session.gate = screen === "ready" && !session.startAlone && present.some((g) => !active(g) && !["ended", "failed"].includes(phase(g)));

  // vel.gg keeps a loaded map frozen behind "click to start"; a joining guest needs the server running.
  const joining = present.some((g) => ["waiting-host", ...CONNECTING].includes(phase(g)));
  if (engine && joining && screen === "ready" && !session.introReleased && engine.int(session.build.introState) === 1) {
    session.introReleased = true;
    engine.Module._KB_Input?.(7, 1, 0);
    session.note("released the start screen so players can connect");
  }

  // The level starts once the host clicks in: everyone already connected starts together, later players watch until
  // the next round.
  coopWait(session, screen === "playing" ? 0 : 1);
  syncPause(session, present, active, phase, screen);
  broadcastLobby(session);

  const view = latestView();
  if (present.some(active) && view && view.ms !== session.sentViewMs && !(view.flags & FIXED_CAMERA)) {
    session.sentViewMs = view.ms;
    send(session, { t: "pos", o: view.origin, a: view.angles });
  }

  for (const g of all) kickIfStale(session, g, phase(g), now);
}

/** Observe the server itself. The renderer and the launcher's page never participate in the match. */
export function updateDedicatedMatch(session, slots, present, now) {
  const engine = session.engine;
  if (!engine) return;
  const localPlayer = slots.some(s => s.state >= SLOT.connected && s.loopback && s.port === 0);
  const mode = engine.dvar("dedicated");
  if (localPlayer || (mode !== null && mode !== 1 && engine.dvar("comSvRunning"))) {
    session.dedicatedReady = false;
    session.error = "Engine started a listen server instead of a playerless dedicated server";
    return;
  }
  // Some web builds hold their frame timer at the title prompt. Release that timer;
  // the server-side level script still owns the round start barrier.
  if (mode === 1 && engine.int(session.build.introState) === 1) engine.Module._KB_Input?.(7, 1, 0);
  const phase = engine.int(DEDICATED_LAYOUT.phase);
  const running = mode === 1 && Boolean(engine.dvar("comSvRunning"));
  const capacity = Math.min(engine.dvar("svMaxClients"), engine.dvar("comMaxClients"));
  if (running && phase >= 1 && capacity < 5) {
    session.error = `Kino initialized only ${capacity} client slots; five are required`;
  }
  session.dedicatedReady = running && capacity >= 5 && phase >= 1 && session.socket === "open";
  session.dedicatedStarted = running && phase >= 2;
  session.dedicatedRound = session.dedicatedStarted ? Math.max(0, phase - 2) : 0;
  session.dedicatedActive = present.filter(g => g.slot?.state === SLOT.active && g.slot.connectState === CONNECTION.active && g.state?.phase === "connected").length;
  if (session.dedicatedReady && !session.dedicatedPackResumed) {
    session.dedicatedPackResumed = true;
    window.dispatchEvent(new Event("kisak-map-loaded"));
  }
  if (session.dedicatedReady && phase === 1 && session.dedicatedActive >= session.dedicatedTarget &&
      now - (session.dedicatedReleaseAt ?? 0) >= 1000 && engine.command("set kino_lobby_wait 0")) {
    session.dedicatedReleaseAt = now;
  }
  // A reconnecting relay temporarily clears presence. Only reset an empty match after the relay
  // has confirmed its roster. A stale engine slot left after a tab closes must not block recovery.
  if (session.dedicatedActive > 0) session.dedicatedHadPlayers = true;
  if (present.length || !session.dedicatedRosterKnown || session.socket !== "open") {
    session.dedicatedReset = false;
    session.dedicatedEmptySince = null;
  } else if (session.dedicatedHadPlayers) {
    session.dedicatedEmptySince ??= now;
    session.dedicatedReset = now - session.dedicatedEmptySince > 30000;
  }
}

/** The level script's start barrier (vel.gg's KB_CoopWait): holds while any bit of the mask is set. */
function coopWait(session, mask) {
  const wait = session.engine?.Module._KB_CoopWait;
  if (session.coopWaitMask === mask) return;
  if (wait) wait(mask);
  else if (session.localKinoWait) {
    if (mask === 0 && !session.engine.command("set kino_lobby_wait 0")) return;
  } else return;
  session.coopWaitMask = mask;
  session.note(mask ? "level start held for the host's click" : "level start released");
}

/** One guest connects at a time: two simultaneous handshakes can be mixed up by the server. */
function updateJoinTurn(session, present, ready, now) {
  const turn = session.joinTurn ? session.guests.get(session.joinTurn) : null;
  const phase = turn?.state?.phase;
  if (turn && (!turn.present || ["connected", "ended", "failed"].includes(phase) || now - session.joinTurnAt > JOIN_TURN_MS)) {
    session.note(`player ${session.dedicated ? turn.seat : turn.seat + 1}'s turn is over (${turn.present ? phase : "left"})`);
    session.joinTurn = null;
  }
  if (session.joinTurn || !ready) return;
  const next = present.find((g) => ["waiting-host", "connect"].includes(g.state?.phase));
  if (next) {
    session.joinTurn = next.seat;
    session.joinTurnAt = now;
    session.note(`player ${session.dedicated ? next.seat : next.seat + 1} may connect`);
  }
}

/** Sends a per-guest message when it changes, and again every few seconds in case one got lost. */
function sendWhenChanged(session, g, kind, message, now) {
  const key = JSON.stringify(message);
  const last = g.sent[kind];
  if (last?.key === key && now - last.at <= STATE_REPEAT_MS) return;
  g.sent[kind] = { key, at: now };
  send(session, message);
}

/**
 * Anyone opening the menu pauses everyone, as solo BO1 does. The host freezes its server and tells each guest
 * whether someone else is paused. While a guest is still connecting nothing pauses: it needs the server running.
 */
function syncPause(session, present, active, phase, screen) {
  const engine = session.engine;
  const menuOpen = Boolean(engine?.menuOpen()) && screen === "playing";
  session.menuOpen = menuOpen;
  const linked = present.filter((g) => active(g) && phase(g) === "connected");
  const connecting = present.some((g) => !active(g) && CONNECTING.includes(phase(g)));
  if (engine) applyHostPause(session, linked.length > 0 && !connecting && (menuOpen || linked.some((g) => g.pause)), menuOpen);
  if (engine && !session.paused && present.some((g) => !active(g))) {
    if (engine.dvar("clPaused")) engine.setDvar("clPaused", 0);
    if (engine.dvar("svPaused")) engine.setDvar("svPaused", 0);
  }
  for (const g of present) {
    const on = menuOpen || linked.some((other) => other !== g && other.pause);
    if (on !== g.sentPause) {
      g.sentPause = on;
      send(session, { t: "pause", on, to: g.seat });
    }
  }
}

function applyHostPause(session, paused, menuOpen) {
  const engine = session.engine;
  if (paused) {
    if (!session.paused) session.note(menuOpen ? "paused" : "paused by a guest");
    engine.holdServer(true);
    if (!engine.dvar("svPaused")) engine.setDvar("svPaused", 1);
    if (!engine.dvar("clPaused")) engine.setDvar("clPaused", 1);
    engine.keepClientAlive();
  } else if (session.paused) {
    engine.holdServer(false);
    engine.setDvar("svPaused", 0);
    if (!menuOpen) engine.setDvar("clPaused", 0);
    engine.keepClientAlive();
    session.note("resumed");
  }
  session.paused = paused;
}

/**
 * Frees a server slot that still belongs to a guest who reloaded or left; otherwise their reconnect is refused.
 * Kicks are few and spaced out: one the server has not run yet must not hit whoever takes the slot next.
 */
function kickIfStale(session, g, phase, now) {
  const slot = g.slot;
  const stale = slot && slot.state >= SLOT.connected && ((g.present && phase && !["challenging", "joining", "connected"].includes(phase)) || (!g.present && g.leftAt && now - g.leftAt > KICK_AFTER_LEFT_MS));
  if (!stale) {
    g.kicks = 0;
    return;
  }
  if (g.kicks >= MAX_KICKS || now - g.lastKickAt <= KICK_SPACING_MS) return;
  if (session.engine.command(`clientkick ${slot.slot}`)) {
    g.lastKickAt = now;
    g.kicks += 1;
    session.note(`freed player ${session.dedicated ? g.seat : g.seat + 1}'s slot ${slot.slot} (${g.present ? phase : "left"})`);
  }
}
