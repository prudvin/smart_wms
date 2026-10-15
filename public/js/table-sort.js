// Click-to-sort for any <table data-sortable>. Columns opt in with <th data-sort="text|number">;
// a cell's data-sort-value overrides its visible text. Empty values always sort last.
document.addEventListener('DOMContentLoaded', () => {
  const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

  document.querySelectorAll('table[data-sortable]').forEach((table) => {
    const tbody = table.tBodies[0];
    const headers = Array.from(table.tHead.rows[0].cells);

    headers.forEach((th, columnIndex) => {
      const type = th.dataset.sort;
      if (!type) return;

      th.classList.add('sortable');
      th.tabIndex = 0;
      th.setAttribute('aria-sort', 'none');

      const sortBy = () => {
        const direction = th.getAttribute('aria-sort') === 'ascending' ? 'descending' : 'ascending';
        headers.forEach((other) => other.dataset.sort && other.setAttribute('aria-sort', 'none'));
        th.setAttribute('aria-sort', direction);

        const factor = direction === 'ascending' ? 1 : -1;
        const valueOf = (row) => {
          const cell = row.cells[columnIndex];
          const raw = (cell.dataset.sortValue ?? cell.textContent).trim();
          return raw === '—' ? '' : raw;
        };
        const rows = Array.from(tbody.rows).filter((row) => !row.classList.contains('empty-row'));

        rows.sort((a, b) => {
          const left = valueOf(a);
          const right = valueOf(b);
          if (left === '' || right === '') return left === right ? 0 : left === '' ? 1 : -1;
          const result = type === 'number' ? Number(left) - Number(right) : collator.compare(left, right);
          return result * factor;
        });
        rows.forEach((row) => tbody.appendChild(row));
      };

      th.addEventListener('click', sortBy);
      th.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          sortBy();
        }
      });
    });
  });
});
