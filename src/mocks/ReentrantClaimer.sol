// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {BuyoutVault} from "../BuyoutVault.sol";

/// @dev Test helper: a share holder that tries to call claim() again from inside the ETH
///      transfer of its first claim. The vault burns the shares before sending ETH, so the
///      nested call must fail and the holder must be paid exactly once.
contract ReentrantClaimer {
    BuyoutVault public immutable vault;
    uint256 public timesPaid;
    bool public reentryFailed;

    constructor(BuyoutVault vault_) {
        vault = vault_;
    }

    function claim() external {
        vault.claim();
    }

    receive() external payable {
        timesPaid++;
        try vault.claim() {} catch {
            reentryFailed = true;
        }
    }
}
