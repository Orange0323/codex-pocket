'use strict';

try {
  const { dataset } = document.documentElement;
  if (localStorage.getItem('codex-pocket:ui-style') === 'claude') dataset.uiStyle = 'claude';
  if (localStorage.getItem('codex-pocket:theme') === 'dark') dataset.theme = 'dark';
} catch {}
