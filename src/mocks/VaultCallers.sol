// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC721Receiver} from "@openzeppelin/contracts/token/ERC721/IERC721Receiver.sol";
import {FractionalVault} from "../FractionalVault.sol";

/// @dev Test helper: a contract share holder that does NOT implement IERC721Receiver.
///      Redeeming to it must fail, otherwise the asset would be locked inside it forever.
contract NonReceiverHolder {
    function redeem(FractionalVault vault) external {
        vault.redeem();
    }
}

/// @dev Test helper: a contract share holder that can receive ERC-721 tokens.
contract ReceiverHolder is IERC721Receiver {
    function redeem(FractionalVault vault) external {
        vault.redeem();
    }

    function onERC721Received(address, address, uint256, bytes calldata) external pure returns (bytes4) {
        return IERC721Receiver.onERC721Received.selector;
    }
}
