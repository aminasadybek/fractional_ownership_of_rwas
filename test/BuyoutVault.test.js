const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, mine } = require("@nomicfoundation/hardhat-toolbox/network-helpers");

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
  });

  describe("reserve-price voting", function () {
    it("cannot vote before the asset is fractionalized", async function () {
      const { vault, alice } = await loadFixture(deployFixture);
      await expect(vault.connect(alice).setReservePrice(eth(10))).to.be.revertedWithCustomError(vault, "WrongState");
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
});
