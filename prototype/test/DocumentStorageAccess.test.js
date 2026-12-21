const hre = require("hardhat");
const { expect } = require("chai");
const { ethers, network } = hre;

const DAY = 24 * 60 * 60;

// without a lease duration purchases behave exactly as they did before leases
describe("DocumentStorage purchase persistence", function () {
  let documentStorage;
  let seller, buyer, newSeller;
  const ipfsHash = "QmTestAccess123";
  const price = ethers.utils.parseEther("1.0");

  beforeEach(async function () {
    [seller, buyer, newSeller] = await ethers.getSigners();
    const DocumentStorage = await ethers.getContractFactory("DocumentStorage");
    documentStorage = await DocumentStorage.deploy();
    await documentStorage.deployed();

    await documentStorage.connect(seller).storeDocument(ipfsHash, price, "meta");
    await documentStorage.connect(buyer).purchaseDocument(ipfsHash, { value: price });
  });

  it("keeps the buyer's access after the owner deletes the document", async function () {
    await documentStorage.connect(seller).deleteDocument(ipfsHash);

    expect(await documentStorage.hasAccess(ipfsHash, buyer.address)).to.equal(true);
  });

  it("lets an old buyer skip a new seller's listing of the same hash", async function () {
    await documentStorage.connect(seller).deleteDocument(ipfsHash);
    await documentStorage.connect(newSeller).storeDocument(ipfsHash, price, "new owner");

    expect(await documentStorage.hasAccess(ipfsHash, buyer.address)).to.equal(true);
    expect(await documentStorage.earnings(newSeller.address)).to.equal(0);
  });

  it("charges again on a repeat purchase and changes nothing else", async function () {
    await documentStorage.connect(buyer).purchaseDocument(ipfsHash, { value: price });

    expect(await documentStorage.earnings(seller.address)).to.equal(price.mul(2));
    expect(await documentStorage.hasAccess(ipfsHash, buyer.address)).to.equal(true);
  });

  it("never expires and cannot be revoked", async function () {
    await network.provider.send("evm_increaseTime", [400 * DAY]);
    await network.provider.send("evm_mine");

    expect(await documentStorage.hasPurchased(ipfsHash, buyer.address)).to.equal(true);
    await expect(
      documentStorage.connect(seller).revokeLease(ipfsHash, buyer.address)
    ).to.be.revertedWith("No timed lease");
  });
});

describe("DocumentStorage access leases", function () {
  let documentStorage;
  let seller, buyer, other;
  const ipfsHash = "QmTestLease123";
  const price = ethers.utils.parseEther("1.0");

  const skip = async (seconds) => {
    await network.provider.send("evm_increaseTime", [seconds]);
    await network.provider.send("evm_mine");
  };
  const buy = async (value = price) =>
    documentStorage
      .connect(buyer)
      .purchaseLease(ipfsHash, await documentStorage.leaseDuration(ethers.utils.id(ipfsHash)), {
        value,
      });
  const timestampOf = async (tx) => {
    const receipt = await tx.wait();
    return (await ethers.provider.getBlock(receipt.blockNumber)).timestamp;
  };

  beforeEach(async function () {
    [seller, buyer, other] = await ethers.getSigners();
    const DocumentStorage = await ethers.getContractFactory("DocumentStorage");
    documentStorage = await DocumentStorage.deploy();
    await documentStorage.deployed();

    await documentStorage.connect(seller).storeDocumentWithLease(ipfsHash, price, "meta", 30 * DAY);
  });

  it("ends the buyer's access when the lease expires", async function () {
    await buy();
    expect(await documentStorage.hasAccess(ipfsHash, buyer.address)).to.equal(true);

    await skip(31 * DAY);
    expect(await documentStorage.hasAccess(ipfsHash, buyer.address)).to.equal(false);
  });

  it("emits the new expiry on purchase", async function () {
    const tx = await buy();
    const lease = await documentStorage.leases(ipfsHash, buyer.address);

    await expect(tx)
      .to.emit(documentStorage, "LeaseUpdated")
      .withArgs(buyer.address, ipfsHash, lease.expiresAt);
  });

  it("refunds the unused part when the owner revokes", async function () {
    await buy();
    const lease = await documentStorage.leases(ipfsHash, buyer.address);
    await skip(10 * DAY);

    const tx = await documentStorage.connect(seller).revokeLease(ipfsHash, buyer.address);
    const left = lease.expiresAt.toNumber() - (await timestampOf(tx));
    const refund = price.mul(left).div(30 * DAY);

    expect(await documentStorage.earnings(buyer.address)).to.equal(refund);
    expect(await documentStorage.earnings(seller.address)).to.equal(price.sub(refund));
    expect(await documentStorage.hasAccess(ipfsHash, buyer.address)).to.equal(false);
  });

  it("rounds the refund down so every wei stays accounted for", async function () {
    await documentStorage.connect(seller).storeDocumentWithLease("QmOddPrice", 7, "meta", 30 * DAY);
    await documentStorage.connect(buyer).purchaseLease("QmOddPrice", 30 * DAY, { value: 7 });
    await skip(10 * DAY);

    await documentStorage.connect(seller).revokeLease("QmOddPrice", buyer.address);

    const refund = await documentStorage.earnings(buyer.address);
    expect(refund).to.equal(4);
    expect(refund.add(await documentStorage.earnings(seller.address))).to.equal(7);
  });

  it("lets the buyer withdraw a refund like any other earnings", async function () {
    await buy();
    await skip(10 * DAY);
    await documentStorage.connect(seller).revokeLease(ipfsHash, buyer.address);
    const refund = await documentStorage.earnings(buyer.address);

    await expect(documentStorage.connect(buyer).withdrawEarnings())
      .to.emit(documentStorage, "WithdrawalSuccess")
      .withArgs(buyer.address, refund);
  });

  it("only lets the owner revoke, and refunds nothing once the lease has expired", async function () {
    await buy();
    await expect(
      documentStorage.connect(buyer).revokeLease(ipfsHash, buyer.address)
    ).to.be.revertedWith("Only owner can revoke");

    await skip(31 * DAY);
    await expect(documentStorage.connect(seller).revokeLease(ipfsHash, buyer.address))
      .to.emit(documentStorage, "LeaseRevoked")
      .withArgs(seller.address, buyer.address, ipfsHash, 0);
    expect(await documentStorage.earnings(seller.address)).to.equal(price);
    expect((await documentStorage.leases(ipfsHash, buyer.address)).paid).to.equal(0);
  });

  it("keeps the buyer's access when the owner can't cover the refund", async function () {
    await buy();
    await documentStorage.connect(seller).withdrawEarnings();

    await expect(
      documentStorage.connect(seller).revokeLease(ipfsHash, buyer.address)
    ).to.be.revertedWith("Owner balance too low");
    expect(await documentStorage.hasPurchased(ipfsHash, buyer.address)).to.equal(true);
  });

  it("renews from the current expiry and refunds at the average rate", async function () {
    await buy();
    const first = await documentStorage.leases(ipfsHash, buyer.address);
    await skip(10 * DAY);
    await buy();

    const lease = await documentStorage.leases(ipfsHash, buyer.address);
    expect(lease.expiresAt).to.equal(first.expiresAt.add(30 * DAY));
    expect(lease.paid).to.equal(price.mul(2));

    await skip(10 * DAY);
    const tx = await documentStorage.connect(seller).revokeLease(ipfsHash, buyer.address);
    const left = lease.expiresAt.toNumber() - (await timestampOf(tx));

    expect(await documentStorage.earnings(buyer.address)).to.equal(
      price
        .mul(2)
        .mul(left)
        .div(60 * DAY)
    );
  });

  it("starts a fresh lease when buying again after expiry", async function () {
    await buy();
    await skip(31 * DAY);
    await buy();

    const lease = await documentStorage.leases(ipfsHash, buyer.address);
    expect(lease.paid).to.equal(price);
    expect(lease.totalDuration).to.equal(30 * DAY);
  });

  it("rejects purchaseLease if the owner changed the duration first", async function () {
    await documentStorage.connect(seller).setLeaseDuration(ipfsHash, 1 * DAY);

    await expect(
      documentStorage.connect(buyer).purchaseLease(ipfsHash, 30 * DAY, { value: price })
    ).to.be.revertedWith("Terms changed");
    await documentStorage.connect(buyer).purchaseLease(ipfsHash, 1 * DAY, { value: price });
    expect(await documentStorage.hasPurchased(ipfsHash, buyer.address)).to.equal(true);
  });

  it("lists a document with its lease length in one transaction", async function () {
    const tx = await documentStorage
      .connect(seller)
      .storeDocumentWithLease("QmOneTx", price, "meta", 7 * DAY);

    await expect(tx).to.emit(documentStorage, "DocumentStored");
    await expect(tx)
      .to.emit(documentStorage, "LeaseDurationSet")
      .withArgs(seller.address, "QmOneTx", 7 * DAY);
    expect(await documentStorage.leaseDuration(ethers.utils.id("QmOneTx"))).to.equal(7 * DAY);
  });

  it("only sells permanent access through purchaseDocument", async function () {
    await expect(
      documentStorage.connect(buyer).purchaseDocument(ipfsHash, { value: price })
    ).to.be.revertedWith("Use purchaseLease");

    await documentStorage.connect(seller).storeDocument("QmPermanent", price, "meta");
    await documentStorage.connect(buyer).purchaseDocument("QmPermanent", { value: price });
    expect((await documentStorage.leases("QmPermanent", buyer.address)).expiresAt).to.equal(0);
  });

  it("only lets the owner set the duration", async function () {
    await expect(documentStorage.connect(other).setLeaseDuration(ipfsHash, DAY)).to.be.revertedWith(
      "Only owner can set duration"
    );
  });

  it("rejects a duration too big for the lease fields", async function () {
    const tooBig = ethers.BigNumber.from(2).pow(32);

    await expect(
      documentStorage.connect(seller).setLeaseDuration(ipfsHash, tooBig)
    ).to.be.revertedWith("Duration too large");
  });

  it("rejects a price too big for the lease fields", async function () {
    const hugePrice = ethers.BigNumber.from(2).pow(128);
    await documentStorage.connect(seller).storeDocument("QmHugePrice", hugePrice, "meta");
    await network.provider.send("hardhat_setBalance", [
      buyer.address,
      ethers.utils.hexValue(hugePrice.mul(2)),
    ]);

    await expect(
      documentStorage.connect(buyer).purchaseDocument("QmHugePrice", { value: hugePrice })
    ).to.be.revertedWith("Price too large");
  });

  it("emits the owner's changes with their arguments", async function () {
    await expect(documentStorage.connect(seller).setLeaseDuration(ipfsHash, 7 * DAY))
      .to.emit(documentStorage, "LeaseDurationSet")
      .withArgs(seller.address, ipfsHash, 7 * DAY);

    await documentStorage.connect(seller).setLeaseDuration(ipfsHash, 30 * DAY);
    await buy();
    await skip(10 * DAY);
    const tx = await documentStorage.connect(seller).revokeLease(ipfsHash, buyer.address);
    const refund = await documentStorage.earnings(buyer.address);

    await expect(tx)
      .to.emit(documentStorage, "LeaseRevoked")
      .withArgs(seller.address, buyer.address, ipfsHash, refund);
  });

  it("only changes a timed length and doesnt charge a permanent buyer for a lease", async function () {
    await expect(documentStorage.connect(seller).setLeaseDuration(ipfsHash, 0)).to.be.revertedWith(
      "Set the length when listing"
    );
    await documentStorage.connect(seller).storeDocument("QmPermanent", price, "meta");
    await documentStorage.connect(buyer).purchaseDocument("QmPermanent", { value: price });
    await expect(
      documentStorage.connect(seller).setLeaseDuration("QmPermanent", 30 * DAY)
    ).to.be.revertedWith("Set the length when listing");

    // listing the hash again with a lease doesnt shorten an old permanent purchase or charge for it
    await documentStorage.connect(seller).deleteDocument("QmPermanent");
    await documentStorage
      .connect(seller)
      .storeDocumentWithLease("QmPermanent", price, "meta", 30 * DAY);
    await expect(
      documentStorage.connect(buyer).purchaseLease("QmPermanent", 30 * DAY, { value: price })
    ).to.be.revertedWith("Already permanent");

    const lease = await documentStorage.leases("QmPermanent", buyer.address);
    expect(lease.expiresAt).to.equal(0);
    expect(lease.paid).to.equal(price);
  });

  it("takes purchaseLease with duration 0 as a normal permanent purchase", async function () {
    await documentStorage.connect(seller).storeDocument("QmPermanent", price, "meta");
    await documentStorage.connect(buyer).purchaseLease("QmPermanent", 0, { value: price });

    expect((await documentStorage.leases("QmPermanent", buyer.address)).expiresAt).to.equal(0);
    expect(await documentStorage.hasPurchased("QmPermanent", buyer.address)).to.equal(true);
  });

  it("blocks delete while a lease is active and allows it after expiry", async function () {
    await buy();
    await expect(documentStorage.connect(seller).deleteDocument(ipfsHash)).to.be.revertedWith(
      "Leases still active"
    );

    await skip(31 * DAY);
    await documentStorage.connect(seller).deleteDocument(ipfsHash);
    expect(await documentStorage.documentOwners(ethers.utils.id(ipfsHash))).to.equal(
      ethers.constants.AddressZero
    );
  });

  it("allows delete once the last active lease is revoked", async function () {
    // buying again after expiry reuses the same lease, so it must not be counted twice
    await buy();
    await skip(31 * DAY);
    await buy();
    await documentStorage.connect(other).purchaseLease(ipfsHash, 30 * DAY, { value: price });

    await documentStorage.connect(seller).revokeLease(ipfsHash, buyer.address);
    await expect(documentStorage.connect(seller).deleteDocument(ipfsHash)).to.be.revertedWith(
      "Leases still active"
    );

    await documentStorage.connect(seller).revokeLease(ipfsHash, other.address);
    await documentStorage.connect(seller).deleteDocument(ipfsHash);
  });

  it("lets the owner clear an expired lease so a revoked longer one doesn't hold up delete", async function () {
    await documentStorage.connect(seller).setLeaseDuration(ipfsHash, 1 * DAY);
    await buy();
    await documentStorage.connect(seller).setLeaseDuration(ipfsHash, 30 * DAY);
    await documentStorage.connect(other).purchaseLease(ipfsHash, 30 * DAY, { value: price });
    await documentStorage.connect(seller).revokeLease(ipfsHash, other.address);
    await skip(2 * DAY);

    await expect(documentStorage.connect(seller).deleteDocument(ipfsHash)).to.be.revertedWith(
      "Leases still active"
    );
    await documentStorage.connect(seller).revokeLease(ipfsHash, buyer.address);
    await documentStorage.connect(seller).deleteDocument(ipfsHash);
  });

  it("clears expired leases in one call so a revoked longer lease doesnt keep delete blocked", async function () {
    await buy();
    await documentStorage.connect(other).purchaseLease(ipfsHash, 30 * DAY, { value: price });
    await documentStorage.connect(other).purchaseLease(ipfsHash, 30 * DAY, { value: price });
    await documentStorage.connect(seller).revokeLease(ipfsHash, other.address);
    await skip(31 * DAY);
    await expect(documentStorage.connect(seller).deleteDocument(ipfsHash)).to.be.revertedWith(
      "Leases still active"
    );

    await expect(documentStorage.connect(seller).clearExpiredLeases(ipfsHash, [buyer.address]))
      .to.emit(documentStorage, "LeaseRevoked")
      .withArgs(seller.address, buyer.address, ipfsHash, 0);
    await documentStorage.connect(seller).deleteDocument(ipfsHash);
  });

  it("only lets the owner clear, and leaves active leases and non buyers alone", async function () {
    await documentStorage.connect(other).purchaseLease(ipfsHash, 30 * DAY, { value: price });
    await skip(31 * DAY);
    await buy();
    const list = [buyer.address, other.address, seller.address, other.address];

    await expect(
      documentStorage.connect(buyer).clearExpiredLeases(ipfsHash, list)
    ).to.be.revertedWith("Only owner can clear");

    await documentStorage.connect(seller).clearExpiredLeases(ipfsHash, list);
    expect((await documentStorage.leases(ipfsHash, other.address)).paid).to.equal(0);
    expect(await documentStorage.hasAccess(ipfsHash, buyer.address)).to.equal(true);
    expect((await documentStorage.docLeases(ethers.utils.id(ipfsHash))).open).to.equal(1);
  });

  it("stops counting a timed lease once it is bought again as permanent", async function () {
    await buy();
    await skip(31 * DAY);
    await documentStorage.connect(seller).deleteDocument(ipfsHash);
    await documentStorage.connect(seller).storeDocument(ipfsHash, price, "meta");
    await documentStorage.connect(buyer).purchaseDocument(ipfsHash, { value: price });

    expect((await documentStorage.leases(ipfsHash, buyer.address)).expiresAt).to.equal(0);
    expect((await documentStorage.docLeases(ethers.utils.id(ipfsHash))).open).to.equal(0);
    expect(await documentStorage.hasAccess(ipfsHash, buyer.address)).to.equal(true);
  });

  it("still blocks delete for a lease bought after the hash was listed again", async function () {
    await buy();
    await skip(31 * DAY);
    await documentStorage.connect(seller).deleteDocument(ipfsHash);

    await documentStorage
      .connect(other)
      .storeDocumentWithLease(ipfsHash, price, "new owner", 30 * DAY);
    await buy();

    await expect(documentStorage.connect(other).deleteDocument(ipfsHash)).to.be.revertedWith(
      "Leases still active"
    );
  });

  it("clears the duration when the document is deleted", async function () {
    expect(await documentStorage.leaseDuration(ethers.utils.id(ipfsHash))).to.equal(30 * DAY);

    await documentStorage.connect(seller).deleteDocument(ipfsHash);
    await documentStorage.connect(seller).storeDocument(ipfsHash, price, "meta");

    expect(await documentStorage.leaseDuration(ethers.utils.id(ipfsHash))).to.equal(0);
  });
});
