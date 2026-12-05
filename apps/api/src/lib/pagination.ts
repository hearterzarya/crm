export type Page<T> = { items: T[]; total: number; page: number; pageSize: number };

export const pageArgs = (q: { page: number; pageSize: number }) => ({ skip: (q.page - 1) * q.pageSize, take: q.pageSize });

export function pickSort<K extends string>(sort: string | undefined, allowed: readonly K[], fallback: K): K {
  return allowed.includes(sort as K) ? (sort as K) : fallback;
}
