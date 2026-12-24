/** @jest-environment jsdom */
import { TRPCClientError, createTRPCClient, httpBatchLink, type TRPCLink } from '@trpc/client';
import { observable } from '@trpc/server/observable';
import type { AppRouter } from '@/server/routers/_app';
import { batchGenerationHeaders, generationLink } from '@/lib/trpcLinks';
import { syncGeneration } from '@/lib/encryptionGenerationClient';
import {
  bindGenerationUser,
  completeReconciliation,
  currentGeneration,
  observeGeneration,
  resetGenerationState,
} from '@/lib/encryptionGeneration';

jest.mock('@/lib/authRedirect', () => ({ handleUnauthorized: jest.fn() }));
jest.mock('@/lib/encryptionGenerationClient', () => ({ syncGeneration: jest.fn() }));

afterEach(() => {
  jest.mocked(syncGeneration).mockReset();
  resetGenerationState();
  localStorage.clear();
});

it.each(['rotation', 'account switch'])('rejects an old response delayed across %s', async (change) => {
  bindGenerationUser('first');
  observeGeneration('first', 0);
  let deliver!: () => void;
  const transport: TRPCLink<AppRouter> = () => () =>
    observable((observer) => {
      deliver = () => {
        observer.next({ result: { data: { stale: true } } });
        observer.complete();
      };
    });
  const client = createTRPCClient<AppRouter>({ links: [generationLink, transport] });
  const response = client.encryption.profile.query();
  if (change === 'rotation') observeGeneration('first', 1);
  else bindGenerationUser('second');
  deliver();
  await expect(response).rejects.toThrow('GENERATION_MISMATCH');
});

describe('a refused call', () => {
  /** A server at generation 2 whose refusals are released by hand. */
  function setup() {
    jest.mocked(syncGeneration).mockImplementation(async (userId) => ({
      outcome: observeGeneration(userId, 2),
      resolved: { generation: 2, rotationInProgress: false },
    }));
    const sentWith: (number | null)[] = [];
    let refuse!: () => void;
    const transport: TRPCLink<AppRouter> = () => () =>
      observable((observer) => {
        const generation = currentGeneration();
        sentWith.push(generation);
        if (generation === 2) {
          observer.next({ result: { data: { fresh: true } } });
          observer.complete();
        } else {
          refuse = () => observer.error(new TRPCClientError('GENERATION_MISMATCH'));
        }
      });
    const client = createTRPCClient<AppRouter>({ links: [generationLink, transport] });
    return { client, sentWith, refuse: () => refuse() };
  }

  it.each(['before', 'after'])('is repeated when the generation was unknown, learned %s the refusal', async (when) => {
    bindGenerationUser('first');
    const { client, sentWith, refuse } = setup();
    const response = client.encryption.profile.query();
    // The provider asks for the generation in parallel and may well win.
    if (when === 'before') observeGeneration('first', 2);
    refuse();
    await expect(response).resolves.toEqual({ fresh: true });
    expect(sentWith).toEqual([null, 2]);
  });

  it('is not repeated when the device had recorded an older generation', async () => {
    bindGenerationUser('first');
    observeGeneration('first', 1);
    const { client, sentWith, refuse } = setup();
    const response = client.encryption.profile.query();
    refuse();
    await expect(response).rejects.toThrow('GENERATION_MISMATCH');
    expect(sentWith).toEqual([1]);
  });

  it('is never repeated for another account', async () => {
    bindGenerationUser('first');
    const { client, sentWith, refuse } = setup();
    const response = client.encryption.profile.query();
    bindGenerationUser('second');
    refuse();
    await expect(response).rejects.toThrow('GENERATION_MISMATCH');
    expect(sentWith).toEqual([null]);
  });

  it('is not repeated when the vault was rotated while it was in flight', async () => {
    bindGenerationUser('first');
    const { client, sentWith, refuse } = setup();
    const response = client.encryption.profile.query();
    // Learned generation 1, then rotated to 2 in place: the marker is settled,
    // yet the call was prepared with the key that rotation replaced.
    observeGeneration('first', 1);
    observeGeneration('first', 2);
    completeReconciliation('first', 2);
    refuse();
    await expect(response).rejects.toThrow('GENERATION_MISMATCH');
    expect(sentWith).toEqual([null]);
  });
});

describe('a generation that changes before the batch is flushed', () => {
  /** The real batching transport against a server at generation 2. */
  function setup() {
    const sentWith: (string | null)[] = [];
    const client = createTRPCClient<AppRouter>({
      links: [
        generationLink,
        httpBatchLink({
          url: 'http://localhost/api/trpc',
          headers: ({ opList }) => batchGenerationHeaders(opList),
          fetch: async (url, init) => {
            const header = (init?.headers as Record<string, string>)['x-signote-encryption-generation'] ?? null;
            sentWith.push(header);
            const calls = new URL(String(url)).pathname.split(',').length;
            const answer =
              header === '2'
                ? { result: { data: { fresh: true } } }
                : { error: { message: 'GENERATION_MISMATCH', code: -32009, data: { code: 'CONFLICT' } } };
            return { json: async () => Array(calls).fill(answer) } as Response;
          },
        }),
      ],
    });
    return { client, sentWith };
  }

  it('accepts the answer when the number was learned in between, without sending twice', async () => {
    bindGenerationUser('first');
    const { client, sentWith } = setup();
    const response = client.encryption.create.mutate({} as never);
    observeGeneration('first', 2);
    await expect(response).resolves.toEqual({ fresh: true });
    expect(sentWith).toEqual(['2']);
    expect(syncGeneration).not.toHaveBeenCalled();
  });

  it('never claims a newer generation than a call was made under', async () => {
    jest.mocked(syncGeneration).mockResolvedValue(null);
    bindGenerationUser('first');
    observeGeneration('first', 1);
    const { client, sentWith } = setup();
    const response = client.encryption.create.mutate({} as never);
    observeGeneration('first', 2);
    await expect(response).rejects.toThrow('GENERATION_MISMATCH');
    expect(sentWith).toEqual(['1']);
  });
});
