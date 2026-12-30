const request = require("supertest");
const { expect } = require("chai");
const XLSX = require("xlsx");
const app = require("../../server");
const { inferType } = require("../../controllers/qualityController");

function createXlsxBuffer(rows) {
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet(rows);
  XLSX.utils.book_append_sheet(wb, ws, "Sheet1");
  return XLSX.write(wb, { bookType: "xlsx", type: "buffer" });
}

describe("Quality Controller Type Inference", function () {
  describe("inferType", function () {
    it("should classify booleans and boolean strings as boolean", function () {
      expect(inferType(true)).to.equal("boolean");
      expect(inferType(false)).to.equal("boolean");
      expect(inferType("true")).to.equal("boolean");
      expect(inferType("FALSE")).to.equal("boolean");
    });

    it("should classify Date objects and standard date strings as date", function () {
      expect(inferType(new Date(Date.UTC(2025, 0, 15)))).to.equal("date");
      expect(inferType("2025-01-15")).to.equal("date");
      expect(inferType("2025-01-15T10:30:00Z")).to.equal("date");
      expect(inferType("01/15/2025")).to.equal("date");
    });

    it("should classify whitespace-only strings and non-finite values as empty", function () {
      expect(inferType("")).to.equal("empty");
      expect(inferType("   ")).to.equal("empty");
      expect(inferType("\t\n")).to.equal("empty");
      expect(inferType(null)).to.equal("empty");
      expect(inferType(undefined)).to.equal("empty");
      expect(inferType(new Date("invalid"))).to.equal("empty");
    });

    it("should not misclassify hyphenated text or negative numbers as dates", function () {
      expect(inferType("item-1")).to.equal("text");
      expect(inferType("patient-42")).to.equal("text");
      expect(inferType("-5")).to.equal("number");
      expect(inferType(" 42.5 ")).to.equal("number");
    });
  });

  describe("POST /api/quality/profile", function () {
    it("should classify boolean, Excel Date, whitespace-missing, and hyphenated text columns accurately", async function () {
      const buffer = createXlsxBuffer([
        ["Active", "VisitDate", "Score", "Notes"],
        [true, new Date(Date.UTC(2025, 0, 15)), 10, "item-1"],
        [false, new Date(Date.UTC(2025, 0, 20)), "   ", "item-2"],
        [true, new Date(Date.UTC(2025, 0, 25)), 30, "item-3"],
      ]);

      const res = await request(app)
        .post("/api/quality/profile")
        .attach("file", buffer, "typed.xlsx");

      expect(res.status).to.equal(200);
      const cols = res.body.report.sheets[0].columns;
      const byName = Object.fromEntries(cols.map((c) => [c.name, c]));

      expect(byName.Active.inferredType).to.equal("boolean");
      expect(byName.Active).to.not.have.property("statistics");

      expect(byName.VisitDate.inferredType).to.equal("date");
      expect(byName.VisitDate).to.not.have.property("statistics");

      expect(byName.Score.inferredType).to.equal("number");
      expect(byName.Score.missingCount).to.equal(1);
      expect(byName.Score.statistics).to.deep.include({
        min: 10,
        max: 30,
        mean: 20,
        count: 2,
      });

      expect(byName.Notes.inferredType).to.equal("text");
    });
  });
});
