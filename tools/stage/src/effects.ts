/**
 * What the demo streamer offers on the stage, and the goal the stage runs. Every effect here is one
 * the stage's stand-ins can carry out and its page can draw, and each costs at most 1 CKB, so a new
 * viewer's free taps cover any of them.
 */
const CKB = 100_000_000n;
const ckb = (n: bigint, d = 1n) => ((CKB * n) / d).toString();

export const STAGE_EFFECTS = [
  { id: "wave", name: "Wave", emoji: "👋", description: "Cue waves back", price: ckb(1n, 10n), cooldownMs: 0, target: { kind: "vts.hotkey", hotkeyName: "Wave" } },
  { id: "hat", name: "Hat", emoji: "🎩", description: "A top hat, on or off", price: ckb(1n, 4n), cooldownMs: 3000, target: { kind: "vts.hotkey", hotkeyName: "Hat" } },
  { id: "blush", name: "Blush", emoji: "😊", description: "Cue blushes, or stops", price: ckb(15n, 100n), cooldownMs: 0, target: { kind: "vts.hotkey", hotkeyName: "Blush" } },
  { id: "spin", name: "Spin", emoji: "🌀", description: "Cue spins round", price: ckb(1n, 5n), cooldownMs: 0, target: { kind: "vts.hotkey", hotkeyName: "Spin" } },
  { id: "headbang", name: "Headbang", emoji: "🤘", description: "Cue rocks out", price: ckb(15n, 100n), cooldownMs: 0, target: { kind: "vts.parameter", moves: [{ id: "FaceAngleY", value: 18 }, { id: "FacePositionY", value: 1.5 }], shape: "wave", hz: 3, durationMs: 2500 } },
  { id: "tomato", name: "Tomato", emoji: "🍅", description: "Throw a tomato at Cue", price: ckb(1n, 10n), cooldownMs: 0, target: { kind: "vts.item", fileName: "tomato.png", durationMs: 2000 } },
  { id: "confetti", name: "Confetti", emoji: "🎊", description: "Confetti over the stage", price: ckb(15n, 100n), cooldownMs: 0, target: { kind: "obs.source", sourceName: "Confetti", durationMs: 2500 } },
  { id: "shake", name: "Shake", emoji: "📳", description: "Shake the whole stage", price: ckb(1n, 10n), cooldownMs: 0, target: { kind: "obs.filter", sourceName: "Webcam", filterName: "Shake", durationMs: 1500 } },
  {
    id: "boss",
    name: "Boss mode",
    emoji: "👹",
    description: "A red tint, the Boss look and an angry face",
    price: ckb(1n, 2n),
    cooldownMs: 0,
    target: {
      kind: "combo",
      steps: [
        { kind: "vts.tint", color: "#ff2a2a", durationMs: 4000 },
        { kind: "vts.postprocessing", preset: "Boss", durationMs: 4000 },
        { kind: "vts.expression", expressionFile: "Angry.exp3.json", durationMs: 4000 },
      ],
    },
  },
  { id: "cheer", name: "Cheer", emoji: "🎉", description: "An on-screen cheer", price: ckb(1n, 20n), cooldownMs: 0, target: { kind: "overlay.alert" }, alert: { text: "Cheers!" } },
];

/**
 * The goal the stage starts when none is open: refundable, so a miss releases every pledge. One
 * viewer can reach it alone (its most is the target), or pledge less and watch it miss.
 */
export const STAGE_GOAL = {
  kind: "goal",
  title: "Boss mode for everyone",
  mode: "refundable",
  target: ckb(2n),
  options: [{ id: "boss", label: "Boss mode", emoji: "👹" }],
  durationMs: 5 * 60_000,
  minPledge: ckb(1n, 10n),
  maxPledge: ckb(2n),
  suggested: [ckb(1n, 2n), ckb(1n), ckb(2n)],
  rewardEffectId: "boss",
};
