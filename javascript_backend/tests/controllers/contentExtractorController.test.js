const { expect } = require("chai");
const XLSX = require("xlsx");
const ContentExtractor = require("../../controllers/contentExtractorController");

describe("ContentExtractor Controller", function () {
  describe("extractSpreadsheetContent", function () {
    it("should handle sparse/empty rows without crashing and preserve 0/false values", function () {
      const wb = { SheetNames: ["Sheet1"], Sheets: { Sheet1: {} } };
      // Simulate a missing sparse row entry from SheetJS
      const origSheetToJson = XLSX.utils.sheet_to_json;
      XLSX.utils.sheet_to_json = () => [
        ["Patient", "DosageMg", "Flag", "Diagnosis"],
        ["WID_1234abcd", 0, false, "Asthma"],
        undefined,
        ["WID_5678efgh", 25, true, "Diabetes"],
      ];

      try {
        const result = ContentExtractor.extractSpreadsheetContent(wb, "Clinical Study");
        expect(result).to.include("Dataset: Clinical Study");
        expect(result).to.include("DosageMg: 0");
        expect(result).to.include("Flag: false");
        expect(result).to.include("Diagnosis: Asthma");
        expect(result).to.not.include("WID_1234abcd");
        expect(result).to.include("Row 3: DosageMg: 25; Flag: true; Diagnosis: Diabetes");
      } finally {
        XLSX.utils.sheet_to_json = origSheetToJson;
      }
    });
  });

  describe("extractCSVContent", function () {
    it("should parse CRLF line endings and quoted commas without shifting columns", function () {
      const csv =
        'Patient,Location,Score\r\nWID_00001111,"Anchorage, AK",0\r\n"Jane ""JJ"" Doe",Fairbanks,95\r\n';
      const result = ContentExtractor.extractCSVContent(csv, "Alaska Cohort");

      expect(result).to.include("Columns: Patient, Location, Score");
      expect(result).to.include("Row 1: Location: Anchorage, AK; Score: 0");
      expect(result).to.not.include("WID_00001111");
      expect(result).to.include('Row 2: Patient: Jane "JJ" Doe; Location: Fairbanks; Score: 95');
    });

    it("should return empty string for empty or whitespace CSV input", function () {
      expect(ContentExtractor.extractCSVContent("", "Empty")).to.equal("");
      expect(ContentExtractor.extractCSVContent("   \r\n  ", "Empty")).to.equal("");
    });
  });
});
