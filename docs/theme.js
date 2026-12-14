// The page follows the system until the visitor picks a theme; picking the system theme again returns to following it.
(() => {
  const root = document.documentElement;
  const system = matchMedia('(prefers-color-scheme: dark)');
  if (!CSS.supports('color', 'light-dark(#000, #fff)')) return;
  try {
    const chosen = localStorage.getItem('theme');
    if (chosen === 'dark' || chosen === 'light') root.dataset.theme = chosen;
  } catch { /* The system theme applies. */ }

  addEventListener('DOMContentLoaded', () => {
    const button = document.querySelector('.theme');
    const pictures = [...document.querySelectorAll('picture source')];
    const isDark = () => root.dataset.theme ? root.dataset.theme === 'dark' : system.matches;
    const show = () => {
      button.setAttribute('aria-pressed', isDark());
      for (const source of pictures) source.media = isDark() ? 'all' : 'not all';
    };
    button.addEventListener('click', () => {
      const theme = isDark() ? 'light' : 'dark';
      const followsSystem = (theme === 'dark') === system.matches;
      if (followsSystem) delete root.dataset.theme; else root.dataset.theme = theme;
      try {
        if (followsSystem) localStorage.removeItem('theme'); else localStorage.setItem('theme', theme);
      } catch { /* The choice lasts until the page is closed. */ }
      show();
    });
    system.addEventListener('change', show);
    button.hidden = false;
    show();
  });
})();
