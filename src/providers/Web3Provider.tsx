'use client';

import '@rainbow-me/rainbowkit/styles.css';
import { RainbowKitProvider, darkTheme, lightTheme, useConnectModal } from '@rainbow-me/rainbowkit';
import { useTheme } from 'next-themes';
import { useEffect, useRef } from 'react';
import { SiweMessage } from 'siwe';
import { toast } from 'sonner';
import { UserRejectedRequestError } from 'viem';
import { WagmiProvider, useAccount, useSignMessage } from 'wagmi';
import { disconnect } from 'wagmi/actions';
import { getWalletConfig, walletAppUrl } from '@/config/wagmi';
import type { SiweSignResult, SiweStep } from '@/hooks/useSiweSign';
import { api } from '@/lib/api';
import { isDesktopApp } from '@/lib/desktop';

type SigningProps = {
  onStep: (step: SiweStep) => void;
  onDone: (result: SiweSignResult) => void;
};

const appInfo = { appName: 'SigNote', learnMoreUrl: `${walletAppUrl}/docs/about` };

export function Web3Provider(props: SigningProps) {
  const { resolvedTheme } = useTheme();
  return (
    <WagmiProvider config={getWalletConfig(isDesktopApp())}>
      <RainbowKitProvider appInfo={appInfo} theme={resolvedTheme === 'dark' ? darkTheme() : lightTheme()}>
        <WalletSigner {...props} />
      </RainbowKitProvider>
    </WagmiProvider>
  );
}

// Mounted for one user action. Let Wagmi finish restoring an existing
// connection before deciding whether to open the picker.
function WalletSigner({ onStep, onDone }: SigningProps) {
  const { address, chainId, status } = useAccount();
  const { openConnectModal, connectModalOpen } = useConnectModal();
  const { signMessageAsync } = useSignMessage();
  const phase = useRef<'waiting' | 'opening' | 'open' | 'signing'>('waiting');

  useEffect(() => {
    if (phase.current === 'signing') return;
    if (status === 'connected' && address) {
      phase.current = 'signing';
      onStep('signing');
      const sign = async () => {
        const { nonce } = await api.get('/api/auth/nonce').json<{ nonce: string }>();
        const message = new SiweMessage({
          domain: window.location.host,
          address,
          statement: 'Sign in with Ethereum to SigNote.',
          uri: window.location.origin,
          version: '1',
          chainId: chainId ?? 1,
          nonce,
        }).prepareMessage();
        const signature = await signMessageAsync({ message, account: address });
        return { message, signature, address };
      };
      void sign().then(onDone, (error) => {
        if (!(error instanceof UserRejectedRequestError))
          toast.error('Could not sign with your wallet. Please try again.');
        onDone(null);
      });
    } else if (connectModalOpen) {
      phase.current = 'open';
    } else if (status === 'disconnected') {
      if (phase.current === 'open') onDone(null);
      else if (phase.current === 'waiting' && openConnectModal) {
        phase.current = 'opening';
        openConnectModal();
      }
    }
  }, [address, chainId, status, openConnectModal, connectModalOpen, signMessageAsync, onStep, onDone]);

  return null;
}

export async function disconnectWallet() {
  const config = getWalletConfig(isDesktopApp());
  if (config.state.status === 'connected') return disconnect(config);

  // On a fresh page the provider hasn't mounted. Disconnect the remembered
  // connector directly without first reconnecting or prompting the user.
  const id = await config.storage?.getItem('recentConnectorId');
  const connector = config.connectors.find((item) => item.id === id);
  await disconnect(config, { connector });
}
