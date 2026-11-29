import { z } from 'zod';
import { apSecurity, ipv4, ssid, subnetMask } from './common';

export const apConfigPatchSchema = z
  .object({
    ssid: ssid.optional(),
    password: z.string().max(63).optional(),
    security: apSecurity.optional(),
    ipAddress: ipv4.optional(),
    subnetMask: subnetMask.optional(),
    dhcpStart: ipv4.optional(),
    dhcpEnd: ipv4.optional(),
    channel: z.number().int().min(1).max(196).optional(),
    band: z.enum(['2.4GHz', '5GHz']).optional(),
  })
  .strict();
