const { expect } = require("chai");
const { ethers } = require("hardhat");
const {
  loadFixture,
  mine,
  time,
  impersonateAccount,
  setBalance,
} = require("@nomicfoundation/hardhat-toolbox/network-helpers");

const TOTAL_SHARES = ethers.parseUnits("1000", 18);
const shares = (n) => ethers.parseUnits(String(n), 18);
const eth = (n) => ethers.parseEther(String(n));

// buyoutReserve() reads the reserve at the end of the PREVIOUS block. Hardhat runs read-only
// calls in the context of the latest block, so mine one block first: this is the one-block
// delay a real buyout would see.
async function reserveForBuyout(vault) {
  await mine();
  return vault.buyoutReserve();
}

describe("BuyoutVault", function () {
  async function deployFixture() {
    const [issuer, alice, bob, carol] = await ethers.getSigners();

    const assetToken = await (await ethers.getContractFactory("AssetToken")).deploy(issuer.address);
    await assetToken.connect(issuer).mint(alice.address); // asset #0 belongs to Alice

    const vault = await (await ethers.getContractFactory("BuyoutVault")).deploy("Building Shares", "BLDG");
    return { assetToken, vault, issuer, alice, bob, carol };
  }

  async function activeFixture() {
    const f = await deployFixture();
    await f.assetToken.connect(f.alice).approve(await f.vault.getAddress(), 0);
    await f.vault.connect(f.alice).fractionalize(await f.assetToken.getAddress(), 0, TOTAL_SHARES);
    return f;
  }

  // Alice 600 shares, Bob 400 shares, nobody has voted yet.
  async function splitFixture() {
    const f = await activeFixture();
    await f.vault.connect(f.alice).transfer(f.bob.address, shares(400));
    return f;
  }

  describe("fractionalize", function () {
    it("locks the asset and mints all shares to the owner", async function () {
      const { assetToken, vault, alice } = await loadFixture(activeFixture);

      expect(await assetToken.ownerOf(0)).to.equal(await vault.getAddress());
      expect(await vault.balanceOf(alice.address)).to.equal(TOTAL_SHARES);
      expect(await vault.state()).to.equal(1); // Active
    });

    it("rejects zero shares and a second call", async function () {
      const { assetToken, vault, alice } = await loadFixture(deployFixture);
      const nft = await assetToken.getAddress();
      await assetToken.connect(alice).approve(await vault.getAddress(), 0);

      await expect(vault.connect(alice).fractionalize(nft, 0, 0)).to.be.revertedWithCustomError(vault, "ZeroShares");
      await vault.connect(alice).fractionalize(nft, 0, TOTAL_SHARES);
      await expect(vault.connect(alice).fractionalize(nft, 0, TOTAL_SHARES)).to.be.revertedWithCustomError(
        vault,
        "WrongState"
      );
    });

    it("rejects an NFT sent to the vault directly", async function () {
      const { assetToken, vault, issuer, alice } = await loadFixture(activeFixture);
      await assetToken.connect(issuer).mint(alice.address); // asset #1

      await expect(
        assetToken
          .connect(alice)
          ["safeTransferFrom(address,address,uint256)"](alice.address, await vault.getAddress(), 1)
      ).to.be.revertedWithCustomError(vault, "UnsolicitedTransfer");
    });

    it("the receiver hook rejects a call that claims to come from the vault but does not", async function () {
      const { vault, alice } = await loadFixture(activeFixture);
      // Right operator and token id, but the caller is not the asset contract.
      await expect(
        vault.connect(alice).onERC721Received(await vault.getAddress(), alice.address, 0, "0x")
      ).to.be.revertedWithCustomError(vault, "UnsolicitedTransfer");
    });

    it("the receiver hook rejects a different token id from the asset contract", async function () {
      const { assetToken, vault, alice } = await loadFixture(activeFixture);
      const assetAddress = await assetToken.getAddress();
      await impersonateAccount(assetAddress);
      await setBalance(assetAddress, eth(1));
      const asAsset = await ethers.getSigner(assetAddress);

      await expect(
        vault.connect(asAsset).onERC721Received(await vault.getAddress(), alice.address, 1, "0x")
      ).to.be.revertedWithCustomError(vault, "UnsolicitedTransfer");
    });
  });

  describe("reserve-price voting", function () {
    it("cannot vote before the asset is fractionalized", async function () {
      const { vault, alice } = await loadFixture(deployFixture);
      await expect(vault.connect(alice).setReservePrice(eth(10))).to.be.revertedWithCustomError(vault, "WrongState");
    });

    it("a vote from an address with no shares is recorded but adds no weight", async function () {
      const { vault, alice, carol } = await loadFixture(activeFixture);
      await vault.connect(alice).setReservePrice(eth(10));
      await vault.connect(carol).setReservePrice(eth(99)); // Carol holds nothing

      expect(await vault.reservePriceOf(carol.address)).to.equal(eth(99));
      expect(await vault.reservePrice()).to.deep.equal([eth(10), TOTAL_SHARES]);
    });

    it("emits ReservePriceSet and records the vote", async function () {
      const { vault, alice } = await loadFixture(activeFixture);

      await expect(vault.connect(alice).setReservePrice(eth(10)))
        .to.emit(vault, "ReservePriceSet")
        .withArgs(alice.address, eth(10));
      expect(await vault.reservePriceOf(alice.address)).to.equal(eth(10));
    });

    it("a single 100% holder sets the reserve", async function () {
      const { vault, alice } = await loadFixture(activeFixture);
      await vault.connect(alice).setReservePrice(eth(10));

      expect(await vault.reservePrice()).to.deep.equal([eth(10), TOTAL_SHARES]);
      expect(await reserveForBuyout(vault)).to.equal(eth(10));
    });

    it("is the share-weighted average of all votes", async function () {
      const { vault, alice, bob } = await loadFixture(splitFixture);
      await vault.connect(alice).setReservePrice(eth(10)); // 600 shares
      await vault.connect(bob).setReservePrice(eth(20)); // 400 shares

      // (600 * 10 + 400 * 20) / 1000 = 14
      expect(await reserveForBuyout(vault)).to.equal(eth(14));
    });

    it("ignores holders who have not voted, but requires quorum", async function () {
      const { vault, bob } = await loadFixture(splitFixture);
      await vault.connect(bob).setReservePrice(eth(20)); // only 400 / 1000 voted

      expect(await vault.reservePrice()).to.deep.equal([eth(20), shares(400)]);
      await expect(reserveForBuyout(vault))
        .to.be.revertedWithCustomError(vault, "NoQuorum")
        .withArgs(shares(400), shares(500));
    });

    it("reaches quorum at exactly 50% of the supply", async function () {
      const { vault, alice, bob, carol } = await loadFixture(splitFixture);
      await vault.connect(alice).transfer(carol.address, shares(100)); // Alice 500, Bob 400, Carol 100
      await vault.connect(alice).setReservePrice(eth(8));

      expect(await reserveForBuyout(vault)).to.equal(eth(8));
    });

    it("updates when a holder changes or withdraws their vote", async function () {
      const { vault, alice, bob } = await loadFixture(splitFixture);
      await vault.connect(alice).setReservePrice(eth(10));
      await vault.connect(bob).setReservePrice(eth(20));

      await vault.connect(bob).setReservePrice(eth(5)); // (6000 + 2000) / 1000 = 8
      expect(await reserveForBuyout(vault)).to.equal(eth(8));

      await vault.connect(bob).setReservePrice(0); // only Alice's 600 shares left
      expect(await vault.reservePrice()).to.deep.equal([eth(10), shares(600)]);
    });

    it("vote weight moves with transferred shares", async function () {
      const { vault, alice, bob } = await loadFixture(splitFixture);
      await vault.connect(alice).setReservePrice(eth(10));
      await vault.connect(bob).setReservePrice(eth(20));

      await vault.connect(alice).transfer(bob.address, shares(300)); // Alice 300 @10, Bob 700 @20
      // (300 * 10 + 700 * 20) / 1000 = 17
      expect(await reserveForBuyout(vault)).to.equal(eth(17));
    });

    it("shares sent to a non-voter stop counting", async function () {
      const { vault, alice, carol } = await loadFixture(activeFixture);
      await vault.connect(alice).setReservePrice(eth(10));
      await vault.connect(alice).transfer(carol.address, shares(700));

      expect(await vault.reservePrice()).to.deep.equal([eth(10), shares(300)]);
      await expect(reserveForBuyout(vault)).to.be.revertedWithCustomError(vault, "NoQuorum");
    });

    it("a voter who receives shares later counts them at their existing vote", async function () {
      const { vault, alice, bob } = await loadFixture(splitFixture);
      await vault.connect(bob).setReservePrice(eth(20));
      await vault.connect(bob).transfer(alice.address, shares(400)); // Bob has 0, vote kept
      await vault.connect(alice).transfer(bob.address, shares(600)); // Bob 600 @20 again

      expect(await reserveForBuyout(vault)).to.equal(eth(20));
    });
  });

  describe("history and flash-loan resistance", function () {
    it("reservePriceAt returns the value at the end of a past block", async function () {
      const { vault, alice } = await loadFixture(activeFixture);
      await vault.connect(alice).setReservePrice(eth(10));
      const blockA = await ethers.provider.getBlockNumber();
      await mine(5);
      await vault.connect(alice).setReservePrice(eth(30));

      expect(await vault.reservePriceAt(blockA)).to.deep.equal([eth(10), TOTAL_SHARES]);
      expect(await vault.reservePriceAt(blockA - 1)).to.deep.equal([0n, 0n]); // before anyone voted
      expect(await reserveForBuyout(vault)).to.equal(eth(30));
    });

    it("rejects lookups of the current or a future block", async function () {
      const { vault } = await loadFixture(activeFixture);
      const next = (await ethers.provider.getBlockNumber()) + 1;

      await expect(vault.reservePriceAt(next)).to.be.revertedWithCustomError(vault, "FutureLookup");
    });

    it("shares borrowed for one transaction cannot move the reserve a buyout uses", async function () {
      const { vault, alice, bob } = await loadFixture(splitFixture);
      await vault.connect(alice).setReservePrice(eth(10)); // honest reserve: 10 ETH (600 shares)

      // Bob lends his 400 shares to an attacker contract, which votes 1 wei, reads the
      // reserve and hands the shares back in the same transaction.
      const attacker = await (await ethers.getContractFactory("FlashVoter")).deploy();
      await vault.connect(bob).transfer(await attacker.getAddress(), shares(400));
      await attacker.attack(await vault.getAddress(), 1n, bob.address);

      expect(await attacker.observedReserve()).to.equal(eth(10)); // saw the previous block, not its own vote
      expect(await vault.balanceOf(bob.address)).to.equal(shares(400));
      expect(await reserveForBuyout(vault)).to.equal(eth(10)); // and nothing is left behind afterwards
    });
  });

  describe("buyout auction", function () {
    // Alice 600 @10 ETH, Bob 400 @20 ETH  ->  reserve 14 ETH. Carol is an outside buyer.
    async function votedFixture() {
      const f = await splitFixture();
      await f.vault.connect(f.alice).setReservePrice(eth(10));
      await f.vault.connect(f.bob).setReservePrice(eth(20));
      await mine();
      return f;
    }

    async function auctionFixture() {
      const f = await votedFixture();
      await f.vault.connect(f.carol).startBuyout({ value: eth(14) });
      return f;
    }

    async function soldFixture() {
      const f = await auctionFixture();
      await time.increaseTo(await f.vault.auctionEnd());
      await f.vault.end();
      return f;
    }

    describe("startBuyout", function () {
      it("needs quorum", async function () {
        const { vault, bob, carol } = await loadFixture(splitFixture);
        await vault.connect(bob).setReservePrice(eth(20)); // 40% voted
        await mine();

        await expect(vault.connect(carol).startBuyout({ value: eth(100) })).to.be.revertedWithCustomError(
          vault,
          "NoQuorum"
        );
      });

      it("needs at least the reserve", async function () {
        const { vault, carol } = await loadFixture(votedFixture);

        await expect(vault.connect(carol).startBuyout({ value: eth(13) }))
          .to.be.revertedWithCustomError(vault, "BidTooLow")
          .withArgs(eth(13), eth(14));
      });

      it("opens a 7-day auction and freezes voting", async function () {
        const { vault, alice, carol } = await loadFixture(votedFixture);

        const tx = vault.connect(carol).startBuyout({ value: eth(14) });
        await expect(tx).to.emit(vault, "BuyoutStarted");
        const startedAt = await time.latest();

        expect(await vault.state()).to.equal(2); // Auction
        expect(await vault.bidder()).to.equal(carol.address);
        expect(await vault.bid()).to.equal(eth(14));
        expect(await vault.auctionEnd()).to.equal(startedAt + 7 * 24 * 3600);
        await expect(vault.connect(alice).setReservePrice(eth(1))).to.be.revertedWithCustomError(vault, "WrongState");
        await expect(vault.connect(carol).startBuyout({ value: eth(20) })).to.be.revertedWithCustomError(
          vault,
          "WrongState"
        );
      });
    });

    describe("outbid", function () {
      it("requires a 5% raise", async function () {
        const { vault, alice } = await loadFixture(auctionFixture);
        expect(await vault.minNextBid()).to.equal(eth("14.7"));

        await expect(vault.connect(alice).outbid({ value: eth("14.69") }))
          .to.be.revertedWithCustomError(vault, "BidTooLow")
          .withArgs(eth("14.69"), eth("14.7"));
      });

      it("replaces the bidder and credits the old bid for withdrawal", async function () {
        const { vault, alice, carol } = await loadFixture(auctionFixture);

        await expect(vault.connect(alice).outbid({ value: eth(15) })).to.emit(vault, "Outbid");
        expect(await vault.bidder()).to.equal(alice.address);
        expect(await vault.pendingRefunds(carol.address)).to.equal(eth(14));

        await expect(vault.connect(carol).withdrawRefund()).to.changeEtherBalances(
          [vault, carol],
          [-eth(14), eth(14)]
        );
        expect(await vault.pendingRefunds(carol.address)).to.equal(0);
        await expect(vault.connect(carol).withdrawRefund()).to.be.revertedWithCustomError(vault, "NothingToClaim");
      });

      it("extends the deadline when a bid arrives in the last 15 minutes", async function () {
        const { vault, alice } = await loadFixture(auctionFixture);
        const deadline = await vault.auctionEnd();
        await time.increaseTo(deadline - 60n); // one minute left

        await vault.connect(alice).outbid({ value: eth(15) });
        expect(await vault.auctionEnd()).to.equal(BigInt(await time.latest()) + 15n * 60n);
      });

      it("is not possible after the deadline", async function () {
        const { vault, alice } = await loadFixture(auctionFixture);
        await time.increaseTo(await vault.auctionEnd());

        await expect(vault.connect(alice).outbid({ value: eth(20) })).to.be.revertedWithCustomError(
          vault,
          "AuctionOver"
        );
      });

      it("a bidder that rejects ETH cannot block being outbid", async function () {
        const { vault, alice } = await loadFixture(votedFixture);
        const hostile = await (await ethers.getContractFactory("HostileBidder")).deploy();
        await hostile.startBuyout(await vault.getAddress(), { value: eth(14) });

        await vault.connect(alice).outbid({ value: eth(15) }); // succeeds: refund is credited, not pushed
        expect(await vault.bidder()).to.equal(alice.address);
        await expect(hostile.withdrawRefund(await vault.getAddress())).to.be.revertedWithCustomError(
          vault,
          "TransferFailed"
        );
      });
    });

    describe("end", function () {
      it("cannot be called before the deadline", async function () {
        const { vault } = await loadFixture(auctionFixture);
        await expect(vault.end()).to.be.revertedWithCustomError(vault, "AuctionNotOver");
      });

      it("delivers the asset to the winner; anyone may call it", async function () {
        const { assetToken, vault, bob, carol } = await loadFixture(auctionFixture);
        await time.increaseTo(await vault.auctionEnd());

        await expect(vault.connect(bob).end()).to.emit(vault, "BuyoutEnded").withArgs(carol.address, eth(14));
        expect(await assetToken.ownerOf(0)).to.equal(carol.address);
        expect(await vault.state()).to.equal(3); // Sold
        expect(await vault.claimPool()).to.equal(eth(14));
        await expect(vault.end()).to.be.revertedWithCustomError(vault, "WrongState");
      });

      it("a winner that cannot receive ERC-721 cannot block settlement", async function () {
        const { assetToken, vault } = await loadFixture(votedFixture);
        const hostile = await (await ethers.getContractFactory("HostileBidder")).deploy();
        await hostile.startBuyout(await vault.getAddress(), { value: eth(14) });
        await time.increaseTo(await vault.auctionEnd());

        await vault.end();
        expect(await assetToken.ownerOf(0)).to.equal(await hostile.getAddress());
      });
    });

    describe("claim", function () {
      it("pays each holder their pro-rata share of the winning bid", async function () {
        const { vault, alice, bob } = await loadFixture(soldFixture);

        await expect(vault.connect(alice).claim()).to.changeEtherBalances([vault, alice], [-eth("8.4"), eth("8.4")]);
        await expect(vault.connect(bob).claim()).to.changeEtherBalances([vault, bob], [-eth("5.6"), eth("5.6")]);

        expect(await vault.totalSupply()).to.equal(0);
        expect(await vault.claimPool()).to.equal(0);
        expect(await ethers.provider.getBalance(await vault.getAddress())).to.equal(0);
      });

      it("emits Claimed and burns the shares", async function () {
        const { vault, alice } = await loadFixture(soldFixture);

        await expect(vault.connect(alice).claim())
          .to.emit(vault, "Claimed")
          .withArgs(alice.address, shares(600), eth("8.4"));
        expect(await vault.balanceOf(alice.address)).to.equal(0);
        await expect(vault.connect(alice).claim()).to.be.revertedWithCustomError(vault, "NothingToClaim");
      });

      it("is only possible after the sale", async function () {
        const { vault, alice } = await loadFixture(auctionFixture);
        await expect(vault.connect(alice).claim()).to.be.revertedWithCustomError(vault, "WrongState");
      });

      it("shares bought after the sale carry the claim", async function () {
        const { vault, bob, carol } = await loadFixture(soldFixture);
        await vault.connect(bob).transfer(carol.address, shares(400));

        await expect(vault.connect(carol).claim()).to.changeEtherBalance(carol, eth("5.6"));
      });
    });

    describe("edge cases", function () {
      it("accepts exactly the reserve, and records an overpayment as the bid", async function () {
        const { vault, carol } = await loadFixture(votedFixture);
        await vault.connect(carol).startBuyout({ value: eth(15) }); // reserve is 14
        expect(await vault.bid()).to.equal(eth(15));
      });

      it("accepts an outbid of exactly minNextBid()", async function () {
        const { vault, alice } = await loadFixture(auctionFixture);
        await vault.connect(alice).outbid({ value: await vault.minNextBid() });
        expect(await vault.bidder()).to.equal(alice.address);
      });

      it("the current bidder can raise their own bid; the old bid becomes a refund", async function () {
        const { vault, carol } = await loadFixture(auctionFixture);
        await vault.connect(carol).outbid({ value: eth("14.7") });

        expect(await vault.bidder()).to.equal(carol.address);
        expect(await vault.bid()).to.equal(eth("14.7"));
        expect(await vault.pendingRefunds(carol.address)).to.equal(eth(14));
      });

      it("refunds from several beaten bids add up and are paid in one withdrawal", async function () {
        const { vault, alice, bob, carol } = await loadFixture(auctionFixture); // Carol 14
        await vault.connect(alice).outbid({ value: eth("14.7") });
        await vault.connect(carol).outbid({ value: eth(16) });
        await vault.connect(bob).outbid({ value: eth("16.8") });

        expect(await vault.pendingRefunds(carol.address)).to.equal(eth(30));
        await expect(vault.connect(carol).withdrawRefund()).to.changeEtherBalance(carol, eth(30));
      });

      it("a bid with exactly 15 minutes left does not extend the deadline", async function () {
        const { vault, alice } = await loadFixture(auctionFixture);
        const deadline = await vault.auctionEnd();
        await time.setNextBlockTimestamp(deadline - 900n);

        await vault.connect(alice).outbid({ value: eth(15) });
        expect(await vault.auctionEnd()).to.equal(deadline);
      });

      it("a bid with 14:59 left extends the deadline to now + 15 minutes", async function () {
        const { vault, alice } = await loadFixture(auctionFixture);
        const deadline = await vault.auctionEnd();
        await time.setNextBlockTimestamp(deadline - 899n);

        await vault.connect(alice).outbid({ value: eth(15) });
        expect(await vault.auctionEnd()).to.equal(deadline + 1n);
      });

      it("end() works exactly at the deadline but not one second before", async function () {
        const { vault } = await loadFixture(auctionFixture);
        const deadline = await vault.auctionEnd();

        await time.setNextBlockTimestamp(deadline - 1n);
        await expect(vault.end()).to.be.revertedWithCustomError(vault, "AuctionNotOver").withArgs(deadline);

        await time.setNextBlockTimestamp(deadline);
        await expect(vault.end()).to.emit(vault, "BuyoutEnded");
      });

      it("a holder can win the buyout and gets their own share of the price back", async function () {
        const { assetToken, vault, alice } = await loadFixture(votedFixture);
        await vault.connect(alice).startBuyout({ value: eth(14) });
        await time.increaseTo(await vault.auctionEnd());
        await vault.end();

        expect(await assetToken.ownerOf(0)).to.equal(alice.address);
        // Alice owns 60%, so 8.4 of her 14 ETH comes back: her net cost is Bob's 5.6 ETH.
        await expect(vault.connect(alice).claim()).to.changeEtherBalance(alice, eth("8.4"));
      });

      it("rounding dust goes to the last claimer and the vault ends at exactly zero", async function () {
        const { assetToken, vault, alice, bob, carol } = await loadFixture(deployFixture);
        await assetToken.connect(alice).approve(await vault.getAddress(), 0);
        await vault.connect(alice).fractionalize(await assetToken.getAddress(), 0, 1000n); // 1000 raw units
        await vault.connect(alice).transfer(bob.address, 333n);
        await vault.connect(alice).transfer(carol.address, 333n); // Alice keeps 334
        await vault.connect(alice).setReservePrice(10n);
        await vault.connect(bob).setReservePrice(10n);
        await mine();

        await vault.connect(carol).startBuyout({ value: 10n }); // 10 wei cannot split evenly into thirds
        await time.increaseTo(await vault.auctionEnd());
        await vault.end();

        await expect(vault.connect(alice).claim()).to.changeEtherBalance(alice, 3n); // 10 * 334 / 1000
        await expect(vault.connect(bob).claim()).to.changeEtherBalance(bob, 3n); // 7 * 333 / 666
        await expect(vault.connect(carol).claim()).to.changeEtherBalance(carol, 4n); // everything left
        expect(await vault.claimPool()).to.equal(0);
        expect(await ethers.provider.getBalance(await vault.getAddress())).to.equal(0);
      });

      it("a holder that rejects ETH keeps its shares; other holders are unaffected", async function () {
        const { vault, alice, bob } = await loadFixture(soldFixture);
        const hostile = await (await ethers.getContractFactory("HostileBidder")).deploy();
        await vault.connect(alice).transfer(await hostile.getAddress(), shares(100));

        await expect(hostile.claim(await vault.getAddress())).to.be.revertedWithCustomError(vault, "TransferFailed");
        expect(await vault.balanceOf(await hostile.getAddress())).to.equal(shares(100));

        await expect(vault.connect(bob).claim()).to.changeEtherBalance(bob, eth("5.6"));
        await expect(vault.connect(alice).claim()).to.changeEtherBalance(alice, eth(7));
        expect(await vault.claimPool()).to.equal(eth("1.4")); // the hostile holder's part stays reserved
      });

      it("claim() cannot be re-entered: the holder is paid exactly once", async function () {
        const { vault, alice } = await loadFixture(soldFixture);
        const claimer = await (await ethers.getContractFactory("ReentrantClaimer")).deploy(await vault.getAddress());
        await vault.connect(alice).transfer(await claimer.getAddress(), shares(100));

        await expect(claimer.claim()).to.changeEtherBalance(claimer, eth("1.4"));
        expect(await claimer.timesPaid()).to.equal(1);
        expect(await claimer.reentryFailed()).to.equal(true);
        expect(await vault.balanceOf(await claimer.getAddress())).to.equal(0);
      });

      it("shares can move during the auction; claims follow the new balances", async function () {
        const { vault, alice, bob } = await loadFixture(auctionFixture);
        await vault.connect(alice).transfer(bob.address, shares(300)); // Alice 300, Bob 700
        await expect(vault.connect(bob).setReservePrice(eth(1))).to.be.revertedWithCustomError(vault, "WrongState");

        await time.increaseTo(await vault.auctionEnd());
        await vault.end();
        await expect(vault.connect(alice).claim()).to.changeEtherBalance(alice, eth("4.2"));
        await expect(vault.connect(bob).claim()).to.changeEtherBalance(bob, eth("9.8"));
      });

      it("a beaten bidder can still withdraw after the sale", async function () {
        const { vault, alice, carol } = await loadFixture(auctionFixture);
        await vault.connect(alice).outbid({ value: eth(15) });
        await time.increaseTo(await vault.auctionEnd());
        await vault.end();

        await expect(vault.connect(carol).withdrawRefund()).to.changeEtherBalance(carol, eth(14));
      });
    });

    it("a holdout with one share cannot block the exit", async function () {
      const { assetToken, vault, alice, bob, carol, issuer } = await loadFixture(splitFixture);
      const holdout = issuer;
      await vault.connect(alice).transfer(holdout.address, shares(1)); // never votes, never claims
      await vault.connect(alice).setReservePrice(eth(10));
      await vault.connect(bob).setReservePrice(eth(10));
      await mine();

      await vault.connect(carol).startBuyout({ value: eth(10) });
      await time.increaseTo(await vault.auctionEnd());
      await vault.end();
      await vault.connect(alice).claim();
      await vault.connect(bob).claim();

      expect(await assetToken.ownerOf(0)).to.equal(carol.address);
      // The holdout's 1/1000 of the price waits for them in the vault.
      expect(await vault.claimPool()).to.equal(eth("0.01"));
      await expect(vault.connect(holdout).claim()).to.changeEtherBalance(holdout, eth("0.01"));
    });
  });
});
