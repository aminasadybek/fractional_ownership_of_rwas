// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {BuyoutVault} from "../BuyoutVault.sol";

/// @dev Test helper: holds borrowed shares, votes an extreme price, reads the reserve a buyout
///      would use, and returns the shares, all in one transaction. The reserve it observes must
///      be unaffected by its own vote.
contract FlashVoter {
    uint256 public observedReserve;

    function attack(BuyoutVault vault, uint256 price, address lender) external {
        vault.setReservePrice(price);
        observedReserve = vault.buyoutReserve();
        vault.transfer(lender, vault.balanceOf(address(this)));
    }
}
