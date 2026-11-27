import type { User, UserRole } from "@/shared/types/models";

export type { UserRole };

export interface LoginCredentials {
  email: string;
  password: string;
  rememberMe: boolean;
}

export interface AuthSession {
  user: User;
  accessToken: string;
  expiresAt?: string;
}

export type OtpPurpose = "register" | "forgot_password";

export interface OtpDeliveryResult {
  email: string;
  purpose: OtpPurpose;
  sent: boolean;
}

export interface OtpVerificationResult {
  email: string;
  purpose: OtpPurpose;
  verified: boolean;
  /** Hanya ada untuk purpose forgot_password: bukti sesi reset, wajib dikirim ke change-password. */
  resetToken?: string;
}

export interface ChangePasswordData {
  /** resetToken dari verifyOtp (forgot_password); backend mengambil user dari token ini. */
  resetToken: string;
  newPassword: string;
  confirmNewPassword: string;
}

export interface ChangePasswordResult {
  email: string;
  changed: boolean;
}
