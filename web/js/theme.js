// Applies the saved theme before first paint (external file: the app's CSP forbids inline scripts).
// Saved choice wins ("paper" | "oracle"); otherwise follow the OS, exactly as the app did before: light OS -> Paper, dark OS -> Oracle.
(function () {
  try {
    var t = localStorage.getItem('fih-theme');
    if (t === 'paper' || (!t && window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches)) document.documentElement.setAttribute('data-theme', 'paper');
  } catch (e) { /* storage blocked: stay on the default */ }
})();
