// Auto Montages view — read-only list of past Automontage Config exports.

import { el } from '../utils.js';

export async function loadAutoMontages() {
  const list = await window.api.listAutoMontages();
  const container = document.getElementById('auto-montages-list');
  container.innerHTML = '';
  if (list.length === 0) {
    container.appendChild(el('div', { class: 'job-title' }, 'No exports yet.'));
    return;
  }
  list.forEach((m) => {
    container.appendChild(el('div', { class: 'job-row' }, [
      el('div', { class: 'job-main' }, [
        el('span', { class: 'job-title' }, m.title || m.exportId),
        el('span', { class: 'badge done' }, m.format),
      ]),
      el('div', { class: 'job-actions' }, [
        el('button', { onclick: () => window.api.openPath(m.outputPath) }, 'Open file'),
      ]),
    ]));
  });
}
