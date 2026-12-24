// A NextAuth session (including SIWE) works without a live wallet.
let loaded = false;

export async function loadWallet() {
  const wallet = await import(/* webpackChunkName: "wallet" */ '@/providers/Web3Provider');
  loaded = true;
  return wallet;
}

export async function requestWalletDisconnect() {
  try {
    // Wagmi remembers the connector across reloads, even for an account
    // that linked a wallet after signing in with a different method.
    if (!loaded && !localStorage.getItem('wagmi.recentConnectorId')) return;
    const { disconnectWallet } = await loadWallet();
    await disconnectWallet();
  } catch {
    // Storage, a chunk download or a connector can fail. Never block sign-out.
  }
}
