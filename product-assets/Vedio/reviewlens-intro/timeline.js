// timeline.js — the single source of truth for time. Imported by the page (picture) AND score.mjs (sound),
// so every cut, hit and sound effect lands on the same number. Plain ES module: no DOM, no Node APIs.

export const BPM = 112;
export const BEAT = 60 / BPM;
export const BAR = BEAT * 4;
/** beat number → seconds (fractions allowed: b(4.5) is the "and" of beat 5) */
export const b = n => n * BEAT;
/** When to START a transition so the new picture first shows ON the hit (a beat / bar time).
 *  reveal = how far into the transition the new picture first becomes visible (0 = at once; 0.3 = an iris that opens
 *  after a third). Started on the beat, a transition reveals late and reads as "the sound came first". */
export const revealOn = (hit, dur, reveal = 0) => hit - reveal * dur;

export const DUR = b(56); // 14 bars = 30 seconds

// Shots / sections on the grid. Replace with your shot list.
export const SHOTS = [
  { id: 'review', t0: b(0), t1: b(8) },
  { id: 'extraction', t0: b(8), t1: b(16) },
  { id: 'space', t0: b(16), t1: b(28) },
  { id: 'evidence', t0: b(28), t1: b(40) },
  { id: 'decision', t0: b(40), t1: b(48) },
  { id: 'brand', t0: b(48), t1: DUR },
];

// Picture events that need a sound. The page reads them for flashes / kicks, the score for SFX.
export const CUES = [
  { t: b(0), sfx: 'paper-open' },
  { t: b(4), sfx: 'split' },
  { t: b(8), sfx: 'card' },
  { t: b(16), sfx: 'space' },
  { t: b(28), sfx: 'focus' },
  { t: b(40), sfx: 'insight' },
  { t: b(48), sfx: 'brand' },
];

// What the QA tools should know you meant (inspect.mjs / audio.mjs read these from this file):
// deliberate still moments, e.g. the end card [[b(28), DUR]]: reported as intended holds, not dead air
export const HOLDS = [];
// the big hits that should follow a breath, e.g. [b(24)]: audio check measures the dip before each and the lift on it
export const DROPS = [];
