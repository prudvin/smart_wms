document.addEventListener('DOMContentLoaded', () => {
  const userMenu = document.querySelector('.user-menu');
  if (!userMenu) return;

  const trigger = userMenu.querySelector('.user-pill');

  function setOpen(open) {
    userMenu.classList.toggle('open', open);
    trigger.setAttribute('aria-expanded', String(open));
  }

  trigger.addEventListener('click', (event) => {
    event.stopPropagation();
    setOpen(!userMenu.classList.contains('open'));
  });

  document.addEventListener('click', (event) => {
    if (!userMenu.contains(event.target)) setOpen(false);
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && userMenu.classList.contains('open')) {
      setOpen(false);
      trigger.focus();
    }
  });
});
