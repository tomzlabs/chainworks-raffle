// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {VaultBaseV2} from "./flap/VaultBaseV2.sol";
import {VaultFactoryBaseV2} from "./flap/VaultFactoryBaseV2.sol";
import {
    VaultUISchema,
    VaultMethodSchema,
    VaultDataSchema,
    FieldDescriptor,
    ApproveAction
} from "./flap/IVaultSchemasV1.sol";

interface IERC721Min {
    function ownerOf(uint256 tokenId) external view returns (address);
    function transferFrom(address from, address to, uint256 tokenId) external;
}

/// @dev Chainlink VRF v2.5 direct-funding wrapper, native (BNB) payment.
interface IVRFV2PlusWrapper {
    function calculateRequestPriceNative(uint32 callbackGasLimit, uint32 numWords) external view returns (uint256);
    function requestRandomWordsInNative(
        uint32 callbackGasLimit,
        uint16 requestConfirmations,
        uint32 numWords,
        bytes calldata extraArgs
    ) external payable returns (uint256 requestId);
}

/// @title RaffleVault
/// @notice Flap tax vault. Trading tax (BNB) buys NFTs of one fixed collection
///         through Seaport; every NFT bought is raffled to a holder of the tax
///         token, with odds proportional to the tokens held.
///
///         A round works like this:
///           1. The operator commits a snapshot of holder balances taken at a
///              recent past block, as a Merkle root over (holder, start, weight)
///              ranges that tile [0, totalWeight).
///           2. After a public review period anyone can request randomness.
///           3. Chainlink VRF picks a ticket in [0, totalWeight).
///           4. Anyone submits the Merkle proof for the range holding that
///              ticket and the NFT goes to that holder.
///         The snapshot is fixed before the random number exists, and weight
///         follows balance, so splitting tokens across wallets or moving them
///         after the fact changes nothing.
///
///         Trust: the operator picks listings to buy (within a price cap it
///         sets) and publishes the snapshot. The contract cannot check a
///         snapshot against chain history; it is public so anyone can.
///         One tenth of everything the vault receives belongs to the developer
///         address and can be paid out to it at any time; the other nine tenths
///         can only buy NFTs and pay randomness fees. Nobody, operator and
///         guardian included, can send an NFT anywhere except to a round's winner.
///
///         Every purchase and every round (snapshot, ticket, winner, outcome)
///         is kept in contract storage and can be read back with
///         recentPurchases() and recentRounds().
contract RaffleVault is VaultBaseV2 {
    uint32 public constant CALLBACK_GAS_LIMIT = 120_000;
    uint16 public constant REQUEST_CONFIRMATIONS = 3;
    uint256 public constant REVIEW_SECONDS = 30 minutes; // snapshot is public this long before the draw
    uint256 public constant STALE_REQUEST_SECONDS = 1 hours; // unanswered randomness can be re-requested
    uint256 public constant CLAIM_SECONDS = 3 days; // unclaimed round expires, prize returns to the queue
    uint256 public constant MAX_SNAPSHOT_AGE_BLOCKS = 28_800;
    uint256 public constant WRAPPER_CHANGE_DELAY = 7 days;
    uint256 public constant DEVELOPER_SHARE_BPS = 1000; // 10% of everything the vault receives

    // Seaport entry points that deliver the bought item to the caller.
    bytes4 private constant FULFILL_BASIC_ORDER = 0xfb0f3ee1;
    bytes4 private constant FULFILL_BASIC_ORDER_EFFICIENT = 0x00000000;
    bytes4 private constant FULFILL_ORDER = 0xb3a34c4c;
    bytes4 private constant FULFILL_ADVANCED_ORDER = 0xe7acab24;

    enum Stage {
        Idle, // no round in progress
        Review, // snapshot committed, waiting out the review period
        Randomness, // VRF requested
        Claim, // ticket drawn, waiting for the winner's proof
        Won, // closed: prize delivered to `winner`
        Voided, // closed: snapshot withdrawn during review
        Expired // closed: nobody claimed in time
    }

    struct Round {
        Stage stage;
        uint48 snapshotBlock;
        uint48 committedAt;
        uint48 requestedAt;
        uint48 drawnAt;
        uint48 closedAt;
        address winner;
        bytes32 root;
        uint256 totalWeight;
        uint256 tokenId;
        uint256 requestId;
        uint256 winningTicket;
    }

    struct Purchase {
        uint256 tokenId;
        uint256 paidWei;
        uint64 timestamp;
    }

    address public immutable taxToken;
    address public immutable nft;
    address public immutable seaport;
    address public immutable guardian;
    uint256 public immutable minHolding; // smallest balance a snapshot may include

    address public operator;
    address public developer; // receives DEVELOPER_SHARE_BPS of the vault's income
    address public vrfWrapper;
    address public pendingVrfWrapper;
    uint256 public vrfWrapperChangeAt;
    uint256 public maxPriceWei; // most the vault pays for one NFT
    uint256 public maxDrawFeeWei; // most the vault pays for one randomness request
    uint256 public totalSpentWei;
    uint256 public totalReceivedWei; // income counted so far (tax and donations, not marketplace refunds)
    uint256 public developerPaidWei;
    uint256 public wonCount;

    Round[] private _rounds; // every round ever opened; the last one may still be running
    Purchase[] private _purchases;
    uint256[] private _prizes;
    mapping(uint256 => bool) public isPrize;
    uint256 private _developerOwed;
    uint256 private _accounted; // balance as of the last time income was counted
    uint256 private _lock = 1;

    event Bought(uint256 indexed tokenId, uint256 paidWei);
    event PrizeAdded(uint256 indexed tokenId);
    event SnapshotCommitted(
        uint256 indexed round, uint256 indexed tokenId, uint64 snapshotBlock, bytes32 root, uint256 totalWeight, string dataURI
    );
    event SnapshotVoided(uint256 indexed round);
    event DrawRequested(uint256 indexed round, uint256 requestId, uint256 feeWei);
    event TicketDrawn(uint256 indexed round, uint256 winningTicket);
    event Won(uint256 indexed round, address indexed winner, uint256 indexed tokenId);
    event RoundExpired(uint256 indexed round);
    event OperatorChanged(address indexed operator);
    event DeveloperChanged(address indexed developer);
    event DeveloperPaid(address indexed developer, uint256 amountWei);
    event MaxPriceChanged(uint256 maxPriceWei);
    event MaxDrawFeeChanged(uint256 maxDrawFeeWei);
    event VrfWrapperProposed(address indexed wrapper, uint256 effectiveAt);
    event VrfWrapperChanged(address indexed wrapper);

    error NotAuthorized();
    error Reentrancy();
    error WrongStage();
    error PriceTooHigh();
    error BadSeaportCall();
    error AlreadyOwned();
    error NotDelivered();
    error ReserveNeeded();
    error NotInVault();
    error AlreadyPrize();
    error NoPrize();
    error BadSnapshot();
    error TooEarly();
    error FeeTooHigh();
    error FeeUnavailable();
    error BadProof();
    error NotWinner();
    error ZeroAddress();
    error NothingOwed();
    error PaymentFailed();

    modifier nonReentrant() {
        if (_lock != 1) revert Reentrancy();
        _lock = 2;
        _;
        _lock = 1;
    }

    /// @dev The guardian always passes and cannot be removed (Flap mandate).
    modifier onlyOperatorOrGuardian() {
        if (msg.sender != operator && msg.sender != guardian) revert NotAuthorized();
        _;
    }

    constructor(
        address taxToken_,
        address nft_,
        address seaport_,
        address vrfWrapper_,
        address operator_,
        address developer_,
        uint256 minHolding_,
        uint256 maxPriceWei_,
        uint256 maxDrawFeeWei_
    ) {
        if (
            taxToken_ == address(0) || nft_ == address(0) || seaport_ == address(0) || vrfWrapper_ == address(0)
                || operator_ == address(0) || developer_ == address(0)
        ) revert ZeroAddress();
        taxToken = taxToken_;
        nft = nft_;
        seaport = seaport_;
        vrfWrapper = vrfWrapper_;
        guardian = _getGuardian();
        operator = operator_;
        developer = developer_;
        minHolding = minHolding_;
        maxPriceWei = maxPriceWei_;
        maxDrawFeeWei = maxDrawFeeWei_;
    }

    /// @notice Tax revenue, Seaport refunds and donations all land here. Kept empty so that any
    ///         sender can pay in; the developer's tenth is worked out the next time the vault acts.
    receive() external payable {}

    // ------------------------------------------------------ developer share

    /// @notice Send the developer address everything it is owed so far. Anyone can call.
    function payDeveloper() external nonReentrant returns (uint256 amountWei) {
        _sync();
        amountWei = _developerOwed;
        if (amountWei == 0) revert NothingOwed();
        _developerOwed = 0;
        developerPaidWei += amountWei;
        address to = developer;
        (bool ok,) = to.call{value: amountWei}("");
        if (!ok) revert PaymentFailed();
        _accounted = address(this).balance;
        emit DeveloperPaid(to, amountWei);
    }

    /// @notice Change where the developer share is paid. Only the developer itself (or the guardian).
    function setDeveloper(address developer_) external {
        if (msg.sender != developer && msg.sender != guardian) revert NotAuthorized();
        if (developer_ == address(0)) revert ZeroAddress();
        developer = developer_;
        emit DeveloperChanged(developer_);
    }

    // -------------------------------------------------------------- buyback

    /// @notice Buy one NFT of the collection through Seaport with vault BNB.
    /// @param tokenId the token the order sells
    /// @param priceWei BNB to send with the call (the order's total cost)
    /// @param seaportCall ABI-encoded Seaport fulfil call, as returned by the
    ///        marketplace's fulfilment API with this vault as fulfiller
    /// @dev Restricted because the cheapest listing is only known off-chain.
    ///      The call can only pay up to `maxPriceWei`, must leave enough BNB
    ///      for a draw, and must end with the vault owning `tokenId`.
    function buy(uint256 tokenId, uint256 priceWei, bytes calldata seaportCall)
        external
        onlyOperatorOrGuardian
        nonReentrant
    {
        if (priceWei > maxPriceWei) revert PriceTooHigh();
        _sync();
        uint256 balanceBefore = address(this).balance;
        // the developer's share is not spendable, and one draw fee always stays behind
        if (balanceBefore - _developerOwed < priceWei + maxDrawFeeWei) revert ReserveNeeded();
        if (seaportCall.length < 4) revert BadSeaportCall();
        bytes4 selector = bytes4(seaportCall[:4]);
        if (
            selector != FULFILL_BASIC_ORDER && selector != FULFILL_BASIC_ORDER_EFFICIENT && selector != FULFILL_ORDER
                && selector != FULFILL_ADVANCED_ORDER
        ) revert BadSeaportCall();
        if (IERC721Min(nft).ownerOf(tokenId) == address(this)) revert AlreadyOwned();

        (bool ok, bytes memory reason) = seaport.call{value: priceWei}(seaportCall);
        if (!ok) {
            assembly {
                revert(add(reason, 32), mload(reason))
            }
        }
        if (IERC721Min(nft).ownerOf(tokenId) != address(this)) revert NotDelivered();

        uint256 balanceAfter = address(this).balance;
        uint256 paid = balanceBefore > balanceAfter ? balanceBefore - balanceAfter : 0; // net of any refund
        _accounted = balanceAfter; // a refund is not income
        totalSpentWei += paid;
        _purchases.push(Purchase(tokenId, paid, uint64(block.timestamp)));
        _addPrize(tokenId);
        emit Bought(tokenId, paid);
    }

    /// @notice Turn an NFT of the collection that was sent to the vault into a prize.
    function addPrize(uint256 tokenId) external {
        if (IERC721Min(nft).ownerOf(tokenId) != address(this)) revert NotInVault();
        if (isPrize[tokenId]) revert AlreadyPrize();
        _addPrize(tokenId);
    }

    // ---------------------------------------------------------------- round

    /// @notice Open a round for the next prize by committing a balance snapshot.
    /// @param snapshotBlock a past block, at most MAX_SNAPSHOT_AGE_BLOCKS old
    /// @param root Merkle root over leaves keccak256(keccak256(abi.encode(holder, start, weight))),
    ///        pairs hashed in sorted order; the ranges [start, start + weight) tile [0, totalWeight)
    /// @param totalWeight sum of all included balances
    /// @param dataURI where the full snapshot can be downloaded and re-derived
    function commitSnapshot(uint64 snapshotBlock, bytes32 root, uint256 totalWeight, string calldata dataURI)
        external
        onlyOperatorOrGuardian
    {
        if (_stage() != Stage.Idle) revert WrongStage();
        uint256 count = _prizes.length;
        if (count == 0) revert NoPrize();
        if (
            root == bytes32(0) || totalWeight == 0 || snapshotBlock >= block.number
                || snapshotBlock + MAX_SNAPSHOT_AGE_BLOCKS < block.number
        ) revert BadSnapshot();

        uint256 tokenId = _prizes[count - 1];
        _prizes.pop(); // the prize is in play; isPrize stays true
        Round storage r = _rounds.push();
        r.stage = Stage.Review;
        r.snapshotBlock = uint48(snapshotBlock);
        r.committedAt = uint48(block.timestamp);
        r.root = root;
        r.totalWeight = totalWeight;
        r.tokenId = tokenId;
        emit SnapshotCommitted(_rounds.length, tokenId, snapshotBlock, root, totalWeight, dataURI);
    }

    /// @notice Withdraw a snapshot found to be wrong. Only possible before randomness is requested,
    ///         so a drawn result can never be thrown away this way.
    function voidSnapshot() external onlyOperatorOrGuardian {
        if (_stage() != Stage.Review) revert WrongStage();
        emit SnapshotVoided(_close(Stage.Voided));
    }

    /// @notice Request the random ticket. Anyone can call once the review period is over,
    ///         or again if an earlier request has gone unanswered for an hour.
    function draw() external nonReentrant returns (uint256 requestId) {
        uint256 number = _rounds.length;
        if (number == 0) revert WrongStage();
        Round storage r = _rounds[number - 1];
        if (r.stage == Stage.Review) {
            if (block.timestamp < uint256(r.committedAt) + REVIEW_SECONDS) revert TooEarly();
        } else if (r.stage == Stage.Randomness) {
            if (block.timestamp < uint256(r.requestedAt) + STALE_REQUEST_SECONDS) revert TooEarly();
        } else {
            revert WrongStage();
        }
        uint256 fee = drawFee(); // depends on this transaction's gas price, hence the cap
        if (fee > maxDrawFeeWei) revert FeeTooHigh();
        _sync();
        if (fee == 0 || fee > address(this).balance - _developerOwed) revert FeeUnavailable();
        // VRFV2PlusClient ExtraArgsV1{nativePayment: true}
        bytes memory extraArgs = abi.encodeWithSelector(bytes4(keccak256("VRF ExtraArgsV1")), true);
        requestId = IVRFV2PlusWrapper(vrfWrapper).requestRandomWordsInNative{value: fee}(
            CALLBACK_GAS_LIMIT, REQUEST_CONFIRMATIONS, 1, extraArgs
        );
        r.stage = Stage.Randomness;
        r.requestId = requestId;
        r.requestedAt = uint48(block.timestamp);
        _accounted = address(this).balance;
        emit DrawRequested(number, requestId, fee);
    }

    /// @notice VRF callback: fixes the winning ticket. Cheap and never reverts on business conditions.
    function rawFulfillRandomWords(uint256 requestId, uint256[] calldata randomWords) external {
        if (msg.sender != vrfWrapper) revert NotAuthorized();
        uint256 number = _rounds.length;
        if (number == 0) return;
        Round storage r = _rounds[number - 1];
        if (r.stage != Stage.Randomness || requestId != r.requestId || randomWords.length == 0) return;
        r.winningTicket = randomWords[0] % r.totalWeight;
        r.stage = Stage.Claim;
        r.drawnAt = uint48(block.timestamp);
        emit TicketDrawn(number, r.winningTicket);
    }

    /// @notice Deliver the prize to the holder whose range contains the winning ticket.
    ///         Anyone can submit the proof; the NFT always goes to `holder`.
    function claim(address holder, uint256 start, uint256 weight, bytes32[] calldata proof) external nonReentrant {
        uint256 number = _rounds.length;
        if (number == 0) revert WrongStage();
        Round storage r = _rounds[number - 1];
        if (r.stage != Stage.Claim) revert WrongStage();
        if (holder == address(0) || weight == 0 || r.winningTicket < start || r.winningTicket - start >= weight) {
            revert NotWinner();
        }
        bytes32 node = keccak256(bytes.concat(keccak256(abi.encode(holder, start, weight))));
        for (uint256 i = 0; i < proof.length; i++) {
            bytes32 sibling = proof[i];
            node = node <= sibling ? keccak256(abi.encode(node, sibling)) : keccak256(abi.encode(sibling, node));
        }
        if (node != r.root) revert BadProof();

        uint256 tokenId = r.tokenId;
        isPrize[tokenId] = false;
        r.stage = Stage.Won;
        r.winner = holder;
        r.closedAt = uint48(block.timestamp);
        wonCount += 1;
        IERC721Min(nft).transferFrom(address(this), holder, tokenId);
        emit Won(number, holder, tokenId);
    }

    /// @notice Close a round nobody claimed within CLAIM_SECONDS; its prize goes back to the queue.
    function expireRound() external {
        if (_stage() != Stage.Claim) revert WrongStage();
        if (block.timestamp < uint256(_rounds[_rounds.length - 1].drawnAt) + CLAIM_SECONDS) revert TooEarly();
        emit RoundExpired(_close(Stage.Expired));
    }

    // ------------------------------------------------------------- settings

    /// @dev No limit on how far or how fast the cap moves: whoever holds the operator key
    ///      decides what the vault may pay, so that key must be kept safe.
    function setMaxPrice(uint256 maxPriceWei_) external onlyOperatorOrGuardian {
        maxPriceWei = maxPriceWei_;
        emit MaxPriceChanged(maxPriceWei_);
    }

    function setMaxDrawFee(uint256 maxDrawFeeWei_) external onlyOperatorOrGuardian {
        maxDrawFeeWei = maxDrawFeeWei_;
        emit MaxDrawFeeChanged(maxDrawFeeWei_);
    }

    function setOperator(address operator_) external onlyOperatorOrGuardian {
        if (operator_ == address(0)) revert ZeroAddress();
        operator = operator_;
        emit OperatorChanged(operator_);
    }

    /// @notice Announce a new VRF wrapper (for when Chainlink retires the current one).
    ///         It can only take effect after WRAPPER_CHANGE_DELAY, in public view.
    function proposeVrfWrapper(address wrapper) external onlyOperatorOrGuardian {
        if (wrapper == address(0)) revert ZeroAddress();
        pendingVrfWrapper = wrapper;
        vrfWrapperChangeAt = block.timestamp + WRAPPER_CHANGE_DELAY;
        emit VrfWrapperProposed(wrapper, vrfWrapperChangeAt);
    }

    function applyVrfWrapper() external onlyOperatorOrGuardian {
        address wrapper = pendingVrfWrapper;
        if (wrapper == address(0) || _stage() == Stage.Randomness) revert WrongStage();
        if (block.timestamp < vrfWrapperChangeAt) revert TooEarly();
        vrfWrapper = wrapper;
        pendingVrfWrapper = address(0);
        vrfWrapperChangeAt = 0;
        emit VrfWrapperChanged(wrapper);
    }

    // ---------------------------------------------------------------- views

    function drawFee() public view returns (uint256) {
        return IVRFV2PlusWrapper(vrfWrapper).calculateRequestPriceNative(CALLBACK_GAS_LIMIT, 1);
    }

    /// @notice The round in progress; all zero (stage Idle) when there is none.
    function currentRound() external view returns (Round memory r) {
        if (_stage() != Stage.Idle) r = _rounds[_rounds.length - 1];
    }

    /// @notice Number of rounds ever opened. Round numbers start at 1.
    function roundCount() external view returns (uint256) {
        return _rounds.length;
    }

    /// @notice Draw records, newest first: page[0] is round number roundCount().
    ///         Each holds the snapshot, the ticket drawn, the outcome and the winner.
    function recentRounds(uint256 limit) external view returns (Round[] memory page) {
        uint256 total = _rounds.length;
        uint256 n = limit < total ? limit : total;
        page = new Round[](n);
        for (uint256 i = 0; i < n; i++) page[i] = _rounds[total - 1 - i];
    }

    function purchaseCount() external view returns (uint256) {
        return _purchases.length;
    }

    /// @notice Buyback records, newest first.
    function recentPurchases(uint256 limit) external view returns (Purchase[] memory page) {
        uint256 total = _purchases.length;
        uint256 n = limit < total ? limit : total;
        page = new Purchase[](n);
        for (uint256 i = 0; i < n; i++) page[i] = _purchases[total - 1 - i];
    }

    /// @notice Where the money went, including income not yet counted in storage.
    /// @return receivedWei all income so far
    /// @return developerOwedWei developer share waiting to be paid out
    /// @return developerPaidWei_ developer share already paid out
    /// @return spentWei spent on buybacks
    /// @return poolWei what is left for buybacks and randomness fees
    function finances()
        external
        view
        returns (uint256 receivedWei, uint256 developerOwedWei, uint256 developerPaidWei_, uint256 spentWei, uint256 poolWei)
    {
        uint256 fresh = _uncounted();
        developerOwedWei = _developerOwed + (fresh * DEVELOPER_SHARE_BPS) / 10_000;
        return (totalReceivedWei + fresh, developerOwedWei, developerPaidWei, totalSpentWei, address(this).balance - developerOwedWei);
    }

    function prizes() external view returns (uint256[] memory) {
        return _prizes;
    }

    /// @notice Everything the web page needs in one call. balanceWei excludes the developer share.
    function summary()
        external
        view
        returns (uint256 balanceWei, uint256 prizeCount, uint256 results, uint256 spentWei, uint8 stage)
    {
        uint256 owed = _developerOwed + (_uncounted() * DEVELOPER_SHARE_BPS) / 10_000;
        return (address(this).balance - owed, _prizes.length, wonCount, totalSpentWei, uint8(_stage()));
    }

    function onERC721Received(address, address, uint256, bytes calldata) external pure returns (bytes4) {
        return 0x150b7a02;
    }

    // ----------------------------------------------------------- Flap hooks

    function description() public view override returns (string memory) {
        return string.concat(
            "NFT buyback raffle vault: 90% of tax BNB buys Chainworks: OpenSea x BNB NFTs and raffles each one to a holder, weighted by balance; 10% goes to the developer. Rounds won: ",
            _toString(wonCount),
            ", prizes waiting: ",
            _toString(_prizes.length),
            unicode". / 税收 90% 回购 NFT 并按持仓加权抽给持币人，10% 归开发者。"
        );
    }

    function vaultUISchema() public pure override returns (VaultUISchema memory schema) {
        schema.vaultType = "RaffleVault";
        schema.description = unicode"90% of tax BNB buys NFTs of one collection; each NFT is raffled (Chainlink VRF) to a holder, weighted by a balance snapshot. 10% goes to the developer. / "
            unicode"税收 BNB 的 90% 回购指定系列 NFT，每个 NFT 用 Chainlink VRF 按持仓快照加权抽给持币人；10% 归开发者。";
        schema.methods = new VaultMethodSchema[](2);

        schema.methods[0].name = "summary";
        schema.methods[0].description = unicode"Vault overview. / 金库概览。";
        schema.methods[0].inputs = new FieldDescriptor[](0);
        schema.methods[0].outputs = new FieldDescriptor[](5);
        schema.methods[0].outputs[0] = FieldDescriptor("balanceWei", "uint256", "BNB available for buybacks (developer share excluded)", 18);
        schema.methods[0].outputs[1] = FieldDescriptor("prizeCount", "uint256", "NFTs waiting to be raffled", 0);
        schema.methods[0].outputs[2] = FieldDescriptor("results", "uint256", "Rounds won", 0);
        schema.methods[0].outputs[3] = FieldDescriptor("spentWei", "uint256", "BNB spent on buybacks", 18);
        schema.methods[0].outputs[4] =
            FieldDescriptor("stage", "uint8", "0 idle, 1 snapshot review, 2 awaiting randomness, 3 awaiting claim", 0);
        schema.methods[0].approvals = new ApproveAction[](0);

        schema.methods[1].name = "draw";
        schema.methods[1].description =
            unicode"Request the random ticket once the snapshot review period is over. / 快照公示期结束后发起抽奖。";
        schema.methods[1].inputs = new FieldDescriptor[](0);
        schema.methods[1].outputs = new FieldDescriptor[](0);
        schema.methods[1].approvals = new ApproveAction[](0);
        schema.methods[1].isWriteMethod = true;
    }

    // ------------------------------------------------------------ internals

    function _addPrize(uint256 tokenId) private {
        isPrize[tokenId] = true;
        _prizes.push(tokenId);
        emit PrizeAdded(tokenId);
    }

    /// @dev Close the running round without a winner; its prize goes back to the queue.
    function _close(Stage outcome) private returns (uint256 number) {
        number = _rounds.length;
        Round storage r = _rounds[number - 1];
        r.stage = outcome;
        r.closedAt = uint48(block.timestamp);
        _prizes.push(r.tokenId);
    }

    /// @dev Stage of the running round, Idle when the last round is closed or none exists.
    function _stage() private view returns (Stage) {
        uint256 number = _rounds.length;
        if (number == 0) return Stage.Idle;
        Stage s = _rounds[number - 1].stage;
        return uint8(s) > uint8(Stage.Claim) ? Stage.Idle : s;
    }

    /// @dev BNB that arrived since income was last counted.
    function _uncounted() private view returns (uint256) {
        uint256 balance = address(this).balance;
        return balance > _accounted ? balance - _accounted : 0;
    }

    /// @dev Count new income and set aside the developer's share of it.
    function _sync() private {
        uint256 fresh = _uncounted();
        if (fresh != 0) {
            _developerOwed += (fresh * DEVELOPER_SHARE_BPS) / 10_000;
            totalReceivedWei += fresh;
        }
        _accounted = address(this).balance;
    }

    function _toString(uint256 value) private pure returns (string memory) {
        if (value == 0) return "0";
        uint256 digits;
        for (uint256 v = value; v != 0; v /= 10) digits++;
        bytes memory buffer = new bytes(digits);
        while (value != 0) {
            buffer[--digits] = bytes1(uint8(48 + (value % 10)));
            value /= 10;
        }
        return string(buffer);
    }
}

/// @title RaffleVaultFactory
/// @notice Flap vault factory.
///         vaultData = abi.encode(address developer, uint256 minHolding, uint256 maxPriceWei, uint256 maxDrawFeeWei).
contract RaffleVaultFactory is VaultFactoryBaseV2 {
    address public immutable nft;
    address public immutable seaport;
    address public immutable vrfWrapper;

    event VaultCreated(address indexed vault, address indexed taxToken, address indexed creator);

    error BadVaultData();
    error UnsupportedQuoteToken();

    constructor(address nft_, address seaport_, address vrfWrapper_) {
        if (nft_ == address(0) || seaport_ == address(0) || vrfWrapper_ == address(0)) revert ZeroAddress();
        nft = nft_;
        seaport = seaport_;
        vrfWrapper = vrfWrapper_;
    }

    function newVault(address taxToken, address quoteToken, address creator, bytes calldata vaultData)
        external
        override
        returns (address vault)
    {
        if (msg.sender != _getVaultPortal()) revert OnlyVaultPortal();
        if (quoteToken != address(0)) revert UnsupportedQuoteToken();
        if (vaultData.length != 128) revert BadVaultData();
        (address developer, uint256 minHolding, uint256 maxPriceWei, uint256 maxDrawFeeWei) =
            abi.decode(vaultData, (address, uint256, uint256, uint256));
        if (developer == address(0) || minHolding == 0 || maxPriceWei == 0 || maxDrawFeeWei == 0) revert BadVaultData();
        vault = address(
            new RaffleVault(taxToken, nft, seaport, vrfWrapper, creator, developer, minHolding, maxPriceWei, maxDrawFeeWei)
        );
        emit VaultCreated(vault, taxToken, creator);
    }

    function isQuoteTokenSupported(address quoteToken) external pure override returns (bool) {
        return quoteToken == address(0);
    }

    function vaultDataSchema() public pure override returns (VaultDataSchema memory schema) {
        schema.description = unicode"Creates a RaffleVault: tax BNB buys NFTs of a fixed collection and raffles them to holders, weighted by balance. 10% of income goes to the developer address. / "
            unicode"创建抽奖金库：税收 BNB 回购指定系列 NFT，并按持仓加权抽奖给持币人；收入的 10% 归开发者地址。";
        schema.fields = new FieldDescriptor[](4);
        schema.fields[0] = FieldDescriptor("developer", "address", "Address paid 10% of the vault's income", 0);
        schema.fields[1] = FieldDescriptor("minHolding", "uint256", "Smallest balance counted in a snapshot", 18);
        schema.fields[2] = FieldDescriptor("maxPriceWei", "uint256", "Highest BNB price paid for one NFT", 18);
        schema.fields[3] = FieldDescriptor("maxDrawFeeWei", "uint256", "Highest BNB fee paid for one randomness request", 18);
        schema.isArray = false;
    }
}
