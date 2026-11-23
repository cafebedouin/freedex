// The Escrow tab: TokenJay's escrow contract. The visitor's own escrows first (with their actions), then every
// other open escrow on the contract, which only its named buyer or seller can act on.
import type { Box } from "@fleet-sdk/common";
import { ErgoAddress } from "@fleet-sdk/core";
import {
  ESCROW_TEMPLATE_SHA256,
  buildCancelEscrow,
  buildCreateEscrow,
  buildTakeEscrow,
  describeEscrow,
  escrowFee,
  type EscrowView,
} from "../protocols/tokenjay/escrow";
import { FEE } from "../protocols/machina/orders";
import { ERG_DECIMALS, formatUnits, parseUnits } from "../units";
import { $, err, log, table, td, tdCode } from "./dom";
import { listing } from "./listing";
import type { Store } from "./store";
import { send } from "./wallet";

type Row = { box: Box<bigint>; v: EscrowView };

export function mountEscrow(store: Store) {
  const reload = () => setTimeout(() => void loadEscrows(), 3000);
  const state = listing(store, $("escrow-list"), () => void loadEscrows());

  function row({ box, v }: Row): HTMLTableRowElement {
    const tr = document.createElement("tr");
    const seller = store.isMine(v.seller),
      buyer = store.isMine(v.buyer);
    if (seller || buyer) tr.className = "mine";
    tr.append(
      td(`${formatUnits(v.amount, store.decimalsOf(v.tokenId))} ${store.nameOf(v.tokenId)}`),
      td(`${formatUnits(v.price, ERG_DECIMALS)} ERG`, "num"),
      tdCode(v.seller, `${v.seller.slice(0, 6)}…`, seller ? " (you)" : ""),
      tdCode(v.buyer, `${v.buyer.slice(0, 6)}…`, buyer ? " (you)" : ""),
    );
    const actions = document.createElement("td");
    const wallet = store.wallet;
    const sale = `${formatUnits(v.amount, store.decimalsOf(v.tokenId))} ${store.nameOf(v.tokenId)}`;
    if (wallet && buyer) {
      // the contract pays `fee` of the price to the tree in R7. This page's escrows name the seller there; one made
      // elsewhere can name anyone, at any rate, so the sentence says who gets what
      const fee = escrowFee(v.price, v.feeRate);
      let feeTo: string;
      try {
        feeTo = ErgoAddress.fromErgoTree(v.feeTree).encode();
      } catch {
        feeTo = "a script that is not an address"; // R7 is any bytes: the contract would not accept this take
      }
      const pays =
        feeTo === v.seller
          ? `Pay ${formatUnits(v.price, ERG_DECIMALS)} ERG to the seller`
          : `Pay ${formatUnits(v.price, ERG_DECIMALS)} ERG, of which ${formatUnits(v.price - fee, ERG_DECIMALS)} ERG goes to the seller and ${formatUnits(fee, ERG_DECIMALS)} ERG to ${feeTo.slice(0, 8)}… (the fee this escrow names),`;
      const b = document.createElement("button");
      b.textContent = "pay and take";
      b.onclick = () =>
        send(
          store,
          (h, inputs) => buildTakeEscrow({ height: h, inputs, buyer: wallet.changeAddress, escrowBox: box }),
          `${pays} for ${sale}, miner fee ${formatUnits(FEE, ERG_DECIMALS)} ERG`,
        )
          .then(reload)
          .catch((e) => log(`take failed: ${err(e)}`));
      actions.append(b, " ");
    }
    if (wallet && seller) {
      const b = document.createElement("button");
      b.textContent = "cancel";
      b.onclick = () =>
        send(
          store,
          (h, inputs) => buildCancelEscrow({ height: h, inputs, seller: wallet.changeAddress, escrowBox: box }),
          `Cancel the escrow: ${sale} back to you`,
        )
          .then(reload)
          .catch((e) => log(`cancel failed: ${err(e)}`));
      actions.append(b);
    }
    tr.append(actions);
    return tr;
  }

  const HEADS = ["Tokens", "Price", "Seller", "Buyer", ""];

  async function loadEscrows() {
    state.start();
    try {
      const all: Row[] = (await store.explorer.byTemplate(ESCROW_TEMPLATE_SHA256)).flatMap((box) => {
        try {
          return [{ box, v: describeEscrow(box) }];
        } catch {
          return [];
        }
      });
      for (const { v } of all) if (!store.tokens.has(v.tokenId)) await store.tokenInfo(v.tokenId);
      const mine = all.filter(({ v }) => store.isMine(v.seller) || store.isMine(v.buyer));
      const others = all.filter((r) => !mine.includes(r));
      $("escrow-mine").replaceChildren(
        !store.wallet ? "connect a wallet to see your escrows" : mine.length ? table(HEADS, mine.map(row)) : "none",
      );
      state.done();
      $("escrow-list").replaceChildren(
        others.length ? table(HEADS, others.map(row)) : "no other open escrows on the contract",
      );
    } catch (e) {
      state.fail(e);
    }
  }

  $<HTMLFormElement>("create-escrow").onsubmit = async (ev) => {
    ev.preventDefault();
    try {
      const buyer = ErgoAddress.fromBase58($<HTMLInputElement>("esc-buyer").value.trim());
      const tokenId = $<HTMLInputElement>("esc-token").value.trim().toLowerCase();
      const t = await store.tokenInfoStrict(tokenId);
      const amount = parseUnits($<HTMLInputElement>("esc-amount").value, t.decimals);
      const price = parseUnits($<HTMLInputElement>("esc-price").value, ERG_DECIMALS);
      const seller = store.wallet!.changeAddress;
      await send(
        store,
        (height, inputs) => buildCreateEscrow({ height, inputs, seller, buyer, tokenId, amount, price }),
        `Offer ${formatUnits(amount, t.decimals)} ${t.name || tokenId.slice(0, 10)} to ${buyer.encode().slice(0, 8)}… for ${formatUnits(price, ERG_DECIMALS)} ERG; you can cancel until they pay, miner fee ${formatUnits(FEE, ERG_DECIMALS)} ERG`,
      );
      reload();
    } catch (e) {
      log(`escrow failed: ${err(e)}`);
    }
  };

  return { show: () => void loadEscrows() };
}
