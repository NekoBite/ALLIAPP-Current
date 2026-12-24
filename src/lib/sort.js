/**
 * ORDER BY for a paged back-office list. `sort` comes from the page as `<column>_asc` or `<column>_desc`; `columns` maps
 * each name the list allows to its SQL, so nothing from the request reaches the query. A column may be a list: every part
 * before the last only groups (a currency, so ALLI and USDT amounts are never mixed). Empty values go last both ways, and
 * `id` breaks ties so a row never shows on two pages.
 */
export function orderBy(sort, columns, { id, fallback }) {
  const m = /^(\w+)_(asc|desc)$/.exec(String(sort ?? ''));
  if (!m || !Object.hasOwn(columns, m[1])) return fallback;
  const dir = m[2].toUpperCase();
  const parts = [].concat(columns[m[1]]);
  const by = parts.pop();
  return [...parts, `${by} IS NULL`, `${by} ${dir}`, `${id} ${dir}`].join(', ');
}
