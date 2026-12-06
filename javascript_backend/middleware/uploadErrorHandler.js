const multer = require("multer");

/**
 * Create an Express error-handling middleware for multer upload routes.
 * Maps file-size limit violations to 413 and file-filter / multer validation
 * errors to 400 instead of letting them fall through to 500.
 */
function createUploadErrorHandler(maxSizeMessage) {
  return (error, req, res, next) => {
    if (!error) return next();

    if (error.code === "LIMIT_FILE_SIZE") {
      return res.status(413).json({
        error: maxSizeMessage,
      });
    }

    if (
      error instanceof multer.MulterError ||
      (typeof error.message === "string" && error.message.startsWith("Only spreadsheet files"))
    ) {
      return res.status(400).json({
        error: error.message,
      });
    }

    return next(error);
  };
}

module.exports = { createUploadErrorHandler };
