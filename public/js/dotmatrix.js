/* Dígitos en matriz de puntos 5×7 renderizados como SVG (sin fuentes externas). */

const GLYPHS = {
  '0': [' ### ', '#   #', '#  ##', '# # #', '##  #', '#   #', ' ### '],
  '1': ['  #  ', ' ##  ', '  #  ', '  #  ', '  #  ', '  #  ', ' ### '],
  '2': [' ### ', '#   #', '    #', '   # ', '  #  ', ' #   ', '#####'],
  '3': ['#####', '   # ', '  #  ', '   # ', '    #', '#   #', ' ### '],
  '4': ['   # ', '  ## ', ' # # ', '#  # ', '#####', '   # ', '   # '],
  '5': ['#####', '#    ', '#### ', '    #', '    #', '#   #', ' ### '],
  '6': ['  ## ', ' #   ', '#    ', '#### ', '#   #', '#   #', ' ### '],
  '7': ['#####', '    #', '   # ', '  #  ', ' #   ', ' #   ', ' #   '],
  '8': [' ### ', '#   #', '#   #', ' ### ', '#   #', '#   #', ' ### '],
  '9': [' ### ', '#   #', '#   #', ' ####', '    #', '   # ', ' ##  '],
  ':': [' ', ' ', '#', ' ', '#', ' ', ' '],
  '.': [' ', ' ', ' ', ' ', ' ', ' ', '#'],
  ',': ['  ', '  ', '  ', '  ', '  ', ' #', '# '],
  '-': ['   ', '   ', '   ', '###', '   ', '   ', '   '],
  ' ': ['  ', '  ', '  ', '  ', '  ', '  ', '  '],
};

const SVG_NS = 'http://www.w3.org/2000/svg';

/**
 * Dibuja `text` en `el` como matriz de puntos.
 * El color de los puntos encendidos es `currentColor`; los apagados se
 * atenúan vía CSS (.dm-off). El elemento es decorativo: el texto accesible
 * debe proveerse aparte (aria-label o texto .sr-only).
 */
export function renderDots(el, text, { pitch = 10 } = {}) {
  if (!el) return;
  const value = String(text);
  if (el.dataset.dmValue === value) return;
  el.dataset.dmValue = value;

  const glyphs = Array.from(value).map((c) => GLYPHS[c] || GLYPHS[' ']);
  const cols = glyphs.reduce((w, g) => w + g[0].length, 0) + Math.max(0, glyphs.length - 1);
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', `0 0 ${cols * pitch} ${7 * pitch}`);
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  svg.setAttribute('preserveAspectRatio', 'xMinYMid meet');
  svg.classList.add('dm');

  const r = (pitch * 0.34).toFixed(2);
  let x0 = 0;
  for (const g of glyphs) {
    for (let row = 0; row < 7; row++) {
      const line = g[row];
      for (let col = 0; col < line.length; col++) {
        const c = document.createElementNS(SVG_NS, 'circle');
        c.setAttribute('cx', ((x0 + col) * pitch + pitch / 2).toFixed(1));
        c.setAttribute('cy', (row * pitch + pitch / 2).toFixed(1));
        c.setAttribute('r', r);
        c.setAttribute('class', line[col] === '#' ? 'dm-on' : 'dm-off');
        svg.append(c);
      }
    }
    x0 += g[0].length + 1;
  }
  el.replaceChildren(svg);
}
