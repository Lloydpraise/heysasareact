import { useState, useCallback, useEffect, useRef } from 'react';

export function useToast() {
  const [toast, setToast] = useState(null);
  const timer = useRef(null);

  const showToast = useCallback((message, type = 'success') => {
    setToast({ message, type });
    // A newer toast restarts the clock (an older timer used to hide it early).
    clearTimeout(timer.current);
    // Errors carry a next step ("check your connection, then try again"), so they stay long enough to read.
    timer.current = setTimeout(() => setToast(null), type === 'error' ? 7000 : 3000);
  }, []);

  useEffect(() => () => clearTimeout(timer.current), []);

  return { toast, showToast };
}
