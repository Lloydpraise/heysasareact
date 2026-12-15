import { useCallback, useEffect, useState } from 'react';
import { getSettings, getSettingsCached, settingsCacheKey } from '../services/settingsService';
import { peekCache, writeCache } from '../lib/resourceCache';

// The business row (is WhatsApp connected, name, ...). Shares the settings that Preferences and the campaign screens
// already loaded, so Leads and Analytics do not each ask for them again; refetch() always asks fresh.
export function useBusinessConnection() {
  const [business, setBusiness] = useState(() => peekCache(settingsCacheKey())?.value?.business ?? null);
  const [loading, setLoading] = useState(() => !peekCache(settingsCacheKey()));

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const settings = await getSettings();
      writeCache(settingsCacheKey(), settings);
      setBusiness(settings.business || null);
    } catch (error) {
      console.error('[useBusinessConnection] load failed:', error);
      setBusiness(null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    let mounted = true;
    getSettingsCached(60_000)
      .then((settings) => {
        if (mounted) setBusiness(settings.business || null);
      })
      .catch((error) => {
        console.error('[useBusinessConnection] load failed:', error);
        if (mounted) setBusiness((current) => current);
      })
      .finally(() => {
        if (mounted) setLoading(false);
      });
    return () => { mounted = false; };
  }, []);

  return { business, loading, refetch: load };
}
