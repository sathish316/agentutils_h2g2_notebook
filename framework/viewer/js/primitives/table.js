import { h } from '../util.js';

export const name = 'tables';

const num = (s) => {
  const t = s.replace(/[,\s%$€£]/g, '');
  return t !== '' && !Number.isNaN(Number(t)) ? Number(t) : null;
};

/** Click (or Enter / Space on) a column header to sort by it; again to reverse. */
export function makeSortable(table) {
  const ths = [...table.querySelectorAll('thead th')];
  const sortBy = (th, col) => {
    const dir = th.dataset.sort === 'asc' ? 'desc' : 'asc';
    ths.forEach((t) => { delete t.dataset.sort; t.setAttribute('aria-sort', 'none'); });
    th.dataset.sort = dir;
    th.setAttribute('aria-sort', dir === 'asc' ? 'ascending' : 'descending');
    const body = table.tBodies[0];
    const rows = [...body.rows];
    const val = (r) => r.cells[col]?.textContent.trim() ?? '';
    const numeric = rows.every((r) => val(r) === '' || num(val(r)) !== null);
    rows.sort((a, b) => {
      const x = val(a), y = val(b);
      const c = numeric ? (num(x) ?? -Infinity) - (num(y) ?? -Infinity) : x.localeCompare(y, undefined, { numeric: true });
      return dir === 'asc' ? c : -c;
    });
    body.append(...rows);
  };
  ths.forEach((th, col) => {
    th.tabIndex = 0;
    th.setAttribute('aria-sort', 'none');
    th.addEventListener('click', () => sortBy(th, col));
    th.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault();
      sortBy(th, col);
    });
  });
}

export function enhance(root) {
  for (const table of root.querySelectorAll('table')) {
    if (table.closest('.table-wrap')) continue;
    const wrap = h('div', { class: 'table-wrap' });
    table.replaceWith(wrap);
    wrap.append(table);
    if (table.tHead && table.tBodies[0]) makeSortable(table);
    const rows = table.tBodies[0] ? [...table.tBodies[0].rows] : [];
    if (rows.length > 8) {
      const input = h('input', { class: 'table-filter', type: 'search', placeholder: `Filter ${rows.length} rows…`, 'aria-label': `Filter ${rows.length} rows` });
      const none = h('div', { class: 'table-empty', hidden: true }, 'No rows match.');
      input.addEventListener('input', () => {
        const q = input.value.toLowerCase();
        let shown = 0;
        for (const r of rows) {
          const hit = !q || r.textContent.toLowerCase().includes(q);
          r.style.display = hit ? '' : 'none';
          if (hit) shown += 1;
        }
        none.hidden = shown > 0;
      });
      wrap.prepend(input);
      wrap.append(none);
    }
  }
}
