'use client';

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { useSession } from 'next-auth/react';
import { v7 as uuidv7 } from 'uuid';

import { deriveOtpVaultKey, importOtpVaultKey } from '@/lib/crypto';
import { unlockWithBiometrics, type BiometricWrap } from '@/lib/otpBiometric';
import {
  announceVaultRemoval,
  clearLastActiveUserId,
  getLastActiveUserId,
  listVaultUserIds,
  loadRecords,
  loadVault,
  OTP_CHANNEL,
  removeVault,
  replaceRecords,
  requestPersistentStorage,
  saveVault,
  setLastActiveUserId,
  updateVault,
  type OtpCachedRecord,
} from '@/lib/otpStore';
import { isOnline } from '@/lib/connectivity';
import { handleOtpUnauthorized, otpTrpcClient } from '@/lib/otpTrpcClient';
import { keysId, layOtpChanges } from '@/lib/otp/changes';
import { keepOtpKeysForChanges, loadOtpChanges, otpChangesOf, setOtpSender, subscribeOtp } from '@/lib/otp/pending';
import { exclusively, sendOtp, toCached } from '@/lib/otp/sync';
import { decryptAll, isClockSuspect } from './otpVault/records';
import type { AuthRecord, OtpPhase, OtpSyncState, OtpVaultValue } from './otpVault/types';
import { useBiometricAutoLock } from './otpVault/useBiometricAutoLock';
import { useOtpMutations } from './otpVault/useOtpMutations';
import { useSyncTriggers } from './otpVault/useSyncTriggers';

const OtpVaultContext = createContext<OtpVaultValue | null>(null);

export function useOtpVault(): OtpVaultValue {
  const ctx = useContext(OtpVaultContext);
  if (!ctx) throw new Error('useOtpVault must be used within OtpVaultProvider');
  return ctx;
}

/** Which profile, and which generation of its keys, a new enrollment belongs to. */
async function currentProfile(): Promise<{ profileId: string; generation: number }> {
  const profile = await otpTrpcClient.encryption.profile.query();
  return profile.exists
    ? { profileId: profile.profileId ?? '', generation: profile.generation ?? 0 }
    : { profileId: '', generation: 0 };
}

export function OtpVaultProvider({ children }: { children: React.ReactNode }) {
  const { data: session, status: sessionStatus } = useSession();
  const sessionUserId = session?.user?.id ?? null;
  const sessionKey = `${sessionStatus}:${sessionUserId ?? ''}`;

  const [phase, setPhase] = useState<OtpPhase>('loading');
  /** Which session identity the visible state was resolved for. Until these
   *  match, old plaintext is hidden synchronously during an account change. */
  const [resolvedSessionKey, setResolvedSessionKey] = useState<string | null>(null);
  const [syncState, setSyncState] = useState<OtpSyncState>('idle');
  const [trusted, setTrusted] = useState(false);
  const [biometric, setBiometricState] = useState(false);
  const [vaultUserId, setVaultUserId] = useState<string | null>(null);
  const [records, setRecords] = useState<AuthRecord[]>([]);
  const [serverTimeOffsetMs, setOffset] = useState(0);
  const [strandedUserIds, setStranded] = useState<string[]>([]);
  const [hydrated, setHydrated] = useState(false);

  // The key never enters React state: it is not renderable, and keeping it in a
  // ref avoids it being captured by stale closures across a re-render.
  const keyRef = useRef<CryptoKey | null>(null);
  const profileIdRef = useRef<string | null>(null);
  /** The encryption generation this key was derived under; null for an
   *  enrollment made before the field existed. See `OtpVaultEntry`. */
  const generationRef = useRef<number | null>(null);
  const trustedRef = useRef(false);
  /** The records as the server last had them, still encrypted. */
  const cachedRef = useRef<OtpCachedRecord[]>([]);
  const shownRef = useRef(0);
  const biometricWrapRef = useRef<BiometricWrap | null>(null);
  const vaultUserIdRef = useRef<string | null>(vaultUserId);
  const sessionUserIdRef = useRef<string | null>(sessionUserId);
  const syncGenerationRef = useRef(0);
  const recordsRef = useRef(records);
  recordsRef.current = records;
  vaultUserIdRef.current = vaultUserId;
  sessionUserIdRef.current = sessionUserId;

  const setKey = useCallback((key: CryptoKey | null, isTrusted: boolean) => {
    keyRef.current = key;
    trustedRef.current = isTrusted;
    setTrusted(isTrusted);
  }, []);

  const setBiometric = useCallback((wrap: BiometricWrap | null) => {
    biometricWrapRef.current = wrap;
    setBiometricState(wrap !== null);
  }, []);

  /** Drops the key and everything it opened. */
  const disarm = useCallback(() => {
    setKey(null, false);
    setBiometric(null);
    profileIdRef.current = null;
    generationRef.current = null;
    cachedRef.current = [];
    setRecords([]);
  }, [setKey, setBiometric]);

  /** Which keys the vault on screen has, as unsent changes name them. */
  const currentKeys = () =>
    profileIdRef.current === null
      ? null
      : keysId({ profileId: profileIdRef.current, generation: generationRef.current });
  const openVault = useCallback(() => {
    const userId = vaultUserIdRef.current;
    const keys = currentKeys();
    return userId && keys !== null && keyRef.current ? { userId, keys } : null;
  }, []);

  /** Re-derives the rendered list from the encrypted records and the unsent changes. */
  const refresh = useCallback(async (next: OtpCachedRecord[] = cachedRef.current) => {
    const userId = vaultUserIdRef.current;
    const key = keyRef.current;
    const turn = ++shownRef.current;
    cachedRef.current = next;
    const decrypted = key ? await decryptAll(key, layOtpChanges(next, otpChangesOf(userId), currentKeys())) : [];
    // Account/key changes are allowed while AES operations are in flight. A
    // result belongs only to the exact vault that started the work.
    if (turn === shownRef.current && userId === vaultUserIdRef.current && key === keyRef.current) {
      setRecords(decrypted);
    }
  }, []);

  // ── Local resolution ───────────────────────────────────────────────────────

  useEffect(() => {
    if (sessionStatus === 'loading') return;
    let cancelled = false;
    const resolvingSessionKey = sessionKey;

    (async () => {
      // IndexedDB is per origin, not per account. With a session the answer is
      // simply "this user"; without one, fall back to the last account shown on
      // this browser, or the only vault present.
      const all = await listVaultUserIds();
      let target = sessionUserId;
      if (!target) {
        const last = getLastActiveUserId();
        target = last && all.includes(last) ? last : all.length === 1 ? all[0] : null;
      }
      if (cancelled) return;

      setStranded(target ? all.filter((id) => id !== target) : []);

      if (!target) {
        disarm();
        setVaultUserId(null);
        setOffset(0);
        setSyncState('signed-out');
        setPhase(sessionUserId ? 'not-enrolled' : 'signed-out');
        setHydrated(true);
        setResolvedSessionKey(resolvingSessionKey);
        return;
      }

      setVaultUserId(target);
      const vault = await loadVault(target);
      if (cancelled) return;

      // An entry with neither a key nor a wrap cannot produce codes; enrolling
      // again overwrites it.
      if (!vault || (!vault.key && !vault.biometric)) {
        disarm();
        setOffset(0);
        setSyncState('idle');
        setPhase(sessionUserId ? 'not-enrolled' : 'signed-out');
        setHydrated(true);
        setResolvedSessionKey(resolvingSessionKey);
        return;
      }

      const next = await loadRecords(target);
      // Without them the list is as it was before the changes, which is still right.
      await loadOtpChanges(target).catch(() => undefined);
      // Behind biometrics the cache stays as ciphertext until a check produces
      // the key; `unlock` decrypts it then.
      const key = vault.biometric ? null : (vault.key ?? null);
      const waiting = layOtpChanges(next, otpChangesOf(target), keysId(vault));
      const decrypted = key ? await decryptAll(key, waiting) : [];
      if (cancelled) return;

      setKey(key, true);
      setBiometric(vault.biometric ?? null);
      profileIdRef.current = vault.profileId;
      generationRef.current = vault.generation ?? null;
      setOffset(vault.serverTimeOffsetMs);
      cachedRef.current = next;
      shownRef.current++;
      setRecords(decrypted);
      setSyncState(sessionStatus === 'authenticated' ? 'idle' : 'signed-out');
      setPhase(key ? 'ready' : 'locked');
      setHydrated(true);
      setResolvedSessionKey(resolvingSessionKey);
    })();

    return () => {
      cancelled = true;
    };
    // A memory-only session must survive re-renders; only a real session change
    // re-resolves the vault.
  }, [sessionStatus, sessionUserId, sessionKey, setKey, setBiometric, disarm]);

  // ── Cross-tab removal ──────────────────────────────────────────────────────

  useEffect(() => {
    if (typeof BroadcastChannel === 'undefined') return;
    const channel = new BroadcastChannel(OTP_CHANNEL);
    channel.onmessage = (e: MessageEvent<{ type: string; userId?: string }>) => {
      // Deleting the database does not disarm a tab that already holds the key
      // in memory — it has to be told.
      if (e.data?.type === 'vault-removed' && e.data.userId === vaultUserId) {
        disarm();
        setPhase(sessionUserId ? 'not-enrolled' : 'signed-out');
      }
    };
    return () => channel.close();
  }, [vaultUserId, sessionUserId, disarm]);

  // ── Sync ───────────────────────────────────────────────────────────────────

  const sync = useCallback(async () => {
    const userId = vaultUserId;
    const key = keyRef.current;
    const profileId = profileIdRef.current;
    const persist = trustedRef.current;
    if (!userId || !key || sessionStatus !== 'authenticated' || sessionUserIdRef.current !== userId) return;

    if (!isOnline()) {
      setHydrated(true);
      setSyncState('offline');
      return;
    }

    const generation = ++syncGenerationRef.current;
    const isCurrent = () =>
      generation === syncGenerationRef.current &&
      sessionUserIdRef.current === userId &&
      vaultUserIdRef.current === userId &&
      keyRef.current === key;

    setSyncState('syncing');
    const run = async () => {
      if (!isCurrent()) return;
      const [{ records: wire, serverTime }, profile] = await Promise.all([
        otpTrpcClient.otp.list.query({ account: userId }),
        otpTrpcClient.encryption.profile.query(),
      ]);

      // Two remote kill switches, and they answer different questions. A new
      // profile id means the encryption profile was *reset* — a different
      // account vault entirely. A new generation means the same profile's keys
      // were *rotated*, which deliberately keeps the id stable: without this
      // second check the device would see a matching id, accept
      // new-generation ciphertext, and decrypt none of it while still
      // presenting itself as enrolled.
      if (!isCurrent()) return;

      const enrolledGeneration = generationRef.current;
      const reported = profile.exists ? profile.generation : undefined;
      // An enrollment predating the field is adopted only at generation zero,
      // which was true of every one of them when this shipped. Anything else
      // is an enrollment whose generation cannot be established, and an
      // unverifiable key is treated as a dead one.
      const generationStale =
        typeof reported !== 'number' ||
        (enrolledGeneration === null ? reported !== 0 : reported !== enrolledGeneration);

      if (!profile.exists || !profileId || profile.profileId !== profileId || generationStale) {
        await keepOtpKeysForChanges([userId]).catch(() => undefined);
        try {
          await removeVault(userId);
        } finally {
          announceVaultRemoval(userId);
          if (isCurrent()) {
            // Codes on screen were generated from a seed this device can no
            // longer read. Clear them before anything renders the new snapshot.
            disarm();
            setPhase('not-enrolled');
            setHydrated(true);
            setSyncState('online');
          }
        }
        return;
      }

      // A legacy enrollment just proved itself against generation zero; record
      // it so the next rotation is caught by the comparison above rather than
      // by the legacy branch again.
      if (enrolledGeneration === null) {
        generationRef.current = reported;
        if (persist) await updateVault(userId, { generation: reported });
      }

      const offset = serverTime - Date.now();
      const next = wire.map((r) => toCached(userId, r));
      if (persist) {
        await replaceRecords(userId, next);
        await updateVault(userId, { serverTimeOffsetMs: offset });
      }
      if (!isCurrent()) return;
      setOffset(offset);
      await refresh(next);
      if (!isCurrent()) return;
      setHydrated(true);
      const { records: answered, error } = await sendOtp({
        userId,
        keys: keysId({ profileId, generation: reported }),
        key,
        records: next,
        isCurrent,
        nameOf: (id) => {
          const secrets = recordsRef.current.find((record) => record.id === id)?.secrets;
          return secrets?.issuer || secrets?.account;
        },
        onAnswer: (records) => {
          const changed = new Map(records.map((record) => [record.id, record]));
          const others = cachedRef.current.filter(({ id }) => !changed.has(id));
          if (isCurrent()) cachedRef.current = [...others, ...records];
        },
      });
      if (!isCurrent()) return;
      await refresh(answered);
      if (error) throw error;
      if (!isCurrent()) return;
      setSyncState('online');
    };
    try {
      await exclusively(userId, run);
    } catch (err) {
      if (!isCurrent()) return;
      // The snapshot is as good as it is going to get; show the list (or the
      // empty state) alongside the offline banner rather than spinning on.
      setHydrated(true);
      if (await handleOtpUnauthorized(err)) {
        setSyncState('signed-out');
      } else {
        setSyncState(isOnline() ? 'error' : 'offline');
      }
    }
  }, [vaultUserId, sessionStatus, refresh, disarm]);

  useEffect(() => {
    if (phase === 'ready' && sessionStatus === 'unauthenticated') setSyncState('signed-out');
  }, [phase, sessionStatus]);

  const markOffline = useCallback(() => setSyncState((state) => (state === 'signed-out' ? state : 'offline')), []);
  useSyncTriggers({ phase, sessionStatus, sync, onOffline: markOffline });

  // Any page can send what is waiting. This one can also read it.
  const canSend = phase === 'ready' && sessionStatus === 'authenticated';
  useEffect(() => {
    if (!canSend) return;
    setOtpSender(sync);
    return () => setOtpSender(null);
  }, [canSend, sync]);

  useEffect(
    () =>
      subscribeOtp(() => {
        const userId = vaultUserIdRef.current;
        if (!userId || !keyRef.current) return;
        // It may have been another tab that sent it, which then has stored the answer.
        const latest = trustedRef.current ? loadRecords(userId) : Promise.resolve(cachedRef.current);
        void latest.then((next) => (userId === vaultUserIdRef.current ? refresh(next) : undefined));
      }),
    [refresh],
  );

  // ── Enrollment ─────────────────────────────────────────────────────────────

  const enroll = useCallback(
    async (mek: CryptoKey, { trust }: { trust: boolean }) => {
      if (!sessionUserId) throw new Error('Sign in to set up the authenticator');

      const key = await deriveOtpVaultKey(mek);
      // The key was derived from a MEK the caller had to unlock to obtain, so
      // the generation the server reports now is the one it belongs to.
      const { profileId, generation } = await currentProfile();

      await keepOtpKeysForChanges([sessionUserId], keysId({ profileId, generation })).catch(() => undefined);
      if (trust) {
        try {
          await saveVault({
            userId: sessionUserId,
            key,
            profileId,
            generation,
            deviceId: uuidv7(),
            enrolledAt: Date.now(),
            serverTimeOffsetMs: 0,
          });
          await requestPersistentStorage();
        } catch {
          // Storing a non-extractable CryptoKey is the only acceptable way to
          // persist it; if the browser refuses, fall back to memory-only rather
          // than writing raw key bytes.
          throw new Error('This browser will not store the key securely. Continue without trusting this device.');
        }
      }

      profileIdRef.current = profileId;
      generationRef.current = generation;
      setKey(key, trust);
      setBiometric(null);
      setVaultUserId(sessionUserId);
      // No records have been fetched for this key yet. See `hydrated`.
      setHydrated(false);
      setPhase('ready');
    },
    [sessionUserId, setKey, setBiometric],
  );

  const enrollWithBiometrics = useCallback(
    async (keyBits: Uint8Array, wrap: BiometricWrap) => {
      if (!sessionUserId) throw new Error('Sign in to set up the authenticator');

      const key = await importOtpVaultKey(keyBits);
      const { profileId, generation } = await currentProfile();
      const existing = await loadVault(sessionUserId);
      await keepOtpKeysForChanges([sessionUserId], keysId({ profileId, generation })).catch(() => undefined);

      try {
        // A fresh entry, not a patch: whatever plain key the device held
        // before must not survive next to the wrap.
        await saveVault({
          userId: sessionUserId,
          biometric: wrap,
          profileId,
          generation,
          deviceId: existing?.deviceId ?? uuidv7(),
          enrolledAt: existing?.enrolledAt ?? Date.now(),
          serverTimeOffsetMs: existing?.serverTimeOffsetMs ?? 0,
        });
        await requestPersistentStorage();
      } catch {
        throw new Error('This browser could not save the Authenticator key. Try again.');
      }

      // Enabling on a device that is already showing codes keeps the list on
      // screen; a first enrollment waits for its first sync, as `enroll` does.
      const alreadyShowing = keyRef.current !== null && vaultUserIdRef.current === sessionUserId;
      profileIdRef.current = profileId;
      generationRef.current = generation;
      setKey(key, true);
      setBiometric(wrap);
      setVaultUserId(sessionUserId);
      if (!alreadyShowing) setHydrated(false);
      setPhase('ready');
    },
    [sessionUserId, setKey, setBiometric],
  );

  const unlock = useCallback(async () => {
    const userId = vaultUserIdRef.current;
    const wrap = biometricWrapRef.current;
    if (!userId || !wrap) return;
    // Nothing may be awaited before this: iOS runs WebAuthn only from a tap.
    const key = await unlockWithBiometrics(wrap, userId);
    if (vaultUserIdRef.current !== userId || biometricWrapRef.current !== wrap) return;
    setKey(key, true);
    await refresh(await loadRecords(userId));
    if (keyRef.current !== key) return;
    setPhase('ready');
  }, [refresh, setKey]);

  const lock = useCallback(() => {
    if (!biometricWrapRef.current || !keyRef.current) return;
    // Invalidates any sync in flight: its `isCurrent` compares the key.
    syncGenerationRef.current++;
    keyRef.current = null;
    setRecords([]);
    setPhase('locked');
  }, []);

  useBiometricAutoLock(phase === 'ready' && biometric, lock);

  // ── Forgetting a device ────────────────────────────────────────────────────

  const forgetUser = useCallback(
    async (userId: string) => {
      await removeVault(userId);
      announceVaultRemoval(userId);
      setStranded((prev) => prev.filter((id) => id !== userId));
      if (userId === vaultUserId) {
        disarm();
        setPhase(sessionUserId ? 'not-enrolled' : 'signed-out');
      }
    },
    [vaultUserId, sessionUserId, disarm],
  );

  const forget = useCallback(async () => {
    if (vaultUserId) await forgetUser(vaultUserId);
    clearLastActiveUserId();
  }, [vaultUserId, forgetUser]);

  useEffect(() => {
    // Remembered so an offline visit with no session knows whose vault to open.
    if (phase === 'ready' && vaultUserId) setLastActiveUserId(vaultUserId);
  }, [phase, vaultUserId]);

  // ── The value ──────────────────────────────────────────────────────────────

  const mutations = useOtpMutations({ records, keyRef, cachedRef, openVault, refresh, sync });
  const clockSuspect = useMemo(() => isClockSuspect(records, serverTimeOffsetMs), [records, serverTimeOffsetMs]);

  const stateResolved = resolvedSessionKey === sessionKey;
  const visiblePhase: OtpPhase = stateResolved ? phase : 'loading';
  const visibleRecords = useMemo(() => (stateResolved ? records : []), [stateResolved, records]);

  const value = useMemo<OtpVaultValue>(
    () => ({
      phase: visiblePhase,
      syncState,
      trusted,
      biometric,
      vaultUserId,
      records: visibleRecords,
      serverTimeOffsetMs,
      clockSuspect,
      strandedUserIds,
      hydrated,
      enroll,
      enrollWithBiometrics,
      unlock,
      lock,
      forget,
      forgetUser,
      sync,
      ...mutations,
    }),
    [
      visiblePhase,
      syncState,
      trusted,
      biometric,
      vaultUserId,
      visibleRecords,
      serverTimeOffsetMs,
      clockSuspect,
      strandedUserIds,
      hydrated,
      enroll,
      enrollWithBiometrics,
      unlock,
      lock,
      forget,
      forgetUser,
      sync,
      mutations,
    ],
  );

  return <OtpVaultContext.Provider value={value}>{children}</OtpVaultContext.Provider>;
}
