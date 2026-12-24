'use client';

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { toast } from 'sonner';
import { loadWallet } from '@/lib/wallet';

export type SiweStep = 'idle' | 'connecting' | 'signing';
export type SiweSignResult = { message: string; signature: string; address: string } | null;

export function useSiweSign() {
  const [step, setStep] = useState<SiweStep>('idle');
  const [wallet, setWallet] = useState<ReactNode>(null);
  const pending = useRef<((result: SiweSignResult) => void) | null>(null);

  // Closing the dialog or leaving the profile cancels even a slow import
  // or signature. A late result must never sign in or link an account.
  useEffect(
    () => () => {
      pending.current?.(null);
      pending.current = null;
    },
    [],
  );

  const sign = (): Promise<SiweSignResult> => {
    if (pending.current) return Promise.resolve(null);
    setStep('connecting');
    return new Promise((resolve) => {
      pending.current = resolve;
      const finish = (result: SiweSignResult) => {
        if (pending.current !== resolve) return;
        pending.current = null;
        setStep('idle');
        setWallet(null);
        resolve(result);
      };
      loadWallet().then(
        ({ Web3Provider }) => {
          if (pending.current === resolve) setWallet(<Web3Provider onStep={setStep} onDone={finish} />);
        },
        () => {
          if (pending.current !== resolve) return;
          toast.error('Could not load the wallet. Please try again.');
          finish(null);
        },
      );
    });
  };

  return { sign, step, wallet };
}
