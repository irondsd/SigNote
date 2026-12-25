'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useSession } from 'next-auth/react';
import { useSyncExternalStore } from 'react';
import { startRegistration } from '@simplewebauthn/browser';

import { browserSupportsWebAuthn, creationOptions } from '@/lib/passkeyClient';
import { refetchAfterWrite } from '@/lib/refetchAfterWrite';
import type { RouterOutputs } from '@/lib/routerOutputs';
import { trpcClient } from '@/lib/trpcClient';

export type Passkey = RouterOutputs['passkeys']['list'][number];

const subscribe = () => () => undefined;

export function usePasskeySupport(): boolean {
  return useSyncExternalStore(subscribe, browserSupportsWebAuthn, () => false);
}

export function usePasskeys() {
  const { data: session } = useSession();
  const userId = session?.user?.id;
  return useQuery({
    queryKey: ['passkeys', userId],
    queryFn: () => trpcClient.passkeys.list.query(),
    enabled: !!userId,
  });
}

export function useAddPasskey() {
  const queryClient = useQueryClient();
  const { data: session } = useSession();
  const userId = session?.user?.id;
  return useMutation({
    mutationFn: async () => {
      if (!browserSupportsWebAuthn()) throw new Error('WEBAUTHN_UNSUPPORTED');
      const optionsJSON = creationOptions(await trpcClient.passkeys.registrationOptions.mutate());
      const response = await startRegistration({ optionsJSON });
      return trpcClient.passkeys.finishRegistration.mutate({ response });
    },
    onSuccess: () => refetchAfterWrite(queryClient, ['passkeys', userId]),
  });
}

export function useRenamePasskey() {
  const queryClient = useQueryClient();
  const { data: session } = useSession();
  const userId = session?.user?.id;
  return useMutation({
    mutationFn: (input: { id: string; nickname: string }) => trpcClient.passkeys.rename.mutate(input),
    onSuccess: () => refetchAfterWrite(queryClient, ['passkeys', userId]),
  });
}

export function useRemovePasskey() {
  const queryClient = useQueryClient();
  const { data: session } = useSession();
  const userId = session?.user?.id;
  return useMutation({
    mutationFn: (id: string) => trpcClient.passkeys.remove.mutate({ id }),
    onSuccess: () => {
      void refetchAfterWrite(queryClient, ['passkeys', userId]);
      void refetchAfterWrite(queryClient, ['identities', userId]);
      void refetchAfterWrite(queryClient, ['email-method', userId]);
    },
  });
}
