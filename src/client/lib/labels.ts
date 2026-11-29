import type { ApChannelImpact, ApSecurity, ServiceState, WifiSecurity } from '@shared/types';

export const SECURITY_LABEL: Record<WifiSecurity | ApSecurity, string> = {
  open: 'Open',
  wep: 'WEP',
  'wpa-psk': 'WPA',
  'wpa2-psk': 'WPA2',
  'wpa-wpa2-psk': 'WPA/WPA2',
  'wpa2-wpa3': 'WPA2/WPA3',
  'wpa3-sae': 'WPA3',
  'wpa2-enterprise': 'WPA2-Enterprise',
};

export type Tone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger' | 'info';

export interface StageInfo {
  label: string;
  tone: Tone;
  description?: string;
}

/** User-facing labels for the connection state machine. */
export const CONNECT_STAGE: Record<string, StageInfo> = {
  queued: { label: 'Preparing', tone: 'neutral' },
  backing_up: { label: 'Saving current configuration', tone: 'neutral' },
  aligning_channel: { label: 'Aligning access point channel', tone: 'warning', description: 'Devices on the local Wi-Fi may disconnect for a few seconds.' },
  connecting: { label: 'Connecting', tone: 'accent' },
  authenticating: { label: 'Authenticating', tone: 'accent' },
  obtaining_ip: { label: 'Obtaining IP Address', tone: 'accent' },
  verifying_internet: { label: 'Checking Internet access', tone: 'accent' },
  connected: { label: 'Connected · Internet Available', tone: 'success' },
  connected_no_internet: { label: 'Connected Without Internet', tone: 'warning' },
  incorrect_password: { label: 'Incorrect Password', tone: 'danger' },
  network_unavailable: { label: 'Network Unavailable', tone: 'danger' },
  connection_failed: { label: 'Connection Failed', tone: 'danger' },
  timeout: { label: 'Connection Timed Out', tone: 'danger' },
  rolling_back: { label: 'Restoring previous connection', tone: 'warning' },
};

export const SERVICE_TONE: Record<ServiceState, Tone> = {
  active: 'success',
  activating: 'warning',
  deactivating: 'warning',
  inactive: 'neutral',
  failed: 'danger',
  unknown: 'neutral',
};

export const IMPACT_INFO: Record<ApChannelImpact, { label: string; tone: Tone; description: string } | null> = {
  none: null,
  'channel-change': {
    label: 'Channel change',
    tone: 'warning',
    description: 'The local access point will move to this network’s channel. Connected devices may drop for a few seconds.',
  },
  'band-change': {
    label: 'Band change',
    tone: 'warning',
    description: 'The local access point will switch bands to follow this network. Devices that only support 2.4 GHz may lose access to the panel.',
  },
  unsupported: {
    label: 'Not supported',
    tone: 'danger',
    description: 'This channel (DFS / 6 GHz) cannot be shared with the local access point on a single radio.',
  },
};
