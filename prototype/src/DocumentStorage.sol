// SPDX-License-Identifier: MIT
pragma solidity ^0.8.0;

contract DocumentStorage {
    event DocumentStored(address indexed owner, string ipfsHash, uint256 price);
    event DocumentDeleted(address indexed owner, string ipfsHash);
    event MetadataUpdated(address indexed owner, string ipfsHash, uint256 newPrice, string newMetadata);
    event DocumentPurchased(address indexed buyer, address indexed seller, string ipfsHash, uint256 amount);

    event WithdrawalSuccess(address indexed user, uint256 amount);
    event LeaseDurationSet(address indexed owner, string ipfsHash, uint256 duration);
    event LeaseUpdated(address indexed buyer, string ipfsHash, uint256 expiresAt);
    event LeaseRevoked(address indexed owner, address indexed buyer, string ipfsHash, uint256 refund);
    
    mapping(address => string[]) private userDocuments;
    mapping(bytes32 => uint256) public documentPrices;
    mapping(bytes32 => string) public documentMetadata;
    mapping(bytes32 => address) public documentOwners;
    mapping(address => uint256) public earnings;
    // a renewal keeps its own price and length, so each period is refunded at the price paid for it
    struct Lease {
        uint128 paid;
        uint64 duration;
        uint64 expiresAt; // end of the renewal if there is one, 0 means no expiry
        uint128 nextPaid;
        uint64 nextDuration;
    }
    mapping(string => mapping(address => Lease)) public leases;
    // one slot per document. delete waits until no timed lease is left or lastExpiry has passed, a revoke doesnt lower it
    struct DocLeases {
        uint64 duration; // 0 means purchases never expire
        uint64 open;
        uint64 lastExpiry;
    }
    mapping(bytes32 => DocLeases) public docLeases;
    
    function storeDocument(string memory ipfsHash, uint256 price, string memory metadata) public {
        require(bytes(ipfsHash).length > 0, "Invalid IPFS hash");
        bytes32 docId = keccak256(bytes(ipfsHash));
        require(documentOwners[docId] == address(0), "Document already exists");
        require(price > 0, "Price must be greater than 0");  //price check
        userDocuments[msg.sender].push(ipfsHash);
        documentPrices[docId] = price;
        documentOwners[docId] = msg.sender;
        documentMetadata[docId] = metadata;
        emit DocumentStored(msg.sender, ipfsHash, price);
    }
    
    // sets the length in the same transaction, so nobody can buy permanent access in between
    function storeDocumentWithLease(string memory ipfsHash, uint256 price, string memory metadata, uint256 duration) public {
        storeDocument(ipfsHash, price, metadata);
        _setLeaseDuration(ipfsHash, duration);
    }

    function updateMetadata(string memory ipfsHash, uint256 newPrice, string memory newMetadata) public {
        bytes32 docId = keccak256(bytes(ipfsHash));
        require(newPrice > 0, "Price must be greater than 0");
        require(documentOwners[docId] != address(0), "Document does not exist");
        require(documentOwners[docId] == msg.sender, "Only owner can update");
        documentPrices[docId] = newPrice;
        documentMetadata[docId] = newMetadata;
        emit MetadataUpdated(msg.sender, ipfsHash, newPrice, newMetadata);
    }

    function deleteDocument(string memory ipfsHash) public {
        bytes32 docId = keccak256(bytes(ipfsHash));
        require(documentOwners[docId] != address(0), "Document does not exist");
        require(documentOwners[docId] == msg.sender, "Only owner can delete");
        DocLeases storage d = docLeases[docId];
        require(d.open == 0 || d.lastExpiry <= block.timestamp, "Leases still active");

        // Remove from userDocuments array
        string[] storage docs = userDocuments[msg.sender];
        for (uint256 i = 0; i < docs.length; i++) {
            if (keccak256(bytes(docs[i])) == keccak256(bytes(ipfsHash))) {
                docs[i] = docs[docs.length - 1];
                docs.pop();
                break;
            }
        }

        documentOwners[docId] = address(0);
        documentPrices[docId] = 0;
        documentMetadata[docId] = "";
        d.duration = 0; // keep the counts, old expired leases are still stored if the hash is listed again
        emit DocumentDeleted(msg.sender, ipfsHash);
    }

    function purchaseDocument(string memory ipfsHash) public payable returns (bool) {
        require(docLeases[keccak256(bytes(ipfsHash))].duration == 0, "Use purchaseLease");
        return _purchase(ipfsHash);
    }

    function purchaseLease(string memory ipfsHash, uint256 expectedDuration) public payable returns (bool) {
        require(docLeases[keccak256(bytes(ipfsHash))].duration == expectedDuration, "Terms changed");
        return _purchase(ipfsHash);
    }

    function _purchase(string memory ipfsHash) internal returns (bool) {
        bytes32 docId = keccak256(bytes(ipfsHash));
        address owner = documentOwners[docId];
        require(owner != address(0), "Document does not exist");
        require(msg.sender != owner, "Cannot purchase own document");

        uint256 price = documentPrices[docId];
        require(msg.value == price, "Exact price required");
        require(price <= type(uint128).max, "Price too large");

        earnings[owner] += price;
        DocLeases storage d = docLeases[docId];
        uint64 duration = d.duration;
        uint128 p = uint128(price);
        Lease storage l = leases[ipfsHash][msg.sender];
        if (duration == 0) {
            if (l.expiresAt != 0) {
                d.open -= 1; // a timed lease turned permanent no longer holds up delete
                delete leases[ipfsHash][msg.sender];
            }
            l.paid += p;
        } else if (l.paid > 0 && l.expiresAt == 0) {
            revert("Already permanent"); // kept from an earlier listing of this hash, dont charge for nothing
        } else if (l.expiresAt > block.timestamp) {
            if (l.nextDuration != 0) {
                // only one renewal ahead, more would need a loop over all of them to refund
                require(l.expiresAt - l.nextDuration <= block.timestamp, "Already renewed");
                l.paid = l.nextPaid;
                l.duration = l.nextDuration;
            }
            l.nextPaid = p;
            l.nextDuration = duration;
            l.expiresAt += duration;
        } else {
            if (l.paid == 0) d.open += 1; // an expired lease was already counted
            else delete leases[ipfsHash][msg.sender];
            l.paid = p;
            l.duration = duration;
            l.expiresAt = uint64(block.timestamp) + duration;
        }
        if (duration != 0 && l.expiresAt > d.lastExpiry) {
            d.lastExpiry = l.expiresAt;
        }
        emit DocumentPurchased(msg.sender, owner, ipfsHash, price);
        emit LeaseUpdated(msg.sender, ipfsHash, l.expiresAt);
        return true;
    }
    
    function withdrawEarnings() public {
        uint256 amount = earnings[msg.sender];
        require(amount > 0, "No earnings");
        earnings[msg.sender] = 0;
         // Interaction after state update
        (bool sent, ) = payable(msg.sender).call{value: amount}("");
        require(sent, "Transfer failed");
        emit WithdrawalSuccess(msg.sender, amount);
    }
    
     function getMetadata(string memory ipfsHash) public view returns (string memory) {
        bytes32 docId = keccak256(bytes(ipfsHash));
        return documentMetadata[docId];
    }

    function hasAccess(string memory ipfsHash, address user) public view returns (bool) {
        bytes32 docId = keccak256(bytes(ipfsHash));
        return documentOwners[docId] == user || hasPurchased(ipfsHash, user);
    }

    function hasPurchased(string memory ipfsHash, address buyer) public view returns (bool) {
        Lease storage l = leases[ipfsHash][buyer];
        if (l.paid == 0) return false;
        return l.expiresAt == 0 || l.expiresAt > block.timestamp;
    }

    function leaseDuration(bytes32 docId) public view returns (uint256) {
        return docLeases[docId].duration;
    }

    function setLeaseDuration(string memory ipfsHash, uint256 duration) public {
        bytes32 docId = keccak256(bytes(ipfsHash));
        require(documentOwners[docId] == msg.sender, "Only owner can set duration");
        // only a timed length can change. switching to or from permanent later would let someone buy at the wrong terms
        require(docLeases[docId].duration != 0 && duration != 0, "Set the length when listing");
        _setLeaseDuration(ipfsHash, duration);
    }

    function _setLeaseDuration(string memory ipfsHash, uint256 duration) internal {
        require(duration <= type(uint32).max, "Duration too large"); // ~136 years, so renewals cant overflow expiresAt
        docLeases[keccak256(bytes(ipfsHash))].duration = uint64(duration);
        emit LeaseDurationSet(msg.sender, ipfsHash, duration);
    }

    function revokeLease(string memory ipfsHash, address buyer) public {
        bytes32 docId = keccak256(bytes(ipfsHash));
        require(documentOwners[docId] == msg.sender, "Only owner can revoke");
        Lease storage l = leases[ipfsHash][buyer];
        require(l.paid > 0 && l.expiresAt != 0, "No timed lease");
        // an expired lease is just cleared with no refund, so it stops holding up delete
        uint256 refund = 0;
        if (l.expiresAt > block.timestamp) {
            uint256 left = l.expiresAt - block.timestamp;
            if (left > l.nextDuration) {
                // the renewal hasnt started, so all of it goes back
                refund = l.nextPaid + (uint256(l.paid) * (left - l.nextDuration)) / l.duration;
            } else {
                refund = (uint256(l.nextPaid) * left) / l.nextDuration;
            }
        }
        require(earnings[msg.sender] >= refund, "Owner balance too low");
        delete leases[ipfsHash][buyer];
        docLeases[docId].open -= 1;
        earnings[msg.sender] -= refund;
        earnings[buyer] += refund;
        emit LeaseRevoked(msg.sender, buyer, ipfsHash, refund);
    }

    // revoking the longest lease can leave expired ones holding up delete, this clears them in one call
    function clearExpiredLeases(string memory ipfsHash, address[] memory buyers) public {
        bytes32 docId = keccak256(bytes(ipfsHash));
        require(documentOwners[docId] == msg.sender, "Only owner can clear");
        DocLeases storage d = docLeases[docId];
        for (uint256 i = 0; i < buyers.length; i++) {
            Lease storage l = leases[ipfsHash][buyers[i]];
            // active leases, permanent purchases and non buyers are skipped
            if (l.expiresAt != 0 && l.expiresAt <= block.timestamp) {
                delete leases[ipfsHash][buyers[i]];
                d.open -= 1;
                emit LeaseRevoked(msg.sender, buyers[i], ipfsHash, 0);
            }
        }
    }

    function getDocuments(address user) public view returns (string[] memory) {
        return userDocuments[user];
    }
    
    function getMyDocuments() public view returns (string[] memory) {
        return userDocuments[msg.sender];
    }
}