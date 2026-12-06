const path = require("path");
const axios = require("axios");
const FormData = require("form-data");
const XLSX = require("xlsx");

const sanitizePreviewFileName = (name, fallback = "document.pdf") => {
  const base = path.basename(String(name || fallback));
  return base.replace(/["\r\n/\\]/g, "_") || fallback;
};

// Get the Python backend URL from environment variables, with a fallback
const PYTHON_BACKEND_URL = process.env.REACT_APP_PYTHON_BACKEND_URL || "http://localhost:3002";

exports.getImagePreview = async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ message: "No file uploaded." });
  }

  try {
    // 1. Create a new FormData object to send to the Python backend
    const form = new FormData();

    // 2. Append the file buffer from multer
    // We must pass the original filename and content type
    form.append("file", req.file.buffer, {
      filename: req.file.originalname,
      contentType: req.file.mimetype,
    });

    // 3. Make the POST request to the Python /simple_preview endpoint
    const response = await axios.post(`${PYTHON_BACKEND_URL}/simple_preview`, form, {
      headers: {
        ...form.getHeaders(), // This sets the 'Content-Type: multipart/form-data' correctly
      },
      responseType: "arraybuffer", // Get the image back as raw data (a buffer)
    });

    // 4. Send the anonymized image data back to the React frontend
    // Determine content type from response or file mimetype
    const contentType =
      response.headers["content-type"] ||
      response.headers["Content-Type"] ||
      req.file.mimetype ||
      "image/jpeg"; // Default fallback

    res.set("Content-Type", contentType);
    res.send(response.data);
  } catch (error) {
    console.error("Error in image preview proxy:", error.message);
    console.error("Full error:", error);

    // Provide more detailed error information
    if (error.response) {
      // The request was made and the server responded with a status code
      // that falls out of the range of 2xx
      console.error("Response status:", error.response.status);
      console.error("Response data:", error.response.data);
      res.status(error.response.status || 500).json({
        message: "Error generating image preview.",
        detail: error.response.data || error.message,
      });
    } else if (error.request) {
      // The request was made but no response was received
      console.error("No response received from Python backend");
      res.status(503).json({
        message: "Python backend is not responding. Please check if it is running.",
        detail: error.message,
      });
    } else {
      // Something happened in setting up the request that triggered an Error
      res.status(500).json({
        message: "Error generating image preview.",
        detail: error.message,
      });
    }
  }
};

exports.getSpreadsheetPreview = async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ message: "No file uploaded." });
  }

  let workbook;
  try {
    workbook = XLSX.read(req.file.buffer, {
      type: "buffer",
      cellDates: true,
      cellNF: false,
      cellText: false,
    });
  } catch (error) {
    console.error("Error parsing spreadsheet for preview:", error.message);
    return res.status(400).json({ message: "Invalid or unreadable spreadsheet file." });
  }

  try {
    const firstSheetName = workbook.SheetNames[0];
    if (!firstSheetName) {
      return res.json({
        fileName: req.file.originalname,
        headers: [],
        data: [],
        totalRows: 0,
        previewRows: 0,
        sheetName: null,
        message: "Preview showing first 0 of 0 rows (0.0%)",
      });
    }

    const worksheet = workbook.Sheets[firstSheetName];
    const jsonData = XLSX.utils.sheet_to_json(worksheet, { header: 1 });

    if (jsonData.length === 0) {
      return res.json({
        fileName: req.file.originalname,
        headers: [],
        data: [],
        totalRows: 0,
        previewRows: 0,
        sheetName: firstSheetName,
        message: "Preview showing first 0 of 0 rows (0.0%)",
      });
    }

    const headers = jsonData[0] || [];
    const dataRows = jsonData.slice(1) || [];

    // Cap preview rows to available rows (5% of rows, min 5 when >=5 rows exist, max 50)
    const totalRows = dataRows.length;
    const previewRows =
      totalRows === 0 ? 0 : Math.min(totalRows, Math.max(5, Math.ceil(totalRows * 0.05)));
    const previewData = dataRows.slice(0, previewRows);
    const percentage = totalRows === 0 ? "0.0" : ((previewRows / totalRows) * 100).toFixed(1);

    return res.json({
      fileName: req.file.originalname,
      headers: headers,
      data: previewData,
      totalRows: totalRows,
      previewRows: previewRows,
      sheetName: firstSheetName,
      message: `Preview showing first ${previewRows} of ${totalRows} rows (${percentage}%)`,
    });
  } catch (error) {
    console.error("Error generating spreadsheet preview:", error.message);
    res.status(500).json({ message: "Error generating spreadsheet preview." });
  }
};

exports.getPdfPreview = async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ message: "No file uploaded." });
  }

  try {
    const safeName = sanitizePreviewFileName(req.file.originalname, "document.pdf");
    // For PDF preview, we simply return the PDF file as-is for browser display
    // The browser will handle rendering it in an iframe or embed tag
    res.set("Content-Type", "application/pdf");
    res.set("Content-Disposition", `inline; filename="${safeName}"`);
    res.send(req.file.buffer);
  } catch (error) {
    console.error("Error generating PDF preview:", error.message);
    res.status(500).json({ message: "Error generating PDF preview." });
  }
};

exports.getDicomPreview = async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ message: "No file uploaded." });
  }

  try {
    // 1. Create a new FormData object to send to the Python backend
    const form = new FormData();

    // 2. Append the file buffer from multer
    form.append("file", req.file.buffer, {
      filename: req.file.originalname,
      contentType: req.file.mimetype,
    });

    // 3. Make the POST request to the Python /preview_dicom endpoint
    const response = await axios.post(`${PYTHON_BACKEND_URL}/preview_dicom`, form, {
      headers: {
        ...form.getHeaders(),
      },
      responseType: "arraybuffer",
    });

    // 4. Send the converted image data back to the React frontend
    res.set("Content-Type", response.headers["content-type"] || "image/png");
    res.send(response.data);
  } catch (error) {
    console.error("Error in DICOM preview proxy:", error.message);
    res.status(500).json({ message: "Error generating DICOM preview." });
  }
};
