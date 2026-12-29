/**
 * Explainers live behind a "?" button: one click opens a small popup with the text, a click
 * elsewhere, Escape, scrolling or a second click closes it. `help()` gives the markup; static pages
 * write the same markup by hand. One document-wide listener serves every button, so markup made later
 * by innerHTML needs no wiring.
 */

/** A "?" button with its explainer. `html` is trusted markup (the caller escapes any data in it). */
export function help(html: string, label = 'What is this?'): string {
  return `<span class="help"><button type="button" class="help-btn" aria-label="${label}" aria-expanded="false">?</button><span class="help-pop" role="note" hidden>${html}</span></span>`;
}

let installed = false;

export function installHelp(): void {
  if (installed) return;
  installed = true;
  const closeAll = (except?: HTMLElement) => {
    for (const b of document.querySelectorAll<HTMLElement>('.help-btn[aria-expanded="true"]')) {
      if (b === except) continue;
      b.setAttribute('aria-expanded', 'false');
      const pop = b.nextElementSibling as HTMLElement | null;
      if (pop) pop.hidden = true;
    }
  };
  document.addEventListener(
    'click',
    (e) => {
      const t = e.target as HTMLElement;
      const btn = t.closest<HTMLElement>('.help-btn');
      if (!btn) {
        if (!t.closest('.help-pop')) closeAll();
        return;
      }
      e.preventDefault();
      e.stopPropagation(); // a "?" inside a clickable row or summary does only this
      const pop = btn.nextElementSibling as HTMLElement;
      const open = btn.getAttribute('aria-expanded') !== 'true';
      closeAll(btn);
      btn.setAttribute('aria-expanded', String(open));
      pop.hidden = !open;
      if (open) place(btn, pop);
    },
    true,
  );
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeAll();
  });
  window.addEventListener('resize', () => closeAll());
  document.addEventListener('scroll', () => closeAll(), true);
}

/** Below the button (above it if there is no room), kept inside the window. */
function place(btn: HTMLElement, pop: HTMLElement): void {
  const r = btn.getBoundingClientRect();
  pop.style.left = '0px';
  pop.style.top = '0px';
  const w = pop.offsetWidth;
  const h = pop.offsetHeight;
  const left = Math.max(8, Math.min(r.left - 12, innerWidth - w - 8));
  const below = r.bottom + 6;
  const top = below + h > innerHeight - 8 && r.top - h - 6 > 8 ? r.top - h - 6 : below;
  pop.style.left = `${left}px`;
  pop.style.top = `${top}px`;
}
