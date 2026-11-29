#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { createRoomCode } from "../relay/src/protocol.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SITE = "http://127.0.0.1:20101";
const RELAY = "http://127.0.0.1:18787";
const PROFILE = path.join(ROOT, "runtime/kino-dedicated-chrome");
const PLAYERS = parsePlayers(process.argv.slice(2));
const ROOM = createRoomCode().replace(/^[^-]{4}/, "ded1");
const query = new URLSearchParams({
  coop: "host",
  coopRoom: ROOM,
  mode: "single",
  kinoPlayers: String(PLAYERS),
  coopRelay: RELAY,
  renderer: "webgl2",
  bgHold: "0",
});
const HOST_URL = `${SITE}/bo1z/kino?${query}`;
const PUBLIC_ORIGIN = readPublicOrigin();
const joinPath = `/bo1z/kino?coop=join&mode=single&coopRoom=${ROOM}`;

let context;
let stopping = false;
function stop() {
  if (stopping) return;
  stopping = true;
  if (context) context.close().finally(() => process.exit(0));
  else process.exit(0);
}
process.on("SIGINT", stop);
process.on("SIGTERM", stop);

function parsePlayers(args) {
  if (args.length === 0) return 5;
  if (args.length !== 2 || args[0] !== "--players" || !/^[1-5]$/.test(args[1])) {
    throw new Error("Usage: npm run kino:dedicated [-- --players 1..5]");
  }
  return Number(args[1]);
}

function readPublicOrigin() {
  try {
    const value = fs.readFileSync(path.join(ROOT, "web/online-origin.txt"), "utf8").trim();
    const url = new URL(value);
    return url.protocol === "https:" && url.origin === value && !url.username && !url.password ? url.origin : null;
  } catch {
    return null;
  }
}

function cleanError(value) {
  return String(value ?? "Unknown startup error")
    .replace(/\p{Cc}/gu, " ")
    .replace(/https?:\/\/\S+/gi, "[URL]")
    .replace(/(?:[A-Za-z]:)?[\\/](?:[^\s\\/]+[\\/])+[^\s]*/g, "[path]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 280);
}

async function checkServices() {
  const relayHealth = await fetch(`${RELAY}/health`, { signal: AbortSignal.timeout(5000) });
  if (!relayHealth.ok) throw new Error(`Relay health check failed (${relayHealth.status}).`);
  const health = await relayHealth.json();
  if (health.ok !== true || health.dedicatedGuests !== 5) throw new Error("Restart the local relay with the updated build (npm run kino:relay).");

  const served = await fetch(`${SITE}/bo1z/coop-local.js`, { signal: AbortSignal.timeout(10000) });
  if (!served.ok) throw new Error(`Local game site bundle check failed (${served.status}).`);
  const servedBytes = Buffer.from(await served.arrayBuffer());
  const sourceBytes = fs.readFileSync(path.join(ROOT, "extension/coop.js"));
  if (!servedBytes.equals(sourceBytes)) {
    throw new Error("The local site is serving a stale coop-local.js; refresh it from extension/coop.js first.");
  }
}

async function snapshot(page) {
  return page.evaluate(() => ({
    screen: window.five?.screen ?? null,
    ready: Boolean(window.__bo1Coop?.dedicatedReady),
    started: Boolean(window.__bo1Coop?.dedicatedStarted),
    active: window.__bo1Coop?.dedicatedActive ?? 0,
    round: window.__bo1Coop?.dedicatedRound ?? 0,
    mode: window.__bo1Coop?.engine?.dvar("dedicated") ?? null,
    svRunning: window.__bo1Coop?.engine?.dvar("comSvRunning") ?? null,
    reset: Boolean(window.__bo1Coop?.dedicatedReset),
    error: window.__bo1Coop?.error || window.five?.errors?.at(-1) || null,
    nativeError: window.five?.screen === "error" ? document.querySelector("#status")?.textContent?.trim() : null,
  }));
}

async function boot(page, reload) {
  const pageErrors = [];
  const onPageError = (error) => pageErrors.push(error.message);
  page.on("pageerror", onPageError);
  try {
    if (reload) await page.reload({ waitUntil: "domcontentloaded" });
    else await page.goto(HOST_URL, { waitUntil: "domcontentloaded" });

    const deadline = Date.now() + 10 * 60 * 1000;
    let clicked = false;
    while (Date.now() < deadline && !stopping) {
      if (pageErrors.length) throw new Error(`Browser page failed: ${cleanError(pageErrors[0])}`);
      const state = await snapshot(page);
      const startupError = state.error || state.nativeError;
      if (startupError || state.screen === "error") {
        throw new Error(`Game startup failed: ${cleanError(startupError || "native engine error")}`);
      }
      if (!clicked && state.screen === "landing") {
        const play = page.locator("#play");
        if (await play.isVisible() && await play.isEnabled()) {
          await play.evaluate(button => button.click());
          clicked = true;
        }
      }
      if (state.ready) return;
      await page.waitForTimeout(500);
    }
    if (!stopping) {
      const { screen, mode, svRunning } = await snapshot(page);
      throw new Error(`Kino timed out. Screen=${screen}, dedicated=${mode}, sv_running=${svRunning}. Check that python3 patch-kino.py was run and restart the site.`);
    }
  } finally {
    page.off("pageerror", onPageError);
  }
}

async function main() {
  await checkServices();
  fs.mkdirSync(PROFILE, { recursive: true });
  context = await chromium.launchPersistentContext(PROFILE, {
    channel: "chrome",
    headless: true,
    viewport: { width: 1280, height: 720 },
    args: ["--autoplay-policy=no-user-gesture-required", "--disable-background-timer-throttling", "--disable-renderer-backgrounding"],
  });
  const page = context.pages()[0] ?? await context.newPage();
  console.log(`Starting dedicated Kino (${PLAYERS} player${PLAYERS === 1 ? "" : "s"}) in room ${ROOM}.`);

  let reload = false;
  let printedLinks = false;
  let lastState = "";
  while (!stopping) {
    await boot(page, reload);
    if (stopping) break;
    if (!printedLinks) {
      console.log(`Local join URL: ${SITE}${joinPath}`);
      if (PUBLIC_ORIGIN) console.log(`Public join URL: ${PUBLIC_ORIGIN}${joinPath}`);
      printedLinks = true;
    }

    while (!stopping) {
      const state = await snapshot(page);
      const startupError = state.error || state.nativeError;
      if (startupError || state.screen === "error") {
        throw new Error(`Game stopped with an error: ${cleanError(startupError || "native engine error")}`);
      }
      const marker = [state.ready, state.started, state.active, state.round, state.reset].join("/");
      if (marker !== lastState) {
        console.log(`Room state: ready=${state.ready} started=${state.started} active=${state.active} round=${state.round} reset=${state.reset}`);
        lastState = marker;
      }
      if (state.reset) {
        console.log("All guests left; restarting the dedicated host with the same room link.");
        reload = true;
        break;
      }
      await page.waitForTimeout(1000);
    }
  }
}

main().catch(async (error) => {
  console.error(cleanError(error?.message ?? error));
  await context?.close().catch(() => {});
  process.exitCode = 1;
});
