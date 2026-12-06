const fs = require("fs");
const os = require("os");
const path = require("path");
const { Worker } = require("worker_threads");
const { expect } = require("chai");
const request = require("supertest");
const app = require("../../server");
const { sanitizeFileName } = require("../../controllers/anonymizeController");

describe("Anonymize controller failure handling and filename sanitization", function () {
  this.timeout(15000);

  let originalPostMessage;

  beforeEach(function () {
    originalPostMessage = Worker.prototype.postMessage;
  });

  afterEach(function () {
    Worker.prototype.postMessage = originalPostMessage;
  });

  it("should respond with 500 and clean up temp file when worker exits unexpectedly before replying", async function () {
    const beforeFiles = new Set(fs.readdirSync(os.tmpdir()));

    Worker.prototype.postMessage = function () {
      const worker = this;
      setImmediate(async () => {
        await worker.terminate();
      });
    };

    const csv = Buffer.from("Patient ID,Score\nP1,10\n");
    const res = await request(app).post("/api/anonymize").attach("file", csv, "crash_test.csv");

    expect(res.status).to.equal(500);
    expect(res.body).to.have.property("error");

    await new Promise((r) => setTimeout(r, 100));
    const leaked = fs
      .readdirSync(os.tmpdir())
      .filter((name) => !beforeFiles.has(name) && name.includes("crash_test.csv"));
    expect(leaked).to.deep.equal([]);
  });

  it("should send only one error response if worker emits both error and exit", async function () {
    Worker.prototype.postMessage = function () {
      const worker = this;
      setImmediate(async () => {
        worker.emit("error", new Error("Simulated worker failure"));
        await worker.terminate();
      });
    };

    const csv = Buffer.from("Patient ID,Score\nP1,10\n");
    const res = await request(app).post("/api/anonymize").attach("file", csv, "double_err.csv");

    expect(res.status).to.equal(500);
    expect(res.body).to.have.property("error");
  });

  it("should strip path traversal and quote characters from Content-Disposition filename", async function () {
    expect(sanitizeFileName('../evil"quote\r\n.csv')).to.equal("evil_quote__.csv");
    expect(sanitizeFileName("..\\..\\secret.xlsx")).to.equal("secret.xlsx");

    const csv = Buffer.from("Patient ID,Score\nP1,10\n");
    const res = await request(app)
      .post("/api/anonymize")
      .attach("file", csv, { filename: "../nested/report.csv", contentType: "text/csv" });

    expect(res.status).to.equal(200);
    const disposition = res.headers["content-disposition"];
    expect(disposition).to.include('filename="phi_anonymized_report.csv"');
    expect(disposition).to.not.include("..");
  });
});
