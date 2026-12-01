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
  backing_up: { label: 'Backing up current configuration', tone: 'neutral' },
  disconnecting: { label: 'Disconnecting current Wi-Fi', tone: 'accent' },
  aligning_channel: { label: 'Moving access point to the new channel', tone: 'warning', description: 'Devices on the local Wi-Fi may disconnect for a few seconds.' },
  verifying_ap: { label: 'Verifying access point, address and DHCP', tone: 'accent' },
  connecting: { label: 'Connecting', tone: 'accent' },
  authenticating: { label: 'Authenticating', tone: 'accent' },
  obtaining_ip: { label: 'Obtaining IP Address', tone: 'accent' },
  verifying_connection: { label: 'Verifying network, lease and channel', tone: 'accent' },
  verifying_internet: { label: 'Checking Internet access', tone: 'accent' },
  committing: { label: 'Saving configuration', tone: 'accent' },
  connected: { label: 'Connected · Internet Available', tone: 'success' },
  connected_no_internet: { label: 'Connected · Internet not confirmed yet', tone: 'warning' },
  incorrect_password: { label: 'Incorrect Password', tone: 'danger' },
  network_unavailable: { label: 'Network Unavailable', tone: 'danger' },
  connection_failed: { label: 'Connection Failed', tone: 'danger' },
  channel_alignment_failed: { label: 'Access Point Channel Change Failed', tone: 'danger' },
  subnet_conflict: { label: 'Network Conflicts With the Device Network', tone: 'danger' },
  timeout: { label: 'Connection Timed Out', tone: 'danger' },
  rolling_back: { label: 'Disconnecting from the target network', tone: 'warning' },
  restoring_ap: { label: 'Restoring access point channel', tone: 'warning' },
  restoring_wifi: { label: 'Restoring previous Wi-Fi configuration', tone: 'warning' },
  verifying_rollback: { label: 'Verifying local access and previous connection', tone: 'warning' },
  guard_rollback: { label: 'Independent network guard rollback', tone: 'warning' },
};

export const ROLLBACK_STAGES = ['rolling_back', 'restoring_ap', 'restoring_wifi', 'verifying_rollback', 'guard_rollback'];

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

/** One place that turns an Internet status into words (unknown/checking is never "No Internet"). */
export function internetLabel(status: string, connected: boolean): { badge: string; text: string; tone: Tone } {
  if (!connected) return { badge: 'Offline', text: 'No external connection', tone: 'neutral' };
  switch (status) {
    case 'available':
      return { badge: 'Available', text: 'Reachable', tone: 'success' };
    case 'limited':
      return { badge: 'Limited', text: 'Captive portal or isolated network suspected', tone: 'warning' };
    case 'unavailable':
      return { badge: 'No Internet', text: 'Connected without Internet', tone: 'warning' };
    default:
      return { badge: 'Checking…', text: 'Checking Internet access…', tone: 'accent' };
  }
}
