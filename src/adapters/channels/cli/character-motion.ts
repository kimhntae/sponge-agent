/**
 * adapters/channels/cli/character-motion.ts — How the logo character moves on a screen that stays (T-2096, T-2097).
 * Pure: each list is a loop of pictures and how long each one stays. `components/useCharacterFrames.ts` plays one.
 *
 * Only a screen that is still being drawn can move. A screen that is printed and left behind (the setup result,
 * the start banner once the conversation begins) shows the first picture of its list.
 */
import type { ChatConnectNotice } from "../../../contracts/channels/chat-connect-notices.js";
import { LARGE_SCREENS, SMALL_SCREENS, largeCharacter, smallCharacter } from "./character-art.js";

/** One step of a movement: the grid to draw and how long it stays. */
export type CharacterFrame = { readonly grid: readonly string[]; readonly ms: number };

/** A movement always has a first picture; it is what a terminal sees before any timer fires. */
export type CharacterFrames = readonly [CharacterFrame, ...CharacterFrame[]];

const WAVE_MS = 320;
const BLINK_MS = 150;
const armUp = largeCharacter(LARGE_SCREENS.hello, "up");
const armHigh = largeCharacter(LARGE_SCREENS.hello, "high");
const blink = largeCharacter(LARGE_SCREENS.helloBlink, "up");

/** The setup wizard's welcome screen: three waves, a rest, a blink, a longer rest. */
export const WELCOME_FRAMES: CharacterFrames = [
  { grid: armUp, ms: WAVE_MS },
  { grid: armHigh, ms: WAVE_MS },
  { grid: armUp, ms: WAVE_MS },
  { grid: armHigh, ms: WAVE_MS },
  { grid: armUp, ms: WAVE_MS },
  { grid: armHigh, ms: WAVE_MS },
  { grid: armUp, ms: 1400 },
  { grid: blink, ms: BLINK_MS },
  { grid: armUp, ms: 1800 },
];

/** What the start banner's character shows, chosen once when the chat screen comes up. */
export type BannerFace = "idle" | "hello" | "alert";

/**
 * A warning under the banner outranks the greeting: it is the line the user has to read. The greeting is for the
 * first chat on this machine; every later start is `idle`.
 */
export function bannerFaceOf(firstChat: boolean, notices: readonly ChatConnectNotice[]): BannerFace {
  if (notices.some((notice) => notice.severity === "warning")) return "alert";
  return firstChat ? "hello" : "idle";
}

const small = (screen: readonly string[], ms: number): CharacterFrame => ({ grid: smallCharacter(screen), ms });

/**
 * The start banner until the first message: `idle` blinks now and then (once twice in a row), `hello` smiles and
 * shows HI for a moment, `alert` dims its exclamation mark briefly.
 */
export const BANNER_FRAMES: Readonly<Record<BannerFace, CharacterFrames>> = {
  idle: [
    small(SMALL_SCREENS.idle, 3200),
    small(SMALL_SCREENS.idleBlink, BLINK_MS),
    small(SMALL_SCREENS.idle, 2200),
    small(SMALL_SCREENS.idleBlink, BLINK_MS),
    small(SMALL_SCREENS.idle, 180),
    small(SMALL_SCREENS.idleBlink, BLINK_MS),
  ],
  hello: [
    small(SMALL_SCREENS.hello, 2400),
    small(SMALL_SCREENS.helloBlink, BLINK_MS),
    small(SMALL_SCREENS.hello, 1200),
    small(SMALL_SCREENS.hi, 1500),
  ],
  alert: [small(SMALL_SCREENS.alert, 1200), small(SMALL_SCREENS.alertDim, 350)],
};
