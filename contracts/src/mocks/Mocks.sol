// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

contract MockToken {
    mapping(address => uint256) public balanceOf;
    event Transfer(address indexed from, address indexed to, uint256 value);
    function mint(address to, uint256 amount) external { balanceOf[to] += amount; emit Transfer(address(0), to, amount); }
    function burn(address from, uint256 amount) external { balanceOf[from] -= amount; emit Transfer(from, address(0), amount); }
    function transfer(address to, uint256 amount) external returns (bool) {
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        emit Transfer(msg.sender, to, amount);
        return true;
    }
}

contract MockNFT {
    mapping(uint256 => address) private _owner;
    mapping(address => mapping(address => bool)) public isApprovedForAll;
    bool public frozen;
    string public metadata; // returned by tokenURI for every token, like an unrevealed collection
    function setMetadata(string calldata value) external { metadata = value; }
    function tokenURI(uint256) external view returns (string memory) { return metadata; }
    function mint(address to, uint256 id) external { _owner[id] = to; }
    function setFrozen(bool value) external { frozen = value; }
    function setApprovalForAll(address op, bool ok) external { isApprovedForAll[msg.sender][op] = ok; }
    function ownerOf(uint256 id) external view returns (address) {
        require(_owner[id] != address(0), "no token");
        return _owner[id];
    }
    function transferFrom(address from, address to, uint256 id) external {
        require(!frozen, "frozen");
        require(_owner[id] == from, "not owner");
        require(msg.sender == from || isApprovedForAll[from][msg.sender], "not approved");
        _owner[id] = to;
    }
}

/// @dev Stand-in for Seaport: the fulfil entry point moves the NFT to the caller for the listed price.
contract MockSeaport {
    MockNFT public immutable nft;
    mapping(uint256 => address) public seller;
    mapping(uint256 => uint256) public price;
    bool public cheat; // take the money, deliver nothing
    constructor(MockNFT nft_) { nft = nft_; }
    function list(uint256 id, uint256 price_) external { seller[id] = msg.sender; price[id] = price_; }
    function setCheat(bool value) external { cheat = value; }
    // selector 0xb3a34c4c is Seaport's fulfillOrder; the fallback lets tests reuse it with a simple payload
    fallback() external payable {
        require(bytes4(msg.data[:4]) == 0xb3a34c4c, "bad selector");
        uint256 id = abi.decode(msg.data[4:], (uint256));
        require(seller[id] != address(0), "not listed");
        require(msg.value >= price[id], "underpaid");
        if (!cheat) nft.transferFrom(seller[id], msg.sender, id);
        payable(seller[id]).transfer(price[id]);
        if (msg.value > price[id]) payable(msg.sender).transfer(msg.value - price[id]);
    }
}

interface IConsumer {
    function rawFulfillRandomWords(uint256 requestId, uint256[] calldata randomWords) external;
}

contract MockVRFWrapper {
    uint256 public fee = 0.001 ether;
    uint256 public lastRequestId;
    address public lastConsumer;
    bytes public lastExtraArgs;
    function setFee(uint256 value) external { fee = value; }
    function calculateRequestPriceNative(uint32, uint32) external view returns (uint256) { return fee; }
    function requestRandomWordsInNative(uint32, uint16, uint32, bytes calldata extraArgs)
        external payable returns (uint256)
    {
        require(msg.value >= fee, "fee");
        lastRequestId += 1;
        lastConsumer = msg.sender;
        lastExtraArgs = extraArgs;
        return lastRequestId;
    }
    function fulfill(uint256 requestId, uint256 word) external {
        uint256[] memory words = new uint256[](1);
        words[0] = word;
        IConsumer(lastConsumer).rawFulfillRandomWords(requestId, words);
    }
}

/// @dev Seaport stand-in with the real fulfillOrder signature, so calldata built for the real
///      marketplace is decoded here exactly as Seaport would decode it. Each order fills once.
contract MockSeaportFull {
    struct OfferItem { uint8 itemType; address token; uint256 identifierOrCriteria; uint256 startAmount; uint256 endAmount; }
    struct ConsiderationItem { uint8 itemType; address token; uint256 identifierOrCriteria; uint256 startAmount; uint256 endAmount; address payable recipient; }
    struct OrderParameters {
        address offerer; address zone; OfferItem[] offer; ConsiderationItem[] consideration; uint8 orderType;
        uint256 startTime; uint256 endTime; bytes32 zoneHash; uint256 salt; bytes32 conduitKey; uint256 totalOriginalConsiderationItems;
    }
    struct Order { OrderParameters parameters; bytes signature; }

    mapping(bytes32 => bool) public filled;
    bool public cheat; // take the money, deliver nothing

    function setCheat(bool on) external { cheat = on; }

    function fulfillOrder(Order calldata order, bytes32) external payable returns (bool) {
        OrderParameters calldata p = order.parameters;
        bytes32 key = keccak256(abi.encode(p.offerer, p.salt));
        require(!filled[key], "order already filled");
        filled[key] = true;
        uint256 total;
        for (uint256 i = 0; i < p.consideration.length; i++) {
            total += p.consideration[i].endAmount;
            (bool paid,) = p.consideration[i].recipient.call{value: p.consideration[i].endAmount}("");
            require(paid, "payment failed");
        }
        require(msg.value >= total, "underpaid");
        if (!cheat) MockNFT(p.offer[0].token).transferFrom(p.offerer, msg.sender, p.offer[0].identifierOrCriteria);
        if (msg.value > total) {
            (bool refunded,) = msg.sender.call{value: msg.value - total}("");
            require(refunded, "refund failed");
        }
        return true;
    }
}
