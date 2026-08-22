// Sidebar-driven view switching. Highlights/Editor detail views are reached from a row
// click elsewhere, not from the sidebar directly, but they still route through here.

const NAV_ID_BY_VIEW = {
  home: 'nav-sources',
  setup: 'nav-setup',
  settings: 'nav-settings',
  'editor-list': 'nav-editor',
  editor: 'nav-editor',
  'auto-montages': 'nav-auto-montages',
};

export function switchView(view) {
  document.querySelectorAll('.view').forEach((panel) => panel.classList.remove('active'));
  document.getElementById(`view-${view}`).classList.add('active');
  document.querySelectorAll('.sidebar-item[id^="nav-"]').forEach((btn) => btn.classList.remove('active'));
  const navId = NAV_ID_BY_VIEW[view];
  if (navId) document.getElementById(navId).classList.add('active');
}
