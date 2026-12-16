import { describe, expect, it, vi } from 'vitest';

import { cancelPendingExecutionsForContact, markContactOptedOut } from './stop';

type Row = Record<string, unknown>;

/**
 * Tiny in-memory stand-in for the PostgREST builder used by the stop
 * helpers: `from(table).select(...).eq().eq().in()` and
 * `from(table).update(patch).eq().eq().is()`.
 */
class FakeQuery {
  private filters: ((row: Row) => boolean)[] = [];
  private updatePayload?: Row;

  constructor(
    private readonly tables: Record<string, Row[]>,
    private readonly table: string
  ) {}

  select() {
    return this;
  }

  update(patch: Row) {
    this.updatePayload = patch;
    return this;
  }

  eq(column: string, value: unknown) {
    this.filters.push((row) => row[column] === value);
    return this;
  }

  in(column: string, values: unknown[]) {
    this.filters.push((row) => values.includes(row[column]));
    return this;
  }

  is(column: string, value: unknown) {
    this.filters.push((row) =>
      value === null ? row[column] == null : row[column] === value
    );
    return this;
  }

  then(
    resolve: (value: { data: Row[] | null; error: null }) => void,
    reject: (reason: unknown) => void
  ) {
    try {
      const rows = this.tables[this.table] ?? [];
      const matches = rows.filter((row) => this.filters.every((f) => f(row)));

      if (this.updatePayload) {
        for (const row of matches) Object.assign(row, this.updatePayload);
        resolve({ data: null, error: null });
        return;
      }

      resolve({ data: matches.map((row) => ({ ...row })), error: null });
    } catch (err) {
      reject(err);
    }
  }
}

function fakeDb(tables: Record<string, Row[]>) {
  return {
    from(table: string) {
      return new FakeQuery(tables, table);
    },
  };
}

describe('markContactOptedOut', () => {
  it('stamps the opt-out timestamp', async () => {
    const tables = {
      contacts: [{ id: 'c1', account_id: 'a1', opted_out_at: null }],
    };
    await markContactOptedOut(fakeDb(tables) as never, {
      accountId: 'a1',
      contactId: 'c1',
    });
    expect(tables.contacts[0].opted_out_at).toEqual(expect.any(String));
  });

  it('leaves an existing opt-out timestamp alone', async () => {
    const tables = {
      contacts: [
        { id: 'c1', account_id: 'a1', opted_out_at: '2026-01-01T00:00:00Z' },
      ],
    };
    await markContactOptedOut(fakeDb(tables) as never, {
      accountId: 'a1',
      contactId: 'c1',
    });
    expect(tables.contacts[0].opted_out_at).toBe('2026-01-01T00:00:00Z');
  });

  it('never throws when the write fails', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const broken = {
      from() {
        throw new Error('boom');
      },
    };
    await expect(
      markContactOptedOut(broken as never, { accountId: 'a1', contactId: 'c1' })
    ).resolves.toBeUndefined();
    spy.mockRestore();
  });
});

describe('cancelPendingExecutionsForContact', () => {
  const base = () => ({
    automation_pending_executions: [
      {
        id: 'p1',
        account_id: 'a1',
        contact_id: 'c1',
        automation_id: 'au1',
        status: 'pending',
      },
      {
        id: 'p2',
        account_id: 'a1',
        contact_id: 'c1',
        automation_id: 'au2',
        status: 'running',
      },
      {
        id: 'p3',
        account_id: 'a1',
        contact_id: 'c1',
        automation_id: 'au1',
        status: 'done',
      },
      {
        id: 'p4',
        account_id: 'a1',
        contact_id: 'c2',
        automation_id: 'au1',
        status: 'pending',
      },
    ],
    automations: [
      { id: 'au1', trigger_type: 'tag_added' },
      { id: 'au2', trigger_type: 'new_message_received' },
    ],
  });

  it('cancels every queued step for the contact', async () => {
    const tables = base();
    const cancelled = await cancelPendingExecutionsForContact(
      fakeDb(tables) as never,
      {
        accountId: 'a1',
        contactId: 'c1',
      }
    );

    expect(cancelled).toBe(2);
    expect(
      tables.automation_pending_executions.map((row) => row.status)
    ).toEqual(['cancelled', 'cancelled', 'done', 'pending']);
  });

  it('can restrict cancellation to tag-driven sequences', async () => {
    const tables = base();
    const cancelled = await cancelPendingExecutionsForContact(
      fakeDb(tables) as never,
      {
        accountId: 'a1',
        contactId: 'c1',
        onlyTriggerTypes: ['tag_added'],
      }
    );

    expect(cancelled).toBe(1);
    expect(
      tables.automation_pending_executions.map((row) => row.status)
    ).toEqual(['cancelled', 'running', 'done', 'pending']);
  });

  it('returns 0 when there is nothing queued', async () => {
    const tables = base();
    await expect(
      cancelPendingExecutionsForContact(fakeDb(tables) as never, {
        accountId: 'a1',
        contactId: 'c9',
      })
    ).resolves.toBe(0);
  });

  it('never throws when the query fails', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const broken = {
      from() {
        throw new Error('boom');
      },
    };
    await expect(
      cancelPendingExecutionsForContact(broken as never, {
        accountId: 'a1',
        contactId: 'c1',
      })
    ).resolves.toBe(0);
    spy.mockRestore();
  });
});
