import { describe, expect, it } from "vitest";
import { fromHex, fundingLockArgs, musig2KeyAgg, toHex } from "../src/index.js";

describe("musig2KeyAgg", () => {
  // BIP-327 key_agg_vectors.json, valid cases.
  const X = [
    "02F9308A019258C31049344F85F89D5229B531C845836F99B08601F113BCE036F9",
    "03DFF1D77F2A671C5F36183726DB2341BE58FEAE1DA2DECED843240F7B502BA659",
    "023590A94E768F8E1815C2F24B4D80A8E3149316C3518CE7B7AD338368D038CA66",
  ].map(fromHex);
  const agg = (idx: number[]) => toHex(musig2KeyAgg(idx.map((i) => X[i]!))).slice(2).toUpperCase();

  it("matches the BIP-327 test vectors", () => {
    expect(agg([0, 1, 2])).toBe("90539EEDE565F5D054F32CC0C220126889ED1E5D193BAF15AEF344FE59D4610C");
    expect(agg([2, 1, 0])).toBe("6204DE8B083426DC6EAF9502D27024D53FC826BF7D2012148A0575435DF54B2B");
    expect(agg([0, 0, 0])).toBe("B436E3BAD62B8CD409969A224731C193D051162D8C5AE8B109306127DA3AA935");
    expect(agg([0, 0, 1, 1])).toBe("69BC22BFA5D106306E48A20679DE1D7389386124D07571D0D872686028C26A3E");
  });
});

describe("fundingLockArgs", () => {
  // A channel from the browser e2e on the devnet: the two keys its viewer's node sent the watchtower,
  // and the args of the funding cell's lock as the chain has it.
  const a = "029b95cbcbe39ddc48fa5c4bc00cb476d20c36aee9869d0fcd015c0bc135b19d06";
  const b = "0361c27374d8b9588e012f218596218fdd3a1312b87821bf90d85aeeac21bf74f4";

  it("is the funding cell's lock args on chain", () => {
    expect(fundingLockArgs(a, b)).toBe("0x49ed4e03c11a705f45284cf8fa592ed25e81fd54");
  });

  it("doesn't depend on which party is local", () => {
    expect(fundingLockArgs(b, a)).toBe(fundingLockArgs(a, b));
    expect(fundingLockArgs("0x" + a, b)).toBe(fundingLockArgs(a, b));
  });

  it("rejects a key that isn't 33 bytes", () => {
    expect(() => fundingLockArgs(a.slice(2), b)).toThrow(/33 bytes/);
  });
});
