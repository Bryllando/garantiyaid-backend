import { optionalPhilippineMobileSchema } from "../../lib/philippine-mobile.js";

const mobileNumberSchema = optionalPhilippineMobileSchema();

export function normalizeMobileContact(value) {
  const parsed = mobileNumberSchema.safeParse(value);
  return parsed.success ? parsed.data ?? null : null;
}

export function verifiedMobileNumber(phoneLogin) {
  return phoneLogin?.verifiedAt && !phoneLogin.deletedAt ? normalizeMobileContact(phoneLogin.contactNumber) : null;
}

export function registrationIntakeDetails(details, phoneLogin) {
  // Mobile accounts currently verify the phone number through OTP. There is no verified email on the login.
  return { ...details, contactNumber: verifiedMobileNumber(phoneLogin), email: null };
}
