// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC721} from "@openzeppelin/contracts/token/ERC721/IERC721.sol";
import {IERC721Receiver} from "@openzeppelin/contracts/token/ERC721/IERC721Receiver.sol";
import {Checkpoints} from "@openzeppelin/contracts/utils/structs/Checkpoints.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";

/// @title BuyoutVault
/// @notice Fractional ownership with a collective exit price.
///
///         Like FractionalVault, one vault locks one ERC-721 asset and issues a
///         fixed supply of ERC-20 shares. Unlike the baseline, holders do not have
///         to collect 100% of the shares to exit. Instead every holder may vote on
///         a reserve price (the lowest price, in wei, at which they would sell the
///         WHOLE asset). The vault's reserve price is the share-weighted average of
///         those votes:
///
///             reserve = sum(balance_i * price_i) / sum(balance_i)   over holders who voted
///
///         The reserve only counts once holders of at least QUORUM_BPS of the supply
///         have voted.
///
///         Buyout auction (the exit mechanism):
///           1. Anyone calls startBuyout() with ETH >= the reserve. Voting freezes and an
///              auction of AUCTION_DURATION starts.
///           2. Anyone may outbid by at least MIN_INCREMENT_BPS. The previous bidder's ETH
///              is credited for withdrawal (pull, so a bidder cannot block outbids).
///              A bid in the last EXTENSION_WINDOW extends the auction (anti-sniping).
///           3. After the deadline anyone calls end(): the winner receives the asset.
///           4. Every holder, whenever they like, burns their shares with claim() and
///              receives their pro-rata part of the winning bid.
///
///         The buyer's cost is constant: it does not depend on how many owners there are,
///         and an inactive holder ("holdout") cannot block the exit, because no step
///         needs every holder to act.
///
///         Flash-loan resistance: votes follow the shares (a holder's weight moves
///         with every transfer), and both sums are checkpointed per block. Anything
///         that acts on the reserve reads it at the PREVIOUS block via
///         buyoutReserve(), so shares borrowed and returned inside one transaction
///         or block cannot move the price that is used.
contract BuyoutVault is ERC20, IERC721Receiver {
    using Checkpoints for Checkpoints.Trace208;

    enum State {
        Empty, // deployed, no asset yet
        Active, // asset locked, shares in circulation, holders may vote
        Auction, // buyout running, votes frozen
        Sold // asset delivered to the winner, shares redeemable for ETH
    }

    /// @notice Share of the supply (in basis points) that must have voted for the reserve to count.
    uint256 public constant QUORUM_BPS = 5_000; // 50%
    uint256 private constant BPS = 10_000;

    /// @notice Length of a buyout auction.
    uint256 public constant AUCTION_DURATION = 7 days;
    /// @notice A bid placed this close to the deadline pushes the deadline out to now + EXTENSION_WINDOW.
    uint256 public constant EXTENSION_WINDOW = 15 minutes;
    /// @notice Minimum raise over the current bid, in basis points.
    uint256 public constant MIN_INCREMENT_BPS = 500; // 5%

    State public state;
    IERC721 public asset;
    uint256 public assetId;

    /// @notice Each holder's vote: valuation of the whole asset in wei. 0 = not voting.
    mapping(address => uint256) public reservePriceOf;

    /// @dev Sum over voters of balance * price, checkpointed by block number.
    Checkpoints.Trace208 private _weightedSum;
    /// @dev Sum over voters of balance, checkpointed by block number.
    Checkpoints.Trace208 private _votingShares;

    /// @notice Current highest bidder and bid (wei) during the auction; the winner after it.
    address public bidder;
    uint256 public bid;
    /// @notice Timestamp after which end() may be called.
    uint256 public auctionEnd;
    /// @notice After the sale: ETH still owed to the holders of the remaining shares.
    uint256 public claimPool;
    /// @notice ETH of outbid bidders, waiting for withdrawRefund().
    mapping(address => uint256) public pendingRefunds;

    event Fractionalized(address indexed owner, address indexed asset, uint256 indexed assetId, uint256 shares);
    event ReservePriceSet(address indexed holder, uint256 price);
    event BuyoutStarted(address indexed bidder, uint256 amount, uint256 auctionEnd);
    event Outbid(address indexed bidder, uint256 amount, uint256 auctionEnd);
    event BuyoutEnded(address indexed winner, uint256 price);
    event Claimed(address indexed holder, uint256 shares, uint256 amount);
    event RefundWithdrawn(address indexed bidder, uint256 amount);

    error WrongState(State expected, State actual);
    error ZeroShares();
    error UnsolicitedTransfer();
    error FutureLookup(uint256 blockNumber, uint256 currentBlock);
    error NoQuorum(uint256 votingShares, uint256 requiredShares);
    error BidTooLow(uint256 sent, uint256 minimum);
    error AuctionOver(uint256 auctionEnd);
    error AuctionNotOver(uint256 auctionEnd);
    error NothingToClaim();
    error TransferFailed();

    constructor(string memory name_, string memory symbol_) ERC20(name_, symbol_) {}

    // ------------------------------------------------------------------
    // Fractionalize
    // ------------------------------------------------------------------

    /// @notice Lock `tokenId` of `nft` in the vault and mint `totalShares` to the caller.
    /// @dev The caller must first approve this vault for the token.
    function fractionalize(IERC721 nft, uint256 tokenId, uint256 totalShares) external {
        if (state != State.Empty) revert WrongState(State.Empty, state);
        if (totalShares == 0) revert ZeroShares();

        state = State.Active;
        asset = nft;
        assetId = tokenId;

        nft.safeTransferFrom(msg.sender, address(this), tokenId);
        _mint(msg.sender, totalShares);

        emit Fractionalized(msg.sender, address(nft), tokenId, totalShares);
    }

    // ------------------------------------------------------------------
    // Reserve-price voting
    // ------------------------------------------------------------------

    /// @notice Set (or change) your valuation of the whole asset, in wei. Pass 0 to withdraw your vote.
    /// @dev The vote stays attached to your address: if you later receive more shares, they count
    ///      at this price; if you send shares away, their weight leaves with them.
    function setReservePrice(uint256 price) external {
        if (state != State.Active) revert WrongState(State.Active, state);

        uint256 oldPrice = reservePriceOf[msg.sender];
        uint256 bal = balanceOf(msg.sender);
        reservePriceOf[msg.sender] = price;

        if (bal != 0) {
            (uint256 subShares, uint256 subWeight) = oldPrice == 0 ? (0, 0) : (bal, bal * oldPrice);
            (uint256 addShares, uint256 addWeight) = price == 0 ? (0, 0) : (bal, bal * price);
            _applyDelta(addShares, addWeight, subShares, subWeight);
        }

        emit ReservePriceSet(msg.sender, price);
    }

    /// @notice Current share-weighted reserve price and the number of shares that voted.
    ///         Informational only: it can be moved within the current block.
    function reservePrice() public view returns (uint256 price, uint256 votingShares) {
        votingShares = _votingShares.latest();
        price = votingShares == 0 ? 0 : _weightedSum.latest() / votingShares;
    }

    /// @notice Reserve price and voting shares as they stood at the end of a past block.
    function reservePriceAt(uint256 blockNumber) public view returns (uint256 price, uint256 votingShares) {
        if (blockNumber >= block.number) revert FutureLookup(blockNumber, block.number);
        uint48 key = SafeCast.toUint48(blockNumber);
        votingShares = _votingShares.upperLookupRecent(key);
        price = votingShares == 0 ? 0 : _weightedSum.upperLookupRecent(key) / votingShares;
    }

    /// @notice The reserve price a buyout must meet: the previous block's reserve, if quorum was reached.
    function buyoutReserve() public view returns (uint256 price) {
        uint256 votingShares;
        (price, votingShares) = reservePriceAt(block.number - 1);
        uint256 required = (totalSupply() * QUORUM_BPS) / BPS;
        if (votingShares < required) revert NoQuorum(votingShares, required);
    }

    // ------------------------------------------------------------------
    // Buyout auction
    // ------------------------------------------------------------------

    /// @notice Start a buyout by sending at least buyoutReserve() in ETH.
    function startBuyout() external payable {
        if (state != State.Active) revert WrongState(State.Active, state);
        uint256 reserve = buyoutReserve(); // reverts without quorum
        if (msg.value < reserve) revert BidTooLow(msg.value, reserve);

        state = State.Auction;
        bidder = msg.sender;
        bid = msg.value;
        auctionEnd = block.timestamp + AUCTION_DURATION;

        emit BuyoutStarted(msg.sender, msg.value, auctionEnd);
    }

    /// @notice Smallest bid outbid() currently accepts.
    function minNextBid() public view returns (uint256) {
        return bid + (bid * MIN_INCREMENT_BPS) / BPS;
    }

    /// @notice Place a higher bid. The previous bidder can withdraw their ETH with withdrawRefund().
    function outbid() external payable {
        if (state != State.Auction) revert WrongState(State.Auction, state);
        if (block.timestamp >= auctionEnd) revert AuctionOver(auctionEnd);
        uint256 minimum = minNextBid();
        if (msg.value < minimum) revert BidTooLow(msg.value, minimum);

        pendingRefunds[bidder] += bid;
        bidder = msg.sender;
        bid = msg.value;
        if (auctionEnd - block.timestamp < EXTENSION_WINDOW) {
            auctionEnd = block.timestamp + EXTENSION_WINDOW;
        }

        emit Outbid(msg.sender, msg.value, auctionEnd);
    }

    /// @notice Close the auction after the deadline and deliver the asset to the winner. Anyone may call.
    /// @dev Uses transferFrom, not safeTransferFrom, on purpose: with a safe transfer a winner contract
    ///      that rejects ERC-721 tokens could make end() revert forever and freeze every holder's ETH.
    ///      A winner that cannot handle the token only harms itself.
    function end() external {
        if (state != State.Auction) revert WrongState(State.Auction, state);
        if (block.timestamp < auctionEnd) revert AuctionNotOver(auctionEnd);

        state = State.Sold;
        claimPool = bid;
        asset.transferFrom(address(this), bidder, assetId);

        emit BuyoutEnded(bidder, bid);
    }

    /// @notice After the sale, burn all your shares for your pro-rata part of the winning bid.
    /// @dev Pays claimPool * shares / remaining supply, so rounding dust goes to the last claimer
    ///      and the pool always ends at exactly zero.
    function claim() external {
        if (state != State.Sold) revert WrongState(State.Sold, state);
        uint256 amount = balanceOf(msg.sender);
        if (amount == 0) revert NothingToClaim();

        uint256 payout = (claimPool * amount) / totalSupply();
        claimPool -= payout;
        _burn(msg.sender, amount);

        _sendEth(msg.sender, payout);
        emit Claimed(msg.sender, amount, payout);
    }

    /// @notice Withdraw ETH from bids that were outbid.
    function withdrawRefund() external {
        uint256 amount = pendingRefunds[msg.sender];
        if (amount == 0) revert NothingToClaim();

        pendingRefunds[msg.sender] = 0;
        _sendEth(msg.sender, amount);
        emit RefundWithdrawn(msg.sender, amount);
    }

    // ------------------------------------------------------------------
    // Internals
    // ------------------------------------------------------------------

    /// @dev Every mint, burn and transfer moves the voting weight of the shares involved.
    function _update(address from, address to, uint256 value) internal override {
        super._update(from, to, value);

        uint256 fromPrice = from == address(0) ? 0 : reservePriceOf[from];
        uint256 toPrice = to == address(0) ? 0 : reservePriceOf[to];
        if (fromPrice == 0 && toPrice == 0) return; // no voter involved, nothing to update

        (uint256 subShares, uint256 subWeight) = fromPrice == 0 ? (0, 0) : (value, value * fromPrice);
        (uint256 addShares, uint256 addWeight) = toPrice == 0 ? (0, 0) : (value, value * toPrice);
        _applyDelta(addShares, addWeight, subShares, subWeight);
    }

    /// @dev Writes one checkpoint per sum for the current block (later writes in the same block overwrite).
    function _applyDelta(uint256 addShares, uint256 addWeight, uint256 subShares, uint256 subWeight) private {
        if (addShares == subShares && addWeight == subWeight) return;
        uint48 key = SafeCast.toUint48(block.number);
        // Add before subtracting so the intermediate value cannot underflow.
        _votingShares.push(key, SafeCast.toUint208(_votingShares.latest() + addShares - subShares));
        _weightedSum.push(key, SafeCast.toUint208(_weightedSum.latest() + addWeight - subWeight));
    }

    /// @dev State is always updated before this is called (checks-effects-interactions).
    function _sendEth(address to, uint256 amount) private {
        (bool ok,) = to.call{value: amount}("");
        if (!ok) revert TransferFailed();
    }

    /// @notice ERC-721 receive hook. Only accepts the token that fractionalize() is pulling in.
    function onERC721Received(address operator, address, uint256 tokenId, bytes calldata)
        external
        view
        returns (bytes4)
    {
        if (operator != address(this) || msg.sender != address(asset) || tokenId != assetId) {
            revert UnsolicitedTransfer();
        }
        return IERC721Receiver.onERC721Received.selector;
    }
}
