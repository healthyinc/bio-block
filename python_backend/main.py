from fastapi import FastAPI, HTTPException, File, Form, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import BaseModel, ConfigDict, Field
from typing import Optional, Dict, Any, List
import chromadb
import logging
from contextlib import asynccontextmanager
import time
import uuid
import os
import platform
import cv2
import pytesseract
import spacy
from pytesseract import Output
import numpy as np
from PIL import Image
import io
import shutil
import os
import json
from typing import List, Tuple
import re
import tempfile
from eth_account.messages import encode_defunct
from eth_account import Account

# The preview generators in services/preview are no longer wired to any
# endpoint: they return raw or raw-rendered pixels. Previews go through
# services/release_gate.sanitized_preview instead.
from services.audit_logger import AuditLogger
from services.model_lifecycle import (
    prewarm as _prewarm_models,
    shutdown as _shutdown_models,
    state as _model_state,
)
from services.request_deadline import (
    DeadlineConfigurationError,
    RequestDeadlineExceeded,
    clear as _deadline_clear,
    start as _deadline_start,
)
from services.latency_metrics import (
    finish_request as _timed_finish,
    size_bucket as _timed_size_bucket,
    stage as _timed_stage,
    start_request as _timed_start,
)
from services.ingestion import (
    HEADER_READ_LIMIT,
    TABULAR_SUMMARY_KEYS,
    TEXT_READ_LIMIT_BYTES,
    IngestionError,
    _safe_filename,
    detect_modality,
    release_decision_for,
    route_for_ingestion,
)
from services.document_sanitization import (
    DocumentSanitizationError,
    scan_pdf_bytes,
)
from services.raster_redaction import (
    RasterRedactionError,
    redact_raster_bytes,
    verified_raster_response,
    verify_redacted_raster_bytes,
)
from services.release_gate import (
    ReleaseGateError,
    sanitize_for_index,
    sanitized_preview,
)
from services.tabular_anonymization import (
    TabularAnonymizationError,
    anonymize_tabular_csv,
)
from services.privacy_contracts import (
    SanitizedArtifact,
    expert_determination_decision,
    issue_release,
    manual_review_decision,
)
from services.privacy_policy import PrivacyPolicyError, resolve_privacy_policy
from services.text_anonymization import (
    TextAnonymizationError,
    anonymize_clinical_text,
)
from services.tabular_anonymization import (
    TabularAnonymizationError,
    anonymize_tabular_csv,
)
from services.bm25_retrieval import (
    BM25QueryError,
    BM25RetrievalService,
    tokenize as tokenize_bm25,
)

# PDF extraction imports
try:
    import fitz  # PyMuPDF
    pymupdf_available = True
    print("PyMuPDF library loaded successfully")
except ImportError:
    pymupdf_available = False
    print("Warning: PyMuPDF not found. PDF anonymization will not work.")
    print("Install with: pip install PyMuPDF")

# DICOM imports
try:
    import pydicom
    from pydicom.errors import InvalidDicomError
    pydicom_available = True
    print("pydicom library loaded successfully")
except ImportError:
    pydicom_available = False
    print("Warning: pydicom library not found. DICOM preview will not work.")
    print("Install with: pip install pydicom")

# Presidio imports for advanced image anonymization
try:
    from presidio_image_redactor import ImageRedactorEngine
    from presidio_analyzer import AnalyzerEngine
    from presidio_anonymizer import AnonymizerEngine
    presidio_available = True
    print("Presidio libraries loaded successfully")
except ImportError:
    presidio_available = False
    print("Warning: Presidio libraries not found. Advanced image anonymization will not work.")
    print("Install with: pip install presidio_analyzer presidio_anonymizer presidio_image_redactor")

@asynccontextmanager
async def _model_lifespan(_app: FastAPI):
    """Load and warm the models before the service reports itself ready.

    Cost is moved, not removed: startup now pays what the first upload used
    to. Requests continue to fail closed while readiness is false, and the
    worker is stopped on the way out so no subprocess outlives the app.
    """
    _prewarm_models()
    try:
        yield
    finally:
        _shutdown_models()


app = FastAPI(lifespan=_model_lifespan)
logger = logging.getLogger(__name__)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


class RequestDeadlineMiddleware:
    """Start the one request deadline, and clear it when the request ends.

    Pure ASGI rather than ``BaseHTTPMiddleware`` on purpose: the deadline
    lives in a ContextVar, and this form runs in the same context as the
    endpoint, including the threadpool a sync endpoint is dispatched to.

    The value comes from server configuration only. Nothing in the request -
    header, form field, query parameter - can set, extend or disable it.
    """

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        try:
            _deadline_start()
        except DeadlineConfigurationError:
            # Misconfiguration is a server fault, and running without a
            # deadline is exactly the state this phase exists to remove.
            response = JSONResponse(
                status_code=503,
                content={"error_code": "invalid_request_deadline"},
            )
            await response(scope, receive, send)
            return
        try:
            await self.app(scope, receive, send)
        finally:
            _deadline_clear()


@app.exception_handler(RequestDeadlineExceeded)
async def _handle_request_deadline(_request, exc: RequestDeadlineExceeded):
    """A request that ran out of time returns a status, never a partial result.

    Nothing here is derived from the document: no text, no entity values, no
    filename. ``stage`` is a fixed pipeline label, safe to return because it
    names code rather than content.
    """
    return JSONResponse(
        status_code=exc.status_code,
        content={
            "error_code": exc.error_code,
            "stage": exc.stage,
            "anonymization_status": "privacy_requirements_not_met",
        },
    )


app.add_middleware(RequestDeadlineMiddleware)

chroma_client = chromadb.PersistentClient(path="./chroma_db")
collection = chroma_client.get_or_create_collection(name="new_user_data")
audit_logger = AuditLogger(chroma_client)
bm25_retrieval_service = BM25RetrievalService()

# 1. Cross-platform Tesseract detection
tesseract_cmd = os.getenv('TESSERACT_CMD') or shutil.which('tesseract')

if not tesseract_cmd:
    common_paths = [
        '/opt/homebrew/bin/tesseract',
        '/usr/local/bin/tesseract',
        '/usr/bin/tesseract',
        r'C:\Program Files\Tesseract-OCR\tesseract.exe',
    ]
    for path in common_paths:
        if os.path.isfile(path):
            tesseract_cmd = path
            break

def _resolve_tesseract_cmd() -> str:
    """
    Resolve the Tesseract binary path with the following priority:
    1. TESSERACT_CMD environment variable (user-defined, any OS)
    2. Platform-specific default install locations
    """
    env_path = os.environ.get("TESSERACT_CMD")
    if env_path:
        return env_path

    system = platform.system()
    if system == "Windows":
        return r"C:\Program Files\Tesseract-OCR\tesseract.exe"
    elif system == "Darwin":
        # Homebrew on Apple Silicon (/opt/homebrew) or Intel (/usr/local)
        homebrew_arm = "/opt/homebrew/bin/tesseract"
        homebrew_intel = "/usr/local/bin/tesseract"
        if os.path.isfile(homebrew_arm):
            return homebrew_arm
        if os.path.isfile(homebrew_intel):
            return homebrew_intel
        return homebrew_arm  # fallback to ARM default
    else:  # Linux / other Unix
        return "/usr/bin/tesseract"


pytesseract.pytesseract.tesseract_cmd = _resolve_tesseract_cmd()
tesseract_available = os.path.isfile(pytesseract.pytesseract.tesseract_cmd) or shutil.which('tesseract') is not None

try:
    nlp = spacy.load("en_core_web_lg")  # Updated to use large model for better accuracy
except IOError:
    try:
        nlp = spacy.load("en_core_web_sm")  # Fallback to small model
        print("Warning: Using en_core_web_sm. For better accuracy, install en_core_web_lg")
    except IOError:
        print("Warning: spaCy English model not found. Image anonymization will not work.")
        nlp = None

# Initialize Presidio engines for advanced anonymization
presidio_analyzer = None
presidio_anonymizer = None
presidio_image_redactor = None

if presidio_available:
    try:
        presidio_analyzer = AnalyzerEngine()
        presidio_anonymizer = AnonymizerEngine()
        presidio_image_redactor = ImageRedactorEngine()
        print("Presidio engines initialized successfully")
    except Exception as e:
        print(f"Warning: Failed to initialize Presidio engines: {str(e)}")
        presidio_available = False

PHI_LABELS = {"PERSON", "ORG", "GPE", "DATE", "LOC", "FAC", "NORP"}

class StoreRequest(BaseModel):
    summary: str
    dataset_title: str
    cid: str
    metadata: Optional[Dict[str, Any]] = {}

class SearchRequest(BaseModel):
    query: str = Field(..., min_length=1)
    n_results: Optional[int] = Field(default=5, ge=1, le=100)

class BM25SearchRequest(BaseModel):
    query: str = Field(..., min_length=1)
    top_k: int = Field(default=10, ge=1, le=100)
    modality: Optional[str] = None

    model_config = ConfigDict(extra="forbid")


class FilterRequest(BaseModel):
    filters: Dict[str, Any] = Field(..., min_length=1)
    n_results: Optional[int] = Field(default=10, ge=1, le=100)
    
# Add new request model for enhanced storage
class StoreWithContentRequest(BaseModel):
    summary: str
    dataset_title: str
    cid: str
    metadata: Optional[Dict[str, Any]] = {}
    extracted_content: Optional[str] = ""  # Actual file content
    file_type: Optional[str] = "spreadsheet"  # spreadsheet, image, etc.

# Create separate collection for content-based search
content_collection = chroma_client.get_or_create_collection(name="document_content")
metadata_collection = chroma_client.get_or_create_collection(name="document_metadata")

class UpdateRequest(BaseModel):
    summary: Optional[str] = None
    dataset_title: Optional[str] = None
    metadata: Optional[Dict[str, Any]] = None
    owner_address: str
    signature: str  # Hex-encoded signature produced by eth_personal_sign
    message: str  # The canonical plaintext message that was signed by the client

class DeleteRequest(BaseModel):
    owner_address: str
    signature: str  # Hex-encoded signature produced by eth_personal_sign
    message: str  # The canonical plaintext message that was signed by the client

class AnonymizeTextRequest(BaseModel):
    text: str = Field(..., min_length=1, description="Text containing potential PHI to anonymize")


def verify_owner_signature(owner_address: str, signature: str, message: str) -> str:
    """
    Recover the signer address via ecrecover and verify it matches the claimed
    owner_address.  Returns the checksummed recovered address on success;
    raises HTTPException on any failure.
    """
    try:
        signable = encode_defunct(text=message)
        recovered = Account.recover_message(signable, signature=signature)
    except Exception as e:
        raise HTTPException(
            status_code=401,
            detail=f"Signature verification failed: {str(e)}",
        )

    if recovered.lower() != owner_address.lower():
        raise HTTPException(
            status_code=403,
            detail="Signature does not match owner_address",
        )
    return recovered

def generate_id() -> str:
    timestamp = int(time.time() * 1000)
    random_suffix = hash(str(uuid.uuid4())) % 10000
    return f"{timestamp}{random_suffix}"


def sanitize_chromadb_metadata(raw_metadata: Dict[str, Any]) -> Dict[str, Any]:
    # chromadb only accepts primitive types (str, int, float, bool)
    sanitized: Dict[str, Any] = {}
    for key, value in raw_metadata.items():
        if value is None:
            sanitized[key] = ""
        elif isinstance(value, bool):
            sanitized[key] = value
        elif isinstance(value, (str, int, float)):
            sanitized[key] = value
        elif isinstance(value, (list, tuple)):
            if all(isinstance(x, (str, int, float, bool)) for x in value):
                sanitized[key] = ", ".join(str(x) for x in value)
            else:
                sanitized[key] = json.dumps(value)
        elif isinstance(value, dict):
            sanitized[key] = json.dumps(value)
        else:
            sanitized[key] = str(value)
    return sanitized

# The former mask_phi_in_image_presidio / mask_phi_in_image_legacy helpers were
# removed. The legacy one masked only OCR tokens whose exact text matched a
# spaCy entity and returned the image unchanged otherwise, which is fail-open.
# Raster redaction now goes through services/raster_redaction.py, which fills
# every detected text region and verifies the encoded result before release.

@app.get("/")
async def root():
    return {
        "message": "Bio-Block Python Backend API", 
        "endpoints": {
            "/store": "Store document data",
            "/search": "Search documents", 
            "/api/v1/search/bm25": "Search anonymized documents with BM25",
            "/filter": "Filter documents by metadata",
            "/search_with_filter": "Combined search and filter",
            "/documents/{doc_id}": "GET: Retrieve document by ID, PUT: Update document metadata, DELETE: Remove document",
            "/anonymize_image": "Anonymize PHI in images (Presidio + Legacy fallback)",
            "/anonymize_image_presidio": "Anonymize PHI in images (Presidio only, advanced)",
            "/anonymize_text": "Anonymize PHI in plain text (Presidio + spaCy fallback)",
            "/anonymize_pdf": "Anonymize PHI in PDF documents (per-page extraction and redaction)",
            "/anonymize_dicom": "Anonymize DICOM files with strict/research privacy profiles",
            "/anonymize_csv": "Anonymize CSV files and return a downloadable CSV",
            "/api/v1/ingest": "Route uploaded biomedical files through profile-aware anonymization handlers"
        },
        "status": {
            "presidio_available": presidio_available,
            "tesseract_available": tesseract_available,
            "pymupdf_available": pymupdf_available,
            "spacy_model": "en_core_web_lg" if nlp and hasattr(nlp, 'meta') and nlp.meta.get('name') == 'en_core_web_lg' else "en_core_web_sm" if nlp else "not_available"
        }
    }

from time import perf_counter_ns as _perf_counter_ns

#: Recent request timings, kept in memory for the benchmark hook only. Never
#: served to a normal client and never written to the response body.
_LAST_REQUEST_TIMINGS = []
_MAX_RETAINED_TIMINGS = 200


def latest_request_timings():
    """Timing records for recent requests. Benchmark hook, not an endpoint."""
    return list(_LAST_REQUEST_TIMINGS)


@app.get("/api/v1/health/live")
def liveness_probe():
    """Liveness: the process is up. Says nothing about the models."""
    return {"status": "alive"}


@app.get("/api/v1/health/ready")
def readiness_probe():
    """Readiness: the models are verified, loaded and warmed.

    Reports a state and an error *code* only - never a path, a hash or raw
    exception text.
    """
    state = _model_state()
    payload = state.to_public_dict()
    return JSONResponse(status_code=200 if state.is_ready() else 503, content=payload)


@app.post("/api/v1/ingest")
async def ingest_file(
    file: UploadFile = File(...),
    profile: str = Form("strict"),
):
    """
    Privacy-safe upload entry point.

    Applies the selected privacy profile across supported production handlers.
    Supported profiles are strict and research.
    """
    _timings = _timed_start()
    _started_ns = _perf_counter_ns()
    try:
        with _timed_stage("api.receive_validate"):
            header = await file.read(HEADER_READ_LIMIT)
            if not header:
                raise HTTPException(
                    status_code=400, detail="Uploaded file is empty"
                )

        text_content = None
        try:
            modality = detect_modality(file.filename, file.content_type, header)
        except IngestionError:
            modality = None

        if modality == "text":
            await file.seek(0)
            text_content = await file.read(TEXT_READ_LIMIT_BYTES + 1)
            if len(text_content) > TEXT_READ_LIMIT_BYTES:
                raise HTTPException(
                    status_code=413,
                    detail=(
                        f"Text uploads must be {TEXT_READ_LIMIT_BYTES} "
                        "bytes or smaller"
                    ),
                )

        file_content = None
        if modality in {"csv", "pdf", "dicom", "nifti", "wsi"}:
            with _timed_stage("api.read_body"):
                await file.seek(0)
                file_content = await file.read()

        await file.seek(0)
        if _timings is not None:
            _timings.size_bucket = _timed_size_bucket(
                len(text_content or file_content or header or b"")
            )

        return route_for_ingestion(
            filename=file.filename,
            content_type=file.content_type,
            header=header,
            profile=profile,
            text_content=text_content,
            file_content=file_content,
        )
    except IngestionError as e:
        raise HTTPException(status_code=e.status_code, detail=e.detail)
    except HTTPException:
        raise
    except RequestDeadlineExceeded:
        # Re-raised so the deadline handler answers, rather than the generic
        # 500 below flattening it. Either way no artifact is produced; this
        # keeps the reason accurate.
        raise
    except Exception:
        raise HTTPException(status_code=500, detail="Failed to route uploaded file")
    finally:
        if _timings is not None:
            _timings.record("api.total", 0, _perf_counter_ns() - _started_ns)
            _LAST_REQUEST_TIMINGS.append(_timings)
            del _LAST_REQUEST_TIMINGS[:-_MAX_RETAINED_TIMINGS]
            _timed_finish()

SUPPORTED_IMAGE_MEDIA_TYPES = {"image/jpeg", "image/jpg", "image/png"}


def _validate_image_upload(file: UploadFile) -> None:
    if not file.content_type or not file.content_type.startswith("image/"):
        raise HTTPException(status_code=400, detail="File must be an image")
    if file.content_type not in SUPPORTED_IMAGE_MEDIA_TYPES:
        raise HTTPException(
            status_code=400,
            detail="Only JPEG, JPG, and PNG images are supported",
        )


def _raster_redaction_response(outcome, filename: str, prefix: str):
    """Stream bytes only for a verified redaction; otherwise report a block."""
    from services.detector_capability import release_blocker

    blocker = release_blocker()
    if blocker is not None:
        return JSONResponse(
            status_code=422,
            content={"anonymization_status": "manual_review_required",
                     "reason_codes": [blocker]},
        )
    if not outcome.released:
        audit_logger.log_operation(
            operation="ANONYMIZE",
            details=(
                f"image blocked, status: {outcome.status}, "
                f"reasons: {','.join(outcome.reason_codes)}"
            ),
        )
        return JSONResponse(
            status_code=422,
            content=verified_raster_response(outcome),
        )

    audit_logger.log_operation(
        operation="ANONYMIZE",
        details=(
            f"image redacted, boxes: {outcome.boxes_redacted}, "
            f"validation: {outcome.validation_status}"
        ),
    )
    safe_name = _safe_filename(filename or "image")
    return StreamingResponse(
        io.BytesIO(outcome.released_bytes),
        media_type=outcome.media_type,
        headers={
            "Content-Disposition": f"attachment; filename={prefix}_{safe_name}.png",
            "X-Redaction-Validation": outcome.validation_status,
            "X-Boxes-Redacted": str(outcome.boxes_redacted),
        },
    )


@app.post("/anonymize_image")
async def anonymize_image(file: UploadFile = File(...)):
    """
    Redact burned-in text from JPEG/JPG/PNG images.

    Every text region the OCR engine reports above the profile confidence
    threshold is filled, because on a medical raster any burned-in text is
    presumptively identifying. The encoded output is then re-read and verified
    both structurally and by a residual OCR pass. If OCR is unavailable, OCR
    fails, detected text was not cleared, or verification does not pass, no
    image bytes are returned at all - the response is a blocked summary.

    Input EXIF/XMP metadata is never carried into the output.
    """
    _validate_image_upload(file)

    try:
        contents = await file.read()
        outcome = redact_raster_bytes(contents, profile="strict")
    except RasterRedactionError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc
    except Exception as exc:
        # The message must never echo image content.
        raise HTTPException(status_code=500, detail="Failed to redact image") from exc

    return _raster_redaction_response(outcome, file.filename, "redacted")


@app.post("/anonymize_image_presidio")
async def anonymize_image_presidio_only(file: UploadFile = File(...)):
    """
    Redact an image with Presidio, then verify the result independently.

    Presidio redacts selectively, by PHI classification. On a medical raster a
    misclassified burned-in identifier would survive, so its output is put
    through the same residual OCR verification: any text the engine can still
    read blocks the release. Presidio-only remains available for compatibility;
    /anonymize_image is the stricter path.
    """
    if not presidio_available or presidio_image_redactor is None:
        raise HTTPException(
            status_code=503,
            detail="Presidio not available. Install with: pip install presidio_analyzer presidio_anonymizer presidio_image_redactor && python -m spacy download en_core_web_lg",
        )

    _validate_image_upload(file)

    try:
        contents = await file.read()
        pil_image = Image.open(io.BytesIO(contents)).convert("RGB")
        redacted = presidio_image_redactor.redact(pil_image)
        buffer = io.BytesIO()
        redacted.save(buffer, format="PNG")
        # Verify Presidio's own output with the shared residual scan.
        outcome = verify_redacted_raster_bytes(buffer.getvalue(), profile="strict")
    except RasterRedactionError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail="Failed to redact image") from exc

    return _raster_redaction_response(outcome, file.filename, "presidio_redacted")


def anonymize_text_content(text: str) -> dict:
    """Compatibility wrapper over the fail-closed typed detector pipeline."""
    try:
        result = anonymize_clinical_text(text, profile="strict")
    except TextAnonymizationError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc

    return {
        "anonymized_text": result["anonymized_text"],
        "entities_found": [
            {"entity_type": entity_type, "count": count}
            for entity_type, count in sorted(result["detected_entities"].items())
        ],
        "entity_count": result["entity_count"],
        "method": "typed_phi_pipeline",
        "privacy_policy": "safe_harbor_v1",
    }


@app.post("/anonymize_text")
async def anonymize_text(request: AnonymizeTextRequest):
    """
    Anonymize PHI in plain text (clinical notes, patient records, free-text fields).
    Uses Presidio as primary engine with spaCy NER as fallback.
    """
    try:
        result = anonymize_text_content(request.text)

        audit_logger.log_operation(
            operation="ANONYMIZE",
            details=f"text anonymization, method: {result['method']}, entities: {result['entity_count']}",
        )

        return result

    except HTTPException:
        raise
    except RequestDeadlineExceeded:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Failed to anonymize text: {str(e)}")


@app.post("/anonymize_pdf")
async def anonymize_pdf(file: UploadFile = File(...)):
    """
    Scan every PHI-bearing surface of a PDF: page text, document and XMP
    metadata, annotations, form fields, links, bookmarks, embedded files, and
    raster images.

    A PDF is never automatically releasable: there is no validated PDF writer,
    so the outcome is manual_review_required at best. Redacted page text is
    returned only when every text surface was read and came back clear;
    otherwise it is withheld so a partial scan cannot be mistaken for a clean
    document. Original bytes are never returned.
    """
    if not file.filename or not file.filename.lower().endswith('.pdf'):
        raise HTTPException(status_code=400, detail="File must be a PDF document")

    try:
        contents = await file.read()
        # Scanned in memory; PHI is never written to a temporary file.
        result = scan_pdf_bytes(contents, profile="strict")
    except DocumentSanitizationError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc
    except TextAnonymizationError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc
    except Exception as exc:
        # The message must never echo document content.
        raise HTTPException(
            status_code=500, detail="Failed to scan PDF"
        ) from exc

    entities_found = [
        {"entity_type": entity_type, "count": count}
        for entity_type, count in sorted(result["detected_entities"].items())
    ]
    audit_logger.log_operation(
        operation="ANONYMIZE",
        details=(
            f"pdf pages: {result['pdf_summary'].get('page_count', 0)}, "
            f"entities: {result['entity_count']}, "
            f"status: {result['anonymization_status']}"
        ),
    )

    return {
        "filename": _safe_filename(file.filename),
        "total_pages": result["pdf_summary"].get("page_count", 0),
        "total_entities": result["entity_count"],
        "method": "typed_phi_pipeline",
        "privacy_policy": "safe_harbor_v1",
        "anonymization_status": result["anonymization_status"],
        "release_decision": manual_review_decision(
            *result["unscannable_reasons"]
        ).to_public_dict(),
        "pdf_summary": result["pdf_summary"],
        "unscannable_reasons": result["unscannable_reasons"],
        "text_layer_complete": result["text_layer_complete"],
        "entities_found": entities_found,
        "detection_sources": result["detection_sources"],
        "residual_phi_categories": result["residual_phi_categories"],
        "pages": result["pages"],
    }


# HIPAA Safe Harbor: 18 identifier types mapped to DICOM tags
DICOM_PHI_TAGS = {
    # Direct patient identifiers
    (0x0010, 0x0010): "PatientName",
    (0x0010, 0x0020): "PatientID",
    (0x0010, 0x0030): "PatientBirthDate",
    (0x0010, 0x0040): "PatientSex",
    (0x0010, 0x1000): "OtherPatientIDs",
    (0x0010, 0x1001): "OtherPatientNames",
    (0x0010, 0x1010): "PatientAge",
    (0x0010, 0x1040): "PatientAddress",
    (0x0010, 0x2154): "PatientTelephoneNumbers",
    (0x0010, 0x21F0): "PatientReligiousPreference",
    (0x0010, 0x4000): "PatientComments",
    # Referring/performing physician
    (0x0008, 0x0090): "ReferringPhysicianName",
    (0x0008, 0x1050): "PerformingPhysicianName",
    (0x0008, 0x1070): "OperatorsName",
    # Institution identifiers
    (0x0008, 0x0080): "InstitutionName",
    (0x0008, 0x0081): "InstitutionAddress",
    (0x0008, 0x1040): "InstitutionalDepartmentName",
    # Study/accession identifiers
    (0x0008, 0x0050): "AccessionNumber",
    (0x0008, 0x0020): "StudyDate",
    (0x0008, 0x0030): "StudyTime",
    (0x0008, 0x0021): "SeriesDate",
    (0x0008, 0x0031): "SeriesTime",
    (0x0008, 0x0022): "AcquisitionDate",
    (0x0008, 0x0032): "AcquisitionTime",
    (0x0008, 0x002A): "AcquisitionDateTime",
    (0x0020, 0x0010): "StudyID",
}


@app.post("/anonymize_dicom")
async def anonymize_dicom(
    file: UploadFile = File(...),
    profile: str = Form("strict"),
):
    """Block downloads until the unified DICOM sanitizer validates all layers."""
    safe_name = (file.filename or "").strip().lower()
    if not safe_name.endswith((".dcm", ".dicom")):
        raise HTTPException(status_code=400, detail="File must be a DICOM document")

    try:
        resolved_policy = resolve_privacy_policy(profile)
    except PrivacyPolicyError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    if resolved_policy.automatic_release_allowed:
        decision = manual_review_decision("dicom_pixel_validation_incomplete")
    else:
        decision = expert_determination_decision()
    raise HTTPException(status_code=409, detail=decision.to_public_dict())

def _parse_optional_csv_columns(columns: Optional[str]) -> Optional[List[str]]:
    if columns is None:
        return None
    if columns.strip().lower() == "string":
        return None
    parsed = [column.strip() for column in columns.split(",") if column.strip()]
    return parsed or None


def _parse_optional_csv_column(column: Optional[str]) -> Optional[str]:
    if column is None:
        return None
    parsed = column.strip()
    if not parsed or parsed.lower() == "string":
        return None
    return parsed


def _parse_safe_harbor_mappings(
    mappings: Optional[str],
) -> Optional[Dict[str, List[str]]]:
    if mappings is None or not mappings.strip() or mappings.strip().lower() == "string":
        return None
    try:
        parsed = json.loads(mappings)
    except json.JSONDecodeError as exc:
        raise TabularAnonymizationError(
            "safe_harbor_mappings must be a valid JSON object"
        ) from exc
    if not isinstance(parsed, dict):
        raise TabularAnonymizationError(
            "safe_harbor_mappings must be a JSON object"
        )
    normalized: Dict[str, List[str]] = {}
    for category, columns in parsed.items():
        if isinstance(columns, str):
            columns = [columns]
        if not isinstance(columns, list) or not all(
            isinstance(column, str) for column in columns
        ):
            raise TabularAnonymizationError(
                "Safe Harbor mapping values must be column-name lists"
            )
        normalized[str(category)] = columns
    return normalized


@app.post("/anonymize_csv")
async def anonymize_csv_file(
    file: UploadFile = File(...),
    k: int = Form(5),
    l: int = Form(2),
    direct_identifiers: Optional[str] = Form(None),
    quasi_identifiers: Optional[str] = Form(None),
    sensitive_column: Optional[str] = Form(None),
    safe_harbor_mappings: Optional[str] = Form(None),
    profile: str = Form("strict"),
):
    """
    Anonymize a CSV file and return a downloadable anonymized CSV.

    This route is policy-gated like every other release path: only
    safe_harbor_v1 (and its strict alias) can produce downloadable bytes, and
    research always returns expert_determination_required with no rows. A run
    whose privacy validation failed, or whose serialized output did not match
    the removal plan, is reported as blocked rather than streamed.
    """
    try:
        resolved_policy = resolve_privacy_policy(profile)
    except PrivacyPolicyError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    if not resolved_policy.automatic_release_allowed:
        decision = expert_determination_decision()
        return JSONResponse(
            status_code=200,
            content={
                "anonymization_status": decision.disposition.value,
                "privacy_profile": resolved_policy.requested_profile,
                "privacy_policy": decision.policy.value,
                "release_decision": decision.to_public_dict(),
                "message": "Research processing requires an expert determination.",
            },
        )

    try:
        contents = await file.read()
        result = anonymize_tabular_csv(
            contents,
            k=k,
            l=l,
            direct_identifiers=_parse_optional_csv_columns(direct_identifiers),
            quasi_identifiers=_parse_optional_csv_columns(quasi_identifiers),
            sensitive_column=_parse_optional_csv_column(sensitive_column),
            safe_harbor_mappings=_parse_safe_harbor_mappings(
                safe_harbor_mappings
            ),
            include_anonymized_csv=True,
        )
    except TabularAnonymizationError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc
    except Exception:
        raise HTTPException(status_code=500, detail="Failed to anonymize CSV")

    safe_name = (
        (file.filename or "dataset.csv")
        .strip()
        .replace("\\", "/")
        .rsplit("/", 1)[-1]
    )
    if not safe_name:
        safe_name = "dataset.csv"
    stem = safe_name.rsplit(".", 1)[0] if "." in safe_name else safe_name
    download_name = "anonymized_dataset.csv"
    # Serialized so validation runs against the bytes a download would produce.
    # Kept only for the guarded release branch below, which the current policy
    # never reaches; it is never written into a blocked response.
    anonymized_csv = result.pop("_internal_anonymized_csv", "")

    # One release authority, shared with /api/v1/ingest. A second endpoint with
    # its own copy of the policy is how one route releases what the other
    # blocks, so this calls the same function rather than deciding for itself.
    release_decision = release_decision_for("csv", result, safe_name)

    if not release_decision.releasable:
        audit_logger.log_operation(
            operation="ANONYMIZE",
            details=(
                f"csv blocked, status: {result['anonymization_status']}, "
                f"serialized_validation: "
                f"{result.get('serialized_output_validation')}"
            ),
        )
        return JSONResponse(
            status_code=422,
            content={
                "anonymization_status": result["anonymization_status"],
                "privacy_profile": resolved_policy.requested_profile,
                "privacy_policy": resolved_policy.policy.value,
                "release_decision": release_decision.to_public_dict(),
                "serialized_output_validation": result.get(
                    "serialized_output_validation"
                ),
                "validation_failures": result.get("validation_failures", []),
                "k_anonymity_satisfied": result["k_anonymity_satisfied"],
                "l_diversity_satisfied": result["l_diversity_satisfied"],
                "tabular_summary": {
                    key: result[key]
                    for key in TABULAR_SUMMARY_KEYS
                    if key in result
                },
                "warnings": result["warnings"],
                "message": (
                    "CSV analysis completed. Rows are not automatically "
                    "releasable; this decision matches /api/v1/ingest."
                ),
            },
        )

    audit_logger.log_operation(
        operation="ANONYMIZE",
        details=(
            f"csv upload, rows_in: {result['rows_in']}, "
            f"rows_out: {result['rows_out']}, k_satisfied: "
            f"{result['k_anonymity_satisfied']}"
        ),
    )

    return StreamingResponse(
        io.BytesIO(anonymized_csv.encode("utf-8")),
        media_type="text/csv",
        headers={
            "Content-Disposition": f'attachment; filename="{download_name}"',
            "X-BioBlock-Anonymization-Status": result["anonymization_status"],
            "X-BioBlock-Rows-In": str(result["rows_in"]),
            "X-BioBlock-Rows-Out": str(result["rows_out"]),
            "X-BioBlock-K-Anonymity-Satisfied": str(
                result["k_anonymity_satisfied"]
            ).lower(),
            "X-BioBlock-L-Diversity-Satisfied": str(
                result["l_diversity_satisfied"]
            ).lower(),
            "X-BioBlock-Equivalence-Classes": str(result["equivalence_classes"]),
            "X-BioBlock-Min-Group-Size": str(result["min_group_size"]),
            "X-BioBlock-Safe-Harbor-Status": result["safe_harbor_report"][
                "safe_harbor_validation_status"
            ],
            "X-BioBlock-Serialized-Output-Validation": str(
                result.get("serialized_output_validation", "not_run")
            ),
            "X-BioBlock-Artifact-Sha256": release_decision.artifact_sha256 or "",
            "X-BioBlock-Privacy-Policy": resolved_policy.policy.value,
        },
    )


def _gate_store_request(request: StoreWithContentRequest):
    """Redact and verify everything before it reaches the vector store.

    Client-supplied content used to be indexed verbatim, so an upload the
    ingest route blocked could be posted here and become searchable.
    """
    # gate only scans strings, so flatten first or lists/dicts skip the phi check
    flat_metadata = sanitize_chromadb_metadata(request.metadata or {})
    try:
        gate = sanitize_for_index(
            {
                "dataset_title": request.dataset_title,
                "summary": request.summary,
                "extracted_content": request.extracted_content or "",
            },
            metadata=flat_metadata,
        )
    except ReleaseGateError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc

    if not gate.cleared:
        audit_logger.log_operation(
            operation="STORE",
            details=(
                f"store blocked, status: {gate.status}, "
                f"fields: {','.join(gate.blocked_fields)}"
            ),
        )
        raise HTTPException(status_code=422, detail=gate.safe_summary())
    return gate, flat_metadata


@app.post("/store")
async def store_data(request: StoreWithContentRequest):
    """
    Store document data with metadata and content vectors
    """
    gate, flat_metadata = _gate_store_request(request)
    safe_title = gate.fields["dataset_title"]
    safe_summary = gate.fields["summary"]
    safe_content = gate.fields["extracted_content"]

    try:
        doc_id = generate_id()

        metadata = {
            "cid": request.cid,
            "dataset_title": safe_title,
            "file_type": request.file_type,
            **flat_metadata,
        }

        # Built from the redacted fields only.
        combined_metadata = f"Dataset Title: {safe_title}\n{safe_summary}"
        disease_tags = metadata.get("disease_tags", "")
        if disease_tags:
            combined_metadata += f"\nDisease Tags: {disease_tags}"

        metadata_collection.add(
            ids=[doc_id],
            documents=[combined_metadata],
            metadatas=[metadata]
        )

        # Store content if available
        if safe_content and safe_content.strip():
            # Chunk the redacted content for vectorization.
            extractor = ContentExtractor()
            content_chunks = extractor.chunk_content(safe_content)
            
            # Add each chunk with reference to original document
            chunk_ids = []
            chunk_docs = []
            chunk_metas = []
            
            for chunk_idx, chunk in enumerate(content_chunks):
                chunk_id = f"{doc_id}_chunk_{chunk_idx}"
                chunk_ids.append(chunk_id)
                chunk_docs.append(chunk)
                chunk_metas.append({
                    **metadata,
                    "chunk_index": chunk_idx,
                    "total_chunks": len(content_chunks),
                    "parent_doc_id": doc_id
                })
            
            content_collection.add(
                ids=chunk_ids,
                documents=chunk_docs,
                metadatas=chunk_metas
            )
            
            print(f"Stored {len(content_chunks)} content chunks for document {doc_id}")
        
        audit_logger.log_operation(
            operation="STORE",
            wallet_address=request.metadata.get("owner_address", ""),
            document_id=doc_id,
            details=f"CID: {request.cid}, sanitized: {gate.status}",
        )

        return {
            "message": "Stored successfully with enhanced content indexing",
            "cid": request.cid,
            "doc_id": doc_id,
            "content_chunks": len(safe_content.split()) if safe_content else 0,
            "sanitization": gate.safe_summary(),
        }

    except HTTPException:
        raise
    except Exception:
        # The message must never echo stored content.
        raise HTTPException(status_code=500, detail="Failed to store data")

@app.post("/store_enhanced")
async def store_data_enhanced(request: StoreWithContentRequest):
    """
    Enhanced storage with both metadata and content vectors
    """
    gate, flat_metadata = _gate_store_request(request)
    safe_title = gate.fields["dataset_title"]
    safe_summary = gate.fields["summary"]
    safe_content = gate.fields["extracted_content"]

    try:
        doc_id = generate_id()

        metadata = {
            "cid": request.cid,
            "dataset_title": safe_title,
            "file_type": request.file_type,
            **flat_metadata,
        }

        # Built from the redacted fields only.
        combined_metadata = f"Dataset Title: {safe_title}\n{safe_summary}"
        disease_tags = metadata.get("disease_tags", "")
        if disease_tags:
            combined_metadata += f"\nDisease Tags: {disease_tags}"
        
        # Store in metadata collection
        metadata_collection.add(
            ids=[doc_id],
            documents=[combined_metadata],
            metadatas=[metadata]
        )
        
        # Store content if available
        if safe_content and safe_content.strip():
            extractor = ContentExtractor()
            content_chunks = extractor.chunk_content(safe_content)

            chunk_ids = []
            chunk_docs = []
            chunk_metas = []
            
            for chunk_idx, chunk in enumerate(content_chunks):
                chunk_id = f"{doc_id}_chunk_{chunk_idx}"
                chunk_ids.append(chunk_id)
                chunk_docs.append(chunk)
                chunk_metas.append({
                    **metadata,
                    "chunk_index": chunk_idx,
                    "total_chunks": len(content_chunks),
                    "parent_doc_id": doc_id
                })
            
            content_collection.add(
                ids=chunk_ids,
                documents=chunk_docs,
                metadatas=chunk_metas
            )
            
            print(f"Stored {len(content_chunks)} content chunks for document {doc_id}")
        
        audit_logger.log_operation(
            operation="STORE",
            wallet_address=request.metadata.get("owner_address", ""),
            document_id=doc_id,
            details=f"CID: {request.cid}, sanitized: {gate.status} (enhanced)",
        )

        return {
            "message": "Stored successfully with enhanced content indexing",
            "cid": request.cid,
            "doc_id": doc_id,
            "content_chunks": len(safe_content.split()) if safe_content else 0,
            "sanitization": gate.safe_summary(),
        }

    except HTTPException:
        raise
    except Exception:
        # The message must never echo stored content.
        raise HTTPException(status_code=500, detail="Failed to store data")

@app.post("/search")
async def search_data(request: SearchRequest):
    try:
        search_results = metadata_collection.query(
            query_texts=[request.query],
            n_results=request.n_results,
            include=["documents", "metadatas", "distances"]
        )
        
        results = []
        if search_results["ids"][0]:
            for i, doc_id in enumerate(search_results["ids"][0]):
                metadata = search_results["metadatas"][0][i]
                distance = search_results["distances"][0][i]
                document = search_results["documents"][0][i]
                
                score = 1 / (1 + distance)
                
                results.append({
                    "id": doc_id,
                    "cid": metadata.get("cid", ""),
                    "score": score,
                    "summary": document,
                    "metadata": metadata
                })
        
        audit_logger.log_operation(
            operation="SEARCH",
            details=f"query: {request.query}, results: {len(results)}",
        )

        return {"results": results}
        
    except Exception as e:
        raise HTTPException(status_code=500, detail="Failed to search data")

@app.post("/api/v1/search/bm25")
async def search_bm25(request: BM25SearchRequest):
    """Search only privacy-gated, anonymized documents in the BM25 index."""
    if not request.query.strip():
        raise HTTPException(
            status_code=422,
            detail="Search query must contain at least one token",
        )

    filters = (
        {"modality": request.modality}
        if request.modality is not None
        else None
    )
    try:
        query_token_count = len(tokenize_bm25(request.query))
        results = bm25_retrieval_service.search(
            request.query,
            top_k=request.top_k,
            filters=filters,
        )
    except BM25QueryError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception:
        logger.exception(
            "BM25 search failed query_length=%d",
            len(request.query),
        )
        raise HTTPException(status_code=500, detail="BM25 search failed")

    index_document_count = bm25_retrieval_service.document_count
    if index_document_count == 0:
        retrieval_status = "empty_index"
    elif not results:
        retrieval_status = "no_matches"
    else:
        retrieval_status = "completed"

    logger.info(
        "BM25 search completed query_length=%d token_count=%d results=%d",
        len(request.query),
        query_token_count,
        len(results),
    )
    return {
        "search_type": "bm25",
        "query_metadata": {"token_count": query_token_count},
        "result_count": len(results),
        "results": results,
        "index_document_count": index_document_count,
        "retrieval_status": retrieval_status,
    }

@app.post("/filter")
async def filter_data(request: FilterRequest):
    try:
        print(f"Filter request: {request.filters}") 
        
        filters = request.filters
        if len(filters) > 1:
           
            and_conditions = [{key: value} for key, value in filters.items()]
            where_clause = {"$and": and_conditions}
        else:
           
            where_clause = filters
            
        print(f"Where clause: {where_clause}")  
        
       
        search_results = metadata_collection.get(
            where=where_clause,
            include=["documents", "metadatas"]
        )
        
        print(f"Filter results count: {len(search_results['ids']) if search_results['ids'] else 0}")  # Debug log
        
        results = []
        if search_results["ids"]:
            for i, doc_id in enumerate(search_results["ids"]):
                metadata = search_results["metadatas"][i]
                document = search_results["documents"][i]
                
                results.append({
                    "id": doc_id,
                    "cid": metadata.get("cid", ""),
                    "summary": document,
                    "metadata": metadata
                })
        
        if request.n_results and len(results) > request.n_results:
            results = results[:request.n_results]
        
        return {"results": results, "total_found": len(search_results["ids"])}
        
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Failed to filter data: {str(e)}")

@app.post("/search_with_filter")
async def search_with_filter(request: Dict[str, Any]):
    """
    Combined semantic search with metadata filtering
    Request body should contain:
    - query: text to search for
    - filters: metadata filters (optional)
    - n_results: number of results (optional, default 5)
    """
    try:
        query = request.get("query")
        filters = request.get("filters", {})
        n_results = request.get("n_results", 5)
        
        print(f"Search with filter - Query: {query}, Filters: {filters}")  
        
        if not query:
            raise HTTPException(status_code=400, detail="Query is required")
     
        search_kwargs = {
            "query_texts": [query],
            "n_results": n_results,
            "include": ["documents", "metadatas", "distances"]
        }
        
        if filters:
         
            if len(filters) > 1:
                and_conditions = [{key: value} for key, value in filters.items() if value]
                search_kwargs["where"] = {"$and": and_conditions}
            else:
                search_kwargs["where"] = filters
        
        search_results = metadata_collection.query(**search_kwargs)
        
        results = []
        if search_results["ids"][0]:
            for i, doc_id in enumerate(search_results["ids"][0]):
                metadata = search_results["metadatas"][0][i]
                distance = search_results["distances"][0][i]
                document = search_results["documents"][0][i]
           
                score = 1 / (1 + distance)
                
                results.append({
                    "id": doc_id,
                    "cid": metadata.get("cid", ""),
                    "score": score,
                    "summary": document,
                    "metadata": metadata
                })
        
        return {"results": results}
        
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Failed to search with filter: {str(e)}")
    
@app.get("/documents/{doc_id}")
async def get_document(doc_id: str):
    try:
        result = metadata_collection.get(
            ids=[doc_id],
            include=["documents", "metadatas"]
        )
        
        if not result["ids"]:
            raise HTTPException(status_code=404, detail="Document not found")
        
        return {
            "id": result["ids"][0],
            "cid": result["metadatas"][0].get("cid", ""),
            "summary": result["documents"][0],
            "metadata": result["metadatas"][0]
        }
        
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Failed to get document: {str(e)}")

@app.put("/documents/{doc_id}")
async def update_document(doc_id: str, request: UpdateRequest):
    try:
        existing = metadata_collection.get(
            ids=[doc_id],
            include=["documents", "metadatas"]
        )
        
        if not existing["ids"]:
            raise HTTPException(status_code=404, detail="Document not found")
        
        old_metadata = existing["metadatas"][0]
        stored_owner = old_metadata.get("owner_address", "")
        if stored_owner.lower() != request.owner_address.lower():
            raise HTTPException(status_code=403, detail="Unauthorized: not document owner")
        
        # Security Fix: Verify cryptographic signature via ecrecover
        verify_owner_signature(request.owner_address, request.signature, request.message)
        
        new_dataset_title = request.dataset_title if request.dataset_title else old_metadata.get("dataset_title", "")
        new_summary = request.summary if request.summary else existing["documents"][0]

        # An update writes into the same searchable index a store does, so it
        # goes through the same gate. Only the caller-supplied fields are
        # re-sanitized; already-stored text was gated when it was written.
        # same as store: flatten before the gate so lists/dicts get scanned
        flat_metadata = sanitize_chromadb_metadata(request.metadata or {})
        if request.dataset_title or request.summary or request.metadata:
            try:
                gate = sanitize_for_index(
                    {
                        "dataset_title": request.dataset_title or "",
                        "summary": request.summary or "",
                    },
                    metadata=flat_metadata,
                )
            except ReleaseGateError as exc:
                raise HTTPException(
                    status_code=exc.status_code, detail=exc.detail
                ) from exc
            if not gate.cleared:
                audit_logger.log_operation(
                    operation="UPDATE",
                    wallet_address=request.owner_address,
                    document_id=doc_id,
                    details=f"update blocked, status: {gate.status}",
                )
                raise HTTPException(status_code=422, detail=gate.safe_summary())
            if request.dataset_title:
                new_dataset_title = gate.fields["dataset_title"]
            if request.summary:
                new_summary = gate.fields["summary"]

        updated_metadata = {**old_metadata}
        if request.metadata:
            updated_metadata.update(flat_metadata)
        updated_metadata["dataset_title"] = new_dataset_title
        updated_metadata["owner_address"] = request.owner_address
        updated_metadata = sanitize_chromadb_metadata(updated_metadata)
        
        combined_document = f"Dataset Title: {new_dataset_title}\n{new_summary}"
        disease_tags = updated_metadata.get("disease_tags")
        if disease_tags:
            combined_document += f"\nDisease Tags: {disease_tags}"
        
        metadata_collection.update(
            ids=[doc_id],
            documents=[combined_document],
            metadatas=[updated_metadata]
        )

        # Content chunks carry a copy of the metadata, so refresh it there too.
        chunks = content_collection.get(
            where={"parent_doc_id": doc_id},
            include=["metadatas"]
        )
        if chunks["ids"]:
            content_collection.update(
                ids=chunks["ids"],
                metadatas=[
                    {
                        **updated_metadata,
                        "chunk_index": chunk["chunk_index"],
                        "total_chunks": chunk["total_chunks"],
                        "parent_doc_id": doc_id,
                    }
                    for chunk in chunks["metadatas"]
                ]
            )

        audit_logger.log_operation(
            operation="UPDATE",
            wallet_address=request.owner_address,
            document_id=doc_id,
        )
        
        return {"message": "Document updated", "id": doc_id}
    
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Failed to update document: {str(e)}")

@app.delete("/documents/{doc_id}")
async def delete_document(doc_id: str, request: DeleteRequest):
    try:
        existing = metadata_collection.get(
            ids=[doc_id],
            include=["metadatas"]
        )
        
        if not existing["ids"]:
            raise HTTPException(status_code=404, detail="Document not found")
        
        stored_owner = existing["metadatas"][0].get("owner_address", "")
        if stored_owner.lower() != request.owner_address.lower():
            raise HTTPException(status_code=403, detail="Unauthorized: not document owner")
        
        # Security Fix: Verify cryptographic signature via ecrecover
        verify_owner_signature(request.owner_address, request.signature, request.message)
        
        # Chunks go first: if this fails, the document still exists and the
        # owner can retry the delete.
        content_collection.delete(where={"parent_doc_id": doc_id})
        collection.delete(ids=[doc_id])
        metadata_collection.delete(ids=[doc_id])
        
        print(f"Document {doc_id} deleted")

        audit_logger.log_operation(
            operation="DELETE",
            wallet_address=request.owner_address,
            document_id=doc_id,
        )
        
        return {"message": "Document deleted", "deleted_id": doc_id}
    
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Failed to delete document: {str(e)}")


# --- START: SIMPLE PREVIEW ENDPOINT ---

async def _sanitized_preview_response(file: UploadFile):
    """Shared preview gate. Streams only verified sanitized pixels."""
    try:
        file_contents = await file.read()
        outcome = sanitized_preview(
            file_contents,
            filename=file.filename,
            content_type=file.content_type,
            profile="strict",
        )
    except ReleaseGateError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc
    except HTTPException:
        raise
    except Exception as exc:
        # The message must never echo file content.
        raise HTTPException(
            status_code=500, detail="Failed to generate preview"
        ) from exc

    if not outcome.released:
        audit_logger.log_operation(
            operation="PREVIEW",
            details=(
                f"preview blocked, status: {outcome.status}, "
                f"reasons: {','.join(outcome.reason_codes)}"
            ),
        )
        return JSONResponse(status_code=422, content=outcome.safe_summary())

    return StreamingResponse(
        io.BytesIO(outcome.content),
        media_type=outcome.media_type,
        headers={"X-BioBlock-Preview-Status": outcome.status},
    )


@app.post("//simple_preview") # Catches the bad URL
@app.post("/simple_preview", include_in_schema=False)
async def simple_preview(file: UploadFile = File(...)):
    """
    Return a sanitized preview of the uploaded file.

    This endpoint previously streamed the uploaded bytes back unmodified - the
    image preview generator documents that as "bypass behavior" - which let raw
    uploaded pixels out without ever touching the sanitizer. Previews are now
    produced only from verified sanitized pixels: rasters go through the
    verified redaction path, DICOM is metadata-scrubbed and pixel-redacted with
    final-byte validation before rendering, and modalities with no sanitized
    preview (NIfTI, WSI) are blocked rather than rendered raw.
    """
    return await _sanitized_preview_response(file)

# --- END: SIMPLE PREVIEW ENDPOINT ---

@app.post("/preview_dicom", include_in_schema=False)
async def preview_dicom(file: UploadFile = File(...)):
    """
    Render a DICOM preview from sanitized pixels only.

    Metadata is scrubbed, pixels are OCR-redacted and validated against the
    re-read bytes, the sanitized pixels are rendered, and the rendered PNG is
    put through a residual text scan. Any failure blocks; the raw pixel array
    is never rendered.
    """
    return await _sanitized_preview_response(file)
@app.post("/search_enhanced")
async def search_data_enhanced(request: Dict[str, Any]):
    """
    Enhanced search combining content and metadata with intelligent ranking
    
    Request body:
    {
        "query": "search query",
        "content_weight": 0.6,  # Weight for content search (default 0.6)
        "metadata_weight": 0.4,  # Weight for metadata search (default 0.4)
        "n_results": 5,
        "filters": {} (optional)
    }
    """
    try:
        query = request.get("query")
        content_weight = float(request.get("content_weight", 0.6))
        metadata_weight = float(request.get("metadata_weight", 0.4))
        n_results = request.get("n_results", 5)
        filters = request.get("filters", {})
        
        if not query:
            raise HTTPException(status_code=400, detail="Query is required")
        
        # Normalize weights
        total_weight = content_weight + metadata_weight
        content_weight = content_weight / total_weight
        metadata_weight = metadata_weight / total_weight
        
        # Search in content collection
        content_results = {}
        try:
            content_search = content_collection.query(
                query_texts=[query],
                n_results=n_results * 2,  # Get more results to account for chunking
                include=["documents", "metadatas", "distances"]
            )
            
            # Group chunks by parent document
            seen_docs = set()
            for i, doc_id in enumerate(content_search["ids"][0]):
                metadata = content_search["metadatas"][0][i]
                parent_id = metadata.get("parent_doc_id", doc_id)
                
                if parent_id not in seen_docs:
                    distance = content_search["distances"][0][i]
                    score = 1 / (1 + distance)
                    content_results[parent_id] = {
                        "score": score,
                        "distance": distance,
                        "source": "content",
                        "metadata": metadata
                    }
                    seen_docs.add(parent_id)
        except Exception as e:
            print(f"Content search error: {e}")
            content_results = {}
        
        # Search in metadata collection
        metadata_results = {}
        search_kwargs = {
            "query_texts": [query],
            "n_results": n_results,
            "include": ["documents", "metadatas", "distances"]
        }
        
        if filters and any(filters.values()):
            if len(filters) > 1:
                and_conditions = [{key: value} for key, value in filters.items() if value]
                search_kwargs["where"] = {"$and": and_conditions}
            else:
                search_kwargs["where"] = filters
        
        metadata_search = metadata_collection.query(**search_kwargs)
        
        for i, doc_id in enumerate(metadata_search["ids"][0]):
            distance = metadata_search["distances"][0][i]
            score = 1 / (1 + distance)
            metadata_results[doc_id] = {
                "score": score,
                "distance": distance,
                "source": "metadata",
                "metadata": metadata_search["metadatas"][0][i],
                "summary": metadata_search["documents"][0][i]
            }
        
        # Combine results with weighted scoring
        combined_results = {}
        
        for doc_id, content_data in content_results.items():
            if doc_id not in combined_results:
                combined_results[doc_id] = {
                    "content_score": 0,
                    "metadata_score": 0,
                    "metadata": content_data["metadata"]
                }
            combined_results[doc_id]["content_score"] = content_data["score"]
        
        for doc_id, metadata_data in metadata_results.items():
            if doc_id not in combined_results:
                combined_results[doc_id] = {
                    "content_score": 0,
                    "metadata_score": 0,
                    "metadata": metadata_data["metadata"],
                    "summary": metadata_data["summary"]
                }
            else:
                combined_results[doc_id]["summary"] = metadata_data["summary"]
            combined_results[doc_id]["metadata_score"] = metadata_data["score"]
        
        # Calculate final scores and sort
        results = []
        for doc_id, scores in combined_results.items():
            final_score = (scores["content_score"] * content_weight + 
                          scores["metadata_score"] * metadata_weight)
            results.append({
                "id": doc_id,
                "cid": scores["metadata"].get("cid", ""),
                "score": final_score,
                "content_score": scores["content_score"],
                "metadata_score": scores["metadata_score"],
                "summary": scores.get("summary", ""),
                "metadata": scores["metadata"]
            })
        
        # Sort by final score
        results.sort(key=lambda x: x["score"], reverse=True)
        results = results[:n_results]
        
        return {
            "results": results,
            "search_config": {
                "content_weight": content_weight,
                "metadata_weight": metadata_weight
            }
        }
        
    except HTTPException:
        raise
    except Exception as e:
        print(f"Enhanced search error: {str(e)}")
        import traceback
        traceback.print_exc()
        raise HTTPException(status_code=500, detail=f"Enhanced search failed: {str(e)}")

# Content Extraction Module for Enhanced Retrieval
class ContentExtractor:
    """
    Extracts and processes content from various file formats for semantic search
    """
    
    @staticmethod
    def extract_spreadsheet_content(data: List[List[str]], title: str = "") -> str:
        """
        Extract meaningful content from spreadsheet data
        - data: 2D array of spreadsheet cells
        - title: dataset title for context
        Returns: formatted text for vectorization
        """
        if not data or not data[0]:
            return ""
        
        headers = data[0]
        content_parts = []
        
        # Add title context
        if title:
            content_parts.append(f"Dataset: {title}")
        
        # Add headers as schema info
        content_parts.append(f"Columns: {', '.join(str(h) for h in headers if h)}")
        
        # Add sample data patterns (first 10 rows for content understanding)
        sample_rows = data[1:min(11, len(data))]
        
        for row_idx, row in enumerate(sample_rows):
            row_content = []
            for col_idx, cell in enumerate(row):
                if cell and col_idx < len(headers):
                    header = headers[col_idx]
                    # Skip anonymized IDs
                    if not (isinstance(cell, str) and cell.startswith('WID_')):
                        row_content.append(f"{header}: {cell}")
            
            if row_content:
                content_parts.append(f"Row {row_idx + 1}: {'; '.join(row_content)}")
        
        return "\n".join(content_parts)
    
    @staticmethod
    def extract_csv_content(csv_text: str, title: str = "") -> str:
        """
        Extract content from CSV text
        """
        lines = csv_text.strip().split('\n')
        if not lines:
            return ""
        
        headers = lines[0].split(',')
        content_parts = []
        
        if title:
            content_parts.append(f"Dataset: {title}")
        
        content_parts.append(f"Columns: {', '.join(headers)}")
        
        # Process sample rows
        for line_idx, line in enumerate(lines[1:min(11, len(lines))]):
            values = line.split(',')
            row_content = []
            for col_idx, value in enumerate(values):
                if value.strip() and col_idx < len(headers):
                    if not value.startswith('WID_'):
                        row_content.append(f"{headers[col_idx]}: {value}")
            
            if row_content:
                content_parts.append(f"Row {line_idx + 1}: {'; '.join(row_content)}")
        
        return "\n".join(content_parts)
    
    @staticmethod
    def chunk_content(content: str, chunk_size: int = 500) -> List[str]:
        """
        Split large content into chunks for better vectorization
        Returns list of content chunks
        """
        if len(content) <= chunk_size:
            return [content]
        
        chunks = []
        sentences = re.split(r'(?<=[.!?])\s+', content)
        
        current_chunk = ""
        for sentence in sentences:
            if len(current_chunk) + len(sentence) <= chunk_size:
                current_chunk += " " + sentence
            else:
                if current_chunk:
                    chunks.append(current_chunk.strip())
                current_chunk = sentence
        
        if current_chunk:
            chunks.append(current_chunk.strip())
        
        return chunks if chunks else [content]
    

@app.get("/audit/logs")
async def get_audit_logs(
    wallet_address: Optional[str] = None,
    operation: Optional[str] = None,
    document_id: Optional[str] = None,
    limit: int = 50,
):
    try:
        logs = audit_logger.query_logs(
            wallet_address=wallet_address,
            operation=operation,
            document_id=document_id,
            limit=limit,
        )
        return {"logs": logs, "total": len(logs)}
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Failed to query audit logs: {str(e)}")


@app.get("/audit/logs/{entry_id}")
async def get_audit_entry(entry_id: str):
    try:
        entry = audit_logger.get_entry(entry_id)
        if not entry:
            raise HTTPException(status_code=404, detail="Audit log entry not found")

        verified = audit_logger.verify_integrity(entry_id)
        entry["integrity_verified"] = verified
        return entry
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Failed to get audit entry: {str(e)}")


if __name__ == "__main__":
    import uvicorn
    uvicorn.run(app, host="0.0.0.0", port=3002)



