import { useCallback, useEffect, useRef, useState } from 'react';

interface UseIdleTimerOptions {
  timeoutMs?: number;
  disabled?: boolean;
  onIdle?: () => void;
}

export function useIdleTimer({ timeoutMs = 30000, disabled = false, onIdle }: UseIdleTimerOptions) {
  const [isIdle, setIsIdleState] = useState(false);
  const isIdleRef = useRef(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onIdleRef = useRef(onIdle);
  onIdleRef.current = onIdle;

  const clearExistingTimer = useCallback(() => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const setIsIdle = useCallback(
    (next: boolean) => {
      isIdleRef.current = next;
      setIsIdleState(next);
      if (next) {
        clearExistingTimer();
        onIdleRef.current?.();
      }
    },
    [clearExistingTimer]
  );

  const resetTimer = useCallback(() => {
    clearExistingTimer();

    if (disabled) {
      if (isIdleRef.current) {
        isIdleRef.current = false;
        setIsIdleState(false);
      }
      return;
    }

    timerRef.current = setTimeout(() => {
      if (!isIdleRef.current) {
        isIdleRef.current = true;
        setIsIdleState(true);
        onIdleRef.current?.();
      }
    }, timeoutMs);
  }, [clearExistingTimer, disabled, timeoutMs]);

  const wakeUp = useCallback(() => {
    isIdleRef.current = false;
    setIsIdleState(false);
    resetTimer();
  }, [resetTimer]);

  useEffect(() => {
    if (disabled) {
      clearExistingTimer();
      if (isIdleRef.current) {
        isIdleRef.current = false;
        setIsIdleState(false);
      }
      return;
    }

    const events = ['mousemove', 'mousedown', 'keydown', 'touchstart', 'touchmove', 'scroll', 'click'];

    const handleActivity = () => {
      if (!isIdleRef.current) {
        resetTimer();
      }
    };

    events.forEach((event) => {
      window.addEventListener(event, handleActivity, { passive: true });
    });

    // Start initial timer only when not already in idle screen
    if (!isIdleRef.current) {
      resetTimer();
    }

    return () => {
      clearExistingTimer();
      events.forEach((event) => {
        window.removeEventListener(event, handleActivity);
      });
    };
  }, [disabled, timeoutMs, resetTimer, clearExistingTimer]);

  return { isIdle, setIsIdle, wakeUp, resetTimer };
}
