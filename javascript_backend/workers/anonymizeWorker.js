const { parentPort } = require("worker_threads");
const XLSX = require("xlsx");
const crypto = require("crypto");
const { v4: uuidv4 } = require("uuid");

const phiKeywords = [
  "dob",
  "date of birth",
  "address",
  "phone",
  "mobile",
  "email",
  "ssn",
  "social security",
  "mrn",
  "medical record",
  "health plan",
  "license",
  "account number",
  "ip address",
  "device id",
  "biometric",
  "photo",
  "facial",
  "fingerprint",
  "signature",
  "first name",
  "last name",
  "name",
];

// HIPAA Safe Harbor identifiers matched as whole words,
// so "city" never matches "ethnicity" and "age" never matches "percentage"
const safeHarborMaskWords = /\b(zip|zipcode|postal|city|county|fax)\b/;
const dateWord = /\bdate\b/;
const ageWord = /\bage\b/;
const toWords = (lower) => lower.replace(/[_-]+/g, " ");

// Regex patterns to detect PHI in cell content (not just headers)
const PHI_CONTENT_PATTERNS = {
  SSN: /\b\d{3}-\d{2}-\d{4}\b/,
  PHONE: /\b(?:\+?1[-.\s]?)?\(?\d{3}\)?[-.\s]?\d{3}[-.\s]?\d{4}\b/,
  EMAIL: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Z|a-z]{2,}\b/,
  MRN: /\bMRN[-:\s]?\d{4,}\b/i,
  DATE_OF_BIRTH: /\b(?:0[1-9]|1[0-2])[-/](?:0[1-9]|[12]\d|3[01])[-/](?:19|20)\d{2}\b/,
  IP_ADDRESS: /\b(?:\d{1,3}\.){3}\d{1,3}\b/,
  CREDIT_CARD: /\b(?:\d{4}[-\s]?){3}\d{4}\b/,
  DRIVERS_LICENSE: /\b[A-Z]\d{7,14}\b/,
};

/**
 * Scans a cell value against PHI content patterns.
 * Returns true if the cell contains potential PHI.
 */
const cellContainsPHI = (value) => {
  if (typeof value !== "string" || value.length === 0) return false;
  return Object.values(PHI_CONTENT_PATTERNS).some((pattern) => pattern.test(value));
};

const FORMULA_PREFIXES = ["=", "+", "-", "@", "\t", "\r", "\n"];

const sanitizeCellValue = (value) => {
  if (typeof value !== "string" || value.length === 0) return value;
  if (FORMULA_PREFIXES.includes(value[0])) {
    return "'" + value;
  }
  return value;
};

const sanitizeSheetData = (data) => {
  return data.map((row) => row.map((cell) => sanitizeCellValue(cell)));
};

const STUDY_SALT_ENV_VAR = "BIOBLOCK_STUDY_SALT";

// Salted the same way as stable_hash in python_backend/services/text_anonymization.py,
// so a WID can't be reversed by hashing guessed Patient IDs
const generateAnonymizedId = (input, salt) => {
  // Normalize like stable_hash in python_backend, so P0042 and p0042 get the same WID
  const normalized = String(input).trim().toLowerCase();
  const hash = crypto.createHash("sha256").update(`${salt}:PATIENT_ID:${normalized}`).digest("hex");
  return `WID_${hash.substring(0, 8)}`;
};

parentPort.once("message", (workerData) => {
  try {
    const { fileBuffer, walletAddress, generatePreview, originalFileName } = workerData;
    const isPersonalData = !!walletAddress;
    const ext = originalFileName.split(".").pop().toLowerCase();
    const isCsv = ext === "csv";

    const salt = (process.env[STUDY_SALT_ENV_VAR] || "").trim();
    if (!salt) {
      throw new Error(`Anonymization salt is not configured. Set ${STUDY_SALT_ENV_VAR}.`);
    }

    const workbook = XLSX.read(fileBuffer, {
      type: "buffer",
      cellDates: true,
      cellNF: false,
      // For CSV, SheetJS can keep the source field text alongside the typed value.
      cellText: isCsv,
    });

    const allIdentifiers = new Set();
    const sheetColumnRefs = {};

    // First pass: scan for identifiers
    workbook.SheetNames.forEach((name) => {
      const sheet = workbook.Sheets[name];
      const data = XLSX.utils.sheet_to_json(sheet, { header: 1 });
      if (!data.length) return;

      const headers = data[0] || [];
      let pidCol = null;

      headers.forEach((h, i) => {
        if (
          typeof h === "string" &&
          h.toLowerCase().includes("patient") &&
          h.toLowerCase().includes("id")
        ) {
          pidCol = i;
        }
      });

      if (pidCol !== null) {
        for (let i = 1; i < data.length; i++) {
          if (data[i] && data[i][pidCol]) {
            allIdentifiers.add(String(data[i][pidCol]).toLowerCase().trim());
          }
        }
        sheetColumnRefs[name] = { pidCol };
      } else {
        // No ID column, generate UUIDs for rows with content
        for (let i = 1; i < data.length; i++) {
          if (data[i] && data[i].some((c) => c !== undefined && c !== null && c !== "")) {
            allIdentifiers.add(uuidv4());
          }
        }
        sheetColumnRefs[name] = { useUUID: true };
      }
    });

    const sortedIds = Array.from(allIdentifiers).sort();
    const idMap = {};
    sortedIds.forEach((id) => (idMap[id] = generateAnonymizedId(id, salt)));

    const outWb = XLSX.utils.book_new();

    // Second pass: anonymize
    workbook.SheetNames.forEach((name) => {
      const sheet = workbook.Sheets[name];
      let data = XLSX.utils.sheet_to_json(sheet, { header: 1 });

      if (!data.length) {
        XLSX.utils.book_append_sheet(outWb, sheet, name);
        return;
      }

      const headers = data[0] || [];
      const cleanData = data.map((r) => [...r]);

      if (sheetColumnRefs[name]) {
        const { pidCol, useUUID } = sheetColumnRefs[name];
        const maskCols = [];
        const dateCols = [];
        const ageCols = [];

        headers.forEach((h, i) => {
          if (typeof h !== "string") return;
          const lower = h.toLowerCase();
          const isPid = i === pidCol;
          const isPhi = phiKeywords.some(
            (k) => lower.includes(k) || lower.replace(/\s+/g, "").includes(k.replace(/\s+/g, ""))
          );
          const words = toWords(lower);
          if (isPid || isPhi || safeHarborMaskWords.test(words)) maskCols.push(i);
          else if (dateWord.test(words)) dateCols.push(i);
          else if (ageWord.test(words)) ageCols.push(i);
        });

        if (isCsv) {
          const transformedCols = new Set([...maskCols, ...dateCols, ...ageCols]);
          for (let rowIndex = 1; rowIndex < cleanData.length; rowIndex++) {
            const row = cleanData[rowIndex];
            row.forEach((value, columnIndex) => {
              if (typeof value !== "number" || transformedCols.has(columnIndex)) return;
              const address = XLSX.utils.encode_cell({ r: rowIndex, c: columnIndex });
              const sourceText = sheet[address]?.w;
              // Keep any existing content redaction triggered by the typed value.
              if (
                typeof sourceText === "string" &&
                /^0\d+$/.test(sourceText) &&
                !cellContainsPHI(String(value))
              ) {
                row[columnIndex] = sourceText;
              }
            });
          }
        }

        if (useUUID) {
          for (let i = 1; i < cleanData.length; i++) {
            const row = cleanData[i];
            if (row && row.some((c) => c !== undefined && c !== null && c !== "")) {
              const id =
                isPersonalData && walletAddress
                  ? generateAnonymizedId(walletAddress, salt)
                  : generateAnonymizedId(uuidv4(), salt);

              maskCols.forEach((c) => {
                if (row[c] !== undefined) row[c] = id;
              });
            }
          }
        } else {
          for (let i = 1; i < cleanData.length; i++) {
            const row = cleanData[i];
            let id = null;
            if (pidCol !== undefined && row && row[pidCol]) {
              id = idMap[String(row[pidCol]).toLowerCase().trim()];
            }
            // Rows with no Patient ID still need masking, so give them their own WID
            if (!id && row && row.some((c) => c !== undefined && c !== null && c !== "")) {
              id = generateAnonymizedId(uuidv4(), salt);
            }
            if (id) {
              maskCols.forEach((c) => {
                if (row[c] !== undefined) row[c] = id;
              });
            }
          }
        }

        // Safe Harbor: dates keep only the year, ages over 89 become "90+"
        for (let i = 1; i < cleanData.length; i++) {
          const row = cleanData[i];
          if (!row) continue;
          dateCols.forEach((c) => {
            if (row[c] instanceof Date) {
              // Round to the minute: in some time zones SheetJS returns 23:59:59 on the previous day
              const rounded = new Date(Math.round(row[c].getTime() / 60000) * 60000);
              row[c] = String(rounded.getFullYear());
            }
          });
          ageCols.forEach((c) => {
            const age = typeof row[c] === "number" ? row[c] : Number(String(row[c] ?? "").trim());
            if (Number.isFinite(age) && age > 89) row[c] = "90+";
          });
        }
        // Cell-level content scanning: detect PHI patterns in non-header cells
        // that were NOT already caught by header-based detection
        const maskColSet = new Set(maskCols);
        for (let i = 1; i < cleanData.length; i++) {
          const row = cleanData[i];
          if (!row) continue;
          for (let j = 0; j < row.length; j++) {
            if (maskColSet.has(j)) continue; // Already masked by header detection
            if (row[j] !== undefined && row[j] !== null && cellContainsPHI(String(row[j]))) {
              row[j] = "[PHI_REDACTED]";
            }
          }
        }
      }
      const sanitizedData = sanitizeSheetData(cleanData);
      XLSX.utils.book_append_sheet(outWb, XLSX.utils.aoa_to_sheet(sanitizedData), name);
    });

    const typeMap = {
      xls: ["xls", "application/vnd.ms-excel"],
      csv: ["csv", "text/csv"],
      ods: ["ods", "application/vnd.oasis.opendocument.spreadsheet"],
      tsv: ["txt", "text/tab-separated-values"],
      xlsm: ["xlsm", "application/vnd.ms-excel.sheet.macroEnabled.12"],
      xlsb: ["xlsb", "application/vnd.ms-excel.sheet.binary.macroEnabled.12"],
    };

    const [bookType, contentType] = typeMap[ext] || [
      "xlsx",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ];
    const writeOpts = { bookType, type: "buffer" };

    const outputBuffer = XLSX.write(outWb, writeOpts);
    let previewBuffer = null;

    if (generatePreview) {
      const previewWb = XLSX.utils.book_new();
      outWb.SheetNames.forEach((name) => {
        const sheet = outWb.Sheets[name];
        const data = XLSX.utils.sheet_to_json(sheet, { header: 1 });
        if (!data.length) {
          XLSX.utils.book_append_sheet(previewWb, sheet, name);
          return;
        }
        // 5% rows, min 5, max 50
        const limit = Math.max(5, Math.min(50, Math.ceil(data.length * 0.05)));
        XLSX.utils.book_append_sheet(
          previewWb,
          XLSX.utils.aoa_to_sheet(data.slice(0, limit)),
          name
        );
      });
      previewBuffer = XLSX.write(previewWb, writeOpts);
    }

    parentPort.postMessage({
      success: true,
      outputBuffer,
      previewBuffer,
      outputMimeType: contentType,
      originalFileName,
    });
  } catch (err) {
    parentPort.postMessage({ success: false, error: err.message });
  }
});
