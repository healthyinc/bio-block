const request = require("supertest");
const { expect } = require("chai");
const multer = require("multer");
const app = require("../../server");
const { createUploadErrorHandler } = require("../../middleware/uploadErrorHandler");

describe("Upload route error handling", function () {
  it("should return 400 instead of 500 when uploading unsupported file types to /api/quality/profile", async function () {
    const res = await request(app)
      .post("/api/quality/profile")
      .attach("file", Buffer.from("not a spreadsheet"), "notes.txt");

    expect(res.status).to.equal(400);
    expect(res.body.error).to.include("Only spreadsheet files");
  });

  it("should return 400 instead of 500 when uploading unsupported file types to /api/anonymize", async function () {
    const res = await request(app)
      .post("/api/anonymize")
      .attach("file", Buffer.from("not a spreadsheet"), "notes.txt");

    expect(res.status).to.equal(400);
    expect(res.body.error).to.include("Only spreadsheet files");
  });

  it("should map LIMIT_FILE_SIZE to 413, MulterError to 400, and forward unknown errors", function () {
    const handler = createUploadErrorHandler("Too large");

    const makeRes = () => ({
      statusCode: null,
      body: null,
      status(code) {
        this.statusCode = code;
        return this;
      },
      json(payload) {
        this.body = payload;
        return this;
      },
    });

    const res413 = makeRes();
    handler({ code: "LIMIT_FILE_SIZE" }, {}, res413, () => {
      throw new Error("next should not be called");
    });
    expect(res413.statusCode).to.equal(413);
    expect(res413.body).to.deep.equal({ error: "Too large" });

    const res400 = makeRes();
    handler(new multer.MulterError("LIMIT_UNEXPECTED_FILE", "wrongField"), {}, res400, () => {
      throw new Error("next should not be called");
    });
    expect(res400.statusCode).to.equal(400);
    expect(res400.body.error).to.be.a("string");

    let forwarded = null;
    const unknown = new Error("Unexpected failure");
    handler(unknown, {}, makeRes(), (err) => {
      forwarded = err;
    });
    expect(forwarded).to.equal(unknown);
  });
});
