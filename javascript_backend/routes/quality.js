const express = require("express");
const router = express.Router();
const qualityController = require("../controllers/qualityController");
const { createUploadErrorHandler } = require("../middleware/uploadErrorHandler");

// Route for dataset quality profiling
router.post(
  "/profile",
  qualityController.upload.single("file"),
  qualityController.analyzeDatasetQuality
);

router.use(createUploadErrorHandler("File too large. Maximum size is 10GB."));

module.exports = router;
