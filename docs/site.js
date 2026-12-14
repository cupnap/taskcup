const copy = document.querySelector('.cmd button');
copy?.addEventListener('click', async () => {
  const label = copy.textContent;
  const code = document.querySelector('.cmd pre');
  try {
    await navigator.clipboard.writeText(code.textContent.trim());
    copy.textContent = copy.dataset.done;
    setTimeout(() => { copy.textContent = label; }, 1800);
  } catch {
    getSelection().selectAllChildren(code);
  }
});

for (const shot of document.querySelectorAll('a.shot')) {
  shot.addEventListener('click', () => { shot.href = shot.querySelector('img').currentSrc; });
}

const menu = document.querySelector('.languages');
menu.addEventListener('click', event => {
  const link = event.target.closest('a');
  if (link) try { localStorage.setItem('language', link.lang); } catch { /* The page still opens. */ }
});
addEventListener('click', event => { if (!menu.contains(event.target)) menu.open = false; });
addEventListener('keydown', event => {
  if (event.key !== 'Escape' || !menu.open) return;
  menu.open = false;
  menu.querySelector('summary').focus();
});
