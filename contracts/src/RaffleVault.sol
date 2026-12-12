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

interface IERC20Balance {
    function balanceOf(address account) external view returns (uint256);
}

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
///         through Seaport; every NFT bought is raffled to a registered holder
///         of the tax token, picked with Chainlink VRF.
///
///         What nobody can do, operator and guardian included: withdraw BNB
///         directly, move an NFT anywhere but to a raffle winner, change the
///         collection, the holding threshold, Seaport or the VRF wrapper.
///         The operator does set the buyback price cap freely, so it is trusted
///         not to overpay.
contract RaffleVault is VaultBaseV2 {
    uint32 public constant CALLBACK_GAS_LIMIT = 700_000;
    uint16 public constant REQUEST_CONFIRMATIONS = 3;
    uint256 public constant MAX_PROBES = 12;
    uint256 public constant BALANCE_CHECK_GAS = 120_000;
    uint256 public constant STALE_DRAW_SECONDS = 1 hours;

    // Seaport entry points that deliver the bought item to the caller.
    bytes4 private constant FULFILL_BASIC_ORDER = 0xfb0f3ee1;
    bytes4 private constant FULFILL_BASIC_ORDER_EFFICIENT = 0x00000000;
    bytes4 private constant FULFILL_ORDER = 0xb3a34c4c;
    bytes4 private constant FULFILL_ADVANCED_ORDER = 0xe7acab24;

    address public immutable taxToken;
    address public immutable nft;
    address public immutable seaport;
    address public immutable vrfWrapper;
    address public immutable guardian;
    uint256 public immutable minHolding;

    address public operator;
    uint256 public maxPriceWei;
    uint256 public totalSpentWei;

    address[] private _entrants;
    mapping(address => uint256) private _entrantIndex; // 1-based, 0 = not registered

    uint256[] private _prizes;
    mapping(uint256 => bool) public isPrize;

    uint256 public pendingRequestId;
    uint256 public pendingSince;

    struct Round {
        address winner;
        uint256 tokenId;
        uint64 timestamp;
    }

    Round[] private _rounds;
    uint256 private _lock = 1;

    event Registered(address indexed holder);
    event Unregistered(address indexed holder);
    event Bought(uint256 indexed tokenId, uint256 priceWei);
    event PrizeAdded(uint256 indexed tokenId);
    event DrawRequested(uint256 indexed requestId, uint256 feeWei);
    event DrawSettled(uint256 indexed requestId, address indexed winner, uint256 indexed tokenId);
    event DrawVoid(uint256 indexed requestId);
    event DrawCancelled(uint256 indexed requestId);
    event OperatorChanged(address indexed operator);
    event MaxPriceChanged(uint256 maxPriceWei);

    error NotAuthorized();
    error Reentrancy();
    error DrawPending();
    error AlreadyRegistered();
    error NotRegistered();
    error BelowThreshold();
    error PriceTooHigh();
    error BadSeaportCall();
    error AlreadyOwned();
    error NotDelivered();
    error NotInVault();
    error AlreadyPrize();
    error NoPrize();
    error NoEntrants();
    error FeeUnavailable();
    error NothingPending();
    error NotStale();
    error ZeroAddress();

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
        uint256 minHolding_,
        uint256 maxPriceWei_
    ) {
        if (
            taxToken_ == address(0) || nft_ == address(0) || seaport_ == address(0) || vrfWrapper_ == address(0)
                || operator_ == address(0)
        ) revert ZeroAddress();
        taxToken = taxToken_;
        nft = nft_;
        seaport = seaport_;
        vrfWrapper = vrfWrapper_;
        guardian = _getGuardian();
        operator = operator_;
        minHolding = minHolding_;
        maxPriceWei = maxPriceWei_;
    }

    /// @notice Tax revenue, Seaport refunds and donations all land here.
    receive() external payable {}

    // ------------------------------------------------------------ entrants

    /// @notice Join every future draw. Requires holding at least `minHolding`
    ///         tax tokens now; the balance is checked again at each draw.
    function register() external {
        if (pendingRequestId != 0) revert DrawPending();
        if (_entrantIndex[msg.sender] != 0) revert AlreadyRegistered();
        if (IERC20Balance(taxToken).balanceOf(msg.sender) < minHolding) revert BelowThreshold();
        _entrants.push(msg.sender);
        _entrantIndex[msg.sender] = _entrants.length;
        emit Registered(msg.sender);
    }

    function unregister() external {
        if (pendingRequestId != 0) revert DrawPending();
        if (_entrantIndex[msg.sender] == 0) revert NotRegistered();
        _removeEntrant(msg.sender);
    }

    // -------------------------------------------------------------- buyback

    /// @notice Buy one NFT of the collection through Seaport with vault BNB.
    /// @param tokenId the token the order sells
    /// @param priceWei total BNB the order costs, fees included
    /// @param seaportCall ABI-encoded Seaport fulfil call, as returned by the
    ///        marketplace's fulfilment API with this vault as fulfiller
    /// @dev Restricted because the cheapest listing is only known off-chain:
    ///      an open version would let anyone sell the vault their own NFT at
    ///      the price cap. The call cannot do anything except pay at most
    ///      `maxPriceWei` and end with the vault owning `tokenId`.
    function buy(uint256 tokenId, uint256 priceWei, bytes calldata seaportCall)
        external
        onlyOperatorOrGuardian
        nonReentrant
    {
        if (priceWei > maxPriceWei) revert PriceTooHigh();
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

        totalSpentWei += priceWei;
        _addPrize(tokenId);
        emit Bought(tokenId, priceWei);
    }

    /// @notice Turn an NFT of the collection that was sent to the vault into a prize.
    function addPrize(uint256 tokenId) external {
        if (IERC721Min(nft).ownerOf(tokenId) != address(this)) revert NotInVault();
        if (isPrize[tokenId]) revert AlreadyPrize();
        _addPrize(tokenId);
    }

    /// @dev No limit on how far or how fast the cap moves: whoever holds the operator key
    ///      decides what the vault may pay, so that key must be kept safe.
    function setMaxPrice(uint256 maxPriceWei_) external onlyOperatorOrGuardian {
        maxPriceWei = maxPriceWei_;
        emit MaxPriceChanged(maxPriceWei_);
    }

    function setOperator(address operator_) external onlyOperatorOrGuardian {
        if (operator_ == address(0)) revert ZeroAddress();
        operator = operator_;
        emit OperatorChanged(operator_);
    }

    // ----------------------------------------------------------------- draw

    /// @notice Start a draw for one prize. Anyone can call; the VRF fee is paid from the vault.
    function draw() external nonReentrant returns (uint256 requestId) {
        if (pendingRequestId != 0) revert DrawPending();
        if (_prizes.length == 0) revert NoPrize();
        if (_entrants.length == 0) revert NoEntrants();
        uint256 fee = drawFee();
        if (fee == 0 || fee > address(this).balance) revert FeeUnavailable();
        // VRFV2PlusClient ExtraArgsV1{nativePayment: true}
        bytes memory extraArgs = abi.encodeWithSelector(bytes4(keccak256("VRF ExtraArgsV1")), true);
        requestId = IVRFV2PlusWrapper(vrfWrapper).requestRandomWordsInNative{value: fee}(
            CALLBACK_GAS_LIMIT, REQUEST_CONFIRMATIONS, 1, extraArgs
        );
        pendingRequestId = requestId;
        pendingSince = block.timestamp;
        emit DrawRequested(requestId, fee);
    }

    /// @notice VRF callback. Never reverts on business conditions so a prize can't get stuck.
    function rawFulfillRandomWords(uint256 requestId, uint256[] calldata randomWords) external {
        if (msg.sender != vrfWrapper) revert NotAuthorized();
        if (requestId == 0 || requestId != pendingRequestId || randomWords.length == 0) return;
        pendingRequestId = 0;
        pendingSince = 0;

        address winner = _pickWinner(randomWords[0]);
        if (winner == address(0) || _prizes.length == 0) {
            emit DrawVoid(requestId);
            return;
        }
        uint256 tokenId = _prizes[_prizes.length - 1];
        try IERC721Min(nft).transferFrom(address(this), winner, tokenId) {
            _prizes.pop();
            isPrize[tokenId] = false;
            _rounds.push(Round(winner, tokenId, uint64(block.timestamp)));
            emit DrawSettled(requestId, winner, tokenId);
        } catch {
            emit DrawVoid(requestId);
        }
    }

    /// @notice Unblock the vault if the oracle has not answered within an hour.
    function cancelStaleDraw() external {
        uint256 requestId = pendingRequestId;
        if (requestId == 0) revert NothingPending();
        if (block.timestamp < pendingSince + STALE_DRAW_SECONDS) revert NotStale();
        pendingRequestId = 0;
        pendingSince = 0;
        emit DrawCancelled(requestId);
    }

    // ---------------------------------------------------------------- views

    function drawFee() public view returns (uint256) {
        return IVRFV2PlusWrapper(vrfWrapper).calculateRequestPriceNative(CALLBACK_GAS_LIMIT, 1);
    }

    function entrantCount() external view returns (uint256) {
        return _entrants.length;
    }

    function isRegistered(address holder) external view returns (bool) {
        return _entrantIndex[holder] != 0;
    }

    function prizes() external view returns (uint256[] memory) {
        return _prizes;
    }

    function roundCount() external view returns (uint256) {
        return _rounds.length;
    }

    /// @notice Rounds newest first.
    function recentRounds(uint256 limit) external view returns (Round[] memory page) {
        uint256 total = _rounds.length;
        uint256 n = limit < total ? limit : total;
        page = new Round[](n);
        for (uint256 i = 0; i < n; i++) page[i] = _rounds[total - 1 - i];
    }

    /// @notice Everything the web page needs in one call.
    function summary()
        external
        view
        returns (
            uint256 balanceWei,
            uint256 entrants,
            uint256 prizeCount,
            uint256 rounds,
            uint256 spentWei,
            bool drawPending
        )
    {
        return
            (address(this).balance, _entrants.length, _prizes.length, _rounds.length, totalSpentWei, pendingRequestId != 0);
    }

    function onERC721Received(address, address, uint256, bytes calldata) external pure returns (bytes4) {
        return 0x150b7a02;
    }

    // ----------------------------------------------------------- Flap hooks

    function description() public view override returns (string memory) {
        return string.concat(
            "NFT buyback raffle vault: tax BNB buys Chainworks: OpenSea x BNB NFTs and raffles each one to a registered holder. Rounds settled: ",
            _toString(_rounds.length),
            ", prizes waiting: ",
            _toString(_prizes.length),
            unicode". / 税收回购 NFT 并抽奖给已登记的持币人。"
        );
    }

    function vaultUISchema() public pure override returns (VaultUISchema memory schema) {
        schema.vaultType = "RaffleVault";
        schema.description = unicode"Tax BNB buys NFTs of one collection; each NFT is raffled (Chainlink VRF) to a registered holder. / "
            unicode"税收 BNB 回购指定系列 NFT，每个 NFT 用 Chainlink VRF 抽给一位已登记且持仓达标的持币人。";
        schema.methods = new VaultMethodSchema[](5);

        schema.methods[0].name = "summary";
        schema.methods[0].description = unicode"Vault overview. / 金库概览。";
        schema.methods[0].inputs = new FieldDescriptor[](0);
        schema.methods[0].outputs = new FieldDescriptor[](6);
        schema.methods[0].outputs[0] = FieldDescriptor("balanceWei", "uint256", "BNB in the vault", 18);
        schema.methods[0].outputs[1] = FieldDescriptor("entrants", "uint256", "Registered holders", 0);
        schema.methods[0].outputs[2] = FieldDescriptor("prizeCount", "uint256", "NFTs waiting to be raffled", 0);
        schema.methods[0].outputs[3] = FieldDescriptor("rounds", "uint256", "Rounds settled", 0);
        schema.methods[0].outputs[4] = FieldDescriptor("spentWei", "uint256", "BNB spent on buybacks", 18);
        schema.methods[0].outputs[5] = FieldDescriptor("drawPending", "bool", "A draw is waiting for randomness", 0);
        schema.methods[0].approvals = new ApproveAction[](0);

        schema.methods[1].name = "isRegistered";
        schema.methods[1].description = unicode"Whether an address is in the raffle. / 查询地址是否已登记。";
        schema.methods[1].inputs = new FieldDescriptor[](1);
        schema.methods[1].inputs[0] = FieldDescriptor("holder", "address", "Address to check", 0);
        schema.methods[1].outputs = new FieldDescriptor[](1);
        schema.methods[1].outputs[0] = FieldDescriptor("registered", "bool", "Registered", 0);
        schema.methods[1].approvals = new ApproveAction[](0);

        schema.methods[2].name = "register";
        schema.methods[2].description = unicode"Join every future draw (needs the minimum holding). / 登记参与之后的每一轮抽奖（需持仓达标）。";
        schema.methods[2].inputs = new FieldDescriptor[](0);
        schema.methods[2].outputs = new FieldDescriptor[](0);
        schema.methods[2].approvals = new ApproveAction[](0);
        schema.methods[2].isWriteMethod = true;

        schema.methods[3].name = "unregister";
        schema.methods[3].description = unicode"Leave the raffle. / 退出抽奖。";
        schema.methods[3].inputs = new FieldDescriptor[](0);
        schema.methods[3].outputs = new FieldDescriptor[](0);
        schema.methods[3].approvals = new ApproveAction[](0);
        schema.methods[3].isWriteMethod = true;

        schema.methods[4].name = "draw";
        schema.methods[4].description = unicode"Start a draw when a prize is waiting. / 有奖品时发起一轮抽奖。";
        schema.methods[4].inputs = new FieldDescriptor[](0);
        schema.methods[4].outputs = new FieldDescriptor[](0);
        schema.methods[4].approvals = new ApproveAction[](0);
        schema.methods[4].isWriteMethod = true;
    }

    // ------------------------------------------------------------ internals

    function _addPrize(uint256 tokenId) private {
        isPrize[tokenId] = true;
        _prizes.push(tokenId);
        emit PrizeAdded(tokenId);
    }

    function _removeEntrant(address holder) private {
        uint256 index = _entrantIndex[holder];
        uint256 last = _entrants.length;
        if (index != last) {
            address moved = _entrants[last - 1];
            _entrants[index - 1] = moved;
            _entrantIndex[moved] = index;
        }
        _entrants.pop();
        delete _entrantIndex[holder];
        emit Unregistered(holder);
    }

    /// @dev Start at a random entrant; anyone who no longer holds the threshold
    ///      is dropped from the list and the next one is tried, up to MAX_PROBES.
    function _pickWinner(uint256 word) private returns (address) {
        uint256 n = _entrants.length;
        if (n == 0) return address(0);
        uint256 index = word % n;
        for (uint256 i = 0; i < MAX_PROBES && n != 0; i++) {
            if (index >= n) index = 0;
            address candidate = _entrants[index];
            try IERC20Balance(taxToken).balanceOf{gas: BALANCE_CHECK_GAS}(candidate) returns (uint256 balance) {
                if (balance >= minHolding) return candidate;
            } catch {
                return address(0);
            }
            _removeEntrant(candidate);
            n--;
        }
        return address(0);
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
/// @notice Flap vault factory. vaultData = abi.encode(uint256 minHolding, uint256 maxPriceWei).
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
        if (vaultData.length != 64) revert BadVaultData();
        (uint256 minHolding, uint256 maxPriceWei) = abi.decode(vaultData, (uint256, uint256));
        if (minHolding == 0 || maxPriceWei == 0) revert BadVaultData();
        vault = address(new RaffleVault(taxToken, nft, seaport, vrfWrapper, creator, minHolding, maxPriceWei));
        emit VaultCreated(vault, taxToken, creator);
    }

    function isQuoteTokenSupported(address quoteToken) external pure override returns (bool) {
        return quoteToken == address(0);
    }

    function vaultDataSchema() public pure override returns (VaultDataSchema memory schema) {
        schema.description = unicode"Creates a RaffleVault: tax BNB buys NFTs of a fixed collection and raffles them to registered holders. / "
            unicode"创建抽奖金库：税收 BNB 回购指定系列 NFT，并抽奖给已登记的持币人。";
        schema.fields = new FieldDescriptor[](2);
        schema.fields[0] = FieldDescriptor("minHolding", "uint256", "Minimum token balance to take part", 18);
        schema.fields[1] = FieldDescriptor("maxPriceWei", "uint256", "Highest BNB price paid for one NFT", 18);
        schema.isArray = false;
    }
}
