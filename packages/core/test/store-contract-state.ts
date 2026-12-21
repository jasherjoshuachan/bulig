import { afterEach, describe, expect, it } from 'vitest';
import { StoreQueue } from '../src/index.ts';
import type { StoreHandle } from './store-contract.ts';

/**
 * Listing and deleting plugin state (ADR 0016, point 1). Part of the Store contract: describeStoreContract calls this, so
 * SqliteStore and PostgresStore both run it. Kept in its own file so the contract file stays readable.
 */
export function describeStateListDelete(make: () => Promise<StoreHandle>): void {
  describe('plugin state: list and delete (ADR 0016)', () => {
    const open: StoreHandle[] = [];
    const fresh = async () => {
      const h = await make();
      open.push(h);
      return h;
    };
    afterEach(async () => {
      for (const h of open.splice(0)) await h.dispose();
    });

    it('lists only the plugin own keys that start with the prefix, with their values, ordered by key', async () => {
      const { store } = await fresh();
      await store.setState('p', 'mem:b', { n: 2 });
      await store.setState('p', 'mem:a', { n: 1 });
      await store.setState('p', 'memo', 'not under mem:');
      await store.setState('p', 'offset', 7);
      await store.setState('q', 'mem:a', 'another plugin');
      expect(await store.listState('p', 'mem:')).toEqual([
        { key: 'mem:a', value: { n: 1 } },
        { key: 'mem:b', value: { n: 2 } },
      ]);
      expect(await store.listState('q', 'mem:')).toEqual([{ key: 'mem:a', value: 'another plugin' }]);
      expect(await store.listState('p', 'nothing:')).toEqual([]);
      expect(await store.listState('nobody', '')).toEqual([]);
    });

    it('lists every key of the plugin for an empty prefix, and a key equal to the prefix is included', async () => {
      const { store } = await fresh();
      await store.setState('p', 'b', 2);
      await store.setState('p', 'a', 1);
      await store.setState('p', 'a:x', null);
      expect((await store.listState('p', '')).map((e) => e.key)).toEqual(['a', 'a:x', 'b']);
      expect(await store.listState('p', 'a')).toEqual([{ key: 'a', value: 1 }, { key: 'a:x', value: null }]);
    });

    it('orders by the bytes of the UTF-8 text on every engine: case matters, and a character past the BMP sorts last', async () => {
      const { store } = await fresh();
      // UTF-16 order would put the emoji before U+FF5E; a locale order would put "a" before "B". Byte order does neither.
      for (const key of ['k:a', 'k:\u{1F600}', 'k:B', 'k:\uFF5E', 'k:Z', 'k:_']) await store.setState('p', key, key);
      expect((await store.listState('p', 'k:')).map((e) => e.key)).toEqual(['k:B', 'k:Z', 'k:_', 'k:a', 'k:\uFF5E', 'k:\u{1F600}']);
    });

    it('treats the prefix literally: % and _ and backslash are not wildcards, and case is not folded', async () => {
      const { store } = await fresh();
      for (const key of ['a%b', 'axb', 'a_c', 'ayc', 'a\\d', 'A%b']) await store.setState('p', key, 1);
      expect((await store.listState('p', 'a%')).map((e) => e.key)).toEqual(['a%b']);
      expect((await store.listState('p', 'a_')).map((e) => e.key)).toEqual(['a_c']);
      expect((await store.listState('p', 'a\\')).map((e) => e.key)).toEqual(['a\\d']);
      expect((await store.listState('p', '%')).map((e) => e.key)).toEqual([]);
    });

    it('deletes one own key, says whether it was there, and a missing key is not an error', async () => {
      const { store } = await fresh();
      await store.setState('p', 'k', 1);
      await store.setState('p', 'k2', 2);
      await store.setState('q', 'k', 'other');
      expect(await store.deleteState('p', 'k')).toBe(true);
      expect(await store.getState('p', 'k')).toBeUndefined();
      expect(await store.deleteState('p', 'k')).toBe(false);
      expect(await store.deleteState('p', 'never')).toBe(false);
      expect(await store.getState('p', 'k2')).toBe(2);
      expect(await store.getState('q', 'k')).toBe('other');
      // A deleted key can be written again.
      await store.setState('p', 'k', 3);
      expect(await store.getState('p', 'k')).toBe(3);
    });

    it('deletes exactly the key named: a delete is never a prefix or a pattern', async () => {
      const { store } = await fresh();
      await store.setState('p', 'a', 1);
      await store.setState('p', 'ab', 2);
      await store.setState('p', 'a%', 3);
      expect(await store.deleteState('p', 'a%')).toBe(true);
      expect((await store.listState('p', '')).map((e) => e.key)).toEqual(['a', 'ab']);
    });

    it('refuses a NUL in a prefix or a key before the engine, and the transaction stays usable', async () => {
      const { store } = await fresh();
      await expect(store.listState('p', 'a\u0000')).rejects.toThrow(/NUL/);
      await expect(store.deleteState('p', 'a\u0000')).rejects.toThrow(/NUL/);
      await store.transaction(async (tx) => {
        await expect(tx.deleteState('p', 'k\u0000')).rejects.toThrow(/NUL/);
        await tx.setState('p', 'k', 1);
      });
      expect(await store.getState('p', 'k')).toBe(1);
    });

    it('undoes a delete when its transaction rolls back, and keeps it across a reopen when it commits', async () => {
      const h = await fresh();
      await h.store.setState('p', 'gone', 1);
      await h.store.setState('p', 'kept', 2);
      await expect(
        h.store.transaction(async (tx) => {
          expect(await tx.deleteState('p', 'kept')).toBe(true);
          expect(await tx.listState('p', '')).toEqual([{ key: 'gone', value: 1 }]);
          throw new Error('roll back');
        }),
      ).rejects.toThrow('roll back');
      expect(await h.store.deleteState('p', 'gone')).toBe(true);
      const again = await h.reopen();
      expect(await again.listState('p', '')).toEqual([{ key: 'kept', value: 2 }]);
    });

    it('works through the kernel queue, which is how a plugin reaches it', async () => {
      const { store } = await fresh();
      const queue = new StoreQueue(store);
      await queue.run('state set', (tx) => tx.setState('p', 'mem:1', { text: 'x' }));
      expect(await queue.run('state list', (tx) => tx.listState('p', 'mem:'))).toEqual([{ key: 'mem:1', value: { text: 'x' } }]);
      expect(await queue.run('state delete', (tx) => tx.deleteState('p', 'mem:1'))).toBe(true);
      expect(await queue.run('state list', (tx) => tx.listState('p', 'mem:'))).toEqual([]);
    });
  });
}
