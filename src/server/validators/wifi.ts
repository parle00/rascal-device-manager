import { z } from 'zod';
import { bssid, ssid, wifiSecurity } from './common';

export const connectSchema = z
  .object({
    ssid,
    bssid: bssid.optional(),
    // Validated in detail by WifiService (depends on the security type). Never logged.
    password: z.string().max(63).optional(),
    hidden: z.boolean().optional(),
    security: wifiSecurity.optional(),
    savedNetworkId: z.number().int().positive().optional(),
    save: z.boolean().optional(),
    autoConnect: z.boolean().optional(),
  })
  .strict();

export const savedNetworkPatchSchema = z
  .object({
    autoConnect: z.boolean().optional(),
    priority: z.number().int().min(-1000).max(10000).optional(),
  })
  .strict()
  .refine((v) => v.autoConnect !== undefined || v.priority !== undefined, 'Nothing to update');
