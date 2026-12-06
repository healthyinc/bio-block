const request = require("supertest");
const { expect } = require("chai");
const XLSX = require("xlsx");
const app = require("../../server");

function makeXlsx(rows) {
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet(rows);
  XLSX.utils.book_append_sheet(wb, ws, "Sheet1");
  return XLSX.write(wb, { bookType: "xlsx", type: "buffer" });
}

describe("Preview Controller", function () {
  describe("POST /api/preview/spreadsheet", function () {
    it("should return 0 previewRows and 0.0% for header-only spreadsheets instead of Infinity%", async function () {
      const buf = makeXlsx([["PatientID", "Diagnosis"]]);
      const res = await request(app)
        .post("/api/preview/spreadsheet")
        .attach("file", buf, "headers_only.xlsx");

      expect(res.status).to.equal(200);
      expect(res.body.totalRows).to.equal(0);
      expect(res.body.previewRows).to.equal(0);
      expect(res.body.data).to.deep.equal([]);
      expect(res.body.message).to.equal("Preview showing first 0 of 0 rows (0.0%)");
    });

    it("should cap previewRows to totalRows when fewer than 5 data rows exist", async function () {
      const buf = makeXlsx([
        ["PatientID", "Score"],
        ["P1", 10],
        ["P2", 20],
      ]);
      const res = await request(app)
        .post("/api/preview/spreadsheet")
        .attach("file", buf, "small.xlsx");

      expect(res.status).to.equal(200);
      expect(res.body.totalRows).to.equal(2);
      expect(res.body.previewRows).to.equal(2);
      expect(res.body.data).to.have.lengthOf(2);
      expect(res.body.message).to.equal("Preview showing first 2 of 2 rows (100.0%)");
    });

    it("should return 5% capped between 5 and 50 rows for larger spreadsheets", async function () {
      const rows = [["ID", "Val"]];
      for (let i = 1; i <= 200; i++) {
        rows.push([`P${i}`, i]);
      }
      const buf = makeXlsx(rows);
      const res = await request(app)
        .post("/api/preview/spreadsheet")
        .attach("file", buf, "large.xlsx");

      expect(res.status).to.equal(200);
      expect(res.body.totalRows).to.equal(200);
      expect(res.body.previewRows).to.equal(10);
      expect(res.body.data).to.have.lengthOf(10);
      expect(res.body.message).to.equal("Preview showing first 10 of 200 rows (5.0%)");
    });

    it("should return 400 for corrupt or unreadable spreadsheet buffers", async function () {
      const corrupt = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(128, 9)]);
      const res = await request(app)
        .post("/api/preview/spreadsheet")
        .attach("file", corrupt, "corrupt.xlsx");

      expect(res.status).to.equal(400);
      expect(res.body.message).to.include("Invalid");
    });
  });

  describe("POST /api/preview/pdf", function () {
    it("should sanitize path traversal from Content-Disposition filename", async function () {
      const pdfBytes = Buffer.from("%PDF-1.4\n%test\n");
      const res = await request(app)
        .post("/api/preview/pdf")
        .attach("file", pdfBytes, { filename: "../../secret.pdf", contentType: "application/pdf" });

      expect(res.status).to.equal(200);
      expect(res.headers["content-disposition"]).to.equal('inline; filename="secret.pdf"');
    });
  });
});
