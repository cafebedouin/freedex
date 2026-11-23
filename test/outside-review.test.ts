// Cases from the outside review of 2026-11-23: each one is an input the page accepted, or a figure it showed, that
// the transaction did not match.
import { MockChain } from "@fleet-sdk/mock-chain";
import { SInt, SLong } from "@fleet-sdk/serializer";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Explorer, type PoolEntry } from "../src/explorer";
import tokenlist from "../src/tokenlist.json" with { type: "json" };
import {
  POOL_TREE,
  T2T_POOL_TREE,
  buildDeposit,
  buildDepositT2T,
  depositQuoteFromTokens,
  describePool,
  fitsPool,
  depositQuoteT2T,
  depositQuoteT2TFromY,
  describeT2TPool,
} from "../src/protocols/ergodex/amm";
import { sizeOrderTake } from "../src/protocols/machina/machina-arb";
import { capacity, type OrderView } from "../src/protocols/machina/orders";
import {
  CALL_TEMPLATE_SHA256,
  CALL_TREE,
  PUT_TEMPLATE_SHA256,
  PUT_TREE,
  buildBuy,
  buildReclaim,
  canBuy,
  describeOption,
  optionRegisters,
} from "../src/protocols/option/option";
import { buildLend, buildOpenOrder, orderContract } from "../src/protocols/sigmafi/bonds";
import { buildCreateEscrow, buildTakeEscrow } from "../src/protocols/tokenjay/escrow";
import { explorerOrigin } from "../src/ui/header";
import { Store } from "../src/ui/store";
import { expiredOptionsFor } from "../src/upkeep";

const ERG = 1_000_000_000n;
const TOKEN = "66".repeat(32);

describe("a deposit typed on the token side", () => {
  const NFT = "11".repeat(32),
    LP = "22".repeat(32),
    X = "33".repeat(32),
    Y = "44".repeat(32);
  const LP_MAX = 9_223_372_036_854_775_807n;

  it("takes the Y the visitor typed, not the Y derived again from the rounded-up X", () => {
    const chain = new MockChain({ height: 1_900_000 });
    const user = chain.newParty("user");
    const pool = chain.addParty(T2T_POOL_TREE, "t2t pool");
    pool.addBalance(
      {
        nanoergs: 10_000_000n,
        tokens: [
          { tokenId: NFT, amount: 1n },
          { tokenId: LP, amount: LP_MAX - 1_000_000n },
          { tokenId: X, amount: 1_000_000n },
          { tokenId: Y, amount: 5_000_000n },
        ],
      },
      { R4: SInt(997).toHex() },
    );
    user.addBalance({
      nanoergs: ERG,
      tokens: [
        { tokenId: X, amount: 100n },
        { tokenId: Y, amount: 100n },
      ],
    });
    const p = describeT2TPool(pool.utxos.at(0));
    // 6 of Y is 1.2 of X, rounded up to 2; 2 of X derived back is 10 of Y: the form showed 6
    const q = depositQuoteT2TFromY(p, 6n);
    expect(q.xIn).toBe(2n);
    expect(depositQuoteT2T(p, q.xIn).yIn).toBe(10n);
    const tx = buildDepositT2T({
      height: chain.height,
      inputs: user.utxos.toArray(),
      user: user.address,
      poolBox: pool.utxos.at(0),
      xIn: q.xIn,
      yIn: 6n,
    });
    expect(chain.execute(tx, { signers: [user] })).toBe(true);
    const after = describeT2TPool(pool.utxos.at(0));
    expect(after.y - p.y).toBe(6n);
    expect(after.x - p.x).toBe(2n);
    expect(user.balance.tokens.find((t) => t.tokenId === LP)?.amount).toBe(q.lpOut);
    expect(user.balance.tokens.find((t) => t.tokenId === Y)?.amount).toBe(94n);
  });
});

describe("an option box that does not hold what its terms name", () => {
  const chain = new MockChain({ height: 1_900_000 });
  const writer = chain.newParty("writer");
  const buyer = chain.newParty("buyer");
  afterEach(() => chain.reset({ clearParties: true }));
  const terms = (side: "call" | "put") => ({
    side,
    writer: writer.address,
    tokenId: TOKEN,
    amount: 1_000n,
    strike: 10_000_000n, // 10 ERG for the lot
    expiry: chain.height + 100,
    premium: ERG,
  });

  it("a put with a hundredth of its collateral is not offered, a buy of it is refused, its writer can still reclaim", () => {
    const puts = chain.addParty(PUT_TREE, "puts");
    puts.addBalance({ nanoergs: ERG / 10n }, optionRegisters(terms("put")));
    buyer.addBalance({ nanoergs: 5n * ERG });
    writer.addBalance({ nanoergs: ERG });
    const box = puts.utxos.at(0);
    const v = describeOption(box);
    expect(v.strikeTotal).toBe(10n * ERG);
    expect(v.backed).toBe(false);
    expect(canBuy(v, chain.height)).toBe(false);
    expect(() =>
      buildBuy({ height: chain.height, inputs: buyer.utxos.toArray(), buyer: buyer.address, optionBox: box }),
    ).toThrow(/holds less ERG than strike x amount/);
    const back = buildReclaim({
      height: chain.height,
      inputs: writer.utxos.toArray(),
      writer: writer.address,
      optionBox: box,
    });
    expect(chain.execute(back, { signers: [writer] })).toBe(true);
  });

  it("a call holding one unit of the thousand it names is not offered and a buy of it is refused", () => {
    const calls = chain.addParty(CALL_TREE, "calls");
    calls.addBalance({ nanoergs: ERG, tokens: [{ tokenId: TOKEN, amount: 1n }] }, optionRegisters(terms("call")));
    buyer.addBalance({ nanoergs: 5n * ERG });
    const box = calls.utxos.at(0);
    expect(describeOption(box).backed).toBe(false);
    expect(() =>
      buildBuy({ height: chain.height, inputs: buyer.utxos.toArray(), buyer: buyer.address, optionBox: box }),
    ).toThrow(/holds fewer tokens than its terms name/);
  });

  it("terms that are zero, negative or past a Long are not an option", () => {
    const puts = chain.addParty(PUT_TREE, "puts");
    puts.addBalance({ nanoergs: ERG }, optionRegisters({ ...terms("put"), amount: 0n }));
    expect(() => describeOption(puts.utxos.at(0))).toThrow(/terms are not positive/);
  });

  it("the upkeep does not ask the visitor to reclaim a box that returns less than the miner fee", async () => {
    const puts = chain.addParty(PUT_TREE, "puts");
    const expired = { ...terms("put"), expiry: chain.height - 1 };
    puts.addBalance({ nanoergs: 100_000n }, optionRegisters(expired)); // 0.0001 ERG, naming the visitor as writer
    puts.addBalance({ nanoergs: 10n * ERG }, optionRegisters(expired)); // a put the visitor did write
    const explorer = {
      byTemplate: async (hash: string) =>
        hash === PUT_TEMPLATE_SHA256 ? puts.utxos.toArray() : hash === CALL_TEMPLATE_SHA256 ? [] : [],
    } as unknown as Explorer;
    const due = await expiredOptionsFor(explorer, chain.height, [writer.address.encode()]);
    expect(due.map((d) => d.v.value)).toEqual([10n * ERG]);
  });
});

describe("refusals at the edges", () => {
  it("a loan request's term is a whole number of blocks above zero", () => {
    const chain = new MockChain({ height: 1_900_000 });
    const borrower = chain.newParty("borrower");
    borrower.addBalance({ nanoergs: 10n * ERG });
    const open = (term: number) =>
      buildOpenOrder({
        height: chain.height,
        inputs: borrower.utxos.toArray(),
        borrower: borrower.address,
        principalId: "ERG",
        principal: 2n * ERG,
        repayment: 2n * ERG,
        term,
        collateralErg: 5n * ERG,
      });
    for (const term of [-100, 0, 1.5, Number.NaN]) expect(() => open(term)).toThrow(/whole number of blocks/);
    expect(() => open(1_000)).not.toThrow();
  });

  it("an order whose price register is zero has no capacity, not a division by zero", () => {
    expect(capacity({ takerAction: "sell", value: ERG, price: 0n, tokenAmount: 0n } as OrderView)).toBe(0n);
  });

  it("the typed explorer is a bare https origin", () => {
    expect(explorerOrigin(" https://api.example.org ")).toBe("https://api.example.org");
    expect(explorerOrigin("https://api.example.org:8443")).toBe("https://api.example.org:8443");
    for (const bad of [
      "https://api.ergoplatform.com@evil.example",
      "https://evil.example#@api.ergoplatform.com",
      "https://evil.example?api.ergoplatform.com",
      "https://api.example.org/path",
      "http://api.example.org",
      "api.example.org",
    ])
      expect(explorerOrigin(bad)).toBeUndefined();
  });
});

describe("the explorer's answers", () => {
  afterEach(() => vi.unstubAllGlobals());
  const answering = (body: unknown) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ status: 200, ok: true, text: async () => JSON.stringify(body) }) as Response),
    );
    return new Explorer("https://a.example", ["https://a.example"]);
  };

  it("token decimals outside 0 to 19 are refused, not used to scale amounts", async () => {
    await expect(answering({ id: TOKEN, name: "t", decimals: 2 }).token(TOKEN)).resolves.toMatchObject({ decimals: 2 });
    for (const decimals of [-1, 100, 1.5])
      await expect(answering({ id: TOKEN, name: "t", decimals }).token(TOKEN)).rejects.toThrow(/decimals/);
  });

  it("the logged link for the default backend is the explorer's own page", () => {
    expect(new Explorer().txUrl("ab")).toBe("https://explorer.ergoplatform.com/en/transactions/ab");
    expect(new Explorer("https://api.example.org").txUrl("ab")).toBe("https://example.org/en/transactions/ab");
  });
});

describe("round two", () => {
  const NFT = "11".repeat(32),
    LP = "22".repeat(32);
  const LP_MAX = 9_223_372_036_854_775_807n;
  const n2t = (chain: MockChain, feeNum: number) => {
    const pool = chain.addParty(POOL_TREE, "pool");
    pool.addBalance(
      {
        nanoergs: 1_000n * ERG,
        tokens: [
          { tokenId: NFT, amount: 1n },
          { tokenId: LP, amount: LP_MAX - 1_000_000n },
          { tokenId: TOKEN, amount: 50_000_000n },
        ],
      },
      { R4: SInt(feeNum).toHex() },
    );
    return pool;
  };

  it("an ERG-pair deposit typed in tokens takes those tokens and earns the LP of the pool's rule", () => {
    const chain = new MockChain({ height: 1_900_000 });
    const user = chain.newParty("user");
    const pool = n2t(chain, 997);
    user.addBalance({ nanoergs: 12n * ERG, tokens: [{ tokenId: TOKEN, amount: 1_000_000n }] });
    const p = describePool(pool.utxos.at(0));
    const q = depositQuoteFromTokens(p, 500_001n); // one unit past 1%: the ERG side rounds up
    const tx = buildDeposit({
      height: chain.height,
      inputs: user.utxos.toArray(),
      user: user.address,
      poolBox: pool.utxos.at(0),
      ergIn: q.ergIn,
      tokenIn: 500_001n,
    });
    expect(chain.execute(tx, { signers: [user] })).toBe(true);
    const after = describePool(pool.utxos.at(0));
    expect(after.y - p.y).toBe(500_001n);
    expect(after.x - p.x).toBe(q.ergIn);
    expect(user.balance.tokens.find((t) => t.tokenId === LP)?.amount).toBe(q.lpOut);
    expect(q.lpOut).toBe(10_000n);
  });

  it("a pool box whose fee numerator is 0 or above 1000 is not a pool", () => {
    for (const feeNum of [0, -1, 1001]) {
      const chain = new MockChain({ height: 1_900_000 });
      expect(() => describePool(n2t(chain, feeNum).utxos.at(0))).toThrow(/fee numerator/);
    }
  });

  it("an order priced at zero is not sized, not divided by", () => {
    const chain = new MockChain({ height: 1_900_000 });
    const pool = describePool(n2t(chain, 997).utxos.at(0));
    const order = { takerAction: "sell", tokenId: TOKEN, value: ERG, price: 0n, tokenAmount: 0n } as OrderView;
    expect(sizeOrderTake(pool, order)).toBeUndefined();
  });

  it("the static list's decimals come first; a listing's figure that is not one is not remembered", () => {
    const store = new Store(new Explorer("https://a.example", ["https://a.example"]));
    const listed = [...store.tokens.values()][0];
    store.rememberToken(listed.id, "other", listed.decimals + 1);
    expect(store.decimalsOf(listed.id)).toBe(listed.decimals);
    for (const d of [100, -1, 1.5]) store.rememberToken(TOKEN, "t", d);
    expect(store.tokens.has(TOKEN)).toBe(false);
    store.rememberToken(TOKEN, "t", 4);
    expect(store.decimalsOf(TOKEN)).toBe(4);
  });

  it("a pool listing's decimals that are no figure reach the store as none, not as 0", async () => {
    const chain = new MockChain({ height: 1_900_000 });
    const box = n2t(chain, 997).utxos.at(0);
    for (const bad of [100, -1, 1.5, null]) {
      // the explorer's own shape for a listed pool box, with a hostile decimals figure on the pool's token
      const listed = {
        ...box,
        assets: box.assets.map((a) => ({ ...a, name: "t", decimals: bad })),
        additionalRegisters: { R4: { serializedValue: box.additionalRegisters.R4 } },
      };
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) => ({
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify(
              url.includes("/boxes/") ? { items: [listed], total: 1 } : { items: [], total: 0 },
              (_k, v) => (typeof v === "bigint" ? v.toString() : v),
            ),
        })),
      );
      const pools = await new Explorer("https://a.example", ["https://a.example"]).pools(500);
      vi.unstubAllGlobals();
      if (pools.length === 0) throw new Error("the stub listing did not reach the explorer's reader");
      expect(pools[0].tokenDecimals).toBeUndefined();
      const store = new Store(new Explorer("https://a.example", ["https://a.example"]));
      store.rememberToken(TOKEN, pools[0].tokenName, pools[0].tokenDecimals);
      expect(store.tokens.has(TOKEN)).toBe(false); // so a form asks the explorer, and refuses on a bad answer
    }
  });

  it("a take whose input to the pool passes the pool script's Long product is not sized", () => {
    // an order selling a token far under the pool's price: the best take is all of it, into the pool
    const pool = { tokenId: TOKEN, feeNum: 997n, x: 9n * 10n ** 18n, y: 10n ** 17n } as ReturnType<typeof describePool>;
    const order = (tokenAmount: bigint) =>
      ({ takerAction: "buy", tokenId: TOKEN, value: ERG, price: 1n, tokenAmount }) as OrderView;
    expect(sizeOrderTake(pool, order(10n ** 15n))?.t).toBe(10n ** 15n);
    expect(10n ** 17n * 997n > 9_223_372_036_854_775_807n).toBe(true);
    expect(sizeOrderTake(pool, order(10n ** 17n))).toBeUndefined();
  });

  it("an escrow whose fee is its whole price is not taken", () => {
    const chain = new MockChain({ height: 1_900_000 });
    const seller = chain.newParty("seller");
    const buyer = chain.newParty("buyer");
    seller.addBalance({ nanoergs: 10n * ERG, tokens: [{ tokenId: TOKEN, amount: 100n }] });
    buyer.addBalance({ nanoergs: 10n * ERG });
    const made = buildCreateEscrow({
      height: chain.height,
      inputs: seller.utxos.toArray(),
      seller: seller.address,
      buyer: buyer.address,
      tokenId: TOKEN,
      amount: 10n,
      price: 2_000_000n,
    });
    const out = made.outputs[0];
    const escrowBox = (rate: bigint) => ({
      ...out,
      boxId: "ab".repeat(32),
      transactionId: "cd".repeat(32),
      index: 0,
      value: BigInt(out.value),
      assets: out.assets.map((a) => ({ tokenId: a.tokenId, amount: BigInt(a.amount) })),
      additionalRegisters: { ...out.additionalRegisters, R6: SLong(rate).toHex() },
    });
    const take = (rate: bigint) =>
      buildTakeEscrow({
        height: chain.height,
        inputs: buyer.utxos.toArray(),
        buyer: buyer.address,
        escrowBox: escrowBox(rate),
      });
    expect(() => take(1000n)).toThrow(/fee is its whole price or more/);
    expect(() => take(5000n)).toThrow(/fee is its whole price or more/);
  });
});

describe("a lend held back", () => {
  it("is refused by the deployed order script once its block is more than 8 past the build height", () => {
    const run = (wait: number) => {
      const chain = new MockChain({ height: 1_900_000 });
      const borrower = chain.newParty("borrower"),
        lender = chain.newParty("lender");
      const orders = chain.addParty(orderContract("ERG"), "orders");
      borrower.addBalance({ nanoergs: 10n * ERG });
      lender.addBalance({ nanoergs: 10n * ERG });
      const open = buildOpenOrder({
        height: chain.height,
        inputs: borrower.utxos.toArray(),
        borrower: borrower.address,
        principalId: "ERG",
        principal: 2n * ERG,
        repayment: 2_100_000_000n,
        term: 1_000,
        collateralErg: 5n * ERG,
      });
      expect(chain.execute(open, { signers: [borrower] })).toBe(true);
      const built = chain.height;
      const lend = buildLend({
        height: built,
        inputs: lender.utxos.toArray(),
        lender: lender.address,
        orderBox: orders.utxos.at(0),
      });
      chain.jumpTo(built + wait); // the node checks block built + wait + 1
      return chain.execute(lend, { signers: [lender], throw: false });
    };
    expect(run(7)).toBe(true);
    expect(run(8)).toBe(false);
    expect(run(999)).toBe(false); // so a lender cannot sit on a signed lend until the term has almost run out
  });
});

describe("round three: the pool a token trades through, and inputs the pool script cannot evaluate", () => {
  const listed = tokenlist.tokens[0];
  const entry = (nft: string, tokenId: string, value: bigint) =>
    ({
      box: {
        boxId: nft,
        value,
        assets: [
          { tokenId: nft, amount: 1n },
          { tokenId: "22".repeat(32), amount: 1n },
          { tokenId, amount: 1n },
        ],
      },
    }) as unknown as PoolEntry;

  it("a listed token trades through the pool the static list names, however deep a look-alike is", () => {
    const store = new Store(new Explorer());
    const fake = entry("ee".repeat(32), listed.id, 10n ** 18n);
    store.state.pools = [fake];
    expect(store.poolFor(listed.id)).toBeUndefined(); // the named pool is not listed: no pool, not the look-alike
    expect(store.pooled(listed.id)).toBe(false);
    const real = entry(listed.poolNft, listed.id, 1n);
    store.state.pools = [fake, real];
    expect(store.poolFor(listed.id)).toBe(real);
    expect(store.poolIsPinned(listed.id)).toBe(true);
  });

  it("a token off the list gets the deepest pool, and the store says it is not a named one", () => {
    const store = new Store(new Explorer());
    const a = entry("a1".repeat(32), TOKEN, 5n);
    const b = entry("a2".repeat(32), TOKEN, 9n);
    store.state.pools = [a, b];
    expect(store.poolFor(TOKEN)).toBe(b);
    expect(store.poolIsPinned(TOKEN)).toBe(false);
  });

  it("an input whose product with the fee numerator passes a Long is one no builder hands to the pool", () => {
    const LONG_MAX = 9_223_372_036_854_775_807n;
    expect(fitsPool({ feeNum: 997n }, LONG_MAX / 997n)).toBe(true);
    expect(fitsPool({ feeNum: 997n }, LONG_MAX / 997n + 1n)).toBe(false);
  });
});
