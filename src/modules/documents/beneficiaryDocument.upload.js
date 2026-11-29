import { mkdirSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import multer from "multer";
import { env } from "../../config/env.js";
import { BENEFICIARY_DOCUMENT_MAX_BYTES } from "./beneficiaryDocument.constants.js";

export const beneficiaryDocumentUploadDirectory = path.resolve(
  env.documentStorageDir ?? path.join(env.uploadRoot, "beneficiary-documents"),
);

mkdirSync(beneficiaryDocumentUploadDirectory, { recursive: true });

const storage = multer.diskStorage({
  destination(req, file, callback) {
    callback(null, beneficiaryDocumentUploadDirectory);
  },
  filename(req, file, callback) {
    callback(null, `${randomUUID()}.upload`);
  },
});

export const uploadBeneficiaryDocument = multer({
  storage,
  limits: {
    files: 1,
    fileSize: BENEFICIARY_DOCUMENT_MAX_BYTES,
    fields: 2,
    parts: 3,
    fieldSize: 256,
  },
}).single("file");

export const uploadMobileIntakeFiles = multer({
  storage,
  limits: { files: 7, fileSize: BENEFICIARY_DOCUMENT_MAX_BYTES, fields: 1, parts: 8, fieldSize: 16 * 1024 },
}).fields([{ name: "documents", maxCount: 6 }, { name: "selfie", maxCount: 1 }]);
