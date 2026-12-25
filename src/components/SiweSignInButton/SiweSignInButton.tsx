'use client';

import { signIn } from 'next-auth/react';
import { toast } from 'sonner';
import posthog from '@/lib/analytics';
import { useSiweSign, type SiweStep } from '@/hooks/useSiweSign';
import { EthereumIcon } from '../icons/SignInIcons';
import { SignInMethodButton } from '@/components/SignInMethodButton/SignInMethodButton';

const LABELS: Record<SiweStep, string> = {
  idle: 'Continue with Ethereum',
  connecting: 'Connecting wallet…',
  signing: 'Sign in your wallet…',
};

export function SiweSignInButton({
  client = 'web',
  isLastUsed = false,
}: {
  client?: 'web' | 'desktop';
  isLastUsed?: boolean;
}) {
  const { sign, step, wallet } = useSiweSign();

  const handleSignIn = async () => {
    posthog.capture('sign_in_started', { method: 'ethereum' });
    const result = await sign();
    if (!result) return;

    const res = await signIn('credentials', {
      message: result.message,
      signature: result.signature,
      client,
      redirect: false,
    });

    if (res?.error) {
      posthog.capture('sign_in_failed', { method: 'ethereum' });
      toast.error('Sign in failed. Please try again.');
    } else {
      posthog.capture('sign_in_completed', { method: 'ethereum' });
    }
  };

  return (
    <>
      {wallet}
      <SignInMethodButton
        data-testid="siwe-sign-in-btn"
        onClick={handleSignIn}
        disabled={step !== 'idle'}
        busy={step !== 'idle'}
        icon={<EthereumIcon />}
        isLastUsed={isLastUsed}
      >
        {LABELS[step]}
      </SignInMethodButton>
    </>
  );
}
