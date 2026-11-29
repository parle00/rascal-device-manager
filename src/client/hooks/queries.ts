import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  TERMINAL_OPERATION_STATUSES,
  type AccessPointConfigDto,
  type AccessPointConfigUpdateRequest,
  type AccessPointStatusDto,
  type ApConfigChangeResultDto,
  type AppMetaDto,
  type ConnectedClientDto,
  type DashboardSummaryDto,
  type LogLevel,
  type LogsDto,
  type OperationDto,
  type OperationStartedDto,
  type PowerActionResultDto,
  type SavedNetworkDto,
  type SavedNetworkUpdateRequest,
  type ServiceStatusDto,
  type SystemInfoDto,
  type SystemResourcesDto,
  type WifiConnectRequest,
  type WifiNetworksDto,
  type WifiStatusDto,
  type RadioCapabilitiesDto,
  type TimeStatusDto,
  type DiagnosticBundleDto,
} from '@shared/types';
import { api } from '@/lib/api';
import { pollingMode } from '@/lib/pollingMode';

export const qk = {
  meta: ['meta'] as const,
  dashboard: ['dashboard'] as const,
  wifiStatus: ['wifi', 'status'] as const,
  wifiNetworks: ['wifi', 'networks'] as const,
  saved: ['wifi', 'saved'] as const,
  apStatus: ['ap', 'status'] as const,
  apConfig: ['ap', 'config'] as const,
  apClients: ['ap', 'clients'] as const,
  sysInfo: ['system', 'info'] as const,
  sysResources: ['system', 'resources'] as const,
  sysServices: ['system', 'services'] as const,
  sysLogs: (source: string, level: string) => ['system', 'logs', source, level] as const,
  operation: (id: string) => ['operation', id] as const,
};

export const useMeta = () => useQuery({ queryKey: qk.meta, queryFn: () => api.get<AppMetaDto>('/meta'), staleTime: 60_000 });

export const useDashboard = () =>
  useQuery({ queryKey: qk.dashboard, queryFn: () => api.get<DashboardSummaryDto>('/dashboard/summary'), refetchInterval: () => pollingMode.pick(3000, 10_000) });

export const useWifiStatus = (fast = false) =>
  useQuery({ queryKey: qk.wifiStatus, queryFn: () => api.get<WifiStatusDto>('/wifi/status'), refetchInterval: () => pollingMode.pick(2000, fast ? 5000 : 10_000) });

export const useWifiNetworks = () =>
  useQuery({
    queryKey: qk.wifiNetworks,
    queryFn: () => api.get<WifiNetworksDto>('/wifi/networks'),
    // Poll quickly while a scan is running, slowly otherwise.
    refetchInterval: (q) => (q.state.data?.scanning || !q.state.data?.scannedAt ? 1000 : 20_000),
  });

export const useSavedNetworks = () => useQuery({ queryKey: qk.saved, queryFn: () => api.get<SavedNetworkDto[]>('/wifi/saved'), refetchInterval: 15000 });

export const useApStatus = (interval = 15_000) =>
  useQuery({
    queryKey: qk.apStatus,
    queryFn: () => api.get<AccessPointStatusDto>('/access-point/status'),
    refetchInterval: (q) => (q.state.data?.pendingChange ? 5000 : pollingMode.pick(4000, interval)),
  });

export const useRadioCapabilities = () =>
  useQuery({ queryKey: ['ap', 'radio'], queryFn: () => api.get<RadioCapabilitiesDto>('/access-point/radio'), staleTime: 60_000 });

export const useClearDfsQuarantine = () => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (channel: number | 'all') => api.post<{ cleared: number | 'all' }>('/access-point/radio/quarantine/clear', { channel }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['ap', 'radio'] }),
  });
};

export const useDiagnostics = (enabled: boolean) =>
  useQuery({ queryKey: ['ap', 'diagnostics'], queryFn: () => api.get<DiagnosticBundleDto[]>('/access-point/diagnostics'), enabled, staleTime: 15_000 });

export const fetchDiagnostic = (name: string) => api.get<{ name: string; text: string }>(`/access-point/diagnostics/${encodeURIComponent(name)}`);

export const useTimeStatus = () => useQuery({ queryKey: ['system', 'time'], queryFn: () => api.get<TimeStatusDto>('/system/time'), refetchInterval: 30_000 });

export const useApConfig = () => useQuery({ queryKey: qk.apConfig, queryFn: () => api.get<AccessPointConfigDto>('/access-point/config') });

export const useApClients = () =>
  useQuery({ queryKey: qk.apClients, queryFn: () => api.get<ConnectedClientDto[]>('/access-point/clients'), refetchInterval: 10_000 });

export const useSystemInfo = () => useQuery({ queryKey: qk.sysInfo, queryFn: () => api.get<SystemInfoDto>('/system/info'), refetchInterval: 30000 });

export const useSystemResources = () =>
  useQuery({ queryKey: qk.sysResources, queryFn: () => api.get<SystemResourcesDto>('/system/resources'), refetchInterval: 5000 });

export const useSystemServices = () =>
  useQuery({ queryKey: qk.sysServices, queryFn: () => api.get<ServiceStatusDto[]>('/system/services'), refetchInterval: 10000 });

export const useSystemLogs = (source: string, level: LogLevel | '', live: boolean) =>
  useQuery({
    queryKey: qk.sysLogs(source, level),
    queryFn: () => {
      const p = new URLSearchParams({ limit: '300' });
      if (source) p.set('source', source);
      if (level) p.set('level', level);
      return api.get<LogsDto>(`/system/logs?${p.toString()}`);
    },
    refetchInterval: live ? 4000 : false,
  });

/**
 * Polls an operation until it reaches a terminal state. Network errors are tolerated
 * (the AP may restart during the operation) — polling simply continues.
 */
export function useOperation<T = unknown>(id: string | null) {
  return useQuery({
    queryKey: qk.operation(id ?? 'none'),
    queryFn: () => api.get<OperationDto<T>>(`/operations/${id}`),
    enabled: !!id,
    retry: true,
    retryDelay: 1500,
    refetchInterval: (q) => {
      const s = q.state.data?.status;
      return s && TERMINAL_OPERATION_STATUSES.includes(s) ? false : 700;
    },
  });
}

export const isTerminal = (op: OperationDto | undefined) => !!op && TERMINAL_OPERATION_STATUSES.includes(op.status);

// ---------------------------------------------------------------------------
// Mutations
// ---------------------------------------------------------------------------

export function useScan() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api.post<OperationStartedDto>('/wifi/scan'),
    onSuccess: () => qc.invalidateQueries({ queryKey: qk.wifiNetworks }),
  });
}

export const useConnect = () => useMutation({ mutationFn: (req: WifiConnectRequest) => api.post<OperationStartedDto>('/wifi/connect', req) });

export const useDisconnect = () => useMutation({ mutationFn: () => api.post<OperationStartedDto>('/wifi/disconnect') });

export function useUpdateSaved() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, patch }: { id: number; patch: SavedNetworkUpdateRequest }) => api.patch<SavedNetworkDto>(`/wifi/saved/${id}`, patch),
    onSuccess: () => qc.invalidateQueries({ queryKey: qk.saved }),
  });
}

export function useForgetSaved() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => api.delete<{ deleted: boolean }>(`/wifi/saved/${id}`),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['wifi'] });
    },
  });
}

export const useUpdateApConfig = () =>
  useMutation({ mutationFn: (req: AccessPointConfigUpdateRequest) => api.patch<ApConfigChangeResultDto>('/access-point/config', req) });

export function useConfirmAp() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api.post<{ confirmed: boolean }>('/access-point/config/confirm'),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['ap'] }),
  });
}

export function useRevertAp() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api.post<{ reverted: boolean }>('/access-point/config/revert'),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['ap'] }),
  });
}

export const usePowerAction = () =>
  useMutation({ mutationFn: (action: 'reboot' | 'shutdown') => api.post<PowerActionResultDto>(`/system/${action}`, { confirm: true }) });
