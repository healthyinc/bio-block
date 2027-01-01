const request = require("supertest");
const { expect } = require("chai");
const XLSX = require("xlsx");
const app = require("../../server");

function previewSpreadsheet(rowCount) {
  const rows = [["patient_id", "age"]];
  for (let i = 1; i <= rowCount; i++) rows.push([`P${i}`, i]);

  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(rows), "Sheet1");
  const buffer = XLSX.write(workbook, { type: "buffer", bookType: "xlsx" });

  return request(app).post("/api/preview/spreadsheet").attach("file", buffer, "data.xlsx");
}

describe("POST /api/preview/spreadsheet", function () {
  for (const { total, shown, percent } of [
    { total: 2, shown: 2, percent: "100.0" },
    { total: 5, shown: 5, percent: "100.0" },
    { total: 200, shown: 10, percent: "5.0" },
    { total: 5000, shown: 50, percent: "1.0" },
  ]) {
    it(`reports ${shown} preview rows for a file with ${total} rows`, async function () {
      const res = await previewSpreadsheet(total);

      expect(res.status).to.equal(200);
      expect(res.body.totalRows).to.equal(total);
      expect(res.body.previewRows).to.equal(shown);
      expect(res.body.data).to.have.lengthOf(shown);
      expect(res.body.message).to.equal(
        `Preview showing first ${shown} of ${total} rows (${percent}%)`
      );
    });
  }

  it("returns the headers and no message for a file without data rows", async function () {
    const res = await previewSpreadsheet(0);

    expect(res.status).to.equal(200);
    expect(res.body.headers).to.deep.equal(["patient_id", "age"]);
    expect(res.body.totalRows).to.equal(0);
    expect(res.body.previewRows).to.equal(0);
    expect(res.body.data).to.deep.equal([]);
    expect(res.body).to.not.have.property("message");
  });
});
