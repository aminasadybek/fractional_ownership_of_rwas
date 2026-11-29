// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {BuyoutVault} from "../BuyoutVault.sol";

/// @dev Test helper: a bidder/holder contract that rejects plain ETH and does not implement
///      IERC721Receiver. Used to show that it cannot block outbids (refunds are pulled,
///      not pushed), cannot block end() (the asset is sent with transferFrom), and that a
///      holder whose claim fails keeps its shares while everyone else can still claim.
contract HostileBidder {
    function startBuyout(BuyoutVault vault) external payable {
        vault.startBuyout{value: msg.value}();
    }

    function withdrawRefund(BuyoutVault vault) external {
        vault.withdrawRefund();
    }

    function claim(BuyoutVault vault) external {
        vault.claim();
    }

    // No receive()/fallback(): any ETH sent to this contract reverts.
}
