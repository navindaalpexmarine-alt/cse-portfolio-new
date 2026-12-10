/* Vercel Web Analytics: cookie-less page-view counts. Turn it on in Vercel → Project → Analytics.
   Skipped on localhost / file:// so local testing stays clean. */
(function () {
  var h = location.hostname;
  if (!h || h === 'localhost' || h === '127.0.0.1' || /\.local$/.test(h)) return;
  var s = document.createElement('script');
  s.defer = true;
  s.src = '/_vercel/insights/script.js';
  document.head.appendChild(s);
})();
