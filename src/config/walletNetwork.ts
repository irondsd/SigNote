import { http } from 'wagmi';
import { mainnet } from 'wagmi/chains';

const rpcUrl = process.env.NEXT_PUBLIC_RPC_URL;

export const walletNetwork = {
  chains: [mainnet],
  transports: {
    [mainnet.id]: http(rpcUrl),
  },
  // The provider only mounts on an explicit client action. Start reconnecting
  // before the picker renders, so a restored wallet skips the picker entirely.
  ssr: false,
} as const;
