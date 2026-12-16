// The dashboard's colour theme, applied before the page first paints. It follows the device's light or dark
// setting, unless the reader picked the other theme with the switch in the page's header; site/dashboard.js runs
// that switch and keeps the choice in this browser as localStorage "cdf-theme". Light shows as
// data-cdf-theme="light" on the root element, which the styles in index.html and site/dashboard.html read.
(function () {
  var kept = null;
  try {
    kept = localStorage.getItem('cdf-theme');
  } catch (e) {
    // The browser keeps nothing for this site: the device's setting decides.
  }
  var light = kept === 'light' || kept === 'dark' ? kept === 'light'
    : !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches);
  if (light) {
    document.documentElement.setAttribute('data-cdf-theme', 'light');
    var bar = document.querySelector('meta[name="theme-color"]');
    if (bar) bar.setAttribute('content', '#F5F4EF');
  }
}());
