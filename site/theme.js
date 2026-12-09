// The dashboard's colour theme, applied before the page first paints. The page is dark, the Canton site's own
// look, unless the reader picked light with the switch in its header; site/dashboard.js runs that switch and keeps
// the choice in this browser as localStorage "cdf-theme". Light shows as data-cdf-theme="light" on the root
// element, which the styles in index.html and site/dashboard.html read.
(function () {
  try {
    if (localStorage.getItem('cdf-theme') === 'light') document.documentElement.setAttribute('data-cdf-theme', 'light');
  } catch (e) {
    // The browser keeps nothing for this site: the page starts dark.
  }
}());
