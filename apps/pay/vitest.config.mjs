// The session tests wait on timers and a fake node; on a busy machine (a browser test running
// beside them) a wait can take longer than vitest's default 5 s.
export default { test: { testTimeout: 15_000 } };
