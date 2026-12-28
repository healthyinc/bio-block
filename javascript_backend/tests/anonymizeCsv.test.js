const request = require("supertest");
const { expect } = require("chai");
const XLSX = require("xlsx");
const app = require("../server");

const assayCsv = "assay_code,measurement\n000123,7\n123,8";
const endpoint = "/api/anonymize";

function previewUpload(contents, filename) {
  return request(app)
    .post(endpoint)
    .attach("file", Buffer.from(contents), filename)
    .field("generatePreview", "true")
    .expect(200);
}

function decodeCsv(text) {
  return text.replace(/^\uFEFF/, "").replace(/\r?\n$/, "");
}

function expectCsvFiles(files, expected) {
  for (const name of ["main", "preview"]) {
    const text = Buffer.from(files[name].data, "base64").toString("utf8");
    expect(decodeCsv(text), name).to.equal(expected);
  }
}

function readMainSheet(files) {
  const buffer = Buffer.from(files.main.data, "base64");
  const workbook = XLSX.read(buffer, { type: "buffer", raw: true });
  return XLSX.utils.sheet_to_json(workbook.Sheets[workbook.SheetNames[0]], { header: 1 });
}

describe("Anonymize CSV value preservation", function () {
  it("preserves distinct assay codes in the full CSV and preview", async function () {
    const res = await previewUpload(assayCsv + "\n", "assays.csv");

    expectCsvFiles(res.body.files, assayCsv);
  });

  it("preserves distinct assay codes in the direct CSV download", async function () {
    const res = await request(app)
      .post(endpoint)
      .attach("file", Buffer.from(assayCsv + "\n"), "assays.csv")
      .expect("Content-Type", /text\/csv/)
      .expect(200);

    expect(decodeCsv(res.text)).to.equal(assayCsv);
  });

  it("preserves zero-padded codes, measurements, and empty fields in their original columns", async function () {
    const header = "assay_code,measurement,note,replicate";
    const csv = [header, "0000,7,,2", '"001",2.50,control,', "012345,,baseline,3"].join("\n");
    const expected = [header, "0000,7,,2", "001,2.5,control,", "012345,,baseline,3"].join("\n");

    const res = await previewUpload(csv, "assays.CSV");

    expectCsvFiles(res.body.files, expected);
  });

  it("keeps CSV date and age transformations when preserving ordinary codes", async function () {
    const header = "assay_code,Admission Date,Age";
    const csv = [header, "000123,2024-06-15,093", "123,2024-06-16,047"].join("\n");
    const expected = [header, "000123,2024,90+", "123,2024,47"].join("\n");

    const res = await previewUpload(csv, "assays.csv");

    expectCsvFiles(res.body.files, expected);
  });

  it("keeps XLSX string and numeric cells in their original types", async function () {
    const rows = [
      ["assay_code", "measurement"],
      ["000123", 7],
      ["123", 2.5],
    ];
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(rows), "Assays");
    const input = XLSX.write(workbook, { bookType: "xlsx", type: "buffer" });

    const res = await previewUpload(input, "assays.xlsx");

    expect(readMainSheet(res.body.files)).to.deep.equal(rows);
  });

  it("keeps TSV upload and output behavior", async function () {
    const res = await previewUpload("assay_code\tmeasurement\nA001\t7\nA002\t2.5\n", "assays.tsv");

    expect(res.body.files.main.contentType).to.equal("text/tab-separated-values");
    expect(readMainSheet(res.body.files)).to.deep.equal([
      ["assay_code", "measurement"],
      ["A001", "7"],
      ["A002", "2.5"],
    ]);
  });
});
