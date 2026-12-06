const express = require("express");
const router = express.Router();
const { anonymizeFile, upload } = require("../controllers/anonymizeController");
const { createUploadErrorHandler } = require("../middleware/uploadErrorHandler");

// POST /api/anonymize - Anonymize Excel files
router.post("/", upload.single("file"), anonymizeFile);

// Error handling for multer
router.use(createUploadErrorHandler("File too large. Maximum size is 20MB."));

module.exports = router;
