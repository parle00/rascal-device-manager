import { useSyncExternalStore } from 'react';
import { connectionStore } from '@/lib/api';

export const useConnectionLost = () => useSyncExternalStore(connectionStore.subscribe, connectionStore.get);
