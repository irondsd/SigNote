'use client';

import { getDesktopBridge } from '@/lib/desktop';
import { useTheme } from 'next-themes';
import { useEffect } from 'react';

export function DesktopThemeSync() {
  const { theme } = useTheme();

  useEffect(() => {
    if (theme === 'system' || theme === 'light' || theme === 'dark') {
      getDesktopBridge()?.setThemeSource?.(theme);
    }
  }, [theme]);

  return null;
}
