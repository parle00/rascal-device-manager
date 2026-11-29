import type { ComponentType } from 'react';
import { Bookmark, LayoutDashboard, Radio, Server, Settings, Users, Wifi, type LucideIcon } from 'lucide-react';
import { DashboardPage } from '@/features/dashboard/DashboardPage';
import { WifiPage } from '@/features/wifi/WifiPage';
import { SavedNetworksPage } from '@/features/saved/SavedNetworksPage';
import { AccessPointPage } from '@/features/access-point/AccessPointPage';
import { ClientsPage } from '@/features/clients/ClientsPage';
import { SystemPage } from '@/features/system/SystemPage';
import { SettingsPage } from '@/features/settings/SettingsPage';

/**
 * Client-side feature modules. Adding a new screen (camera, GPIO, sensors, …) means adding
 * one entry here; routing and navigation are generated from this list.
 */
export interface ClientModule {
  id: string;
  path: string;
  label: string;
  icon: LucideIcon;
  section: 'Overview' | 'Network' | 'Device';
  component: ComponentType;
}

export const clientModules: ClientModule[] = [
  { id: 'dashboard', path: '/', label: 'Dashboard', icon: LayoutDashboard, section: 'Overview', component: DashboardPage },
  { id: 'wifi', path: '/wifi', label: 'Wi-Fi', icon: Wifi, section: 'Network', component: WifiPage },
  { id: 'saved', path: '/wifi/saved', label: 'Saved Networks', icon: Bookmark, section: 'Network', component: SavedNetworksPage },
  { id: 'access-point', path: '/access-point', label: 'Access Point', icon: Radio, section: 'Network', component: AccessPointPage },
  { id: 'clients', path: '/clients', label: 'Connected Devices', icon: Users, section: 'Network', component: ClientsPage },
  { id: 'system', path: '/system', label: 'System', icon: Server, section: 'Device', component: SystemPage },
  { id: 'settings', path: '/settings', label: 'Settings', icon: Settings, section: 'Device', component: SettingsPage },
];

export const NAV_SECTIONS = ['Overview', 'Network', 'Device'] as const;
