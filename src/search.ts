// Search by words, for files that have no search of their own.

/** The words of a query. Chinese and Japanese have no spaces: every two characters in a row are looked for. */
export function wordsOf(query: string): string[] {
  const words = (query.toLowerCase().match(/[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}]+|[^\P{L}\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}]+|\p{N}+/gu) ?? []).flatMap((w) =>
    /[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}]/u.test(w) && w.length > 2 ? Array.from({ length: w.length - 1 }, (_, i) => w.slice(i, i + 2)) : [w],
  );
  return [...new Set(words)];
}

/** The items whose text has words of the query, closest first. A word that few of them have says more, and the query as it stands says the most. */
export function closest<T>(items: readonly T[], textOf: (item: T) => string, query: string, limit: number): T[] {
  const words = wordsOf(query);
  const whole = query.trim().toLowerCase();
  const texts = items.map((item) => ({ item, text: textOf(item).toLowerCase() }));
  const weights = words.map((w) => [w, Math.log(1 + texts.length / (1 + texts.filter((t) => t.text.includes(w)).length))] as const);
  const all = weights.reduce((sum, [, weight]) => sum + weight, 0);
  return texts
    .map(({ item, text }) => ({ item, score: weights.reduce((sum, [w, weight]) => sum + (text.includes(w) ? weight : 0), whole && text.includes(whole) ? all : 0) }))
    .filter((r) => r.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((r) => r.item);
}
