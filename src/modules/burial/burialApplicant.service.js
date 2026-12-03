import { createHmac, timingSafeEqual } from 'node:crypto';
import PDFDocument from 'pdfkit';
import QRCode from 'qrcode';
import { env } from '../../config/env.js';
import prisma from '../../lib/prisma.js';
import { AppError } from '../../utils/AppError.js';
import { idempotencyRequestHash } from '../../utils/idempotency.js';

export const burialLetterDownloadAction = 'MOBILE_BURIAL_LETTER_DOWNLOADED';
const referencePattern = /^BR-([A-F0-9]{8}(?:-[A-F0-9]{4}){3}-[A-F0-9]{12})$/;
const date = value => new Intl.DateTimeFormat('en-PH', { dateStyle: 'long', timeZone: 'Asia/Manila' }).format(new Date(value));
const localDay = value => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Manila', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(value));

export const letterAvailable = referral => referral.status === 'ISSUED' ||
  (referral.status === 'CLOSED' && referral.responseOutcome === 'APPROVED_BY_OFFICE');
export const burialTrackingSelect = { referralId: true, status: true, responseOutcome: true };
const letterSelect = { ...burialTrackingSelect, letterSnapshot: true, letterHash: true, issuedAt: true };

export async function listMobileBurialReferrals(beneficiaryId) {
  const referrals = await prisma.burialReferral.findMany({ where: { beneficiaryId },
    orderBy: [{ createdAt: 'desc' }, { referralId: 'desc' }],
    select: { ...burialTrackingSelect, deceasedName: true, deathDate: true, relationship: true,
      receivingOffice: true, createdAt: true, issuedAt: true, closedAt: true, letterSnapshot: true },
  });
  if (!referrals.length) return [];
  const intakes = await prisma.mobileIntake.findMany({
    where: { kind: 'BURIAL', referralId: { in: referrals.map(item => item.referralId) }, account: { beneficiaryId, status: 'LINKED' } },
    orderBy: [{ submittedAt: 'asc' }, { intakeId: 'asc' }], select: { intakeId: true, referralId: true },
  });
  const intakeIds = new Map();
  for (const intake of intakes) if (!intakeIds.has(intake.referralId)) intakeIds.set(intake.referralId, intake.intakeId);
  return referrals.map(({ responseOutcome, letterSnapshot, ...referral }) => ({
    ...referral, letterReference: letterSnapshot?.reference ?? null,
    letterAvailable: letterAvailable({ ...referral, responseOutcome }),
    ...(referral.status === 'CLOSED' && { outcome: responseOutcome }),
    ...(intakeIds.has(referral.referralId) && { intakeId: intakeIds.get(referral.referralId) }),
  }));
}

export function burialVerificationCode(referralId, letterHash) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const mac = createHmac('sha256', env.mobileAuthSecret || env.jwtAccessSecret)
    .update(`burial-letter:v1:${referralId}:${letterHash}`).digest();
  const bits = mac.readBigUInt64BE();
  return Array.from({ length: 10 }, (_, index) => alphabet[Number((bits >> BigInt(59 - 5 * index)) & 31n)]).join('');
}

function snapshotIntact(referral) {
  return Boolean(referral.issuedAt && referral.letterSnapshot?.templateVersion === 1 &&
    referral.letterSnapshot.reference === `BR-${referral.referralId.toUpperCase()}` &&
    referral.letterHash === idempotencyRequestHash(referral.letterSnapshot));
}

export async function verifyBurialLetter(reference, code) {
  const ref = typeof reference === 'string' && reference.length === 39 ? reference.toUpperCase().match(referencePattern) : null;
  const normalized = typeof code === 'string' && code.length === 10 ? code.toUpperCase() : '';
  if (!ref || !/^[A-Z2-7]{10}$/.test(normalized)) return { valid: false, status: 'Not valid' };
  const referralId = ref[1].toLowerCase();
  const referral = await prisma.burialReferral.findUnique({ where: { referralId }, select: letterSelect });
  const expected = burialVerificationCode(referralId, referral?.letterHash ?? '0'.repeat(64));
  if (!timingSafeEqual(Buffer.from(normalized), Buffer.from(expected)) || !referral ||
      !['ISSUED', 'CLOSED'].includes(referral.status) || !snapshotIntact(referral)) return { valid: false, status: 'Not valid' };
  const { deceasedName, receivingOffice } = referral.letterSnapshot;
  return { valid: true, status: referral.status === 'ISSUED' ? 'Issued' : 'Response recorded',
    issuedDate: localDay(referral.issuedAt), receivingOffice,
    deceasedInitials: deceasedName.trim().split(/\s+/u).map(word => word.match(/\p{L}/u)?.[0]?.toUpperCase()).filter(Boolean).join(''),
  };
}

async function renderLetter(letter, issuedAt, code, verifyUrl) {
  const qr = await QRCode.toBuffer(verifyUrl, { width: 256, margin: 4 });
  const pdf = new PDFDocument({ size: 'A4', margin: 48, info: { Title: 'Burial assistance referral - applicant copy' } });
  const chunks = [];
  const completed = new Promise((resolve, reject) => {
    pdf.on('data', chunk => chunks.push(chunk)).once('end', () => resolve(Buffer.concat(chunks))).once('error', reject);
  });
  pdf.font('Helvetica-Bold').fontSize(11).text('GarantiyAid').moveDown(0.5)
    .fontSize(12).text('APPLICANT COPY').moveDown(0.5)
    .fontSize(16).text(letter.sendingOffice).text('Referral for burial assistance assessment').moveDown(0.5);
  pdf.font('Helvetica').fontSize(10).text(`Reference: ${letter.reference}`)
    .text(`Prepared: ${date(letter.preparedAt)}`).text(`Issued: ${date(issuedAt)}`)
    .text('Official record copy - original signature is not reproduced.').moveDown();
  pdf.font('Helvetica-Bold').text(letter.receivingOffice).font('Helvetica').text(letter.receivingAddress).moveDown()
    .text('To the receiving officer:').moveDown(0.5)
    .text(`We refer ${letter.applicantName}, residing at ${letter.applicantAddress}, for assessment of a request for burial assistance concerning ${letter.deceasedName}, who died on ${date(letter.deathDate + 'T00:00:00Z')}.`).moveDown(0.5)
    .text(`Applicant’s relationship to the deceased: ${letter.relationship}.`).moveDown(0.5)
    .text(`Purpose of referral: ${letter.purpose}`).moveDown();
  pdf.font('Helvetica-Bold').text('Documents listed for this referral').font('Helvetica');
  letter.attachments.forEach((item, index) => pdf.text(`${index + 1}. ${item.label}`));
  pdf.moveDown().text('Please assess this request under your office’s applicable requirements and procedures. This referral does not establish eligibility, approve assistance, guarantee payment, or confirm that assistance was released.')
    .moveDown().text('Respectfully,').font('Helvetica-Bold').text(letter.signatoryName).font('Helvetica').text(letter.signatoryPosition)
    .moveDown().text('Referral for review. Confirm the receiving office’s accepted format and the signatory’s authority before official use. The receiving office handles any Guarantee Letter.');
  if (pdf.y + 185 > pdf.page.height - pdf.page.margins.bottom) pdf.addPage();
  pdf.moveDown().text('Present this copy with a valid ID. The receiving office can verify it at')
    .fillColor('#164e84').text(verifyUrl, { link: verifyUrl, underline: true }).fillColor('black')
    .moveDown(0.5).font('Helvetica-Bold').text(`Verification code: ${code}`).moveDown(0.5).image(qr, { width: 105 });
  pdf.end();
  return completed;
}

export async function getMobileBurialLetter(beneficiaryId, referralId) {
  const referral = await prisma.burialReferral.findFirst({ where: { beneficiaryId, referralId }, select: letterSelect });
  if (!referral) throw new AppError(404, 'REFERRAL_NOT_FOUND', 'Burial referral was not found.');
  if (!letterAvailable(referral)) throw new AppError(409, 'LETTER_NOT_AVAILABLE', 'The applicant letter is unavailable for this referral status.');
  if (!snapshotIntact(referral)) {
    console.warn({ event: 'BURIAL_LETTER_INTEGRITY_FAILED', referralId });
    throw new AppError(409, 'LETTER_INTEGRITY_FAILED', 'The letter could not be verified. Contact the barangay office.');
  }
  const { letterSnapshot, issuedAt, letterHash } = referral;
  const code = burialVerificationCode(referralId, letterHash);
  const url = new URL('/verify/burial', env.publicAppUrl);
  url.search = new URLSearchParams({ reference: letterSnapshot.reference, code }).toString();
  return { reference: letterSnapshot.reference, bytes: await renderLetter(letterSnapshot, issuedAt, code, url.href) };
}
