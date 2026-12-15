import { useState, useCallback, useEffect, useRef } from 'react';
import { loadCached, peekCache, writeCache } from '../lib/resourceCache';
import { mockPrefs } from '../services/mockPreferences';
import { getSettings, saveSettings, settingsCacheKey } from '../services/settingsService';

function cloneValue(value) {
  if (value === undefined) return undefined;
  return JSON.parse(JSON.stringify(value));
}

function areValuesEqual(left, right) {
  if (left === right) return true;
  if (left === null || right === null || left === undefined || right === undefined) return false;

  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    return left.every((item, index) => areValuesEqual(item, right[index]));
  }

  if (typeof left !== 'object' || typeof right !== 'object') return false;

  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (leftKeys.length !== rightKeys.length) return false;

  return leftKeys.every((key) => Object.prototype.hasOwnProperty.call(right, key) && areValuesEqual(left[key], right[key]));
}

const settingsKey = settingsCacheKey;

// The settings last loaded in this visit show at once when Preferences is opened again; a fresh copy is fetched
// behind them (at most every 30 s) and only replaces what is on screen if the owner has not started editing.
export function usePreferences() {
  const [cached] = useState(() => peekCache(settingsKey())?.value);
  const [prefs, setPrefs] = useState(() => cached?.prefs ?? mockPrefs);
  const [business, setBusiness] = useState(() => cached?.business ?? null);
  const [savedPrefs, setSavedPrefs] = useState(() => cloneValue(cached?.prefs ?? mockPrefs));
  const [savedBusiness, setSavedBusiness] = useState(() => cloneValue(cached?.business ?? null));
  const [isSaving, setIsSaving] = useState(false);
  const [isLoading, setIsLoading] = useState(!cached);
  const [loadError, setLoadError] = useState(null);
  const [initialLoadError, setInitialLoadError] = useState(null);

  const isDirty = !areValuesEqual(prefs, savedPrefs) || !areValuesEqual(business, savedBusiness);
  const dirtyRef = useRef(false);
  useEffect(() => { dirtyRef.current = isDirty; }, [isDirty]);

  useEffect(() => {
    let mounted = true;
    loadCached(settingsKey(), getSettings, 30_000)
      .then((settings) => {
        if (mounted && !dirtyRef.current) {
          setPrefs(settings.prefs);
          setBusiness(settings.business);
          setSavedPrefs(cloneValue(settings.prefs));
          setSavedBusiness(cloneValue(settings.business));
          setIsLoading(false);
        }
      })
      .catch((error) => {
        if (mounted) {
          setLoadError(error);
          setInitialLoadError(error);
          setIsLoading(false);
        }
      });

    return () => { mounted = false; };
  }, []);

  const updatePref = useCallback((key, value) => {
    setPrefs(prev => ({ ...prev, [key]: value }));
  }, []);

  const updateBusiness = useCallback((key, value) => {
    setBusiness(prev => ({ ...(prev || {}), [key]: value }));
  }, []);

  const savePrefs = useCallback(async (onSuccess) => {
    setIsSaving(true);
    setLoadError(null);
    try {
      // Saves straight away (it used to re-read all settings first, which added a full round trip to every save).
      const saved = await saveSettings({ prefs, business });
      writeCache(settingsKey(), saved);
      setSavedPrefs(cloneValue(prefs));
      setSavedBusiness(cloneValue(business));
      setIsSaving(false);
      if (onSuccess) onSuccess();
    } catch (error) {
      setIsSaving(false);
      setLoadError(error);
      throw error;
    }
  }, [business, prefs]);

  return { prefs, business, updatePref, updateBusiness, savePrefs, isSaving, isLoading, loadError, initialLoadError, isDirty };
}