# Beneficiary mobile account linking

One person has one canonical `Beneficiary.beneficiaryId`. A mobile login is a separate identity, linked only after staff verify account ownership and supporting records. Staff reuse the existing beneficiary record or register one during review. Enrollment approval and claim verification still follow the staff workflows.

## Staff workflow

Open **Beneficiaries → Mobile account requests** as Admin or Barangay Facilitator. A facilitator sees only their assigned barangay. DSWD can read the connection on the beneficiary record but cannot approve account links.

1. Choose a request and compare its submitted name and birth date with the existing record. Search other spellings if necessary; imported beneficiaries are included.
2. Confirm the person and account ownership against supporting evidence. For accounts created by phone OTP, wait for the registration request with a photo ID and live selfie before linking. After linking, the photo ID and any submitted supporting files appear in the beneficiary record.
3. Choose the correct record, select **Review account link**, confirm identity, and record the evidence checked. The database permits one linked account per beneficiary and one request per trusted mobile identity.
4. If details are wrong, choose **Request correction** and write a reason. The mobile app reads that reason and resubmits the corrected request with its latest revision.
5. If no beneficiary exists, choose **Register and link beneficiary**. Verify the submitted details, complete the registration fields, and record the evidence checked. The verified record and the link are saved together. Use account recovery for a person with an occupied link.

The reviewer, reason, target beneficiary, time, and request revision are audit logged. Conflicting/stale decisions fail with 409; refresh before deciding again. Approved links cannot be reassigned through these endpoints. Account recovery or a suspected incorrect link must go to the administrator for investigation; there is no silent unlink/merge shortcut.

## Beneficiary phone app

The Expo client uses the hosted API prefix `/api/v1/mobile`. Configure `EXPO_PUBLIC_API_URL` at build time. The preview and production EAS profiles point to the hosted web API.

Set `MOBILE_AUTH_MODE=SMS` and a persistent, private `MOBILE_AUTH_SECRET` of at least 32 characters on the API. OTP delivery uses the existing configured SimGate gateway or an explicit `MOBILE_SMS_SEMAPHORE_API_KEY`. The development OTP mode works only outside production. Generate the Prisma client, apply migration `20261127010000_shared_mobile_claims` with the usual deployment migrations, and release the API, staff interface and mobile build together. Existing signed-assertion integrations can continue using the contract below.

1. Registration creates a phone login. Verifying its OTP submits one link request. The staff account review screen connects the request to the existing beneficiary and shows potential matches within the authorized barangay. For an already-linked person, refer the requester to account recovery.
2. After linking, the beneficiary uploads a JPEG or PNG photo ID, gives consent, and captures a selfie. The remote processor compares one ID portrait with one live face. ID approval requires a successful real-mode comparison, an accepted document, current consent, and a System Admin decision in **Beneficiaries → Mobile account requests → Linked accounts**. Declined matches and service outages return a correction status. Production requires the configured private face service and durable document storage.
3. An approved beneficiary opens their mobile pass for an allocated, scheduled distribution. Existing printed passes continue to validate. New staff issuance and reissue endpoints are retired.
4. Staff preview the pass before confirming. A DSWD confirmation authorizes the displayed allocation. If a later biometric or signature check completes the claim, settlement rechecks the authorizer, amount, and holds. Other claims continue to the DSWD settlement queue. Physical handover uses the facilitator release and receipt workflow. The mobile wallet displays the posted simulated balance and ledger reference.

The opt-in HTTP acceptance test `test/mobileClaims.integration.test.js` uses a disposable loopback database named `garantiyaid_mobile_test`, development OTP, and a controlled face-service response. Set `RUN_MOBILE_CLAIM_INTEGRATION=1` for that test after applying migrations. A physical-device walkthrough separately verifies SMS delivery, selfie liveness and camera scanning.

## Mobile request submissions

The shared API accepts complete evidence packages before linking. After applying the mobile intake migration, an OTP-authenticated mobile client can call `GET /api/v1/mobile/intakes` to see its own submissions and correction targets. Submit or resubmit with `POST /api/v1/mobile/intakes` using multipart form data. Include a JSON `submission` field and one `documents` file per entry in its `documents` array, in the same order. Upload limits are six documents at 5 MiB each. Document entries use the existing `documentType` and optional `documentName` fields.

- `REGISTRATION` uses `details` with the standard beneficiary registration fields, `photoIdIndex` identifying the JPEG or PNG ID document, `consentVersion: "mobile-intake-selfie-v1"`, and `consentGiven: true`. Include a live `selfie` JPEG or PNG file. The staff inbox uses the existing account request ID. Optionally include `programId` from `GET /api/v1/mobile/beneficiaries/me/document-requirements`. When staff link the record, the API attaches the files and submits a pending enrollment if its document requirements are met. If files are missing or applications have closed, the intake records the reason and the account link can still finish.
- `BURIAL` uses a stable client-generated UUID `intakeId` and `details` with `deceasedName`, `deathDate` (YYYY-MM-DD), `relationship`, and `purpose`. The living applicant uses their own OTP session. Staff can prepare a draft referral or attach the files to a matching editable referral after the applicant is linked.
- To answer a correction, include the revision from `GET /api/v1/mobile/intakes` and send the corrected package. An unchanged retry of a submitted package returns its existing state. A completed request retains its review history.
- Linked beneficiaries can add missing files to their supporting documents and send `{ programId }` to `POST /api/v1/mobile/beneficiaries/me/enrollments`. A repeated submission for the same program returns the existing enrollment. A case returned for correction goes back to pending review when the submitted files meet its requirements.

The consent screen must disclose the comparison of the live selfie to the photo ID or a trusted reference already associated with the selected beneficiary. It must also disclose that authorized System Administrators can privately preview the selfie for up to 24 hours. The new routes depend on the configured field encryption key and private document storage. Raw selfies are encrypted in the database and are cleared when staff resolve the submission or the preview expires.

## External signed-assertion clients

Configure the API with the mobile backend's **RSA public key** in `MOBILE_AUTH_PUBLIC_KEY`, plus matching `MOBILE_AUTH_ISSUER` and `MOBILE_AUTH_AUDIENCE`. The private signing key stays on the trusted mobile backend. Never bundle it or the staff JWT secret in the mobile app.

After authenticating a real mobile user, that trusted backend issues an **RS256** bearer assertion:

```json
{
  "iss": "garantiyaid-mobile",
  "aud": "garantiyaid-beneficiary-api",
  "sub": "stable-user-id-from-your-mobile-backend",
  "type": "beneficiary",
  "iat": 1794182400,
  "exp": 1794183000
}
```

Use current timestamps, at most 15 minutes lifetime, RSA keys of at least 2048 bits, HTTPS outside local development, and a subject that does not change when email/phone changes. The API verifies signature, algorithm, issuer, audience, type, expiry, and subject. A client-supplied account ID, beneficiary ID, email, or phone number never authorizes a link. A mobile assertion does not authorize staff APIs. Without a configured key, the mobile endpoints return `503 MOBILE_AUTH_NOT_CONFIGURED`.

If your mobile app uses Firebase, Supabase, or another identity provider, exchange its verified identity on **your trusted backend** for this assertion. Do not send an arbitrary provider token to these endpoints; a provider-specific verifier/exchange is not implemented here.

### API contract

All paths below are relative to `/api/v1`. Send `Authorization: Bearer <mobile assertion>` and `Content-Type: application/json`.

**GET `/mobile/barangays?page=1&pageSize=50`** lists active service barangay IDs, names, cities and provinces. Load later pages according to `pagination.totalPages`. Use these IDs when connecting existing mobile accounts; do not guess IDs or rely on matching barangay names alone. This endpoint contains no people or staff directory.

**GET `/mobile/me`** returns `{ success: true, data: { account, beneficiary } }`. Before submission both are null. `account.status` is `PENDING`, `REJECTED`, or `LINKED`; it includes `revision` and the correction `reviewNote`. `beneficiary` contains only the linked active person's ID, name, birth date, barangay and status. An inactive record returns no active beneficiary. No mobile caller can search other people's records or possible matches.

**POST `/mobile/link-request`**, initial request:

```json
{
  "firstName": "Maria",
  "middleName": null,
  "lastName": "Santos",
  "birthDate": "1990-01-12",
  "barangayId": "11111111-1111-4111-8111-111111111111"
}
```

Use a real active barangay ID. To correct an existing unlinked request, include `revision` from the latest GET. Repeating the same pending submission reuses the request; edits require the current revision. A linked account cannot request a different person. The response contains the saved account; it never creates a beneficiary. Read status on app sign-in, return from background, and after user-initiated refresh; do not poll continuously.

**Staff APIs:** GET `/mobile-account-requests?status=PENDING&page=1&pageSize=20`; POST `/mobile-account-requests/:accountId/decision` with either `{ decision: "LINK", beneficiaryId, confirmedIdentity: true, revision, note }` or `{ decision: "REJECT", revision, note }`. Staff authentication and role/barangay scope are mandatory. Both return safe account details; external login subjects are not exposed.

## Imports, pictures, and identity

Existing imports continue to flag exact identity/email/PhilSys duplicates instead of merging or overwriting them. Matching depends on the quality of the submitted data; spelling changes and different biographical details require staff investigation. Account linking avoids a second beneficiary from mobile registration, but cannot determine by itself whether two differently named records represent the same human.

A mobile avatar is not a verified face profile. This change does not upload or expose profile photos and never turns an avatar into biometric evidence. Existing consent, face enrollment, duplicate review, and claim checks remain separate.

## Apply and verify

Run `npm run prisma:migrate:deploy` and `npm run prisma:generate`, then restart the existing API terminal. The additive migration creates only the mobile-account table, unique indexes, and link-state constraint; existing beneficiaries are untouched.

`node --test test/mobileAccount.test.js` uses synthetic identities and mocked persistence. For real PostgreSQL uniqueness/state checks, run `$env:RUN_MOBILE_LINK_DATABASE_TESTS='1'; node --test test/mobileAccount.database.test.js` in PowerShell. All database fixtures run in transactions that always roll back. No real beneficiary is linked by these checks.
