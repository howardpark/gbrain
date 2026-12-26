/**
 * findCandidateDuplicates on an entity that holds thousands of facts (#14121).
 *
 * The check picks k (at most 20) rows, so the read policy must not be run on
 * every fact of the entity first. It must still hide what the policy hides:
 * withdrawn facts, facts of deleted or quarantined pages and facts awaiting
 * re-derivation are never returned, however near they rank.
 *
 * Runs on PGLite, and on Postgres when DATABASE_URL names a test database.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

const DIMS = 8;
const MODEL = 'm1';
const MANY = 8000;
/** Hidden facts ahead of the visible ones, per read rule: together far more than any k. */
const PER_RULE = 100;
const FIRST_VISIBLE = 4 * PER_RULE + 1;
/** Withdrawals of other facts. Each policy check reads past them, so running it on every fact of an entity takes seconds. */
const OTHER_WITHDRAWALS = 2000;
const BIG = 'people/big-example';
const HIDDEN = 'people/hidden-example';

/** Cosine distance from `query` grows with `n`. */
const vectorText = (n: string) => `'[1,' || ${n} || repeat(',0', ${DIMS - 2}) || ']'`;
const query = new Float32Array(DIMS);
query[0] = 1;

async function seedFacts(engine: BrainEngine, entity: string, prefix: string, from: number, to: number, page: string | null = null): Promise<void> {
  await engine.executeRaw(
    `INSERT INTO facts (source_id, entity_slug, fact, source, source_markdown_slug, embedding, embedding_model, embedded_text_hash, created_at)
     SELECT 'default', $1::text, $2::text || i, 'test', $3::text, (${vectorText('(i::float8 / 1000)')})::halfvec, $4::text, md5($2::text || i),
            TIMESTAMPTZ '2026-01-01' - make_interval(secs => i)
       FROM generate_series($5::int, $6::int) AS i`,
    [entity, prefix, page, MODEL, from, to]);
}

async function timed<T>(run: () => Promise<T>): Promise<{ ms: number; value: T }> {
  let value!: T;
  const times: number[] = [];
  for (let i = 0; i < 3; i++) {
    const start = performance.now();
    value = await run();
    times.push(performance.now() - start);
  }
  return { ms: times.sort((a, b) => a - b)[1]!, value };
}

beforeAll(() => {
  resetGateway();
  configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: DIMS, env: { OPENAI_API_KEY: '[masked secret]' } });
});
afterAll(() => resetGateway());

const backends = process.env.DATABASE_URL ? ['pglite', 'postgres'] as const : ['pglite'] as const;

for (const backend of backends) {
  describe(`duplicate check on a fact-heavy entity (${backend})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;

    beforeAll(async () => {
      if (backend === 'postgres') {
        ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      } else {
        const pglite = new PGLiteEngine();
        await pglite.connect({});
        await pglite.initSchema();
        engine = pglite;
        close = () => pglite.disconnect();
      }

      await seedFacts(engine, BIG, 'big ', 1, MANY);

      // Hidden rows rank nearest and newest, one group per read rule; ten visible rows follow. All share the word 'item'.
      const page = async (slug: string, frontmatter: Record<string, unknown> = {}) =>
        engine.putPage(slug, { title: slug, type: 'note', compiled_truth: slug, frontmatter });
      await page('notes/deleted-example');
      await page('notes/quarantined-example', { quarantine: { reason: 'test' } });
      const rules = [['withdrawn', null], ['deleted', 'notes/deleted-example'], ['quarantined', 'notes/quarantined-example'], ['rederive', null]] as const;
      for (const [i, [rule, slug]] of rules.entries()) {
        await seedFacts(engine, HIDDEN, `${rule} item `, i * PER_RULE + 1, (i + 1) * PER_RULE, slug);
      }
      await seedFacts(engine, HIDDEN, 'visible item ', FIRST_VISIBLE, FIRST_VISIBLE + 9);
      await engine.softDeletePage('notes/deleted-example');
      await engine.executeRaw(
        `INSERT INTO fact_withdrawals (source_id, visibility, subject, fact_hash)
         SELECT source_id, visibility, entity_slug, gbrain_fact_fingerprint(fact) FROM facts WHERE entity_slug = $1 AND fact LIKE 'withdrawn %'`,
        [HIDDEN]);
      await engine.executeRaw(
        `INSERT INTO needs_rederive (derived_table, derived_id, reason)
         SELECT 'facts', id::text, 'test' FROM facts WHERE entity_slug = $1 AND fact LIKE 'rederive %'`,
        [HIDDEN]);
      await engine.executeRaw(
        `INSERT INTO fact_withdrawals (source_id, visibility, subject, fact_hash)
         SELECT 'default', 'private', 'people/other-example', md5(i::text) FROM generate_series(1, $1::int) AS i`,
        [OTHER_WITHDRAWALS]);
      await engine.executeRaw('ANALYZE facts');
      await engine.executeRaw('ANALYZE fact_withdrawals');
    }, 300_000);

    afterAll(async () => { await close?.(); });

    const facts = async (entity: string, opts: Parameters<BrainEngine['findCandidateDuplicates']>[3], text = 'x') =>
      (await engine.findCandidateDuplicates('default', entity, text, opts)).map(row => row.fact);
    const visible = (count: number) => Array.from({ length: count }, (_, i) => `visible item ${FIRST_VISIBLE + i}`);

    test('never returns a hidden fact, and walks past hundreds of them to the visible ones', async () => {
      const cosine = { embedding: query, embeddingModel: MODEL };
      expect(await facts(HIDDEN, cosine)).toEqual(visible(5));
      expect(await facts(HIDDEN, { ...cosine, k: 20 })).toEqual(visible(10));
      expect(await facts(HIDDEN, { k: 20 })).toEqual(visible(10));
      for (const word of ['withdrawn', 'deleted', 'quarantined', 'rederive']) {
        expect(await facts(HIDDEN, { arm: 'keyword', k: 20 }, word)).toEqual([]);
      }
      // Every HIDDEN fact matches 'item' equally, and the hidden ones are newer, so they come first.
      expect(await facts(HIDDEN, { arm: 'keyword', k: 3 }, 'item')).toEqual(visible(3));
    });

    test('costs about what ranking the facts costs, not the read policy on each of them', async () => {
      // The same rows ranked the same way with no read policy: the least the check can cost here.
      const plain = await timed(() => engine.executeRaw(
        `SELECT id FROM facts WHERE source_id = 'default' AND entity_slug = 'people/big-example' AND expired_at IS NULL
          ORDER BY (embedding <=> (${vectorText('0')})::vector) + 0 LIMIT 5`));
      const plainKeyword = await timed(() => engine.executeRaw(
        `SELECT id FROM facts WHERE source_id = 'default' AND entity_slug = 'people/big-example' AND expired_at IS NULL
            AND to_tsvector('english', fact) @@ 'big'::tsquery
          ORDER BY ts_rank_cd(to_tsvector('english', fact), 'big'::tsquery) DESC, created_at DESC LIMIT 5`));
      const cosine = await timed(() => facts(BIG, { embedding: query, embeddingModel: MODEL }));
      const recency = await timed(() => facts(BIG, {}));
      // Every fact matches the word, so the keyword arm ranks all of them.
      const keyword = await timed(() => facts(BIG, { arm: 'keyword' }, 'big'));
      console.log(`[${backend}] ${MANY} facts: ranking with no policy ${plain.ms.toFixed(0)} ms, cosine check ${cosine.ms.toFixed(0)} ms, `
        + `recency check ${recency.ms.toFixed(0)} ms; keyword ranking with no policy ${plainKeyword.ms.toFixed(0)} ms, keyword check ${keyword.ms.toFixed(0)} ms`);

      const nearest = Array.from({ length: 5 }, (_, i) => `big ${i + 1}`);
      expect(cosine.value).toEqual(nearest);
      expect(recency.value).toEqual(nearest);
      expect(keyword.value).toEqual(nearest);
      expect(cosine.ms).toBeLessThan(plain.ms * 8 + 150);
      expect(keyword.ms).toBeLessThan(plainKeyword.ms * 3 + 150);
    }, 300_000);
  });
}
