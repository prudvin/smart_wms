// Single-field combobox: the input accepts a typed or RF-gun-scanned code, and the ▾ button
// (or typing) opens a filterable list to pick from. Markup:
//   <span class="combo-field" data-combo data-invalid-message="...">
//     <input class="combo-input" ...>
//     <button type="button" class="combo-toggle">▾</button>
//     <ul class="combo-list" hidden><li data-value="CODE"><strong>CODE</strong> <span>detail</span></li></ul>
//   </span>
// A value that is not in the list is marked invalid so the form cannot be posted with it.
// Each combo element gets a `combo` property with:
//   setOptions([{ value, detail }])  replace the list (e.g. narrowed by other fields)
//   onChange(callback)               called with the value whenever it changes
(function () {
  const MAX_SHOWN = 100;

  function setUp(combo) {
    const input = combo.querySelector('.combo-input');
    const toggle = combo.querySelector('.combo-toggle');
    const list = combo.querySelector('.combo-list');
    const invalidMessage = combo.dataset.invalidMessage || 'Pick a value from the list.';
    const listeners = [];
    let active = -1;

    const allOptions = () => Array.from(list.querySelectorAll('[data-value]'));
    const visibleOptions = () => allOptions().filter((option) => !option.hidden);

    function setActive(index) {
      const shown = visibleOptions();
      shown.forEach((option) => option.classList.remove('active'));
      active = shown.length ? Math.max(0, Math.min(index, shown.length - 1)) : -1;
      if (active >= 0) {
        shown[active].classList.add('active');
        shown[active].scrollIntoView({ block: 'nearest' });
      }
    }

    function filter(showAll) {
      const query = showAll ? '' : input.value.trim().toUpperCase();
      let shown = 0;
      allOptions().forEach((option) => {
        const matches = !query || option.textContent.toUpperCase().includes(query);
        option.hidden = !matches || shown >= MAX_SHOWN;
        if (!option.hidden) shown += 1;
      });
      return shown;
    }

    function open(showAll) {
      if (!filter(showAll)) return close();
      list.hidden = false;
      input.setAttribute('aria-expanded', 'true');
      setActive(-1);
    }

    function close() {
      list.hidden = true;
      input.setAttribute('aria-expanded', 'false');
      active = -1;
    }

    function validate() {
      const code = input.value.trim().toUpperCase();
      const known = allOptions().some((option) => option.dataset.value.toUpperCase() === code);
      input.setCustomValidity(code && !known ? invalidMessage : '');
    }

    function changed() {
      validate();
      listeners.forEach((listener) => listener(input.value.trim().toUpperCase()));
    }

    function choose(option) {
      input.value = option.dataset.value;
      changed();
      close();
      input.focus();
    }

    input.addEventListener('input', () => {
      changed();
      open(false);
    });

    input.addEventListener('keydown', (event) => {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        if (list.hidden) open(true); else setActive(active + 1);
      } else if (event.key === 'ArrowUp') {
        event.preventDefault();
        setActive(active - 1);
      } else if (event.key === 'Enter' && !list.hidden && active >= 0) {
        // Enter on a highlighted entry picks it; a plain Enter (e.g. after a scan) submits as usual.
        event.preventDefault();
        choose(visibleOptions()[active]);
      } else if (event.key === 'Escape' || event.key === 'Enter') {
        close();
      }
    });

    input.addEventListener('blur', () => setTimeout(close, 150));

    toggle.addEventListener('mousedown', (event) => event.preventDefault());
    toggle.addEventListener('click', (event) => {
      event.preventDefault();
      if (list.hidden) {
        input.focus();
        open(true);
      } else {
        close();
      }
    });

    // mousedown keeps focus in the input so the blur handler does not close the list first.
    list.addEventListener('mousedown', (event) => event.preventDefault());
    list.addEventListener('click', (event) => {
      event.preventDefault();
      const option = event.target.closest('[data-value]');
      if (option) choose(option);
    });

    combo.combo = {
      input,
      value: () => input.value.trim().toUpperCase(),
      setOptions(options) {
        list.replaceChildren(...options.map((option) => {
          const item = document.createElement('li');
          item.setAttribute('role', 'option');
          item.dataset.value = option.value;
          const code = document.createElement('strong');
          code.textContent = option.value;
          item.append(code);
          if (option.detail) {
            const detail = document.createElement('span');
            detail.className = 'muted-text';
            detail.textContent = ' ' + option.detail;
            item.append(detail);
          }
          return item;
        }));
        validate();
        if (!list.hidden) open(false);
      },
      onChange(listener) {
        listeners.push(listener);
      }
    };
  }

  document.querySelectorAll('[data-combo]').forEach(setUp);
})();
