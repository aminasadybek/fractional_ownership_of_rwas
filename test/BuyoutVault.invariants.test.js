// Invariant tests for BuyoutVault.
//
// Hardhat has no built-in fuzzer, so this file drives the vault with long sequences of
// random actions from a SEEDED generator (mulberry32) and checks a set of invariants after
// every single step. The seeds are fixed, so every run performs exactly the same actions:
// a failure is always reproducible with the seed shown in the test name.
//
// Invariants checked after every step:
//   I1  the actors' balances add up to totalSupply()
//   I2  the vault's ETH equals what it owes: bid (during the auction) or claimPool (after
//       the sale), plus all pending refunds
//   I3  the NFT is held by the vault while Active / Auction, and by bidder() once Sold
//   I4  reservePrice() equals the share-weighted average recomputed from scratch in JS
//   I5  votingShares never exceeds totalSupply()
//   I6  claimPool never increases after the sale
// And at the end of each run, after everyone has claimed and withdrawn: no shares, no
// claimPool and no ETH are left in the vault.

const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, mine, time } = require("@nomicfoundation/hardhat-toolbox/network-helpers");

const SEEDS = [1, 2, 3, 4, 5, 6, 7, 8];
const STEPS = 100;
const eth = (n) => ethers.parseEther(String(n));
const State = { Empty: 0n, Active: 1n, Auction: 2n, Sold: 3n };

// Small, well-known deterministic PRNG. Returns floats in [0, 1).
function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Sends a transaction and reports whether it succeeded. Reverts are expected and ignored:
// the random actions often try things the vault must refuse.
async function attempt(txPromiseFn) {
  try {
    await (await txPromiseFn()).wait();
    return true;
  } catch {
    return false;
  }
}

describe("BuyoutVault invariants", function () {
  async function baseFixture() {
    const signers = await ethers.getSigners();
    const issuer = signers[0];
    const actors = signers.slice(1, 6);

    const assetToken = await (await ethers.getContractFactory("AssetToken")).deploy(issuer.address);
    await assetToken.connect(issuer).mint(actors[0].address);
    const vault = await (await ethers.getContractFactory("BuyoutVault")).deploy("Shares", "SHR");
    await assetToken.connect(actors[0]).approve(await vault.getAddress(), 0);
    await vault.connect(actors[0]).fractionalize(await assetToken.getAddress(), 0, eth(1000));

    // Uneven starting split: 400 / 250 / 200 / 100 / 50.
    const split = [250, 200, 100, 50];
    for (let i = 0; i < split.length; i++) {
      await vault.connect(actors[0]).transfer(actors[i + 1].address, eth(split[i]));
    }
    return { assetToken, vault, actors };
  }

  for (const seed of SEEDS) {
    it(`keeps every invariant over ${STEPS} random steps (seed ${seed})`, async function () {
      const { assetToken, vault, actors } = await loadFixture(baseFixture);
      const rand = mulberry32(seed);
      const pick = (arr) => arr[Math.floor(rand() * arr.length)];
      const votes = new Map(actors.map((a) => [a.address, 0n])); // JS model of every vote
      let lastClaimPool = null;
      const vaultAddress = await vault.getAddress();

      async function checkInvariants(step) {
        const where = `seed ${seed}, step ${step}`;
        const state = await vault.state();
        const supply = await vault.totalSupply();

        // I1
        let sum = 0n;
        const balances = new Map();
        for (const a of actors) {
          const b = await vault.balanceOf(a.address);
          balances.set(a.address, b);
          sum += b;
        }
        expect(sum, `I1 ${where}`).to.equal(supply);

        // I2
        let refunds = 0n;
        for (const a of actors) refunds += await vault.pendingRefunds(a.address);
        let owed = refunds;
        if (state === State.Auction) owed += await vault.bid();
        if (state === State.Sold) owed += await vault.claimPool();
        expect(await ethers.provider.getBalance(vaultAddress), `I2 ${where}`).to.equal(owed);

        // I3
        const nftOwner = await assetToken.ownerOf(0);
        if (state === State.Sold) expect(nftOwner, `I3 ${where}`).to.equal(await vault.bidder());
        else expect(nftOwner, `I3 ${where}`).to.equal(vaultAddress);

        // I4 and I5
        let weighted = 0n;
        let voting = 0n;
        for (const a of actors) {
          const v = votes.get(a.address);
          expect(await vault.reservePriceOf(a.address), `vote model ${where}`).to.equal(v);
          if (v > 0n) {
            weighted += balances.get(a.address) * v;
            voting += balances.get(a.address);
          }
        }
        const [price, votingShares] = await vault.reservePrice();
        expect(votingShares, `I4 shares ${where}`).to.equal(voting);
        expect(price, `I4 price ${where}`).to.equal(voting === 0n ? 0n : weighted / voting);
        expect(votingShares <= supply, `I5 ${where}`).to.equal(true);

        // I6
        if (state === State.Sold) {
          const pool = await vault.claimPool();
          if (lastClaimPool !== null) expect(pool <= lastClaimPool, `I6 ${where}`).to.equal(true);
          lastClaimPool = pool;
        }
      }

      const actions = {
        async transfer() {
          const from = pick(actors);
          const to = pick(actors);
          const bal = await vault.balanceOf(from.address);
          const amount = (bal * BigInt(Math.floor(rand() * 1001))) / 1000n;
          await attempt(() => vault.connect(from).transfer(to.address, amount));
        },
        async vote() {
          const who = pick(actors);
          const price = rand() < 0.15 ? 0n : eth(1 + Math.floor(rand() * 20)); // 0 = withdraw
          if (await attempt(() => vault.connect(who).setReservePrice(price))) votes.set(who.address, price);
        },
        async mine() {
          await mine();
        },
        async startBuyout() {
          let reserve;
          try {
            reserve = await vault.buyoutReserve();
          } catch {
            reserve = eth(10); // no quorum: this attempt will revert, which is fine
          }
          const offsets = [-eth(1), 0n, eth(1), eth(3)];
          let value = reserve + pick(offsets);
          if (value < 0n) value = 0n;
          await attempt(() => vault.connect(pick(actors)).startBuyout({ value }));
        },
        async outbid() {
          const min = await vault.minNextBid();
          const value = min + pick([-1n, 0n, eth("0.5"), eth(2)]);
          await attempt(() => vault.connect(pick(actors)).outbid({ value: value < 0n ? 0n : value }));
        },
        async wait() {
          await time.increase(pick([60, 600, 3600, 86400, 3 * 86400, 8 * 86400]));
        },
        async end() {
          await attempt(() => vault.connect(pick(actors)).end());
        },
        async claim() {
          await attempt(() => vault.connect(pick(actors)).claim());
        },
        async withdrawRefund() {
          await attempt(() => vault.connect(pick(actors)).withdrawRefund());
        },
      };
      // Weighted so runs regularly get through voting, the auction and the claims.
      const names = [
        ...Array(3).fill("transfer"),
        ...Array(3).fill("vote"),
        ...Array(2).fill("mine"),
        ...Array(2).fill("startBuyout"),
        ...Array(2).fill("outbid"),
        "wait",
        "end",
        ...Array(2).fill("claim"),
        "withdrawRefund",
      ];

      await checkInvariants(0);
      for (let step = 1; step <= STEPS; step++) {
        await actions[pick(names)]();
        await checkInvariants(step);
      }

      // Drive every run to the end so the settlement path is always exercised.
      if ((await vault.state()) === State.Active) {
        for (const a of actors) {
          await vault.connect(a).setReservePrice(eth(5));
          votes.set(a.address, eth(5));
        }
        await mine();
        await vault.connect(actors[0]).startBuyout({ value: await vault.buyoutReserve() });
      }
      if ((await vault.state()) === State.Auction) {
        await time.increaseTo(await vault.auctionEnd());
        await vault.end();
      }
      await checkInvariants("settle");

      for (const a of actors) {
        if ((await vault.balanceOf(a.address)) > 0n) await vault.connect(a).claim();
        if ((await vault.pendingRefunds(a.address)) > 0n) await vault.connect(a).withdrawRefund();
      }
      await checkInvariants("final");

      expect(await vault.totalSupply()).to.equal(0);
      expect(await vault.claimPool()).to.equal(0);
      expect(await ethers.provider.getBalance(vaultAddress)).to.equal(0);
    });
  }
});
