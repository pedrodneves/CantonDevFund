// The dashboard's colour theme. Light shows as data-cdf-theme="light" on the root element, which the styles in
// index.html and site/dashboard.html read; dark is the default. The theme follows the device's light or dark setting,
// unless the reader picked the other with the switch in the page's header: that choice is kept in this browser as
// localStorage "cdf-theme". Picking the device's own theme drops a kept choice, so the page follows the device again.
//
// This file applies the theme before the page first paints. It also gives site/dashboard.js, which runs the switch,
// window.cdfTheme:
//   device()     the device's theme, "light" or "dark" (dark where the browser does not say)
//   kept()       the reader's kept choice, "light" or "dark", or null for none
//   keep(theme)  keeps `theme` as the reader's choice; null drops it
//   show(theme)  shows `theme`, and colours the browser's own bar to match
//   media        the query for the device's setting (a MediaQueryList, or null), to follow its changes
(function () {
  var KEY = 'cdf-theme';
  // The browser bar's colour in each theme: the page's background (also in index.html's styles, and --bg in
  // site/dashboard.html).
  var BAR = { dark: '#030206', light: '#F5F4EF' };
  var media = window.matchMedia ? window.matchMedia('(prefers-color-scheme: light)') : null;
  // Where the browser keeps nothing for this site, a choice lasts until the page is reloaded.
  var keptHere = null;

  function device() {
    return media && media.matches ? 'light' : 'dark';
  }

  function kept() {
    try {
      var t = localStorage.getItem(KEY);
      return t === 'light' || t === 'dark' ? t : null;
    } catch (e) {
      return keptHere;
    }
  }

  function keep(theme) {
    keptHere = theme;
    try {
      if (theme) localStorage.setItem(KEY, theme);
      else localStorage.removeItem(KEY);
    } catch (e) {
      // Kept on this page only.
    }
  }

  function show(theme) {
    var light = theme === 'light';
    if (light) document.documentElement.setAttribute('data-cdf-theme', 'light');
    else document.documentElement.removeAttribute('data-cdf-theme');
    var bar = document.querySelector('meta[name="theme-color"]');
    if (bar) bar.setAttribute('content', light ? BAR.light : BAR.dark);
  }

  window.cdfTheme = { device: device, kept: kept, keep: keep, show: show, media: media };
  show(kept() || device());
}());
