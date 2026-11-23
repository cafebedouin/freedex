// The state the tabs share (wallet, explorer, tokens, pool listings, the bank, the Swap tab's assets) with a small
// subscription so a tab re-renders when the wallet or a listing changes. No DOM except the log line.
import type { SigmaUSDBank } from "@fleet-sdk/ageusd-plugin";
import type { Box } from "@fleet-sdk/common";
import { describePool, describeT2TPool, t2tSides } from "../protocols/ergodex/amm";
import { describeBabel } from "../protocols/babel/babel";
import { loadBank } from "../protocols/sigmausd/bank";
import { validDecimals } from "../explorer";
import type { Explorer, ExplorerStatus, PoolEntry, T2TPoolEntry, TokenInfo } from "../explorer";
import tokenlist from "../tokenlist.json" with { type: "json" };
import { describe as describeOrder } from "../protocols/machina/orders";
import { ERG_DECIMALS } from "../units";
import type { Wallet } from "../wallet";
import { err, log } from "./dom";

export const ERG = "ERG";
export const OTHER = "__other__";

/** Said wherever a token off the static list is chosen: its pool is whichever the explorer listed with the most ERG. */
export const UNPINNED = (name: string) =>
  `${name} is not on the static list, so no pool is named for it: the page uses the deepest pool the explorer lists, which anyone can outbid with a look-alike pool at a bad ratio. Check the quoted price before signing`;

export type Topic = "wallet" | "pools" | "bank" | "orders" | "explorer";

export interface State {
  wallet?: Wallet;
  pools: PoolEntry[];
  t2tPools: T2TPoolEntry[];
  /** open Machina limit orders and EIP-31 Babel boxes, as the explorer listed them */
  orderBoxes: Box<bigint>[];
  babelBoxes: Box<bigint>[];
  bank?: SigmaUSDBank;
  /** the Swap tab's assets */
  fromId: string;
  toId: string;
  /** why the pool listing is empty, when a load failed; cleared by a load that succeeds */
  poolsError?: string;
}

export class Store {
  readonly explorer: Explorer;
  readonly tokens = new Map<string, TokenInfo>();
  readonly state: State = { pools: [], t2tPools: [], orderBoxes: [], babelBoxes: [], fromId: ERG, toId: "" };
  #subs = new Map<Topic, Set<() => void>>();

  /** The explorer's last reported state: a retry in progress, every backend failed, or answering again. */
  explorerStatus?: ExplorerStatus;

  constructor(explorer: Explorer) {
    this.explorer = explorer;
    // the static list's names and decimals come first and are never replaced by an explorer's
    for (const t of tokenlist.tokens) this.tokens.set(t.id, { id: t.id, name: t.name, decimals: t.decimals });
    explorer.onStatus = (s) => {
      this.explorerStatus = s;
      this.notify("explorer");
    };
  }

  /** One line for a listing that is loading or could not load: what the explorer is doing about it. */
  explorerLabel(): string {
    const s = this.explorerStatus;
    const host = (b: string) => b.replace(/^https:\/\//, "");
    if (s?.state === "retrying") return `explorer unavailable (${host(s.base)}, try ${s.attempt} failed), retrying…`;
    if (s?.state === "failed") return `explorer unavailable (${s.error}); retrying at the next refresh`;
    return "loading from the explorer…";
  }

  get wallet(): Wallet | undefined {
    return this.state.wallet;
  }

  subscribe(topic: Topic, fn: () => void): () => void {
    const set = this.#subs.get(topic) ?? new Set();
    set.add(fn);
    this.#subs.set(topic, set);
    return () => set.delete(fn);
  }

  notify(topic: Topic) {
    for (const fn of this.#subs.get(topic) ?? []) fn();
  }

  setWallet(w: Wallet | undefined) {
    this.state.wallet = w;
    this.notify("wallet");
  }

  /** The wallet's addresses, for "(you)" marks; empty with no wallet. */
  get addresses(): string[] {
    return this.state.wallet?.usedAddresses ?? [];
  }

  isMine(address: string): boolean {
    return this.addresses.includes(address);
  }

  nameOf(id: string): string {
    if (id === ERG) return "ERG";
    return this.tokens.get(id)?.name || id.slice(0, 8);
  }

  decimalsOf(id: string): number {
    if (id === ERG) return ERG_DECIMALS;
    return this.tokens.get(id)?.decimals ?? 0;
  }

  /** A listing's name and decimals for a token not yet known; a decimals figure that is not one is not remembered. */
  rememberToken(id: string, name: string, decimals: number | undefined) {
    if (!this.tokens.has(id) && validDecimals(decimals)) this.tokens.set(id, { id, name, decimals });
  }

  /**
   * Token metadata for display. A failed read answers a nameless token with no decimals and is not remembered, so
   * the next call asks again; a form that turns typed text into units uses `tokenInfoStrict`.
   */
  async tokenInfo(id: string): Promise<TokenInfo> {
    try {
      return await this.tokenInfoStrict(id);
    } catch {
      return { id, name: "", decimals: 0 };
    }
  }

  /** Token metadata, or a refusal: typed amounts are never scaled by decimals the explorer did not give. */
  async tokenInfoStrict(id: string): Promise<TokenInfo> {
    const hit = this.tokens.get(id);
    if (hit) return hit;
    let t: TokenInfo;
    try {
      t = await this.explorer.token(id);
    } catch (e) {
      throw new Error(`could not read the decimals of token ${id.slice(0, 10)}… from the explorer (${err(e)})`, {
        cause: e,
      });
    }
    this.tokens.set(id, t);
    return t;
  }

  whitelisted(id: string): boolean {
    return tokenlist.tokens.some((t) => t.id === id);
  }

  /** The pool the static list names for a token (by the pool's NFT), if the token is on the list. */
  pinnedPoolNft(tokenId: string): string | undefined {
    return tokenlist.tokens.find((t) => t.id === tokenId)?.poolNft;
  }

  /**
   * The live ERG pool for a token id. A token on the static list trades through the pool the list names and no
   * other: a look-alike pool holding more ERG (anyone can make one, at any ratio) is never chosen for it, and if
   * the explorer does not list the named pool there is no pool. A token off the list has no named pool, so it gets
   * the deepest one the explorer listed; `poolIsPinned` says which, and the tabs say so.
   */
  poolFor(tokenId: string): PoolEntry | undefined {
    const nft = this.pinnedPoolNft(tokenId);
    const held = this.state.pools.filter((p) => p.box.assets[2].tokenId === tokenId);
    if (nft) return held.find((p) => p.box.assets[0].tokenId === nft);
    return held.sort((a, b) => (b.box.value > a.box.value ? 1 : -1))[0];
  }

  /** Whether the token's pool is the one the static list names, rather than the deepest the explorer listed. */
  poolIsPinned(tokenId: string): boolean {
    return this.pinnedPoolNft(tokenId) !== undefined;
  }

  /** The token-to-token pool holding both tokens with the most of `inId`. */
  deepestT2T(inId: string, outId: string): T2TPoolEntry | undefined {
    const has = (e: T2TPoolEntry, id: string) => e.box.assets[2].tokenId === id || e.box.assets[3].tokenId === id;
    return this.state.t2tPools
      .filter((e) => has(e, inId) && has(e, outId))
      .sort((a, b) =>
        t2tSides(describeT2TPool(b.box), inId).reserveIn > t2tSides(describeT2TPool(a.box), inId).reserveIn ? 1 : -1,
      )[0];
  }

  /** Whether any pool, ERG or token-to-token, holds the token. */
  pooled(id: string): boolean {
    return (
      !!this.poolFor(id) ||
      this.state.t2tPools.some((e) => e.box.assets[2].tokenId === id || e.box.assets[3].tokenId === id)
    );
  }

  /** Both pool listings from the explorer; token names from them; the Swap tab's default target. */
  async loadPools(): Promise<boolean> {
    const s = this.state;
    try {
      const [pools, t2tPools] = await Promise.all([this.explorer.pools(500), this.explorer.t2tPools(500)]);
      // the explorer lists by template: a box under it that is not the pinned tree, or whose registers do not read,
      // is dropped here, so no tab meets a pool its describer refuses
      const reads = (describe: () => unknown) => {
        try {
          describe();
          return true;
        } catch {
          return false;
        }
      };
      s.pools = pools.filter((p) => reads(() => describePool(p.box)));
      s.t2tPools = t2tPools.filter((e) => reads(() => describeT2TPool(e.box)));
      s.pools.sort((a, b) => (b.box.value > a.box.value ? 1 : -1));
      for (const p of s.pools) this.rememberToken(p.box.assets[2].tokenId, p.tokenName, p.tokenDecimals);
      for (const e of s.t2tPools) {
        this.rememberToken(e.box.assets[2].tokenId, e.xName, e.xDecimals);
        this.rememberToken(e.box.assets[3].tokenId, e.yName, e.yDecimals);
      }
      if (!s.toId) s.toId = tokenlist.tokens.find((t) => t.name === "SigUSD")?.id ?? tokenlist.tokens[0]?.id ?? "";
      s.poolsError = undefined;
      this.notify("pools");
      log(
        `${s.pools.length} ERG pools and ${s.t2tPools.length} token-to-token pools listed by the explorer; ${tokenlist.tokens.length} tokens in the static list (${tokenlist.generated})`,
      );
      return true;
    } catch (e) {
      s.poolsError = err(e);
      log(`could not load pools: ${err(e)}`);
      this.notify("pools");
      return false;
    }
  }

  /** The bank and its oracle as they stand now; throws if the explorer has neither. */
  async loadBank(): Promise<SigmaUSDBank> {
    this.state.bank = await loadBank(this.explorer);
    this.notify("bank");
    return this.state.bank;
  }

  /** Open Machina orders and Babel boxes, with their tokens' names; throws on an explorer failure. */
  async loadOrders(): Promise<void> {
    const s = this.state;
    [s.orderBoxes, s.babelBoxes] = await Promise.all([this.explorer.limitOrders(200), this.explorer.babelBoxes(500)]);
    const ids = new Set<string>();
    for (const b of s.orderBoxes) {
      try {
        ids.add(describeOrder(b).tokenId);
      } catch {
        /* not an order */
      }
    }
    for (const b of s.babelBoxes) {
      try {
        ids.add(describeBabel(b).tokenId);
      } catch {
        /* not a Babel box */
      }
    }
    await Promise.all([...ids].map((id) => this.tokenInfo(id)));
    this.notify("orders");
  }
}
