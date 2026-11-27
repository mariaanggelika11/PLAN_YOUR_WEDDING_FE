import { encryptText } from "@/features/auth/api/cryptographyApi";
import type {
  AuthSession,
  ChangePasswordData,
  ChangePasswordResult,
  LoginCredentials,
  OtpDeliveryResult,
  OtpPurpose,
  OtpVerificationResult,
} from "@/features/auth/types/auth";
import { PASSWORD_REGEX, validationMessages } from "@/features/auth/validation";
import { ApiError, apiRequest } from "@/shared/api/apiClient";
import { API_ROUTES } from "@/shared/config/apiRoutes";
import { dashboardRoute } from "@/shared/config/routes";
import type { ApiResponse } from "@/shared/types/api";
import type { UserRole } from "@/shared/types/models";

const SESSION_KEY = "pyw_auth_session";

interface BackendRole {
  id: number;
  roleName: string;
}

interface BackendLoginData {
  access_token: string;
  user: {
    id: number;
    email: string;
    fullname: string;
    isEmailVerified: boolean;
  };
  roles: BackendRole | null;
  listRoles: BackendRole[];
}

export class AuthError extends Error {
  constructor(
    message: string,
    /** Kode error stabil dari backend (mis. OTP_COOLDOWN, RESET_TOKEN_INVALID), bila ada. */
    public readonly code?: string,
  ) {
    super(message);
    this.name = "AuthError";
  }
}

const TOO_MANY_REQUESTS_MESSAGE =
  "Terlalu banyak permintaan. Silakan coba lagi beberapa saat lagi.";

function errorCode(error: ApiError): string | undefined {
  return (error.payload as { code?: string } | null | undefined)?.code;
}

/** Terjemahan ApiError umum (429, kode backend) menjadi AuthError yang membawa kodenya. */
function toAuthError(error: ApiError): AuthError {
  const code = errorCode(error);
  if (error.status === 429 && !code) return new AuthError(TOO_MANY_REQUESTS_MESSAGE);
  return new AuthError(error.message, code);
}

export class EmailVerificationRequiredError extends AuthError {
  constructor(public readonly email: string) {
    super("Email belum diverifikasi.");
    this.name = "EmailVerificationRequiredError";
  }
}

export async function login(credentials: LoginCredentials): Promise<AuthSession> {
  const email = credentials.email.trim().toLowerCase();
  try {
    const cipherText = await encryptText(credentials.password);

    const loginResponse = await apiRequest<ApiResponse<BackendLoginData>>(API_ROUTES.auth.login, {
      method: "POST",
      body: JSON.stringify({
        email,
        password: cipherText,
      }),
    });

    const backendSession = loginResponse.data;
    if (!backendSession.user.isEmailVerified) {
      throw new EmailVerificationRequiredError(backendSession.user.email);
    }

    const role = mapBackendRole(backendSession.roles?.roleName);
    const session: AuthSession = {
      user: {
        id: String(backendSession.user.id),
        name: backendSession.user.fullname,
        email: backendSession.user.email,
        role,
        status: "ACTIVE",
      },
      accessToken: backendSession.access_token,
      expiresAt: getJwtExpiry(backendSession.access_token),
    };

    persistSession(session, credentials.rememberMe);
    return session;
  } catch (error) {
    if (error instanceof AuthError) throw error;
    if (error instanceof ApiError) {
      const code = errorCode(error);
      // Backend menolak login yang email-nya belum diverifikasi (403) setelah password terbukti benar.
      if (code === "EMAIL_NOT_VERIFIED") throw new EmailVerificationRequiredError(email);
      if (code === "ACCOUNT_INACTIVE") throw new AuthError(error.message, code);
      if (error.status === 401) throw new AuthError("Email atau password tidak sesuai.");
      throw toAuthError(error);
    }
    throw new AuthError("Login gagal. Silakan coba kembali.");
  }
}

export async function requestPasswordReset(email: string): Promise<OtpDeliveryResult> {
  return runAuthRequest("Permintaan reset password gagal.", async () => {
    const response = await apiRequest<ApiResponse<OtpDeliveryResult>>(
      API_ROUTES.auth.forgotPassword,
      {
        method: "POST",
        body: JSON.stringify({ email: normalizeEmail(email) }),
      },
    );
    return requireOtpDelivery(response.data);
  });
}

export async function verifyOtp(
  email: string,
  otpCode: string,
  purpose: OtpPurpose,
): Promise<OtpVerificationResult> {
  return runAuthRequest("Verifikasi OTP gagal.", async () => {
    const response = await apiRequest<ApiResponse<OtpVerificationResult>>(
      API_ROUTES.auth.verifyOtp,
      {
        method: "POST",
        body: JSON.stringify({
          email: normalizeEmail(email),
          otpCode: otpCode.trim(),
          purpose,
        }),
      },
    );
    return requireOtpVerification(response.data);
  });
}

export async function resendOtp(email: string, purpose: OtpPurpose): Promise<OtpDeliveryResult> {
  return runAuthRequest("Kode OTP gagal dikirim ulang.", async () => {
    const response = await apiRequest<ApiResponse<OtpDeliveryResult>>(API_ROUTES.auth.resendOtp, {
      method: "POST",
      body: JSON.stringify({ email: normalizeEmail(email), purpose }),
    });
    return requireOtpDelivery(response.data);
  });
}

export async function changePassword(data: ChangePasswordData): Promise<ChangePasswordResult> {
  if (!PASSWORD_REGEX.test(data.newPassword)) {
    throw new AuthError(validationMessages.password);
  }
  if (data.newPassword !== data.confirmNewPassword) {
    throw new AuthError(validationMessages.confirmPassword);
  }

  return runAuthRequest("Password gagal diubah.", async () => {
    const cipherText = await encryptText(data.newPassword);
    const response = await apiRequest<ApiResponse<ChangePasswordResult>>(
      API_ROUTES.auth.changePassword,
      {
        method: "POST",
        body: JSON.stringify({
          resetToken: data.resetToken,
          newPassword: cipherText,
          confirmNewPassword: cipherText,
        }),
      },
    );
    if (!response.data?.changed) {
      throw new AuthError("Backend belum mengonfirmasi bahwa password berhasil diubah.");
    }
    return response.data;
  });
}

export function getSession(): AuthSession | null {
  if (typeof window === "undefined") return null;
  const raw =
    window.localStorage.getItem(SESSION_KEY) ?? window.sessionStorage.getItem(SESSION_KEY);
  if (!raw) return null;

  try {
    const session = JSON.parse(raw) as AuthSession;
    if (!session.accessToken || !session.user?.role) throw new Error("Invalid session");
    if (session.expiresAt && new Date(session.expiresAt).getTime() <= Date.now()) {
      clearSession();
      return null;
    }
    return session;
  } catch {
    clearSession();
    return null;
  }
}

/**
 * Clears the local session first so the UI is locked out immediately, then asks the backend to
 * revoke the token. Revocation is best-effort: a network failure must not keep the user signed in.
 */
export async function logout(): Promise<void> {
  const accessToken = getSession()?.accessToken;
  expireSession();
  if (!accessToken) return;

  try {
    await apiRequest<ApiResponse<null>>(API_ROUTES.auth.logout, {
      method: "POST",
      headers: { Authorization: `Bearer ${accessToken}` },
      keepalive: true,
    });
  } catch {
    // Token yang sudah expired/dicabut menghasilkan 401 — sesi lokal sudah dihapus di atas.
  }
}

/** Drops the local session and notifies listeners (other hooks, providers, tabs via storage). */
export function expireSession() {
  clearSession();
  if (typeof window !== "undefined") window.dispatchEvent(new Event("pyw-auth-change"));
}

export function getDashboardRoute(role: UserRole) {
  return dashboardRoute(role.toLowerCase() as "admin" | "vendor" | "customer");
}

function mapBackendRole(roleName?: string): UserRole {
  const normalized = roleName
    ?.trim()
    .toUpperCase()
    .replace(/[\s-]+/g, "_");
  if (normalized === "ADMIN" || normalized === "ADMINISTRATOR") return "ADMIN";
  if (normalized === "VENDOR") return "VENDOR";
  if (normalized === "CUSTOMER") return "CUSTOMER";
  if (!normalized) throw new AuthError("Akun belum memiliki role utama.");
  throw new AuthError(`Role utama \"${roleName}\" belum didukung oleh aplikasi.`);
}

function persistSession(session: AuthSession, rememberMe: boolean) {
  if (typeof window === "undefined") return;
  const storage = rememberMe ? window.localStorage : window.sessionStorage;
  const otherStorage = rememberMe ? window.sessionStorage : window.localStorage;
  otherStorage.removeItem(SESSION_KEY);
  storage.setItem(SESSION_KEY, JSON.stringify(session));
  document.cookie = `pyw_role=${session.user.role}; path=/; samesite=lax${rememberMe ? "; max-age=2592000" : ""}`;
  window.dispatchEvent(new Event("pyw-auth-change"));
}

function clearSession() {
  if (typeof window === "undefined") return;
  window.localStorage.removeItem(SESSION_KEY);
  window.sessionStorage.removeItem(SESSION_KEY);
  document.cookie = "pyw_role=; path=/; max-age=0; samesite=lax";
}

function getJwtExpiry(token: string): string | undefined {
  try {
    const payloadPart = token.split(".")[1];
    if (!payloadPart) return undefined;
    const base64 = payloadPart.replace(/-/g, "+").replace(/_/g, "/");
    const payload = JSON.parse(atob(base64)) as { exp?: number };
    return payload.exp ? new Date(payload.exp * 1000).toISOString() : undefined;
  } catch {
    return undefined;
  }
}

async function runAuthRequest<T>(fallbackMessage: string, request: () => Promise<T>): Promise<T> {
  try {
    return await request();
  } catch (error) {
    if (error instanceof AuthError) throw error;
    if (error instanceof ApiError) throw toAuthError(error);
    throw new AuthError(fallbackMessage);
  }
}

function normalizeEmail(email: string) {
  return email.trim().toLowerCase();
}

function requireOtpDelivery(result: OtpDeliveryResult | null | undefined): OtpDeliveryResult {
  if (!result?.sent) {
    throw new AuthError("Backend belum mengonfirmasi bahwa kode OTP berhasil dikirim.");
  }
  return result;
}

function requireOtpVerification(
  result: OtpVerificationResult | null | undefined,
): OtpVerificationResult {
  if (!result?.verified) {
    throw new AuthError("Backend belum mengonfirmasi bahwa kode OTP berhasil diverifikasi.");
  }
  return result;
}
