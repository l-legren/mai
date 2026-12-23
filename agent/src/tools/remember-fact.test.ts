import { checkUserMemoryQuota, indexUserMemory } from '../memory/store.ts';
import { createMaiTools } from './index.ts';

jest.mock('../memory/store.ts', () => ({
  checkUserMemoryQuota: jest.fn(),
  indexUserMemory: jest.fn(),
  searchUserMemories: jest.fn(),
}));

jest.mock('ai', () => ({ tool: (definition: unknown) => definition }));
jest.mock('@langchain/langgraph', () => ({
  Annotation: Object.assign(jest.fn(), { Root: jest.fn() }),
  StateGraph: jest.fn(),
  START: 'start',
  END: 'end',
}));
jest.mock('@langchain/langgraph-checkpoint-postgres', () => ({ PostgresSaver: jest.fn() }));

const mockedQuota = checkUserMemoryQuota as jest.MockedFunction<typeof checkUserMemoryQuota>;
const mockedIndex = indexUserMemory as jest.MockedFunction<typeof indexUserMemory>;

async function callRememberFact(content: string): Promise<unknown> {
  const { rememberFact } = createMaiTools('user-1', '2026-12-22');
  const execute = rememberFact.execute as (input: unknown, options: unknown) => Promise<unknown>;
  return execute({ content }, { toolCallId: 'call-1', messages: [] });
}

afterEach(() => {
  jest.resetAllMocks();
});

describe('rememberFact quota gate', () => {
  it.each(['daily_limit', 'total_limit'] as const)(
    'returns saved: false and persists nothing on %s',
    async (reason) => {
      mockedQuota.mockResolvedValue(reason);

      await expect(callRememberFact('saving for a house')).resolves.toEqual({
        saved: false,
        reason,
      });
      expect(mockedIndex).not.toHaveBeenCalled();
    }
  );

  it('reports an already stored fact as saved without writing it again', async () => {
    mockedQuota.mockResolvedValue('duplicate');

    await expect(callRememberFact('saving for a house')).resolves.toEqual({ saved: true });
    expect(mockedIndex).not.toHaveBeenCalled();
  });
});
