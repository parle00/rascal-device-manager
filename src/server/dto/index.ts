/**
 * Request DTOs are inferred from the Zod validators (single source of truth for validation)
 * and checked against the shared contract types used by the client.
 */
import type { z } from 'zod';
import type { AccessPointConfigUpdateRequest, ChangePasswordRequest, LoginRequest, SavedNetworkUpdateRequest, WifiConnectRequest } from '@shared/types';
import type { apConfigPatchSchema, changePasswordSchema, connectSchema, loginSchema, logsQuerySchema, savedNetworkPatchSchema } from '../validators';

export type LoginBody = z.infer<typeof loginSchema>;
export type ChangePasswordBody = z.infer<typeof changePasswordSchema>;
export type ConnectBody = z.infer<typeof connectSchema>;
export type SavedNetworkPatchBody = z.infer<typeof savedNetworkPatchSchema>;
export type ApConfigPatchBody = z.infer<typeof apConfigPatchSchema>;
export type LogsQuery = z.infer<typeof logsQuerySchema>;

// Compile-time guarantees that validators and the shared API contract stay in sync.
type Assert<T extends true> = T;
type Extends<A, B> = A extends B ? true : false;
export type _ContractChecks = [
  Assert<Extends<LoginBody, LoginRequest>>,
  Assert<Extends<ChangePasswordBody, ChangePasswordRequest>>,
  Assert<Extends<ConnectBody, WifiConnectRequest>>,
  Assert<Extends<SavedNetworkPatchBody, SavedNetworkUpdateRequest>>,
  Assert<Extends<ApConfigPatchBody, AccessPointConfigUpdateRequest>>,
];

export type * from '@shared/types';
