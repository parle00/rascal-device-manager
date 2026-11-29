import { z } from 'zod';
import { isValidIPv4, isValidSsid, isValidSubnetMask } from '@shared/network';

export const ipv4 = z.string().trim().refine(isValidIPv4, 'Must be a valid IPv4 address');
export const subnetMask = z.string().trim().refine(isValidSubnetMask, 'Must be a valid subnet mask');
export const ssid = z.string().refine(isValidSsid, 'SSID must be 1–32 bytes without control characters');
export const bssid = z
  .string()
  .regex(/^[0-9a-fA-F]{2}(:[0-9a-fA-F]{2}){5}$/, 'Must be a MAC address')
  .transform((v) => v.toLowerCase());
export const idParam = z.object({ id: z.coerce.number().int().positive() });
export const uuidParam = z.object({ id: z.string().uuid() });

export const wifiSecurity = z.enum(['open', 'wep', 'wpa-psk', 'wpa2-psk', 'wpa-wpa2-psk', 'wpa2-wpa3', 'wpa3-sae', 'wpa2-enterprise']);
export const apSecurity = z.enum(['open', 'wpa2-psk', 'wpa2-wpa3', 'wpa3-sae']);
