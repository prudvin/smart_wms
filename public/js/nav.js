// Main navigation: groups expand and collapse in place under their heading, and on narrow
// screens the whole menu is a drawer that slides in from the left when the menu icon is tapped.
document.addEventListener('DOMContentLoaded', () => {
  const menuBar = document.querySelector('.menu-bar');
  if (!menuBar) return;

  menuBar.querySelectorAll('.menu-item').forEach((item) => {
    const trigger = item.querySelector('.menu-trigger');
    if (!trigger || !item.querySelector('.menu-submenu')) return;

    trigger.addEventListener('click', (event) => {
      event.preventDefault();
      const open = !item.classList.contains('open');
      item.classList.toggle('open', open);
      trigger.setAttribute('aria-expanded', String(open));
    });
  });

  const toggle = document.querySelector('.menu-toggle');
  if (!toggle) return;

  const backdrop = document.querySelector('.menu-backdrop');
  const closeButton = menuBar.querySelector('.menu-close');

  function setMenuOpen(open) {
    menuBar.classList.toggle('menu-open', open);
    document.body.classList.toggle('menu-drawer-open', open);
    toggle.setAttribute('aria-expanded', String(open));
    if (backdrop) backdrop.hidden = !open;
  }

  toggle.addEventListener('click', () => setMenuOpen(!menuBar.classList.contains('menu-open')));
  if (backdrop) backdrop.addEventListener('click', () => setMenuOpen(false));
  if (closeButton) closeButton.addEventListener('click', () => {
    setMenuOpen(false);
    toggle.focus();
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && menuBar.classList.contains('menu-open')) {
      setMenuOpen(false);
      toggle.focus();
    }
  });
});
