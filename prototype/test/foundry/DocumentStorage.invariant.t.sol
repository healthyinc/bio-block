// SPDX-License-Identifier: MIT
pragma solidity ^0.8.13;

import {Test} from "forge-std/Test.sol";
import {DocumentStorage} from "../../src/DocumentStorage.sol";
import {DocumentStorageHandler} from "./DocumentStorageHandler.sol";

contract DocumentStorageInvariantTest is Test {
    DocumentStorage internal ds;
    DocumentStorageHandler internal handler;

    function setUp() public {
        ds = new DocumentStorage();
        handler = new DocumentStorageHandler(ds);
        targetContract(address(handler)); // fuzz only through the handler
    }

    /// 1. The contract always holds enough ETH to pay everyone's earnings.
    function invariant_contractCanPayAllEarnings() public view {
        assertGe(address(ds).balance, _sumEarnings());
    }

    /// 2. No ETH is created or lost: paid in = withdrawn + still owed.
    function invariant_ethIsConserved() public view {
        assertEq(handler.ghostTotalPaid(), handler.ghostTotalWithdrawn() + _sumEarnings());
        assertEq(address(ds).balance, handler.ghostTotalPaid() - handler.ghostTotalWithdrawn());
    }

    /// 3. getDocuments(user) lists exactly the documents user currently owns.
    function invariant_documentListsMatchOwnership() public view {
        uint256 actorCount = handler.actorsLength();
        for (uint256 i = 0; i < actorCount; i++) {
            address actor = handler.actors(i);
            string[] memory docs = ds.getDocuments(actor);
            for (uint256 j = 0; j < docs.length; j++) {
                assertEq(ds.documentOwners(keccak256(bytes(docs[j]))), actor, "listed but not owned");
            }
        }
        uint256 hashCount = handler.hashesLength();
        for (uint256 i = 0; i < hashCount; i++) {
            string memory h = handler.hashes(i);
            address owner = ds.documentOwners(keccak256(bytes(h)));
            if (owner != address(0)) {
                assertEq(_count(ds.getDocuments(owner), h), 1, "owned but not listed exactly once");
            }
        }
    }

    /// 4. Nobody gets access for free: only the current owner or someone who has paid for this hash.
    function invariant_accessRequiresOwnershipOrPayment() public view {
        uint256 hashCount = handler.hashesLength();
        uint256 actorCount = handler.actorsLength();
        for (uint256 i = 0; i < hashCount; i++) {
            string memory h = handler.hashes(i);
            address owner = ds.documentOwners(keccak256(bytes(h)));
            for (uint256 j = 0; j < actorCount; j++) {
                address actor = handler.actors(j);
                if (ds.hasAccess(h, actor)) {
                    assertTrue(actor == owner || handler.everPaid(h, actor), "access without owning or paying");
                }
            }
        }
    }

    /// 5. A purchase that meets every requirement never reverts.
    function invariant_validPurchasesSucceed() public view {
        assertEq(handler.ghostValidPurchaseReverts(), 0, "valid purchase reverted");
    }

    /// A valid purchase goes through: the buyer gets access and the seller is credited.
    function testFuzz_validPurchaseSucceeds(uint256 price) public {
        price = bound(price, 1, 10 ether);
        address seller = handler.actors(0);
        address buyer = handler.actors(1);
        vm.prank(seller);
        ds.storeDocument("QmAlpha", price, "meta");
        assertFalse(ds.hasAccess("QmAlpha", buyer));

        vm.prank(buyer);
        assertTrue(ds.purchaseDocument{value: price}("QmAlpha"));

        assertTrue(ds.hasAccess("QmAlpha", buyer));
        assertEq(ds.earnings(seller), price);
        assertEq(address(ds).balance, price);
    }

    // ── Helpers ────────────────────────────────────────────────────────

    function _sumEarnings() internal view returns (uint256 total) {
        uint256 actorCount = handler.actorsLength();
        for (uint256 i = 0; i < actorCount; i++) {
            total += ds.earnings(handler.actors(i));
        }
    }

    function _count(string[] memory list, string memory h) internal pure returns (uint256 n) {
        for (uint256 i = 0; i < list.length; i++) {
            if (keccak256(bytes(list[i])) == keccak256(bytes(h))) n++;
        }
    }
}
