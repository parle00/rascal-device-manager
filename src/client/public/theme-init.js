(function () {
  try {
    var t = localStorage.getItem('rdm-theme');
    var dark = t ? t === 'dark' : true; // dark by default
    document.documentElement.classList.toggle('dark', dark);
  } catch (e) {
    document.documentElement.classList.add('dark');
  }
})();
