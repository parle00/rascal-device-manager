import type { ApSecurity, ApBand, OperationHistoryEntryDto, OperationStatus, OperationType, WifiSecurity } from '@shared/types';

export interface User {
  id: number;
  username: string;
  passwordHash: string;
  mustChangePassword: boolean;
  createdAt: string;
  updatedAt: string;
  lastLoginAt: string | null;
  passwordChangedAt: string | null;
}

export interface Session {
  id: string;
  userId: number;
  csrfToken: string;
  createdAt: string;
  lastSeenAt: string;
  expiresAt: string;
  ip: string | null;
  userAgent: string | null;
  /** Boot the session was created in; sessions of an earlier boot are invalid. */
  bootId: string | null;
  /** Monotonic ms since boot — authoritative for absolute and idle expiry. */
  createdMono: number | null;
  lastSeenMono: number | null;
}

export type SecretType = 'psk-hex' | 'passphrase';

export interface SavedNetwork {
  id: number;
  ssid: string;
  security: WifiSecurity;
  hidden: boolean;
  autoConnect: boolean;
  priority: number;
  providerRef: string | null;
  lastConnectedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Only ever handled inside services/providers; never mapped to a DTO. */
export interface SavedNetworkSecret {
  secret: string | null;
  secretType: SecretType | null;
}

export interface Operation<TPayload = Record<string, unknown>, TResult = unknown> {
  id: string;
  type: OperationType;
  status: OperationStatus;
  stage: string;
  message: string | null;
  errorCode: string | null;
  payload: TPayload;
  result: TResult | null;
  history: OperationHistoryEntryDto[];
  deadlineAt: string | null;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
}

export interface AuditEntry {
  id: number;
  at: string;
  actor: string | null;
  action: string;
  target: string | null;
  ip: string | null;
  details: Record<string, unknown> | null;
}

/** Full AP configuration including the secret. Internal only. */
export interface ApConfig {
  ssid: string;
  security: ApSecurity;
  passphrase: string | null;
  ipAddress: string;
  subnetMask: string;
  dhcpStart: string;
  dhcpEnd: string;
  channel: number;
  band: ApBand;
  countryCode: string;
}
