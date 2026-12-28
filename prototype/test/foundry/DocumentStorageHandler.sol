// SPDX-License-Identifier: MIT
pragma solidity ^0.8.13;

import {Test} from "forge-std/Test.sol";
import {DocumentStorage} from "../../src/DocumentStorage.sol";

/// @notice Drives DocumentStorage with random actions from a few users,
///         and records what *should* be true in "ghost" variables.
contract DocumentStorageHandler is Test {
    DocumentStorage public ds;

    address[] public actors;
    string[] public hashes; // small fixed pool so actions hit the same documents

    // ── Ghost accounting ───────────────────────────────────────────────
    uint256 public ghostTotalPaid;
    uint256 public ghostTotalWithdrawn;

    // Purchases that met every requirement but still reverted. Must stay 0.
    uint256 public ghostValidPurchaseReverts;

    // Who has ever paid for each IPFS hash.
    mapping(string => mapping(address => bool)) public everPaid;

    constructor(DocumentStorage _ds) {
        ds = _ds;
        actors.push(address(0xA11CE));
        actors.push(address(0xB0B));
        actors.push(address(0xCA401));
        hashes.push("QmAlpha");
        hashes.push("QmBeta");
        hashes.push("QmGamma");
        for (uint256 i = 0; i < actors.length; i++) {
            vm.deal(actors[i], 1_000 ether);
        }
    }

    // ── Actions the fuzzer can call ────────────────────────────────────

    function storeDocument(uint256 actorSeed, uint256 hashSeed, uint256 price) external {
        address actor = _actor(actorSeed);
        string memory h = _hash(hashSeed);
        price = bound(price, 1, 10 ether);
        vm.prank(actor);
        try ds.storeDocument(h, price, "meta") {} catch {}
    }

    function updateMetadata(uint256 actorSeed, uint256 hashSeed, uint256 price) external {
        address actor = _actor(actorSeed);
        string memory h = _hash(hashSeed);
        price = bound(price, 1, 10 ether);
        vm.prank(actor);
        try ds.updateMetadata(h, price, "meta-updated") {} catch {}
    }

    function deleteDocument(uint256 actorSeed, uint256 hashSeed) external {
        address actor = _actor(actorSeed);
        string memory h = _hash(hashSeed);
        vm.prank(actor);
        try ds.deleteDocument(h) {} catch {}
    }

    function purchaseDocument(uint256 actorSeed, uint256 hashSeed) external {
        address actor = _actor(actorSeed);
        string memory h = _hash(hashSeed);
        bytes32 docId = keccak256(bytes(h));
        uint256 price = ds.documentPrices(docId);
        address owner = ds.documentOwners(docId);
        bool valid = owner != address(0) && owner != actor && actor.balance >= price;
        vm.prank(actor);
        try ds.purchaseDocument{value: price}(h) {
            ghostTotalPaid += price;
            everPaid[h][actor] = true;
        } catch {
            if (valid) ghostValidPurchaseReverts++;
        }
    }

    function withdrawEarnings(uint256 actorSeed) external {
        address actor = _actor(actorSeed);
        uint256 amount = ds.earnings(actor);
        vm.prank(actor);
        try ds.withdrawEarnings() {
            ghostTotalWithdrawn += amount;
        } catch {}
    }

    // ── Helpers ────────────────────────────────────────────────────────

    function actorsLength() external view returns (uint256) {
        return actors.length;
    }

    function hashesLength() external view returns (uint256) {
        return hashes.length;
    }

    function _actor(uint256 seed) internal view returns (address) {
        return actors[bound(seed, 0, actors.length - 1)];
    }

    function _hash(uint256 seed) internal view returns (string memory) {
        return hashes[bound(seed, 0, hashes.length - 1)];
    }
}
