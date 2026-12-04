import { callFunction } from '../supabase';

export async function sendWhatsAppOtp(phone: string, purpose?: 'login' | 'signup' | 'reset' | 'verify') {
  return callFunction('send_whatsapp_otp', purpose ? { phone, purpose } : { phone });
}

// `action: 'signup'` is what the server's change-number path expects: it
// accepts OTP rows with purpose `signup` or `verify`, verifies the code and
// writes profiles.whatsapp_number / whatsapp_verified itself. The action is
// required by the Edge Function -- a request without one is a 400.
export async function verifyOtpForExistingUser(input: { phone: string; otp: string; userId: string }) {
  return callFunction('verify_whatsapp_otp', {
    action: 'signup',
    phone: input.phone,
    phone_e164: '+' + input.phone,
    otp: input.otp,
    user_id: input.userId,
  });
}

export async function verifyOtpLogin(phone: string, otp: string) {
  return callFunction('verify_whatsapp_otp', { action: 'login', phone, otp });
}

export async function verifyOtpReset(phone: string, otp: string) {
  return callFunction('verify_whatsapp_otp', { action: 'reset_verify', phone, otp });
}

export async function completePasswordReset(input: { phone: string; newPassword: string; resetToken: string }) {
  return callFunction('verify_whatsapp_otp', {
    action: 'reset_password',
    phone: input.phone,
    new_password: input.newPassword,
    reset_token: input.resetToken,
  });
}
