import { tool, type ToolSet } from 'ai';
import { z } from 'zod';
import { Annotation, StateGraph, START, END } from '@langchain/langgraph';
import { PostgresSaver } from '@langchain/langgraph-checkpoint-postgres';

import { withScopedRead, withScopedWrite } from '../db.ts';
import { checkUserMemoryQuota, indexUserMemory } from '../memory/store.ts';
import { withTimeout } from '../utils/withTimeout.ts';
import {
  RECURRING_EXPENSE_CATEGORIES,
  RECURRING_INCOME_CATEGORIES,
  registerRecurrenceSchema,
  type RegisterRecurrenceResult,
} from './register-recurrence.schema.ts';

export {
  ASK_TOOL_APPROVAL,
  MAX_RECURRING_NAME_LENGTH,
  registerRecurrenceSchema,
} from './register-recurrence.schema.ts';

/** Hard ceiling on how far back `getRecentSpending` can look — enforced before any DB call. */
export const MAX_RECENT_SPENDING_DAYS = 30;

/** Caps memory size since all memories get joined into every system prompt; also enforced in the DB. */
export const MAX_MEMORY_CONTENT_LENGTH = 140;

type RememberFactResult = { saved: true } | { saved: false; reason: 'daily_limit' | 'total_limit' };

type CategoryTotal = { category: string; amount: number };

type RecentSpendingResult = {
  days: number;
  hasData: boolean;
  totalSpent: number;
  breakdown: CategoryTotal[];
};

/**
 * Real mai tools the agent can call, scoped to a single user for the lifetime of one request.
 * A factory (rather than a static `ToolSet`) because `getRecentSpending`'s `execute` needs to
 * close over `userId` (to pass to `withScopedRead`) and `today` — the other tools don't have
 * an `execute` body (LEG-108, or `rememberFact` needing confirmation — see `saveUserMemory`).
 *
 * `today` is the caller's own local calendar date (YYYY-MM-DD), not computed here or in SQL via
 * `current_date`: the database session's timezone (UTC) and the user's device timezone can
 * disagree on what day it currently is, and `expenses.spent_on` is always written against the
 * device's local date — so the window has to be anchored to that same local date to line up.
 */
export function createMaiTools(userId: string, today: string): ToolSet {
  return {
    getSavingsTargets: tool({
      description:
        "Get the user's active savings targets with progress (saved vs goal amount, target date). " +
        'Use for questions about savings goals or whether spending threatens a stated goal.',
      inputSchema: z.object({}),
      // TODO(LEG-108): wire to `public.savings_targets` via `withScopedRead`, same pattern below.
    }),

    getRecentSpending: tool({
      description:
        "Get the user's total spending and per-category breakdown for the last N days, inclusive " +
        'of today. Use for questions about recent or relative spending (e.g. "this week", "the ' +
        `last 10 days"). Optionally filter to one category (e.g. "how much on groceries this ` +
        `week"). Do not use for savings goals or a specific calendar date range. N must be ` +
        `between 1 and ${MAX_RECENT_SPENDING_DAYS}.`,
      inputSchema: z.object({
        days: z
          .number()
          .int()
          .min(1)
          .max(MAX_RECENT_SPENDING_DAYS)
          .describe(
            `Number of days to look back, inclusive of today. Max ${MAX_RECENT_SPENDING_DAYS}.`
          ),
        category: z
          .string()
          .optional()
          .describe(
            'Optional category id to filter to a single category; omit for all categories.'
          ),
      }),
      execute: async ({ days, category }): Promise<RecentSpendingResult> => {
        return withScopedRead(userId, async (tx) => {
          const rows = await tx<{ category: string; total: string }[]>`
            select category, sum(amount)::numeric as total
            from public.expenses
            where spent_on >= (${today}::date - ${days - 1}::integer)
              and spent_on <= ${today}::date
              ${category ? tx`and category = ${category}` : tx``}
            group by category
            order by total desc
          `;

          const breakdown: CategoryTotal[] = rows.map((row) => ({
            category: row.category,
            amount: Number(row.total),
          }));
          const totalSpent = breakdown.reduce((sum, entry) => sum + entry.amount, 0);

          return { days, hasData: breakdown.length > 0, totalSpent, breakdown };
        });
      },
    }),

    rememberFact: tool({
      description:
        'Remember a finance-related fact. Only use this when the user expresses concern about ' +
        'a spending routine or category, a future plan or financial goal, or explicitly asks ' +
        'you to remember something about their finances (e.g. "saving for a house down ' +
        'payment", "worried about takeout spending", "count coffee as dining out"). Never use ' +
        'for anything unrelated to their finances, or for a one-off detail only relevant to ' +
        `the current message. Write it as concisely as possible — max ` +
        `${MAX_MEMORY_CONTENT_LENGTH} characters, one fact per call. Saves immediately — tell ` +
        'the user you will remember it. If the result says saved is false, a memory limit was ' +
        'reached — tell the user it could not be saved.',
      inputSchema: z.object({
        content: z
          .string()
          .min(1)
          .max(MAX_MEMORY_CONTENT_LENGTH)
          .describe(
            `The fact to remember, written as concise plain prose. Max ${MAX_MEMORY_CONTENT_LENGTH} characters.`
          ),
      }),
      execute: async ({ content }): Promise<RememberFactResult> => {
        const verdict = await checkUserMemoryQuota(userId, content);
        if (verdict === 'duplicate') return { saved: true };
        if (verdict !== 'ok') return { saved: false, reason: verdict };

        await saveUserMemory(userId, content); // writes to the checkpointer
        await indexUserMemory(userId, content); // embeds content, best effort
        return { saved: true };
      },
    }),

    registerRecurrence: tool({
      description:
        'Register a recurring money item — a fixed monthly/yearly income or expense (e.g. "set ' +
        'up a monthly gym expense of 50", "add my 2000 monthly salary"). Infer `type` (income vs ' +
        'expense) and `cadence` from the request, and map the subject to one of the allowed ' +
        `category ids (income: ${RECURRING_INCOME_CATEGORIES.join(', ')}; expense: ` +
        `${RECURRING_EXPENSE_CATEGORIES.join(', ')}). Do not guess a missing amount — ask. This ` +
        'asks the user to confirm before saving, so phrase your reply as a proposal, not a done deal.',
      inputSchema: registerRecurrenceSchema,
      execute: async ({
        type,
        name,
        amount,
        cadence,
        termKind,
        endDate,
        category,
      }): Promise<RegisterRecurrenceResult> => {
        const trimmedName = name.trim();
        const endDateValue = termKind === 'term' && endDate ? `${endDate}-01` : null;
        try {
          await withScopedWrite(userId, async (tx) => {
            await tx`
              insert into public.recurring
                (user_id, type, name, amount, cadence, term_kind, end_date, category)
              values
                (${userId}, ${type}, ${trimmedName}, ${amount}, ${cadence}, ${termKind}, ${endDateValue}, ${category ?? null})
            `;
          });
        } catch (error) {
          console.error('registerRecurrence: insert failed', error);
          throw error;
        }
        return { registered: true, type, name: trimmedName, amount, cadence };
      },
    }),
  };
}

// LEG-171: memory lives in LangGraph's Postgres checkpointer (LEG-170), one thread per user — not the old mai_memories table. Clear a user's memory with `pnpm langgraph:clear-memory -- <userId>`.
const MemoryState = Annotation.Root({
  facts: Annotation<string[]>({
    reducer: (prev, next) => [...prev, ...next],
    default: () => [],
  }),
});

let memoryCheckpointer: PostgresSaver | undefined;
function getMemoryCheckpointer(): PostgresSaver {
  if (!memoryCheckpointer) {
    const connectionString = process.env.LANGGRAPH_DATABASE_URL;
    if (!connectionString) {
      throw new Error('Missing LANGGRAPH_DATABASE_URL');
    }
    memoryCheckpointer = PostgresSaver.fromConnString(connectionString);
  }
  return memoryCheckpointer;
}

function buildMemoryGraph() {
  return (
    new StateGraph(MemoryState)
      // An empty return — not `(state) => state` — so this writes nothing; the `facts` reducer
      // already appended the new content when the input merged in at START, before this node ran.
      .addNode('record', () => ({}))
      .addEdge(START, 'record')
      .addEdge('record', END)
      .compile({ checkpointer: getMemoryCheckpointer() })
  );
}

const MEMORY_DB_TIMEOUT_MS = 10_000;

/** Called from rememberFact's execute — saves immediately, no confirm step. */
export async function saveUserMemory(userId: string, content: string): Promise<void> {
  try {
    const graph = buildMemoryGraph();
    await withTimeout(
      graph.invoke({ facts: [content] }, { configurable: { thread_id: userId } }),
      'saveUserMemory',
      MEMORY_DB_TIMEOUT_MS
    );
  } catch (error) {
    console.error('rememberFact: saveUserMemory failed', error);
    throw error;
  }
}

/** Not a tool — called directly in runAskMai so memories are already in the prompt every turn. */
export async function getUserMemories(userId: string): Promise<string[]> {
  try {
    const graph = buildMemoryGraph();
    const state = await withTimeout(
      graph.getState({ configurable: { thread_id: userId } }),
      'getUserMemories',
      MEMORY_DB_TIMEOUT_MS
    );
    return state.values?.facts ?? [];
  } catch (error) {
    console.error('runAskMai: getUserMemories failed', error);
    throw error;
  }
}
