/**
 * Minimal stand-in for Bun.SQL used by unit tests: records every query (SQL text with `?`
 * placeholders + parameters) and answers with queued results.
 */

export interface RecordedQuery {
    sql: string;
    params: unknown[];
}

type Fragment = { __fragment: true; sql: string; params: unknown[] };

function isFragment(value: unknown): value is Fragment {
    return typeof value === 'object' && value !== null && (value as Fragment).__fragment === true;
}

function compile(strings: TemplateStringsArray, values: unknown[]): RecordedQuery {
    let sql = strings[0] ?? '';
    const params: unknown[] = [];
    values.forEach((value, i) => {
        if (isFragment(value)) {
            sql += value.sql;
            params.push(...value.params);
        } else {
            sql += '?';
            params.push(value);
        }
        sql += strings[i + 1] ?? '';
    });
    return { sql: sql.replace(/\s+/g, ' ').trim(), params };
}

export function createFakeDb() {
    const queries: RecordedQuery[] = [];
    const results: unknown[] = [];

    function respond(): unknown {
        const next = results.shift();
        if (next instanceof Error) throw next;
        if (Array.isArray(next)) return Object.assign([...next], { affectedRows: next.length });
        return next ?? Object.assign([], { affectedRows: 0 });
    }

    function db(first: unknown, ...rest: unknown[]): unknown {
        if (Array.isArray(first) && 'raw' in (first as object)) {
            queries.push(compile(first as unknown as TemplateStringsArray, rest));
            return Promise.resolve().then(respond);
        }
        // db([a, b]) IN-list helper
        if (rest.length === 0 && Array.isArray(first) && first.every((v) => typeof v !== 'object' || v === null)) {
            return { __fragment: true, sql: `(${first.map(() => '?').join(', ')})`, params: [...first] } satisfies Fragment;
        }
        // db(rows, ...columns) bulk-values helper
        const rows = first as Record<string, unknown>[];
        const columns = rest as string[];
        const params = rows.flatMap((row) => columns.map((column) => row[column]));
        const tuple = `(${columns.map(() => '?').join(', ')})`;
        return {
            __fragment: true,
            sql: `(${columns.join(', ')}) VALUES ${rows.map(() => tuple).join(', ')}`,
            params,
        } satisfies Fragment;
    }

    const fake = db as unknown as {
        (strings: TemplateStringsArray, ...values: unknown[]): Promise<unknown>;
        unsafe: (sql: string) => Fragment;
        begin: (fn: (tx: unknown) => Promise<unknown>) => Promise<unknown>;
    };
    fake.unsafe = (sql: string) => ({ __fragment: true, sql, params: [] });
    fake.begin = async (fn) => fn(fake);

    return {
        db: fake,
        queries,
        /** Queue results for the next queries: rows array, `{ affectedRows }` or an Error. */
        queue: (...next: unknown[]) => results.push(...next),
    };
}
