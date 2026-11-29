// Measures gas for the baseline FractionalVault and the BuyoutVault prototype
// on the local Hardhat network.
//
// Outputs (overwritten on every run):
//   data/gas_operations.csv            gas per single operation (both vaults)
//   data/exit_cost_vs_owners.csv       baseline: gas for one buyer to re-collect all
//                                      shares from N owners and redeem the asset
//   data/buyout_exit_cost_vs_owners.csv prototype: gas for the same exit through
//                                      reserve voting + buyout auction + claims
//   data/gas_run_metadata.json         versions, settings and date of the run
//
// Run:  npx hardhat run scripts/measure_gas.js
//
// Everything is deterministic: Hardhat's default accounts come from a fixed
// mnemonic, the extra owner wallets are derived from that same mnemonic,
// share amounts are fixed, and time is moved with evm_increaseTime rather than
// read from the wall clock. No random numbers are used.

const fs = require("fs");
const path = require("path");
const hre = require("hardhat");
const { ethers } = hre;

const TOTAL_SHARES = ethers.parseUnits("1000", 18);
const RESERVE = ethers.parseEther("10"); // every voter's valuation of the whole asset
const AUCTION_SECONDS = 7 * 24 * 3600; // BuyoutVault.AUCTION_DURATION
const OWNER_COUNTS = [1, 2, 5, 10, 20, 50, 100];
const DATA_DIR = path.join(__dirname, "..", "data");

// Hardhat's built-in development mnemonic (public, for local testing only).
const MNEMONIC = "test test test test test test test test test test test junk";

async function gasOf(txPromise) {
  const tx = await txPromise;
  const receipt = await tx.wait();
  return receipt.gasUsed;
}

// Derives `n` deterministic wallets (offset past the 20 default accounts) and funds them.
async function makeOwners(n, funder) {
  const owners = [];
  for (let i = 0; i < n; i++) {
    const w = ethers.HDNodeWallet.fromPhrase(MNEMONIC, undefined, `m/44'/60'/0'/0/${100 + i}`).connect(ethers.provider);
    owners.push(w);
  }
  for (const w of owners) {
    await (await funder.sendTransaction({ to: w.address, value: ethers.parseEther("1") })).wait();
  }
  return owners;
}

async function deployActiveVault(issuer, holder) {
  const assetToken = await (await ethers.getContractFactory("AssetToken")).deploy(issuer.address);
  await (await assetToken.connect(issuer).mint(holder.address)).wait();

  const vault = await (await ethers.getContractFactory("FractionalVault")).deploy("Asset Shares", "SHR");
  await (await assetToken.connect(holder).approve(await vault.getAddress(), 0)).wait();
  await (await vault.connect(holder).fractionalize(await assetToken.getAddress(), 0, TOTAL_SHARES)).wait();
  return { assetToken, vault };
}

async function increaseTime(seconds) {
  await hre.network.provider.send("evm_increaseTime", [seconds]);
  await hre.network.provider.send("evm_mine");
}

async function measureOperations(issuer, alice, bob) {
  const rows = [];

  const assetToken = await (await ethers.getContractFactory("AssetToken")).deploy(issuer.address);
  rows.push(["deploy_asset_token", (await assetToken.deploymentTransaction().wait()).gasUsed]);

  rows.push(["mint_asset", await gasOf(assetToken.connect(issuer).mint(alice.address))]);

  const vault = await (await ethers.getContractFactory("FractionalVault")).deploy("Asset Shares", "SHR");
  rows.push(["deploy_vault", (await vault.deploymentTransaction().wait()).gasUsed]);

  rows.push(["approve_asset", await gasOf(assetToken.connect(alice).approve(await vault.getAddress(), 0))]);
  rows.push([
    "fractionalize",
    await gasOf(vault.connect(alice).fractionalize(await assetToken.getAddress(), 0, TOTAL_SHARES)),
  ]);

  const half = TOTAL_SHARES / 2n;
  rows.push(["transfer_shares_new_holder", await gasOf(vault.connect(alice).transfer(bob.address, half))]);
  rows.push(["transfer_shares_existing_holder", await gasOf(vault.connect(alice).transfer(bob.address, half / 2n))]);

  // Collect everything back to Alice, then redeem.
  await (await vault.connect(bob).transfer(alice.address, await vault.balanceOf(bob.address))).wait();
  rows.push(["redeem", await gasOf(vault.connect(alice).redeem())]);

  return rows;
}

// Single-operation costs for BuyoutVault. Alice and Bob hold 600 / 400 shares
// and both vote; Carol starts the buyout and Dave outbids her.
async function measureBuyoutOperations(issuer, alice, bob, carol, dave) {
  const rows = [];

  const assetToken = await (await ethers.getContractFactory("AssetToken")).deploy(issuer.address);
  await (await assetToken.connect(issuer).mint(alice.address)).wait();

  const vault = await (await ethers.getContractFactory("BuyoutVault")).deploy("Asset Shares", "SHR");
  rows.push(["deploy_buyout_vault", (await vault.deploymentTransaction().wait()).gasUsed]);

  await (await assetToken.connect(alice).approve(await vault.getAddress(), 0)).wait();
  rows.push([
    "buyout_fractionalize",
    await gasOf(vault.connect(alice).fractionalize(await assetToken.getAddress(), 0, TOTAL_SHARES)),
  ]);

  const shares = (n) => ethers.parseUnits(String(n), 18);
  rows.push(["buyout_transfer_no_voters", await gasOf(vault.connect(alice).transfer(bob.address, shares(400)))]);
  rows.push(["set_reserve_price_first_vote", await gasOf(vault.connect(alice).setReservePrice(RESERVE))]);
  rows.push(["set_reserve_price_second_voter", await gasOf(vault.connect(bob).setReservePrice(RESERVE * 2n))]);
  rows.push(["set_reserve_price_change", await gasOf(vault.connect(bob).setReservePrice(RESERVE * 2n + 1n))]);
  rows.push(["buyout_transfer_between_voters", await gasOf(vault.connect(alice).transfer(bob.address, shares(1)))]);

  // buyoutReserve() reads the previous block; mine one so it includes the last vote.
  await hre.network.provider.send("evm_mine");
  const reserve = await vault.buyoutReserve();
  rows.push(["start_buyout", await gasOf(vault.connect(carol).startBuyout({ value: reserve }))]);
  rows.push(["outbid", await gasOf(vault.connect(dave).outbid({ value: await vault.minNextBid() }))]);

  await increaseTime(AUCTION_SECONDS);
  rows.push(["end_buyout", await gasOf(vault.connect(carol).end())]);
  rows.push(["claim_first_holder", await gasOf(vault.connect(alice).claim())]);
  rows.push(["claim_last_holder", await gasOf(vault.connect(bob).claim())]);
  rows.push(["withdraw_refund", await gasOf(vault.connect(carol).withdrawRefund())]);

  return rows;
}

// Exit cost: shares are split equally across N owners; a single buyer must
// receive a transfer from each of them and then call redeem().
async function measureExitCost(issuer, buyer, funder) {
  const rows = [];
  for (const n of OWNER_COUNTS) {
    const owners = await makeOwners(n, funder);
    const { vault } = await deployActiveVault(issuer, owners[0]);

    // Distribute shares equally (owner 0 keeps the remainder).
    const each = TOTAL_SHARES / BigInt(n);
    for (let i = 1; i < n; i++) {
      await (await vault.connect(owners[0]).transfer(owners[i].address, each)).wait();
    }

    // Every owner sends their shares to the buyer.
    let transferGas = 0n;
    for (const o of owners) {
      transferGas += await gasOf(vault.connect(o).transfer(buyer.address, await vault.balanceOf(o.address)));
    }
    const redeemGas = await gasOf(vault.connect(buyer).redeem());

    rows.push([n, transferGas, redeemGas, transferGas + redeemGas]);
    console.log(`owners=${n}  transfers=${transferGas}  redeem=${redeemGas}  total=${transferGas + redeemGas}`);
  }
  return rows;
}

// Exit through BuyoutVault with N owners, in two share distributions:
//   equal     - shares split equally (same split as measureExitCost)
//   sponsor50 - owners[0] keeps 50% (e.g. the issuer), the rest split equally
// Owners vote (owners[0] first) only until the 50% quorum is reached; then one
// buyer starts the buyout at the reserve, waits out the auction and calls end();
// finally every owner claims. Columns separate what must happen BEFORE the buyer
// holds the asset (critical path) from what owners do afterwards at their leisure.
async function measureBuyoutExit(issuer, buyer, funder) {
  const rows = [];
  for (const scenario of ["equal", "sponsor50"]) {
    for (const n of OWNER_COUNTS) {
      const owners = await makeOwners(n, funder);

      const assetToken = await (await ethers.getContractFactory("AssetToken")).deploy(issuer.address);
      await (await assetToken.connect(issuer).mint(owners[0].address)).wait();
      const vault = await (await ethers.getContractFactory("BuyoutVault")).deploy("Asset Shares", "SHR");
      await (await assetToken.connect(owners[0]).approve(await vault.getAddress(), 0)).wait();
      await (await vault.connect(owners[0]).fractionalize(await assetToken.getAddress(), 0, TOTAL_SHARES)).wait();

      // Distribute (owner 0 keeps the remainder, as in the baseline).
      const othersTotal = scenario === "equal" || n === 1 ? TOTAL_SHARES : TOTAL_SHARES / 2n;
      const othersCount = scenario === "equal" ? n : n - 1;
      const each = othersCount === 0 ? 0n : othersTotal / BigInt(othersCount);
      for (let i = 1; i < n; i++) {
        await (await vault.connect(owners[0]).transfer(owners[i].address, each)).wait();
      }

      // Vote until quorum.
      const quorum = (TOTAL_SHARES * 5000n) / 10000n;
      let voteGas = 0n;
      let voters = 0;
      for (const o of owners) {
        const [, voting] = await vault.reservePrice();
        if (voting >= quorum) break;
        voteGas += await gasOf(vault.connect(o).setReservePrice(RESERVE));
        voters++;
      }

      // Buyer: start at the reserve, wait out the auction, take the asset.
      await hre.network.provider.send("evm_mine"); // so buyoutReserve() sees the last vote
      const startGas = await gasOf(vault.connect(buyer).startBuyout({ value: await vault.buyoutReserve() }));
      await increaseTime(AUCTION_SECONDS);
      const endGas = await gasOf(vault.connect(buyer).end());

      // Afterwards each owner claims their ETH.
      let claimGas = 0n;
      for (const o of owners) {
        claimGas += await gasOf(vault.connect(o).claim());
      }

      const buyerGas = startGas + endGas;
      const criticalPath = voteGas + buyerGas;
      rows.push([scenario, n, voters, voteGas, startGas, endGas, buyerGas, criticalPath, claimGas, criticalPath + claimGas]);
      console.log(
        `${scenario.padEnd(9)} owners=${n}  voters=${voters}  votes=${voteGas}  buyer=${buyerGas}  critical=${criticalPath}  claims=${claimGas}`
      );
    }
  }
  return rows;
}

function writeCsv(file, header, rows) {
  const lines = [header.join(","), ...rows.map((r) => r.map(String).join(","))];
  fs.writeFileSync(path.join(DATA_DIR, file), lines.join("\n") + "\n");
}

async function main() {
  if (hre.network.name !== "hardhat") {
    throw new Error("Run on the local hardhat network so results are reproducible.");
  }
  fs.mkdirSync(DATA_DIR, { recursive: true });

  const [issuer, alice, bob, buyer, funder, carol, dave] = await ethers.getSigners();

  const ops = await measureOperations(issuer, alice, bob);
  ops.push(...(await measureBuyoutOperations(issuer, alice, bob, carol, dave)));
  writeCsv("gas_operations.csv", ["operation", "gas_used"], ops);
  console.table(ops.map(([operation, gas]) => ({ operation, gas: gas.toString() })));

  const exit = await measureExitCost(issuer, buyer, funder);
  writeCsv("exit_cost_vs_owners.csv", ["owners", "transfer_gas_total", "redeem_gas", "total_gas"], exit);

  const buyout = await measureBuyoutExit(issuer, buyer, funder);
  writeCsv(
    "buyout_exit_cost_vs_owners.csv",
    [
      "scenario",
      "owners",
      "voters_needed",
      "vote_gas_total",
      "start_gas",
      "end_gas",
      "buyer_gas",
      "critical_path_gas",
      "claim_gas_total",
      "total_gas",
    ],
    buyout
  );

  const solc = hre.config.solidity.compilers[0];
  const metadata = {
    date_utc: new Date().toISOString(),
    network: hre.network.name,
    hardhat_version: require("hardhat/package.json").version,
    openzeppelin_version: require("@openzeppelin/contracts/package.json").version,
    solc_version: solc.version,
    optimizer: solc.settings.optimizer,
    evm_version: solc.settings.evmVersion,
    node_version: process.version,
    total_shares: TOTAL_SHARES.toString(),
    owner_counts: OWNER_COUNTS,
    buyout_reserve_wei: RESERVE.toString(),
    buyout_scenarios: ["equal", "sponsor50"],
  };
  fs.writeFileSync(path.join(DATA_DIR, "gas_run_metadata.json"), JSON.stringify(metadata, null, 2) + "\n");
  console.log(
    "Wrote data/gas_operations.csv, data/exit_cost_vs_owners.csv, data/buyout_exit_cost_vs_owners.csv, data/gas_run_metadata.json"
  );
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
